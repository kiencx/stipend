"use client";
/**
 * Browser SDK helpers and transaction-state model for Stipend V4 Confidential Procurement (Buyer & Seller portals).
 */
import type {
  AllowanceInfo,
  RfqContractState,
  RfqContractVerification,
  RfqLifecycleAssessment,
  RfqPublicRecord,
  StipendRfqOperator,
  StipendRfqOwner,
  StipendRfqSeller,
  TxReceiptRecovery,
} from "@stipend-protocol/sdk";
import type { Address, Hex, WalletClient } from "viem";
import { publicClient } from "../chain";
import { ownerFhe, trackedWallet } from "../owner-session";
import type { RunControl } from "../use-runner";

export type ProcurementDisplayState =
  | "Awaiting wallet signature"
  | "Submitted"
  | "Confirming"
  | "Collecting encrypted quotes"
  | "Ready to settle"
  | "Settlement confirmed"
  | "Awaiting authorized decryption"
  | "Escrow funded"
  | "Payment verified"
  | "Zero payout · do not deliver"
  | "No quote submitted"
  | "Service delivered"
  | "Blocked by spending policy"
  | "Recovery required"
  | "Cancelled";

export interface ProcurementStatusPresentation {
  readonly label: ProcurementDisplayState;
  readonly tone: "neutral" | "seal" | "moss" | "brass" | "ink";
  readonly detail: string;
}

/**
 * Computes an honest, ACL-faithful display state for an RFQ.
 * - NEVER infers positive confidential payment solely from a confirmed settlement receipt.
 * - NEVER labels a losing/unpaid seller's 0 payout as "Blocked by spending policy" (a 0 payout does not distinguish
 *   losing from cap breach, tripwire lock, or short owner balance).
 * - Distinguishes owner-decrypted "Escrow funded" from seller-verified "Payment verified" (R2-L03).
 * - NEVER reports "Service delivered" before authorized decryption confirms positive payment in the current session.
 */
export function resolveProcurementDisplayState(opts: {
  readonly record: RfqPublicRecord;
  readonly assessment: RfqLifecycleAssessment;
  readonly hasPendingRecovery?: boolean;
  readonly runnerStep?: "sign" | "mine" | "decrypt" | "permit" | null;
  readonly ownerDecrypted?: { readonly escrowFunded: boolean } | null;
  readonly sellerVerified?: { readonly deliveryAuthorized: boolean } | null;
  readonly sellerDidNotQuote?: boolean;
  readonly serviceDelivered?: boolean;
}): ProcurementStatusPresentation {
  if (opts.runnerStep === "sign") {
    return { label: "Awaiting wallet signature", tone: "brass", detail: "Approve the transaction prompt in your connected wallet." };
  }
  if (opts.runnerStep === "mine") {
    return { label: "Confirming", tone: "brass", detail: "Transaction submitted on BSC Testnet; waiting for block confirmation." };
  }
  if (opts.hasPendingRecovery) {
    return {
      label: "Recovery required",
      tone: "brass",
      detail: "An interrupted transaction was found in local storage. Reconcile its on-chain receipt before sending a new transaction.",
    };
  }
  if (opts.record.status === "cancelled") {
    return { label: "Cancelled", tone: "neutral", detail: "This RFQ was cancelled before settlement and its orderRef was released." };
  }
  if (opts.record.status === "open") {
    if (opts.assessment.canSettle) {
      return {
        label: "Ready to settle",
        tone: "ink",
        detail: `Quote deadline passed with ${opts.record.quoteCount}/${opts.record.effectiveQuorum} encrypted quotes. Ready for FHE settlement.`,
      };
    }
    if (opts.assessment.phase === "collecting_quotes") {
      return {
        label: "Collecting encrypted quotes",
        tone: "seal",
        detail: `${opts.record.quoteCount} of ${opts.record.sellers.length} invited sellers have submitted encrypted quotes (quorum ${opts.record.effectiveQuorum}).`,
      };
    }
    return {
      label: "Recovery required",
      tone: "brass",
      detail: opts.assessment.blockingReasons[0] ?? "RFQ cannot proceed in its current state; cancel or re-check policy.",
    };
  }

  // Settled RFQ: NEVER infer positive payment without authorized decryption!
  if (opts.sellerDidNotQuote) {
    return {
      label: "No quote submitted",
      tone: "neutral",
      detail: "This wallet did not submit a quote before the deadline; no confidential transfer was sent.",
    };
  }
  if (opts.sellerVerified) {
    if (opts.sellerVerified.deliveryAuthorized && opts.serviceDelivered) {
      return {
        label: "Service delivered",
        tone: "moss",
        detail: "Positive decrypted payout (> 0) verified in this session and demo report marked delivered.",
      };
    }
    return opts.sellerVerified.deliveryAuthorized
      ? {
          label: "Payment verified",
          tone: "moss",
          detail: "Authorized seller decryption confirmed payout > 0 (cUSDCMock token context). Delivery is authorized.",
        }
      : {
          label: "Zero payout · do not deliver",
          tone: "seal",
          detail:
            "Decrypted payout is 0.00. A zero payout does not distinguish losing the auction from cap breach, tripwire lock, or short owner balance. Do not deliver.",
        };
  }
  if (opts.ownerDecrypted) {
    return opts.ownerDecrypted.escrowFunded
      ? {
          label: "Escrow funded",
          tone: "moss",
          detail:
            "Authorized owner decryption confirmed escrow received > 0 (cUSDCMock token context). Seller payout verification occurs independently in the winning seller's token context.",
        }
      : {
          label: "Blocked by spending policy",
          tone: "seal",
          detail:
            "Authorized owner decryption showed escrow received = 0.00 (exceeded encrypted cap, tripwire locked, or short owner balance). You may call releaseOrder with this fixed rfqId.",
        };
  }
  return {
    label: "Awaiting authorized decryption",
    tone: "seal",
    detail:
      "Settlement confirmed on chain. Encrypted outcome is hidden until an authorized owner or seller explicitly decrypts their permitted handle.",
  };
}

export async function rfqOwnerClient(
  walletClient: WalletClient,
  rfqAddress: Address,
  ctl?: RunControl,
  what = "RFQ transaction",
): Promise<StipendRfqOwner> {
  const [{ createStipendRfqOwner }, fhe] = await Promise.all([import("@stipend-protocol/sdk"), ownerFhe(walletClient)]);
  return createStipendRfqOwner({
    publicClient: publicClient(),
    walletClient: trackedWallet(walletClient, ctl, what),
    fhe,
    rfqAddress,
  });
}

export async function rfqOperatorClient(
  walletClient: WalletClient,
  rfqAddress: Address,
  ctl?: RunControl,
  what = "RFQ operator transaction",
): Promise<StipendRfqOperator> {
  const { createStipendRfqOperator } = await import("@stipend-protocol/sdk");
  return createStipendRfqOperator({
    publicClient: publicClient(),
    walletClient: trackedWallet(walletClient, ctl, what),
    rfqAddress,
  });
}

export async function rfqSellerClient(
  walletClient: WalletClient,
  rfqAddress: Address,
  ctl?: RunControl,
  what = "sealed quote transaction",
): Promise<StipendRfqSeller> {
  const [{ createStipendRfqSeller }, fhe] = await Promise.all([import("@stipend-protocol/sdk"), ownerFhe(walletClient)]);
  return createStipendRfqSeller({
    publicClient: publicClient(),
    walletClient: trackedWallet(walletClient, ctl, what),
    fhe,
    rfqAddress,
  });
}

export async function deployOwnRfqContract(
  walletClient: WalletClient,
  operatorAddress?: Address,
  ctl?: RunControl,
  onSubmitted?: (hash: Hex) => void,
): Promise<{ readonly rfqAddress: Address; readonly txHash: Hex; readonly blockNumber: bigint }> {
  const { deployStipendRfq } = await import("@stipend-protocol/sdk");
  return deployStipendRfq({
    publicClient: publicClient(),
    walletClient: trackedWallet(walletClient, ctl, "StipendRFQ deployment"),
    operator: operatorAddress,
    onSubmitted,
  });
}

export interface VerificationDisplayBadge {
  readonly label:
    | "Verified implementation"
    | "Verification pending"
    | "Unknown implementation"
    | "Invalid deployment"
    | "Verification unavailable";
  readonly tone: "moss" | "neutral" | "seal" | "brass";
  readonly allowSensitiveActions: boolean;
  readonly detail: string;
}

export function resolveVerificationBadge(
  verification: RfqContractVerification | undefined,
  isPending: boolean,
  isError = false,
  errorDetail?: string,
): VerificationDisplayBadge {
  if (isPending) {
    return {
      label: "Verification pending",
      tone: "neutral",
      allowSensitiveActions: false,
      detail: "Verifying on-chain StipendRFQ runtime bytecode, immutable bindings, and Zama FHEVM config before enabling sensitive actions…",
    };
  }
  if (isError) {
    return {
      label: "Verification unavailable",
      tone: "brass",
      allowSensitiveActions: false,
      detail: `${errorDetail ?? "Could not read StipendRFQ state from chain-97 RPC."} Failing closed: sensitive financial actions are blocked until verification succeeds.`,
    };
  }
  if (!verification) {
    return {
      label: "Verification pending",
      tone: "neutral",
      allowSensitiveActions: false,
      detail: "Verifying on-chain StipendRFQ runtime bytecode, immutable bindings, and Zama FHEVM config before enabling sensitive actions…",
    };
  }
  switch (verification.status) {
    case "verified":
      return {
        label: "Verified implementation",
        tone: "moss",
        allowSensitiveActions: true,
        detail: verification.message,
      };
    case "unknown_implementation":
      return {
        label: "Unknown implementation",
        tone: "seal",
        allowSensitiveActions: false,
        detail: `${verification.message} Sensitive financial operations (allowance creation, binding, approvals, quotes, settlement) are blocked.`,
      };
    case "invalid_deployment":
      return {
        label: "Invalid deployment",
        tone: "seal",
        allowSensitiveActions: false,
        detail: `${verification.message} Sensitive financial operations are blocked.`,
      };
    case "verification_unavailable":
      return {
        label: "Verification unavailable",
        tone: "brass",
        allowSensitiveActions: false,
        detail: `${verification.message} Failing closed: retry verification once RPC connectivity recovers.`,
      };
  }
}

export async function verifyBrowserRfqContract(
  rfqAddress: Address,
  options?: { readonly expectedOwner?: Address },
): Promise<RfqContractVerification> {
  const { verifyStipendRfqDeployment } = await import("@stipend-protocol/sdk");
  return verifyStipendRfqDeployment(publicClient(), rfqAddress, options);
}

export async function assertVerifiedBrowserRfq(
  rfqAddress: Address,
  options?: { readonly expectedOwner?: Address },
): Promise<RfqContractVerification> {
  const { assertVerifiedStipendRfq } = await import("@stipend-protocol/sdk");
  return assertVerifiedStipendRfq(publicClient(), rfqAddress, options);
}

export async function readRfqDashboardSnapshot(
  rfqAddress: Address,
  clientOverride?: ReturnType<typeof publicClient>,
): Promise<{
  readonly verification: RfqContractVerification;
  readonly state: RfqContractState | null;
  readonly rfqs: RfqPublicRecord[];
  readonly orderHolders: Readonly<Record<string, bigint>>;
  readonly boundAllowance: AllowanceInfo | null;
  readonly boundViewers: readonly Address[];
  readonly escrowAllowed: boolean;
  readonly chainNow: number;
}> {
  const {
    getAllowance,
    getRfqContractState,
    listRfqRecords,
    stipendAbi,
    stipendRfqAbi,
    deployment,
    verifyStipendRfqDeployment,
  } = await import("@stipend-protocol/sdk");
  const pc = clientOverride ?? publicClient();
  const verification = await verifyStipendRfqDeployment(pc, rfqAddress, { deployment });
  if (verification.status !== "verified") {
    return {
      verification,
      state: null,
      rfqs: [],
      orderHolders: {},
      boundAllowance: null,
      boundViewers: [],
      escrowAllowed: false,
      chainNow: Math.floor(Date.now() / 1000),
    };
  }
  const [state, block] = await Promise.all([
    getRfqContractState(pc, rfqAddress),
    pc.getBlock({ blockTag: "latest" }),
  ]);
  const rfqs = await listRfqRecords(pc, rfqAddress, { limit: 30, contractState: state });
  const zeroRef = `0x${"00".repeat(32)}`;
  const distinctRefs = [...new Set(rfqs.map((r) => r.orderRef).filter((ref) => ref.toLowerCase() !== zeroRef))];
  const orderHolders: Record<string, bigint> = {};
  if (distinctRefs.length > 0) {
    const holders = await Promise.all(
      distinctRefs.map((ref) =>
        pc.readContract({ address: rfqAddress, abi: stipendRfqAbi, functionName: "rfqOfOrder", args: [ref] }),
      ),
    );
    distinctRefs.forEach((ref, i) => {
      orderHolders[ref.toLowerCase()] = holders[i]!;
    });
  }
  let boundAllowance: AllowanceInfo | null = null;
  let boundViewers: readonly Address[] = [];
  let escrowAllowed = true;
  if (state.allowanceId > 0n) {
    const dep = { ...deployment, stipend: state.stipend, token: state.token };
    const [a, v, m] = await Promise.all([
      getAllowance(pc, dep, state.allowanceId),
      pc.readContract({ address: state.stipend, abi: stipendAbi, functionName: "getViewers", args: [state.allowanceId] }),
      pc.readContract({
        address: state.stipend,
        abi: stipendAbi,
        functionName: "isMerchantAllowed",
        args: [state.allowanceId, rfqAddress],
      }),
    ]);
    boundAllowance = a;
    boundViewers = v;
    escrowAllowed = m;
  }
  return {
    verification,
    state,
    rfqs,
    orderHolders,
    boundAllowance,
    boundViewers,
    escrowAllowed,
    chainNow: Number(block.timestamp),
  };
}

export async function recoverBrowserRfqTx(
  txHash: Hex,
  rfqAddress: Address,
  stipendAddress?: Address,
): Promise<TxReceiptRecovery> {
  const { recoverRfqTransaction } = await import("@stipend-protocol/sdk");
  return recoverRfqTransaction(publicClient(), txHash, rfqAddress, stipendAddress);
}

/**
 * Best-effort lookup of the on-chain `RfqSettled` transaction hash for a settled RFQ (recent 9,000 blocks).
 * Returns `null` gracefully if the public RPC refuses the range or the event is older than the lookback window.
 */
export async function findRfqSettlementTxHash(rfqAddress: Address, rfqId: bigint): Promise<Hex | null> {
  try {
    const { parseAbiItem } = await import("viem");
    const pc = publicClient();
    const latest = await pc.getBlockNumber();
    const fromBlock = latest > 9_000n ? latest - 9_000n : 0n;
    const logs = await pc.getLogs({
      address: rfqAddress,
      event: parseAbiItem("event RfqSettled(uint256 indexed rfqId, uint8 quoteCount, bytes32 received)"),
      args: { rfqId },
      fromBlock,
      toBlock: latest,
    });
    const last = logs.at(-1);
    return (last?.transactionHash as Hex | undefined) ?? null;
  } catch {
    return null;
  }
}
