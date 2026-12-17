/**
 * Stateless invoices: the merchant keeps no invoice database. The 32-byte invoice secret itself carries the terms the
 * merchant needs at verification time, authenticated by an HMAC under a merchant-only key:
 *
 *   byte  0        0x5e                      version tag of this layout
 *   bytes 1..8     price                      uint64, big endian, token base units
 *   bytes 9..12    expiresAt                  uint32, big endian, unix seconds
 *   bytes 13..16   bound allowance id         uint32, big endian, 0 = not bound
 *   bytes 17..21   nonce                      5 random bytes (two otherwise identical invoices never share a secret)
 *   bytes 22..31   tag                        first 10 bytes of HMAC-SHA256(key, context || bytes 0..21)
 *
 * `context` binds the tag to the merchant's chain, Stipend contract, token, payTo and to the resource the invoice is
 * for, so an invoice for one product or one merchant cannot be presented for another. `invoiceId = keccak256(secret)`
 * as for stored invoices, so the agent side and the chain are unchanged.
 *
 * Security notes:
 * - The secret is still a bearer credential known only to the requester: an outsider cannot compute it (it needs the
 *   key) and `invoiceId` does not reveal it.
 * - The tag is 80 bits. A forger can only test guesses online, one HTTP request each, and the gate rejects a bad tag
 *   before touching the chain.
 * - There is no per-invoice state, so a valid proof can be presented more than once: ANYONE holding it (the buyer, or
 *   whoever the buyer shares it with) can re-fetch until the re-delivery window closes (expiry + `redeliverySeconds`,
 *   default 10 min). The merchant re-verifies the payment on chain each time. The response is the same purchase only
 *   if the merchant derives it from the verified payment alone (not from the clock). Two different proofs can never
 *   redeem one payment, because a proof is (txHash, invoiceId, secret) and the secret is the keccak preimage of the
 *   on-chain invoiceId. Merchants whose goods must be delivered once (shipping, credits) need a stored invoice.
 */
import { concat, hexToBytes, isHex, numberToHex, stringToBytes, toHex } from "viem";
import type { Address, Hex } from "viem";
import { ConfigError } from "./errors.js";

export const SIGNED_INVOICE_VERSION = 0x5e;
const TAG_BYTES = 10;
const NONCE_BYTES = 5;
const MAX_UINT32 = 0xffff_ffffn;
const MAX_UINT64 = 0xffff_ffff_ffff_ffffn;
const DOMAIN = "stipend-signed-invoice-v1";

/** Terms recovered from a signed secret. */
export interface SignedInvoiceTerms {
  readonly price: bigint;
  readonly expiresAt: number;
  /** Undefined when the invoice is not bound to an allowance. */
  readonly allowanceId: bigint | undefined;
}

/** What the tag is bound to, besides the terms. */
export interface SignedInvoiceContext {
  readonly chainId: number;
  readonly stipend: Address;
  readonly token: Address;
  readonly payTo: Address;
  /** The resource (path) the invoice is for. Empty string when none. */
  readonly resource: string;
}

export interface SignedInvoiceCodec {
  /** A fresh secret for these terms. Throws ConfigError when a term does not fit the layout. */
  issue(terms: SignedInvoiceTerms, context: SignedInvoiceContext): Promise<Hex>;
  /** The terms if `secret` was issued by this key for `context`, else undefined. Does not check expiry. */
  open(secret: Hex, context: SignedInvoiceContext): Promise<SignedInvoiceTerms | undefined>;
}

function contextBytes(c: SignedInvoiceContext): Uint8Array {
  return hexToBytes(
    concat([
      toHex(stringToBytes(DOMAIN)),
      numberToHex(c.chainId, { size: 4 }),
      c.stipend.toLowerCase() as Hex,
      c.token.toLowerCase() as Hex,
      c.payTo.toLowerCase() as Hex,
      // Variable length last: every field before it has a fixed size, so the encoding is unambiguous.
      toHex(stringToBytes(c.resource)),
    ]),
  );
}

/** Constant-time comparison of two equal-length byte arrays. */
function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

/**
 * Creates a codec from a merchant-only key (at least 32 bytes; keep it server-side, separate from any wallet key or
 * derived from one with a KDF). Uses WebCrypto HMAC-SHA256 (Node 20+, browsers, edge runtimes).
 */
export function createSignedInvoiceCodec(key: Hex | Uint8Array): SignedInvoiceCodec {
  const raw = typeof key === "string" ? (isHex(key, { strict: true }) ? hexToBytes(key) : undefined) : key;
  if (!raw || raw.length < 32) throw new ConfigError("signed-invoice key must be at least 32 bytes");
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new ConfigError("WebCrypto (crypto.subtle) is required for signed invoices");
  const keyPromise = subtle.importKey("raw", new Uint8Array(raw), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);

  async function tag(body: Uint8Array, c: SignedInvoiceContext): Promise<Uint8Array> {
    const ctx = contextBytes(c);
    const msg = new Uint8Array(ctx.length + body.length);
    msg.set(ctx, 0);
    msg.set(body, ctx.length);
    const mac = new Uint8Array(await subtle.sign("HMAC", await keyPromise, msg));
    return mac.slice(0, TAG_BYTES);
  }

  return {
    async issue(t, c) {
      if (t.price <= 0n || t.price > MAX_UINT64) throw new ConfigError("price must be in (0, 2^64)");
      if (!Number.isSafeInteger(t.expiresAt) || t.expiresAt <= 0 || BigInt(t.expiresAt) > MAX_UINT32) {
        throw new ConfigError("expiresAt does not fit in a uint32");
      }
      const bound = t.allowanceId ?? 0n;
      if (bound < 0n || bound > MAX_UINT32) throw new ConfigError("allowanceId does not fit a signed invoice (uint32)");
      const nonce = new Uint8Array(NONCE_BYTES);
      globalThis.crypto.getRandomValues(nonce);
      const body = hexToBytes(
        concat([
          numberToHex(SIGNED_INVOICE_VERSION, { size: 1 }),
          numberToHex(t.price, { size: 8 }),
          numberToHex(t.expiresAt, { size: 4 }),
          numberToHex(bound, { size: 4 }),
          toHex(nonce),
        ]),
      );
      const secret = new Uint8Array(32);
      secret.set(body, 0);
      secret.set(await tag(body, c), body.length);
      return toHex(secret);
    },

    async open(secret, c) {
      if (!isHex(secret, { strict: true }) || secret.length !== 66) return undefined;
      const b = hexToBytes(secret);
      if (b[0] !== SIGNED_INVOICE_VERSION) return undefined;
      const body = b.slice(0, 32 - TAG_BYTES);
      if (!equalBytes(await tag(body, c), b.slice(32 - TAG_BYTES))) return undefined;
      const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
      const price = view.getBigUint64(1);
      const expiresAt = view.getUint32(9);
      const bound = view.getUint32(13);
      if (price === 0n) return undefined;
      return { price, expiresAt, allowanceId: bound === 0 ? undefined : BigInt(bound) };
    },
  };
}
