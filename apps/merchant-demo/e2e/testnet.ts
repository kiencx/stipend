// SDK end-to-end run on BSC testnet (chain 97) against the deployed Stipend v2. `pnpm e2e:testnet` from the repo root.
//
// Story: owner funds (faucet; cooldown is skipped) -> authorize (setOperator, short until) -> createAllowance
// (caps 5 per payment, 12 per day, encrypted) -> the agent calls the merchant server, gets 402, pays, retries and gets
// the data -> replaying the proof is refused (observer and buyer) -> the proof-binding race (finding S1 in
// docs/security-review.md: an observer presents the public payment before the buyer) is refused and the buyer still
// gets the data -> a price above the agent's guard is refused client-side (no tx) -> an over-cap purchase (8 > 5)
// is paid on chain but moves 0, the merchant decrypts 0 and refuses -> the owner decrypts caps and spending and lists
// the payments -> the agent is refused on the caps.
//
// Exit code 0 only if every expectation held. Results (tx hashes, timings, no keys, no amounts beyond the scripted
// prices) go to apps/merchant-demo/results/g2-e2e-live.json.
//
// Keys from the root .env: DEPLOYER_PRIVATE_KEY (owner), SPIKE_AGENT_PRIVATE_KEY (agent), SPIKE_MERCHANT_PRIVATE_KEY
// (merchant). No key is printed or written.
import { mkdirSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, formatEther, http } from "viem";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  ALLOWANCE_HEADER,
  PAYMENT_HEADER,
  NotEntitledError,
  PaymentRejectedError,
  PriceLimitError,
  bscTestnet,
  encodePaymentHeader,
  createStipendAgent,
  createStipendMerchant,
  createStipendOwner,
  DEFAULT_RPC_URL,
  deployment,
  toBaseUnits,
} from "@stipend-protocol/sdk";
import type { FetchWithPayEvent } from "@stipend-protocol/sdk";
import { createNodeFhe, FileInvoiceStore } from "@stipend-protocol/sdk/node";
import { createMerchantServer } from "../src/server.js";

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
const DATA_PRICE = toBaseUnits("1.5");
const PREMIUM_PRICE = toBaseUnits("8"); // over the per-payment cap
const AGENT_GUARD = toBaseUnits("10");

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
const log = (...a: unknown[]) => console.log("[e2e]", ...a);
const fail = (what: string) => {
  results.failures.push(what);
  console.error("[e2e] FAILED:", what);
};
const check = (ok: boolean, what: string) => {
  if (!ok) fail(what);
};
async function step<T>(name: string, fn: () => Promise<T>, summary?: (v: T) => unknown): Promise<T> {
  const t0 = performance.now();
  const v = await fn();
  const ms = Math.round(performance.now() - t0);
  const s = { step: name, ms, ...(summary ? { result: summary(v) } : {}) };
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
  log("tBNB before", results.balancesBefore);

  const ownerFhe = createNodeFhe({ publicClient, walletClient: wallet(ownerAcc), rpcUrl });
  const agentFhe = createNodeFhe({ publicClient, walletClient: wallet(agentAcc), rpcUrl });
  const merchantFhe = createNodeFhe({ publicClient, walletClient: wallet(merchantAcc), rpcUrl });
  await step("warm up 3 FHE clients in parallel (keys + Sepolia check + transport key pairs)", () =>
    Promise.all([ownerFhe.warmUp(), agentFhe.warmUp(), merchantFhe.warmUp()]),
  );

  const owner = createStipendOwner({ publicClient, walletClient: wallet(ownerAcc), fhe: ownerFhe });

  // 1. Test funds.
  const funds = await step("owner.getTestFunds (faucet)", () => owner.getTestFunds(), (r) => r);
  if (funds.claimed) results.txs.faucetClaim = funds.txHash;

  // 2. Operator, short.
  const auth = await step("owner.authorize (setOperator, 2 days)", () => owner.authorize({ durationSeconds: 2 * 86400 }), (r) => r);
  results.txs.setOperator = auth.txHash;
  check(await owner.isAuthorized(), "Stipend is not the owner's operator after authorize");

  // 3. Allowance.
  const created = await step(
    "owner.createAllowance (perTx 5, period 12/day, 10 payments/day, encrypted caps in one proof)",
    () =>
      owner.createAllowance({
        agent: agentAcc.address,
        perTxCap: PER_TX,
        periodCap: PERIOD,
        periodSeconds: 86_400,
        expiresAt: Math.floor(Date.now() / 1000) + 2 * 86_400,
        maxPaymentsPerPeriod: 10,
      }),
    (r) => r,
  );
  results.txs.createAllowance = created.txHash;
  results.allowanceId = created.id;

  // 4. Merchant server.
  const merchant = createStipendMerchant({
    publicClient,
    fhe: merchantFhe,
    store: new FileInvoiceStore(join(HERE, `../.data/e2e-invoices-${Date.now()}.json`)),
  });
  const serverLog: string[] = [];
  const server = createMerchantServer({
    merchant,
    log: (l) => {
      serverLog.push(l);
      log("merchant:", l);
    },
    products: [
      { path: "/api/data", price: DATA_PRICE, description: "BNB/USD reference quote", data: () => ({ pair: "BNB/USD", price: "612.40" }) },
      { path: "/api/premium", price: PREMIUM_PRICE, description: "premium dataset", data: () => ({ dataset: "premium" }) },
    ],
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const agent = createStipendAgent({ publicClient, walletClient: wallet(agentAcc), fhe: agentFhe, allowanceId: created.id });

  // 5. Buy the data: 402 -> pay -> retry -> 200.
  const timeline = (events: { at: number; e: FetchWithPayEvent }[], t0: number) =>
    events.map(({ at, e }) => ({
      type: e.type,
      atMs: Math.round(at - t0),
      ...(e.type === "paid" ? { txHash: e.payment.txHash, encryptMs: e.payment.timings.encryptMs, txMs: e.payment.timings.txMs } : {}),
      ...(e.type === "pending" ? { reason: e.reason } : {}),
      ...(e.type === "done" || e.type === "payment_required" ? { status: e.status } : {}),
    }));
  {
    const events: { at: number; e: FetchWithPayEvent }[] = [];
    const t0 = performance.now();
    const res = await agent.fetchWithPay(`${base}/api/data`, undefined, {
      maxPrice: AGENT_GUARD,
      onEvent: (e) => events.push({ at: performance.now(), e }),
    });
    const body = (await res.json()) as { data?: unknown; receipt?: { txHash: Hex; invoiceId: Hex } };
    const tl = timeline(events, t0);
    const paidAt = tl.find((x) => x.type === "paid")?.atMs ?? 0;
    const s = {
      step: "agent.fetchWithPay /api/data (price 1.5): 402 -> pay -> retry",
      ms: Math.round(performance.now() - t0),
      status: res.status,
      timeline: tl,
      merchantVerifyMs: (tl.find((x) => x.type === "done")?.atMs ?? 0) - paidAt,
      receipt: body.receipt,
    };
    results.steps.push(s);
    log(JSON.stringify(s));
    check(res.status === 200, `/api/data returned ${res.status}`);
    check(JSON.stringify(body.data) === JSON.stringify({ pair: "BNB/USD", price: "612.40" }), "/api/data body differs");
    const paid = events.find((x) => x.e.type === "paid")?.e;
    if (paid?.type === "paid") {
      results.txs.payData = paid.payment.txHash;
      results.dataPayment = paid.payment;
    } else fail("no payment event for /api/data");

    // 6. Replays of the settled payment. An observer only has the public {txHash, invoiceId}; the buyer has the
    //    secret too. Neither gets the data again.
    const paidPayment = paid?.type === "paid" ? paid.payment : undefined;
    if (paidPayment) {
      const observer = await fetch(`${base}/api/data`, {
        headers: { [PAYMENT_HEADER]: JSON.stringify({ txHash: paidPayment.txHash, invoiceId: paidPayment.invoiceId }) },
      });
      results.steps.push({ step: "observer replays the public {txHash, invoiceId}", status: observer.status });
      check(observer.status === 400 || observer.status === 402, `observer replay answered ${observer.status}`);
      const buyer = await fetch(`${base}/api/data`, {
        headers: { [PAYMENT_HEADER]: encodePaymentHeader(paidPayment.proof), [ALLOWANCE_HEADER]: created.id.toString() },
      });
      const rb = (await buyer.json()) as { reason?: string; invoice?: { invoiceId: string } };
      results.steps.push({ step: "buyer replays its full proof", status: buyer.status, reason: rb.reason });
      check(buyer.status === 402 && rb.reason === "invoice_used", `buyer replay answered ${buyer.status} ${rb.reason}`);
      check(rb.invoice?.invoiceId !== paidPayment.invoiceId, "replay got the old invoice back");
    }
  }

  // 6b. The proof-binding attack (finding S1), live: between the buyer's payment and its retry, an observer presents the public
  //     {txHash, invoiceId} (with a made-up secret). It must get a plain 402, the invoice must stay open, and the
  //     buyer must then get the data.
  {
    const first = await fetch(`${base}/api/data`, { headers: { [ALLOWANCE_HEADER]: created.id.toString() } });
    const fb = (await first.json()) as { invoice: unknown };
    const payment = await agent.pay(fb.invoice, { maxPrice: AGENT_GUARD });
    results.txs.payRace = payment.txHash;
    const forged = await fetch(`${base}/api/data`, {
      headers: {
        [PAYMENT_HEADER]: encodePaymentHeader({ txHash: payment.txHash, invoiceId: payment.invoiceId, secret: `0x${"11".repeat(32)}` }),
      },
    });
    const forgedBody = (await forged.json()) as { reason?: string; data?: unknown; invoice?: { invoiceId: string } };
    const stateAfter = (await merchant.store.get(payment.invoiceId))?.state;
    const buyer = await fetch(`${base}/api/data`, {
      headers: { [PAYMENT_HEADER]: encodePaymentHeader(payment.proof), [ALLOWANCE_HEADER]: created.id.toString() },
    });
    const buyerBody = (await buyer.json()) as { data?: unknown };
    results.steps.push({
      step: "proof-binding race: observer presents the public payment before the buyer",
      payTx: payment.txHash,
      observer: { status: forged.status, reason: forgedBody.reason, gotData: forgedBody.data !== undefined, echoedInvoice: forgedBody.invoice?.invoiceId === payment.invoiceId },
      invoiceStateAfterObserver: stateAfter,
      buyerStatus: buyer.status,
    });
    check(forged.status === 402 && forgedBody.reason === "invalid_payment_proof" && forgedBody.data === undefined, "observer was not refused");
    check(forgedBody.invoice?.invoiceId !== payment.invoiceId, "observer got the stored invoice back");
    check(stateAfter === "open", `invoice state after the observer: ${stateAfter}`);
    check(buyer.status === 200 && buyerBody.data !== undefined, `buyer after the observer got ${buyer.status}`);
  }

  // 7. Client-side price guard: premium costs 8, guard 2 -> no transaction.
  {
    const nonce0 = await publicClient.getTransactionCount({ address: agentAcc.address });
    const e = await agent.fetchWithPay(`${base}/api/premium`, undefined, { maxPrice: toBaseUnits("2") }).catch((x: unknown) => x);
    const nonce1 = await publicClient.getTransactionCount({ address: agentAcc.address });
    results.steps.push({ step: "agent guard: /api/premium (8) with maxPrice 2", error: (e as Error)?.name, txSent: nonce1 !== nonce0 });
    check(e instanceof PriceLimitError, "price guard did not throw PriceLimitError");
    check(nonce0 === nonce1, "a transaction was sent despite the price guard");
  }

  // 8. Over-cap purchase: premium 8 > perTx 5. Paid on chain, moves 0, merchant refuses after decrypting 0.
  let premiumTx: Hex | undefined;
  let premiumTransferred: Hex | undefined;
  {
    const events: { at: number; e: FetchWithPayEvent }[] = [];
    const t0 = performance.now();
    const e = await agent
      .fetchWithPay(`${base}/api/premium`, undefined, { maxPrice: AGENT_GUARD, onEvent: (ev) => events.push({ at: performance.now(), e: ev }) })
      .catch((x: unknown) => x);
    const tl = timeline(events, t0);
    const s = {
      step: "agent.fetchWithPay /api/premium (price 8 > per-payment cap 5)",
      ms: Math.round(performance.now() - t0),
      error: (e as Error)?.name,
      reason: (e as PaymentRejectedError)?.reason,
      timeline: tl,
    };
    results.steps.push(s);
    log(JSON.stringify(s));
    check(e instanceof PaymentRejectedError && e.reason === "payment_refused", "over-cap purchase was not refused with payment_refused");
    const paid = events.find((x) => x.e.type === "paid")?.e;
    if (paid?.type === "paid") {
      premiumTx = paid.payment.txHash;
      premiumTransferred = paid.payment.transferred;
      results.txs.payPremiumOverCap = paid.payment.txHash;
    } else fail("no on-chain payment for the over-cap purchase");
  }

  // 9. Agent decrypts its own receipts: 1.5 and 0.
  const dataTransferred = (results.dataPayment as { transferred: Hex } | undefined)?.transferred;
  if (dataTransferred && premiumTransferred) {
    const [a, b] = await step("agent decrypts its own two receipts (token context)", async () => [
      await agent.decryptReceipt(dataTransferred),
      await agent.decryptReceipt(premiumTransferred!),
    ]);
    check(a === DATA_PRICE, "agent's data receipt is not 1.5");
    check(b === 0n, "agent's premium receipt is not 0");
  }

  // 10. Owner decrypts caps and spending; lists payments.
  const dec = await step("owner.decryptAllowance (Stipend context)", () => owner.decryptAllowance(created.id), (d) => ({
    perTxCap: d.perTxCap,
    periodCap: d.periodCap,
    spentInPeriod: d.spentInPeriod,
    lifetimeSpent: d.lifetimeSpent,
    paymentsInPeriod: d.info.paymentsInPeriod,
  }));
  check(dec.perTxCap === PER_TX && dec.periodCap === PERIOD, "decrypted caps differ");
  check(dec.spentInPeriod === 2n * DATA_PRICE && dec.lifetimeSpent === 2n * DATA_PRICE, "spent is not 3 (only the two accepted payments count)");
  check(dec.info.paymentsInPeriod === 3, `paymentsInPeriod = ${dec.info.paymentsInPeriod}, expected 3 (refused attempts count)`);

  const payments = await step(
    "owner.listPayments (events)",
    () => owner.listPayments({ allowanceId: created.id, fromBlock: created.blockNumber }),
    (p) => p.map((x) => ({ tx: x.txHash, merchant: x.merchant, index: x.paymentIndex })),
  );
  check(payments.length === 3, `listPayments found ${payments.length}, expected 3`);
  check(payments[2]?.txHash === premiumTx, "listPayments order/tx mismatch");
  const amounts = await step("owner.decryptPayments (token context)", () => owner.decryptPayments(payments), (v) => v.length);
  check(amounts[0] === DATA_PRICE && amounts[1] === DATA_PRICE && amounts[2] === 0n, "owner's decrypted receipts differ");

  // 11. Agent cannot decrypt the caps.
  const refusal = await agent.decryptAllowance().then(
    () => "DECRYPTED",
    (e: unknown) => (e instanceof NotEntitledError ? "NotEntitledError" : `${(e as Error)?.name}: ${(e as Error)?.message}`),
  );
  results.steps.push({ step: "agent.decryptAllowance (must be refused)", result: refusal });
  log("agent on caps:", refusal);
  check(refusal === "NotEntitledError", `agent on caps: ${refusal}`);

  server.close();
  ownerFhe.dispose();
  agentFhe.dispose();
  merchantFhe.dispose();
  results.serverLog = serverLog;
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
    const file = join(dir, "g2-e2e-live.json");
    writeFileSync(file, JSON.stringify(results, big, 2));
    log("wrote", file);
    if (results.failures.length) {
      console.error(`[e2e] ${results.failures.length} check(s) failed`);
      process.exit(1);
    }
    log("all checks passed");
    process.exit(0);
  });
