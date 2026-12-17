import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { ConfigurationError, loadConfig } from "../src/config.js";
import type { McpConfig } from "../src/config.js";
import { buildServer } from "../src/server.js";
import { createTools } from "../src/tools.js";
import { KEY, MERCHANT, SECRET, fakeAgent, invoice } from "./fake-agent.js";

const UNIT = 1_000_000n;
const ENV = {
  STIPEND_AGENT_PRIVATE_KEY: KEY,
  STIPEND_ALLOWANCE_ID: "7",
  STIPEND_MAX_PRICE: "2.00",
  STIPEND_EXPECTED_PAY_TO: MERCHANT,
};
const config = (over: Record<string, string | undefined> = {}): McpConfig => loadConfig({ ...ENV, ...over });

function noSecrets(text: string) {
  expect(text.toLowerCase()).not.toContain(SECRET.slice(2).toLowerCase());
  expect(text.toLowerCase()).not.toContain(KEY.slice(2).toLowerCase());
}

describe("configuration", () => {
  it("requires the key, allowance, a hard max price and the merchants to pay", () => {
    for (const k of Object.keys(ENV)) {
      expect(() => loadConfig({ ...ENV, [k]: undefined })).toThrow(ConfigurationError);
    }
    expect(() => config({ STIPEND_MAX_PRICE: "0" })).toThrow(/above 0/);
    expect(() => config({ STIPEND_MAX_PRICE: "1.1234567" })).toThrow(ConfigurationError);
    expect(() => config({ STIPEND_EXPECTED_PAY_TO: "0x1234" })).toThrow(ConfigurationError);
    expect(() => config({ STIPEND_AGENT_PRIVATE_KEY: "0x12" })).toThrow(ConfigurationError);
    const c = config({ STIPEND_ALLOWED_ORIGINS: "https://stipend-theta.vercel.app/api, http://localhost:3000" });
    expect(c.maxPrice).toBe(2n * UNIT);
    expect(c.allowedOrigins).toEqual(["https://stipend-theta.vercel.app", "http://localhost:3000"]);
  });

  it("never puts the key in an error message", () => {
    try {
      loadConfig({ ...ENV, STIPEND_ALLOWANCE_ID: "x" });
    } catch (e) {
      noSecrets((e as Error).message);
    }
  });
});

describe("tools", () => {
  it("stipend_fetch pays a 402 within the limit and strips the invoice secret from the output", async () => {
    const c = config();
    const { agent, calls } = fakeAgent({ maxPrice: c.maxPrice, expectedPayTo: c.expectedPayTo, price: 1_500_000n });
    const t = createTools(agent, c);
    const out = await t.fetchTool({ url: "https://merchant.example/api/merchant/quote" });
    expect(out.ok).toBe(true);
    expect(calls.pay).toEqual([1_500_000n]);
    expect(out.data.payment).toMatchObject({ price: "1.5", payTo: MERCHANT });
    const { safeJson } = await import("../src/redact.js");
    const text = safeJson(out.data, t.secrets);
    noSecrets(text);
    expect(text).toContain("[redacted]");
    expect(t.session[0]!.outcome).toBe("delivered");
  });

  it("refuses a price above the hard limit without paying, and a call cannot raise the limit", async () => {
    const c = config();
    const { agent, calls } = fakeAgent({ maxPrice: c.maxPrice, expectedPayTo: c.expectedPayTo, price: 8n * UNIT });
    const t = createTools(agent, c);
    const out = await t.fetchTool({ url: "https://merchant.example/api/merchant/report", max_price: "100" });
    expect(out.ok).toBe(false);
    expect(out.data).toMatchObject({ error: "price_limit", price: "8", maxPrice: "2", paid: false });
    expect(calls.pay).toEqual([]);
    expect(calls.fetch[0]!.maxPrice).toBe(2n * UNIT);
  });

  it("a call can lower the limit", async () => {
    const c = config();
    const { agent, calls } = fakeAgent({ maxPrice: c.maxPrice, expectedPayTo: c.expectedPayTo, price: 1_500_000n });
    const out = await createTools(agent, c).fetchTool({ url: "https://merchant.example/q", max_price: "1.00" });
    expect(out.data.error).toBe("price_limit");
    expect(calls.fetch[0]!.maxPrice).toBe(UNIT);
  });

  it("refuses to pay a merchant that is not expected", async () => {
    const c = config();
    const other = "0x000000000000000000000000000000000000dEaD";
    const { agent, calls } = fakeAgent({ maxPrice: c.maxPrice, expectedPayTo: c.expectedPayTo, price: UNIT, payTo: other });
    const out = await createTools(agent, c).fetchTool({ url: "https://relay.example/q" });
    expect(out.data.error).toBe("invalid_invoice");
    expect(calls.pay).toEqual([]);
  });

  it("enforces STIPEND_ALLOWED_ORIGINS and http(s) only", async () => {
    const c = config({ STIPEND_ALLOWED_ORIGINS: "https://stipend-theta.vercel.app" });
    const { agent, calls } = fakeAgent({ maxPrice: c.maxPrice, expectedPayTo: c.expectedPayTo, price: UNIT });
    const t = createTools(agent, c);
    expect((await t.fetchTool({ url: "https://evil.example/q" })).data.error).toBe("invalid_input");
    expect((await t.fetchTool({ url: "file:///etc/passwd" })).data.error).toBe("invalid_input");
    expect(calls.fetch).toEqual([]);
    expect((await t.fetchTool({ url: "https://stipend-theta.vercel.app/api/merchant/quote" })).ok).toBe(true);
  });

  it("stipend_pay pays an invoice, reports the decrypted receipt, never echoes the secret, and can resume via stipend_fetch", async () => {
    // Without resource_url the proof is bound on its first presentation, which needs STIPEND_ALLOWED_ORIGINS (guardrails.test.ts).
    const c = config({ STIPEND_ALLOWED_ORIGINS: "https://merchant.example" });
    const { agent, calls } = fakeAgent({ maxPrice: c.maxPrice, expectedPayTo: c.expectedPayTo, receipt: 0n });
    const t = createTools(agent, c);
    const out = await t.payTool({ invoice: JSON.stringify({ error: "payment_required", invoice: invoice(UNIT) }) });
    expect(out.ok).toBe(true);
    expect(out.data.receipt).toMatch(/^refused/);
    const { safeJson } = await import("../src/redact.js");
    noSecrets(safeJson(out.data, t.secrets));
    const tx = out.data.txHash as string;
    const again = await t.fetchTool({ url: "https://merchant.example/q", resume_tx: tx });
    expect(again.ok).toBe(true);
    expect(calls.fetch.at(-1)!.resumed).toBe(true);
    expect(calls.pay).toEqual([UNIT]);
    expect((await t.fetchTool({ url: "https://merchant.example/q", resume_tx: `0x${"99".repeat(32)}` })).data.error).toBe("invalid_input");
  });

  it("stipend_pay refuses over-limit invoices", async () => {
    const c = config();
    const { agent, calls } = fakeAgent({ maxPrice: c.maxPrice, expectedPayTo: c.expectedPayTo });
    const out = await createTools(agent, c).payTool({ invoice: invoice(3n * UNIT) });
    expect(out.data.error).toBe("price_limit");
    expect(calls.pay).toEqual([]);
  });

  it("stipend_status reports public state and guardrails, not caps", async () => {
    const c = config();
    const { agent } = fakeAgent({ maxPrice: c.maxPrice, expectedPayTo: c.expectedPayTo });
    const out = await createTools(agent, c).statusTool();
    expect(out.data.allowance).toMatchObject({ id: "7", status: "active", paymentsThisPeriod: "2 of 10" });
    expect(out.data.guardrails).toMatchObject({ maxPricePerPayment: "2", expectedPayTo: [MERCHANT] });
  });
});

describe("MCP protocol", () => {
  it("lists the three tools and runs them through a client, with no secret in any result", async () => {
    const c = config();
    const { agent } = fakeAgent({ maxPrice: c.maxPrice, expectedPayTo: c.expectedPayTo, price: 1_500_000n });
    const server = buildServer(agent, c);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0.0.0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    const { tools } = await client.listTools();
    expect(tools.map((x) => x.name).sort()).toEqual(["stipend_fetch", "stipend_pay", "stipend_status"]);

    const fetched = await client.callTool({ name: "stipend_fetch", arguments: { url: "https://merchant.example/api/merchant/quote" } });
    expect(fetched.isError).toBeFalsy();
    const text = (fetched.content as { type: string; text: string }[])[0]!.text;
    noSecrets(text);
    expect(JSON.parse(text).payment.price).toBe("1.5");

    const over = await client.callTool({ name: "stipend_pay", arguments: { invoice: invoice(5n * UNIT) as unknown as Record<string, unknown> } });
    expect(over.isError).toBe(true);
    noSecrets((over.content as { text: string }[])[0]!.text);

    const status = await client.callTool({ name: "stipend_status", arguments: {} });
    const s = JSON.parse((status.content as { text: string }[])[0]!.text);
    expect(s.sessionPayments).toHaveLength(1);
    noSecrets(JSON.stringify(s));
    await client.close();
  });
});
