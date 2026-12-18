// Probe Lab: an agent (or a merchant raising its quotes) cannot decrypt its caps, but every receipt is the amount or 0,
// so a binary search over the per-payment cap recovers it. This file replays Stipend's rules for that search, with and
// without the tripwire. Pure and deterministic; the same scenario, with the same numbers, runs against the real
// contract in contracts/test/unit/StipendTripwire.t.sol (`test_probe_*`) and is pinned by test/probe.test.ts.

const UNIT = 1_000_000n;

/** The scenario, identical to the Forge test. */
export const PROBE = {
  /** The secret per-payment cap: 37.421337. */
  cap: 37_421_337n,
  /** What the prober knows: the cap is below 100.00. */
  range: 100n * UNIT,
  /** Public `maxPaymentsPerPeriod`. */
  rate: 10,
  /** The period budget, large enough never to be the binding cap here. */
  periodCap: 10_000n * UNIT,
} as const;

export type ProberKind = "plain" | "naive" | "aware";

export const PROBERS: Record<ProberKind, { tripwire: boolean; title: string; who: string }> = {
  plain: { tripwire: false, title: "No tripwire", who: "Binary search on the receipts" },
  naive: { tripwire: true, title: "Tripwire on · prober does not know", who: "Same search, reads every 0 as \u201cover the cap\u201d" },
  aware: { tripwire: true, title: "Tripwire on · prober knows", who: "After any 0 it waits for the next period" },
};

export interface ProbeStep {
  /** 1-based period of the attempt. */
  readonly period: number;
  readonly amount: bigint;
  /** What the receipt says moved: the amount or 0. */
  readonly moved: bigint;
  /** Why it moved 0, which only the owner can learn (by decrypting the tripwire state): over the cap, or locked by an
   *  earlier refusal in the same period. The prober sees only `moved`. */
  readonly cause: "paid" | "over-cap" | "locked";
}

export interface ProbeResult {
  readonly kind: ProberKind;
  readonly steps: readonly ProbeStep[];
  /** The prober's answer: the highest amount it saw paid. */
  readonly found: bigint;
  readonly periods: number;
  /** Total moved to the prober's side while probing. */
  readonly spent: bigint;
}

/** Runs the search against Stipend's rules: approved = amount if armed && amount <= perTxCap && amount <= room, and a
 *  refusal by a cap disarms the tripwire for the rest of the period. */
export function simulateProbe(kind: ProberKind, scenario: typeof PROBE = PROBE): ProbeResult {
  const { tripwire } = PROBERS[kind];
  const steps: ProbeStep[] = [];
  let period = 1;
  let paymentsInPeriod = 0;
  let spentInPeriod = 0n;
  let armed = true;
  let spent = 0n;
  const nextPeriod = () => {
    period++;
    paymentsInPeriod = 0;
    spentInPeriod = 0n;
    armed = true;
  };

  let lo = 0n; // highest amount seen paid
  let hi = scenario.range + 1n; // lowest amount seen refused
  while (hi - lo > 1n) {
    if (paymentsInPeriod >= scenario.rate) nextPeriod();
    const amount = lo + (hi - lo) / 2n;
    paymentsInPeriod++;
    const room = scenario.periodCap > spentInPeriod ? scenario.periodCap - spentInPeriod : 0n;
    const withinCaps = amount <= scenario.cap && amount <= room;
    const ok = withinCaps && (!tripwire || armed);
    const cause: ProbeStep["cause"] = ok ? "paid" : withinCaps ? "locked" : "over-cap";
    if (tripwire) armed = armed && withinCaps;
    const moved = ok ? amount : 0n;
    spentInPeriod += moved;
    spent += moved;
    steps.push({ period, amount, moved, cause });

    if (moved === amount) {
      lo = amount;
    } else {
      hi = amount;
      if (kind === "aware" && hi - lo > 1n) nextPeriod();
    }
  }
  return { kind, steps, found: lo, periods: period, spent };
}
