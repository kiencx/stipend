// Tripwire run on BSC testnet (chain 97) against the deployed Stipend v3. `pnpm --filter @stipend/merchant-demo
// e2e:tripwire` (after `pnpm build` at the repo root).
//
// Story: owner creates an allowance (caps 5 per payment, 12 per day) and turns the tripwire on -> the agent pays 1.50
// (moves 1.50) -> pays 8.00, over the per-payment cap (moves 0, trips the wire) -> pays 1.50 again, within every cap
// (moves 0: the period is locked) -> the merchant decrypts both zeros and cannot tell them apart -> the owner decrypts
// the caps, the spending and the tripwire in one request (tripped) -> the agent and the merchant are refused on the
// tripwire state -> the owner re-arms it -> 1.50 moves again and the owner sees "armed" -> the owner revokes the
// allowance (cleanup).
//
// Exit code 0 only if every expectation held. Results (tx hashes, handles, timings; no keys) go to
// apps/merchant-demo/results/tripwire-live.json.
//
// Keys from the root .env: DEPLOYER_PRIVATE_KEY (owner), SPIKE_AGENT_PRIVATE_KEY (agent), SPIKE_MERCHANT_PRIVATE_KEY
// (merchant). No key is printed or written.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, formatEther, http, parseEther } from "viem";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  MemoryInvoiceStore,
  NotEntitledError,
  bscTestnet,
  createStipendAgent,
  createStipendMerchant,
  createStipendOwner,
  DEFAULT_RPC_URL,
  deployment,
  toBaseUnits,
} from "@stipend-protocol/sdk";
import { createNodeFhe } from "@stipend-protocol/sdk/node";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "../../..");
process.loadEnvFile(join(ROOT, ".env"));
const need = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} missing from .env`);
  return v as Hex;
};
const rpcUrl = process.env.BNB_SMART_CHAIN_TESTNET_RPC_URL || DEFAULT_RPC_URL;
const transport = http(rpcUrl, { timeout: 120_000 });
const publicClient = createPublicClient({ chain: bscTestnet, transport });
const ownerAcc = privateKeyToAccount(need("DEPLOYER_PRIVATE_KEY"));
const agentAcc = privateKeyToAccount(need("SPIKE_AGENT_PRIVATE_KEY"));
const merchantAcc = privateKeyToAccount(need("SPIKE_MERCHANT_PRIVATE_KEY"));
const wallet = (account: typeof ownerAcc) => createWalletClient({ account, chain: bscTestnet, transport });

const PER_TX = toBaseUnits("5");
const PERIOD = toBaseUnits("12");
const SMALL = toBaseUnits("1.5");
const OVER = toBaseUnits("8");

const big = (_: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);
const results: Record<string, unknown> & { steps: unknown[]; failures: string[]; txs: Record<string, Hex> } = {
  startedAt: new Date().toISOString(),
  rpc: rpcUrl.replace(/\/\/([^/]*@)/, "//"),
  deployment: { ...deployment },
  addresses: { owner: ownerAcc.address, agent: agentAcc.address, merchant: merchantAcc.address },
  steps: [],
  txs: {},
  failures: [],
};
const log = (...a: unknown[]) => console.log("[tripwire]", ...a);
const fail = (what: string) => {
  results.failures.push(what);
  console.error("[tripwire] FAILED:", what);
};
const check = (ok: boolean, what: string) => {
  if (!ok) fail(what);
};
async function step<T>(name: string, fn: () => Promise<T>, summary?: (v: T) => unknown): Promise<T> {
  const t0 = performance.now();
  const v = await fn();
  const s = { step: name, ms: Math.round(performance.now() - t0), ...(summary ? { result: summary(v) } : {}) };
  results.steps.push(s);
  log(name, JSON.stringify(s, big));
  return v;
}

async function main() {
  if ((await publicClient.getChainId()) !== 97) throw new Error("RPC is not chain 97");
  const bal = async () => ({
    owner: formatEther(await publicClient.getBalance({ address: ownerAcc.address })),
    agent: formatEther(await publicClient.getBalance({ address: agentAcc.address })),
  });
  results.balancesBefore = await bal();

  const ownerFhe = createNodeFhe({ publicClient, walletClient: wallet(ownerAcc), rpcUrl });
  const agentFhe = createNodeFhe({ publicClient, walletClient: wallet(agentAcc), rpcUrl });
  const merchantFhe = createNodeFhe({ publicClient, walletClient: wallet(merchantAcc), rpcUrl });
  await step("warm up 3 FHE clients", () => Promise.all([ownerFhe.warmUp(), agentFhe.warmUp(), merchantFhe.warmUp()]));

  const owner = createStipendOwner({ publicClient, walletClient: wallet(ownerAcc), fhe: ownerFhe });
  if (!(await owner.isAuthorized())) {
    const auth = await step("owner.authorize (setOperator, 1 day)", () => owner.authorize({ durationSeconds: 86_400 }), (r) => r);
    results.txs.setOperator = auth.txHash;
  }

  const created = await step(
    "owner.createAllowance (perTx 5, period 12/day, 10 payments/day)",
    () =>
      owner.createAllowance({
        agent: agentAcc.address,
        perTxCap: PER_TX,
        periodCap: PERIOD,
        periodSeconds: 86_400,
        expiresAt: Math.floor(Date.now() / 1000) + 86_400,
        maxPaymentsPerPeriod: 10,
        gasForAgent: parseEther("0.001"),
      }),
    (r) => r,
  );
  results.txs.createAllowance = created.txHash;
  results.allowanceId = created.id;
  const id = created.id;

  const on = await step("owner.setTripwire(true)", () => owner.setTripwire(id, true), (r) => r);
  results.txs.setTripwire = on.txHash;
  const st0 = await owner.getTripwireState(id);
  check(st0.enabled, "tripwire not enabled after setTripwire(true)");

  const merchant = createStipendMerchant({ publicClient, fhe: merchantFhe, store: new MemoryInvoiceStore() });
  const agent = createStipendAgent({ publicClient, walletClient: wallet(agentAcc), fhe: agentFhe, allowanceId: id, maxPrice: toBaseUnits("10") });

  const payAndRead = async (label: string, price: bigint) => {
    const invoice = await merchant.createInvoice(price, { allowanceId: id });
    const p = await step(`agent.pay ${label}`, () => agent.pay(invoice), (r) => ({ txHash: r.txHash, transferred: r.transferred }));
    const [byAgent, byMerchant] = await Promise.all([agent.decryptReceipt(p.transferred), merchantFhe.decryptUint64([{ handle: p.transferred, contractAddress: deployment.token }])]);
    results.steps.push({ step: `receipt of ${label}`, agentSees: byAgent, merchantSees: byMerchant[0] });
    log(`receipt of ${label}: agent ${byAgent}, merchant ${byMerchant[0]}`);
    return { txHash: p.txHash, agentSees: byAgent, merchantSees: byMerchant[0]! };
  };

  const a = await payAndRead("1.50 (within the caps, armed)", SMALL);
  results.txs.payArmed = a.txHash;
  check(a.agentSees === SMALL && a.merchantSees === SMALL, "the first 1.50 did not move");

  const b = await payAndRead("8.00 (over the per-payment cap: trips the wire)", OVER);
  results.txs.payOverCap = b.txHash;
  check(b.agentSees === 0n && b.merchantSees === 0n, "the over-cap payment moved funds");

  const c = await payAndRead("1.50 (within the caps, but the period is locked)", SMALL);
  results.txs.payLocked = c.txHash;
  check(c.agentSees === 0n && c.merchantSees === 0n, "the locked period still paid");

  const dec = await step("owner.decryptAllowance (caps, spending and tripwire in one request)", () => owner.decryptAllowance(id), (d) => ({
    perTxCap: d.perTxCap,
    periodCap: d.periodCap,
    spentInPeriod: d.spentInPeriod,
    tripwire: d.tripwire,
  }));
  check(dec.tripwire?.tripped === true, "owner does not see the tripwire as tripped");
  check(dec.spentInPeriod === SMALL, "spending should count only the first 1.50");

  const st1 = await owner.getTripwireState(id);
  results.trippedHandle = st1.armed;
  const refused = async (who: string, fhe: typeof agentFhe) =>
    fhe.decryptUint64([{ handle: st1.armed, contractAddress: deployment.stipend }]).then(
      (v) => `decrypted ${v[0]}`,
      (e: unknown) => (e instanceof NotEntitledError ? "NotEntitledError" : `${(e as Error)?.name}: ${(e as Error)?.message}`),
    ).then((r) => {
      results.steps.push({ step: `${who} decrypts the tripwire state (must be refused)`, result: r });
      log(`${who} on the tripwire: ${r}`);
      check(r === "NotEntitledError", `${who} on the tripwire: ${r}`);
    });
  await refused("agent", agentFhe);
  await refused("merchant", merchantFhe);

  const rearm = await step("owner.rearmTripwire", () => owner.rearmTripwire(id), (r) => r);
  results.txs.rearm = rearm.txHash;

  const d = await payAndRead("1.50 after the re-arm", SMALL);
  results.txs.payRearmed = d.txHash;
  check(d.agentSees === SMALL && d.merchantSees === SMALL, "the re-armed allowance did not pay");

  const dec2 = await step("owner.decryptAllowance after the re-arm", () => owner.decryptAllowance(id), (x) => ({ spentInPeriod: x.spentInPeriod, tripwire: x.tripwire }));
  check(dec2.tripwire?.tripped === false, "owner does not see the tripwire as armed after the re-arm");
  check(dec2.spentInPeriod === 2n * SMALL, "spending should be 3.00 after the re-arm");

  const rev = await step("owner.revoke (cleanup; operator kept)", () => owner.revoke(id), (r) => r);
  results.txs.revoke = rev.txHash;

  ownerFhe.dispose();
  agentFhe.dispose();
  merchantFhe.dispose();
  results.balancesAfter = await bal();
  results.finishedAt = new Date().toISOString();
}

main()
  .catch((e: unknown) => {
    fail(`exception: ${(e as Error)?.name}: ${String((e as Error)?.message).slice(0, 400)}`);
  })
  .finally(() => {
    const dir = join(HERE, "../results");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "tripwire-live.json");
    writeFileSync(file, JSON.stringify(results, big, 2));
    log("wrote", file);
    if (results.failures.length) {
      console.error(`[tripwire] ${results.failures.length} check(s) failed`);
      process.exit(1);
    }
    log("all checks passed");
    process.exit(0);
  });
