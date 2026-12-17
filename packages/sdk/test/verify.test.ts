import { describe, expect, it } from "vitest";
import { createStipendMerchant, newInvoiceSecret, VerificationError } from "../src/index.js";
import type { Invoice, StipendMerchantOptions } from "../src/index.js";
import { AGENT, D, FakeKms, MERCHANT, MockChain, OTHER, OWNER, paymentLog, randomTxHash } from "./helpers.js";

const PRICE = 1_500_000n;

function setup(opts: Partial<StipendMerchantOptions> = {}) {
  const kms = new FakeKms();
  const chain = new MockChain(kms);
  const merchant = createStipendMerchant({
    publicClient: chain.publicClient(),
    fhe: kms.client(MERCHANT.address),
    pollIntervalMs: 5,
    confirmationTimeoutMs: 50,
    receiptWaitMs: 50,
    ...opts,
  });
  /** A mined tx with one Payment log; defaults describe a correct payment of `amount` for `invoice`. */
  const pay = (
    invoice: Invoice,
    o: { amount?: bigint; address?: `0x${string}`; merchant?: `0x${string}`; invoiceId?: `0x${string}`; id?: bigint; status?: "success" | "reverted"; depth?: bigint } = {},
  ) => {
    const transferred = kms.register(o.amount ?? PRICE, [OWNER.address, o.merchant ?? MERCHANT.address, AGENT.address]);
    return chain.addReceipt({
      status: o.status ?? "success",
      blockNumber: chain.head - (o.depth ?? 5n) + 1n,
      logs: [
        paymentLog({
          ...(o.address ? { address: o.address } : {}),
          id: o.id ?? 1n,
          merchant: o.merchant ?? MERCHANT.address,
          invoiceId: o.invoiceId ?? invoice.invoiceId,
          transferred,
        }),
      ],
    });
  };
  return { kms, chain, merchant, pay };
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (e) {
    if (e instanceof VerificationError) return e.code;
    throw e;
  }
}

describe("verifyPayment", () => {
  it("accepts a correct, confirmed payment and settles the invoice", async () => {
    const { merchant, pay } = setup();
    const inv = await merchant.createInvoice(PRICE, { allowanceId: 1n });
    const tx = pay(inv);
    const v = await merchant.verifyPayment(tx, inv.invoiceId);
    expect(v.amount).toBe(PRICE);
    expect(v.allowanceId).toBe(1n);
    expect(v.confirmations).toBeGreaterThanOrEqual(3n);
    expect((await merchant.store.get(inv.invoiceId))?.state).toBe("paid");
  });

  it("accepts an overpayment", async () => {
    const { merchant, pay } = setup();
    const inv = await merchant.createInvoice(PRICE);
    expect((await merchant.verifyPayment(pay(inv, { amount: PRICE + 1n }), inv.invoiceId)).amount).toBe(PRICE + 1n);
  });

  it("rejects a Payment event from another contract (forged receipt)", async () => {
    const { merchant, pay } = setup();
    const inv = await merchant.createInvoice(PRICE);
    expect(await code(merchant.verifyPayment(pay(inv, { address: OTHER.address }), inv.invoiceId))).toBe("wrong_contract");
    expect((await merchant.store.get(inv.invoiceId))?.state).toBe("open");
  });

  it("rejects a payment to another merchant", async () => {
    const { merchant, pay } = setup();
    const inv = await merchant.createInvoice(PRICE);
    expect(await code(merchant.verifyPayment(pay(inv, { merchant: OTHER.address }), inv.invoiceId))).toBe("wrong_merchant");
  });

  it("rejects a payment for another invoice", async () => {
    const { merchant, pay } = setup();
    const inv = await merchant.createInvoice(PRICE);
    const other = await merchant.createInvoice(PRICE);
    expect(await code(merchant.verifyPayment(pay(inv, { invoiceId: other.invoiceId }), inv.invoiceId))).toBe("wrong_invoice");
  });

  it("rejects a payment from another allowance than the one the invoice is bound to", async () => {
    const { merchant, pay } = setup();
    const inv = await merchant.createInvoice(PRICE, { allowanceId: 1n });
    expect(await code(merchant.verifyPayment(pay(inv, { id: 2n }), inv.invoiceId))).toBe("wrong_allowance");
    expect((await merchant.store.get(inv.invoiceId))?.state).toBe("open");
  });

  it("binds an unbound invoice to the paying allowance at settlement", async () => {
    const { merchant, pay } = setup();
    const inv = await merchant.createInvoice(PRICE);
    await merchant.verifyPayment(pay(inv, { id: 9n }), inv.invoiceId);
    const rec = await merchant.store.get(inv.invoiceId);
    expect(rec?.paidByAllowanceId).toBe("9");
    expect(rec?.allowanceId).toBeUndefined(); // the issue-time binding is never rewritten
  });

  it("rejects a reused invoice, with the same or another transaction", async () => {
    const { merchant, pay } = setup();
    const inv = await merchant.createInvoice(PRICE);
    const tx = pay(inv);
    await merchant.verifyPayment(tx, inv.invoiceId);
    expect(await code(merchant.verifyPayment(tx, inv.invoiceId))).toBe("invoice_used");
    expect(await code(merchant.verifyPayment(pay(inv, { id: 2n }), inv.invoiceId))).toBe("invoice_used");
  });

  it("delivers once when two requests verify the same payment concurrently", async () => {
    const { merchant, pay } = setup();
    const inv = await merchant.createInvoice(PRICE);
    const tx = pay(inv);
    const results = await Promise.all([1, 2, 3].map(() => code(merchant.verifyPayment(tx, inv.invoiceId))));
    expect(results.filter((r) => r === "ok")).toHaveLength(1);
    expect(results.filter((r) => r === "invoice_used" || r === "invoice_busy")).toHaveLength(2);
  });

  it("rejects a payment that is not final yet (retryable), then accepts it once finalized", async () => {
    const { merchant, pay, chain } = setup();
    const inv = await merchant.createInvoice(PRICE);
    const tx = pay(inv, { depth: 1n });
    const e = await merchant.verifyPayment(tx, inv.invoiceId, { wait: false }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(VerificationError);
    expect((e as VerificationError).code).toBe("payment_unconfirmed");
    expect((e as VerificationError).retryable).toBe(true);
    expect(await code(merchant.verifyPayment(tx, inv.invoiceId, { wait: true }))).toBe("payment_unconfirmed");
    expect((await merchant.store.get(inv.invoiceId))?.state).toBe("open");
    chain.head += 2n;
    expect(await code(merchant.verifyPayment(tx, inv.invoiceId))).toBe("ok");
  });

  it("honours a custom confirmation depth", async () => {
    const { merchant, pay } = setup({ finality: { confirmations: 10 } });
    const inv = await merchant.createInvoice(PRICE);
    expect(await code(merchant.verifyPayment(pay(inv, { depth: 9n }), inv.invoiceId))).toBe("payment_unconfirmed");
    expect(await code(merchant.verifyPayment(pay(inv, { depth: 10n }), inv.invoiceId))).toBe("ok");
  });

  it("falls back to 15 confirmations when the RPC has no `finalized` tag", async () => {
    const { merchant, pay, chain } = setup();
    chain.supportsFinalized = false;
    const inv = await merchant.createInvoice(PRICE);
    const v1 = await code(merchant.verifyPayment(pay(inv, { depth: 14n }), inv.invoiceId));
    expect(v1).toBe("payment_unconfirmed");
    const v = await merchant.verifyPayment(pay(inv, { depth: 15n }), inv.invoiceId);
    expect(v.finality).toBe("confirmations");
  });

  it("reports finality by the finalized block by default", async () => {
    const { merchant, pay } = setup();
    const inv = await merchant.createInvoice(PRICE);
    expect((await merchant.verifyPayment(pay(inv), inv.invoiceId)).finality).toBe("finalized");
  });

  it("rejects a receipt dropped by a reorg while waiting (retryable), invoice stays open", async () => {
    const { merchant, pay, chain } = setup();
    const inv = await merchant.createInvoice(PRICE);
    const tx = pay(inv, { depth: 1n });
    let n = 0;
    chain.onFinalizedQuery = () => {
      if (++n === 1) {
        chain.receipts.delete(tx.toLowerCase());
        chain.head += 5n;
      }
    };
    const e = await merchant.verifyPayment(tx, inv.invoiceId).catch((x: unknown) => x);
    expect((e as VerificationError).code).toBe("payment_reorged");
    expect((e as VerificationError).retryable).toBe(true);
    expect((await merchant.store.get(inv.invoiceId))?.state).toBe("open");
  });

  it("rejects a receipt that moved to another block while waiting", async () => {
    const { merchant, pay, chain } = setup();
    const inv = await merchant.createInvoice(PRICE);
    const tx = pay(inv, { depth: 1n });
    chain.onFinalizedQuery = () => {
      const r = chain.receipts.get(tx.toLowerCase())!;
      chain.receipts.set(tx.toLowerCase(), { ...r, blockHash: `0x${"77".repeat(32)}`, blockNumber: r.blockNumber + 1n });
      chain.head += 5n;
      chain.onFinalizedQuery = undefined;
    };
    expect(await code(merchant.verifyPayment(tx, inv.invoiceId))).toBe("payment_reorged");
  });

  it("rejects a receipt whose block is not the canonical one", async () => {
    const { merchant, pay, chain } = setup();
    const inv = await merchant.createInvoice(PRICE);
    const tx = pay(inv);
    chain.canonical.set(chain.receipts.get(tx.toLowerCase())!.blockNumber, `0x${"66".repeat(32)}`);
    expect(await code(merchant.verifyPayment(tx, inv.invoiceId))).toBe("payment_reorged");
  });

  it("rejects a failed (reverted) transaction", async () => {
    const { merchant, pay } = setup();
    const inv = await merchant.createInvoice(PRICE);
    expect(await code(merchant.verifyPayment(pay(inv, { status: "reverted" }), inv.invoiceId))).toBe("payment_reverted");
  });

  it("rejects an unknown transaction (retryable) and an unknown invoice", async () => {
    const { merchant } = setup();
    const inv = await merchant.createInvoice(PRICE);
    expect(await code(merchant.verifyPayment(randomTxHash(), inv.invoiceId))).toBe("payment_not_found");
    expect(await code(merchant.verifyPayment(randomTxHash(), `0x${"00".repeat(32)}`))).toBe("invoice_not_found");
  });

  it("rejects a transaction without any Payment event", async () => {
    const { merchant, chain } = setup();
    const inv = await merchant.createInvoice(PRICE);
    const tx = chain.addReceipt({ status: "success", blockNumber: chain.head - 5n, logs: [] });
    expect(await code(merchant.verifyPayment(tx, inv.invoiceId))).toBe("no_payment_event");
  });

  it("refuses a receipt that decrypts to 0 and settles the invoice as refused", async () => {
    const { merchant, pay } = setup();
    const inv = await merchant.createInvoice(PRICE);
    const tx = pay(inv, { amount: 0n });
    expect(await code(merchant.verifyPayment(tx, inv.invoiceId))).toBe("payment_refused");
    expect((await merchant.store.get(inv.invoiceId))?.state).toBe("refused");
    expect(await code(merchant.verifyPayment(tx, inv.invoiceId))).toBe("invoice_used");
  });

  it("refuses a receipt below the price", async () => {
    const { merchant, pay } = setup();
    const inv = await merchant.createInvoice(PRICE);
    expect(await code(merchant.verifyPayment(pay(inv, { amount: PRICE - 1n }), inv.invoiceId))).toBe("underpaid");
  });

  it("refuses a payment mined after the invoice expired", async () => {
    const { merchant, pay, chain } = setup();
    const inv = await merchant.createInvoice(PRICE, { ttlSeconds: 60 });
    chain.timestamp = BigInt(inv.expiresAt + 1);
    expect(await code(merchant.verifyPayment(pay(inv), inv.invoiceId))).toBe("paid_after_expiry");
  });

  it("refuses an RPC on another chain", async () => {
    const { merchant, pay, chain } = setup();
    const inv = await merchant.createInvoice(PRICE);
    chain.chainId = 56;
    expect(await code(merchant.verifyPayment(pay(inv), inv.invoiceId))).toBe("wrong_chain");
  });

  it("refuses an invoice for another resource or a lower price", async () => {
    const { merchant, pay } = setup();
    const cheap = await merchant.createInvoice(1n, { resource: "/api/cheap" });
    const tx = pay(cheap, { amount: 1n });
    expect(await code(merchant.verifyPayment(tx, cheap.invoiceId, { resource: "/api/premium" }))).toBe("resource_mismatch");
    expect(await code(merchant.verifyPayment(tx, cheap.invoiceId, { resource: "/api/cheap", minPrice: 5n }))).toBe("resource_mismatch");
  });

  it("reopens the invoice when decryption is not ready, then accepts on retry", async () => {
    const { merchant, pay, kms, chain } = setup({ decryptTimeoutMs: 1 });
    const inv = await merchant.createInvoice(PRICE);
    const tx = pay(inv);
    const handle = chain.receipts.get(tx.toLowerCase())!.logs[0]!.data.slice(0, 66);
    kms.notReady.set(handle.toLowerCase(), 1);
    expect(await code(merchant.verifyPayment(tx, inv.invoiceId))).toBe("decryption_failed");
    expect((await merchant.store.get(inv.invoiceId))?.state).toBe("open");
    expect(await code(merchant.verifyPayment(tx, inv.invoiceId))).toBe("ok");
  });

  it("a reopened claim does not keep the claimant's allowance binding", async () => {
    const { merchant, pay, kms, chain } = setup({ decryptTimeoutMs: 1 });
    const inv = await merchant.createInvoice(PRICE); // unbound
    const tx9 = pay(inv, { id: 9n });
    kms.notReady.set(chain.receipts.get(tx9.toLowerCase())!.logs[0]!.data.slice(0, 66).toLowerCase(), 5);
    expect(await code(merchant.verifyPayment(tx9, inv.invoiceId))).toBe("decryption_failed");
    const rec = await merchant.store.get(inv.invoiceId);
    expect(rec?.state).toBe("open");
    expect(rec?.paidByAllowanceId).toBeUndefined();
    expect(rec?.txHash).toBeUndefined();
    expect(rec?.allowanceId).toBeUndefined();
    // Another allowance's payment for the same invoice can still settle it.
    const v = await merchant.verifyPayment(pay(inv, { id: 4n }), inv.invoiceId);
    expect(v.allowanceId).toBe(4n);
  });

  it("maps a receipt this merchant cannot decrypt (not_entitled) to wrong_merchant and reopens", async () => {
    const { merchant, kms, chain } = setup();
    const inv = await merchant.createInvoice(PRICE);
    const transferred = kms.register(PRICE, [OWNER.address, AGENT.address]); // merchant not on the ACL
    const tx = chain.addReceipt({
      status: "success",
      blockNumber: chain.head - 4n,
      logs: [paymentLog({ id: 1n, merchant: MERCHANT.address, invoiceId: inv.invoiceId, transferred })],
    });
    expect(await code(merchant.verifyPayment(tx, inv.invoiceId))).toBe("wrong_merchant");
    expect((await merchant.store.get(inv.invoiceId))?.state).toBe("open");
  });

  it("verifyProof refuses a proof without the invoice secret and touches nothing", async () => {
    const { merchant, pay } = setup();
    const inv = await merchant.createInvoice(PRICE);
    const tx = pay(inv);
    const wrong = newInvoiceSecret().secret;
    expect(await code(merchant.verifyProof({ txHash: tx, invoiceId: inv.invoiceId, secret: wrong }))).toBe("invalid_payment_proof");
    expect((await merchant.store.get(inv.invoiceId))?.state).toBe("open");
    expect((await merchant.verifyProof({ txHash: tx, invoiceId: inv.invoiceId, secret: inv.secret })).amount).toBe(PRICE);
  });

  it("bounds the wait for an unknown transaction", async () => {
    const { merchant } = setup({ receiptWaitMs: 30, pollIntervalMs: 10, confirmationTimeoutMs: 10_000 });
    const inv = await merchant.createInvoice(PRICE);
    const t0 = Date.now();
    expect(await code(merchant.verifyPayment(randomTxHash(), inv.invoiceId))).toBe("payment_not_found");
    expect(Date.now() - t0).toBeLessThan(1_000);
  });

  it("prunes records long expired, never one being verified", async () => {
    const { merchant } = setup({ retentionSeconds: 10 });
    const old = await merchant.createInvoice(PRICE, { ttlSeconds: -100 });
    const busy = await merchant.createInvoice(PRICE, { ttlSeconds: -100 });
    await merchant.store.transition(busy.invoiceId, ["open"], "verifying");
    const fresh = await merchant.createInvoice(PRICE);
    expect(await merchant.prune()).toBe(1);
    expect(await merchant.store.get(old.invoiceId)).toBeUndefined();
    expect(await merchant.store.get(busy.invoiceId)).toBeDefined();
    expect(await merchant.store.get(fresh.invoiceId)).toBeDefined();
    // A pruned invoice is never delivered.
    expect(await code(merchant.verifyPayment(randomTxHash(), old.invoiceId))).toBe("invoice_not_found");
  });

  it("checks the event address with the configured deployment", async () => {
    const { merchant, pay } = setup();
    expect(merchant.deployment.stipend).toBe(D.stipend);
    const inv = await merchant.createInvoice(PRICE);
    expect(await code(merchant.verifyPayment(pay(inv, { address: D.token }), inv.invoiceId))).toBe("wrong_contract");
  });
});
