import { describe, expect, it } from "vitest";
import { PROBE, simulateProbe } from "@/lib/leak-lab/probe";

// The numbers below are the ones the real contract produced in contracts/test/unit/StipendTripwire.t.sol:
//   test_probe_withoutTripwire_findsTheExactCapInAFewPeriods     periods 3, payments 27, found = cap
//   test_probe_withTripwire_aNaiveProberIsMisled                 found 97655 (0.097655), periods 3
//   test_probe_withTripwire_anAwareProberNeedsOnePeriodPerRefusal periods 11, payments 27, found = cap

describe("Probe Lab simulation", () => {
  it("without the tripwire, a binary search recovers the exact cap in 27 payments over 3 periods", () => {
    const r = simulateProbe("plain");
    expect(r.found).toBe(PROBE.cap);
    expect(r.steps).toHaveLength(27);
    expect(r.periods).toBe(3);
    expect(r.steps.every((s) => s.cause !== "locked")).toBe(true);
  });

  it("with the tripwire, a prober that does not know is misled far below the cap", () => {
    const r = simulateProbe("naive");
    expect(r.found).toBe(97_655n);
    expect(r.periods).toBe(3);
    expect(r.steps.some((s) => s.cause === "locked")).toBe(true);
    // Every locked attempt was within the cap: the prober read it as a refusal anyway.
    expect(r.steps.filter((s) => s.cause === "locked").every((s) => s.amount <= PROBE.cap && s.moved === 0n)).toBe(true);
  });

  it("with the tripwire, a prober that knows needs one period per refusal", () => {
    const r = simulateProbe("aware");
    expect(r.found).toBe(PROBE.cap);
    expect(r.steps).toHaveLength(27);
    expect(r.periods).toBe(11);
    expect(r.steps.every((s) => s.cause !== "locked")).toBe(true);
    const refusalsPerPeriod = new Map<number, number>();
    for (const s of r.steps) if (s.moved === 0n) refusalsPerPeriod.set(s.period, (refusalsPerPeriod.get(s.period) ?? 0) + 1);
    expect([...refusalsPerPeriod.values()].every((n) => n === 1)).toBe(true);
  });

  it("the prober sees only the amount or 0, never the cause", () => {
    for (const kind of ["plain", "naive", "aware"] as const) {
      for (const s of simulateProbe(kind).steps) expect(s.moved === s.amount || s.moved === 0n).toBe(true);
    }
  });

  it("respects the public rate limit", () => {
    for (const kind of ["plain", "naive", "aware"] as const) {
      const perPeriod = new Map<number, number>();
      for (const s of simulateProbe(kind).steps) perPeriod.set(s.period, (perPeriod.get(s.period) ?? 0) + 1);
      expect(Math.max(...perPeriod.values())).toBeLessThanOrEqual(PROBE.rate);
    }
  });
});
