// A fake agent for unit tests: no chain, no FHE. Mirrors the SDK agent's guards (price limit, payTo) closely enough
// to test the tools, and records what it was asked to do.
import type { Address, Hex } from "viem";
import { PriceLimitError, InvoiceError, invoiceIdOf, invoicePrice, parseInvoice } from "@stipend-protocol/sdk";
import type { AllowanceInfo, FetchWithPayOptions, IssuedInvoice, PaymentProof, PaymentResult } from "@stipend-protocol/sdk";
import type { AgentPort } from "../src/tools.js";

export const AGENT = "0x00000000000000000000000000000000000a6e17" as Address;
export const MERCHANT = "0x21789dc925Fb23f42998aBA55848F1a9B8b064f3" as Address;
export const STIPEND = "0xCB6695B2083ac9A6be7Deac0e5F04c3be2987A30" as Address;
export const TOKEN = "0xbD875FBC6048461f703691793049Da082CeF9e78" as Address;
export const SECRET = `0x5e${"ab".repeat(31)}` as Hex;
export const KEY = `0x${"11".repeat(32)}` as Hex;

export function invoice(price: bigint, payTo: Address = MERCHANT, secret: Hex = SECRET): IssuedInvoice {
  return {
    scheme: "stipend-fhe",
    chainId: 97,
    stipend: STIPEND,
    token: TOKEN,
    payTo,
    invoiceId: invoiceIdOf(secret),
    price: price.toString(),
    expiresAt: Math.floor(Date.now() / 1000) + 300,
    secret,
  } as IssuedInvoice;
}

export interface FakeOptions {
  maxPrice: bigint;
  expectedPayTo: readonly Address[];
  /** What a 402 endpoint asks for; undefined: the URL answers 200 without payment. */
  price?: bigint;
  payTo?: Address;
  receipt?: bigint;
}

export function fakeAgent(o: FakeOptions) {
  const calls = { pay: [] as bigint[], fetch: [] as { url: string; maxPrice: bigint | undefined; resumed: boolean; redirect: RequestRedirect | undefined }[] };
  let n = 0;
  const pay = async (raw: unknown, opts: { maxPrice?: bigint } = {}): Promise<PaymentResult> => {
    const inv = parseInvoice(raw);
    const price = invoicePrice(inv);
    const limit = opts.maxPrice !== undefined && opts.maxPrice < o.maxPrice ? opts.maxPrice : o.maxPrice;
    if (price > limit) throw new PriceLimitError(price, limit);
    if (!o.expectedPayTo.some((a) => a.toLowerCase() === inv.payTo.toLowerCase())) throw new InvoiceError("invalid_invoice", "payTo is not an expected merchant");
    calls.pay.push(price);
    const txHash = `0x${(++n).toString(16).padStart(64, "0")}` as Hex;
    const r = { txHash, blockNumber: 1n, invoiceId: inv.invoiceId, payTo: inv.payTo, transferred: `0x${"ee".repeat(32)}` as Hex, paymentIndex: n, timings: { encryptMs: 1, txMs: 1 } } as PaymentResult;
    Object.defineProperty(r, "proof", { value: { txHash, invoiceId: inv.invoiceId, secret: inv.secret } satisfies PaymentProof, enumerable: false });
    return r;
  };
  const agent: AgentPort = {
    address: AGENT,
    allowanceId: 7n,
    pay: pay as AgentPort["pay"],
    async fetchWithPay(url: string | URL, init?: RequestInit, opts: FetchWithPayOptions = {}) {
      calls.fetch.push({ url: String(url), maxPrice: opts.maxPrice, resumed: !!opts.resume, redirect: init?.redirect });
      if (opts.resume) return Response.json({ data: "resumed delivery" });
      if (o.price === undefined) return Response.json({ free: true });
      const inv = invoice(o.price, o.payTo ?? MERCHANT);
      opts.onEvent?.({ type: "payment_required", invoice: inv, status: 402 });
      const p = await pay(inv, opts.maxPrice !== undefined ? { maxPrice: opts.maxPrice } : {});
      opts.onEvent?.({ type: "paid", payment: p });
      // A careless merchant echoing the secret back must not leak through the tool.
      return Response.json({ data: { pair: "BNB/USD", price: "612.40" }, echo: { secret: SECRET }, note: `proof ${SECRET}` });
    },
    async decryptReceipt() {
      return o.receipt ?? o.price ?? 0n;
    },
    async getAllowance(): Promise<AllowanceInfo> {
      return {
        id: 7n, owner: "0x358aC78450594066376737E1bad32a22e772aB5B", agent: AGENT, periodStart: 0, expiry: Math.floor(Date.now() / 1000) + 3600,
        periodLength: 86400, maxPaymentsPerPeriod: 10, paymentsInPeriod: 2, paused: false, revoked: false, allowlistEnabled: false, periodElapsed: false,
      };
    },
    async gasBalance() {
      return 1_000_000_000_000_000n;
    },
  };
  return { agent, calls };
}
