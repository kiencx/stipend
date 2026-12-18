// Probe Lab: the second leak, and the tripwire that slows it down. Server-rendered from a deterministic replay of Stipend's
// rules (lib/leak-lab/probe.ts); the same scenario runs against the real contract in Forge (StipendTripwire.t.sol).
import { formatToken } from "@/lib/format";
import { PROBE, PROBERS, simulateProbe } from "@/lib/leak-lab/probe";
import type { ProbeResult, ProbeStep, ProberKind } from "@/lib/leak-lab/probe";
import { Badge, Card, Eyebrow, cx } from "../ui";

const KINDS: readonly ProberKind[] = ["plain", "naive", "aware", "ascending"];

/** A looser rate limit, to show how the tripwire's effect shrinks with it. */
const FAST_RATE = 100;

/** Whole tokens, for the "moved" figure. */
function wholeTokens(units: bigint): string {
  return (Number(units) / 10 ** 6).toLocaleString("en-US", { maximumFractionDigits: 0 });
}

const CHIP: Record<ProbeStep["cause"], string> = {
  paid: "border-moss/30 bg-moss-wash text-moss",
  "over-cap": "border-seal/30 bg-seal-wash text-seal-ink",
  locked: "border-brass/40 bg-brass-wash text-brass",
};

function byPeriod(steps: readonly ProbeStep[]): ProbeStep[][] {
  const out: ProbeStep[][] = [];
  for (const s of steps) (out[s.period - 1] ??= []).push(s);
  return out;
}

function Verdict({ r }: { r: ProbeResult }) {
  const exact = r.found === PROBE.cap;
  if (r.kind === "plain" || r.kind === "ascending") return <Badge tone="seal">Cap found · {r.periods} periods</Badge>;
  if (!exact) return <Badge tone="moss">Misled · wrong cap</Badge>;
  return <Badge tone="brass">Cap found · {r.periods} periods</Badge>;
}

function Column({ r }: { r: ProbeResult }) {
  const p = PROBERS[r.kind];
  const periods = byPeriod(r.steps);
  return (
    <Card className="flex flex-col p-5" data-testid={`probe-${r.kind}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">{p.title}</h3>
        <Verdict r={r} />
      </div>
      <p className="mt-1 text-[13px] text-muted">{p.who}</p>
      <dl className="mt-4 grid grid-cols-2 gap-3 border-y border-line py-3 sm:grid-cols-4">
        <div>
          <dt className="text-[11px] uppercase tracking-[0.12em] text-muted">Answer</dt>
          <dd className={cx("tabular font-mono text-lg font-semibold", r.found === PROBE.cap ? "text-seal-ink" : "text-moss")} data-testid="probe-found">
            {formatToken(r.found)}
          </dd>
        </div>
        <div>
          <dt className="text-[11px] uppercase tracking-[0.12em] text-muted">Periods</dt>
          <dd className="tabular font-mono text-lg font-semibold" data-testid="probe-periods">
            {r.periods}
          </dd>
        </div>
        <div>
          <dt className="text-[11px] uppercase tracking-[0.12em] text-muted">Attempts</dt>
          <dd className="tabular font-mono text-lg font-semibold" data-testid="probe-attempts">
            {r.steps.length}
          </dd>
        </div>
        <div>
          <dt className="text-[11px] uppercase tracking-[0.12em] text-muted">Moved</dt>
          <dd className="tabular font-mono text-lg font-semibold" title={`${formatToken(r.moved)} paid to the merchant while probing`}>
            {wholeTokens(r.moved)}
          </dd>
        </div>
      </dl>
      <ol className="mt-3 space-y-1.5" aria-label={`${p.title}: attempts by period`}>
        {periods.map((ps, i) => (
          <li key={i} className="flex items-start gap-2">
            <span className="w-7 shrink-0 pt-0.5 font-mono text-[11px] text-muted">P{i + 1}</span>
            <span className="flex flex-wrap gap-1">
              {ps.map((s, j) => (
                <span
                  key={j}
                  className={cx("rounded border px-1 py-px font-mono text-[10.5px] tabular", CHIP[s.cause])}
                  title={`Tried ${formatToken(s.amount)}; the receipt said ${formatToken(s.moved)}${s.cause === "locked" ? " (locked by an earlier refusal, which only the owner can see)" : ""}`}
                >
                  {formatToken(s.amount)}
                  {s.moved === 0n ? " → 0" : " ✓"}
                </span>
              ))}
            </span>
          </li>
        ))}
      </ol>
    </Card>
  );
}

export function ProbeLab() {
  const results = KINDS.map((k) => simulateProbe(k));
  const [plain, naive, aware, ascending] = results as [ProbeResult, ProbeResult, ProbeResult, ProbeResult];
  const fast = simulateProbe("ascending", { ...PROBE, rate: FAST_RATE });
  return (
    <section id="probe-lab" aria-labelledby="probe-lab-title" className="scroll-mt-24 space-y-6" data-testid="probe-lab">
      <div className="max-w-3xl">
        <Eyebrow>Probe Lab · the leak that is left, and the tripwire</Eyebrow>
        <h2 id="probe-lab-title" className="mt-2 font-display text-3xl font-medium tracking-tight sm:text-4xl">
          Nobody can read the cap. A search can still find it.
        </h2>
        <p className="mt-3 text-[15px] leading-relaxed text-ink-2">
          Each receipt is the amount or 0. An agent, or a seller raising its quotes, can halve the range with every payment. Against a
          secret per-payment cap of <strong className="tabular">{formatToken(PROBE.cap)}</strong>, with {PROBE.rate} payments allowed per
          period, it gets the exact cap in {plain.steps.length} attempts over {plain.periods} periods. The <strong>tripwire</strong> is an
          encrypted flag in the contract: the first payment in a period that a cap refuses locks the rest of that period, under FHE. Later
          receipts are 0 too. It leaves a prober one useful refusal per period. That slows a search down; it does not prevent it.
        </p>
      </div>

      <div className="grid gap-5 md:grid-cols-2">
        {results.map((r) => (
          <Column key={r.kind} r={r} />
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-[12px] text-ink-2">
        <span className="font-medium">The prober sees only the amount or 0. The colour is the cause, which only the owner can decrypt:</span>
        <span className="inline-flex items-center gap-1.5">
          <span className={cx("inline-block size-3 rounded border", CHIP.paid)} /> paid
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className={cx("inline-block size-3 rounded border", CHIP["over-cap"])} /> over the cap
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className={cx("inline-block size-3 rounded border", CHIP.locked)} /> within the cap, but the period was locked
        </span>
      </div>

      <div className="grid gap-5 md:grid-cols-3">
        <Card className="p-5">
          <h3 className="font-semibold">What it changes, and what it does not</h3>
          <p className="mt-2 text-[14px] text-ink-2">
            A prober that does not know about the tripwire reads the locked zeros as refusals and settles on{" "}
            <strong className="tabular">{formatToken(naive.found)}</strong>. One that knows and keeps halving needs{" "}
            <strong>
              {aware.periods} periods instead of {plain.periods}
            </strong>
            . A better one spends its single refusal well: each period it pays rising amounts and stops at the first 0, so it learns about
            log<sub>2</sub>({PROBE.rate + 1}) bits per period, not one. It gets the exact cap in{" "}
            <strong>
              {ascending.periods} periods ({ascending.steps.length} payments)
            </strong>{" "}
            and moves about {wholeTokens(ascending.moved)} tokens doing it (the binary search moves {wholeTokens(aware.moved)}). In general
            about log<sub>rate+1</sub>(range) periods; with {FAST_RATE} payments per period, {fast.periods}. A speed bump, not a wall.
          </p>
        </Card>
        <Card className="p-5">
          <h3 className="font-semibold">An alarm only the owner hears</h3>
          <p className="mt-2 text-[14px] text-ink-2">
            The owner (and viewers) can decrypt the tripwire with the caps. A tripped wire the owner did not expect is a sign of probing: pause
            or revoke before the search ends. It works best with a low payments-per-period limit (fewer steps per period) and the merchant
            allowlist on (every probing payment then really pays a seller the owner chose). Whether the tripwire is on is public, so an agent
            that knows it is on knows after its first 0 that the rest of the period is locked. What stays hidden from merchants and everyone
            else is whether and when it tripped.
          </p>
        </Card>
        <Card className="p-5">
          <h3 className="font-semibold">Where this comes from, and its cost</h3>
          <p className="mt-2 text-[14px] text-ink-2">
            A replay of the contract&apos;s rules in this page. The same scenario runs against the real contract in Forge (
            <code className="font-mono text-[12px]">StipendTripwire.t.sol</code>, <code className="font-mono text-[12px]">test_probe_*</code>)
            with the same four searches and the same numbers. It costs one more FHE <code className="font-mono text-[12px]">and</code> per payment (+25k HCU, about 1.5%).
            Trade-off: an honest payment over the cap also locks the period, so it is off by default.
          </p>
        </Card>
      </div>
    </section>
  );
}
