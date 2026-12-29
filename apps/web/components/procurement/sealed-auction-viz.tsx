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
              <Badge tone="moss">Verified BSC Testnet Evidence Replay</Badge>
              <Badge tone="neutral">No wallet required</Badge>
            </div>
            <h2 className="mt-2 font-display text-2xl font-medium tracking-tight text-ink sm:text-3xl">
              How FHE picks the best valid quote while keeping the budget encrypted
            </h2>
            <p className="mt-1.5 text-[14px] leading-relaxed text-ink-2">
              Step through all seven stages of a real Dec 20, 2026 chain-97 settlement, and switch perspectives below to see what each
              participant&apos;s Zama ACL allows — and what stays sealed.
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
              <span className="font-mono text-[11px] uppercase tracking-[0.1em] opacity-80">
                Scenario {sc.id} · Auction #{sc.rfqId}
              </span>
              <span className="block font-medium">{isAudit ? sc.auditTitle : sc.publicTitle}</span>
            </button>
          ))}
        </div>

        {/* Viewer role perspective switcher */}
        <div className="mt-4">
          <p className="font-mono text-[10.5px] uppercase tracking-[0.14em] text-muted">
            Switch viewer perspective (enforces exact on-chain Zama ACL; use arrow keys or click)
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
        </div>
      </div>

      {/* Explicit audit disclosure banner when viewing disclosed test values */}
      {isAudit && (
        <div className="border-b border-brass/30 bg-brass-wash px-5 py-2.5 text-[12.5px] text-brass sm:px-6">
          <strong>Disclosed Testnet Audit Replay:</strong> Plaintext quotes and payouts below were intentionally published from the Dec 20
          testnet harness (<code className="font-mono text-[11.5px]">rfq-live-2026-12-20T06-50-44-914Z.json</code>) so you can verify FHE
          correctness. On chain, no single party can decrypt all of these values simultaneously.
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
              <span className="font-mono text-[11.5px] text-muted [overflow-wrap:anywhere]">{stage.onChainEvent}</span>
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
            <span className="text-night-comment">{"// Conceptual FHE circuit inside StipendRFQ.settle() (1 atomic tx)\n"}</span>
            {stage.fheFormula}
          </pre>
        )}
      </div>

      {/* Main Visual Canvas: Suppliers -> Sealed FHE Core -> Policy & Settlement */}
      <div className="grid gap-5 p-5 sm:p-6 lg:grid-cols-[1.05fr_1fr_0.95fr]">
        {/* Column 1: Three Suppliers */}
        <div className="space-y-3">
          <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-muted">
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
                    <p className="text-[11.5px] text-muted">{s.specialty}</p>
                  </div>
                  {sv.highlightWinner && <Badge tone="moss">Ranked lowest</Badge>}
                  {!sv.highlightWinner && stageIdx >= 1 && (
                    <span className="inline-flex items-center gap-1 rounded-full border border-seal/25 bg-seal-wash px-2 py-0.5 font-mono text-[10.5px] text-seal-ink">
                      <SealGlyph className="size-3" /> euint64
                    </span>
                  )}
                </div>

                <div className="mt-2.5 grid grid-cols-2 gap-2 text-[12px]">
                  <div className="rounded-lg border border-line bg-card px-2.5 py-1.5">
                    <span className="block font-mono text-[10px] uppercase tracking-[0.1em] text-muted">Quote</span>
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
                    <span className="block font-mono text-[10px] uppercase tracking-[0.1em] text-muted">Payout</span>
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

                <p className="mt-2 text-[11.5px] text-ink-2">{sv.statusCaption}</p>
                {stageIdx >= 1 && (
                  <p className="mt-1 font-mono text-[11px] text-muted">
                    Quote tx: <TxLink hash={scenario.quoteTxs[s.index]} />
                  </p>
                )}
              </div>
            );
          })}
        </div>

        {/* Column 2: Sealed FHE Engine (Conceptual circuit + Verified HCU/Gas) */}
        <div className="flex flex-col justify-between rounded-[var(--radius-card)] border border-night-line bg-night p-4 text-night-text">
          <div>
            <div className="flex items-center justify-between gap-2">
              <p className="font-mono text-[11px] uppercase tracking-[0.16em] text-night-muted">
                Zama FHEVM Sealed Core
              </p>
              <span className="inline-flex items-center gap-1 rounded-full border border-seal/50 bg-seal/20 px-2 py-0.5 font-mono text-[10px] text-paper">
                <SealGlyph className="size-3" /> NO PLAINTEXT
              </span>
            </div>
            <p className="mt-2 text-[12.5px] text-night-muted">
              Atomic execution inside <code className="font-mono text-night-text">StipendRFQ.settle()</code>. Public pricing mode:{" "}
              <strong className="text-paper">{scenario.publicPricingLabel}</strong>.
            </p>

            {/* Pipeline mini-blocks inside the dark sealed box */}
            <ol className="mt-4 space-y-2.5 text-[12.5px]">
              {[
                { idx: 2, label: "1. Pairwise FHE.le(q_i, q_j) on raw ciphertexts", sub: "Conceptual step — 3 comparisons, no plaintext" },
                { idx: 3, label: "2. One-hot flags w0..w2, clearing price & MIN_PRICE=1 floor", sub: "Earliest-index tie break; single floor after ranking" },
                { idx: 4, label: "3. Stipend.pay() encrypted cap, room & tripwire check", sub: "Over-cap or tripped → moves 0 without revert" },
                { idx: 5, label: "4. 1-to-3 confidential transfer fan-out", sub: "select(w_i, received, 0) to all 3 quoting sellers" },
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
                    <p className="mt-0.5 text-[11px] text-night-comment">{item.sub}</p>
                  </li>
                );
              })}
            </ol>
          </div>

          {/* Measured HCU (live chain 97) & FHE Depth (fork benchmark) */}
          <div className="mt-4 space-y-2.5 border-t border-night-line pt-3.5 text-[11.5px]">
            <div>
              <div className="flex flex-wrap justify-between gap-1 font-mono text-night-muted">
                <span>Encrypted computation, live (HCU, limit 20M)</span>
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
                <span>Longest encrypted chain (fork test, limit 5M)</span>
                <span className="text-night-text tabular">
                  {(depthValue / 1_000_000).toFixed(2)}M ({depthPct}%)
                </span>
              </div>
              <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-night-line">
                <div className="h-full rounded-full bg-moss" style={{ width: `${depthPct}%` }} />
              </div>
            </div>
            <p className="font-mono text-[11px] text-night-comment">
              Settle gas: {scenario.settleGas.toLocaleString("en-US")} ({scenario.settleFeeTbnb} tBNB) ·{" "}
              <TxLink hash={scenario.settleTx} label="BscScan tx" />
            </p>
          </div>
        </div>

        {/* Column 3: Encrypted Policy & Authorized Outcome */}
        <div className="flex flex-col justify-between space-y-3">
          <div className="space-y-3">
            <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-muted">
              Encrypted budget &amp; viewer outcome
            </p>

            {/* Owner Encrypted Allowance Card */}
            <div className="rounded-xl border border-line bg-paper/60 p-3.5 text-[12.5px]">
              <p className="font-mono text-[10.5px] uppercase tracking-[0.12em] text-seal">
                Encrypted allowance #{VERIFIED_EVIDENCE.allowanceId} (revoked after the run)
              </p>
              <dl className="mt-2 space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
                  <dt className="text-ink-2">Per-tx / Period cap</dt>
                  <dd className="text-right font-mono tabular">
                    {vis.canSeeOwnerCaps ? (
                      <span className="font-semibold text-ink">
                        {CAP_PER_TX} / {CAP_PERIOD} {TOKEN_SYMBOL}
                      </span>
                    ) : (
                      <span className="text-seal-ink">SEALED (ACL denied)</span>
                    )}
                  </dd>
                </div>
                <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
                  <dt className="text-ink-2">Escrow received</dt>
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
                  <dt className="text-ink-2">Encrypted tripwire</dt>
                  <dd className="text-right font-mono">
                    {vis.visibleTripwireState === null ? (
                      <span className="text-seal-ink">SEALED</span>
                    ) : vis.visibleTripwireState === "tripped" ? (
                      <span className="font-semibold text-seal-ink">TRIPPED (locked)</span>
                    ) : (
                      <span className="font-semibold text-moss">ARMED</span>
                    )}
                  </dd>
                </div>
              </dl>
            </div>

            {/* Viewer Perspective Summary */}
            <div className="rounded-xl border border-line bg-card p-3.5 text-[12.5px]">
              <p className="font-mono text-[10.5px] uppercase tracking-[0.12em] text-ink">
                Perspective: {roleInfo.label}
              </p>
              <p className="mt-2 leading-relaxed text-ink-2" data-testid="viz-role-summary">
                {vis.roleSummary}
              </p>
            </div>

            {/* Service delivery gate (strictly per-role, honoring LIVE-VALIDATION.md & R2-L03) */}
            <div className="rounded-xl border border-line bg-paper/60 p-3.5 text-[12.5px]">
              <p className="font-mono text-[10.5px] uppercase tracking-[0.12em] text-muted">
                Off-chain service delivery gate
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

          <p className="text-[11.5px] text-muted">
            Contract <AddressLink address={VERIFIED_EVIDENCE.addresses.rfq} /> · Open tx <TxLink hash={scenario.openTx} />
          </p>
        </div>
      </div>
    </Card>
  );
}
