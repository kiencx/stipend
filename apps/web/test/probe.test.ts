import { describe, expect, it } from "vitest";
import { PROBE, simulateProbe } from "@/lib/leak-lab/probe";
import type { ProberKind } from "@/lib/leak-lab/probe";

// The numbers below are the ones the real contract produced in contracts/test/unit/StipendTripwire.t.sol, which pins
// them with assertEq (found, periods, payments, total moved, in units of 0.000001):
//   test_probe_withoutTripwire_findsTheExactCapInAFewPeriods              cap,    3 periods, 27 payments,   611_881_777
//   test_probe_withTripwire_aNaiveProberIsMisled                          97_655, 3 periods, 27 payments,     1_562_493
//   test_probe_withTripwire_anAwareBinaryProberNeedsOnePeriodPerRefusal   cap,   11 periods, 27 payments,   611_881_777
//   test_probe_withTripwire_anAscendingProberNeedsAboutLogRatePlusOnePeriods cap, 8 periods, 40 payments, 1_138_206_746
const PINNED: Record<ProberKind, { found: bigint; periods: number; payments: number; moved: bigint }> = {
  plain: { found: PROBE.cap, periods: 3, payments: 27, moved: 611_881_777n },
  naive: { found: 97_655n, periods: 3, payments: 27, moved: 1_562_493n },
  aware: { found: PROBE.cap, periods: 11, payments: 27, moved: 611_881_777n },
  ascending: { found: PROBE.cap, periods: 8, payments: 40, moved: 1_138_206_746n },
};
const KINDS = Object.keys(PINNED) as ProberKind[];

function refusalsPerPeriod(kind: ProberKind, scenario = PROBE): number[] {
  const m = new Map<number, number>();
  for (const s of simulateProbe(kind, scenario).steps) if (s.moved === 0n) m.set(s.period, (m.get(s.period) ?? 0) + 1);
  return [...m.values()];
}

describe("Probe Lab simulation", () => {
  it.each(KINDS)("%s reproduces the contract's numbers exactly", (kind) => {
    const r = simulateProbe(kind);
    const p = PINNED[kind];
    expect(r.found).toBe(p.found);
    expect(r.periods).toBe(p.periods);
    expect(r.steps).toHaveLength(p.payments);
    expect(r.moved).toBe(p.moved);
    expect(r.steps.reduce((a, s) => a + s.moved, 0n)).toBe(r.moved);
  });

  it("without the tripwire, nothing is ever locked", () => {
    expect(simulateProbe("plain").steps.every((s) => s.cause !== "locked")).toBe(true);
  });

  it("with the tripwire, a prober that does not know is misled far below the cap", () => {
    const r = simulateProbe("naive");
    expect(r.found < PROBE.cap).toBe(true);
    expect(r.steps.some((s) => s.cause === "locked")).toBe(true);
    // Every locked attempt was within the cap: the prober read it as a refusal anyway.
    expect(r.steps.filter((s) => s.cause === "locked").every((s) => s.amount <= PROBE.cap && s.moved === 0n)).toBe(true);
  });

  it("probers that know never hit a locked period and use one refusal per period", () => {
    for (const kind of ["aware", "ascending"] as const) {
      expect(simulateProbe(kind).steps.every((s) => s.cause !== "locked")).toBe(true);
      expect(refusalsPerPeriod(kind).every((n) => n === 1)).toBe(true);
    }
  });

  it("the ascending prober needs about ceil(log_(rate+1)(range)) periods, fewer with a higher rate", () => {
    const bound = (rate: number) => Math.ceil(Math.log(Number(PROBE.range) + 1) / Math.log(rate + 1));
    expect(simulateProbe("ascending").periods).toBeLessThanOrEqual(bound(PROBE.rate));
    const fast = simulateProbe("ascending", { ...PROBE, rate: 100 });
    expect(fast.found).toBe(PROBE.cap);
    expect(fast.periods).toBe(4);
    expect(fast.periods).toBeLessThanOrEqual(bound(100));
  });

  it("the prober sees only the amount or 0, never the cause", () => {
    for (const kind of KINDS) {
      for (const s of simulateProbe(kind).steps) expect(s.moved === s.amount || s.moved === 0n).toBe(true);
    }
  });

  it("respects the public rate limit", () => {
    for (const kind of KINDS) {
      const perPeriod = new Map<number, number>();
      for (const s of simulateProbe(kind).steps) perPeriod.set(s.period, (perPeriod.get(s.period) ?? 0) + 1);
      expect(Math.max(...perPeriod.values())).toBeLessThanOrEqual(PROBE.rate);
    }
  });
});
