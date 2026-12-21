import { describe, expect, it } from "vitest";
import { LEDGER_CACHE_CONTROL, LIMITS, allow, clientIp } from "@/lib/server/rate-limit";

describe("per-IP rate limit (per instance)", () => {
  it("allows `limit` requests per window, then refuses until the window passes", () => {
    const key = `t:${Math.random()}`;
    for (let i = 0; i < 3; i++) expect(allow(key, 3, 60_000, 1_000 + i)).toBe(true);
    expect(allow(key, 3, 60_000, 2_000)).toBe(false);
    expect(allow(key, 3, 60_000, 61_000)).toBe(true);
  });

  it("covers every public API route, each within the platform firewall's 30 per minute or close to it", () => {
    expect(Object.keys(LIMITS).sort()).toEqual(["catalog", "item", "ledger", "liveRun", "merchant", "procurementDelivery", "seller"]);
    expect(LIMITS.merchant).toBeLessThanOrEqual(30);
    expect(LIMITS.ledger).toBeLessThanOrEqual(30);
    expect(LIMITS.procurementDelivery).toBeLessThanOrEqual(30);
    expect(LIMITS.liveRun).toBeLessThanOrEqual(30);
  });

  it("lets the CDN serve the ledger briefly", () => {
    expect(LEDGER_CACHE_CONTROL).toBe("public, s-maxage=5, stale-while-revalidate=5");
  });

  it("keys on the first X-Forwarded-For address", () => {
    expect(clientIp(new Request("http://x/", { headers: { "x-forwarded-for": "203.0.113.9, 10.0.0.1" } }))).toBe("203.0.113.9");
    expect(clientIp(new Request("http://x/"))).toBe("local");
  });
});
