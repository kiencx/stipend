/**
 * Pure M-03 allowance rebind confirmation validation & interrupted setup recovery state machine.
 *
 * Security & correctness invariants:
 * - Any wallet, contract, current allowance ID, binding epoch, `nextRfqId` (concurrent RFQ opened by operator),
 *   target allowance ID, checkpoint state, or `create_and_bind` form input change IMMEDIATELY invalidates a
 *   pending rebind confirmation so the owner can never confirm stale impact or mutated parameters.
 * - Same-ID rebinding is blocked by default unless the owner explicitly checks the informed opt-in checkbox.
 * - Interrupted allowance creation preserves the newly created `allowanceId` and resumes strictly from the
 *   next incomplete step (`set_tripwire` -> `bind_allowance`) without creating a duplicate allowance and
 *   without revoking any previous allowance.
 */
import { isAddressEqual } from "viem";
import type { Address } from "viem";
import type { AllowanceRebindImpact } from "@stipend-protocol/sdk";
import type { AllowanceSetupCheckpoint } from "./storage";

export type PendingBindAction =
  | { readonly type: "create_and_bind" }
  | { readonly type: "bind_existing"; readonly allowanceId: bigint }
  | { readonly type: "resume_checkpoint"; readonly allowanceId: bigint };

export interface PendingRebindConfirmation {
  readonly account: Address;
  readonly rfqAddress: Address;
  readonly currentAllowanceId: bigint;
  readonly currentBindingEpoch: bigint;
  readonly currentNextRfqId: bigint;
  /** Strictly in-memory snapshot of `create_and_bind` form inputs (NEVER stored in localStorage!). */
  readonly createInputsKey?: string;
  readonly action: PendingBindAction;
  readonly impact: AllowanceRebindImpact;
  readonly sameIdOptIn: boolean;
}

export interface LiveRebindContext {
  readonly account: Address;
  readonly rfqAddress: Address;
  readonly currentAllowanceId: bigint;
  readonly currentBindingEpoch: bigint;
  readonly currentNextRfqId: bigint;
  /** Current text input when action is `bind_existing` so editing the ID invalidates stale confirmation. */
  readonly currentBindInputId?: bigint | null;
  /** Current active unresolved checkpoint allowance ID so Dismiss / resolution invalidates `resume_checkpoint`. */
  readonly currentCheckpointAllowanceId?: bigint | null;
  /** Current in-memory `create_and_bind` form key so editing caps/tripwire invalidates `create_and_bind`. */
  readonly currentCreateInputsKey?: string;
}

export type RebindConfirmationValidity =
  | { readonly valid: true }
  | { readonly valid: false; readonly reason: string };

/**
 * Validates that a pending rebind confirmation still matches authoritative live wallet, contract,
 * allowance ID, binding epoch, `nextRfqId`, checkpoint, and form input state.
 */
export function validatePendingRebindConfirmation(
  pending: PendingRebindConfirmation,
  live: LiveRebindContext,
): RebindConfirmationValidity {
  if (!isAddressEqual(pending.account, live.account)) {
    return { valid: false, reason: "Connected wallet changed; rebind confirmation was invalidated." };
  }
  if (!isAddressEqual(pending.rfqAddress, live.rfqAddress)) {
    return { valid: false, reason: "Selected StipendRFQ contract changed; rebind confirmation was invalidated." };
  }
  if (pending.currentAllowanceId !== live.currentAllowanceId) {
    return {
      valid: false,
      reason: `Bound allowance changed on chain (#${pending.currentAllowanceId} -> #${live.currentAllowanceId}); review updated impact before confirming.`,
    };
  }
  if (pending.currentBindingEpoch !== live.currentBindingEpoch) {
    return {
      valid: false,
      reason: `Contract bindingEpoch changed on chain (${pending.currentBindingEpoch} -> ${live.currentBindingEpoch}); review updated impact before confirming.`,
    };
  }
  if (pending.currentNextRfqId !== live.currentNextRfqId) {
    return {
      valid: false,
      reason: "A new RFQ was opened on chain while reviewing this confirmation; re-scan active RFQs before confirming.",
    };
  }
  if (
    pending.action.type === "bind_existing" &&
    live.currentBindInputId !== undefined &&
    live.currentBindInputId !== pending.action.allowanceId
  ) {
    return { valid: false, reason: "Target allowance ID changed; review updated impact before confirming." };
  }
  if (
    pending.action.type === "resume_checkpoint" &&
    live.currentCheckpointAllowanceId !== pending.action.allowanceId
  ) {
    return {
      valid: false,
      reason: "Interrupted allowance recovery checkpoint was dismissed or already resolved; confirmation invalidated.",
    };
  }
  if (
    pending.action.type === "create_and_bind" &&
    pending.createInputsKey !== undefined &&
    live.currentCreateInputsKey !== undefined &&
    pending.createInputsKey !== live.currentCreateInputsKey
  ) {
    return {
      valid: false,
      reason: "Allowance cap or tripwire inputs changed; review and re-confirm before signing.",
    };
  }
  return { valid: true };
}

/** True iff the owner can click Confirm & Sign on the confirmation panel. */
export function canConfirmRebind(pending: PendingRebindConfirmation, live: LiveRebindContext): boolean {
  if (!validatePendingRebindConfirmation(pending, live).valid) return false;
  if (pending.impact.sameIdBlockedByDefault && !pending.sameIdOptIn) return false;
  return true;
}

export type AllowanceRecoveryStep = "authorize" | "create_allowance" | "set_tripwire" | "bind_allowance" | "complete";

/**
 * Determines the next step to execute when resuming an interrupted allowance setup checkpoint.
 * Guarantees `create_allowance` is NEVER repeated once `allowanceCreatedDone && allowanceId !== null`.
 */
export function nextAllowanceRecoveryStep(cp: AllowanceSetupCheckpoint): AllowanceRecoveryStep {
  if (!cp.authorizedDone && !cp.allowanceCreatedDone) return "authorize";
  if (!cp.allowanceCreatedDone || !cp.allowanceId) return "create_allowance";
  if (cp.enableTripwire && !cp.tripwireDone) return "set_tripwire";
  if (!cp.bindDone) return "bind_allowance";
  return "complete";
}

// A durable checkpoint also exists during a healthy setup. Only prompt after the runner stops.
export function visibleRecoveryCheckpoint(checkpoint: AllowanceSetupCheckpoint | null, busy: boolean) {
  return busy ? null : checkpoint;
}
