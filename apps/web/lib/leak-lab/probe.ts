// Probe Lab: an agent (or a merchant raising its quotes) cannot decrypt its caps, but every receipt is the amount or 0,
// so a search over the per-payment cap recovers it. This file replays Stipend's rules for four searches, with and
// without the tripwire. Pure and deterministic; the same scenario and the same algorithms run against the real
// contract in contracts/test/unit/StipendTripwire.t.sol (`_probe`, `_probeAscending`, `test_probe_*`), and
// test/probe.test.ts pins the numbers the contract produced. Change one, change both.

const UNIT = 1_000_000n;

export interface ProbeScenario {
  readonly cap: bigint;
  readonly range: bigint;
  readonly rate: number;
  readonly periodCap: bigint;
}

/** The scenario, identical to the Forge test. */
export const PROBE: ProbeScenario = {
  /** The secret per-payment cap: 37.421337. */
  cap: 37_421_337n,
  /** What the prober knows: the cap is below 100.00. */
  range: 100n * UNIT,
  /** Public `maxPaymentsPerPeriod`. */
  rate: 10,
  /** The period budget, large enough never to be the binding cap here. */
  periodCap: 10_000n * UNIT,
};

export type ProberKind = "plain" | "naive" | "aware" | "ascending";

export const PROBERS: Record<ProberKind, { tripwire: boolean; title: string; who: string }> = {
  plain: { tripwire: false, title: "No tripwire", who: "Binary search on the receipts" },
  naive: { tripwire: true, title: "Tripwire on · prober does not know", who: "Same search, reads every 0 as \u201cover the cap\u201d" },
  aware: { tripwire: true, title: "Tripwire on · binary, knows", who: "Binary search; after any 0 it waits for the next period" },
  ascending: {
    tripwire: true,
    title: "Tripwire on · ascending, knows",
    who: "Each period: pays rising amounts that split the range in rate + 1 steps, stops at the first 0",
  },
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
  /** Total moved to the merchant while probing. */
  readonly moved: bigint;
}

/** Runs the search against Stipend's rules: approved = amount if armed && amount <= perTxCap && amount <= room, and a
 *  refusal by a cap disarms the tripwire for the rest of the period.
 *  - plain / naive / aware: binary search (the Forge `_probe`); `aware` moves to the next period after any 0.
 *  - ascending (the Forge `_probeAscending`): in each period pays lo + (hi - lo) * k / (rate + 1) for k = 1..rate,
 *    skipping amounts not above lo, and stops at the first 0; then the next period. */
export function simulateProbe(kind: ProberKind, scenario: ProbeScenario = PROBE): ProbeResult {
  const { tripwire } = PROBERS[kind];
  const steps: ProbeStep[] = [];
  let period = 1;
  let paymentsInPeriod = 0;
  let spentInPeriod = 0n;
  let armed = true;
  let moved = 0n;
  const nextPeriod = () => {
    period++;
    paymentsInPeriod = 0;
    spentInPeriod = 0n;
    armed = true;
  };
  /** One payment under the contract's rules; returns what the receipt says moved. */
  const pay = (amount: bigint): bigint => {
    if (paymentsInPeriod >= scenario.rate) throw new Error("over the public rate limit: the contract would revert");
    paymentsInPeriod++;
    const room = scenario.periodCap > spentInPeriod ? scenario.periodCap - spentInPeriod : 0n;
    const withinCaps = amount <= scenario.cap && amount <= room;
    const ok = withinCaps && (!tripwire || armed);
    const cause: ProbeStep["cause"] = ok ? "paid" : withinCaps ? "locked" : "over-cap";
    if (tripwire) armed = armed && withinCaps;
    const out = ok ? amount : 0n;
    spentInPeriod += out;
    moved += out;
    steps.push({ period, amount, moved: out, cause });
    return out;
  };

  let lo = 0n; // highest amount seen paid
  let hi = scenario.range + 1n; // lowest amount seen refused
  if (kind === "ascending") {
    const parts = BigInt(scenario.rate) + 1n;
    let first = true;
    while (hi - lo > 1n) {
      if (!first) nextPeriod();
      first = false;
      const base = lo;
      const width = hi - lo;
      for (let k = 1n; k <= BigInt(scenario.rate); k++) {
        const amount = base + (width * k) / parts;
        if (amount <= lo) continue;
        if (pay(amount) === amount) {
          lo = amount;
        } else {
          hi = amount;
          break;
        }
      }
    }
  } else {
    while (hi - lo > 1n) {
      if (paymentsInPeriod >= scenario.rate) nextPeriod();
      const amount = lo + (hi - lo) / 2n;
      if (pay(amount) === amount) {
        lo = amount;
      } else {
        hi = amount;
        if (kind === "aware" && hi - lo > 1n) nextPeriod();
      }
    }
  }
  return { kind, steps, found: lo, periods: period, moved };
}
