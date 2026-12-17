// Hardening from the SDK review's non-blocking notes (finality floor, finalized re-probe, torn journal line, proof on a broadcast
// payment whose receipt failed, expectedPayTo) and the stateless signed-invoice mode used by the web app.
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { keccak256, toHex } from "viem";
import type { Hex } from "viem";
import {
  ALLOWANCE_HEADER,
  ConfigError,
  InvoiceError,
  PAYMENT_HEADER,
  SIGNED_INVOICE_VERSION,
  TransactionError,
  VerificationError,
  createSignedInvoiceCodec,
  createStipendAgent,
  createStipendMerchant,
  encodePaymentHeader,
  invoiceIdOf,
  parseInvoice,
} from "../src/index.js";
import type { IssuedInvoice, PaymentProof, StipendMerchantOptions } from "../src/index.js";
import { FileInvoiceStore } from "../src/node.js";
import { AGENT, D, FakeKms, MERCHANT, MockChain, OTHER, OWNER, paymentLog } from "./helpers.js";

const PRICE = 1_500_000n;
const KEY = keccak256(toHex("test signed-invoice key")) as Hex;

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "ok";
  } catch (e) {
    if (e instanceof VerificationError || e instanceof InvoiceError || e instanceof ConfigError) return e.code;
    throw e;
  }
}

function base(opts: Partial<StipendMerchantOptions> = {}) {
  const kms = new FakeKms();
  const chain = new MockChain(kms);
  chain.allowances.set(1n, { owner: OWNER.address, agent: AGENT.address });
  const merchant = createStipendMerchant({
    publicClient: chain.publicClient(),
    fhe: kms.client(MERCHANT.address),
    pollIntervalMs: 5,
    confirmationTimeoutMs: 60,
    receiptWaitMs: 30,
    ...opts,
  });
  const payAt = (invoiceId: Hex, o: { amount?: bigint; id?: bigint; depth?: bigint; merchant?: Hex } = {}) => {
    const transferred = kms.register(o.amount ?? PRICE, [OWNER.address, o.merchant ?? MERCHANT.address, AGENT.address]);
    return chain.addReceipt({
      status: "success",
      blockNumber: chain.head - (o.depth ?? 5n) + 1n,
      logs: [paymentLog({ id: o.id ?? 1n, merchant: o.merchant ?? MERCHANT.address, invoiceId, transferred })],
    });
  };
  return { kms, chain, merchant, payAt };
}

describe("finality: confirmation floor in finalized mode", () => {
  it("does not accept a block the RPC calls finalized until it has minConfirmations", async () => {
    const { chain, merchant, payAt } = base();
    chain.finalizedLag = -1n; // the RPC's `finalized` is past its own head (seen on chain 97 behind a load balancer)
    const inv = await merchant.createInvoice(PRICE);
    const tx = payAt(inv.invoiceId, { depth: 1n }); // mined in the head block: 1 confirmation
    expect(await code(merchant.verifyPayment(tx, inv.invoiceId, { wait: false }))).toBe("payment_unconfirmed");
    chain.head += 2n; // now 3 confirmations
    const v = await merchant.verifyPayment(tx, inv.invoiceId, { wait: false });
    expect(v.finality).toBe("finalized");
    expect(v.confirmations).toBe(3n);
  });

  it("honours a custom floor", async () => {
    const { chain, merchant, payAt } = base({ minConfirmations: 6 });
    chain.finalizedLag = 0n;
    const inv = await merchant.createInvoice(PRICE);
    const tx = payAt(inv.invoiceId, { depth: 5n });
    expect(await code(merchant.verifyPayment(tx, inv.invoiceId, { wait: false }))).toBe("payment_unconfirmed");
    chain.head += 1n;
    expect((await merchant.verifyPayment(tx, inv.invoiceId, { wait: false })).confirmations).toBe(6n);
  });

  it("rejects minConfirmations < 1", () => {
    const kms = new FakeKms();
    expect(() => createStipendMerchant({ publicClient: new MockChain(kms).publicClient(), fhe: kms.client(MERCHANT.address), minConfirmations: 0 })).toThrow(ConfigError);
  });
});

describe("finality: `finalized` is re-probed after a failure", () => {
  it("falls back to the depth rule, then uses `finalized` again once the re-probe interval passed", async () => {
    const { chain, merchant, payAt } = base({ finalizedReprobeMs: 0 });
    chain.supportsFinalized = false;
    const inv1 = await merchant.createInvoice(PRICE);
    expect((await merchant.verifyPayment(payAt(inv1.invoiceId, { depth: 20n }), inv1.invoiceId, { wait: false })).finality).toBe("confirmations");
    chain.supportsFinalized = true;
    const inv2 = await merchant.createInvoice(PRICE);
    expect((await merchant.verifyPayment(payAt(inv2.invoiceId, { depth: 20n }), inv2.invoiceId, { wait: false })).finality).toBe("finalized");
  });

  it("keeps the depth rule until the interval passed (default 60 s)", async () => {
    const { chain, merchant, payAt } = base();
    chain.supportsFinalized = false;
    const inv1 = await merchant.createInvoice(PRICE);
    await merchant.verifyPayment(payAt(inv1.invoiceId, { depth: 20n }), inv1.invoiceId, { wait: false });
    chain.supportsFinalized = true;
    const inv2 = await merchant.createInvoice(PRICE);
    const v = await merchant.verifyPayment(payAt(inv2.invoiceId, { depth: 20n }), inv2.invoiceId, { wait: false });
    expect(v.finality).toBe("confirmations");
    // and the depth rule still needs its 15 blocks
    const inv3 = await merchant.createInvoice(PRICE);
    expect(await code(merchant.verifyPayment(payAt(inv3.invoiceId, { depth: 5n }), inv3.invoiceId, { wait: false }))).toBe("payment_unconfirmed");
  });

  it("a transient `finalized` failure after it once worked still settles on depth", async () => {
    const { chain, merchant, payAt } = base({ finalizedReprobeMs: 0 });
    const inv1 = await merchant.createInvoice(PRICE);
    expect((await merchant.verifyPayment(payAt(inv1.invoiceId), inv1.invoiceId, { wait: false })).finality).toBe("finalized");
    chain.supportsFinalized = false;
    const inv2 = await merchant.createInvoice(PRICE);
    expect((await merchant.verifyPayment(payAt(inv2.invoiceId, { depth: 16n }), inv2.invoiceId, { wait: false })).finality).toBe("confirmations");
  });
});

describe("FileInvoiceStore: torn journal", () => {
  const dir = mkdtempSync(join(tmpdir(), "stipend-g3-store-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const record = (b: string) => ({
    invoice: {
      scheme: "stipend-fhe" as const, chainId: 97, stipend: D.stipend, token: D.token, payTo: MERCHANT.address,
      invoiceId: keccak256(toHex(b)), price: "1", expiresAt: Math.floor(Date.now() / 1000) + 300,
    },
    state: "open" as const, createdAt: Date.now(), updatedAt: Date.now(),
  });

  it("drops a torn LAST line and rewrites the journal cleanly", async () => {
    const path = join(dir, "torn.jsonl");
    const s1 = new FileInvoiceStore(path);
    const a = record("a");
    await s1.put(a);
    await s1.transition(a.invoice.invoiceId, ["open"], "paid");
    appendFileSync(path, '{"id":"0xdead","r":{"invoice":{"scheme":"sti'); // crash mid-append
    const s2 = new FileInvoiceStore(path);
    expect((await s2.get(a.invoice.invoiceId))?.state).toBe("paid");
    expect(s2.size).toBe(1);
    for (const line of readFileSync(path, "utf8").split("\n").filter(Boolean)) expect(() => JSON.parse(line)).not.toThrow();
  });

  it("refuses to load a journal with a bad line in the middle", async () => {
    const path = join(dir, "corrupt.jsonl");
    const s1 = new FileInvoiceStore(path);
    await s1.put(record("b"));
    const good = readFileSync(path, "utf8");
    writeFileSync(path, `${good}not json\n${good}`);
    expect(() => new FileInvoiceStore(path)).toThrow(/corrupt at line 2/);
  });
});

function agentSetup(opts: { expectedPayTo?: Hex | Hex[] } = {}) {
  const kms = new FakeKms();
  const chain = new MockChain(kms);
  chain.allowances.set(1n, { owner: OWNER.address, agent: AGENT.address });
  const merchant = createStipendMerchant({ publicClient: chain.publicClient(), fhe: kms.client(MERCHANT.address), pollIntervalMs: 5, confirmationTimeoutMs: 50, receiptWaitMs: 50 });
  const gate = merchant.requirePayment({ price: PRICE });
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => gate.handle(new Request(input, init), async () => Response.json({ ok: true }))) as typeof fetch;
  const agent = createStipendAgent({
    publicClient: chain.publicClient(),
    walletClient: chain.walletClient(AGENT),
    fhe: kms.client(AGENT.address),
    allowanceId: 1n,
    fetch: fetchImpl,
    ...(opts.expectedPayTo !== undefined ? { expectedPayTo: opts.expectedPayTo } : {}),
  });
  return { kms, chain, merchant, agent };
}

describe("agent: expectedPayTo", () => {
  it("refuses an invoice for an unexpected merchant before encrypting or sending anything", async () => {
    const { agent, chain } = agentSetup({ expectedPayTo: OTHER.address });
    const err = await agent.fetchWithPay("https://m.test/x", undefined, { maxPrice: PRICE }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InvoiceError);
    expect((err as InvoiceError).message).toMatch(/expectedPayTo/);
    expect(chain.sent).toHaveLength(0);
  });

  it("accepts a listed merchant (case-insensitive, list form)", async () => {
    const { agent } = agentSetup({ expectedPayTo: [OTHER.address, MERCHANT.address.toLowerCase() as Hex] });
    expect((await agent.fetchWithPay("https://m.test/x", undefined, { maxPrice: PRICE })).status).toBe(200);
  });

  it("a per-call list is checked in addition to the agent's (cannot widen it)", async () => {
    const { agent, chain } = agentSetup({ expectedPayTo: OTHER.address });
    const err = await agent.fetchWithPay("https://m.test/x", undefined, { maxPrice: PRICE, expectedPayTo: MERCHANT.address }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(InvoiceError);
    expect(chain.sent).toHaveLength(0);
    const ok = agentSetup();
    const err2 = await ok.agent.fetchWithPay("https://m.test/x", undefined, { maxPrice: PRICE, expectedPayTo: OTHER.address }).catch((e: unknown) => e);
    expect(err2).toBeInstanceOf(InvoiceError);
  });
});

describe("agent: payment broadcast but its receipt could not be read", () => {
  it("throws TransactionError carrying a non-enumerable proof; resuming with it delivers without paying again", async () => {
    const { agent, chain } = agentSetup();
    chain.nextReceiptError = new Error("receipt timeout");
    const events: string[] = [];
    const err = (await agent
      .fetchWithPay("https://m.test/x", undefined, { maxPrice: PRICE, onEvent: (e) => events.push(e.type) })
      .catch((e: unknown) => e)) as TransactionError;
    expect(err).toBeInstanceOf(TransactionError);
    expect(err.txHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(events).toEqual(["payment_required", "encrypting", "submitted"]);
    const proof = err.proof as PaymentProof;
    expect(proof.txHash).toBe(err.txHash);
    expect(invoiceIdOf(proof.secret)).toBe(proof.invoiceId);
    expect(Object.keys(err)).not.toContain("proof");
    expect(JSON.stringify(err)).not.toContain(proof.secret.slice(2));
    expect(chain.sent).toHaveLength(1);
    const res = await agent.fetchWithPay("https://m.test/x", undefined, { maxPrice: PRICE, resume: proof });
    expect(res.status).toBe(200);
    expect(chain.sent).toHaveLength(1); // no second payment
  });

  it("agent.pay attaches the same proof", async () => {
    const { agent, chain, merchant } = agentSetup();
    const inv = await merchant.createInvoice(PRICE);
    chain.nextReceiptError = new Error("rpc down");
    const err = (await agent.pay(inv).catch((e: unknown) => e)) as TransactionError;
    expect(err).toBeInstanceOf(TransactionError);
    expect(err.proof?.invoiceId).toBe(inv.invoiceId);
    expect(err.proof?.secret).toBe(inv.secret);
  });
});

describe("signed (stateless) invoices: codec", () => {
  const ctx = { chainId: 97, stipend: D.stipend, token: D.token, payTo: MERCHANT.address, resource: "/api/merchant/quote" };

  it("round-trips the terms and is bound to key, resource and merchant", async () => {
    const c = createSignedInvoiceCodec(KEY);
    const secret = await c.issue({ price: PRICE, expiresAt: 1_900_000_000, allowanceId: 42n }, ctx);
    expect(secret).toMatch(/^0x5e[0-9a-f]{62}$/);
    expect(await c.open(secret, ctx)).toEqual({ price: PRICE, expiresAt: 1_900_000_000, allowanceId: 42n });
    expect(await c.open(secret, { ...ctx, resource: "/api/merchant/report" })).toBeUndefined();
    expect(await c.open(secret, { ...ctx, payTo: OTHER.address })).toBeUndefined();
    expect(await createSignedInvoiceCodec(keccak256(toHex("other key"))).open(secret, ctx)).toBeUndefined();
    const unbound = await c.issue({ price: 1n, expiresAt: 1_900_000_000, allowanceId: undefined }, ctx);
    expect((await c.open(unbound, ctx))?.allowanceId).toBeUndefined();
  });

  it("never issues the same secret twice for identical terms", async () => {
    const c = createSignedInvoiceCodec(KEY);
    const s = new Set<string>();
    for (let i = 0; i < 200; i++) s.add(await c.issue({ price: PRICE, expiresAt: 1_900_000_000, allowanceId: 1n }, ctx));
    expect(s.size).toBe(200);
  });

  it("rejects a tampered price (tag mismatch) and a wrong version byte", async () => {
    const c = createSignedInvoiceCodec(KEY);
    const secret = await c.issue({ price: PRICE, expiresAt: 1_900_000_000, allowanceId: 1n }, ctx);
    const cheaper = `${secret.slice(0, 4)}0000000000000001${secret.slice(20)}` as Hex;
    expect(await c.open(cheaper, ctx)).toBeUndefined();
    expect(await c.open(`0x00${secret.slice(4)}` as Hex, ctx)).toBeUndefined();
    expect(SIGNED_INVOICE_VERSION).toBe(0x5e);
  });

  it("refuses short keys and out-of-range terms", async () => {
    expect(() => createSignedInvoiceCodec("0x1234")).toThrow(ConfigError);
    const c = createSignedInvoiceCodec(KEY);
    await expect(c.issue({ price: 1n, expiresAt: 2 ** 33, allowanceId: undefined }, ctx)).rejects.toThrow(ConfigError);
    await expect(c.issue({ price: 1n, expiresAt: 1_900_000_000, allowanceId: 2n ** 32n }, ctx)).rejects.toThrow(ConfigError);
  });
});

function statelessSetup(opts: Partial<StipendMerchantOptions> = {}) {
  const b = base({ signedInvoices: { key: KEY }, ...opts });
  const gate = b.merchant.requirePayment({ price: PRICE, resource: "/api/merchant/quote" });
  let deliveries = 0;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) =>
    gate.handle(new Request(input, init), async () => Response.json({ n: ++deliveries }))) as typeof fetch;
  const agent = createStipendAgent({
    publicClient: b.chain.publicClient(),
    walletClient: b.chain.walletClient(AGENT),
    fhe: b.kms.client(AGENT.address),
    allowanceId: 1n,
    fetch: fetchImpl,
    expectedPayTo: MERCHANT.address,
  });
  const issue = async (allowance?: string): Promise<IssuedInvoice> => {
    const r = await gate.handle(new Request("https://m.test/api/merchant/quote", { headers: allowance ? { [ALLOWANCE_HEADER]: allowance } : {} }), async () => Response.json({}));
    expect(r.status).toBe(402);
    return parseInvoice(((await r.json()) as { invoice: unknown }).invoice);
  };
  const present = (proof: PaymentProof, path = "/api/merchant/quote") =>
    gate.handle(new Request(`https://m.test${path}`, { headers: { [PAYMENT_HEADER]: encodePaymentHeader(proof) } }), async () => Response.json({ n: ++deliveries }));
  return { ...b, gate, agent, issue, present, deliveries: () => deliveries };
}

describe("signed (stateless) invoices: merchant", () => {
  it("runs the full 402 loop with no invoice store", async () => {
    const { agent, merchant } = statelessSetup();
    const res = await agent.fetchWithPay("https://m.test/api/merchant/quote", undefined, { maxPrice: PRICE });
    expect(res.status).toBe(200);
    expect(merchant.stateless).toBe(true);
    expect(await merchant.store.get("0x00" as Hex)).toBeUndefined();
    expect((merchant.store as unknown as { size: number }).size).toBe(0);
  });

  it("an observer with only the public { txHash, invoiceId } gets a fresh 402 and nothing else", async () => {
    const { issue, payAt, present, deliveries } = statelessSetup();
    const inv = await issue("1");
    const tx = payAt(inv.invoiceId);
    const r = await present({ txHash: tx, invoiceId: inv.invoiceId, secret: keccak256(toHex("guess")) });
    expect(r.status).toBe(402);
    const body = (await r.json()) as { reason: string; invoice: { invoiceId: string; price: string } };
    expect(body.reason).toBe("invalid_payment_proof");
    expect(body.invoice.invoiceId).not.toBe(inv.invoiceId);
    expect(deliveries()).toBe(0);
  });

  it("re-presenting the same valid proof re-delivers (idempotent); each presentation re-verifies on chain", async () => {
    const { issue, payAt, present, kms } = statelessSetup();
    const inv = await issue("1");
    const proof = { txHash: payAt(inv.invoiceId), invoiceId: inv.invoiceId, secret: inv.secret };
    expect((await present(proof)).status).toBe(200);
    const before = kms.decryptCalls;
    expect((await present(proof)).status).toBe(200);
    expect(kms.decryptCalls).toBe(before + 1);
  });

  it("a forged invoice (attacker picks a lower price and recomputes invoiceId) is refused before any chain read", async () => {
    const { issue, payAt, present } = statelessSetup();
    const inv = await issue("1");
    const forged = `${inv.secret.slice(0, 4)}0000000000000001${inv.secret.slice(20)}` as Hex;
    const forgedId = invoiceIdOf(forged);
    const tx = payAt(forgedId, { amount: 1n });
    const r = await present({ txHash: tx, invoiceId: forgedId, secret: forged });
    expect(r.status).toBe(402);
    expect(((await r.json()) as { reason: string }).reason).toBe("invalid_payment_proof");
    // With a transaction that does not exist, a chain read would answer payment_not_found: the tag is checked first.
    const r2 = await present({ txHash: keccak256(toHex("no such tx")), invoiceId: forgedId, secret: forged });
    expect(((await r2.json()) as { reason: string }).reason).toBe("invalid_payment_proof");
  });

  it("an invoice for one product cannot be presented for another", async () => {
    const { merchant, issue, payAt } = statelessSetup();
    const inv = await issue("1");
    const other = merchant.requirePayment({ price: 1n, resource: "/api/merchant/cheap" });
    const tx = payAt(inv.invoiceId);
    const r = await other.handle(
      new Request("https://m.test/api/merchant/cheap", { headers: { [PAYMENT_HEADER]: encodePaymentHeader({ txHash: tx, invoiceId: inv.invoiceId, secret: inv.secret }) } }),
      async () => Response.json({ leaked: true }),
    );
    expect(r.status).toBe(402);
    expect(((await r.json()) as { reason: string }).reason).toBe("invalid_payment_proof");
  });

  it("enforces the allowance binding carried in the secret", async () => {
    const { issue, payAt, present } = statelessSetup();
    const inv = await issue("1");
    expect(inv.allowanceId).toBe("1");
    const r = await present({ txHash: payAt(inv.invoiceId, { id: 2n }), invoiceId: inv.invoiceId, secret: inv.secret });
    expect(((await r.json()) as { reason: string }).reason).toBe("wrong_allowance");
  });

  it("a refused (zero) payment is refused at every presentation", async () => {
    const { issue, payAt, present } = statelessSetup();
    const inv = await issue("1");
    const proof = { txHash: payAt(inv.invoiceId, { amount: 0n }), invoiceId: inv.invoiceId, secret: inv.secret };
    for (let i = 0; i < 2; i++) expect(((await (await present(proof)).json()) as { reason: string }).reason).toBe("payment_refused");
  });

  it("two presentations of one proof verify to the same payment (stable fields for a deterministic delivery)", async () => {
    const { merchant, payAt, chain } = statelessSetup();
    const inv = await merchant.createInvoice(PRICE, { resource: "/r", allowanceId: 1n });
    const proof = { txHash: payAt(inv.invoiceId), invoiceId: inv.invoiceId, secret: inv.secret };
    const a = await merchant.verifyProof(proof, { resource: "/r" });
    chain.head += 7n;
    const b = await merchant.verifyProof(proof, { resource: "/r" });
    const stable = (v: typeof a) => ({ invoice: v.invoice, txHash: v.txHash, blockNumber: v.blockNumber, blockTimestamp: v.blockTimestamp, allowanceId: v.allowanceId, amount: v.amount });
    expect(stable(b)).toEqual(stable(a));
    expect(a.blockTimestamp).toBe(chain.timestamp);
    expect(b.confirmations).toBeGreaterThan(a.confirmations);
  });

  it("stops re-delivering after the re-delivery window", async () => {
    const { merchant, payAt } = statelessSetup({ signedInvoices: { key: KEY, redeliverySeconds: 0 }, invoiceTtlSeconds: -1 });
    const inv = await merchant.createInvoice(PRICE, { resource: "/r" });
    const proof = { txHash: payAt(inv.invoiceId), invoiceId: inv.invoiceId, secret: inv.secret };
    expect(await code(merchant.verifyProof(proof, { resource: "/r" }))).toBe("invoice_expired");
  });

  it("verifyPayment (which trusts its caller) is unavailable; store and signedInvoices are exclusive", async () => {
    const { merchant } = statelessSetup();
    expect(await code(merchant.verifyPayment("0x01" as Hex, "0x02" as Hex))).toBe("config");
    const kms = new FakeKms();
    expect(() =>
      createStipendMerchant({
        publicClient: new MockChain(kms).publicClient(),
        fhe: kms.client(MERCHANT.address),
        signedInvoices: { key: KEY },
        store: new (class extends FileInvoiceStore {})(join(mkdtempSync(join(tmpdir(), "stipend-x-")), "s.jsonl")),
      }),
    ).toThrow(ConfigError);
  });

  it("issues an unbound invoice when the declared allowance id does not fit a uint32", async () => {
    const { issue } = statelessSetup();
    expect((await issue("4294967296")).allowanceId).toBeUndefined();
  });
});
