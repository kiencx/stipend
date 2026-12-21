/**
 * M-03 Regression Suite — Allowance Rebind Warning, Stale Confirmation Invalidation & Interrupted Setup Recovery.
 */
import { beforeEach, describe, expect, it } from "vitest";
import type { Address } from "viem";
import { assessAllowanceRebindImpact } from "@stipend-protocol/sdk";
import {
  visibleRecoveryCheckpoint,
  canConfirmRebind,
  nextAllowanceRecoveryStep,
  validatePendingRebindConfirmation,
} from "@/lib/rfq/rebind";
import type { PendingRebindConfirmation } from "@/lib/rfq/rebind";
import {
  clearAllowanceCheckpoint,
  loadAllowanceCheckpoint,
  saveAllowanceCheckpoint,
} from "@/lib/rfq/storage";
import type { AllowanceSetupCheckpoint } from "@/lib/rfq/storage";

const WALLET_A: Address = "0x1111111111111111111111111111111111111111";
const WALLET_B: Address = "0x2222222222222222222222222222222222222222";
const RFQ_A: Address = "0xD8505C19d13F09D05fa44D1b838557B9fc85898D";
const RFQ_B: Address = "0x000000000000000000000000000000000000dEaD";

const rawStore = new Map<string, string>();
const fakeLocalStorage: Storage = {
  get length() {
    return rawStore.size;
  },
  clear: () => rawStore.clear(),
  getItem: (k: string) => rawStore.get(k) ?? null,
  key: (i: number) => [...rawStore.keys()][i] ?? null,
  removeItem: (k: string) => {
    rawStore.delete(k);
  },
  setItem: (k: string, v: string) => {
    rawStore.set(k, v);
  },
};

beforeEach(() => {
  rawStore.clear();
  (globalThis as unknown as { window?: { localStorage: Storage } }).window = { localStorage: fakeLocalStorage };
});

describe("M-03: Rebind confirmation validation, same-ID opt-in, and interrupted allowance setup recovery", () => {
  it("classifies first bind, 0/1/multiple active auctions, same-ID rebind opt-in, and incomplete scan warnings", () => {
    const oneActive = [{ rfqId: 4n, quoteCount: 2, deadline: 1_900_000_000, boundAllowanceId: 12n, boundEpoch: 1n }];
    const multiActive = [
      { rfqId: 4n, quoteCount: 2, deadline: 1_900_000_000, boundAllowanceId: 12n, boundEpoch: 1n },
      { rfqId: 9n, quoteCount: 1, deadline: 1_900_000_500, boundAllowanceId: 12n, boundEpoch: 1n },
    ];

    // First binding with no active RFQs needs no destructive warning
    expect(
      assessAllowanceRebindImpact({
        currentAllowanceId: 0n,
        currentBindingEpoch: 0n,
        targetAllowanceId: null,
        activeRfqs: [],
        scanComplete: true,
      }),
    ).toMatchObject({ kind: "first_bind", requiresConfirmation: false, affectedCount: 0 });

    // Rebinding with 0 active RFQs still requires confirmation & explains previous allowance is NOT auto-revoked
    const zeroActive = assessAllowanceRebindImpact({
      currentAllowanceId: 12n,
      currentBindingEpoch: 1n,
      targetAllowanceId: 15n,
      activeRfqs: [],
      scanComplete: true,
    });
    expect(zeroActive.requiresConfirmation).toBe(true);
    expect(zeroActive.consequences.join(" ")).toMatch(/does NOT automatically revoke/i);

    // Rebinding with 1 or multiple active RFQs lists exact counts and consequences
    const single = assessAllowanceRebindImpact({
      currentAllowanceId: 12n,
      currentBindingEpoch: 1n,
      targetAllowanceId: null,
      activeRfqs: oneActive,
      scanComplete: true,
    });
    expect(single.affectedCount).toBe(1);
    expect(single.consequences.join(" ")).toMatch(/1 active open RFQ will immediately become stale/);

    const multi = assessAllowanceRebindImpact({
      currentAllowanceId: 12n,
      currentBindingEpoch: 1n,
      targetAllowanceId: 15n,
      activeRfqs: multiActive,
      scanComplete: true,
    });
    expect(multi.affectedCount).toBe(2);

    // Incomplete scan warns honestly BOTH when affectedCount === 0 AND when affectedCount > 0 (Finding 2)
    const incompleteZero = assessAllowanceRebindImpact({
      currentAllowanceId: 0n,
      currentBindingEpoch: 0n,
      targetAllowanceId: 15n,
      activeRfqs: [],
      scanComplete: false,
    });
    expect(incompleteZero.requiresConfirmation).toBe(true);
    expect(incompleteZero.consequences.join(" ")).toMatch(/did not complete/i);
    expect(incompleteZero.consequences.join(" ")).toMatch(/cannot settle/i);
    expect(incompleteZero.consequences.join(" ")).toMatch(/cancellation and recreation/i);

    const incompleteWithActive = assessAllowanceRebindImpact({
      currentAllowanceId: 12n,
      currentBindingEpoch: 1n,
      targetAllowanceId: 15n,
      activeRfqs: oneActive,
      scanComplete: false,
    });
    expect(incompleteWithActive.consequences.join(" ")).toMatch(/did not complete/i);
    expect(incompleteWithActive.consequences.join(" ")).toMatch(/1 active open RFQ/i);

    // Same-ID rebinding is blocked by default until sameIdOptIn === true AND states existing allowances are not auto-revoked
    const sameImpact = assessAllowanceRebindImpact({
      currentAllowanceId: 12n,
      currentBindingEpoch: 1n,
      targetAllowanceId: 12n,
      activeRfqs: oneActive,
      scanComplete: true,
    });
    expect(sameImpact.consequences.join(" ")).toMatch(/does NOT automatically revoke/i);
    const pendingSame: PendingRebindConfirmation = {
      account: WALLET_A,
      rfqAddress: RFQ_A,
      currentAllowanceId: 12n,
      currentBindingEpoch: 1n,
      currentNextRfqId: 10n,
      action: { type: "bind_existing", allowanceId: 12n },
      impact: sameImpact,
      sameIdOptIn: false,
    };
    const live = {
      account: WALLET_A,
      rfqAddress: RFQ_A,
      currentAllowanceId: 12n,
      currentBindingEpoch: 1n,
      currentNextRfqId: 10n,
      currentBindInputId: 12n,
    };
    expect(canConfirmRebind(pendingSame, live)).toBe(false);
    expect(canConfirmRebind({ ...pendingSame, sameIdOptIn: true }, live)).toBe(true);
  });

  it("immediately invalidates pending rebind confirmation when wallet, contract, allowance ID, target ID, binding epoch, nextRfqId, checkpoint, or create inputs change", () => {
    const impact = assessAllowanceRebindImpact({
      currentAllowanceId: 12n,
      currentBindingEpoch: 1n,
      targetAllowanceId: 15n,
      activeRfqs: [{ rfqId: 2n, quoteCount: 1, deadline: 1_900_000_000, boundAllowanceId: 12n, boundEpoch: 1n }],
      scanComplete: true,
    });
    const pending: PendingRebindConfirmation = {
      account: WALLET_A,
      rfqAddress: RFQ_A,
      currentAllowanceId: 12n,
      currentBindingEpoch: 1n,
      currentNextRfqId: 10n,
      action: { type: "bind_existing", allowanceId: 15n },
      impact,
      sameIdOptIn: false,
    };
    const matching = {
      account: WALLET_A,
      rfqAddress: RFQ_A,
      currentAllowanceId: 12n,
      currentBindingEpoch: 1n,
      currentNextRfqId: 10n,
      currentBindInputId: 15n,
      currentCheckpointAllowanceId: 42n,
      currentCreateInputsKey: "5.00|20.00|1",
    };
    expect(validatePendingRebindConfirmation(pending, matching)).toEqual({ valid: true });
    expect(canConfirmRebind(pending, matching)).toBe(true);

    // Wallet changes during confirmation
    expect(validatePendingRebindConfirmation(pending, { ...matching, account: WALLET_B }).valid).toBe(false);
    expect(canConfirmRebind(pending, { ...matching, account: WALLET_B })).toBe(false);

    // Contract changes during confirmation
    expect(validatePendingRebindConfirmation(pending, { ...matching, rfqAddress: RFQ_B }).valid).toBe(false);

    // Binding epoch shifts before signing
    expect(validatePendingRebindConfirmation(pending, { ...matching, currentBindingEpoch: 2n }).valid).toBe(false);

    // Concurrent RFQ opened by operator (`nextRfqId` shifts) before signing (Finding 4)
    expect(validatePendingRebindConfirmation(pending, { ...matching, currentNextRfqId: 11n }).valid).toBe(false);

    // Bound allowance shifts on chain
    expect(validatePendingRebindConfirmation(pending, { ...matching, currentAllowanceId: 14n }).valid).toBe(false);

    // Target input ID edited during confirmation
    expect(validatePendingRebindConfirmation(pending, { ...matching, currentBindInputId: 16n }).valid).toBe(false);

    // Dismissing or resolving recovery checkpoint invalidates `resume_checkpoint` confirmation (Finding 1)
    const pendingResume: PendingRebindConfirmation = {
      account: WALLET_A,
      rfqAddress: RFQ_A,
      currentAllowanceId: 12n,
      currentBindingEpoch: 1n,
      currentNextRfqId: 10n,
      action: { type: "resume_checkpoint", allowanceId: 42n },
      impact,
      sameIdOptIn: false,
    };
    expect(canConfirmRebind(pendingResume, matching)).toBe(true);
    expect(canConfirmRebind(pendingResume, { ...matching, currentCheckpointAllowanceId: null })).toBe(false);

    // Mutating cap or tripwire inputs invalidates `create_and_bind` confirmation (Finding 4)
    const pendingCreate: PendingRebindConfirmation = {
      account: WALLET_A,
      rfqAddress: RFQ_A,
      currentAllowanceId: 12n,
      currentBindingEpoch: 1n,
      currentNextRfqId: 10n,
      createInputsKey: "5.00|20.00|1",
      action: { type: "create_and_bind" },
      impact,
      sameIdOptIn: false,
    };
    expect(canConfirmRebind(pendingCreate, matching)).toBe(true);
    expect(canConfirmRebind(pendingCreate, { ...matching, currentCreateInputsKey: "10.00|20.00|1" })).toBe(false);
    expect(canConfirmRebind(pendingCreate, { ...matching, currentCreateInputsKey: "5.00|20.00|0" })).toBe(false);
  });

  it("persists newly created allowance ID across partial failures (tripwire / bind), rejects corrupt checkpoints, and resumes without creating duplicates or storing caps", () => {
    // 0. Early steps (authorize -> create_allowance) and corrupt checkpoint rejection ({ allowanceCreatedDone: false, allowanceId: "42" })
    expect(
      nextAllowanceRecoveryStep({
        rfqAddress: RFQ_A,
        account: WALLET_A,
        allowanceId: null,
        enableTripwire: true,
        authorizedDone: false,
        allowanceCreatedDone: false,
        tripwireDone: false,
        bindDone: false,
        lastFailedStep: "authorize",
        updatedAt: 1,
      }),
    ).toBe("authorize");
    expect(
      nextAllowanceRecoveryStep({
        rfqAddress: RFQ_A,
        account: WALLET_A,
        allowanceId: null,
        enableTripwire: true,
        authorizedDone: true,
        allowanceCreatedDone: false,
        tripwireDone: false,
        bindDone: false,
        lastFailedStep: "create_allowance",
        updatedAt: 1,
      }),
    ).toBe("create_allowance");

    rawStore.set(
      `stipend.v4.rfq.97.${WALLET_A.toLowerCase()}.allowanceCheckpoints`,
      JSON.stringify([
        {
          rfqAddress: RFQ_A,
          account: WALLET_A,
          allowanceId: "42",
          enableTripwire: true,
          authorizedDone: true,
          allowanceCreatedDone: false, // corrupt inconsistent state!
          tripwireDone: false,
          bindDone: false,
          lastFailedStep: "create_allowance",
          updatedAt: 1,
        },
      ]),
    );
    expect(loadAllowanceCheckpoint(WALLET_A, RFQ_A)).toBeNull();
    // 1. Creation succeeds (#42), tripwire fails -> checkpoint preserves #42, next step is set_tripwire (NOT create_allowance!)
    const afterTripwireFail: AllowanceSetupCheckpoint = {
      rfqAddress: RFQ_A,
      account: WALLET_A,
      allowanceId: "42",
      enableTripwire: true,
      authorizedDone: true,
      allowanceCreatedDone: true,
      tripwireDone: false,
      bindDone: false,
      lastFailedStep: "set_tripwire",
      updatedAt: 1_800_000_000_000,
    };
    saveAllowanceCheckpoint(WALLET_A, afterTripwireFail);
    const loaded1 = loadAllowanceCheckpoint(WALLET_A, RFQ_A);
    expect(loaded1).toEqual(afterTripwireFail);
    expect(visibleRecoveryCheckpoint(loaded1, true)).toBeNull();
    expect(visibleRecoveryCheckpoint(loaded1, false)).toEqual(afterTripwireFail);
    expect(visibleRecoveryCheckpoint(null, false)).toBeNull();
    expect(nextAllowanceRecoveryStep(loaded1!)).toBe("set_tripwire");

    // Strictly scoped per wallet & contract (Wallet B cannot see Wallet A's checkpoint)
    expect(loadAllowanceCheckpoint(WALLET_B, RFQ_A)).toBeNull();
    expect(loadAllowanceCheckpoint(WALLET_A, RFQ_B)).toBeNull();

    // Verify ZERO plaintext caps or secrets in localStorage
    const dumped = [...rawStore.values()].join("\n");
    expect(dumped).not.toMatch(/perTxCap|periodCap|privateKey|cap/i);

    // 2. Tripwire succeeds, bindAllowance fails -> next step is strictly bind_allowance (zero duplicate createAllowance!)
    const afterBindFail: AllowanceSetupCheckpoint = {
      ...afterTripwireFail,
      tripwireDone: true,
      lastFailedStep: "bind_allowance",
    };
    saveAllowanceCheckpoint(WALLET_A, afterBindFail);
    const loaded2 = loadAllowanceCheckpoint(WALLET_A, RFQ_A);
    expect(nextAllowanceRecoveryStep(loaded2!)).toBe("bind_allowance");

    // 3. After bind completes, checkpoint clears cleanly
    clearAllowanceCheckpoint(WALLET_A, RFQ_A);
    expect(loadAllowanceCheckpoint(WALLET_A, RFQ_A)).toBeNull();
  });
});
