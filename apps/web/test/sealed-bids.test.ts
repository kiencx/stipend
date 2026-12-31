/**
 * Secret per-RFQ provider prices: deterministic, in 1.20–1.87 in 0.01 steps, pairwise distinct, keyed by a server secret
 * (or a label-derived key from the provider token), and wired into the hosted providers' quotes.
 */
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Address } from "viem";

vi.mock("server-only", () => ({}));

import { ADDRESSES, CHAIN_ID } from "@/lib/config";
import { HOSTED_PROVIDERS, ProviderConfigError, hostedBidKeyFingerprint, hostedBidPrice, hostedBidPrices } from "@/lib/server/demo-providers";
import {
  ProviderPriceConfigError,
  SEALED_BID_MAX,
  SEALED_BID_MIN,
  SEALED_BID_STEP,
  LIVE_ALLOWANCE_MAX_PAYMENTS_PER_PERIOD,
  LIVE_ALLOWANCE_PERIOD_CAP,
  priceKeyFingerprint,
  providerPriceKey,
  providerPriceReady,
  sealedBidPrices,
} from "@/lib/server/provider-prices";
import { providerPostResponse } from "@/lib/server/provider-routes";
import { defaultLiveRunDeps } from "@/lib/server/live-run";
import { createMemoryProviderJournal } from "@/lib/server/provider-journal";

const deployed = JSON.parse(readFileSync(new URL("../../../contracts/deployments/97-live.json", import.meta.url), "utf8")) as {
  allowance: { perTxCap: string; periodCap: string; maxPaymentsPerPeriod: number };
};
const TOKEN = "t".repeat(40);
const SECRET = "price-secret-".padEnd(48, "x");
const IDS = HOSTED_PROVIDERS.map((p) => p.id);
const RFQ = { chainId: 97, rfqAddress: ADDRESSES.rfq as Address, rfqId: "12" };
const env = (v: Record<string, string>) => v as unknown as NodeJS.ProcessEnv;

describe("secret per-RFQ provider prices", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("are deterministic, in range, in 0.01 steps and pairwise distinct for many RFQs", () => {
    const key = providerPriceKey(null, env({ STIPEND_PROVIDER_PRICE_SECRET: SECRET }));
    const winners = new Set<string>();
    for (let i = 0; i < 400; i++) {
      const rfq = { ...RFQ, rfqId: String(i) };
      const a = sealedBidPrices(key, rfq, IDS);
      const b = sealedBidPrices(key, rfq, IDS);
      expect([...a.entries()]).toEqual([...b.entries()]);
      const prices = [...a.values()];
      expect(new Set(prices).size).toBe(IDS.length);
      for (const p of prices) {
        expect(p >= SEALED_BID_MIN && p <= SEALED_BID_MAX).toBe(true);
        expect((p - SEALED_BID_MIN) % SEALED_BID_STEP).toBe(0n);
      }
      winners.add([...a.entries()].sort((x, y) => (x[1] < y[1] ? -1 : 1))[0]![0]);
    }
    // Every provider wins some RFQs: the outcome is not fixed.
    expect(winners).toEqual(new Set(IDS));
  });

  it("change with the RFQ id, the contract, the chain and the secret; '07' and '7' are the same RFQ", () => {
    const key = providerPriceKey(null, env({ STIPEND_PROVIDER_PRICE_SECRET: SECRET }));
    const other = providerPriceKey(null, env({ STIPEND_PROVIDER_PRICE_SECRET: SECRET.replace("x", "y") }));
    const base = [...sealedBidPrices(key, RFQ, IDS).values()];
    const differs = (f: (i: number) => bigint[]) => Array.from({ length: 20 }, (_, i) => f(i)).some((v) => v.join() !== base.join());
    expect(differs((i) => [...sealedBidPrices(key, { ...RFQ, rfqId: String(13 + i) }, IDS).values()])).toBe(true);
    expect(differs(() => [...sealedBidPrices(other, RFQ, IDS).values()])).toBe(true);
    expect(differs((i) => [...sealedBidPrices(key, { ...RFQ, chainId: 98 + i }, IDS).values()])).toBe(true);
    expect([...sealedBidPrices(key, { ...RFQ, rfqId: "012" }, IDS).values()]).toEqual(base);
    expect([...sealedBidPrices(key, { ...RFQ, rfqAddress: RFQ.rfqAddress.toLowerCase() as Address }, IDS).values()]).toEqual(base);
  });

  it("each provider keeps its value when computed jointly (stable per provider)", () => {
    const key = providerPriceKey(TOKEN, env({}));
    const joint = sealedBidPrices(key, RFQ, IDS);
    for (const id of IDS) expect(hostedBidPrice(id, RFQ.rfqId, TOKEN)).toBe(joint.get(id));
  });

  it("the dedicated secret wins over the token; the token fallback is label-derived, never the token itself", () => {
    const fromToken = providerPriceKey(TOKEN, env({}));
    expect(fromToken.equals(Buffer.from(TOKEN))).toBe(false);
    expect(fromToken.length).toBe(32);
    const fromSecret = providerPriceKey(TOKEN, env({ STIPEND_PROVIDER_PRICE_SECRET: SECRET }));
    expect(fromSecret.equals(fromToken)).toBe(false);
    expect(providerPriceKey("other-token".padEnd(40, "z"), env({ STIPEND_PROVIDER_PRICE_SECRET: SECRET })).equals(fromSecret)).toBe(true);
  });

  it("throws a config error without any secret, or with a too-short dedicated secret (no default price)", () => {
    expect(() => providerPriceKey(null, env({}))).toThrow(ProviderPriceConfigError);
    expect(() => providerPriceKey("short", env({}))).toThrow(ProviderPriceConfigError);
    expect(() => providerPriceKey(TOKEN, env({ STIPEND_PROVIDER_PRICE_SECRET: "too-short" }))).toThrow(/at least 32/);
    expect(providerPriceReady(null, env({}))).toBe(false);
    expect(providerPriceReady(TOKEN, env({}))).toBe(true);
    vi.stubEnv("STIPEND_PROVIDER_AUTH_TOKEN", "");
    vi.stubEnv("STIPEND_PROVIDER_PRICE_SECRET", "");
    expect(() => hostedBidPrices({ chainId: CHAIN_ID, rfqAddress: ADDRESSES.rfq, rfqId: "1" }, null)).toThrow(ProviderConfigError);
    // The error never carries a secret value.
    vi.stubEnv("STIPEND_PROVIDER_PRICE_SECRET", "abc");
    try {
      providerPriceKey(TOKEN);
    } catch (e) {
      expect(String((e as Error).message)).not.toContain("abc");
      expect(String((e as Error).message)).not.toContain(TOKEN);
    }
  });

  it("stay within the allowance's period cap for the contract's maximum payments per period (1,000 × max ≤ 2,000.00)", () => {
    // Independent of how the allowance period (aligned to its creation time) meets UTC days.
    expect(LIVE_ALLOWANCE_MAX_PAYMENTS_PER_PERIOD).toBe(BigInt(deployed.allowance.maxPaymentsPerPeriod));
    expect(LIVE_ALLOWANCE_PERIOD_CAP).toBe(BigInt(Number(deployed.allowance.periodCap) * 1e6));
    expect(LIVE_ALLOWANCE_MAX_PAYMENTS_PER_PERIOD * SEALED_BID_MAX).toBeLessThanOrEqual(LIVE_ALLOWANCE_PERIOD_CAP);
    expect(Number(SEALED_BID_MAX)).toBeLessThanOrEqual(Number(deployed.allowance.perTxCap) * 1e6); // per-transaction cap
    expect(SEALED_BID_MIN).toBe(1_200_000n);
    expect((SEALED_BID_MAX - SEALED_BID_MIN) / SEALED_BID_STEP + 1n).toBe(68n);
  });

  it("stay pairwise distinct over 68 slots even when the first derivations collide (counter re-derivation)", () => {
    const key = providerPriceKey(TOKEN, env({}));
    const ids = Array.from({ length: 30 }, (_, i) => `provider-${i}`); // forces collisions in 68 slots
    for (let r = 0; r < 50; r++) {
      const prices = [...sealedBidPrices(key, { ...RFQ, rfqId: String(r) }, ids).values()];
      expect(new Set(prices).size).toBe(ids.length);
      for (const p of prices) expect(p >= SEALED_BID_MIN && p <= SEALED_BID_MAX && (p - SEALED_BID_MIN) % SEALED_BID_STEP === 0n).toBe(true);
    }
    expect(() => sealedBidPrices(key, RFQ, Array.from({ length: 69 }, (_, i) => `p${i}`))).toThrow(/slots/);
  });

  it("the live run reveals exactly the prices the providers quote, under both key sources (production path)", () => {
    const rfqAddress = ADDRESSES.rfq; // checksummed, as stored in run records
    expect(rfqAddress).not.toBe(rfqAddress.toLowerCase());
    for (const secret of [SECRET, ""]) {
      // "" → no dedicated secret: both sides fall back to the key derived from the provider token.
      vi.stubEnv("STIPEND_PROVIDER_PRICE_SECRET", secret);
      vi.stubEnv("STIPEND_PROVIDER_AUTH_TOKEN", TOKEN);
      const deps = defaultLiveRunDeps({ available: true, operatorKey: `0x${"11".repeat(32)}`, authToken: TOKEN, dailyLimit: 6 });
      for (const rfqId of ["7", "9", "123456"]) {
        const revealed = deps.bidPrices!({ chainId: CHAIN_ID, rfqAddress, rfqId });
        for (const id of IDS) {
          // The provider's quote strategy path: hostedBidPrice with the provider token (route default).
          expect(revealed.get(id)).toBe(hostedBidPrice(id, rfqId, TOKEN));
        }
      }
    }
    // The two key sources give different prices for the same RFQ.
    vi.stubEnv("STIPEND_PROVIDER_PRICE_SECRET", SECRET);
    const withSecret = IDS.map((id) => hostedBidPrice(id, "7", TOKEN));
    vi.stubEnv("STIPEND_PROVIDER_PRICE_SECRET", "");
    const withToken = IDS.map((id) => hostedBidPrice(id, "7", TOKEN));
    expect(withSecret.join()).not.toBe(withToken.join());
  });

  it("key fingerprints are short, stable, differ per key, and are not any price", () => {
    const a = providerPriceKey(TOKEN, env({}));
    const b = providerPriceKey(null, env({ STIPEND_PROVIDER_PRICE_SECRET: SECRET }));
    expect(priceKeyFingerprint(a)).toMatch(/^[0-9a-f]{16}$/);
    expect(priceKeyFingerprint(a)).toBe(priceKeyFingerprint(providerPriceKey(TOKEN, env({}))));
    expect(priceKeyFingerprint(a)).not.toBe(priceKeyFingerprint(b));
    vi.stubEnv("STIPEND_PROVIDER_PRICE_SECRET", "");
    expect(hostedBidKeyFingerprint(TOKEN)).toBe(priceKeyFingerprint(a));
    expect(hostedBidKeyFingerprint(null)).toBeNull();
    vi.stubEnv("STIPEND_PROVIDER_PRICE_SECRET", SECRET);
    expect(hostedBidKeyFingerprint(TOKEN)).toBe(priceKeyFingerprint(b));
    const deps = defaultLiveRunDeps({ available: true, operatorKey: `0x${"11".repeat(32)}`, authToken: TOKEN, dailyLimit: 6 });
    expect(deps.bidKeyFingerprint!()).toBe(priceKeyFingerprint(b));
  });

  it("the provider route refuses to quote (503, nothing signed) when no price key can be built", async () => {
    vi.stubEnv("STIPEND_PROVIDER_PRICE_SECRET", "too-short");
    const submit = vi.fn();
    const res = await providerPostResponse(
      "alphaflow-research",
      "/quote",
      new Request("https://stipend.test/api/providers/alphaflow-research/quote", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ rfqId: "1", rfqAddress: ADDRESSES.rfq, specHash: `0x${"11".repeat(32)}`, chainId: 97 }),
      }),
      { authToken: TOKEN, journal: createMemoryProviderJournal(), runtime: { seller: { submitQuote: submit } } as never },
    );
    expect(res.status).toBe(503);
    const text = await res.text();
    expect(text).toContain("provider_unavailable");
    expect(text).not.toContain("too-short");
    expect(submit).not.toHaveBeenCalled();
  });
});
