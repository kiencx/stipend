// User-facing copy for a live run's cancellation, from the run's public `cancelReason`. Pure (unit tested in
// test/live-run.test.ts) and shared by the page.

/** The refusal code inside `settle_refused:<code>`, or null. */
function refusalCode(reason: string | null | undefined): string | null {
  return reason?.startsWith("settle_refused:") ? reason.slice("settle_refused:".length) : null;
}

const REFUSAL_TEXT: Readonly<Record<string, string>> = {
  revert_payment_limit_reached:
    "the allowance's public payment-count limit for this period is used up, so the contract refused to settle",
  revert_allowance_paused: "the owner paused the allowance, so the contract refused to settle",
  revert_allowance_revoked: "the owner revoked the allowance, so the contract refused to settle",
  revert_allowance_expired: "the allowance has expired, so the contract refused to settle",
  revert_allowance_not_usable: "the bound allowance is not usable (paused, revoked or expired), so the contract refused to settle",
  revert_allowance_rebound: "the owner re-bound the RFQ to another allowance, so this RFQ could no longer settle",
  rfq_stale_binding: "the owner re-bound the RFQ to another allowance, so this RFQ could no longer settle",
  revert_role_overlap: "a role overlap (a seller is also the operator, owner or a viewer) blocked settlement",
  revert_quorum_not_met: "fewer quotes than the required quorum were on chain at settlement",
  settle_reverted: "the settle transaction reverted on chain",
  settle_unconfirmed: "the settle transaction was not confirmed in time",
  tx_attempts_exhausted: "the settle transaction could not be sent after several attempts",
};

/** Short label for the stepper's settle/cancel row. */
export function cancelStepLabel(reason: string | null | undefined): string {
  if (reason === "insufficient_quotes") return "Cancel: fewer than 2 quotes";
  if (reason === "settle_window_expired") return "Cancel: settlement window expired";
  if (refusalCode(reason)) return "Cancel: settlement refused";
  return "Cancel the RFQ";
}

/** One or two sentences explaining a cancelled run truthfully. */
export function cancelExplanation(reason: string | null | undefined): string {
  if (reason === "insufficient_quotes") {
    return "Fewer than two quotes reached the chain before the deadline, so the RFQ was cancelled instead of settled. Nothing was paid.";
  }
  if (reason === "settle_window_expired") {
    return "The settlement window (one hour after the bidding deadline) passed before the run was advanced, so the RFQ was cancelled. Nothing was paid.";
  }
  const code = refusalCode(reason);
  if (code) {
    const why = REFUSAL_TEXT[code] ?? `settlement was refused (${code})`;
    return `The quotes were in, but ${why}. The RFQ was cancelled so it is not left open. Nothing was paid.`;
  }
  return "The RFQ was cancelled on chain. Nothing was paid.";
}
