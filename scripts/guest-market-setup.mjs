#!/usr/bin/env node
// Sets up the "bid as a guest" market on chain 97 (test assets only): a second StipendRFQ, same bytecode as the main one,
// owned by a dedicated demo-buyer wallet whose key the web server holds (STIPEND_GUEST_OWNER_KEY). The server needs the
// owner role because only an RFQ contract's owner may approve sellers, and here every visitor is a new seller.
//
//   pnpm build && node scripts/guest-market-setup.mjs            # reads the chain, prints what is missing, sends nothing
//   pnpm build && node scripts/guest-market-setup.mjs --execute  # sends only the missing steps (safe to re-run)
//   ... --execute --add-cusdc=600   # also mints that much USDCMock (free test token) and wraps it for the buyer. Its encrypted
//                                   # balance cannot be watched from outside; an auction pays about 1.40, at most 1.87.
//
// Keys come from <repo>/.env (STIPEND_GUEST_OWNER_KEY, DEPLOYER_PRIVATE_KEY for the gas top-up) and are never printed.
// Progress and public addresses are kept in contracts/deployments/97-guest.json.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { createPublicClient, createWalletClient, formatEther, formatUnits, http, isAddressEqual, parseAbi, parseEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { bscTestnet } from "viem/chains";
import { createStipendOwner, createStipendRfqOwner, deployStipendRfq, verifyStipendRfqDeployment } from "../packages/sdk/dist/index.js";
import { createNodeFhe } from "../packages/sdk/dist/node.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT = join(ROOT, "contracts/deployments/97-guest.json");
const EXECUTE = process.argv.includes("--execute");

const GAS_FLOAT = parseEther("0.028"); // what the demo buyer holds after setup
const EXPIRES_AT = Math.floor(Date.UTC(2027, 2, 1) / 1000);
/** Caps in cUSDC base units: 1,000 payments of at most 2.00 (the hosted providers bid up to 1.87, friends among themselves up
 *  to 2.00). Auctions run one at a time with 90 s of bidding, so fewer than 1,000 fit in a period: visitors meet no limit.
 *  A changed cap is updated on the bound allowance; a changed payment count needs a new one. The tripwire stays off:
 *  friends can bid above the cap (their bids are encrypted), and that must only cost them their own auction, not lock the
 *  rest of the period. */
const CAPS = { perTxCap: 2_000_000n, periodCap: 2_000_000_000n, maxPaymentsPerPeriod: 1_000 };
const cusdc = (units) => Number(formatUnits(units, 6)).toFixed(2);
const HOSTED_SELLERS = ["0x21789dc925Fb23f42998aBA55848F1a9B8b064f3", "0x6bEfDc670E25466205104d1a6397370C9241e090"];

const env = parseEnv(readFileSync(join(ROOT, ".env"), "utf8"));
const account = (name) => {
  const raw = env[name]?.trim();
  if (!raw) throw new Error(`${name} is not set in .env`);
  return privateKeyToAccount(raw.startsWith("0x") ? raw : `0x${raw}`);
};
const rpcUrl = env.BNB_SMART_CHAIN_TESTNET_RPC_URL || "https://data-seed-prebsc-1-s1.bnbchain.org:8545";
const transport = http(rpcUrl, { timeout: 30_000 });
const publicClient = createPublicClient({ chain: bscTestnet, transport });
if ((await publicClient.getChainId()) !== 97) throw new Error("the RPC is not chain 97");

const buyer = account("STIPEND_GUEST_OWNER_KEY");
const funder = account("DEPLOYER_PRIVATE_KEY");
const buyerWallet = createWalletClient({ chain: bscTestnet, transport, account: buyer });
const state = existsSync(OUT) ? JSON.parse(readFileSync(OUT, "utf8")) : { chainId: 97, purpose: "guest bidding demo market", owner: buyer.address, txs: {} };
if (!isAddressEqual(state.owner, buyer.address)) throw new Error("97-guest.json belongs to another owner wallet");
const save = () => writeFileSync(OUT, `${JSON.stringify(state, null, 2)}\n`);
const step = async (name, missing, run) => {
  if (!missing) return console.log(`ok       ${name}`);
  if (!EXECUTE) return console.log(`missing  ${name}`);
  const tx = await run();
  if (tx) state.txs[name] = tx;
  save();
  console.log(`done     ${name}${tx ? ` ${tx}` : ""}`);
};

console.log(`buyer ${buyer.address}  ${formatEther(await publicClient.getBalance({ address: buyer.address }))} tBNB`);

await step("fundGas", !state.txs.fundGas, async () => {
  const wallet = createWalletClient({ chain: bscTestnet, transport, account: funder });
  const hash = await wallet.sendTransaction({ to: buyer.address, value: GAS_FLOAT });
  const r = await publicClient.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error("gas top-up reverted");
  return hash;
});

await step("deployRfq", !state.rfq, async () => {
  const r = await deployStipendRfq({ publicClient, walletClient: buyerWallet });
  state.rfq = r.rfqAddress;
  state.rfqDeployBlock = Number(r.blockNumber);
  return r.txHash;
});
if (!state.rfq) process.exit(0);

const v = await verifyStipendRfqDeployment(publicClient, state.rfq);
if (v.status !== "verified") throw new Error(`RFQ contract not verified: ${v.status}`);
const fhe = createNodeFhe({ publicClient, walletClient: buyerWallet, rpcUrl });
const owner = createStipendOwner({ publicClient, walletClient: buyerWallet, fhe });
const rfq = createStipendRfqOwner({ publicClient, walletClient: buyerWallet, fhe, rfqAddress: state.rfq });

await step("claimTestFunds", !state.txs.claimTestFunds, async () => {
  const r = await owner.getTestFunds();
  if (!r.claimed) throw new Error("faucet cooldown");
  return r.txHash;
});
await step("authorizeStipend", !(await owner.isAuthorized()), async () => (await owner.authorize({ until: EXPIRES_AT })).txHash);
const recorded = { perTxCap: cusdc(CAPS.perTxCap), periodCap: cusdc(CAPS.periodCap), maxPaymentsPerPeriod: CAPS.maxPaymentsPerPeriod };
const outdated = Boolean(state.allowanceId) && state.allowance.maxPaymentsPerPeriod !== CAPS.maxPaymentsPerPeriod;
await step("createAllowance", !state.allowanceId || outdated, async () => {
  const r = await owner.createAllowance({ agent: state.rfq, ...CAPS, periodSeconds: 86_400, expiresAt: EXPIRES_AT });
  if (state.allowanceId) (state.replacedAllowances ??= []).push({ allowanceId: state.allowanceId, ...state.allowance, createTx: state.txs.createAllowance });
  state.allowanceId = r.id.toString();
  state.allowance = {
    ...recorded,
    periodSeconds: 86_400,
    expiresAt: EXPIRES_AT,
  };
  return r.txHash;
});
if (state.allowanceId) {
  const id = BigInt(state.allowanceId);
  await step("updateCaps", state.allowance.perTxCap !== recorded.perTxCap || state.allowance.periodCap !== recorded.periodCap, async () => {
    const { txHash } = await owner.updateCaps(id, CAPS);
    Object.assign(state.allowance, recorded);
    return txHash;
  });
  await step("tripwireOff", (await owner.getTripwireState(id)).enabled, async () => (await owner.setTripwire(id, false)).txHash);
  await step("bindAllowance", (await rfq.getState()).allowanceId !== id, async () => {
    // An RFQ opened under the old binding can no longer settle: bind only between auctions.
    const [last] = await rfq.listRfqs(1);
    if (last?.status === "open") throw new Error(`RFQ #${last.rfqId} is still open; try again in a few minutes`);
    return (await rfq.bindAllowance(id)).txHash;
  });
}
for (const [i, seller] of HOSTED_SELLERS.entries()) {
  await step(`approveHostedSeller${i + 1}`, !(await rfq.isSellerApproved(seller)).approved, async () => (await rfq.setSellers([seller], true)).txHash);
}
const addCusdc = BigInt(process.argv.find((a) => a.startsWith("--add-cusdc="))?.slice(12) ?? 0) * 1_000_000n;
if (addCusdc > 0n && EXECUTE) {
  const abi = parseAbi(["function underlying() view returns (address)", "function mint(address, uint256)", "function approve(address, uint256) returns (bool)", "function wrap(address, uint256)"]);
  const { token } = await rfq.getState();
  const underlying = await publicClient.readContract({ address: token, abi, functionName: "underlying" });
  for (const [address, functionName, args] of [
    [underlying, "mint", [buyer.address, addCusdc]],
    [underlying, "approve", [token, addCusdc]],
    [token, "wrap", [buyer.address, addCusdc]],
  ]) {
    const { request } = await publicClient.simulateContract({ account: buyer, address, abi, functionName, args });
    const hash = await buyerWallet.writeContract(request);
    const r = await publicClient.waitForTransactionReceipt({ hash, confirmations: 2 });
    if (r.status !== "success") throw new Error(`${functionName} reverted`);
    console.log(`done     ${functionName} ${cusdc(addCusdc)} ${hash}`);
  }
}
console.log(`rfq ${state.rfq}  allowance #${state.allowanceId ?? "-"}  ${formatEther(await publicClient.getBalance({ address: buyer.address }))} tBNB`);
fhe.dispose?.();
process.exit(0);
