#!/usr/bin/env node
// Gives the main StipendRFQ (/procurement, "Run a live sealed auction") an allowance that no day of auctions can use up.
// Chain 97, test assets only. The payment count of an allowance is fixed when it is created, so a larger one replaces it.
//
//   pnpm build && node scripts/live-allowance-setup.mjs            # reads the chain, prints what is missing, sends nothing
//   pnpm build && node scripts/live-allowance-setup.mjs --execute  # sends only the missing steps (safe to re-run)
//   ... --execute --add-cusdc=1000  # also mints that much USDCMock (free test token) and wraps it for the buyer
//
// The key (DEPLOYER_PRIVATE_KEY in <repo>/.env, owner of the main RFQ) is never printed. Progress is kept in
// contracts/deployments/97-live.json.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { createPublicClient, createWalletClient, http, isAddressEqual, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { bscTestnet } from "viem/chains";
import { createStipendOwner, createStipendRfqOwner } from "../packages/sdk/dist/index.js";
import { createNodeFhe } from "../packages/sdk/dist/node.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "contracts/deployments/97-live.json");
const EXECUTE = process.argv.includes("--execute");
const RFQ = "0xD8505C19d13F09D05fa44D1b838557B9fc85898D";
const EXPIRES_AT = Math.floor(Date.UTC(2027, 2, 1) / 1000);
/** cUSDC base units. The suppliers bid at most 1.87, so 1,000 payments stay under the period cap (provider-prices.ts). */
const CAPS = { perTxCap: 5_000_000n, periodCap: 2_000_000_000n, maxPaymentsPerPeriod: 1_000 };

const env = parseEnv(readFileSync(join(ROOT, ".env"), "utf8"));
const raw = env.DEPLOYER_PRIVATE_KEY?.trim();
if (!raw) throw new Error("DEPLOYER_PRIVATE_KEY is not set in .env");
const account = privateKeyToAccount(raw.startsWith("0x") ? raw : `0x${raw}`);
const rpcUrl = env.BNB_SMART_CHAIN_TESTNET_RPC_URL || "https://data-seed-prebsc-1-s1.bnbchain.org:8545";
const transport = http(rpcUrl, { timeout: 30_000 });
const publicClient = createPublicClient({ chain: bscTestnet, transport });
if ((await publicClient.getChainId()) !== 97) throw new Error("the RPC is not chain 97");
const walletClient = createWalletClient({ chain: bscTestnet, transport, account });
const fhe = createNodeFhe({ publicClient, walletClient, rpcUrl });
const owner = createStipendOwner({ publicClient, walletClient, fhe });
const rfq = createStipendRfqOwner({ publicClient, walletClient, fhe, rfqAddress: RFQ });
const before = await rfq.getState();
if (!isAddressEqual(before.owner, account.address)) throw new Error("this key does not own the main RFQ");

const state = existsSync(OUT) ? JSON.parse(readFileSync(OUT, "utf8")) : { chainId: 97, purpose: "live auctions on /procurement", owner: account.address, rfq: RFQ, replacedAllowanceId: before.allowanceId.toString(), txs: {} };
const save = () => writeFileSync(OUT, `${JSON.stringify(state, null, 2)}\n`);
const step = async (name, missing, run) => {
  if (!missing) return console.log(`ok       ${name}`);
  if (!EXECUTE) return console.log(`missing  ${name}`);
  state.txs[name] = await run();
  save();
  console.log(`done     ${name} ${state.txs[name]}`);
};

await step("createAllowance", !state.allowanceId, async () => {
  const r = await owner.createAllowance({ agent: RFQ, ...CAPS, periodSeconds: 86_400, expiresAt: EXPIRES_AT });
  state.allowanceId = r.id.toString();
  state.allowance = { perTxCap: "5.00", periodCap: "2000.00", maxPaymentsPerPeriod: CAPS.maxPaymentsPerPeriod, periodSeconds: 86_400, expiresAt: EXPIRES_AT };
  return r.txHash;
});
if (state.allowanceId) {
  const id = BigInt(state.allowanceId);
  await step("tripwireOn", !(await owner.getTripwireState(id)).enabled, async () => (await owner.setTripwire(id, true)).txHash);
  await step("bindAllowance", before.allowanceId !== id, async () => {
    // An RFQ opened under the old binding can no longer settle: bind only between auctions.
    const [last] = await rfq.listRfqs(1);
    if (last?.status === "open") throw new Error(`RFQ #${last.rfqId} is still open; try again in a few minutes`);
    return (await rfq.bindAllowance(id)).txHash;
  });
}
const addCusdc = BigInt(process.argv.find((a) => a.startsWith("--add-cusdc="))?.slice(12) ?? 0) * 1_000_000n;
if (addCusdc > 0n && EXECUTE) {
  const abi = parseAbi(["function underlying() view returns (address)", "function mint(address, uint256)", "function approve(address, uint256) returns (bool)", "function wrap(address, uint256)"]);
  const underlying = await publicClient.readContract({ address: before.token, abi, functionName: "underlying" });
  for (const [address, functionName, args] of [
    [underlying, "mint", [account.address, addCusdc]],
    [underlying, "approve", [before.token, addCusdc]],
    [before.token, "wrap", [account.address, addCusdc]],
  ]) {
    const { request } = await publicClient.simulateContract({ account, address, abi, functionName, args });
    const hash = await walletClient.writeContract(request);
    const r = await publicClient.waitForTransactionReceipt({ hash, confirmations: 2 });
    if (r.status !== "success") throw new Error(`${functionName} reverted`);
    console.log(`done     ${functionName} ${hash}`);
  }
}
console.log(`rfq ${RFQ}  allowance #${(await rfq.getState()).allowanceId}`);
fhe.dispose?.();
process.exit(0);
