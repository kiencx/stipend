"use client";
/**
 * "Run a live sealed auction on chain 97": one button, no wallet. The server acts as the buyer's AI operator and runs a
 * real StipendRFQ round against the three hosted demo suppliers (see lib/server/live-run.ts). This page polls
 * `advance` every ~4 s while a run is in progress; any visitor's page may advance it (the server lease makes that safe).
 * After settlement it shows the providers' bids (published by the providers only then), checks the FHE winner against the
 * lowest bid, verifies the seller's EIP-712 signature in the browser and shows the run's total gas.
 */
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import type { LiveRun, LiveRunPhase, LiveRunReport } from "@/lib/server/live-run";
import { SITE_URL, TOKEN_SYMBOL } from "@/lib/config";
import { RATE_LIMITED_MESSAGE, isRateLimited } from "@/lib/http";
import { formatDate, formatToken, shortHex } from "@/lib/format";
import { verifyReportSignature } from "@/lib/rfq/verify-attestation";
import type { ExpectedRfq, SignatureCheck } from "@/lib/rfq/verify-attestation";
import { cancelExplanation, cancelStepLabel } from "@/lib/rfq/live-run-copy";
import { MAX_GAS_ATTEMPTS } from "@/lib/rfq/live-run-limits";
import { CopyButton, StepRow, useTicker } from "../client-ui";
import type { RowStatus } from "../client-ui";
import { AddressLink, Badge, Button, Card, ExternalLink, Eyebrow, SealGlyph, TxLink } from "../ui";

const POLL_MS = 4_000;
const BACKOFF_MS = 10_000;
const TERMINAL: ReadonlySet<LiveRunPhase> = new Set(["done", "failed", "cancelled"]);
/** Extra polls a finished run may make to pick up its gas total (the server also bounds its own receipt reads). */
const MAX_GAS_POLLS = MAX_GAS_ATTEMPTS;

function providerLabel(name: string): string {
  return name.replace(/\s*\((Hosted|Local) Demo Provider\)/, "");
}

interface Quota {
  readonly usedToday: number;
  readonly dailyLimit: number;
  readonly yourRemaining: number;
  readonly resetsAt: string;
}

interface StatusBody {
  readonly available: boolean;
  readonly reason?: string;
  readonly quota: Quota | null;
  readonly run: LiveRun | null;
  readonly serverTime: number;
}

const PHASE_TEXT: Record<LiveRunPhase, string> = {
  preparing: "Getting ready…",
  opening: "Opening the auction on BNB testnet…",
  quoting: "The suppliers are encrypting and sending their prices…",
  waiting: "Bidding is open. The contract settles when the deadline passes.",
  settling: "Finding the lowest price and paying, all encrypted…",
  cancelling: "Cancelling the auction…",
  delivering: "Asking each supplier for the report. Only the one that was paid delivers.",
  done: "Finished.",
  failed: "The run stopped.",
  cancelled: "The auction was cancelled.",
};

const PHASE_INDEX: Record<LiveRunPhase, number> = {
  preparing: 0,
  opening: 0,
  quoting: 1,
  waiting: 2,
  settling: 3,
  cancelling: 3,
  delivering: 4,
  done: 5,
  failed: -1,
  cancelled: 5,
};

function shareUrl(id: string): string {
  const origin = typeof window !== "undefined" ? window.location.origin : SITE_URL;
  return `${origin}/procurement?run=${encodeURIComponent(id)}`;
}

/** The step a failed run stopped in: the first one not yet completed. */
function failedAt(run: LiveRun): number {
  if (!run.txs.open || !run.rfqId) return 0;
  if (run.quotes.some((q) => q.status === "pending")) return 1;
  if (!run.txs.settle && !run.txs.cancel) return run.onChainQuoteCount === null ? 2 : 3;
  return 4;
}

function stepStatus(run: LiveRun, index: number): RowStatus {
  if (run.phase === "failed") {
    const at = failedAt(run);
    return index < at ? "done" : index === at ? "failed" : "skipped";
  }
  if (run.phase === "cancelled") {
    if (index <= 2) return "done";
    return index === 3 ? "warn" : "skipped";
  }
  const current = PHASE_INDEX[run.phase];
  if (index < current) return "done";
  if (index === current) return "running";
  return "pending";
}

export function LiveRunPanel() {
  const [status, setStatus] = useState<StatusBody | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [run, setRun] = useState<LiveRun | null>(null);
  const [offset, setOffset] = useState(0); // serverTime - local time, seconds
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [pollTick, setPollTick] = useState(0);
  /** When the server first answered `busy` (another request is running a step) in the current streak, ms. */
  const [busySince, setBusySince] = useState<number | null>(null);
  const [shared, setShared] = useState(false);
  /** Follow-up polls made after the run finished, to read its gas total. */
  const [gasPolls, setGasPolls] = useState(0);
  /** A run that was already over when the page opened: shown in short, with its steps folded. */
  const [earlierId, setEarlierId] = useState<string | null>(null);

  const syncClock = useCallback((serverTime: unknown) => {
    if (typeof serverTime === "number") setOffset(serverTime - Date.now() / 1000);
  }, []);

  // Initial load: status (quota + current run), or the shared run named in ?run=.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const wanted = new URLSearchParams(window.location.search).get("run");
      try {
        const res = await fetch("/api/procurement/live-run", { cache: "no-store" });
        const body = (await res.json().catch(() => null)) as StatusBody | null;
        if (cancelled) return;
        if (!res.ok || !body) {
          setLoadError(isRateLimited(res.status) ? RATE_LIMITED_MESSAGE : "Live runs are not reachable right now. The recorded auction below still works.");
          return;
        }
        setStatus(body);
        syncClock(body.serverTime);
        let shown = body.run;
        if (shown && shown.id !== wanted && TERMINAL.has(shown.phase)) setEarlierId(shown.id);
        if (wanted && /^[A-Za-z0-9_-]{8,32}$/.test(wanted) && wanted !== body.run?.id) {
          const r = await fetch(`/api/procurement/live-run/${encodeURIComponent(wanted)}`, { cache: "no-store" });
          const b = (await r.json().catch(() => null)) as { run?: LiveRun } | null;
          if (!cancelled && r.ok && b?.run) {
            shown = b.run;
            setShared(true);
          }
        } else if (wanted && wanted === body.run?.id) {
          setShared(true);
        }
        if (!cancelled) setRun(shown);
      } catch {
        if (!cancelled) setLoadError("Live runs are not reachable right now. The recorded auction below still works.");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [syncClock]);

  const runId = run?.id;
  const terminal = run ? TERMINAL.has(run.phase) : true;
  const wantsGas = Boolean(run && (run.phase === "done" || run.phase === "cancelled") && !run.gas && (run.gasAttempts ?? 0) < MAX_GAS_ATTEMPTS && gasPolls < MAX_GAS_POLLS);

  // Poll `advance` while the run is in progress (and a few times after it finished, for its gas total).
  useEffect(() => {
    if (!runId || (terminal && !wantsGas)) return;
    let cancelled = false;
    const delay = pollTick === 0 ? 600 : pollError ? BACKOFF_MS : POLL_MS;
    const t = window.setTimeout(async () => {
      try {
        const res = await fetch("/api/procurement/live-run/advance", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ runId }),
          cache: "no-store",
        });
        const body = (await res.json().catch(() => null)) as { run?: LiveRun; busy?: boolean; serverTime?: number; message?: string } | null;
        if (cancelled) return;
        if (res.ok && body?.run) {
          const now = Date.now();
          setBusySince((prev) => (body.busy ? (prev ?? now) : null));
          setRun(body.run);
          syncClock(body.serverTime);
          setPollError(null);
        } else {
          setPollError(isRateLimited(res.status) ? RATE_LIMITED_MESSAGE : "The server did not answer this poll; retrying.");
        }
      } catch {
        if (!cancelled) setPollError("Network error while polling; retrying.");
      } finally {
        if (!cancelled) {
          if (terminal) setGasPolls((n) => n + 1);
          setPollTick((n) => n + 1);
        }
      }
    }, delay);
    return () => {
      cancelled = true;
      window.clearTimeout(t);
    };
  }, [runId, terminal, wantsGas, pollTick, pollError, syncClock]);

  // A run that failed before its auction opened used no quota: read the real numbers again.
  const failedHere = run?.phase === "failed" && pollTick > 0;
  useEffect(() => {
    if (!failedHere) return;
    let cancelled = false;
    fetch("/api/procurement/live-run", { cache: "no-store" })
      .then((res) => (res.ok ? (res.json() as Promise<StatusBody>) : null))
      .then((body) => {
        if (!cancelled && body?.quota) setStatus((s) => (s ? { ...s, quota: body.quota } : s));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [failedHere]);

  const nowMs = useTicker(Boolean(run) && !terminal, 1_000);
  const nowSec = nowMs / 1000 + offset;

  async function start() {
    setStarting(true);
    setStartError(null);
    try {
      const res = await fetch("/api/procurement/live-run", { method: "POST", cache: "no-store" });
      const body = (await res.json().catch(() => null)) as
        | { run?: LiveRun; serverTime?: number; message?: string; quota?: Quota; error?: string }
        | null;
      if ((res.status === 200 || res.status === 201) && body?.run) {
        setRun(body.run);
        setShared(false);
        syncClock(body.serverTime);
        setPollTick(0);
        setGasPolls(0);
        setPollError(null);
        if (res.status === 201) {
          setStatus((s) => (s?.quota ? { ...s, quota: { ...s.quota, usedToday: s.quota.usedToday + 1, yourRemaining: Math.max(0, s.quota.yourRemaining - 1) } } : s));
        }
        window.history.replaceState(null, "", `/procurement?run=${encodeURIComponent(body.run.id)}`);
      } else if (res.status === 429 && body?.error === "quota_exhausted") {
        setStartError(`${body.message ?? "Today's live runs are used up."} Resets ${body.quota ? formatDate(Date.parse(body.quota.resetsAt) / 1000) : "at 00:00 UTC"}.`);
        const { quota: latest } = body;
        if (latest) setStatus((s) => (s ? { ...s, quota: latest } : s));
      } else if (isRateLimited(res.status)) {
        setStartError(RATE_LIMITED_MESSAGE);
      } else {
        setStartError(typeof body?.message === "string" ? body.message : `Could not start a run (HTTP ${res.status}).`);
      }
    } catch {
      setStartError("Network error: could not start a run.");
    } finally {
      setStarting(false);
    }
  }

  if (loadError) {
    return (
      <Card className="p-5 text-[13.5px] text-ink-2" data-testid="live-run-panel">
        {loadError}
      </Card>
    );
  }
  if (!status) {
    return (
      <Card className="p-5 text-[13.5px] text-muted" data-testid="live-run-panel" aria-busy="true">
        Checking whether a live run is available…
      </Card>
    );
  }
  if (!status.available) {
    return (
      <Card className="p-5" data-testid="live-run-panel">
        <Eyebrow>Live run</Eyebrow>
        <p className="mt-1.5 text-[14px] text-ink-2">
          {status.reason === "operator_out_of_gas" ? "Live runs are paused: the demo wallet is out of test gas." : "Live runs are not enabled on this deployment."}{" "}
          <a href="#sealed-auction" className="underline decoration-line-2 underline-offset-4 hover:decoration-ink">
            The recorded auction below
          </a>{" "}
          shows every step.
        </p>
      </Card>
    );
  }

  const quota = status.quota;
  const inProgress = Boolean(run) && !terminal;
  const canStart = !inProgress && !starting && (quota?.yourRemaining ?? 0) > 0;

  return (
    <Card className="overflow-hidden" data-testid="live-run-panel" aria-labelledby="live-run-title">
      <div className="border-b border-line bg-paper/70 px-5 py-5 sm:px-6">
        <div className="flex flex-wrap items-center gap-2">
          <Eyebrow>Live, no wallet</Eyebrow>
          <Badge tone="neutral">Test tokens only</Badge>
        </div>
        <h2 id="live-run-title" className="mt-2 font-display text-2xl font-medium tracking-tight text-ink sm:text-3xl">
          Run a live sealed auction
        </h2>
        <p className="mt-1.5 max-w-3xl text-[14px] leading-relaxed text-ink-2">
          One click opens a real auction on BNB Smart Chain testnet. Three suppliers send encrypted prices, the contract pays the lowest
          one within the owner&apos;s encrypted limits, and the winner delivers a signed report. It takes about 3 minutes.
        </p>
        <p className="mt-2 max-w-3xl text-[14px] leading-relaxed text-ink-2">
          A script plays the buyer here, and our team runs the three suppliers. For an AI model making the same purchase, see{" "}
          <Link href="/#claude" className="underline decoration-line-2 underline-offset-4 hover:decoration-ink">
            how Claude ran auction #5
          </Link>
          .
        </p>

        <div className="mt-4 flex flex-wrap items-center gap-3">
          <Button variant="seal" size="lg" onClick={start} disabled={!canStart} busy={starting}>
            {starting ? "Starting…" : inProgress ? "Run in progress" : run ? "Run another live auction" : "Run a live sealed auction"}
          </Button>
        </div>
        {startError && (
          <p role="alert" className="mt-3 rounded-lg border border-seal/30 bg-seal-wash px-3 py-2 text-[13px] text-seal-ink">
            {startError}
          </p>
        )}

        <details className="mt-4 text-[12.5px] leading-relaxed text-ink-2">
          <summary className="cursor-pointer font-medium text-ink">What is real here, and what is not</summary>
          <ul className="mt-2 list-disc space-y-1 pl-5">
            <li>Real transactions on BSC Testnet (chain 97) with {TOKEN_SYMBOL} test tokens. No real money moves.</li>
            <li>
              The three suppliers are demo services run by the Stipend team inside this same deployment, each with its own test
              wallet. Each one prices every auction from a server secret (1.20–1.87 {TOKEN_SYMBOL}), so nobody can predict the winner
              from the code, but the team that runs them could. That is why they publish their own bids after settlement, so
              anyone can check the published bids against who was paid. The bids are self-reported by the demo providers; on
              chain they stay ciphertexts.
            </li>
            <li>
              Prices, the winner and the owner&apos;s budget go on chain only in encrypted form. Each supplier can decrypt only its own
              price and payout.
            </li>
            <li>
              Runs are public: this page acts as the buyer, and the run&apos;s record (its share link and raw JSON) shows every
              visitor which supplier delivered the report and that the others&apos; payout was 0.
            </li>
            <li>Runs are rate-limited and one runs at a time; if someone else&apos;s run is in progress you watch that one.</li>
            <li>The recorded auction below always works and shows every step.</li>
          </ul>
        </details>
      </div>

      {run && (
        <RunView
          run={run}
          nowSec={nowSec}
          pollError={pollError}
          shared={shared}
          compact={run.id === earlierId}
          serverBusy={busySince !== null && !terminal && nowMs - busySince > 8_000}
        />
      )}
    </Card>
  );
}

function RunView({
  run,
  nowSec,
  pollError,
  shared,
  compact,
  serverBusy,
}: {
  run: LiveRun;
  nowSec: number;
  pollError: string | null;
  shared: boolean;
  compact: boolean;
  serverBusy: boolean;
}) {
  const terminal = TERMINAL.has(run.phase);
  const created = Date.parse(run.createdAt) / 1000;
  const ended = terminal ? Date.parse(run.updatedAt) / 1000 : nowSec;
  const elapsed = Math.max(0, Math.round(ended - created));
  const remaining = run.deadline !== null ? Math.max(0, Math.ceil(run.deadline - nowSec)) : null;
  const submitted = run.quotes.filter((q) => q.status === "submitted");
  const url = shareUrl(run.id);

  return (
    <div className="px-5 py-5 sm:px-6">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <p className="text-[13px] text-ink-2">
          {shared ? "Shared run" : compact ? "Last run" : "Run"} <span className="font-mono">{run.id}</span>
          {run.rfqId && (
            <>
              {" "}
              · auction <span className="font-mono">#{run.rfqId}</span>
            </>
          )}{" "}
          · started {formatDate(created)}
        </p>
        <p className="tabular font-mono text-[12px] text-muted">
          {terminal ? "took" : "elapsed"} {Math.floor(elapsed / 60)}:{String(elapsed % 60).padStart(2, "0")}
        </p>
      </div>

      <p aria-live="polite" className="mt-2 text-[14px] font-medium text-ink">
        {run.phase === "cancelling" ? `${cancelStepLabel(run.cancelReason)}…` : PHASE_TEXT[run.phase]}
        {run.phase === "waiting" && remaining !== null && remaining > 0 && <> Bidding closes in {remaining} s.</>}
      </p>
      {pollError && !terminal && <p className="mt-1 text-[12.5px] text-brass">{pollError}</p>}
      {serverBusy && !pollError && (
        <p className="mt-1 text-[12.5px] text-muted">
          A server step is in progress (a transaction receipt or a supplier&apos;s FHE work can take up to a minute). This page
          keeps watching.
        </p>
      )}

      {compact && <SealedBids run={run} />}
      {compact && !run.report && <Result run={run} />}
      <Fold when={compact} label={run.report ? "Show every step, its transaction and the signed report" : "Show every step and its transaction"}>
        <ol className="mt-3 divide-y divide-line/70">
          <StepRow
            status={stepStatus(run, 0)}
            label="Open the auction for 3 invited suppliers"
            txHash={run.txs.open ?? undefined}
            detail={run.pendingTx?.kind === "open" && run.pendingTx.hash ? "sent, waiting for confirmation" : undefined}
          />
          <StepRow
            status={stepStatus(run, 1)}
            label={`Encrypted prices (${submitted.length} of ${run.quotes.length})`}
            detail={
              <span className="flex flex-col gap-0.5">
                {run.quotes.map((q) => (
                  <span key={q.providerId} className="flex flex-wrap items-center gap-x-2">
                    <span className="text-ink-2">{providerLabel(q.providerName)}</span>
                    {q.status === "submitted" ? (
                      <span className="inline-flex items-center gap-1 text-moss">
                        <SealGlyph className="size-3" /> sent, encrypted
                      </span>
                    ) : q.status === "error" && q.error === "provider_busy" && (run.phase === "quoting" || run.phase === "waiting") ? (
                      <span>submitting… (checked on chain when bidding closes)</span>
                    ) : q.status === "error" ? (
                      <span className="text-seal-ink">no quote ({q.error ?? "error"})</span>
                    ) : (
                      <span>waiting</span>
                    )}
                    {q.txHash && <TxLink hash={q.txHash} />}
                  </span>
                ))}
              </span>
            }
          />
          <StepRow
            status={stepStatus(run, 2)}
            label="Bidding closes"
            detail={
              run.phase === "waiting" && remaining !== null
                ? remaining > 0
                  ? `${remaining} s left (deadline ${run.deadline ? formatDate(run.deadline) : "—"})`
                  : "deadline passed; waiting for the next block"
                : run.onChainQuoteCount !== null
                  ? `${run.onChainQuoteCount} prices recorded on chain`
                  : undefined
            }
          />
          <StepRow
            status={stepStatus(run, 3)}
            label={
              run.txs.cancel || run.phase === "cancelling" || run.phase === "cancelled"
                ? cancelStepLabel(run.cancelReason)
                : "Find the lowest price and pay, all encrypted"
            }
            txHash={(run.txs.settle ?? run.txs.cancel) ?? undefined}
          />
          <StepRow
            status={stepStatus(run, 4)}
            label="Delivery: each supplier decrypts its own payout first"
            detail={
              run.deliveries.some((d) => d.status !== "pending") ? (
                <span className="flex flex-col gap-0.5">
                  {run.deliveries.map((d) => (
                    <span key={d.providerId}>
                      <span className="text-ink-2">{providerLabel(d.providerName)}</span>:{" "}
                      {d.status === "delivered"
                        ? "paid, delivered the signed report"
                        : d.status === "zero_payout"
                          ? "payout is 0, refused to deliver (HTTP 402)"
                          : d.status === "refused"
                            ? `refused (HTTP ${d.httpStatus ?? "—"} ${d.reason ?? ""})`
                            : d.status === "error"
                              ? !terminal && d.attempts < 3
                                ? `error (${d.reason ?? "unknown"}), retrying`
                                : `error (${d.reason ?? "unknown"}), gave up after ${d.attempts} attempts`
                              : terminal
                                ? "not reached"
                                : "waiting"}
                    </span>
                  ))}
                </span>
              ) : undefined
            }
          />
        </ol>

        {!compact && <SealedBids run={run} />}
        {(!compact || run.report) && <Result run={run} />}
        <GasLine run={run} />
      </Fold>

      <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line/70 pt-3 text-[12.5px] text-muted">
        <span>Share this run:</span>
        <CopyButton text={url} label="Copy link" />
        <ExternalLink href={`/api/procurement/live-run/${encodeURIComponent(run.id)}`}>Raw JSON</ExternalLink>
        <AddressLink address={run.rfqAddress} label="StipendRFQ contract" />
      </div>
    </div>
  );
}

function Fold({ when, label, children }: { when: boolean; label: string; children: ReactNode }) {
  if (!when) return <>{children}</>;
  return (
    <details className="mt-4">
      <summary className="cursor-pointer text-[13.5px] font-medium text-ink underline decoration-line-2 underline-offset-4">{label}</summary>
      {children}
    </details>
  );
}

function Result({ run }: { run: LiveRun }) {
  if (run.phase === "failed") {
    return (
      <p role="alert" className="mt-3 rounded-lg border border-seal/30 bg-seal-wash px-3 py-2 text-[13px] text-seal-ink">
        {run.error?.message ?? "The run stopped."} ({run.error?.code ?? "error"}) No transaction is ever sent twice; the recorded auction below
        shows a complete recorded run.
      </p>
    );
  }
  if (run.phase === "cancelled") {
    return (
      <p className="mt-3 rounded-lg border border-brass/30 bg-brass-wash px-3 py-2 text-[13px] text-ink-2">
        {cancelExplanation(run.cancelReason)}
      </p>
    );
  }
  if (run.phase !== "done") return null;
  if (run.outcome === "no_payout") {
    return (
      <div className="mt-3 rounded-lg border border-brass/30 bg-brass-wash px-3 py-3 text-[13px] leading-relaxed text-ink-2">
        <p className="font-medium text-ink">Settled, but every supplier&apos;s decrypted payout is 0, so nobody delivered.</p>
        <p className="mt-1">
          This is the encrypted spending limit working, not a bug: earlier runs have used up the owner&apos;s encrypted limit for
          this allowance period (or its test balance), so the contract paid nothing and every supplier refused delivery (HTTP
          402). The chain revealed neither the limit nor any quote; only ciphertext handles. Payouts resume when the allowance
          period resets.
        </p>
      </div>
    );
  }
  if (!run.report) {
    return (
      <p className="mt-3 rounded-lg border border-brass/30 bg-brass-wash px-3 py-2 text-[13px] text-ink-2">
        Settled on chain, but the delivery step did not complete for every supplier. The settlement above stands.
      </p>
    );
  }
  const r = run.report;
  return (
    <div className="mt-4 rounded-[var(--radius-card)] border border-moss/30 bg-moss-wash/40 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone="moss">Signed report delivered</Badge>
        {r.verificationMode === "provider_fhe_verified" && <Badge tone="neutral">Supplier checked its payout first</Badge>}
      </div>
      <h3 className="mt-2 font-display text-lg text-ink">{r.title}</h3>
      <p className="mt-1 text-[13.5px] leading-relaxed text-ink-2">{r.summary}</p>
      {r.findings.length > 0 && (
        <ul className="mt-2 list-disc space-y-0.5 pl-5 text-[13px] text-ink-2">
          {r.findings.map((f, i) => (
            <li key={i}>{f}</li>
          ))}
        </ul>
      )}
      <dl className="mt-3 grid gap-x-4 gap-y-1 text-[12.5px] sm:grid-cols-[auto_1fr]">
        <dt className="text-muted">Supplier</dt>
        <dd className="min-w-0 break-words">
          {providerLabel(r.providerName)} · <AddressLink address={r.seller} />
        </dd>
        <dt className="text-muted">Report hash</dt>
        <dd className="min-w-0 font-mono [overflow-wrap:anywhere]">{r.reportHash}</dd>
        <dt className="text-muted">Seller signature</dt>
        <dd className="min-w-0 font-mono [overflow-wrap:anywhere]">{r.signature ? shortHex(r.signature, 12, 8) : "not archived"}</dd>
      </dl>
      {r.signature && r.attestation && run.rfqId && (
        <VerifySignature report={r} expected={{ chainId: run.chainId, rfqAddress: run.rfqAddress, rfqId: run.rfqId, specHash: run.specHash }} />
      )}
      <p className="mt-3 text-[12px] leading-relaxed text-muted">
        The supplier released this only after it decrypted its own payout and found it above zero. The suppliers that read 0 refused. On
        chain the prices, the winner and the budget stay encrypted; the winner is known here only from who delivered.
      </p>
    </div>
  );
}

/** "Sealed bids, revealed after settlement": the providers publish their bids only once the RFQ is settled on chain. */
function SealedBids({ run }: { run: LiveRun }) {
  const sb = run.sealedBids;
  if (run.phase !== "delivering" && run.phase !== "done") return null;
  if (!sb) {
    if (!run.bidsWithheld) return null;
    return (
      <p className="mt-4 text-[12.5px] text-muted" data-testid="live-run-bids-withheld">
        Bids not revealed:{" "}
        {run.bidsWithheld === "key_changed"
          ? "the price key changed after this run quoted, so today's key would publish the wrong bids."
          : "the price key is not available on this deployment."}
      </p>
    );
  }
  const delivered = run.deliveries.find((d) => d.status === "delivered")?.providerId ?? null;
  const lowest = sb.bids.find((b) => b.providerId === sb.lowestBidder);
  return (
    <div className="mt-4 rounded-[var(--radius-card)] border border-line bg-paper/60 p-4" data-testid="live-run-sealed-bids">
      <p className="text-[13px] font-medium text-ink">The sealed prices, published after settlement</p>
      <ul className="mt-2 space-y-1 text-[13px]">
        {sb.bids.map((b) => {
          const tx = run.quotes.find((q) => q.providerId === b.providerId)?.txHash;
          const isLowest = b.providerId === sb.lowestBidder;
          return (
            <li key={b.providerId} className="flex flex-wrap items-center gap-x-2">
              <span className="text-ink-2">{providerLabel(b.providerName)}</span>
              <span className="tabular font-mono text-ink">
                {formatToken(BigInt(b.price))} {TOKEN_SYMBOL}
              </span>
              {isLowest && <Badge tone="moss">lowest</Badge>}
              {tx && <TxLink hash={tx} label="quote tx" />}
            </li>
          );
        })}
      </ul>
      {run.phase === "done" && lowest && (
        <p className="mt-2 text-[13px]">
          {delivered === sb.lowestBidder ? (
            <span className="font-medium text-moss">The lowest price was paid ✓</span>
          ) : delivered ? (
            <span className="text-ink-2">
              The supplier that delivered is not the lowest bidder ({providerLabel(lowest.providerName)}). Shown as is: check the
              settle transaction and the allowance limits.
            </span>
          ) : (
            <span className="text-ink-2">No supplier delivered, so the lowest bid cannot be compared with a payout here.</span>
          )}
        </p>
      )}
      <p className="mt-2 text-[12px] leading-relaxed text-muted">
        Our demo suppliers report their own prices after settlement, so you can compare them with who was paid. On chain they stay
        encrypted.
      </p>
    </div>
  );
}

function VerifySignature({ report, expected }: { report: LiveRunReport; expected: ExpectedRfq }) {
  const [check, setCheck] = useState<SignatureCheck | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <div className="mt-2 flex flex-wrap items-center gap-3 text-[12.5px]">
      <Button
        variant="outline"
        size="sm"
        busy={busy}
        onClick={async () => {
          setBusy(true);
          try {
            setCheck(await verifyReportSignature(report, expected));
          } finally {
            setBusy(false);
          }
        }}
      >
        Verify signature
      </Button>
      {check && (
        <span role="status" className={check.ok ? "font-medium text-moss" : "text-seal-ink"}>
          {check.ok
            ? `Signed by ${shortHex(check.signer)} ✓ and the report hash matches the report shown`
            : `Check failed: ${check.message}`}
        </span>
      )}
    </div>
  );
}

function GasLine({ run }: { run: LiveRun }) {
  if (!run.gas || run.gas.txs.length === 0) return null;
  return (
    <p className="mt-3 text-[12.5px] text-muted">
      Total gas: <span className="tabular font-mono text-ink-2">{BigInt(run.gas.total).toLocaleString("en-US")}</span> across{" "}
      {run.gas.txs.length} transaction{run.gas.txs.length === 1 ? "" : "s"}
    </p>
  );
}
