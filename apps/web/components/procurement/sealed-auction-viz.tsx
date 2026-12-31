"use client";
/**
 * Phase 5 Flagship Interactive Visualization: "Inside the Sealed Auction".
 *
 * Explains Stipend V4's 7-stage Confidential AI Procurement lifecycle using verified Dec 20, 2026 BSC Testnet
 * evidence (zero wallet required). Respects `prefers-reduced-motion`, full WAI-ARIA keyboard navigation,
 * mobile 390px layout, and strict ACL-faithful role visibility (NEVER prematurely highlights a winner or leaks
 * encrypted policy outcomes to unauthorized roles).
 */
import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { TOKEN_SYMBOL } from "@/lib/config";
import { formatToken } from "@/lib/format";
import { VERIFIED_EVIDENCE } from "@/lib/rfq/evidence";
import { AUCTION_STAGES, VIEWER_ROLES, resolveRoleVisibility } from "@/lib/rfq/viz-model";
import type { ViewerRole } from "@/lib/rfq/viz-model";
import { AddressLink, Badge, Button, Card, Eyebrow, SealGlyph, TxLink, cx } from "../ui";

const CAP_PER_TX = formatToken(VERIFIED_EVIDENCE.allowanceSetup.perTxCap);
const CAP_PERIOD = formatToken(VERIFIED_EVIDENCE.allowanceSetup.periodCap);

function handleArrowNav(
  e: KeyboardEvent<HTMLButtonElement>,
  currentIdx: number,
  total: number,
  onSelect: (nextIdx: number) => void,
  refs: React.RefObject<(HTMLButtonElement | null)[]>,
) {
  let next: number | null = null;
  if (e.key === "ArrowRight") next = (currentIdx + 1) % total;
  else if (e.key === "ArrowLeft") next = (currentIdx - 1 + total) % total;
  else if (e.key === "Home") next = 0;
  else if (e.key === "End") next = total - 1;
  if (next !== null) {
    e.preventDefault();
    onSelect(next);
    refs.current?.[next]?.focus();
  }
}

export function SealedAuctionViz() {
  const [scenarioIdx, setScenarioIdx] = useState(0); // Default: Scenario D (First-Price default mode)
  const [stageIdx, setStageIdx] = useState(0);
  // Default to Public Observer so NO winner, price, or encrypted policy outcome is revealed until authorized or Audit Replay!
  const [role, setRole] = useState<ViewerRole>("public_observer");
  const [playing, setPlaying] = useState(false);
  /** On a phone the contract's own steps and the owner's side stay folded until asked for; a wide screen shows all three columns. */
  const [showInside, setShowInside] = useState(false);

  const stageRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const scenarioRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const roleRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const scenario = VERIFIED_EVIDENCE.scenarios[scenarioIdx]!;
  const stage = AUCTION_STAGES[stageIdx]!;
  const roleInfo = VIEWER_ROLES.find((r) => r.id === role)!;
  const isAudit = Boolean(roleInfo.isDisclosedAudit);
  const vis = resolveRoleVisibility(scenario, role, stageIdx);

  // Respect prefers-reduced-motion: calmer 4.0s pacing under reduced-motion (NEVER faster than normal 2.4s).
  useEffect(() => {
    if (!playing) return;
    const reduced =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const delayMs = reduced ? 4_000 : 2_400;
    const id = window.setTimeout(() => {
      if (stageIdx < AUCTION_STAGES.length - 1) {
        setStageIdx((s) => s + 1);
      } else {
        setPlaying(false);
      }
    }, delayMs);
    return () => window.clearTimeout(id);
  }, [playing, stageIdx]);

  const hcuPct = Math.min(100, Math.round((scenario.settleHcu / VERIFIED_EVIDENCE.hcuBudget.txCap) * 100));
  const depthValue = scenario.forkMeasuredDepth;
  const depthPct = Math.min(100, Math.round((depthValue / VERIFIED_EVIDENCE.hcuBudget.depthCap) * 100));

  return (
    <Card id="sealed-auction" className="overflow-hidden border-line bg-card" data-testid="sealed-auction-viz">
      {/* Top banner */}
      <div className="border-b border-line bg-paper/70 px-5 py-5 sm:px-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="max-w-3xl">
            <div className="flex flex-wrap items-center gap-2">
              <Eyebrow>Inside the Sealed Auction</Eyebrow>
              <Badge tone="moss">Recorded on BSC Testnet</Badge>
            </div>
            <h2 className="mt-2 font-display text-2xl font-medium tracking-tight text-ink sm:text-3xl">
              How the lowest price wins without anyone reading the prices
            </h2>
            <p className="mt-1.5 text-[14px] leading-relaxed text-ink-2">
              Step through a real auction from Dec 20, 2026, and switch roles to see what each one can read and what stays encrypted.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant={playing ? "outline" : "seal"}
              size="sm"
              onClick={() => {
                if (playing) {
                  setPlaying(false);
                } else {
                  if (stageIdx >= AUCTION_STAGES.length - 1) setStageIdx(0);
                  setPlaying(true);
                }
              }}
            >
              {playing ? "Pause walkthrough" : stageIdx === AUCTION_STAGES.length - 1 ? "Replay walkthrough" : "Play walkthrough"}
            </Button>
          </div>
        </div>

        {/* Scenario selector (public-safe labels unless in Disclosed Test Audit mode!) */}
        <div className="mt-4 flex flex-wrap gap-2" role="tablist" aria-label="Verified testnet scenarios">
          {VERIFIED_EVIDENCE.scenarios.map((sc, idx) => (
            <button
              key={sc.id}
              ref={(el) => {
                scenarioRefs.current[idx] = el;
              }}
              type="button"
              role="tab"
              aria-selected={scenarioIdx === idx}
              tabIndex={scenarioIdx === idx ? 0 : -1}
              onKeyDown={(e) =>
                handleArrowNav(
                  e,
                  idx,
                  VERIFIED_EVIDENCE.scenarios.length,
                  (next) => {
                    setPlaying(false);
                    setScenarioIdx(next);
                  },
                  scenarioRefs,
                )
              }
              onClick={() => {
                setPlaying(false);
                setScenarioIdx(idx);
              }}
              className={cx(
                "rounded-xl border px-3 py-2 text-left text-[12.5px] transition-colors",
                scenarioIdx === idx
                  ? "border-ink bg-ink text-paper"
                  : "border-line-2 bg-card text-ink-2 hover:border-ink hover:text-ink",
              )}
            >
              <span className="font-mono text-[12px] uppercase tracking-[0.1em] opacity-80">
                Scenario {sc.id} · Auction #{sc.rfqId}
              </span>
              <span className="block font-medium">{isAudit ? sc.auditTitle : sc.publicTitle}</span>
            </button>
          ))}
        </div>

        {/* Viewer role perspective switcher */}
        <div className="mt-4">
          <p className="font-mono text-[12px] uppercase tracking-[0.14em] text-muted">
            Read it as
          </p>
          <div className="mt-2 flex flex-wrap gap-1.5" role="tablist" aria-label="Viewer perspective">
            {VIEWER_ROLES.map((r, idx) => (
              <button
                key={r.id}
                ref={(el) => {
                  roleRefs.current[idx] = el;
                }}
                type="button"
                role="tab"
                aria-selected={role === r.id}
                tabIndex={role === r.id ? 0 : -1}
                onKeyDown={(e) =>
                  handleArrowNav(e, idx, VIEWER_ROLES.length, (next) => setRole(VIEWER_ROLES[next]!.id), roleRefs)
                }
                onClick={() => setRole(r.id)}
                className={cx(
                  "rounded-full border px-3 py-1 text-[12px] font-medium transition-colors",
                  role === r.id
                    ? r.isDisclosedAudit
                      ? "border-brass bg-brass text-white"
                      : "border-seal bg-seal text-white"
                    : "border-line-2 bg-card text-ink-2 hover:border-ink hover:text-ink",
                )}
              >
                {r.shortLabel}
              </button>
            ))}
          </div>
          <p className="mt-3 min-h-[3.2em] text-[13.5px] leading-relaxed text-ink-2">
            <span className="font-medium text-ink">{roleInfo.label}:</span> <span data-testid="viz-role-summary">{vis.roleSummary}</span>
          </p>
        </div>
      </div>

      {/* Explicit audit disclosure banner when viewing disclosed test values */}
      {isAudit && (
        <div className="border-b border-brass/30 bg-brass-wash px-5 py-2.5 text-[12.5px] text-brass sm:px-6">
          <strong>Disclosed Testnet Audit Replay:</strong> We published the test prices and payouts of this Dec 20 run (<code className="font-mono text-[12px] [overflow-wrap:anywhere]">rfq-live-2026-12-20T06-50-44-914Z.json</code>) so you can check the
          result. On chain, no single party can decrypt all of them.
        </div>
      )}

      {/* Stage timeline stepper */}
      <div className="border-b border-line bg-card px-5 py-4 sm:px-6">
        <div className="flex items-center gap-1.5 overflow-x-auto pb-1" role="tablist" aria-label="Auction lifecycle stages">
          {AUCTION_STAGES.map((st, idx) => {
            const active = st.index === stageIdx;
            const past = st.index < stageIdx;
            return (
              <button
                key={st.id}
                ref={(el) => {
                  stageRefs.current[idx] = el;
                }}
                type="button"
                role="tab"
                aria-selected={active}
                aria-controls="sealed-auction-stage-panel"
                tabIndex={active ? 0 : -1}
                onKeyDown={(e) =>
                  handleArrowNav(
                    e,
                    idx,
                    AUCTION_STAGES.length,
                    (next) => {
                      setPlaying(false);
                      setStageIdx(next);
                    },
                    stageRefs,
                  )
                }
                onClick={() => {
                  setPlaying(false);
                  setStageIdx(st.index);
                }}
                className={cx(
                  "shrink-0 rounded-full border px-3 py-1.5 text-[12px] font-medium transition-colors",
                  active
                    ? "border-ink bg-ink text-paper"
                    : past
                      ? "border-moss/35 bg-moss-wash text-moss hover:border-moss"
                      : "border-line bg-paper text-ink-2 hover:border-ink",
                )}
              >
                {st.shortLabel}
              </button>
            );
          })}
        </div>

        {/* Active stage explanation */}
        <div
          id="sealed-auction-stage-panel"
          role="tabpanel"
          aria-live="polite"
          className="mt-4 flex flex-wrap items-start justify-between gap-4"
        >
          <div className="max-w-3xl">
            <div className="flex flex-wrap items-center gap-2">
              <Badge
                tone={
                  stage.kind === "observed_on_chain"
                    ? "moss"
                    : stage.kind === "conceptual_fhe_circuit"
                      ? "seal"
                      : "brass"
                }
              >
                {stage.kindBadge}
              </Badge>
              <span className="font-mono text-[12px] text-muted [overflow-wrap:anywhere]">{stage.onChainEvent}</span>
            </div>
            <h3 className="mt-2 font-display text-xl font-medium text-ink">{stage.title}</h3>
            <p className="mt-1 text-[13.5px] leading-relaxed text-ink-2">{stage.summary}</p>
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={stageIdx === 0}
              onClick={() => {
                setPlaying(false);
                setStageIdx((s) => Math.max(0, s - 1));
              }}
            >
              ← Prev
            </Button>
            <Button
              variant="ink"
              size="sm"
              disabled={stageIdx === AUCTION_STAGES.length - 1}
              onClick={() => {
                setPlaying(false);
                setStageIdx((s) => Math.min(AUCTION_STAGES.length - 1, s + 1));
              }}
            >
              Next →
            </Button>
          </div>
        </div>

        {stage.fheFormula && (
          <pre className="hatch mt-3 overflow-x-auto rounded-xl bg-night px-4 py-3 font-mono text-[12px] text-night-text">
            <span className="text-night-comment">{"// What StipendRFQ.settle() computes on encrypted numbers\n"}</span>
            {stage.fheFormula}
          </pre>
        )}
      </div>

      {/* Main Visual Canvas: Suppliers -> Sealed FHE Core -> Policy & Settlement */}
      <div className="grid gap-5 p-5 sm:p-6 lg:grid-cols-[1.05fr_1fr_0.95fr]">
        {/* Column 1: Three Suppliers */}
        <div className="space-y-3">
          <p className="font-mono text-[12px] uppercase tracking-[0.14em] text-muted">
            Three approved suppliers
          </p>
          {VERIFIED_EVIDENCE.addresses.sellers.map((s) => {
            const sv = vis.sellers[s.index];
            return (
              <div
                key={s.id}
                data-testid={`viz-seller-${s.index}`}
                className={cx(
                  "rounded-xl border p-3.5 transition-colors",
                  sv.highlightWinner
                    ? "border-moss bg-moss-wash/40"
                    : stageIdx >= 1
                      ? "border-line bg-paper/60"
                      : "border-line bg-card",
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <p className="text-[13.5px] font-semibold text-ink">
                      Seller {s.index} · {s.name}
                    </p>
                    <p className="hidden text-[12px] text-muted sm:block">{s.specialty}</p>
                  </div>
                  {sv.highlightWinner && <Badge tone="moss">Ranked lowest</Badge>}
                  {!sv.highlightWinner && stageIdx >= 1 && (
                    <span className="inline-flex items-center gap-1 rounded-full border border-seal/25 bg-seal-wash px-2 py-0.5 font-mono text-[12px] text-seal-ink">
                      <SealGlyph className="size-3" /> sealed
                    </span>
                  )}
                </div>

                <div className="mt-2.5 grid grid-cols-2 gap-2 text-[12px]">
                  <div className="rounded-lg border border-line bg-card px-2.5 py-1.5">
                    <span className="block font-mono text-[12px] uppercase tracking-[0.1em] text-muted">Quote</span>
                    {stageIdx < 1 ? (
                      <span className="text-muted">Waiting…</span>
                    ) : sv.visibleQuote !== null ? (
                      <span className="font-mono font-semibold text-ink tabular">
                        {formatToken(sv.visibleQuote)} {TOKEN_SYMBOL}
                      </span>
                    ) : (
                      <span className="font-mono text-seal-ink">SEALED</span>
                    )}
                  </div>
                  <div className="rounded-lg border border-line bg-card px-2.5 py-1.5">
                    <span className="block font-mono text-[12px] uppercase tracking-[0.1em] text-muted">Payout</span>
                    {stageIdx < 5 ? (
                      <span className="text-muted">Pending</span>
                    ) : sv.visiblePayout !== null ? (
                      <span
                        className={cx(
                          "font-mono font-semibold tabular",
                          sv.visiblePayout > 0n ? "text-moss" : "text-seal-ink",
                        )}
                      >
                        {formatToken(sv.visiblePayout)} {TOKEN_SYMBOL}
                      </span>
                    ) : (
                      <span className="font-mono text-seal-ink">SEALED</span>
                    )}
                  </div>
                </div>

                <p className="mt-2 text-[12px] text-ink-2">{sv.statusCaption}</p>
                {stageIdx >= 1 && (
                  <p className="mt-1 font-mono text-[12px] text-muted">
                    Quote tx: <TxLink hash={scenario.quoteTxs[s.index]} />
                  </p>
                )}
              </div>
            );
          })}
        </div>

        <Button variant="outline" size="sm" className="lg:hidden" aria-expanded={showInside} onClick={() => setShowInside((s) => !s)}>
          {showInside ? "Hide the contract's side" : "Show what the contract does"}
        </Button>

        {/* Column 2: what the contract computes, with the measured cost */}
        <div className={cx(showInside ? "flex" : "hidden lg:flex", "flex-col justify-between rounded-[var(--radius-card)] border border-night-line bg-night p-4 text-night-text")}>
          <div>
            <div className="flex items-center justify-between gap-2">
              <p className="font-mono text-[12px] uppercase tracking-[0.16em] text-night-muted">
                Inside the contract
              </p>
              <span className="inline-flex items-center gap-1 rounded-full border border-seal/50 bg-seal/20 px-2 py-0.5 font-mono text-[12px] text-paper">
                <SealGlyph className="size-3" /> ENCRYPTED
              </span>
            </div>
            <p className="mt-2 text-[12.5px] text-night-muted">
              One transaction does all of this with Zama FHE. Pricing rule:{" "}
              <strong className="text-paper">{scenario.publicPricingLabel}</strong>.
            </p>

            {/* Pipeline mini-blocks inside the dark sealed box */}
            <ol className="mt-4 space-y-2.5 text-[12.5px]">
              {[
                { idx: 2, label: "1. Compare the prices", sub: "3 comparisons on encrypted numbers" },
                { idx: 3, label: "2. Pick the winner and the price", sub: "On a tie, the supplier listed first wins" },
                { idx: 4, label: "3. Check the owner's limits", sub: "Too high: an encrypted 0 moves, no error" },
                { idx: 5, label: "4. Send all three a transfer", sub: "The winner's holds the payment, the others 0" },
              ].map((item) => {
                const active = stageIdx === item.idx;
                const done = stageIdx > item.idx;
                return (
                  <li
                    key={item.idx}
                    className={cx(
                      "rounded-lg border px-3 py-2.5 transition-colors",
                      active
                        ? "border-seal bg-night-2 text-paper"
                        : done
                          ? "border-moss/50 bg-night-2/70 text-night-text"
                          : "border-night-line bg-night-deep text-night-muted",
                    )}
                  >
                    <p className="font-mono text-[12px] font-medium">{item.label}</p>
                    <p className="mt-0.5 text-[12px] text-night-comment">{item.sub}</p>
                  </li>
                );
              })}
            </ol>
          </div>

          {/* Measured HCU (live chain 97) & FHE Depth (fork benchmark) */}
          <div className="mt-4 space-y-2.5 border-t border-night-line pt-3.5 text-[12px]">
            <div>
              <div className="flex flex-wrap justify-between gap-1 font-mono text-night-muted">
                <span>Zama compute used (limit 20M)</span>
                <span className="text-night-text tabular">
                  {(scenario.settleHcu / 1_000_000).toFixed(2)}M ({hcuPct}%)
                </span>
              </div>
              <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-night-line">
                <div className="h-full rounded-full bg-seal" style={{ width: `${hcuPct}%` }} />
              </div>
            </div>
            <div>
              <div className="flex flex-wrap justify-between gap-1 font-mono text-night-muted">
                <span>Longest chain of steps (fork test, limit 5M)</span>
                <span className="text-night-text tabular">
                  {(depthValue / 1_000_000).toFixed(2)}M ({depthPct}%)
                </span>
              </div>
              <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-night-line">
                <div className="h-full rounded-full bg-moss" style={{ width: `${depthPct}%` }} />
              </div>
            </div>
            <p className="font-mono text-[12px] text-night-comment">
              Settle gas: {scenario.settleGas.toLocaleString("en-US")} ({scenario.settleFeeTbnb} tBNB) ·{" "}
              <TxLink hash={scenario.settleTx} label="BscScan tx" />
            </p>
          </div>
        </div>

        {/* Column 3: Encrypted Policy & Authorized Outcome */}
        <div className={cx(showInside ? "flex" : "hidden lg:flex", "flex-col justify-between space-y-3")}>
          <div className="space-y-3">
            <p className="font-mono text-[12px] uppercase tracking-[0.14em] text-muted">
              The owner&apos;s limits and the result
            </p>

            {/* Owner Encrypted Allowance Card */}
            <div className="rounded-xl border border-line bg-paper/60 p-3.5 text-[12.5px]">
              <p className="font-mono text-[12px] uppercase tracking-[0.12em] text-seal">
                Encrypted allowance #{VERIFIED_EVIDENCE.allowanceId} (revoked after the run)
              </p>
              <dl className="mt-2 space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
                  <dt className="text-ink-2">Per payment / period</dt>
                  <dd className="text-right font-mono tabular">
                    {vis.canSeeOwnerCaps ? (
                      <span className="font-semibold text-ink">
                        {CAP_PER_TX} / {CAP_PERIOD} {TOKEN_SYMBOL}
                      </span>
                    ) : (
                      <span className="text-seal-ink">SEALED</span>
                    )}
                  </dd>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
                  <dt className="text-ink-2">Money moved</dt>
                  <dd className="text-right font-mono tabular">
                    {stageIdx < 4 ? (
                      <span className="text-muted">Not settled</span>
                    ) : vis.visibleEscrowReceived !== null ? (
                      <span
                        className={
                          vis.visibleEscrowReceived > 0n ? "font-semibold text-moss" : "font-semibold text-seal-ink"
                        }
                      >
                        {formatToken(vis.visibleEscrowReceived)} {TOKEN_SYMBOL}
                      </span>
                    ) : (
                      <span className="text-seal-ink">SEALED</span>
                    )}
                  </dd>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
                  <dt className="text-ink-2">Refusal lock (tripwire)</dt>
                  <dd className="text-right font-mono">
                    {vis.visibleTripwireState === null ? (
                      <span className="text-seal-ink">SEALED</span>
                    ) : vis.visibleTripwireState === "tripped" ? (
                      <span className="font-semibold text-seal-ink">LOCKED</span>
                    ) : (
                      <span className="font-semibold text-moss">ARMED</span>
                    )}
                  </dd>
                </div>
              </dl>
            </div>

            {/* Service delivery gate (strictly per-role, honoring LIVE-VALIDATION.md & R2-L03) */}
            <div className="rounded-xl border border-line bg-paper/60 p-3.5 text-[12.5px]">
              <p className="font-mono text-[12px] uppercase tracking-[0.12em] text-muted">
                Is the report delivered?
              </p>
              <p
                data-testid="viz-delivery-gate"
                className={cx(
                  "mt-1.5 leading-relaxed",
                  vis.deliveryGateTone === "moss"
                    ? "font-medium text-moss"
                    : vis.deliveryGateTone === "seal"
                      ? "font-medium text-seal-ink"
                      : "text-ink-2",
                )}
              >
                {vis.deliveryGateMessage}
              </p>
            </div>
          </div>

          <p className="text-[12px] text-muted">
            Contract <AddressLink address={VERIFIED_EVIDENCE.addresses.rfq} /> · Open tx <TxLink hash={scenario.openTx} />
          </p>
        </div>
      </div>
    </Card>
  );
}
