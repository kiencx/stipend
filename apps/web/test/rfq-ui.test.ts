import { beforeEach, describe, expect, it } from "vitest";
import { RfqPricing, RfqStatus, stipendRfqAbi, stipendRfqBuildMetadata } from "@stipend-protocol/sdk";
import type { RfqLifecycleAssessment, RfqPublicRecord } from "@stipend-protocol/sdk";
import type { Address, Hex } from "viem";
import { CONTRACT_ERRORS } from "@/lib/format";
import { VERIFIED_EVIDENCE } from "@/lib/rfq/evidence";
import { readRfqDashboardSnapshot, resolveProcurementDisplayState, resolveVerificationBadge } from "@/lib/rfq/session";
import {
  forgetRfqAddress,
  loadPendingTxs,
  loadSavedRfqAddresses,
  loadSellerDeliveries,
  rememberRfqAddress,
  removePendingTx,
  saveSellerDelivery,
  upsertPendingTx,
} from "@/lib/rfq/storage";

const RFQ_A: Address = "0xD8505C19d13F09D05fa44D1b838557B9fc85898D";
const RFQ_B: Address = "0x000000000000000000000000000000000000dEaD";
const WALLET_A: Address = "0x1111111111111111111111111111111111111111";
const WALLET_B: Address = "0x2222222222222222222222222222222222222222";
const ORDER_REF: Hex = `0x${"ab".repeat(32)}`;
const ZERO: Hex = `0x${"00".repeat(32)}`;

function mockRecord(status: "open" | "settled" | "cancelled"): RfqPublicRecord {
  return {
    rfqId: 4n,
    rfqAddress: RFQ_A,
    status,
    statusCode: status === "open" ? RfqStatus.Open : status === "settled" ? RfqStatus.Settled : RfqStatus.Cancelled,
    pricing: "first_price",
    pricingCode: RfqPricing.FirstPrice,
    deadline: 1_800_000_120,
    settleBy: 1_800_003_720,
    quoteCount: 3,
    minQuotesAtOpen: 2,
    effectiveQuorum: 2,
    specHash: ORDER_REF,
    orderRef: ORDER_REF,
    boundAllowanceId: 12n,
    boundEpoch: 1n,
    bindingCurrent: true,
    sellers: [WALLET_A, WALLET_B],
    sellerEpochs: [1n, 1n],
    sellerStates: [
      { index: 0, seller: WALLET_A, quoted: true, authorized: true, epochAtOpen: 1n, quoteHandle: ORDER_REF, winnerHandle: ZERO, payoutHandle: ZERO },
      { index: 1, seller: WALLET_B, quoted: true, authorized: true, epochAtOpen: 1n, quoteHandle: ORDER_REF, winnerHandle: ZERO, payoutHandle: ZERO },
    ],
    handles: { quotes: [ORDER_REF, ORDER_REF], received: ZERO, isWinner: [ZERO, ZERO], payouts: [ZERO, ZERO] },
  };
}

function mockAssessment(phase: RfqLifecycleAssessment["phase"], canSettle = false): RfqLifecycleAssessment {
  return {
    phase,
    canQuote: phase === "collecting_quotes",
    canSettle,
    canCancel: phase === "collecting_quotes" || phase === "ready_to_settle",
    blockingReasons: phase === "blocked_quorum" ? ["Not enough encrypted quotes"] : [],
  };
}

function installMemoryLocalStorage() {
  const store = new Map<string, string>();
  const mockStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
    clear: () => store.clear(),
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() {
      return store.size;
    },
  } as Storage;
  Object.defineProperty(globalThis, "window", {
    value: { localStorage: mockStorage },
    configurable: true,
    writable: true,
  });
  return store;
}

describe("Stipend V4 RFQ web UI helpers", () => {
  let rawStore: Map<string, string>;

  beforeEach(() => {
    rawStore = installMemoryLocalStorage();
  });

  it("provides plain-language CONTRACT_ERRORS for every StipendRFQ ABI custom error", () => {
    const rfqErrors = stipendRfqAbi.filter((e) => e.type === "error").map((e) => e.name);
    expect(rfqErrors.length).toBeGreaterThanOrEqual(30);
    for (const name of rfqErrors) {
      expect(CONTRACT_ERRORS[name], `missing CONTRACT_ERRORS.${name}`).toBeTruthy();
    }
  });

  it("preserves exact verified Dec 20 chain-97 evidence, HCU depth, and balance conservation", () => {
    expect(VERIFIED_EVIDENCE.chainId).toBe(97);
    expect(VERIFIED_EVIDENCE.scenarios).toHaveLength(4);
    expect(VERIFIED_EVIDENCE.aclRefusals).toHaveLength(6);
    expect(VERIFIED_EVIDENCE.hcuBudget.worstCaseMeasuredDepth).toBe(2_230_000);
    const totalPaid = VERIFIED_EVIDENCE.scenarios.reduce((acc, s) => acc + s.escrowReceived, 0n);
    const sellerSum = VERIFIED_EVIDENCE.reconciliation.sellerDeltas.reduce<bigint>((acc, d) => acc + d, 0n);
    expect(totalPaid).toBe(4_650_000n);
    expect(sellerSum).toBe(4_650_000n);
    expect(VERIFIED_EVIDENCE.reconciliation.ownerDelta).toBe(-4_650_000n);
  });

  it("never infers positive payment solely from a settled receipt, separates R2-L03 states, and never mislabels seller 0 payout", () => {
    const settled = mockRecord("settled");
    const a = mockAssessment("settled");

    // Un-decrypted settled RFQ MUST show "Awaiting authorized decryption" even if serviceDelivered=true!
    expect(resolveProcurementDisplayState({ record: settled, assessment: a }).label).toBe("Awaiting authorized decryption");
    expect(resolveProcurementDisplayState({ record: settled, assessment: a, serviceDelivered: true }).label).toBe(
      "Awaiting authorized decryption",
    );

    // Owner decrypted escrow = 0 -> "Blocked by spending policy"; escrow > 0 -> "Escrow funded" (R2-L03 != seller paid).
    expect(
      resolveProcurementDisplayState({ record: settled, assessment: a, ownerDecrypted: { escrowFunded: false } }).label,
    ).toBe("Blocked by spending policy");
    expect(
      resolveProcurementDisplayState({ record: settled, assessment: a, ownerDecrypted: { escrowFunded: true } }).label,
    ).toBe("Escrow funded");

    // Seller decrypted payout = 0 -> "Zero payout · do not deliver" (NEVER "Blocked by spending policy" AND NEVER overridden by serviceDelivered!).
    expect(
      resolveProcurementDisplayState({
        record: settled,
        assessment: a,
        sellerVerified: { deliveryAuthorized: false },
        serviceDelivered: true,
      }).label,
    ).toBe("Zero payout · do not deliver");

    // Seller decrypted payout > 0 -> "Payment verified"; with serviceDelivered -> "Service delivered".
    expect(
      resolveProcurementDisplayState({ record: settled, assessment: a, sellerVerified: { deliveryAuthorized: true } }).label,
    ).toBe("Payment verified");
    expect(
      resolveProcurementDisplayState({
        record: settled,
        assessment: a,
        sellerVerified: { deliveryAuthorized: true },
        serviceDelivered: true,
      }).label,
    ).toBe("Service delivered");

    // Silent seller on settled RFQ -> "No quote submitted".
    expect(resolveProcurementDisplayState({ record: settled, assessment: a, sellerDidNotQuote: true }).label).toBe(
      "No quote submitted",
    );

    // Open lifecycle & tx states.
    expect(
      resolveProcurementDisplayState({ record: mockRecord("open"), assessment: mockAssessment("collecting_quotes"), runnerStep: "sign" }).label,
    ).toBe("Awaiting wallet signature");
    expect(
      resolveProcurementDisplayState({ record: mockRecord("open"), assessment: mockAssessment("collecting_quotes"), runnerStep: "mine" }).label,
    ).toBe("Confirming");
    expect(
      resolveProcurementDisplayState({ record: mockRecord("open"), assessment: mockAssessment("collecting_quotes"), hasPendingRecovery: true }).label,
    ).toBe("Recovery required");
    expect(
      resolveProcurementDisplayState({ record: mockRecord("open"), assessment: mockAssessment("collecting_quotes") }).label,
    ).toBe("Collecting encrypted quotes");
    expect(
      resolveProcurementDisplayState({ record: mockRecord("open"), assessment: mockAssessment("ready_to_settle", true) }).label,
    ).toBe("Ready to settle");
    expect(
      resolveProcurementDisplayState({ record: mockRecord("cancelled"), assessment: mockAssessment("cancelled") }).label,
    ).toBe("Cancelled");
  });

  it("isolates storage strictly per wallet and per RFQ contract, and survives malformed localStorage safely", () => {
    rememberRfqAddress(WALLET_A, RFQ_A);
    expect(loadSavedRfqAddresses(WALLET_A)).toEqual([RFQ_A]);
    expect(loadSavedRfqAddresses(WALLET_B)).toEqual([]);
    expect(forgetRfqAddress(WALLET_A, RFQ_A)).toEqual([]);

    // Pending txs filtered cleanly per contract (never bleed across contracts).
    upsertPendingTx(WALLET_A, {
      id: "tx-a",
      chainId: 97,
      rfqAddress: RFQ_A,
      account: WALLET_A,
      action: "settle_rfq",
      rfqId: "4",
      txHash: ORDER_REF,
      createdAt: 1000,
      status: "submitted",
    });
    const listB = upsertPendingTx(
      WALLET_A,
      {
        id: "tx-b",
        chainId: 97,
        rfqAddress: RFQ_B,
        account: WALLET_A,
        action: "open_rfq",
        txHash: ORDER_REF,
        createdAt: 1001,
        status: "submitted",
      },
      RFQ_B,
    );
    expect(listB).toHaveLength(1);
    expect(listB[0]!.rfqAddress).toBe(RFQ_B);
    expect(loadPendingTxs(WALLET_B, RFQ_A)).toHaveLength(0);
    expect(removePendingTx(WALLET_A, "tx-a", RFQ_A)).toHaveLength(0);
    expect(loadPendingTxs(WALLET_A, RFQ_B)).toHaveLength(1);

    // Per-seller deliveries strictly isolated per wallet account (never visible to WALLET_B!).
    saveSellerDelivery(WALLET_A, {
      rfqAddress: RFQ_A,
      rfqId: "4",
      seller: WALLET_A,
      reportTitle: "Market Report",
      reportSummary: "Delivered after positive payout verification.",
      deliveredAt: 2000,
    });
    expect(loadSellerDeliveries(WALLET_A, RFQ_A)).toHaveLength(1);
    expect(loadSellerDeliveries(WALLET_B, RFQ_A)).toHaveLength(0);

    // Malformed localStorage entries never throw!
    for (const key of rawStore.keys()) {
      rawStore.set(key, JSON.stringify({ corrupt: true }));
    }
    expect(loadPendingTxs(WALLET_A, RFQ_A)).toEqual([]);
    expect(loadSellerDeliveries(WALLET_A, RFQ_A)).toEqual([]);
    rawStore.set(`stipend.v4.rfq.97.${WALLET_A.toLowerCase()}.deliveries`, JSON.stringify([{ rfqId: "1", seller: "not-an-address" }]));
    expect(loadSellerDeliveries(WALLET_A, RFQ_A)).toEqual([]);
  });

  it("H-01: maps all 5 RFQ contract verification states accurately and fails closed on every non-verified state", () => {
    const base = {
      rfqAddress: RFQ_A,
      chainId: 97,
      expectedStipend: WALLET_A,
      expectedToken: WALLET_B,
      buildMetadata: stipendRfqBuildMetadata,
    };

    expect(resolveVerificationBadge(undefined, true)).toMatchObject({
      label: "Verification pending",
      allowSensitiveActions: false,
    });
    expect(
      resolveVerificationBadge(
        { ...base, status: "verified", reason: "ok", label: "Verified implementation", message: "Verified." },
        false,
      ),
    ).toMatchObject({
      label: "Verified implementation",
      tone: "moss",
      allowSensitiveActions: true,
    });
    expect(
      resolveVerificationBadge(
        { ...base, status: "unknown_implementation", reason: "bytecode_mismatch", label: "Unknown implementation", message: "Mismatch." },
        false,
      ),
    ).toMatchObject({
      label: "Unknown implementation",
      tone: "seal",
      allowSensitiveActions: false,
    });
    expect(
      resolveVerificationBadge(
        { ...base, status: "invalid_deployment", reason: "wrong_stipend", label: "Invalid deployment", message: "Wrong Stipend." },
        false,
      ),
    ).toMatchObject({
      label: "Invalid deployment",
      tone: "seal",
      allowSensitiveActions: false,
    });
    expect(
      resolveVerificationBadge(
        { ...base, status: "verification_unavailable", reason: "rpc_error", label: "Verification unavailable", message: "RPC down." },
        false,
      ),
    ).toMatchObject({
      label: "Verification unavailable",
      tone: "brass",
      allowSensitiveActions: false,
    });

    // H-01-R3: Query errors MUST fail closed even when TanStack Query holds a stale "verified" snapshot or undefined data!
    expect(resolveVerificationBadge(undefined, false, true, "RPC timeout")).toMatchObject({
      label: "Verification unavailable",
      tone: "brass",
      allowSensitiveActions: false,
    });
    expect(
      resolveVerificationBadge(
        { ...base, status: "verified", reason: "ok", label: "Verified implementation", message: "Stale verified." },
        false,
        true,
        "Background RPC failure",
      ),
    ).toMatchObject({
      label: "Verification unavailable",
      tone: "brass",
      allowSensitiveActions: false,
    });
  });

  it("H-01: readRfqDashboardSnapshot fails closed without trusting getters when bytecode is unverified", async () => {
    let getterCalls = 0;
    const fakePc = {
      getChainId: async () => 97,
      getCode: async () => "0x6080604052600080fdfe",
      getStorageAt: async () => "0x0000000000000000000000000000000000000000000000000000000000000000",
      readContract: async () => {
        getterCalls++;
        throw new Error("should not trust getters on unverified bytecode");
      },
    } as never;
    const snap = await readRfqDashboardSnapshot(RFQ_A, fakePc);
    expect(snap.verification.status).toBe("unknown_implementation");
    expect(snap.state).toBeNull();
    expect(snap.rfqs).toEqual([]);
    expect(getterCalls).toBe(0);
  });
});
