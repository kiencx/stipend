/**
 * Secret per-RFQ prices of the three hosted demo providers.
 *
 * Each provider's quote for an RFQ is derived from HMAC-SHA256 over (chainId, rfqAddress, rfqId, providerId) with a server
 * secret, so the outcome of a live run cannot be predicted from the public code, yet the same RFQ always yields the same
 * prices (a retried or recovered quote submits the same amount, and the live run can publish the bids after settlement so
 * anyone can check them against who was paid; the bids are self-reported by the demo providers).
 *
 * Range 1.20–1.87 cUSDC in 0.01 steps (68 slots). Why that range: the live-run allowance (#17) has an encrypted
 * per-transaction cap of 5.00, a period cap of 15.00, at most 8 payments per period (maxPaymentsPerPeriod), and a
 * tripwire that locks the period if a payment would exceed a cap. The period is aligned to the allowance's creation
 * time, not to UTC midnight, so the live run's daily quota windows do not line up with it. The bound therefore rests on
 * the contract alone: 8 payments per period × 1.87 = 14.96 ≤ 15.00, whatever the quota windows and whatever
 * STIPEND_LIVE_RUN_DAILY_LIMIT is set to, for every period that holds only secret-price payments. Raise the range only
 * together with that allowance.
 *
 * Transitional period: allowance #17's period current at deployment already holds three 2.40 payments (RFQs #7, #8, #9 on
 * 21 Dec 2026). That one period can still reach the cap or the tripwire; runs then complete with payout 0 (outcome
 * `no_payout`) until the period rolls over.
 *
 * The secret and the prices are never logged and never returned before settlement.
 */
import "server-only";
import { createHmac } from "node:crypto";
import type { Address } from "viem";

/** 1.20 cUSDC (6 decimals). */
export const SEALED_BID_MIN = 1_200_000n;
/** 1.87 cUSDC (6 decimals). Must keep 8 payments × max ≤ the 15.00 period cap: see the module comment. */
export const SEALED_BID_MAX = 1_870_000n;
/** The allowance's maxPaymentsPerPeriod and period cap that bound SEALED_BID_MAX (allowance #17). */
export const LIVE_ALLOWANCE_MAX_PAYMENTS_PER_PERIOD = 8n;
export const LIVE_ALLOWANCE_PERIOD_CAP = 15_000_000n;
/** 0.01 cUSDC. */
export const SEALED_BID_STEP = 10_000n;
const SLOTS = (SEALED_BID_MAX - SEALED_BID_MIN) / SEALED_BID_STEP + 1n; // 68

/** Domain-separation label, used both for the fallback key derivation and inside every price message. */
export const PROVIDER_PRICE_LABEL = "stipend/provider-price/v1";
export const PROVIDER_PRICE_SECRET_ENV = "STIPEND_PROVIDER_PRICE_SECRET";
const MIN_SECRET_LENGTH = 32;
/** Bound on the counter used to make the prices pairwise distinct (68 slots, 3 providers: never reached in practice). */
const MAX_COUNTER = 256;

export class ProviderPriceConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderPriceConfigError";
  }
}

export interface SealedBidRfq {
  readonly chainId: number;
  readonly rfqAddress: Address;
  readonly rfqId: string;
}

/**
 * The HMAC key for prices: `STIPEND_PROVIDER_PRICE_SECRET` (≥32 chars) when set; otherwise derived from the provider auth
 * token with a domain-separation label (so the token itself is never used as a price key). Throws when neither exists or
 * when the dedicated secret is set but too short (never falls back to a default).
 */
export function providerPriceKey(authToken: string | null | undefined, env: NodeJS.ProcessEnv = process.env): Buffer {
  const raw = env[PROVIDER_PRICE_SECRET_ENV]?.trim();
  if (raw) {
    if (raw.length < MIN_SECRET_LENGTH) {
      throw new ProviderPriceConfigError(`${PROVIDER_PRICE_SECRET_ENV} must be at least ${MIN_SECRET_LENGTH} characters.`);
    }
    return Buffer.from(raw, "utf8");
  }
  const token = authToken?.trim();
  if (token && token.length >= MIN_SECRET_LENGTH) return createHmac("sha256", token).update(PROVIDER_PRICE_LABEL).digest();
  throw new ProviderPriceConfigError("Provider pricing is not configured on this deployment.");
}

/** True when a price key can be built (the value is not returned). */
export function providerPriceReady(authToken: string | null | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    providerPriceKey(authToken, env);
    return true;
  } catch {
    return false;
  }
}

export const PROVIDER_PRICE_FINGERPRINT_LABEL = "stipend/provider-price/fingerprint/v1";

/**
 * A short, non-secret fingerprint of the price key (first 8 bytes of HMAC(key, distinct label), hex). Stored with each run
 * so a reveal can tell whether the key changed since the run quoted. It reveals nothing about prices: they use another
 * HMAC message under the same key.
 */
export function priceKeyFingerprint(key: Uint8Array): string {
  return createHmac("sha256", key).update(PROVIDER_PRICE_FINGERPRINT_LABEL).digest().subarray(0, 8).toString("hex");
}

function slotPrice(key: Uint8Array, rfq: SealedBidRfq, providerId: string, counter: number): bigint {
  const rfqId = BigInt(rfq.rfqId).toString(); // canonical decimal: "07" and "7" are the same RFQ
  const msg = [PROVIDER_PRICE_LABEL, String(rfq.chainId), rfq.rfqAddress.toLowerCase(), rfqId, providerId, String(counter)].join("|");
  const digest = createHmac("sha256", key).update(msg).digest();
  return SEALED_BID_MIN + (digest.readBigUInt64BE(0) % SLOTS) * SEALED_BID_STEP;
}

/**
 * Prices for one RFQ, computed jointly for the provider set so they are pairwise distinct: providers are taken in the
 * given (fixed) order, and a provider whose price collides with an earlier one re-derives with counter 1, 2, … until it
 * is free. Pass the same ordered set every time (HOSTED_PROVIDERS) and each provider keeps a stable value per RFQ.
 */
export function sealedBidPrices(key: Uint8Array, rfq: SealedBidRfq, providerIds: readonly string[]): Map<string, bigint> {
  if (!/^\d+$/.test(rfq.rfqId)) throw new Error("rfqId must be a decimal string.");
  if (BigInt(providerIds.length) > SLOTS) throw new Error("More providers than price slots.");
  const out = new Map<string, bigint>();
  const taken = new Set<bigint>();
  for (const id of providerIds) {
    if (out.has(id)) throw new Error("Duplicate provider id.");
    let price: bigint | undefined;
    for (let counter = 0; counter < MAX_COUNTER; counter++) {
      const p = slotPrice(key, rfq, id, counter);
      if (!taken.has(p)) {
        price = p;
        break;
      }
    }
    if (price === undefined) throw new Error("Could not derive a distinct price.");
    taken.add(price);
    out.set(id, price);
  }
  return out;
}
