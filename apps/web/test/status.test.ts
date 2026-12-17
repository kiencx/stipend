import { describe, expect, it } from "vitest";
import { allowanceStatus, currentPeriod } from "@/lib/status";

const a = { periodStart: 1000, expiry: 100_000, periodLength: 3600, maxPaymentsPerPeriod: 10, paymentsInPeriod: 3, paused: false, revoked: false, periodElapsed: false };

describe("allowance status", () => {
  it("orders revoked > expired > paused > active", () => {
    expect(allowanceStatus(a, 2000).key).toBe("active");
    expect(allowanceStatus({ ...a, paused: true }, 2000).key).toBe("paused");
    expect(allowanceStatus({ ...a, paused: true }, 100_000).key).toBe("expired");
    expect(allowanceStatus({ ...a, revoked: true, paused: true }, 100_000).key).toBe("revoked");
  });

  it("reports the current period, resetting the counter after the stored period ended", () => {
    expect(currentPeriod(a, 2000)).toEqual({ used: 3, endsAt: 4600 });
    expect(currentPeriod(a, 1000 + 3600 * 2 + 5)).toEqual({ used: 0, endsAt: 1000 + 3600 * 3 });
    expect(currentPeriod({ ...a, expiry: 3000 }, 2000)).toEqual({ used: 3, endsAt: 3000 });
  });
});
