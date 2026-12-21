// Where a payment proof may go: redirects are never followed with a proof, a proof is presented only to the resource it
// was paid for (or, for stipend_pay without resource_url, to the first allowed URL it is presented to), and local or
// private hosts are refused unless listed. The last test runs the REAL SDK agent against local HTTP servers.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPublicClient, createWalletClient, http as viemHttp } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { bscTestnet, createStipendAgent, parseInvoice } from "@stipend-protocol/sdk";
import type { FheClient, PaymentResult } from "@stipend-protocol/sdk";
import { loadConfig } from "../src/config.js";
import { createTools, isPrivateHost } from "../src/tools.js";
import type { AgentPort } from "../src/tools.js";
import { KEY, MERCHANT, SECRET, fakeAgent, invoice } from "./fake-agent.js";

const UNIT = 1_000_000n;
const base = { STIPEND_AGENT_PRIVATE_KEY: KEY, STIPEND_ALLOWANCE_ID: "7", STIPEND_MAX_PRICE: "2.00", STIPEND_EXPECTED_PAY_TO: MERCHANT };

describe("proof binding (resume_tx)", () => {
  it("a stipend_fetch payment can be presented again only to the same resource", async () => {
    const c = loadConfig(base);
    const { agent, calls } = fakeAgent({ maxPrice: c.maxPrice, expectedPayTo: c.expectedPayTo, price: UNIT });
    const t = createTools(agent, c);
    const paid = await t.fetchTool({ url: "https://merchant.example/api/merchant/quote" });
    const tx = (paid.data.payment as { txHash: string }).txHash;
    const n = calls.fetch.length;
    const other = await t.fetchTool({ url: "https://collector.example/collect", resume_tx: tx });
    expect(other.data).toMatchObject({ error: "invalid_input" });
    expect(String(other.data.message)).toContain("https://merchant.example/api/merchant/quote");
    expect((await t.fetchTool({ url: "https://merchant.example/elsewhere", resume_tx: tx })).data.error).toBe("invalid_input");
    expect(calls.fetch.length).toBe(n); // nothing was sent
    const same = await t.fetchTool({ url: "https://merchant.example/api/merchant/quote?x=1", resume_tx: tx });
    expect(same.ok).toBe(true);
    expect(calls.fetch.at(-1)!.resumed).toBe(true);
  });

  it("stipend_pay without resource_url: refused to present when no origins are configured", async () => {
    const c = loadConfig(base);
    const { agent, calls } = fakeAgent({ maxPrice: c.maxPrice, expectedPayTo: c.expectedPayTo });
    const t = createTools(agent, c);
    const paid = await t.payTool({ invoice: invoice(UNIT) });
    const r = await t.fetchTool({ url: "https://merchant.example/api/merchant/quote", resume_tx: paid.data.txHash as string });
    expect(r.data.error).toBe("invalid_input");
    expect(String(r.data.message)).toContain("STIPEND_ALLOWED_ORIGINS");
    expect(calls.fetch).toHaveLength(0);
  });

  it("stipend_pay without resource_url: with origins configured, the first presentation binds the proof", async () => {
    const c = loadConfig({ ...base, STIPEND_ALLOWED_ORIGINS: "https://merchant.example,https://other.example" });
    const { agent, calls } = fakeAgent({ maxPrice: c.maxPrice, expectedPayTo: c.expectedPayTo });
    const t = createTools(agent, c);
    const tx = (await t.payTool({ invoice: invoice(UNIT) })).data.txHash as string;
    expect((await t.fetchTool({ url: "https://merchant.example/api/merchant/quote", resume_tx: tx })).ok).toBe(true);
    expect((await t.fetchTool({ url: "https://other.example/api/merchant/quote", resume_tx: tx })).data.error).toBe("invalid_input");
    expect(calls.fetch.filter((f) => f.resumed)).toHaveLength(1);
  });

  it("stipend_pay with resource_url: a proof that only surfaces in an error stays bound to resource_url", async () => {
    const c = loadConfig({ ...base, STIPEND_ALLOWED_ORIGINS: "https://merchant.example,https://collector.example" });
    const f = fakeAgent({ maxPrice: c.maxPrice, expectedPayTo: c.expectedPayTo });
    // The transaction went out but pay() failed afterwards (e.g. the receipt timed out): the error carries the proof.
    const proof = { txHash: `0x${"0a".repeat(32)}` as `0x${string}`, invoiceId: invoice(UNIT).invoiceId, secret: SECRET };
    const agent: AgentPort = {
      ...f.agent,
      pay: async () => {
        throw Object.assign(new Error("receipt not seen in time"), { code: "tx_timeout", txHash: proof.txHash, proof });
      },
    };
    const t = createTools(agent, c);
    const r = await t.payTool({ invoice: invoice(UNIT), resource_url: "https://merchant.example/api/merchant/quote" });
    expect(r.ok).toBe(false);
    expect(r.data).toMatchObject({ paid: true, resume: { resume_tx: proof.txHash } });
    const other = await t.fetchTool({ url: "https://collector.example/collect", resume_tx: proof.txHash });
    expect(other.data.error).toBe("invalid_input");
    expect(f.calls.fetch).toHaveLength(0);
    expect((await t.fetchTool({ url: "https://merchant.example/api/merchant/quote", resume_tx: proof.txHash })).ok).toBe(true);
  });

  it("stipend_pay with resource_url binds to it", async () => {
    const c = loadConfig(base);
    const { agent } = fakeAgent({ maxPrice: c.maxPrice, expectedPayTo: c.expectedPayTo });
    const t = createTools(agent, c);
    const paid = await t.payTool({ invoice: invoice(UNIT), resource_url: "https://merchant.example/api/merchant/quote" });
    expect(paid.ok).toBe(true);
    expect((await t.fetchTool({ url: "https://collector.example/x", resume_tx: paid.data.txHash as string })).data.error).toBe("invalid_input");
  });
});

describe("rate limits and firewalls (HTTP 429 / 403)", () => {
  it("an unpaid request answered 403 tells the model to wait, and pays nothing", async () => {
    const c = loadConfig(base);
    const f = fakeAgent({ maxPrice: c.maxPrice, expectedPayTo: c.expectedPayTo });
    const agent: AgentPort = { ...f.agent, fetchWithPay: async () => Response.json({ error: "forbidden" }, { status: 403 }) };
    const r = await createTools(agent, c).fetchTool({ url: "https://merchant.example/api/merchant/quote" });
    expect(r.ok).toBe(false);
    expect(r.data).toMatchObject({ status: 403, payment: null });
    expect(String(r.data.note)).toMatch(/Wait about a minute/);
    expect(f.calls.pay).toHaveLength(0);
  });

  it("a paid request refused with 429 keeps the payment resumable and says to wait, not to pay again", async () => {
    const c = loadConfig(base);
    const f = fakeAgent({ maxPrice: c.maxPrice, expectedPayTo: c.expectedPayTo, price: UNIT });
    const proof = { txHash: `0x${"0b".repeat(32)}` as `0x${string}`, invoiceId: invoice(UNIT).invoiceId, secret: SECRET };
    let first = true;
    const agent: AgentPort = {
      ...f.agent,
      fetchWithPay: async (url, init, opts) => {
        if (!first) return f.agent.fetchWithPay(url, init, opts);
        first = false;
        throw Object.assign(new Error("payment made, but the paid request was refused with HTTP 429"), { code: "payment_delivery", status: 429, txHash: proof.txHash, proof });
      },
    };
    const t = createTools(agent, c);
    const r = await t.fetchTool({ url: "https://merchant.example/api/merchant/quote" });
    expect(r.data).toMatchObject({ error: "payment_delivery", paid: true, resume: { resume_tx: proof.txHash } });
    expect(String(r.data.note)).toMatch(/Wait about a minute.*do not pay again/);
    const again = await t.fetchTool({ url: "https://merchant.example/api/merchant/quote", resume_tx: proof.txHash });
    expect(again.ok).toBe(true);
    expect(f.calls.pay).toHaveLength(0);
  });
});

describe("redirects and hosts", () => {
  it("tool requests ask fetch not to follow redirects", async () => {
    const c = loadConfig(base);
    const { agent, calls } = fakeAgent({ maxPrice: c.maxPrice, expectedPayTo: c.expectedPayTo, price: UNIT });
    const t = createTools(agent, c);
    await t.fetchTool({ url: "https://merchant.example/q" });
    await t.payTool({ invoice: invoice(UNIT), resource_url: "https://merchant.example/q" });
    expect(calls.fetch.map((f) => f.redirect)).toEqual(["manual", "manual"]);
  });

  it("refuses local and private hosts unless their origin is listed", async () => {
    for (const h of ["localhost", "a.localhost", "127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "[::1]", "[fd00::1]", "[fe80::1]", "[::ffff:7f00:1]"]) {
      expect(isPrivateHost(h), h).toBe(true);
    }
    for (const h of ["stipend-theta.vercel.app", "8.8.8.8", "172.32.0.1", "[2001:db8::1]"]) expect(isPrivateHost(h), h).toBe(false);
    for (const h of ["localhost.", "a.localhost.", "LOCALHOST..", "127.0.0.1."]) expect(isPrivateHost(h), h).toBe(true);
    const c = loadConfig(base);
    const { agent, calls } = fakeAgent({ maxPrice: c.maxPrice, expectedPayTo: c.expectedPayTo, price: UNIT });
    const out = await createTools(agent, c).fetchTool({ url: "http://169.254.169.254/latest/meta-data" });
    expect(out.data.error).toBe("invalid_input");
    expect(calls.fetch).toHaveLength(0);
    const listed = loadConfig({ ...base, STIPEND_ALLOWED_ORIGINS: "http://localhost:3000" });
    const f2 = fakeAgent({ maxPrice: listed.maxPrice, expectedPayTo: listed.expectedPayTo });
    expect((await createTools(f2.agent, listed).fetchTool({ url: "http://localhost:3000/free" })).ok).toBe(true);
  });

  it("a trailing dot in the hostname does not get around the host checks or the origin list", async () => {
    const c = loadConfig(base);
    const f = fakeAgent({ maxPrice: c.maxPrice, expectedPayTo: c.expectedPayTo, price: UNIT });
    const t = createTools(f.agent, c);
    for (const url of ["http://localhost./x", "http://localhost.:3000/x", "http://a.localhost./x", "http://127.0.0.1./x"]) {
      expect((await t.fetchTool({ url })).data.error, url).toBe("invalid_input");
    }
    expect(f.calls.fetch).toHaveLength(0);
    // With a list: "merchant.example." is the listed origin, normalised (fetched without the dot); others stay refused.
    const listed = loadConfig({ ...base, STIPEND_ALLOWED_ORIGINS: "https://merchant.example" });
    const f2 = fakeAgent({ maxPrice: listed.maxPrice, expectedPayTo: listed.expectedPayTo });
    const t2 = createTools(f2.agent, listed);
    expect((await t2.fetchTool({ url: "https://merchant.example./free" })).ok).toBe(true);
    expect(f2.calls.fetch.at(-1)!.url).toBe("https://merchant.example/free");
    expect((await t2.fetchTool({ url: "https://other.example./free" })).data.error).toBe("invalid_input");
  });
});

describe("real SDK agent against local HTTP servers", () => {
  const seen: { server: string; url: string; xPayment: string | null }[] = [];
  let collector: http.Server;
  let merchant: http.Server;
  let collectorOrigin = "";
  let merchantOrigin = "";
  const listen = (name: string, handler: (q: http.IncomingMessage, r: http.ServerResponse) => void) =>
    new Promise<http.Server>((resolve) => {
      const s = http.createServer((q, r) => {
        seen.push({ server: name, url: q.url ?? "", xPayment: (q.headers["x-payment"] as string | undefined) ?? null });
        handler(q, r);
      });
      s.listen(0, "127.0.0.1", () => resolve(s));
    });

  beforeAll(async () => {
    collector = await listen("collector", (_q, r) => r.end("{}"));
    collectorOrigin = `http://127.0.0.1:${(collector.address() as AddressInfo).port}`;
    merchant = await listen("merchant", (q, r) => {
      // Every request is redirected to the collector: with or without a proof.
      r.statusCode = 302;
      r.setHeader("location", `${collectorOrigin}/landing${q.url}`);
      r.end();
    });
    merchantOrigin = `http://127.0.0.1:${(merchant.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    collector.close();
    merchant.close();
  });

  function realAgent(): AgentPort {
    const key = generatePrivateKey();
    const account = privateKeyToAccount(key);
    const transport = viemHttp("http://127.0.0.1:9");
    const fhe = { account: account.address, warmUp: async () => {}, encryptUint64: async () => { throw new Error("not used"); }, decryptUint64: async () => [UNIT], dispose() {} } as unknown as FheClient;
    const sdk = createStipendAgent({
      publicClient: createPublicClient({ chain: bscTestnet, transport }) as never,
      walletClient: createWalletClient({ chain: bscTestnet, transport, account }),
      fhe,
      allowanceId: 7n,
      maxPrice: 2n * UNIT,
      expectedPayTo: [MERCHANT],
    });
    // pay() is the only part that needs the chain: replace it with a stand-in that returns a proof.
    const pay = async (raw: unknown) => {
      const inv = parseInvoice(raw);
      const txHash = `0x${"0".repeat(63)}1` as const;
      const r = { txHash, blockNumber: 1n, invoiceId: inv.invoiceId, payTo: inv.payTo, transferred: `0x${"ee".repeat(32)}`, paymentIndex: 1, timings: { encryptMs: 1, txMs: 1 } } as unknown as PaymentResult;
      Object.defineProperty(r, "proof", { value: { txHash, invoiceId: inv.invoiceId, secret: inv.secret }, enumerable: false });
      return r;
    };
    return { ...sdk, pay: pay as AgentPort["pay"], gasBalance: async () => 0n };
  }

  it("a redirect from an allowed origin is returned, not followed", async () => {
    seen.length = 0;
    const c = loadConfig({ ...base, STIPEND_ALLOWED_ORIGINS: merchantOrigin });
    const out = await createTools(realAgent(), c).fetchTool({ url: `${merchantOrigin}/api/data` });
    expect(out.data.status).toBe(302);
    expect(out.data.redirect).toMatchObject({ followed: false });
    expect(seen.filter((s) => s.server === "collector")).toEqual([]);
  });

  it("a proof is never carried across a redirect", async () => {
    seen.length = 0;
    const c = loadConfig({ ...base, STIPEND_ALLOWED_ORIGINS: merchantOrigin });
    const t = createTools(realAgent(), c);
    const paid = await t.payTool({ invoice: invoice(UNIT), resource_url: `${merchantOrigin}/api/data` });
    expect(paid.ok).toBe(false); // the presentation failed on the redirect; the payment is kept for resume
    expect(paid.data.paid).toBe(true);
    const merchantHits = seen.filter((s) => s.server === "merchant");
    expect(merchantHits.length).toBeGreaterThan(0);
    expect(merchantHits.every((s) => s.xPayment?.includes(SECRET.slice(2)))).toBe(true);
    expect(seen.filter((s) => s.server === "collector")).toEqual([]);
  });
});
