import { getAddress, isAddress, isAddressEqual, isHex, keccak256, toHex } from "viem";
import type { Address, Hex } from "viem";
import type { StipendDeployment } from "./chain.js";
import { InvoiceError, PriceLimitError } from "./errors.js";

/** Scheme name of the x402-style Stipend payment. Not compatible with x402 or Binance B402 (those settle public
 *  ERC-20 transfers); only the shape of the HTTP exchange is borrowed. */
export const STIPEND_SCHEME = "stipend-fhe";

/** Header carrying the payment proof on the retried request: JSON `{ txHash, invoiceId, secret }`. */
export const PAYMENT_HEADER = "x-payment";
/** Optional request header naming the allowance that will pay. The merchant then binds the invoice to it. */
export const ALLOWANCE_HEADER = "x-stipend-allowance";

const MAX_UINT64 = 0xffff_ffff_ffff_ffffn;

/**
 * The terms of an invoice, as the merchant stores them. Amounts are in token base units (cUSDCMock: 6 decimals) as
 * decimal strings. Only `invoiceId` goes on chain.
 *
 * Privacy of the price: the quote travels only in the 402 response to the requester. A gate made with
 * `requirePayment({ price })` quotes the SAME price to everyone who asks, so that price is effectively public; a
 * per-requester private quote needs the merchant to call `createInvoice(price)` per requester.
 */
export interface Invoice {
  readonly scheme: typeof STIPEND_SCHEME;
  readonly chainId: number;
  readonly stipend: Address;
  readonly token: Address;
  /** The merchant address that must be the `merchant` of the `Payment` event. */
  readonly payTo: Address;
  /** bytes32, random, single use. */
  readonly invoiceId: Hex;
  /** Base units, decimal string. */
  readonly price: string;
  /** Unix seconds. The payment must be mined at or before this time. */
  readonly expiresAt: number;
  /** Set when the request named its allowance: only a payment from this allowance is accepted. */
  readonly allowanceId?: string;
  /** What the invoice pays for (path of the protected resource). */
  readonly resource?: string;
  readonly description?: string;
}

/**
 * An invoice as sent to the requester in the 402 body: the terms plus `secret`, 32 random bytes with
 * `invoiceId = keccak256(secret)`. The secret never goes on chain and the merchant does not store it. Presenting a
 * payment requires it, so the public `{ txHash, invoiceId }` of a payment is useless to anyone but the requester.
 */
export interface IssuedInvoice extends Invoice {
  readonly secret: Hex;
}

/** Proof sent in the {@link PAYMENT_HEADER} header. */
export interface PaymentProof {
  readonly txHash: Hex;
  readonly invoiceId: Hex;
  /** The invoice secret from the 402 body. */
  readonly secret: Hex;
}

/** Body of a 402 response. */
export interface PaymentRequiredBody {
  readonly error: "payment_required" | "payment_pending";
  /** Why the previous payment was not accepted (an error code), if there was one. */
  readonly reason?: string;
  readonly message?: string;
  readonly invoice: IssuedInvoice;
}

/** 32 random bytes from the platform CSPRNG. */
export function randomBytes32(): Hex {
  const b = new Uint8Array(32);
  globalThis.crypto.getRandomValues(b);
  return toHex(b);
}

/** A fresh invoice secret and its id (`keccak256(secret)`). */
export function newInvoiceSecret(): { secret: Hex; invoiceId: Hex } {
  const secret = randomBytes32();
  return { secret, invoiceId: invoiceIdOf(secret) };
}

/** `keccak256(secret)`, lower-case. */
export function invoiceIdOf(secret: Hex): Hex {
  return keccak256(secret).toLowerCase() as Hex;
}

/** True when `secret` is the preimage of `invoiceId`. Constant work; reveals nothing about stored invoices. */
export function secretMatches(proof: Pick<PaymentProof, "invoiceId" | "secret">): boolean {
  return invoiceIdOf(proof.secret) === proof.invoiceId.toLowerCase();
}

function isBytes32(x: unknown): x is Hex {
  return typeof x === "string" && isHex(x, { strict: true }) && x.length === 66;
}

/** Validates an invoice received in a 402 body, including `invoiceId == keccak256(secret)`. Throws
 *  {@link InvoiceError}. */
export function parseInvoice(x: unknown): IssuedInvoice {
  const bad = (what: string): never => {
    throw new InvoiceError("invalid_invoice", `invalid invoice: ${what}`);
  };
  if (typeof x !== "object" || x === null) return bad("not an object");
  const o = x as Record<string, unknown>;
  if (o.scheme !== STIPEND_SCHEME) bad("scheme");
  if (typeof o.chainId !== "number" || !Number.isSafeInteger(o.chainId)) bad("chainId");
  for (const k of ["stipend", "token", "payTo"] as const) {
    if (typeof o[k] !== "string" || !isAddress(o[k] as string, { strict: false })) bad(k);
  }
  if (!isBytes32(o.invoiceId)) bad("invoiceId");
  if (!isBytes32(o.secret)) bad("secret");
  if (invoiceIdOf(o.secret as Hex) !== (o.invoiceId as string).toLowerCase()) bad("invoiceId is not keccak256(secret)");
  if (typeof o.price !== "string" || !/^[0-9]{1,20}$/.test(o.price)) bad("price");
  const price = BigInt(o.price as string);
  if (price === 0n || price > MAX_UINT64) bad("price out of range");
  if (typeof o.expiresAt !== "number" || !Number.isSafeInteger(o.expiresAt) || o.expiresAt <= 0) bad("expiresAt");
  if (o.allowanceId !== undefined && (typeof o.allowanceId !== "string" || !/^[1-9][0-9]{0,77}$/.test(o.allowanceId))) {
    bad("allowanceId");
  }
  if (o.resource !== undefined && typeof o.resource !== "string") bad("resource");
  if (o.description !== undefined && typeof o.description !== "string") bad("description");
  return {
    scheme: STIPEND_SCHEME,
    chainId: o.chainId as number,
    stipend: getAddress(o.stipend as string),
    token: getAddress(o.token as string),
    payTo: getAddress(o.payTo as string),
    invoiceId: (o.invoiceId as string).toLowerCase() as Hex,
    secret: (o.secret as string).toLowerCase() as Hex,
    price: price.toString(),
    expiresAt: o.expiresAt as number,
    ...(o.allowanceId !== undefined ? { allowanceId: o.allowanceId as string } : {}),
    ...(o.resource !== undefined ? { resource: o.resource as string } : {}),
    ...(o.description !== undefined ? { description: o.description as string } : {}),
  };
}

export function invoicePrice(invoice: Invoice): bigint {
  return BigInt(invoice.price);
}

export interface PayabilityCheck {
  readonly deployment: StipendDeployment;
  /** The paying allowance. */
  readonly allowanceId: bigint;
  /** Client-side price guard. */
  readonly maxPrice?: bigint;
  /** Merchants this client expects to pay. When set, an invoice whose `payTo` is not listed is refused, so a site
   *  cannot relay another merchant's invoice (and its secret) to make the agent pay that merchant. */
  readonly expectedPayTo?: Address | readonly Address[];
  /** Refuse invoices that expire sooner than this, in seconds. Default 60. */
  readonly minSecondsLeft?: number;
  /** Unix seconds. Default: now. */
  readonly now?: number;
}

/** The agent-side checks before paying: right chain, contract and token, not expired, within the price guard, and
 *  bound (if at all) to this allowance. Throws {@link InvoiceError} or {@link PriceLimitError}. */
export function assertPayable(invoice: Invoice, check: PayabilityCheck): void {
  const d = check.deployment;
  if (invoice.chainId !== d.chainId) throw new InvoiceError("invalid_invoice", "invoice is for another chain");
  if (!isAddressEqual(invoice.stipend, d.stipend)) throw new InvoiceError("invalid_invoice", "invoice names another Stipend contract");
  if (!isAddressEqual(invoice.token, d.token)) throw new InvoiceError("invalid_invoice", "invoice names another token");
  if (isAddressEqual(invoice.payTo, d.stipend)) throw new InvoiceError("invalid_invoice", "payTo cannot be the Stipend contract");
  if (check.expectedPayTo !== undefined) {
    const allowed = typeof check.expectedPayTo === "string" ? [check.expectedPayTo] : check.expectedPayTo;
    if (!allowed.some((a) => isAddressEqual(a, invoice.payTo))) {
      throw new InvoiceError("invalid_invoice", "invoice pays a merchant this client does not expect (expectedPayTo)");
    }
  }
  if (invoice.allowanceId !== undefined && invoice.allowanceId !== check.allowanceId.toString()) {
    throw new InvoiceError("invalid_invoice", "invoice is bound to another allowance");
  }
  const now = check.now ?? Math.floor(Date.now() / 1000);
  if (invoice.expiresAt < now + (check.minSecondsLeft ?? 60)) throw new InvoiceError("invoice_expired", "invoice expired or about to");
  const price = invoicePrice(invoice);
  if (check.maxPrice !== undefined && price > check.maxPrice) throw new PriceLimitError(price, check.maxPrice);
}

export function encodePaymentHeader(proof: PaymentProof): string {
  return JSON.stringify({ txHash: proof.txHash, invoiceId: proof.invoiceId, secret: proof.secret });
}

/** Parses the {@link PAYMENT_HEADER} value. Returns undefined when it is malformed. Does NOT check the secret against
 *  the invoice id: see {@link secretMatches}. */
export function decodePaymentHeader(value: string | null | undefined): PaymentProof | undefined {
  if (!value || value.length > 512) return undefined;
  try {
    const o = JSON.parse(value) as Record<string, unknown>;
    if (!isBytes32(o.txHash) || !isBytes32(o.invoiceId) || !isBytes32(o.secret)) return undefined;
    return { txHash: o.txHash.toLowerCase() as Hex, invoiceId: o.invoiceId.toLowerCase() as Hex, secret: o.secret.toLowerCase() as Hex };
  } catch {
    return undefined;
  }
}

/** The invoice terms without the secret (what the merchant stores, and what the SDK puts in events). */
export function withoutSecret(invoice: Invoice | IssuedInvoice): Invoice {
  const { secret: _secret, ...terms } = invoice as IssuedInvoice;
  return terms;
}
