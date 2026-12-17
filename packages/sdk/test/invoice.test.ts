import { describe, expect, it } from "vitest";
import {
  InvoiceError,
  PriceLimitError,
  assertPayable,
  createStipendMerchant,
  decodePaymentHeader,
  encodePaymentHeader,
  invoiceIdOf,
  newInvoiceSecret,
  parseInvoice,
  withoutSecret,
} from "../src/index.js";
import type { Invoice } from "../src/index.js";
import { D, FakeKms, MERCHANT, MockChain, OTHER, randomTxHash } from "./helpers.js";

function setup() {
  const kms = new FakeKms();
  const chain = new MockChain(kms);
  const merchant = createStipendMerchant({ publicClient: chain.publicClient(), fhe: kms.client(MERCHANT.address) });
  return { kms, chain, merchant };
}

describe("createInvoice", () => {
  it("issues a stored, single-use invoice bound to chain, contract, token, payTo, price and expiry", async () => {
    const { merchant } = setup();
    const before = Math.floor(Date.now() / 1000);
    const inv = await merchant.createInvoice(1_500_000n, { resource: "/api/data", allowanceId: 7n, ttlSeconds: 120 });
    expect(inv).toMatchObject({
      scheme: "stipend-fhe",
      chainId: 97,
      stipend: D.stipend,
      token: D.token,
      payTo: MERCHANT.address,
      price: "1500000",
      allowanceId: "7",
      resource: "/api/data",
    });
    expect(inv.invoiceId).toMatch(/^0x[0-9a-f]{64}$/);
    expect(inv.secret).toMatch(/^0x[0-9a-f]{64}$/);
    expect(invoiceIdOf(inv.secret)).toBe(inv.invoiceId);
    expect(inv.expiresAt).toBeGreaterThanOrEqual(before + 120);
    expect(inv.expiresAt).toBeLessThanOrEqual(before + 121);
    const rec = await merchant.store.get(inv.invoiceId);
    expect(rec?.state).toBe("open");
    expect(rec?.allowanceId).toBe("7");
    // The merchant stores the terms only, never the secret.
    expect(rec?.invoice).toEqual(withoutSecret(inv));
    expect(JSON.stringify(rec)).not.toContain(inv.secret.slice(2));
    // Round-trips through JSON (what the agent receives).
    expect(parseInvoice(JSON.parse(JSON.stringify(inv)))).toEqual(inv);
  });

  it("uses fresh random ids", async () => {
    const { merchant } = setup();
    const ids = new Set<string>();
    for (let i = 0; i < 20; i++) ids.add((await merchant.createInvoice(1n)).invoiceId);
    expect(ids.size).toBe(20);
  });

  it("refuses a zero, negative or over-uint64 price", async () => {
    const { merchant } = setup();
    await expect(merchant.createInvoice(0n)).rejects.toThrow(/price/);
    await expect(merchant.createInvoice(-1n)).rejects.toThrow(/price/);
    await expect(merchant.createInvoice(2n ** 64n)).rejects.toThrow(/price/);
  });

  it("refuses payTo different from the decrypting account", () => {
    const kms = new FakeKms();
    const chain = new MockChain(kms);
    expect(() =>
      createStipendMerchant({ publicClient: chain.publicClient(), fhe: kms.client(MERCHANT.address), payTo: OTHER.address }),
    ).toThrow(/payTo/);
  });
});

describe("parseInvoice", () => {
  const good = (): Record<string, unknown> => ({
    scheme: "stipend-fhe",
    chainId: 97,
    stipend: D.stipend,
    token: D.token,
    payTo: MERCHANT.address,
    ...newInvoiceSecret(),
    price: "1000000",
    expiresAt: Math.floor(Date.now() / 1000) + 300,
  });

  it("accepts a valid invoice and normalises addresses and id", () => {
    const g = good();
    const raw = { ...g, payTo: MERCHANT.address.toLowerCase(), invoiceId: (g.invoiceId as string).toUpperCase().replace("0X", "0x") };
    const inv = parseInvoice(raw);
    expect(inv.payTo).toBe(MERCHANT.address);
    expect(inv.invoiceId).toBe(g.invoiceId);
  });

  it.each([
    ["scheme", { scheme: "x402" }],
    ["chainId", { chainId: "97" }],
    ["stipend", { stipend: "0x1234" }],
    ["token", { token: 5 }],
    ["payTo", { payTo: "not an address" }],
    ["invoiceId short", { invoiceId: "0x1234" }],
    ["secret missing", { secret: undefined }],
    ["invoiceId not keccak256(secret)", { invoiceId: `0x${"ab".repeat(32)}` }],
    ["price as number", { price: 1000000 }],
    ["price zero", { price: "0" }],
    ["price fractional", { price: "1.5" }],
    ["price over uint64", { price: (2n ** 64n).toString() }],
    ["expiresAt", { expiresAt: "soon" }],
    ["allowanceId", { allowanceId: "0" }],
  ])("rejects bad %s", (_name, patch) => {
    expect(() => parseInvoice({ ...good(), ...patch })).toThrow(InvoiceError);
  });

  it("rejects non-objects", () => {
    expect(() => parseInvoice(null)).toThrow(InvoiceError);
    expect(() => parseInvoice("{}")).toThrow(InvoiceError);
  });
});

describe("assertPayable (agent-side checks)", () => {
  const inv = (patch: Partial<Invoice> = {}): Invoice =>
    parseInvoice({
      scheme: "stipend-fhe",
      chainId: 97,
      stipend: D.stipend,
      token: D.token,
      payTo: MERCHANT.address,
      ...newInvoiceSecret(),
      price: "2000000",
      expiresAt: Math.floor(Date.now() / 1000) + 300,
      ...patch,
    });
  const base = { deployment: D, allowanceId: 3n };

  it("passes a matching invoice", () => {
    expect(() => assertPayable(inv(), { ...base, maxPrice: 2_000_000n })).not.toThrow();
  });
  it("refuses another chain, contract or token", () => {
    expect(() => assertPayable(inv({ chainId: 56 }), base)).toThrow(/chain/);
    expect(() => assertPayable(inv({ stipend: OTHER.address }), base)).toThrow(/Stipend/);
    expect(() => assertPayable(inv({ token: OTHER.address }), base)).toThrow(/token/);
    expect(() => assertPayable(inv({ payTo: D.stipend }), base)).toThrow(/payTo/);
  });
  it("refuses expired or nearly expired invoices", () => {
    const now = Math.floor(Date.now() / 1000);
    expect(() => assertPayable(inv({ expiresAt: now - 1 }), base)).toThrow(InvoiceError);
    expect(() => assertPayable(inv({ expiresAt: now + 5 }), base)).toThrow(/expired/);
    expect(() => assertPayable(inv({ expiresAt: now + 59 }), base)).toThrow(/expired/); // default margin 60 s
    expect(() => assertPayable(inv({ expiresAt: now + 61 }), base)).not.toThrow();
  });
  it("enforces the client-side max price", () => {
    const e = (() => {
      try {
        assertPayable(inv(), { ...base, maxPrice: 1_999_999n });
      } catch (x) {
        return x;
      }
    })();
    expect(e).toBeInstanceOf(PriceLimitError);
    expect((e as PriceLimitError).price).toBe(2_000_000n);
  });
  it("refuses an invoice bound to another allowance", () => {
    expect(() => assertPayable(inv({ allowanceId: "4" }), base)).toThrow(/another allowance/);
    expect(() => assertPayable(inv({ allowanceId: "3" }), base)).not.toThrow();
  });
});

describe("X-PAYMENT header", () => {
  it("round-trips and rejects garbage", () => {
    const p = { txHash: randomTxHash(), ...newInvoiceSecret() };
    expect(decodePaymentHeader(encodePaymentHeader(p))).toEqual(p);
    expect(decodePaymentHeader(JSON.stringify({ txHash: p.txHash, invoiceId: p.invoiceId }))).toBeUndefined(); // no secret
    expect(decodePaymentHeader("nope")).toBeUndefined();
    expect(decodePaymentHeader(JSON.stringify({ txHash: "0x12", invoiceId: p.invoiceId }))).toBeUndefined();
    expect(decodePaymentHeader("x".repeat(600))).toBeUndefined();
    expect(decodePaymentHeader(undefined)).toBeUndefined();
  });
});
