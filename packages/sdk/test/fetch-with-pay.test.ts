import { describe, expect, it, vi } from "vitest";
import {
  ALLOWANCE_HEADER,
  MerchantProtocolError,
  PAYMENT_HEADER,
  PaymentDeliveryError,
  PaymentRejectedError,
  PriceLimitError,
  createStipendAgent,
  createStipendMerchant,
  encodePaymentHeader,
  invoiceIdOf,
  newInvoiceSecret,
} from "../src/index.js";
import type { NodeLikeResponse, PaymentGate } from "../src/index.js";
import { AGENT, D, FakeKms, MERCHANT, MockChain, OTHER, paymentLog, randomTxHash } from "./helpers.js";

const DATA = { quote: "BNB/USD", value: 42 };

const big = (_: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);

function setup(price: bigint, opts: { agentMaxPrice?: bigint; respond?: (res: Response, req: Request) => Response } = {}) {
  const kms = new FakeKms();
  const chain = new MockChain(kms);
  chain.allowances.set(1n, { owner: "0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A", agent: AGENT.address });
  const merchant = createStipendMerchant({
    publicClient: chain.publicClient(),
    fhe: kms.client(MERCHANT.address),
    pollIntervalMs: 5,
    confirmationTimeoutMs: 50,
    receiptWaitMs: 50,
  });
  const gate = merchant.requirePayment({ price, description: "one quote" });
  const requests: Request[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    requests.push(req.clone());
    const res = await gate.handle(req, async () => Response.json(DATA));
    return opts.respond ? opts.respond(res, req) : res;
  }) as typeof fetch;
  const agent = createStipendAgent({
    publicClient: chain.publicClient(),
    walletClient: chain.walletClient(AGENT),
    fhe: kms.client(AGENT.address),
    allowanceId: 1n,
    fetch: fetchImpl,
    ...(opts.agentMaxPrice !== undefined ? { maxPrice: opts.agentMaxPrice } : {}),
  });
  return { kms, chain, merchant, gate, agent, requests };
}

/** A copy of `res` as if fetch had produced it at `url` (and, optionally, after following a redirect). */
function as(res: Response, url: string, redirected: boolean): Response {
  const copy = new Response(res.body, { status: res.status, headers: res.headers });
  Object.defineProperty(copy, "url", { value: url });
  Object.defineProperty(copy, "redirected", { value: redirected });
  return copy;
}

describe("fetchWithPay: the 402 loop (mocked chain and FHE)", () => {
  it("does not pay a 402 that came back through a redirect", async () => {
    const { agent, chain, requests } = setup(1_500_000n, {
      respond: (res) => as(res, "https://other.test/api/data", true),
    });
    const events: string[] = [];
    await expect(
      agent.fetchWithPay("https://merchant.test/api/data", undefined, { maxPrice: 2_000_000n, onEvent: (e) => events.push(e.type) }),
    ).rejects.toBeInstanceOf(MerchantProtocolError);
    expect(requests).toHaveLength(1);
    expect(chain.sent.filter((t) => t.functionName === "pay")).toHaveLength(0);
    expect(events).toEqual([]);
  });

  it("does not pay a 402 whose response URL has another origin, even without the redirected flag", async () => {
    const { agent, chain } = setup(1_500_000n, { respond: (res) => as(res, "https://other.test/api/data", false) });
    await expect(agent.fetchWithPay("https://merchant.test/api/data", undefined, { maxPrice: 2_000_000n })).rejects.toBeInstanceOf(
      MerchantProtocolError,
    );
    expect(chain.sent.filter((t) => t.functionName === "pay")).toHaveLength(0);
  });

  it("still pays a 402 from the same origin as the request (response URL set, not redirected)", async () => {
    const { agent, chain } = setup(1_500_000n, { respond: (res, req) => as(res, req.url, false) });
    const res = await agent.fetchWithPay("https://merchant.test/api/data", undefined, { maxPrice: 2_000_000n });
    expect(res.status).toBe(200);
    expect(chain.sent.filter((t) => t.functionName === "pay")).toHaveLength(1);
  });

  it("never follows a redirect while presenting a proof, even if the caller asked to follow", async () => {
    const { requests, agent } = setup(1_500_000n);
    const proof = { txHash: randomTxHash(), ...newInvoiceSecret() };
    await expect(
      agent.fetchWithPay("https://merchant.test/api/data", { redirect: "follow" }, { maxPrice: 2_000_000n, resume: proof, pendingRetries: 0 }),
    ).rejects.toBeInstanceOf(PaymentRejectedError);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.headers.get(PAYMENT_HEADER)).not.toBeNull();
    expect(requests[0]!.redirect).toBe("error");
  });

  it("gets 402, pays the invoice, retries with X-PAYMENT and receives the data", async () => {
    const { agent, chain, requests, merchant } = setup(1_500_000n);
    const events: string[] = [];
    const rawEvents: unknown[] = [];
    const res = await agent.fetchWithPay("https://merchant.test/api/data", undefined, {
      maxPrice: 2_000_000n,
      onEvent: (e) => {
        events.push(e.type);
        rawEvents.push(e);
      },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(DATA);
    expect(events).toEqual(["payment_required", "encrypting", "submitted", "paid", "presenting", "done"]);
    expect(requests).toHaveLength(2);
    expect(requests[0]!.headers.get(ALLOWANCE_HEADER)).toBe("1");
    expect(requests[0]!.headers.get(PAYMENT_HEADER)).toBeNull();
    // The request carrying the proof refuses redirects.
    expect(requests[1]!.redirect).toBe("error");
    const proof = JSON.parse(requests[1]!.headers.get(PAYMENT_HEADER)!);
    expect(invoiceIdOf(proof.secret)).toBe(proof.invoiceId);
    // The secret is sent to the merchant only: not in events, not on chain.
    expect(JSON.stringify(rawEvents, big)).not.toContain(proof.secret.slice(2));
    expect(JSON.stringify(chain.sent, big)).not.toContain(proof.secret.slice(2));
    // One pay() with the invoice's payTo and id, an explicit gas price, and the price encrypted for Stipend.
    expect(chain.sent).toHaveLength(1);
    const [id, payTo, , , invoiceId] = chain.sent[0]!.args as [bigint, string, string, string, string];
    expect(chain.sent[0]!.functionName).toBe("pay");
    expect(chain.sent[0]!.to).toBe(D.stipend);
    expect(chain.sent[0]!.gasPrice).toBe(120_000_000n);
    expect(id).toBe(1n);
    expect(payTo).toBe(MERCHANT.address);
    expect(invoiceId).toBe(proof.invoiceId);
    const rec = await merchant.store.get(proof.invoiceId);
    expect(rec?.state).toBe("paid");
    expect(rec?.allowanceId).toBe("1");
  });

  it("a per-call maxPrice cannot loosen the agent-level guard", async () => {
    const { agent, chain } = setup(50n, { agentMaxPrice: 10n });
    await expect(agent.fetchWithPay("https://merchant.test/x", undefined, { maxPrice: 1_000n })).rejects.toBeInstanceOf(PriceLimitError);
    expect(chain.sent).toHaveLength(0);
    const tight = setup(50n, { agentMaxPrice: 100n });
    await expect(tight.agent.fetchWithPay("https://merchant.test/x", undefined, { maxPrice: 49n })).rejects.toBeInstanceOf(PriceLimitError);
  });

  it("keeps the proof when the paid retry fails, and resumes without paying again", async () => {
    const { chain, gate } = setup(1_000n);
    let calls = 0;
    const flaky = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (++calls === 2) throw new TypeError("fetch failed");
      return gate.handle(new Request(input, init), async () => Response.json(DATA));
    }) as typeof fetch;
    const kms = chain.kms;
    const b = createStipendAgent({ publicClient: chain.publicClient(), walletClient: chain.walletClient(AGENT), fhe: kms.client(AGENT.address), allowanceId: 1n, fetch: flaky });
    const err = await b.fetchWithPay("https://merchant.test/api/data", undefined, { maxPrice: 1_000n }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PaymentDeliveryError);
    const de = err as PaymentDeliveryError;
    expect(chain.sent).toHaveLength(1);
    expect(de.txHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(de.proof.txHash).toBe(de.txHash);
    expect(JSON.stringify(de)).not.toContain(de.proof.secret.slice(2)); // the secret is not enumerable
    const res = await b.fetchWithPay("https://merchant.test/api/data", undefined, { maxPrice: 1_000n, resume: de.proof });
    expect(res.status).toBe(200);
    expect(chain.sent).toHaveLength(1); // paid once
  });

  for (const status of [403, 429]) {
    it(`keeps the proof when a firewall or rate limit answers the paid request with ${status}, and resumes later`, async () => {
      const { chain, gate } = setup(1_000n);
      let calls = 0;
      const limited = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (++calls === 2) return Response.json({ error: "rate_limited" }, { status });
        return gate.handle(new Request(input, init), async () => Response.json(DATA));
      }) as typeof fetch;
      const b = createStipendAgent({ publicClient: chain.publicClient(), walletClient: chain.walletClient(AGENT), fhe: chain.kms.client(AGENT.address), allowanceId: 1n, fetch: limited });
      const err = await b.fetchWithPay("https://merchant.test/api/data", undefined, { maxPrice: 1_000n }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PaymentDeliveryError);
      const de = err as PaymentDeliveryError;
      expect(de.status).toBe(status);
      expect(de.proof.txHash).toBe(de.txHash);
      expect(chain.sent).toHaveLength(1);
      const res = await b.fetchWithPay("https://merchant.test/api/data", undefined, { maxPrice: 1_000n, resume: de.proof });
      expect(res.status).toBe(200);
      expect(chain.sent).toHaveLength(1); // paid once
    });
  }

  it("returns a rate-limited unpaid request as it is, without paying", async () => {
    const { chain } = setup(1_000n);
    const b = createStipendAgent({
      publicClient: chain.publicClient(),
      walletClient: chain.walletClient(AGENT),
      fhe: chain.kms.client(AGENT.address),
      allowanceId: 1n,
      fetch: (async () => Response.json({ error: "rate_limited" }, { status: 403 })) as typeof fetch,
    });
    const res = await b.fetchWithPay("https://merchant.test/api/data", undefined, { maxPrice: 1_000n });
    expect(res.status).toBe(403);
    expect(chain.sent).toHaveLength(0);
  });

  it("does not pay when the price is above maxPrice", async () => {
    const { agent, chain, requests } = setup(80_000_000n);
    await expect(agent.fetchWithPay("https://merchant.test/api/premium", undefined, { maxPrice: 10_000_000n })).rejects.toBeInstanceOf(
      PriceLimitError,
    );
    expect(chain.sent).toHaveLength(0);
    expect(requests).toHaveLength(1);
  });

  it("uses the agent-level maxPrice and refuses to run without any", async () => {
    const guarded = setup(5n, { agentMaxPrice: 4n });
    await expect(guarded.agent.fetchWithPay("https://merchant.test/x")).rejects.toBeInstanceOf(PriceLimitError);
    const unguarded = setup(5n);
    await expect(unguarded.agent.fetchWithPay("https://merchant.test/x")).rejects.toThrow(/maxPrice/);
    expect(unguarded.chain.sent).toHaveLength(0);
  });

  it("pays, and surfaces the merchant's refusal when the receipt decrypts to 0 (over a cap)", async () => {
    const { agent, chain, merchant } = setup(80_000_000n);
    chain.perTxCap = 50_000_000n;
    const err = await agent
      .fetchWithPay("https://merchant.test/api/premium", undefined, { maxPrice: 100_000_000n })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PaymentRejectedError);
    expect((err as PaymentRejectedError).reason).toBe("payment_refused");
    expect(JSON.stringify((err as PaymentRejectedError).body)).not.toContain("secret");
    expect((err as PaymentRejectedError).status).toBe(402);
    expect(chain.sent).toHaveLength(1);
    // The 402 carries a NEW invoice; the paid one is settled as refused.
    const body = (err as PaymentRejectedError).body as { invoice: { invoiceId: string } };
    const paidInvoiceId = (chain.sent[0]!.args as unknown[])[4] as `0x${string}`;
    expect(body.invoice.invoiceId).not.toBe(paidInvoiceId);
    expect((await merchant.store.get(paidInvoiceId))?.state).toBe("refused");
  });

  it("retries while the merchant answers payment_pending, then succeeds", async () => {
    const { agent, chain } = setup(1_000n);
    chain.autoMine = 1n; // the payment block alone: 1 confirmation, merchant wants 3
    const events: string[] = [];
    let mined = 0;
    const res = await agent.fetchWithPay("https://merchant.test/api/data", undefined, {
      maxPrice: 1_000n,
      pendingDelayMs: 1,
      onEvent: (e) => {
        events.push(e.type);
        if (e.type === "pending" && ++mined === 1) chain.head += 5n; // blocks arrive while waiting
      },
    });
    expect(res.status).toBe(200);
    expect(events.filter((e) => e === "pending").length).toBeGreaterThanOrEqual(1);
  }, 20_000);

  it("passes non-402 responses through without paying", async () => {
    const kms = new FakeKms();
    const chain = new MockChain(kms);
    const agent = createStipendAgent({
      publicClient: chain.publicClient(),
      walletClient: chain.walletClient(AGENT),
      fhe: kms.client(AGENT.address),
      allowanceId: 1n,
      fetch: (async () => new Response("free", { status: 200 })) as typeof fetch,
    });
    const res = await agent.fetchWithPay("https://free.test/", undefined, { maxPrice: 1n });
    expect(await res.text()).toBe("free");
    expect(chain.sent).toHaveLength(0);
  });

  it("refuses to pay an invoice bound to another allowance", async () => {
    const { agent, chain, gate } = setup(10n);
    const r = await gate.check({ url: "https://merchant.test/api/data", headers: { [ALLOWANCE_HEADER]: "2" } });
    if (r.paid || !("invoice" in r.body)) throw new Error("expected a 402");
    await expect(agent.pay(r.body.invoice, { maxPrice: 10n })).rejects.toThrow(/another allowance/);
    expect(chain.sent).toHaveLength(0);
  });
});

describe("presenter secret (finding S1)", () => {
  async function issued(gate: PaymentGate, headers: Record<string, string> = { [ALLOWANCE_HEADER]: "1" }) {
    const r = await gate.check({ url: "https://merchant.test/api/data", headers });
    if (r.paid || !("invoice" in r.body)) throw new Error("expected a 402");
    return r.body.invoice;
  }

  it("an observer replaying the public {txHash, invoiceId} gets nothing; the invoice stays open; the buyer then succeeds", async () => {
    const { gate, agent, merchant } = setup(1_000n);
    const invoice = await issued(gate);
    const paid = await agent.pay(invoice, { maxPrice: 1_000n });
    for (const secret of [undefined, newInvoiceSecret().secret]) {
      const header = secret
        ? encodePaymentHeader({ txHash: paid.txHash, invoiceId: paid.invoiceId, secret })
        : JSON.stringify({ txHash: paid.txHash, invoiceId: paid.invoiceId });
      const r = await gate.check({ url: "https://merchant.test/api/data", headers: { [PAYMENT_HEADER]: header } });
      expect(r.paid).toBe(false);
      expect((await merchant.store.get(paid.invoiceId))?.state).toBe("open");
    }
    const buyer = await gate.check({ url: "https://merchant.test/api/data", headers: { [PAYMENT_HEADER]: encodePaymentHeader(paid.proof) } });
    expect(buyer.paid).toBe(true);
  });

  it("a zero payment from another allowance cannot burn the invoice", async () => {
    const { gate, agent, merchant, chain, kms } = setup(1_000n);
    const invoice = await issued(gate, {}); // unbound: no X-Stipend-Allowance
    // Attacker sees invoiceId on chain, pays 0 for it from allowance 2, presents first without the secret.
    const zero = kms.register(0n, [MERCHANT.address, OTHER.address]);
    const attackTx = chain.addReceipt({
      status: "success",
      blockNumber: chain.head - 4n,
      logs: [paymentLog({ id: 2n, merchant: MERCHANT.address, invoiceId: invoice.invoiceId, transferred: zero })],
    });
    const attack = await gate.check({
      url: "https://merchant.test/api/data",
      headers: { [PAYMENT_HEADER]: encodePaymentHeader({ txHash: attackTx, invoiceId: invoice.invoiceId, secret: newInvoiceSecret().secret }) },
    });
    expect(attack.paid).toBe(false);
    if (!attack.paid && "reason" in attack.body) expect(attack.body.reason).toBe("invalid_payment_proof");
    expect((await merchant.store.get(invoice.invoiceId))?.state).toBe("open");
    const paid = await agent.pay(invoice, { maxPrice: 1_000n });
    const ok = await gate.check({ url: "https://merchant.test/api/data", headers: { [PAYMENT_HEADER]: encodePaymentHeader(paid.proof) } });
    expect(ok.paid).toBe(true);
  });

  it("a fake-tx probe of a known invoice id reveals nothing about the stored invoice", async ({ onTestFinished }) => {
    // A public Unix timestamp can contain the same digits as the hidden price.
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_797_777_000_000);
    onTestFinished(() => clock.mockRestore());
    const { gate, merchant } = setup(1_000n);
    const known = await merchant.createInvoice(777n, { resource: "/secret-resource", allowanceId: 5n });
    const r = await gate.check({
      url: "https://merchant.test/api/data",
      headers: { [PAYMENT_HEADER]: encodePaymentHeader({ txHash: randomTxHash(), invoiceId: known.invoiceId, secret: newInvoiceSecret().secret }) },
    });
    expect(r.paid).toBe(false);
    if (r.paid || !("invoice" in r.body)) throw new Error("expected a 402");
    expect(r.status).toBe(402);
    expect(r.body.error).toBe("payment_required");
    expect(r.body.reason).toBe("invalid_payment_proof");
    const text = JSON.stringify(r.body);
    expect(text).not.toContain(known.invoiceId);
    expect(String(r.body.invoice.expiresAt)).toContain("777");
    // Match complete JSON scalar values, including nested fields, not substrings of timestamps or IDs.
    expect(text).not.toMatch(/[:,\[](?:"777"|777)(?=[,}\]])/);
    expect(text).not.toContain("secret-resource");
    expect(r.body.invoice.price).toBe("1000"); // the gate's own fresh quote
    // An unknown invoice id answers exactly the same way.
    const unknown = await gate.check({
      url: "https://merchant.test/api/data",
      headers: { [PAYMENT_HEADER]: encodePaymentHeader({ txHash: randomTxHash(), ...newInvoiceSecret(), invoiceId: `0x${"12".repeat(32)}` }) },
    });
    if (!unknown.paid && "reason" in unknown.body) expect(unknown.body.reason).toBe("invalid_payment_proof");
    expect((await merchant.store.get(known.invoiceId))?.state).toBe("open");
  });
});

describe("PaymentGate adapters", () => {
  it("node(): writes a 402 JSON response with an invoice, and returns the payment once paid", async () => {
    const { gate, agent } = setup(1_000n);
    const res = mockRes();
    const unpaid = await gate.node({ url: "/api/data", headers: { [ALLOWANCE_HEADER]: "1" } }, res);
    expect(unpaid).toBeUndefined();
    expect(res.statusCode).toBe(402);
    expect(res.headers["content-type"]).toBe("application/json");
    const body = JSON.parse(res.body!);
    expect(body.error).toBe("payment_required");
    expect(body.invoice.resource).toBe("/api/data");
    const paid = await agent.pay(body.invoice, { maxPrice: 1_000n });
    const res2 = mockRes();
    const ok = await gate.node({ url: "/api/data", headers: { [PAYMENT_HEADER]: encodePaymentHeader(paid.proof) } }, res2);
    expect(ok?.amount).toBe(1_000n);
    expect(res2.body).toBeUndefined();
  });

  it("answers 400 to a malformed X-PAYMENT header", async () => {
    const { gate } = setup(1n);
    const r = await gate.check({ url: "/x", headers: new Headers({ [PAYMENT_HEADER]: "{bad" }) });
    expect(r.paid).toBe(false);
    if (!r.paid) expect(r.status).toBe(400);
  });

  it("answers a replayed X-PAYMENT with a fresh 402 (invoice_used)", async () => {
    const { gate, agent } = setup(7n);
    const first = await gate.check({ url: "/x", headers: {} });
    if (first.paid || !("invoice" in first.body)) throw new Error("expected a 402");
    const paid = await agent.pay(first.body.invoice, { maxPrice: 7n });
    const header = { [PAYMENT_HEADER]: encodePaymentHeader(paid.proof) };
    expect((await gate.check({ url: "/x", headers: header })).paid).toBe(true);
    const replay = await gate.check({ url: "/x", headers: header });
    expect(replay.paid).toBe(false);
    if (!replay.paid && "invoice" in replay.body) {
      expect(replay.status).toBe(402);
      expect(replay.body.reason).toBe("invoice_used");
      expect(replay.body.invoice.invoiceId).not.toBe(paid.invoiceId);
    }
  });

  it("refuses an invoice of a cheaper resource on a pricier gate", async () => {
    const kms = new FakeKms();
    const chain = new MockChain(kms);
    const merchant = createStipendMerchant({ publicClient: chain.publicClient(), fhe: kms.client(MERCHANT.address) });
    const cheap = merchant.requirePayment({ price: 1n, resource: "/cheap" });
    const dear = merchant.requirePayment({ price: 100n, resource: "/dear" });
    const agent = createStipendAgent({
      publicClient: chain.publicClient(),
      walletClient: chain.walletClient(AGENT),
      fhe: kms.client(AGENT.address),
      allowanceId: 1n,
    });
    const r = await cheap.check({ url: "/cheap", headers: {} });
    if (r.paid || !("invoice" in r.body)) throw new Error("expected a 402");
    const paid = await agent.pay(r.body.invoice, { maxPrice: 1n });
    const header = { [PAYMENT_HEADER]: encodePaymentHeader(paid.proof) };
    const onDear = await dear.check({ url: "/dear", headers: header });
    expect(onDear.paid).toBe(false);
    if (!onDear.paid && "reason" in onDear.body) expect(onDear.body.reason).toBe("resource_mismatch");
  });
});

function mockRes(): NodeLikeResponse & { headers: Record<string, string>; body?: string } {
  const r = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: undefined as string | undefined,
    setHeader(k: string, v: string) {
      r.headers[k.toLowerCase()] = v;
    },
    end(b?: string) {
      r.body = b;
    },
  };
  return r;
}

export type { PaymentGate };
