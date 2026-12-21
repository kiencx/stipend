/**
 * Typed client for `StipendRFQ.sol` (sealed-bid confidential AI procurement over one Stipend V3 allowance).
 *
 * Security and privacy invariants enforced here:
 * - First-price procurement (`RfqPricing.FirstPrice`) is the product default everywhere. `RfqPricing.SecondPrice` is
 *   opt-in and requires explicit owner policy (`operatorMaySecondPrice = true`) for operator calls.
 * - Seller count is strictly 2..3 (`RFQ_MIN_SELLERS`..`RFQ_MAX_SELLERS`) and `settleBy <= deadline + 7 days`.
 * - Decryption contexts strictly follow `ACL-MATRIX.md`:
 *   - Seller quotes (`quotes[i]`): RFQ contract (only that seller).
 *   - Winner flags (`isWinner[i]`): RFQ contract (owner only).
 *   - Escrow receipt (`received`): token contract (owner and current Stipend viewers).
 *   - Seller payouts (`payouts[i]`): token contract (only that seller).
 * - Owner decryption distinguishes **auction winner** (winner flag) from **escrow funded** (`received > 0`) and never
 *   presents `received > 0` as proof that the seller was paid.
 * - Seller payout verification authorizes delivery ONLY when the seller's own decrypted payout is > 0.
 * - `releaseOrder(orderRef, expectedRfqId)` always requires an explicit caller-fixed `expectedRfqId` (R2-M03); it never
 *   dynamically looks up `rfqOfOrder(orderRef)` right before sending.
 */
import {
  BaseError,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  bytesToHex,
  encodeDeployData,
  getAddress,
  hexToBytes,
  isAddressEqual,
  isHex,
  keccak256,
  parseEventLogs,
  stringToHex,
  zeroAddress,
  zeroHash,
} from "viem";
import type { Address, Hex, PublicClient, TransactionReceipt, WalletClient } from "viem";
import { DEFAULT_GAS_PRICE, deployment as defaultDeployment } from "./chain.js";
import type { StipendContext, StipendDeployment } from "./chain.js";
import { ConfigError, ContractRevertError, StipendError, TransactionError } from "./errors.js";
import type { DecryptOptions, FheClient } from "./fhe.js";
import { stipendAbi, stipendRfqAbi } from "./generated/abis.js";
import {
  stipendRfqBuildMetadata,
  stipendRfqBytecode,
  stipendRfqDeployedBytecode,
  stipendRfqImmutableSlots,
} from "./generated/rfq-bytecode.js";
import { getAllowance, getTripwireState } from "./reader.js";
import type { AllowanceInfo, TripwireState } from "./reader.js";
import { accountOf, sendContract, toRevertError } from "./tx.js";
import type { Writer } from "./tx.js";

/** Matches `StipendRFQ.MIN_SELLERS`. */
export const RFQ_MIN_SELLERS = 2;
/** Matches `StipendRFQ.MAX_SELLERS`. */
export const RFQ_MAX_SELLERS = 3;
/** Matches `StipendRFQ.MAX_SETTLEMENT_WINDOW` (7 days in seconds). */
export const RFQ_MAX_SETTLEMENT_WINDOW = 7 * 24 * 3600;
/** Matches `StipendRFQ.MIN_PRICE` (1 base unit = 0.000001 cUSDCMock). */
export const RFQ_MIN_PRICE = 1n;
/** Zero ciphertext handle (no quote, silent seller, or unset handle). */
export const ZERO_HANDLE = `0x${"00".repeat(32)}` as Hex;
const MAX_UINT48 = 2 ** 48;
const LIST_BATCH_SIZE = 5;

/** Numeric ABI enum of `StipendRFQ.Pricing`. Product default is `FirstPrice` (1). */
export const RfqPricing = {
  SecondPrice: 0,
  FirstPrice: 1,
} as const;
export type RfqPricingCode = (typeof RfqPricing)[keyof typeof RfqPricing];
export type RfqPricingMode = "first_price" | "second_price";

/** Numeric ABI enum of `StipendRFQ.Status`. */
export const RfqStatus = {
  None: 0,
  Open: 1,
  Settled: 2,
  Cancelled: 3,
} as const;
export type RfqStatusCode = (typeof RfqStatus)[keyof typeof RfqStatus];
export type RfqStatusName = "none" | "open" | "settled" | "cancelled";

export function pricingModeToCode(mode: RfqPricingMode | RfqPricingCode | undefined): RfqPricingCode {
  if (mode === undefined || mode === "first_price" || mode === RfqPricing.FirstPrice) return RfqPricing.FirstPrice;
  if (mode === "second_price" || mode === RfqPricing.SecondPrice) return RfqPricing.SecondPrice;
  throw new ConfigError(`unsupported RFQ pricing mode: ${String(mode)}`);
}

export function pricingCodeToMode(code: number): RfqPricingMode {
  if (code === RfqPricing.FirstPrice) return "first_price";
  if (code === RfqPricing.SecondPrice) return "second_price";
  throw new ConfigError(`unknown RFQ pricing code from chain: ${code}`);
}

export function statusCodeToName(code: number): RfqStatusName {
  switch (code) {
    case RfqStatus.None:
      return "none";
    case RfqStatus.Open:
      return "open";
    case RfqStatus.Settled:
      return "settled";
    case RfqStatus.Cancelled:
      return "cancelled";
    default:
      throw new ConfigError(`unknown RFQ status code from chain: ${code}`);
  }
}

/** Deterministic bytes32 hash of an off-chain specification string (`keccak256(utf8)`). */
export function hashRfqSpec(spec: string): Hex {
  const trimmed = spec.trim();
  if (!trimmed) throw new ConfigError("specification text must not be empty");
  return keccak256(stringToHex(trimmed));
}

/** Deterministic bytes32 idempotency key (`orderRef`) for a business order id (`keccak256(utf8)`). */
export function orderRefOf(orderId: string): Hex {
  const trimmed = orderId.trim();
  if (!trimmed) throw new ConfigError("orderId must not be empty");
  return keccak256(stringToHex(trimmed));
}

/** Plain-language explanations for every custom error declared by `StipendRFQ.sol`. */
export const RFQ_CONTRACT_ERRORS: Readonly<Record<string, string>> = {
  NotOwner: "Only the owner of this StipendRFQ contract can run that action.",
  NotOwnerOrOperator: "Only the contract owner or its authorized operator can run that action.",
  ZeroAddress: "Zero address is not permitted.",
  InvalidOperator: "That address cannot be the operator (it is the owner, a contract address, or an approved seller).",
  AllowanceMismatch: "The allowance must belong to this RFQ owner and name this RFQ contract as its agent.",
  AllowanceNotBound: "Bind a Stipend allowance to this RFQ contract first.",
  AllowanceNotUsable: "The bound allowance is paused, revoked, expires before settleBy, or its allowlist excludes this RFQ escrow.",
  AllowanceRebound: "The RFQ contract was rebound to another allowance epoch; this RFQ can no longer quote or settle and must be cancelled.",
  InvalidSettleBy: "settleBy must be after the quote deadline and within 7 days of it.",
  SettlementExpired: "The settlement window (settleBy) has passed; this RFQ can only be cancelled.",
  SellerNotAuthorized: "A seller invited to this RFQ was revoked after opening; cancel and re-open without that seller.",
  RoleOverlap: "The operator or an invited seller is a current Stipend viewer of this allowance; remove the viewer (and rotate caps) first.",
  InvalidSellerCount: "An RFQ must invite 2 or 3 sellers.",
  SellerNotApproved: "Every invited seller must be approved by the owner first.",
  InvalidSeller: "The owner, operator, RFQ contract, Stipend, or token cannot be approved or invited as a seller.",
  DuplicateSeller: "Each invited seller address must be unique.",
  InvalidDeadline: "The quote deadline must be in the future.",
  UnknownRfq: "No RFQ exists with that ID.",
  NotOpen: "This RFQ is no longer open.",
  DeadlinePassed: "The quote deadline has passed; quotes can no longer be submitted or replaced.",
  DeadlineNotReached: "The quote deadline has not passed yet; settlement starts at the deadline.",
  NotASeller: "This wallet is not an invited seller on this RFQ.",
  EmptyProof: "Encrypted quotes require a non-empty Zama input proof bound to this RFQ contract and seller.",
  QuoteHandleReused: "This ciphertext handle was already submitted; encrypt a fresh quote before resubmitting.",
  NoQuotes: "No quotes were submitted for this RFQ.",
  Reentrancy: "Reentrant call refused.",
  InvalidPolicy: "Quorum (minQuotes) must be between 1 and 3.",
  PricingNotAllowed: "Second-price auctions require explicit owner opt-in (operatorMaySecondPrice) for operator calls.",
  QuorumUnreachable: "Fewer sellers were invited than the required quorum (minQuotes).",
  QuorumNotMet: "Not enough sellers submitted quotes to meet the required quorum.",
  DuplicateOrder: "An open or settled RFQ already holds this orderRef.",
  OrderNotHeld: "No RFQ currently holds this orderRef.",
  StaleOrderRelease: "That orderRef is currently held by a different RFQ than expectedRfqId (stale release refused).",
  NothingToRecover: "Escrow has no initialized confidential token balance to recover.",
  NotSettled: "Only a settled RFQ's orderRef can be released with releaseOrder (use cancel for open RFQs).",
};

/** Global state of a `StipendRFQ` deployment. */
export interface RfqContractState {
  readonly rfqAddress: Address;
  readonly stipend: Address;
  readonly token: Address;
  readonly owner: Address;
  readonly operator: Address;
  readonly allowanceId: bigint;
  readonly bindingEpoch: bigint;
  readonly minQuotes: number;
  readonly operatorMaySecondPrice: boolean;
  readonly nextRfqId: bigint;
}

/** Public metadata, binding and policy of one RFQ. */
export interface RfqPublicRecord {
  readonly rfqId: bigint;
  readonly rfqAddress: Address;
  readonly status: RfqStatusName;
  readonly statusCode: RfqStatusCode;
  readonly pricing: RfqPricingMode;
  readonly pricingCode: RfqPricingCode;
  readonly deadline: number;
  readonly settleBy: number;
  readonly quoteCount: number;
  readonly minQuotesAtOpen: number;
  readonly effectiveQuorum: number;
  readonly specHash: Hex;
  readonly orderRef: Hex;
  readonly boundAllowanceId: bigint;
  readonly boundEpoch: bigint;
  readonly bindingCurrent: boolean;
  readonly sellers: readonly Address[];
  readonly sellerEpochs: readonly bigint[];
  /** Per-seller public facts aligned with `sellers` (never plaintext quotes or amounts). */
  readonly sellerStates: readonly RfqSellerPublicState[];
  /** Encrypted handles (public bytes32 values; decryption is ACL-enforced). */
  readonly handles: RfqEncryptedHandles;
}

export interface RfqSellerPublicState {
  readonly index: number;
  readonly seller: Address;
  readonly quoted: boolean;
  readonly authorized: boolean;
  readonly epochAtOpen: bigint;
  readonly quoteHandle: Hex;
  readonly winnerHandle: Hex;
  readonly payoutHandle: Hex;
}

export interface RfqEncryptedHandles {
  readonly quotes: readonly Hex[];
  readonly received: Hex;
  readonly isWinner: readonly Hex[];
  readonly payouts: readonly Hex[];
}

/** Computed lifecycle readiness of an RFQ at timestamp `nowSeconds`. */
export interface RfqLifecycleAssessment {
  readonly phase:
    | "none"
    | "collecting_quotes"
    | "ready_to_settle"
    | "settled"
    | "cancelled"
    | "expired_unsettleable"
    | "blocked_stale_binding"
    | "blocked_quorum"
    | "blocked_revoked_seller"
    | "blocked_allowance_unusable"
    | "blocked_role_overlap"
    | "blocked_pricing_policy";
  readonly canQuote: boolean;
  readonly canSettle: boolean;
  readonly canCancel: boolean;
  readonly blockingReasons: readonly string[];
}

/** Owner-authorized decrypted view of a settled RFQ. Distinguishes winner flag from escrow funding (R2-L03). */
export interface OwnerDecryptedRfqResult {
  readonly rfqId: bigint;
  /** Escrow receipt decrypted with TOKEN context (`0n` means refused by caps, tripwire, or owner balance). */
  readonly escrowReceived: bigint;
  /** True iff `escrowReceived > 0n`. Proves escrow was funded, NOT that the seller received forwarding on a faulty token. */
  readonly escrowFunded: boolean;
  /** True iff `escrowReceived === RFQ_MIN_PRICE`: original ranked quote could have been 0 or 1 unit (R2-L02). */
  readonly atPriceFloor: boolean;
  /** One-hot ranking result decrypted with RFQ context. A true flag is NOT a payment when `escrowReceived === 0n`. */
  readonly winnerFlags: readonly { readonly seller: Address; readonly quoted: boolean; readonly isWinner: boolean | null }[];
  readonly auctionWinner: Address | null;
  /** Inference disclosure when `atPriceFloor` and `second_price` apply (R2-L02 / R3-L02). */
  readonly floorNote: string | null;
}

/** Seller-authorized payout verification. Delivery is permitted ONLY when `deliveryAuthorized === true` (`payout > 0n`). */
export interface SellerPayoutVerification {
  readonly rfqId: bigint;
  readonly seller: Address;
  readonly quoted: boolean;
  readonly payoutHandle: Hex;
  /** Decrypted payout (TOKEN context). */
  readonly payout: bigint;
  /** True iff `payout > 0n`. The SOLE on-chain condition authorizing off-chain service delivery. */
  readonly deliveryAuthorized: boolean;
  /** True iff `payout === RFQ_MIN_PRICE` (original ranked price could be 0 or 1 unit). */
  readonly atPriceFloor: boolean;
  /** Honest explanation of zero-payout ambiguity or second-price inference. */
  readonly disclosure: string;
}

export interface RfqTxResult {
  readonly txHash: Hex;
  readonly blockNumber: bigint;
}

export interface OpenRfqParams {
  readonly sellers: readonly Address[];
  /** Quote deadline in Unix seconds (must be in the future). */
  readonly deadline: number;
  /** Settlement deadline in Unix seconds (`deadline < settleBy <= deadline + 7 days`). Default: `deadline + 3600`. */
  readonly settleBy?: number;
  /** Product default: `"first_price"`. `"second_price"` requires explicit owner opt-in for operators. */
  readonly pricing?: RfqPricingMode | RfqPricingCode;
  /** Public 32-byte spec hash (`hashRfqSpec(text)` or explicit 0x bytes32). */
  readonly specHash: Hex;
  /** Optional business-order idempotency key (`orderRefOf(id)` or `zeroHash` for none). */
  readonly orderRef?: Hex;
}

export interface OpenRfqResult extends RfqTxResult {
  readonly rfqId: bigint;
  readonly allowanceId: bigint;
  readonly orderRef: Hex;
  readonly pricing: RfqPricingMode;
  readonly deadline: number;
  readonly settleBy: number;
}

export interface SubmitQuoteResult extends RfqTxResult {
  readonly rfqId: bigint;
  readonly seller: Address;
  readonly replaced: boolean;
  readonly quoteHandle: Hex;
}

export interface SettleRfqResult extends RfqTxResult {
  readonly rfqId: bigint;
  readonly quoteCount: number;
  /** Encrypted handle of escrow receipt (`RfqSettled.received`). Never treated as proof of positive payment. */
  readonly receivedHandle: Hex;
  /** Stipend `Payment` event invoice id if parsed from receipt logs. */
  readonly stipendInvoiceId: Hex | undefined;
}

export interface RfqEventSummary {
  readonly opened?: {
    readonly rfqId: bigint;
    readonly allowanceId: bigint;
    readonly orderRef: Hex;
    readonly pricing: RfqPricingMode;
    readonly deadline: number;
    readonly settleBy: number;
    readonly specHash: Hex;
    readonly sellers: readonly Address[];
  };
  readonly quotesSubmitted: readonly { readonly rfqId: bigint; readonly seller: Address; readonly replaced: boolean }[];
  readonly settled?: { readonly rfqId: bigint; readonly quoteCount: number; readonly received: Hex };
  readonly cancelled?: { readonly rfqId: bigint };
  readonly orderReleased?: { readonly orderRef: Hex; readonly rfqId: bigint };
  readonly stipendPayment?: {
    readonly allowanceId: bigint;
    readonly merchant: Address;
    readonly invoiceId: Hex;
    readonly transferred: Hex;
    readonly paymentIndex: number;
  };
}

/** Pending transaction recovery record (for browser refresh / interrupted multi-step flows). */
export interface PendingRfqTx {
  readonly id: string;
  readonly chainId: number;
  readonly rfqAddress: Address;
  readonly account: Address;
  readonly action:
    | "deploy_rfq"
    | "bind_allowance"
    | "set_sellers"
    | "set_operator"
    | "set_policy"
    | "open_rfq"
    | "submit_quote"
    | "settle_rfq"
    | "cancel_rfq"
    | "release_order"
    | "recover_stray";
  readonly txHash?: Hex;
  readonly rfqId?: string;
  readonly orderRef?: Hex;
  readonly expectedRfqId?: string;
  readonly createdAt: number;
  readonly status: "awaiting_signature" | "submitted" | "confirmed" | "failed" | "unknown";
  readonly note?: string;
}

export type TxReceiptRecovery =
  | { readonly state: "confirmed"; readonly receipt: TransactionReceipt; readonly events: RfqEventSummary }
  | { readonly state: "reverted"; readonly receipt: TransactionReceipt }
  | { readonly state: "pending" }
  | { readonly state: "unknown"; readonly reason: string };

/** Wraps an arbitrary RPC / contract read so every intentional SDK failure is a typed {@link StipendError}. */
async function wrapRead<T>(label: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof StipendError) throw e;
    throw toRevertError(e, label);
  }
}

/** Redacts URLs (which may contain keyed RPC credentials) from error summaries. */
function safeReason(e: unknown): string {
  const raw = e instanceof BaseError ? e.shortMessage : String((e as Error)?.message ?? e);
  return raw.replace(/(?:https?|wss?):\/\/\S+/gi, "<rpc-url>").split("\n")[0]!.slice(0, 160);
}

/** Reads the latest chain block timestamp in Unix seconds; falls back to wall clock only when `getBlock` is unavailable. */
async function readChainNowSeconds(publicClient: PublicClient): Promise<number> {
  if (typeof publicClient.getBlock === "function") {
    try {
      const block = await publicClient.getBlock({ blockTag: "latest" });
      if (block?.timestamp !== undefined) return Number(block.timestamp);
    } catch {
      // fall back to wall clock only when block read fails
    }
  }
  return Math.floor(Date.now() / 1000);
}

/** Checks that BOTH the public RPC and (when provided) the signing wallet are on `expectedChainId` (default 97). */
export async function assertExpectedChain(
  publicClient: PublicClient,
  expectedChainId: number,
  walletClient?: WalletClient,
): Promise<void> {
  const actual = await wrapRead("getChainId", () => publicClient.getChainId());
  if (actual !== expectedChainId) {
    throw new StipendError("wrong_chain", `RPC is on chain ${actual}, expected chain ${expectedChainId}`);
  }
  if (walletClient) {
    if (walletClient.chain?.id !== undefined && walletClient.chain.id !== expectedChainId) {
      throw new StipendError(
        "wrong_chain",
        `wallet is configured for chain ${walletClient.chain.id}, expected chain ${expectedChainId}`,
      );
    }
    if (typeof walletClient.getChainId === "function") {
      const walletChainId = await wrapRead("wallet getChainId", () => walletClient.getChainId());
      if (walletChainId !== expectedChainId) {
        throw new StipendError(
          "wrong_chain",
          `wallet is connected to chain ${walletChainId}, expected chain ${expectedChainId}`,
        );
      }
    }
  }
}

/** Parses StipendRFQ + Stipend events from any transaction receipt. */
export function parseRfqReceiptEvents(
  receipt: TransactionReceipt,
  rfqAddress: Address,
  stipendAddress: Address = defaultDeployment.stipend,
): RfqEventSummary {
  const rfqLogs = receipt.logs.filter((l) => isAddressEqual(l.address, rfqAddress));
  const stipendLogs = receipt.logs.filter((l) => isAddressEqual(l.address, stipendAddress));

  const openedLog = parseEventLogs({ abi: stipendRfqAbi, eventName: "RfqOpened", logs: rfqLogs })[0];
  const quoteLogs = parseEventLogs({ abi: stipendRfqAbi, eventName: "QuoteSubmitted", logs: rfqLogs });
  const settledLog = parseEventLogs({ abi: stipendRfqAbi, eventName: "RfqSettled", logs: rfqLogs })[0];
  const cancelledLog = parseEventLogs({ abi: stipendRfqAbi, eventName: "RfqCancelled", logs: rfqLogs })[0];
  const releasedLog = parseEventLogs({ abi: stipendRfqAbi, eventName: "OrderReleased", logs: rfqLogs })[0];
  const paymentLog = parseEventLogs({ abi: stipendAbi, eventName: "Payment", logs: stipendLogs })[0];

  return {
    ...(openedLog
      ? {
          opened: {
            rfqId: openedLog.args.rfqId,
            allowanceId: openedLog.args.allowanceId,
            orderRef: openedLog.args.orderRef,
            pricing: pricingCodeToMode(Number(openedLog.args.pricing)),
            deadline: Number(openedLog.args.deadline),
            settleBy: Number(openedLog.args.settleBy),
            specHash: openedLog.args.specHash,
            sellers: openedLog.args.sellers,
          },
        }
      : {}),
    quotesSubmitted: quoteLogs.map((l) => ({
      rfqId: l.args.rfqId,
      seller: l.args.seller,
      replaced: l.args.replaced,
    })),
    ...(settledLog
      ? {
          settled: {
            rfqId: settledLog.args.rfqId,
            quoteCount: Number(settledLog.args.quoteCount),
            received: settledLog.args.received,
          },
        }
      : {}),
    ...(cancelledLog ? { cancelled: { rfqId: cancelledLog.args.rfqId } } : {}),
    ...(releasedLog ? { orderReleased: { orderRef: releasedLog.args.orderRef, rfqId: releasedLog.args.rfqId } } : {}),
    ...(paymentLog
      ? {
          stipendPayment: {
            allowanceId: paymentLog.args.id,
            merchant: paymentLog.args.merchant,
            invoiceId: paymentLog.args.invoiceId,
            transferred: paymentLog.args.transferred,
            paymentIndex: Number(paymentLog.args.paymentIndex),
          },
        }
      : {}),
  };
}

/** Recovers the status of an interrupted transaction hash (e.g. after browser refresh). Never leaks RPC URLs. */
export async function recoverRfqTransaction(
  publicClient: PublicClient,
  txHash: Hex,
  rfqAddress: Address,
  stipendAddress: Address = defaultDeployment.stipend,
): Promise<TxReceiptRecovery> {
  try {
    const receipt = await publicClient.getTransactionReceipt({ hash: txHash });
    if (receipt.status !== "success") return { state: "reverted", receipt };
    return { state: "confirmed", receipt, events: parseRfqReceiptEvents(receipt, rfqAddress, stipendAddress) };
  } catch (e: unknown) {
    const isReceiptMissing =
      e instanceof TransactionReceiptNotFoundError || (e as { name?: string })?.name === "TransactionReceiptNotFoundError";
    if (isReceiptMissing) {
      try {
        await publicClient.getTransaction({ hash: txHash });
        return { state: "pending" };
      } catch (e2: unknown) {
        const isTxMissing =
          e2 instanceof TransactionNotFoundError || (e2 as { name?: string })?.name === "TransactionNotFoundError";
        if (isTxMissing) {
          return { state: "unknown", reason: "transaction not found on RPC (may have been dropped, replaced, or not yet propagated)" };
        }
        return { state: "unknown", reason: `RPC read failed: ${safeReason(e2)}` };
      }
    }
    return { state: "unknown", reason: `RPC read failed: ${safeReason(e)}` };
  }
}

/** User-facing verification status of a `StipendRFQ` deployment (H-01 fail-closed authenticity gate). */
export type RfqVerificationStatus =
  | "verified"
  | "unknown_implementation"
  | "invalid_deployment"
  | "verification_unavailable";

export type RfqVerificationReason =
  | "ok"
  | "zero_address"
  | "wrong_chain"
  | "empty_bytecode"
  | "bytecode_length_mismatch"
  | "bytecode_mismatch"
  | "invalid_immutable_slot"
  | "zero_owner_immutable"
  | "wrong_stipend"
  | "wrong_token"
  | "wrong_owner"
  | "getter_mismatch"
  | "coprocessor_config_mismatch"
  | "invalid_storage_invariants"
  | "rpc_error";

/** Zama FHEVM ERC-7201 `CoprocessorConfig` storage slots (`Impl.sol:508`, `confidential.storage.config`). */
export const ZAMA_COPROCESSOR_CONFIG_SLOTS = {
  acl: "0x9e7b61f58c47dc699ac88507c4f5bb9f121c03808c5676a8078fe583e4649700" as Hex,
  coprocessor: "0x9e7b61f58c47dc699ac88507c4f5bb9f121c03808c5676a8078fe583e4649701" as Hex,
  kmsVerifier: "0x9e7b61f58c47dc699ac88507c4f5bb9f121c03808c5676a8078fe583e4649702" as Hex,
} as const;

export interface ZamaCoprocessorConfig {
  readonly acl: Address;
  readonly coprocessor: Address;
  readonly kmsVerifier: Address;
}

/** Expected Zama FHEVM CoprocessorConfig addresses on BNB Smart Chain Testnet (chain 97, `ZamaConfig.sol:124-131`). */
export const ZAMA_BSC_TESTNET_COPROCESSOR_CONFIG: ZamaCoprocessorConfig = {
  acl: "0x9Adac873Ae2f737AF011f0778305Cff0B220ac36",
  coprocessor: "0x24f6bBCd97E2FE90E43cb9C32B89A9828d8Ece08",
  kmsVerifier: "0x1F7CAD0c05fDED5F988683AdfDB4F242b310cdcB",
};

const ZAMA_COPROCESSOR_CONFIG_BY_CHAIN: Readonly<Record<number, ZamaCoprocessorConfig>> = {
  97: ZAMA_BSC_TESTNET_COPROCESSOR_CONFIG,
};

function parsePaddedStorageAddress(slotValue: Hex | undefined): Address | null {
  if (!slotValue || !isHex(slotValue) || slotValue.length !== 66) return null;
  if (slotValue.slice(2, 26) !== "000000000000000000000000") return null;
  return getAddress(`0x${slotValue.slice(26)}`);
}

export interface RfqContractVerification {
  readonly status: RfqVerificationStatus;
  readonly reason: RfqVerificationReason;
  readonly label:
    | "Verified implementation"
    | "Unknown implementation"
    | "Invalid deployment"
    | "Verification unavailable";
  readonly message: string;
  readonly rfqAddress: Address;
  readonly chainId: number;
  readonly expectedStipend: Address;
  readonly expectedToken: Address;
  readonly embeddedOwner?: Address;
  readonly embeddedStipend?: Address;
  readonly embeddedToken?: Address;
  readonly codeHash?: Hex;
  readonly buildMetadata: typeof stipendRfqBuildMetadata;
}

const TEMPLATE_RUNTIME_BYTES = hexToBytes(stipendRfqDeployedBytecode);

function padAddress32(addr: Address): Uint8Array {
  const out = new Uint8Array(32);
  const raw = hexToBytes(getAddress(addr));
  out.set(raw, 12);
  return out;
}

function extractConsistentImmutableAddress(
  bytes: Uint8Array,
  slots: readonly { readonly start: number; readonly length: number }[],
): Address | null {
  let first: Address | null = null;
  for (const s of slots) {
    if (s.length !== 32 || s.start < 0 || s.start + 32 > bytes.length) return null;
    for (let i = 0; i < 12; i++) {
      if (bytes[s.start + i] !== 0) return null;
    }
    const addr = getAddress(bytesToHex(bytes.subarray(s.start + 12, s.start + 32)));
    if (first === null) first = addr;
    else if (!isAddressEqual(first, addr)) return null;
  }
  return first;
}

/**
 * Reconstructs the exact expected `StipendRFQ` runtime bytecode for `(stipend, token, owner)` by patching ONLY
 * the compiler-emitted 32-byte `immutableReferences` into the trusted Foundry runtime template (`cbor_metadata=false`).
 */
export function buildExpectedRfqRuntimeBytecode(params: {
  readonly stipend: Address;
  readonly token: Address;
  readonly owner: Address;
}): Hex {
  const buf = new Uint8Array(TEMPLATE_RUNTIME_BYTES);
  const patches: readonly [readonly { readonly start: number; readonly length: number }[], Uint8Array][] = [
    [stipendRfqImmutableSlots.stipend, padAddress32(params.stipend)],
    [stipendRfqImmutableSlots.token, padAddress32(params.token)],
    [stipendRfqImmutableSlots.owner, padAddress32(params.owner)],
  ];
  for (const [slots, word] of patches) {
    for (const s of slots) buf.set(word, s.start);
  }
  return bytesToHex(buf);
}

/**
 * Pure, byte-exact runtime bytecode verifier for `StipendRFQ` deployments.
 *
 * Security design:
 * - Zero overly permissive wildcard/masking normalization: every byte OUTSIDE the compiler's exact 37 immutable
 *   slots MUST match `stipendRfqDeployedBytecode` byte-for-byte (including exact total length).
 * - Inside the immutable slots, every slot MUST have 12 leading zero bytes and hold a single consistent 20-byte
 *   address across all occurrences, with `embeddedStipend === expectedStipend`, `embeddedToken === expectedToken`,
 *   non-zero `embeddedOwner` (and matching `expectedOwner` if provided).
 */
export function verifyRfqRuntimeBytecode(
  runtimeBytecode: Hex | string | undefined,
  options: {
    readonly expectedStipend: Address;
    readonly expectedToken: Address;
    readonly expectedOwner?: Address;
    readonly rfqAddress?: Address;
    readonly chainId?: number;
  },
): RfqContractVerification {
  const rfqAddress = options.rfqAddress ?? zeroAddress;
  const chainId = options.chainId ?? defaultDeployment.chainId;
  const expectedStipend = getAddress(options.expectedStipend);
  const expectedToken = getAddress(options.expectedToken);
  const base = {
    rfqAddress,
    chainId,
    expectedStipend,
    expectedToken,
    buildMetadata: stipendRfqBuildMetadata,
  };

  if (!runtimeBytecode || runtimeBytecode === "0x") {
    return {
      ...base,
      status: "invalid_deployment",
      reason: "empty_bytecode",
      label: "Invalid deployment",
      message: `No contract bytecode found at ${rfqAddress}; sensitive RFQ actions are blocked.`,
    };
  }
  if (!isHex(runtimeBytecode) || runtimeBytecode.length % 2 !== 0) {
    return {
      ...base,
      status: "unknown_implementation",
      reason: "bytecode_mismatch",
      label: "Unknown implementation",
      message: `Malformed bytecode returned for ${rfqAddress}; sensitive RFQ actions are blocked.`,
    };
  }

  const actual = hexToBytes(runtimeBytecode);
  const codeHash = keccak256(runtimeBytecode);
  if (actual.length !== TEMPLATE_RUNTIME_BYTES.length) {
    return {
      ...base,
      codeHash,
      status: "unknown_implementation",
      reason: "bytecode_length_mismatch",
      label: "Unknown implementation",
      message: `Contract at ${rfqAddress} does not match the verified StipendRFQ runtime bytecode length (${actual.length} vs ${TEMPLATE_RUNTIME_BYTES.length} bytes).`,
    };
  }

  const embeddedStipend = extractConsistentImmutableAddress(actual, stipendRfqImmutableSlots.stipend);
  const embeddedToken = extractConsistentImmutableAddress(actual, stipendRfqImmutableSlots.token);
  const embeddedOwner = extractConsistentImmutableAddress(actual, stipendRfqImmutableSlots.owner);

  if (!embeddedStipend || !embeddedToken || !embeddedOwner) {
    return {
      ...base,
      codeHash,
      status: "unknown_implementation",
      reason: "invalid_immutable_slot",
      label: "Unknown implementation",
      message: `Contract at ${rfqAddress} has inconsistent or non-canonical immutable slots and is not a verified StipendRFQ implementation.`,
    };
  }

  // Reconstruct the exact expected runtime bytecode for these 3 immutables and require 100% byte equality.
  const reconstructed = hexToBytes(
    buildExpectedRfqRuntimeBytecode({
      stipend: embeddedStipend,
      token: embeddedToken,
      owner: embeddedOwner,
    }),
  );
  for (let i = 0; i < actual.length; i++) {
    if (actual[i] !== reconstructed[i]) {
      return {
        ...base,
        codeHash,
        embeddedOwner,
        embeddedStipend,
        embeddedToken,
        status: "unknown_implementation",
        reason: "bytecode_mismatch",
        label: "Unknown implementation",
        message: `Contract at ${rfqAddress} failed exact StipendRFQ bytecode verification (differs at byte offset ${i}).`,
      };
    }
  }

  // Bytecode structure is now cryptographically verified to be StipendRFQ; validate its bound immutables.
  if (isAddressEqual(embeddedOwner, zeroAddress)) {
    return {
      ...base,
      codeHash,
      embeddedOwner,
      embeddedStipend,
      embeddedToken,
      status: "invalid_deployment",
      reason: "zero_owner_immutable",
      label: "Invalid deployment",
      message: `StipendRFQ at ${rfqAddress} has a zero owner immutable.`,
    };
  }
  if (!isAddressEqual(embeddedStipend, expectedStipend)) {
    return {
      ...base,
      codeHash,
      embeddedOwner,
      embeddedStipend,
      embeddedToken,
      status: "invalid_deployment",
      reason: "wrong_stipend",
      label: "Invalid deployment",
      message: `StipendRFQ at ${rfqAddress} targets Stipend ${embeddedStipend} instead of the verified Stipend V3 contract ${expectedStipend}.`,
    };
  }
  if (!isAddressEqual(embeddedToken, expectedToken)) {
    return {
      ...base,
      codeHash,
      embeddedOwner,
      embeddedStipend,
      embeddedToken,
      status: "invalid_deployment",
      reason: "wrong_token",
      label: "Invalid deployment",
      message: `StipendRFQ at ${rfqAddress} targets token ${embeddedToken} instead of the verified confidential token ${expectedToken}.`,
    };
  }
  if (options.expectedOwner && !isAddressEqual(embeddedOwner, getAddress(options.expectedOwner))) {
    return {
      ...base,
      codeHash,
      embeddedOwner,
      embeddedStipend,
      embeddedToken,
      status: "invalid_deployment",
      reason: "wrong_owner",
      label: "Invalid deployment",
      message: `StipendRFQ at ${rfqAddress} is bound to owner ${embeddedOwner}, not expected owner ${getAddress(options.expectedOwner)}.`,
    };
  }

  return {
    ...base,
    codeHash,
    embeddedOwner,
    embeddedStipend,
    embeddedToken,
    status: "verified",
    reason: "ok",
    label: "Verified implementation",
    message: `Verified StipendRFQ runtime bytecode (solc ${stipendRfqBuildMetadata.solcVersion}, exact immutable binding to Stipend V3 and token).`,
  };
}

/**
 * Verifies an on-chain `StipendRFQ` deployment via:
 * 1. Chain ID match.
 * 2. Exact runtime bytecode reconstruction against the trusted Foundry artifact (0 permissive masking).
 * 3. Immutable bindings (`stipend`, `token`, `owner`) cross-checked with on-chain getters.
 * 4. Zama FHEVM ERC-7201 `CoprocessorConfig` storage slots (`ACLAddress`, `CoprocessorAddress`, `KMSVerifierAddress`)
 *    so a custom constructor returning identical runtime bytecode cannot hijack FHE execution or ACL enforcement.
 * 5. Constructor-initialized storage invariants (`minQuotes` in 1..3, `nextRfqId >= 1`, valid non-overlapping `operator`).
 *
 * Never throws on RPC errors — returns `status: "verification_unavailable"` so callers fail closed.
 */
export async function verifyStipendRfqDeployment(
  publicClient: PublicClient,
  rfqAddress: Address,
  options: {
    readonly deployment?: StipendDeployment;
    readonly expectedOwner?: Address;
    readonly coprocessorConfig?: ZamaCoprocessorConfig;
  } = {},
): Promise<RfqContractVerification> {
  const d = options.deployment ?? defaultDeployment;
  const expectedStipend = getAddress(d.stipend);
  const expectedToken = getAddress(d.token);
  const base = {
    rfqAddress,
    chainId: d.chainId,
    expectedStipend,
    expectedToken,
    buildMetadata: stipendRfqBuildMetadata,
  };

  if (isAddressEqual(rfqAddress, zeroAddress)) {
    return {
      ...base,
      status: "invalid_deployment",
      reason: "zero_address",
      label: "Invalid deployment",
      message: "Zero address is not a valid StipendRFQ contract.",
    };
  }

  let actualChainId: number;
  try {
    actualChainId = await publicClient.getChainId();
  } catch (e) {
    return {
      ...base,
      status: "verification_unavailable",
      reason: "rpc_error",
      label: "Verification unavailable",
      message: `Could not verify chain ID via RPC (failing closed): ${safeReason(e)}`,
    };
  }

  if (actualChainId !== d.chainId) {
    return {
      ...base,
      chainId: actualChainId,
      status: "invalid_deployment",
      reason: "wrong_chain",
      label: "Invalid deployment",
      message: `RPC is on chain ${actualChainId}, expected chain ${d.chainId}; sensitive RFQ actions are blocked.`,
    };
  }

  const expectedCoprocessor = options.coprocessorConfig ?? ZAMA_COPROCESSOR_CONFIG_BY_CHAIN[actualChainId];
  if (!expectedCoprocessor) {
    return {
      ...base,
      chainId: actualChainId,
      status: "invalid_deployment",
      reason: "coprocessor_config_mismatch",
      label: "Invalid deployment",
      message: `No trusted Zama FHEVM CoprocessorConfig is configured for chain ${actualChainId}; failing closed.`,
    };
  }

  let code: Hex | undefined;
  try {
    code = await publicClient.getCode({ address: rfqAddress });
  } catch (e) {
    return {
      ...base,
      status: "verification_unavailable",
      reason: "rpc_error",
      label: "Verification unavailable",
      message: `Could not fetch contract bytecode for ${rfqAddress} via RPC (failing closed): ${safeReason(e)}`,
    };
  }

  const byteCheck = verifyRfqRuntimeBytecode(code, {
    expectedStipend,
    expectedToken,
    ...(options.expectedOwner !== undefined ? { expectedOwner: options.expectedOwner } : {}),
    rfqAddress,
    chainId: actualChainId,
  });
  if (byteCheck.status !== "verified") return byteCheck;

  // Cross-check on-chain getters, Zama FHEVM ERC-7201 CoprocessorConfig storage slots, and constructor invariants.
  try {
    const [
      onChainStipend,
      onChainToken,
      onChainOwner,
      onChainMinQuotes,
      onChainNextRfqId,
      onChainOperator,
      aclSlot,
      coprocessorSlot,
      kmsSlot,
    ] = await Promise.all([
      publicClient.readContract({ address: rfqAddress, abi: stipendRfqAbi, functionName: "stipend" }),
      publicClient.readContract({ address: rfqAddress, abi: stipendRfqAbi, functionName: "token" }),
      publicClient.readContract({ address: rfqAddress, abi: stipendRfqAbi, functionName: "owner" }),
      publicClient.readContract({ address: rfqAddress, abi: stipendRfqAbi, functionName: "minQuotes" }),
      publicClient.readContract({ address: rfqAddress, abi: stipendRfqAbi, functionName: "nextRfqId" }),
      publicClient.readContract({ address: rfqAddress, abi: stipendRfqAbi, functionName: "operator" }),
      publicClient.getStorageAt({ address: rfqAddress, slot: ZAMA_COPROCESSOR_CONFIG_SLOTS.acl }),
      publicClient.getStorageAt({ address: rfqAddress, slot: ZAMA_COPROCESSOR_CONFIG_SLOTS.coprocessor }),
      publicClient.getStorageAt({ address: rfqAddress, slot: ZAMA_COPROCESSOR_CONFIG_SLOTS.kmsVerifier }),
    ]);

    if (
      !isAddressEqual(onChainStipend, byteCheck.embeddedStipend!) ||
      !isAddressEqual(onChainToken, byteCheck.embeddedToken!) ||
      !isAddressEqual(onChainOwner, byteCheck.embeddedOwner!)
    ) {
      return {
        ...byteCheck,
        status: "invalid_deployment",
        reason: "getter_mismatch",
        label: "Invalid deployment",
        message: `Contract getters at ${rfqAddress} disagreed with verified immutable slots.`,
      };
    }

    const actualAcl = parsePaddedStorageAddress(aclSlot);
    const actualCoprocessor = parsePaddedStorageAddress(coprocessorSlot);
    const actualKms = parsePaddedStorageAddress(kmsSlot);
    if (
      !actualAcl ||
      !actualCoprocessor ||
      !actualKms ||
      !isAddressEqual(actualAcl, expectedCoprocessor.acl) ||
      !isAddressEqual(actualCoprocessor, expectedCoprocessor.coprocessor) ||
      !isAddressEqual(actualKms, expectedCoprocessor.kmsVerifier)
    ) {
      return {
        ...byteCheck,
        status: "invalid_deployment",
        reason: "coprocessor_config_mismatch",
        label: "Invalid deployment",
        message: `Contract at ${rfqAddress} does not match the trusted Zama FHEVM CoprocessorConfig storage slots for chain ${actualChainId} (possible custom-constructor FHE hijacking).`,
      };
    }

    const minQuotesNum = Number(onChainMinQuotes);
    const nextRfqIdBig = BigInt(onChainNextRfqId);
    let invariantsValid = minQuotesNum >= 1 && minQuotesNum <= RFQ_MAX_SELLERS && nextRfqIdBig >= 1n;
    if (invariantsValid && !isAddressEqual(onChainOperator, zeroAddress)) {
      if (
        isAddressEqual(onChainOperator, byteCheck.embeddedOwner!) ||
        isAddressEqual(onChainOperator, rfqAddress) ||
        isAddressEqual(onChainOperator, byteCheck.embeddedStipend!) ||
        isAddressEqual(onChainOperator, byteCheck.embeddedToken!)
      ) {
        invariantsValid = false;
      } else {
        const opIsSeller = await publicClient.readContract({
          address: rfqAddress,
          abi: stipendRfqAbi,
          functionName: "approvedSeller",
          args: [onChainOperator],
        });
        if (opIsSeller) invariantsValid = false;
      }
    }
    if (!invariantsValid) {
      return {
        ...byteCheck,
        status: "invalid_deployment",
        reason: "invalid_storage_invariants",
        label: "Invalid deployment",
        message: `Contract at ${rfqAddress} violated StipendRFQ constructor-initialized storage invariants (minQuotes, nextRfqId, or operator role separation).`,
      };
    }
  } catch (e) {
    return {
      ...base,
      status: "verification_unavailable",
      reason: "rpc_error",
      label: "Verification unavailable",
      message: `Could not verify contract getters and Zama FHEVM storage slots for ${rfqAddress} via RPC (failing closed): ${safeReason(e)}`,
    };
  }

  return byteCheck;
}

/** Fail-closed guard throwing `StipendError("rfq_unverified_contract", ...)` unless runtime bytecode and FHEVM storage verification returns `"verified"`. */
export async function assertVerifiedStipendRfq(
  publicClient: PublicClient,
  rfqAddress: Address,
  options: {
    readonly deployment?: StipendDeployment;
    readonly expectedOwner?: Address;
    readonly coprocessorConfig?: ZamaCoprocessorConfig;
  } = {},
): Promise<RfqContractVerification> {
  const res = await verifyStipendRfqDeployment(publicClient, rfqAddress, options);
  if (res.status !== "verified") {
    throw new StipendError("rfq_unverified_contract", res.message, {
      retryable: res.status === "verification_unavailable",
    });
  }
  return res;
}

/** Lightweight summary of an active open RFQ bound to the current allowance & binding epoch (M-03). */
export interface ActiveRfqSummary {
  readonly rfqId: bigint;
  readonly quoteCount: number;
  readonly deadline: number;
  readonly boundAllowanceId: bigint;
  readonly boundEpoch: bigint;
}

/** Result of scanning ALL RFQs `1..(nextRfqId - 1)` to determine exact rebinding impact (never truncated to recent-N). */
export interface ActiveRfqScanResult {
  readonly totalRfqs: number;
  readonly scannedCount: number;
  readonly scanComplete: boolean;
  readonly activeRfqs: readonly ActiveRfqSummary[];
  readonly failedIds: readonly bigint[];
}

export type AllowanceBindKind = "first_bind" | "rebind_new_id" | "rebind_same_id";

export interface AllowanceRebindImpact {
  readonly kind: AllowanceBindKind;
  readonly currentAllowanceId: bigint;
  readonly currentBindingEpoch: bigint;
  readonly nextBindingEpoch: bigint;
  readonly targetAllowanceId: bigint | null;
  readonly affectedRfqs: readonly ActiveRfqSummary[];
  readonly affectedCount: number;
  readonly scanComplete: boolean;
  readonly sameIdBlockedByDefault: boolean;
  readonly requiresConfirmation: boolean;
  readonly consequences: readonly string[];
}

/**
 * Scans EVERY RFQ ID from `1` through `state.nextRfqId - 1` in bounded RPC batches (never relies on a truncated
 * recent-RFQ list!) to identify all currently open auctions bound to the active `(allowanceId, bindingEpoch)`
 * that will become stale if `bindAllowance()` is called.
 */
export async function scanActiveRfqsForRebind(
  publicClient: PublicClient,
  rfqAddress: Address,
  contractState?: RfqContractState,
  options: { readonly batchSize?: number } = {},
): Promise<ActiveRfqScanResult> {
  const state = contractState ?? (await getRfqContractState(publicClient, rfqAddress));
  const totalBig = state.nextRfqId > 1n ? state.nextRfqId - 1n : 0n;
  const totalRfqs = Number(totalBig);
  if (totalBig === 0n) {
    return { totalRfqs: 0, scannedCount: 0, scanComplete: true, activeRfqs: [], failedIds: [] };
  }
  const batchSize = Math.max(1, Math.min(50, options.batchSize ?? 20));
  const activeRfqs: ActiveRfqSummary[] = [];
  const failedIds: bigint[] = [];
  let scannedCount = 0;

  for (let start = 1n; start < state.nextRfqId; start += BigInt(batchSize)) {
    const ids: bigint[] = [];
    for (let id = start; id < state.nextRfqId && ids.length < batchSize; id++) ids.push(id);
    const settled = await Promise.allSettled(
      ids.map(async (id) => {
        const [basic, binding] = await Promise.all([
          publicClient.readContract({ address: rfqAddress, abi: stipendRfqAbi, functionName: "getRfq", args: [id] }),
          publicClient.readContract({ address: rfqAddress, abi: stipendRfqAbi, functionName: "getRfqBinding", args: [id] }),
        ]);
        return { id, basic, binding };
      }),
    );
    settled.forEach((res, idx) => {
      const id = ids[idx]!;
      if (res.status !== "fulfilled") {
        failedIds.push(id);
        return;
      }
      scannedCount++;
      const [statusRaw, , deadlineRaw, quoteCountRaw] = res.value.basic;
      const [boundAllowanceId, boundEpoch] = res.value.binding;
      if (
        Number(statusRaw) === RfqStatus.Open &&
        state.allowanceId > 0n &&
        boundAllowanceId === state.allowanceId &&
        boundEpoch === state.bindingEpoch
      ) {
        activeRfqs.push({
          rfqId: id,
          quoteCount: Number(quoteCountRaw),
          deadline: Number(deadlineRaw),
          boundAllowanceId,
          boundEpoch,
        });
      }
    });
  }

  return {
    totalRfqs,
    scannedCount,
    scanComplete: failedIds.length === 0,
    activeRfqs,
    failedIds,
  };
}

/**
 * Pure assessment of calling `bindAllowance` (either creating & binding a new allowance, binding a different
 * existing ID, or rebinding the currently bound allowance ID). Explains exact `bindingEpoch` invalidation
 * semantics without weakening any contract safeguard.
 */
export function assessAllowanceRebindImpact(params: {
  readonly currentAllowanceId: bigint;
  readonly currentBindingEpoch: bigint;
  /** `null` when creating and binding a brand-new allowance; otherwise the target existing allowance ID. */
  readonly targetAllowanceId: bigint | null;
  readonly activeRfqs: readonly ActiveRfqSummary[];
  readonly scanComplete: boolean;
}): AllowanceRebindImpact {
  const { currentAllowanceId, currentBindingEpoch, targetAllowanceId, activeRfqs, scanComplete } = params;
  const kind: AllowanceBindKind =
    currentAllowanceId === 0n
      ? "first_bind"
      : targetAllowanceId !== null && targetAllowanceId === currentAllowanceId
        ? "rebind_same_id"
        : "rebind_new_id";

  const nextBindingEpoch = currentBindingEpoch + 1n;
  const affectedCount = activeRfqs.length;
  const sameIdBlockedByDefault = kind === "rebind_same_id";
  const requiresConfirmation = kind !== "first_bind" || affectedCount > 0 || !scanComplete;

  const consequences: string[] = [];
  if (kind === "rebind_same_id") {
    consequences.push(
      `Allowance #${currentAllowanceId.toString()} is already bound. Calling bindAllowance with the same ID still increments bindingEpoch (${currentBindingEpoch.toString()} -> ${nextBindingEpoch.toString()}) and invalidates open RFQs.`,
    );
  } else if (kind === "rebind_new_id") {
    consequences.push(
      `Rebinding increments bindingEpoch (${currentBindingEpoch.toString()} -> ${nextBindingEpoch.toString()}).`,
    );
  }
  if (affectedCount > 0) {
    consequences.push(
      `${affectedCount} active open RFQ${affectedCount === 1 ? "" : "s"} will immediately become stale (AllowanceRebound) and existing quotes cannot settle under the new binding.`,
    );
    consequences.push("Affected open auctions will require cancellation and recreation under the new binding epoch.");
  } else if (kind !== "first_bind" || !scanComplete) {
    consequences.push(
      "Any active open RFQ under the previous binding epoch immediately becomes stale (AllowanceRebound); existing quotes cannot settle and affected auctions require cancellation and recreation.",
    );
  }
  // Independent check (NOT else-if!): partial RPC failures MUST ALWAYS emit an honest incomplete-scan warning even when affectedCount > 0!
  if (!scanComplete) {
    consequences.push(
      "Full RFQ scan did not complete due to RPC errors; additional open auctions beyond those listed may exist and become stale upon rebinding.",
    );
  }
  if (kind === "rebind_new_id") {
    consequences.push(
      `Previous allowance #${currentAllowanceId.toString()} may remain active on Stipend V3 — binding a new allowance does NOT automatically revoke the previous allowance or its token permissions.`,
    );
  } else if (kind === "rebind_same_id") {
    consequences.push(
      `Allowance #${currentAllowanceId.toString()} and any earlier unbound allowances remain active on Stipend V3 — rebinding does NOT automatically revoke existing allowances or token permissions.`,
    );
  }

  return {
    kind,
    currentAllowanceId,
    currentBindingEpoch,
    nextBindingEpoch,
    targetAllowanceId,
    affectedRfqs: activeRfqs,
    affectedCount,
    scanComplete,
    sameIdBlockedByDefault,
    requiresConfirmation,
    consequences,
  };
}

/** Reads the global configuration and state of a `StipendRFQ` deployment. */
export async function getRfqContractState(publicClient: PublicClient, rfqAddress: Address): Promise<RfqContractState> {
  const [stipend, token, owner, operator, allowanceId, bindingEpoch, minQuotes, operatorMaySecondPrice, nextRfqId] =
    await wrapRead("getRfqContractState", () =>
      Promise.all([
        publicClient.readContract({ address: rfqAddress, abi: stipendRfqAbi, functionName: "stipend" }),
        publicClient.readContract({ address: rfqAddress, abi: stipendRfqAbi, functionName: "token" }),
        publicClient.readContract({ address: rfqAddress, abi: stipendRfqAbi, functionName: "owner" }),
        publicClient.readContract({ address: rfqAddress, abi: stipendRfqAbi, functionName: "operator" }),
        publicClient.readContract({ address: rfqAddress, abi: stipendRfqAbi, functionName: "allowanceId" }),
        publicClient.readContract({ address: rfqAddress, abi: stipendRfqAbi, functionName: "bindingEpoch" }),
        publicClient.readContract({ address: rfqAddress, abi: stipendRfqAbi, functionName: "minQuotes" }),
        publicClient.readContract({ address: rfqAddress, abi: stipendRfqAbi, functionName: "operatorMaySecondPrice" }),
        publicClient.readContract({ address: rfqAddress, abi: stipendRfqAbi, functionName: "nextRfqId" }),
      ]),
    );

  return {
    rfqAddress,
    stipend,
    token,
    owner,
    operator,
    allowanceId,
    bindingEpoch,
    minQuotes: Number(minQuotes),
    operatorMaySecondPrice,
    nextRfqId,
  };
}

/** Reads one RFQ completely (public metadata, binding, policy, per-seller authorization, encrypted handles). */
export async function getRfqRecord(
  publicClient: PublicClient,
  rfqAddress: Address,
  rfqId: bigint,
  contractState?: RfqContractState,
): Promise<RfqPublicRecord> {
  if (rfqId <= 0n) throw new ConfigError("rfqId must be positive");
  const state = contractState ?? (await getRfqContractState(publicClient, rfqAddress));
  const [basic, policy, binding, enc] = await wrapRead(`getRfq(${rfqId})`, () =>
    Promise.all([
      publicClient.readContract({ address: rfqAddress, abi: stipendRfqAbi, functionName: "getRfq", args: [rfqId] }),
      publicClient.readContract({ address: rfqAddress, abi: stipendRfqAbi, functionName: "getRfqPolicy", args: [rfqId] }),
      publicClient.readContract({ address: rfqAddress, abi: stipendRfqAbi, functionName: "getRfqBinding", args: [rfqId] }),
      publicClient.readContract({ address: rfqAddress, abi: stipendRfqAbi, functionName: "getEncryptedRfq", args: [rfqId] }),
    ]),
  );

  const [statusRaw, pricingRaw, deadlineRaw, quoteCountRaw, specHash, sellers] = basic;
  const [minQuotesAtOpenRaw, orderRef] = policy;
  const [boundAllowanceId, boundEpoch, settleByRaw, sellerEpochs] = binding;
  const [quotes, received, isWinner, payouts] = enc;

  const authFlags = await wrapRead(`isSellerAuthorized(${rfqId})`, () =>
    Promise.all(
      sellers.map((_, i) =>
        publicClient.readContract({
          address: rfqAddress,
          abi: stipendRfqAbi,
          functionName: "isSellerAuthorized",
          args: [rfqId, BigInt(i)],
        }),
      ),
    ),
  );

  const sellerStates: RfqSellerPublicState[] = sellers.map((seller, index) => {
    const quoteHandle = (quotes[index] ?? ZERO_HANDLE) as Hex;
    return {
      index,
      seller,
      quoted: quoteHandle.toLowerCase() !== ZERO_HANDLE,
      authorized: authFlags[index] ?? false,
      epochAtOpen: sellerEpochs[index] ?? 0n,
      quoteHandle,
      winnerHandle: (isWinner[index] ?? ZERO_HANDLE) as Hex,
      payoutHandle: (payouts[index] ?? ZERO_HANDLE) as Hex,
    };
  });

  const minQuotesAtOpen = Number(minQuotesAtOpenRaw);
  const statusCode = Number(statusRaw) as RfqStatusCode;
  const pricingCode = Number(pricingRaw) as RfqPricingCode;

  return {
    rfqId,
    rfqAddress,
    status: statusCodeToName(statusCode),
    statusCode,
    pricing: pricingCodeToMode(pricingCode),
    pricingCode,
    deadline: Number(deadlineRaw),
    settleBy: Number(settleByRaw),
    quoteCount: Number(quoteCountRaw),
    minQuotesAtOpen,
    effectiveQuorum: Math.max(minQuotesAtOpen, state.minQuotes),
    specHash,
    orderRef,
    boundAllowanceId,
    boundEpoch,
    bindingCurrent: boundEpoch === state.bindingEpoch,
    sellers,
    sellerEpochs,
    sellerStates,
    handles: { quotes, received, isWinner, payouts },
  };
}

/** Lists RFQs on `rfqAddress`, newest first (bounded by `limit`, default 50, read in bounded RPC batches). */
export async function listRfqRecords(
  publicClient: PublicClient,
  rfqAddress: Address,
  options: { readonly limit?: number; readonly contractState?: RfqContractState } = {},
): Promise<RfqPublicRecord[]> {
  const state = options.contractState ?? (await getRfqContractState(publicClient, rfqAddress));
  const limit = Math.max(1, options.limit ?? 50);
  const ids: bigint[] = [];
  for (let id = state.nextRfqId - 1n; id >= 1n && ids.length < limit; id--) ids.push(id);
  const out: RfqPublicRecord[] = [];
  for (let i = 0; i < ids.length; i += LIST_BATCH_SIZE) {
    const batch = ids.slice(i, i + LIST_BATCH_SIZE);
    out.push(...(await Promise.all(batch.map((id) => getRfqRecord(publicClient, rfqAddress, id, state)))));
  }
  return out;
}

/** Pure lifecycle evaluation of an RFQ at `nowSeconds`, checking public deadlines, quorum, epochs, allowance & viewer overlap. */
export function assessRfqLifecycle(
  record: RfqPublicRecord,
  options: {
    readonly nowSeconds?: number;
    readonly allowance?: AllowanceInfo;
    readonly viewers?: readonly Address[];
    readonly operator?: Address;
    readonly escrowAllowedOnAllowlist?: boolean;
    readonly callerIsOwner?: boolean;
    readonly operatorMaySecondPrice?: boolean;
  } = {},
): RfqLifecycleAssessment {
  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (record.status === "none") {
    return { phase: "none", canQuote: false, canSettle: false, canCancel: false, blockingReasons: ["RFQ does not exist."] };
  }
  if (record.status === "settled") {
    return { phase: "settled", canQuote: false, canSettle: false, canCancel: false, blockingReasons: [] };
  }
  if (record.status === "cancelled") {
    return { phase: "cancelled", canQuote: false, canSettle: false, canCancel: false, blockingReasons: [] };
  }

  const reasons: string[] = [];
  if (!record.bindingCurrent) reasons.push("Allowance binding epoch changed after this RFQ opened (cancel and re-open).");
  if (now >= record.settleBy) reasons.push("Settlement window (settleBy) has expired (cancel only).");

  const revokedQuoting = record.sellerStates.filter((s) => s.quoted && !s.authorized);
  if (revokedQuoting.length > 0) {
    reasons.push("A seller that submitted a quote was later revoked (cancel and re-open without that seller).");
  }

  if (options.allowance) {
    const a = options.allowance;
    if (a.revoked) reasons.push("Bound Stipend allowance is revoked.");
    if (a.paused) reasons.push("Bound Stipend allowance is paused.");
    if (now >= a.expiry) reasons.push("Bound Stipend allowance has expired.");
    if (a.allowlistEnabled && options.escrowAllowedOnAllowlist === false) {
      reasons.push("Allowance merchant allowlist is enabled and excludes the RFQ escrow address.");
    }
    const effectivePeriodElapsed = a.periodElapsed || now - a.periodStart >= a.periodLength;
    if (!effectivePeriodElapsed && a.paymentsInPeriod >= a.maxPaymentsPerPeriod) {
      reasons.push("Allowance maxPaymentsPerPeriod reached for the current period.");
    }
  }

  if (options.viewers && options.viewers.length > 0) {
    const viewerSet = new Set(options.viewers.map((v) => v.toLowerCase()));
    if (options.operator && options.operator !== zeroAddress && viewerSet.has(options.operator.toLowerCase())) {
      reasons.push("RoleOverlap: operator is a current Stipend viewer (removeViewer to unblock).");
    }
    for (const s of record.sellers) {
      if (viewerSet.has(s.toLowerCase())) {
        reasons.push(`RoleOverlap: invited seller ${s} is a current Stipend viewer (removeViewer to unblock).`);
      }
    }
  }

  const beforeDeadline = now < record.deadline;
  const canQuote = beforeDeadline && record.bindingCurrent;

  if (!record.bindingCurrent) {
    return { phase: "blocked_stale_binding", canQuote: false, canSettle: false, canCancel: true, blockingReasons: reasons };
  }
  if (now >= record.settleBy) {
    return { phase: "expired_unsettleable", canQuote: false, canSettle: false, canCancel: true, blockingReasons: reasons };
  }
  if (beforeDeadline) {
    return { phase: "collecting_quotes", canQuote, canSettle: false, canCancel: true, blockingReasons: reasons };
  }

  if (record.quoteCount < record.effectiveQuorum) {
    reasons.push(`Quorum not met: ${record.quoteCount} of ${record.effectiveQuorum} required quotes.`);
    return { phase: "blocked_quorum", canQuote: false, canSettle: false, canCancel: true, blockingReasons: reasons };
  }
  if (revokedQuoting.length > 0) {
    return { phase: "blocked_revoked_seller", canQuote: false, canSettle: false, canCancel: true, blockingReasons: reasons };
  }
  if (reasons.some((r) => r.startsWith("RoleOverlap:"))) {
    return { phase: "blocked_role_overlap", canQuote: false, canSettle: false, canCancel: true, blockingReasons: reasons };
  }
  if (reasons.length > 0) {
    return { phase: "blocked_allowance_unusable", canQuote: false, canSettle: false, canCancel: true, blockingReasons: reasons };
  }
  if (record.pricing === "second_price" && options.callerIsOwner === false && options.operatorMaySecondPrice === false) {
    return {
      phase: "blocked_pricing_policy",
      canQuote: false,
      canSettle: false,
      canCancel: true,
      blockingReasons: [
        "PricingNotAllowed: owner has not enabled operatorMaySecondPrice; only the owner can settle this second-price RFQ.",
      ],
    };
  }
  return { phase: "ready_to_settle", canQuote: false, canSettle: true, canCancel: true, blockingReasons: [] };
}

/** Deploys a new owner-bound `StipendRFQ` contract from the connected wallet (`owner = walletClient.account`). */
export async function deployStipendRfq(options: {
  readonly publicClient: PublicClient;
  readonly walletClient: WalletClient;
  readonly operator?: Address;
  readonly deployment?: StipendDeployment;
  readonly gasPrice?: bigint;
  readonly receiptTimeoutMs?: number;
  readonly onSubmitted?: (txHash: Hex) => void;
}): Promise<RfqTxResult & { readonly rfqAddress: Address; readonly owner: Address; readonly operator: Address }> {
  const d = options.deployment ?? defaultDeployment;
  const account = accountOf(options.walletClient);
  const operator = options.operator ?? zeroAddress;
  if (operator !== zeroAddress && isAddressEqual(operator, account.address)) {
    throw new ConfigError("operator cannot equal the owner wallet address");
  }
  if (operator !== zeroAddress && (isAddressEqual(operator, d.stipend) || isAddressEqual(operator, d.token))) {
    throw new ConfigError("operator cannot be the Stipend or token contract address");
  }
  await assertExpectedChain(options.publicClient, d.chainId, options.walletClient);

  const data = encodeDeployData({
    abi: stipendRfqAbi,
    bytecode: stipendRfqBytecode,
    args: [d.stipend, operator],
  });

  let gas: bigint;
  try {
    gas = await options.publicClient.estimateGas({ account, data });
  } catch (e) {
    throw toRevertError(e, "deploy StipendRFQ");
  }

  let hash: Hex;
  try {
    hash = await options.walletClient.sendTransaction({
      account,
      chain: options.walletClient.chain ?? null,
      data,
      gas: (gas * 12n) / 10n,
      gasPrice: options.gasPrice ?? DEFAULT_GAS_PRICE,
    } as Parameters<WalletClient["sendTransaction"]>[0]);
  } catch (e) {
    throw toRevertError(e, "deploy StipendRFQ");
  }
  options.onSubmitted?.(hash);

  let receipt: TransactionReceipt;
  try {
    receipt = await options.publicClient.waitForTransactionReceipt({
      hash,
      timeout: options.receiptTimeoutMs ?? 180_000,
    });
  } catch (e) {
    throw new TransactionError("deploy StipendRFQ: sent, but receipt could not be read (it may still be mined)", {
      txHash: hash,
      cause: e,
    });
  }
  if (receipt.status !== "success" || !receipt.contractAddress) {
    throw new ContractRevertError("deploy StipendRFQ reverted on chain", { txHash: hash });
  }
  return {
    rfqAddress: receipt.contractAddress,
    owner: account.address,
    operator,
    txHash: hash,
    blockNumber: receipt.blockNumber,
  };
}

/** Pure static validation (runs BEFORE any RPC reads). */
function validateOpenParamsStatic(params: OpenRfqParams): {
  sellers: readonly Address[];
  deadline: number;
  settleBy: number;
  pricingCode: RfqPricingCode;
  orderRef: Hex;
} {
  const n = params.sellers.length;
  if (n < RFQ_MIN_SELLERS || n > RFQ_MAX_SELLERS) {
    throw new ConfigError(`sellers must contain ${RFQ_MIN_SELLERS} to ${RFQ_MAX_SELLERS} addresses (got ${n})`);
  }
  const seen = new Set<string>();
  for (const s of params.sellers) {
    if (s === zeroAddress) throw new ConfigError("seller address cannot be the zero address");
    const k = s.toLowerCase();
    if (seen.has(k)) throw new ConfigError(`duplicate seller address: ${s}`);
    seen.add(k);
  }
  if (!Number.isInteger(params.deadline) || params.deadline <= 0 || params.deadline >= MAX_UINT48) {
    throw new ConfigError("deadline must be a positive uint48 Unix timestamp in seconds");
  }
  const settleBy = params.settleBy ?? params.deadline + 3600;
  if (
    !Number.isInteger(settleBy) ||
    settleBy >= MAX_UINT48 ||
    settleBy <= params.deadline ||
    settleBy - params.deadline > RFQ_MAX_SETTLEMENT_WINDOW
  ) {
    throw new ConfigError(`settleBy must fit in uint48, be after deadline, and be within ${RFQ_MAX_SETTLEMENT_WINDOW} seconds of it`);
  }
  const pricingCode = pricingModeToCode(params.pricing);
  const orderRef = params.orderRef ?? zeroHash;
  if (!/^0x[0-9a-fA-F]{64}$/.test(params.specHash)) throw new ConfigError("specHash must be a 32-byte hex string");
  if (!/^0x[0-9a-fA-F]{64}$/.test(orderRef)) throw new ConfigError("orderRef must be a 32-byte hex string");
  return { sellers: params.sellers, deadline: params.deadline, settleBy, pricingCode, orderRef };
}

/** Shared open / settle / cancel helpers used symmetrically by both owner and operator clients. */
async function openRfqCall(
  w: Writer,
  rfqAddress: Address,
  params: OpenRfqParams,
  hooks: { onSubmitted?: (hash: Hex) => void } = {},
): Promise<OpenRfqResult> {
  const v = validateOpenParamsStatic(params);
  const chainNow = await readChainNowSeconds(w.publicClient);
  if (v.deadline <= chainNow) {
    throw new ConfigError("deadline must be after the latest chain block timestamp");
  }
  if (v.orderRef !== zeroHash) {
    const holder = await wrapRead("rfqOfOrder", () =>
      w.publicClient.readContract({
        address: rfqAddress,
        abi: stipendRfqAbi,
        functionName: "rfqOfOrder",
        args: [v.orderRef],
      }),
    );
    if (holder !== 0n) {
      throw new StipendError("rfq_duplicate_order", `orderRef is already held by RFQ #${holder}`);
    }
  }
  let r;
  try {
    r = await sendContract(
      w,
      {
        address: rfqAddress,
        abi: stipendRfqAbi,
        functionName: "openRfq",
        args: [v.sellers, v.deadline, v.settleBy, v.pricingCode, params.specHash, v.orderRef],
      },
      "openRfq",
      hooks,
    );
  } catch (e) {
    if (e instanceof ContractRevertError && e.errorName === "DuplicateOrder") {
      throw new StipendError("rfq_duplicate_order", "orderRef is already held by an open or settled RFQ", { cause: e });
    }
    throw e;
  }
  const ev = parseRfqReceiptEvents(r.receipt, rfqAddress).opened;
  if (!ev) throw new ContractRevertError("openRfq: no RfqOpened event in receipt", { txHash: r.hash });
  return {
    rfqId: ev.rfqId,
    allowanceId: ev.allowanceId,
    orderRef: ev.orderRef,
    pricing: ev.pricing,
    deadline: ev.deadline,
    settleBy: ev.settleBy,
    txHash: r.hash,
    blockNumber: r.receipt.blockNumber,
  };
}

async function settleRfqCall(
  w: Writer,
  rfqAddress: Address,
  rfqId: bigint,
  state: RfqContractState,
  caller: Address,
  hooks: { onSubmitted?: (hash: Hex) => void } = {},
): Promise<SettleRfqResult> {
  if (rfqId <= 0n) throw new ConfigError("rfqId must be positive");
  const record = await getRfqRecord(w.publicClient, rfqAddress, rfqId, state);
  // Check status BEFORE bindingEpoch so a cancelled or already-settled RFQ is never misclassified as stale-binding.
  if (record.status !== "open") {
    throw new ContractRevertError(`RFQ #${rfqId} is ${record.status}, not open`, { errorName: "NotOpen" });
  }
  if (!record.bindingCurrent) {
    throw new StipendError("rfq_stale_binding", `RFQ #${rfqId} has a stale allowance binding epoch and must be cancelled`);
  }
  const chainNow = await readChainNowSeconds(w.publicClient);
  if (chainNow >= record.settleBy) {
    throw new StipendError("rfq_expired", `RFQ #${rfqId} settlement window (settleBy) has passed; cancel it instead`);
  }
  if (record.pricing === "second_price" && !isAddressEqual(state.owner, caller) && !state.operatorMaySecondPrice) {
    throw new ContractRevertError("settle refused: second-price settlement requires owner opt-in", {
      errorName: "PricingNotAllowed",
    });
  }

  let r;
  try {
    r = await sendContract(
      w,
      { address: rfqAddress, abi: stipendRfqAbi, functionName: "settle", args: [rfqId] },
      "settle",
      hooks,
    );
  } catch (e) {
    if (e instanceof ContractRevertError) {
      if (e.errorName === "AllowanceRebound") {
        throw new StipendError("rfq_stale_binding", `RFQ #${rfqId} has a stale allowance binding epoch`, { cause: e });
      }
      if (e.errorName === "SettlementExpired") {
        throw new StipendError("rfq_expired", `RFQ #${rfqId} settlement window (settleBy) has passed`, { cause: e });
      }
    }
    throw e;
  }
  const summary = parseRfqReceiptEvents(r.receipt, rfqAddress, state.stipend);
  if (!summary.settled) throw new ContractRevertError("settle: no RfqSettled event in receipt", { txHash: r.hash });
  return {
    rfqId: summary.settled.rfqId,
    quoteCount: summary.settled.quoteCount,
    receivedHandle: summary.settled.received,
    stipendInvoiceId: summary.stipendPayment?.invoiceId,
    txHash: r.hash,
    blockNumber: r.receipt.blockNumber,
  };
}

async function cancelRfqCall(
  w: Writer,
  rfqAddress: Address,
  rfqId: bigint,
  hooks: { onSubmitted?: (hash: Hex) => void } = {},
): Promise<RfqTxResult> {
  if (rfqId <= 0n) throw new ConfigError("rfqId must be positive");
  const r = await sendContract(
    w,
    { address: rfqAddress, abi: stipendRfqAbi, functionName: "cancel", args: [rfqId] },
    "cancel",
    hooks,
  );
  return { txHash: r.hash, blockNumber: r.receipt.blockNumber };
}

// ---------------------------------------------------------------------------------------------------------------------
// Owner client
// ---------------------------------------------------------------------------------------------------------------------

export interface StipendRfqOwnerOptions extends StipendContext {
  readonly publicClient: PublicClient;
  readonly walletClient: WalletClient;
  readonly fhe: FheClient;
  readonly rfqAddress: Address;
}

export interface BoundAllowanceState {
  readonly allowance: AllowanceInfo;
  readonly tripwire: TripwireState;
  readonly viewers: readonly Address[];
  readonly escrowAllowedOnAllowlist: boolean;
}

export interface StipendRfqOwner {
  readonly address: Address;
  readonly rfqAddress: Address;
  readonly deployment: StipendDeployment;
  getState(): Promise<RfqContractState>;
  /** Verifies chain ID (RPC + wallet) and that this wallet is the immutable `owner` of `rfqAddress`. */
  assertIsOwner(): Promise<RfqContractState>;
  getRfq(rfqId: bigint): Promise<RfqPublicRecord>;
  listRfqs(limit?: number): Promise<RfqPublicRecord[]>;
  isSellerApproved(seller: Address): Promise<{ readonly approved: boolean; readonly epoch: bigint }>;
  getOrderHolder(orderRef: Hex): Promise<bigint>;
  getBoundAllowanceState(): Promise<BoundAllowanceState | null>;
  setOperator(operator: Address, hooks?: { onSubmitted?: (hash: Hex) => void }): Promise<RfqTxResult>;
  bindAllowance(
    allowanceId: bigint,
    hooks?: {
      readonly onSubmitted?: (hash: Hex) => void;
      /** Optional pre-sign guard: aborts cleanly with `rfq_stale_binding` if on-chain `bindingEpoch` shifted. */
      readonly expectedBindingEpoch?: bigint;
      /** Optional pre-sign guard: aborts cleanly with `rfq_stale_binding` if `allowanceId` is already bound. */
      readonly rejectSameId?: boolean;
    },
  ): Promise<RfqTxResult & { readonly bindingEpoch: bigint }>;
  setSellers(sellers: readonly Address[], approved: boolean, hooks?: { onSubmitted?: (hash: Hex) => void }): Promise<RfqTxResult>;
  setPolicy(
    policy: { readonly minQuotes: number; readonly operatorMaySecondPrice: boolean },
    hooks?: { onSubmitted?: (hash: Hex) => void },
  ): Promise<RfqTxResult>;
  openRfq(params: OpenRfqParams, hooks?: { onSubmitted?: (hash: Hex) => void }): Promise<OpenRfqResult>;
  settle(rfqId: bigint, hooks?: { onSubmitted?: (hash: Hex) => void }): Promise<SettleRfqResult>;
  cancel(rfqId: bigint, hooks?: { onSubmitted?: (hash: Hex) => void }): Promise<RfqTxResult>;
  /**
   * Releases an order reference held by a SETTLED RFQ. `expectedRfqId` MUST be fixed when the owner decrypted
   * `received == 0` (finding R2-M03) — never re-read `rfqOfOrder(orderRef)` right before calling this.
   */
  releaseOrder(orderRef: Hex, expectedRfqId: bigint, hooks?: { onSubmitted?: (hash: Hex) => void }): Promise<RfqTxResult>;
  recoverStrayBalance(hooks?: { onSubmitted?: (hash: Hex) => void }): Promise<RfqTxResult & { readonly recoveredHandle: Hex }>;
  /**
   * Owner-only decryption of a settled RFQ: decrypts `received` (TOKEN context) and winner flags (RFQ context).
   * Distinguishes auction winner from escrow funding and documents price-floor ambiguity (R2-L02 / R2-L03).
   */
  decryptSettledRfq(rfqId: bigint, options?: DecryptOptions): Promise<OwnerDecryptedRfqResult>;
}

export function createStipendRfqOwner(options: StipendRfqOwnerOptions): StipendRfqOwner {
  const d = options.deployment ?? defaultDeployment;
  const { publicClient, walletClient, fhe, rfqAddress } = options;
  const address = accountOf(walletClient).address;
  if (!isAddressEqual(address, fhe.account)) throw new ConfigError("fhe client is bound to another account");
  const w: Writer = {
    publicClient,
    walletClient,
    ...(options.gasPrice !== undefined ? { gasPrice: options.gasPrice } : {}),
    ...(options.receiptTimeoutMs !== undefined ? { receiptTimeoutMs: options.receiptTimeoutMs } : {}),
  };

  async function assertIsOwner(): Promise<RfqContractState> {
    await assertExpectedChain(publicClient, d.chainId, walletClient);
    await assertVerifiedStipendRfq(publicClient, rfqAddress, { deployment: d });
    const state = await getRfqContractState(publicClient, rfqAddress);
    if (!isAddressEqual(state.owner, address)) {
      throw new StipendError(
        "rfq_wrong_owner",
        `connected wallet ${address} is not the owner (${state.owner}) of StipendRFQ ${rfqAddress}; deploy your own StipendRFQ instance or switch wallets`,
      );
    }
    return state;
  }

  return {
    address,
    rfqAddress,
    deployment: d,
    getState: () => getRfqContractState(publicClient, rfqAddress),
    assertIsOwner,
    getRfq: (rfqId) => getRfqRecord(publicClient, rfqAddress, rfqId),
    listRfqs: (limit) => listRfqRecords(publicClient, rfqAddress, limit !== undefined ? { limit } : {}),

    async isSellerApproved(seller) {
      const [approved, epoch] = await wrapRead("isSellerApproved", () =>
        Promise.all([
          publicClient.readContract({ address: rfqAddress, abi: stipendRfqAbi, functionName: "approvedSeller", args: [seller] }),
          publicClient.readContract({ address: rfqAddress, abi: stipendRfqAbi, functionName: "sellerEpoch", args: [seller] }),
        ]),
      );
      return { approved, epoch };
    },

    getOrderHolder: (orderRef) =>
      wrapRead("rfqOfOrder", () =>
        publicClient.readContract({ address: rfqAddress, abi: stipendRfqAbi, functionName: "rfqOfOrder", args: [orderRef] }),
      ),

    async getBoundAllowanceState() {
      const state = await getRfqContractState(publicClient, rfqAddress);
      if (state.allowanceId === 0n) return null;
      const effectiveDep: StipendDeployment = { ...d, stipend: state.stipend, token: state.token };
      const [allowance, tripwire, viewers, escrowAllowedOnAllowlist] = await wrapRead("getBoundAllowanceState", () =>
        Promise.all([
          getAllowance(publicClient, effectiveDep, state.allowanceId),
          getTripwireState(publicClient, effectiveDep, state.allowanceId),
          publicClient.readContract({ address: state.stipend, abi: stipendAbi, functionName: "getViewers", args: [state.allowanceId] }),
          publicClient.readContract({
            address: state.stipend,
            abi: stipendAbi,
            functionName: "isMerchantAllowed",
            args: [state.allowanceId, rfqAddress],
          }),
        ]),
      );
      return { allowance, tripwire, viewers, escrowAllowedOnAllowlist };
    },

    async setOperator(operator, hooks = {}) {
      await assertIsOwner();
      const r = await sendContract(
        w,
        { address: rfqAddress, abi: stipendRfqAbi, functionName: "setOperator", args: [operator] },
        "setOperator",
        hooks,
      );
      return { txHash: r.hash, blockNumber: r.receipt.blockNumber };
    },

    async bindAllowance(allowanceId, hooks = {}) {
      if (allowanceId <= 0n) throw new ConfigError("allowanceId must be positive");
      const state = await assertIsOwner();
      if (hooks.expectedBindingEpoch !== undefined && state.bindingEpoch !== hooks.expectedBindingEpoch) {
        throw new StipendError(
          "rfq_stale_binding",
          `StipendRFQ bindingEpoch shifted on chain (expected ${hooks.expectedBindingEpoch}, found ${state.bindingEpoch}); re-verify active auctions before signing.`,
        );
      }
      if (hooks.rejectSameId && state.allowanceId !== 0n && state.allowanceId === allowanceId) {
        throw new StipendError(
          "rfq_stale_binding",
          `Allowance #${allowanceId} is already bound to this StipendRFQ contract; pass explicit informed confirmation before rebinding the same ID.`,
        );
      }
      const r = await sendContract(
        w,
        { address: rfqAddress, abi: stipendRfqAbi, functionName: "bindAllowance", args: [allowanceId] },
        "bindAllowance",
        hooks,
      );
      const ev = parseEventLogs({ abi: stipendRfqAbi, eventName: "AllowanceBound", logs: r.receipt.logs }).find((l) =>
        isAddressEqual(l.address, rfqAddress),
      );
      return {
        txHash: r.hash,
        blockNumber: r.receipt.blockNumber,
        bindingEpoch: ev?.args.bindingEpoch ?? (await getRfqContractState(publicClient, rfqAddress)).bindingEpoch,
      };
    },

    async setSellers(sellers, approved, hooks = {}) {
      if (sellers.length === 0) throw new ConfigError("sellers list must not be empty");
      await assertIsOwner();
      const r = await sendContract(
        w,
        { address: rfqAddress, abi: stipendRfqAbi, functionName: "setSellers", args: [sellers, approved] },
        "setSellers",
        hooks,
      );
      return { txHash: r.hash, blockNumber: r.receipt.blockNumber };
    },

    async setPolicy(policy, hooks = {}) {
      if (!Number.isInteger(policy.minQuotes) || policy.minQuotes < 1 || policy.minQuotes > RFQ_MAX_SELLERS) {
        throw new ConfigError(`minQuotes must be between 1 and ${RFQ_MAX_SELLERS}`);
      }
      await assertIsOwner();
      const r = await sendContract(
        w,
        {
          address: rfqAddress,
          abi: stipendRfqAbi,
          functionName: "setPolicy",
          args: [policy.minQuotes, policy.operatorMaySecondPrice],
        },
        "setPolicy",
        hooks,
      );
      return { txHash: r.hash, blockNumber: r.receipt.blockNumber };
    },

    async openRfq(params, hooks = {}) {
      validateOpenParamsStatic(params);
      await assertIsOwner();
      return openRfqCall(w, rfqAddress, params, hooks);
    },

    async settle(rfqId, hooks = {}) {
      if (rfqId <= 0n) throw new ConfigError("rfqId must be positive");
      const state = await assertIsOwner();
      return settleRfqCall(w, rfqAddress, rfqId, state, address, hooks);
    },

    async cancel(rfqId, hooks = {}) {
      if (rfqId <= 0n) throw new ConfigError("rfqId must be positive");
      await assertIsOwner();
      return cancelRfqCall(w, rfqAddress, rfqId, hooks);
    },

    async releaseOrder(orderRef, expectedRfqId, hooks = {}) {
      if (!/^0x[0-9a-fA-F]{64}$/.test(orderRef) || orderRef === zeroHash) {
        throw new ConfigError("orderRef must be a non-zero 32-byte hex string");
      }
      if (expectedRfqId <= 0n) throw new ConfigError("expectedRfqId must be positive");
      await assertIsOwner();
      const r = await sendContract(
        w,
        { address: rfqAddress, abi: stipendRfqAbi, functionName: "releaseOrder", args: [orderRef, expectedRfqId] },
        "releaseOrder",
        hooks,
      );
      return { txHash: r.hash, blockNumber: r.receipt.blockNumber };
    },

    async recoverStrayBalance(hooks = {}) {
      await assertIsOwner();
      const r = await sendContract(
        w,
        { address: rfqAddress, abi: stipendRfqAbi, functionName: "recoverStrayBalance", args: [] },
        "recoverStrayBalance",
        hooks,
      );
      const ev = parseEventLogs({ abi: stipendRfqAbi, eventName: "StrayBalanceRecovered", logs: r.receipt.logs }).find((l) =>
        isAddressEqual(l.address, rfqAddress),
      );
      return {
        txHash: r.hash,
        blockNumber: r.receipt.blockNumber,
        recoveredHandle: ev?.args.received ?? ZERO_HANDLE,
      };
    },

    async decryptSettledRfq(rfqId, decryptOpts) {
      if (rfqId <= 0n) throw new ConfigError("rfqId must be positive");
      const state = await assertIsOwner();
      const record = await getRfqRecord(publicClient, rfqAddress, rfqId, state);
      if (record.status !== "settled") {
        throw new StipendError("rfq_not_ready", `RFQ #${rfqId} is ${record.status}, not settled`);
      }
      const receivedHandle = record.handles.received;
      const quotingStates = record.sellerStates.filter((s) => s.quoted && s.winnerHandle.toLowerCase() !== ZERO_HANDLE);
      const items = [
        { handle: receivedHandle, contractAddress: state.token },
        ...quotingStates.map((s) => ({ handle: s.winnerHandle, contractAddress: rfqAddress })),
      ];
      const vals = await fhe.decryptUint64(items, decryptOpts);
      const escrowReceived = vals[0]!;
      const flagByIndex = new Map<number, boolean>();
      quotingStates.forEach((s, j) => flagByIndex.set(s.index, vals[j + 1] !== 0n));

      const winnerFlags = record.sellerStates.map((s) => ({
        seller: s.seller,
        quoted: s.quoted,
        isWinner: s.quoted ? (flagByIndex.get(s.index) ?? false) : null,
      }));
      const winnerIdx = winnerFlags.findIndex((f) => f.isWinner === true);
      const auctionWinner = winnerIdx >= 0 ? winnerFlags[winnerIdx]!.seller : null;
      const atPriceFloor = escrowReceived === RFQ_MIN_PRICE;
      const lastQuotingIndex = quotingStates.length > 0 ? quotingStates[quotingStates.length - 1]!.index : -1;

      let floorNote: string | null = null;
      if (atPriceFloor) {
        if (record.pricing === "second_price" && quotingStates.length >= 2 && winnerIdx === lastQuotingIndex) {
          floorNote =
            "Escrow received the 1-unit floor (0.000001). Because the last quoting seller won under second-price tie priority, every higher-priority rival quoted strictly more, pinning down p2 = 1 unit and winning quote = 0.";
        } else {
          floorNote =
            "Escrow received the 1-unit price floor (0.000001). By itself, this allows an original ranked quote of either 0 or 1 base unit.";
        }
      }

      return {
        rfqId,
        escrowReceived,
        escrowFunded: escrowReceived > 0n,
        atPriceFloor,
        winnerFlags,
        auctionWinner,
        floorNote,
      };
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Operator (AI agent) client — strictly NO decryption methods (operator has zero ACL grants)
// ---------------------------------------------------------------------------------------------------------------------

export interface StipendRfqOperatorOptions extends StipendContext {
  readonly publicClient: PublicClient;
  readonly walletClient: WalletClient;
  readonly rfqAddress: Address;
}

export interface StipendRfqOperator {
  readonly address: Address;
  readonly rfqAddress: Address;
  readonly deployment: StipendDeployment;
  getState(): Promise<RfqContractState>;
  /** Verifies chain ID (RPC + wallet) and that this wallet is the configured operator (or owner) of `rfqAddress`. */
  assertAuthorized(): Promise<RfqContractState>;
  getRfq(rfqId: bigint): Promise<RfqPublicRecord>;
  listRfqs(limit?: number): Promise<RfqPublicRecord[]>;
  getOrderHolder(orderRef: Hex): Promise<bigint>;
  /** Opens a new RFQ. Defaults to `first_price`; refuses `second_price` before sending unless owner opted in. */
  openRfq(params: OpenRfqParams, hooks?: { onSubmitted?: (hash: Hex) => void }): Promise<OpenRfqResult>;
  settle(rfqId: bigint, hooks?: { onSubmitted?: (hash: Hex) => void }): Promise<SettleRfqResult>;
  cancel(rfqId: bigint, hooks?: { onSubmitted?: (hash: Hex) => void }): Promise<RfqTxResult>;
}

export function createStipendRfqOperator(options: StipendRfqOperatorOptions): StipendRfqOperator {
  const d = options.deployment ?? defaultDeployment;
  const { publicClient, walletClient, rfqAddress } = options;
  const address = accountOf(walletClient).address;
  const w: Writer = {
    publicClient,
    walletClient,
    ...(options.gasPrice !== undefined ? { gasPrice: options.gasPrice } : {}),
    ...(options.receiptTimeoutMs !== undefined ? { receiptTimeoutMs: options.receiptTimeoutMs } : {}),
  };

  async function assertAuthorized(): Promise<RfqContractState> {
    await assertExpectedChain(publicClient, d.chainId, walletClient);
    await assertVerifiedStipendRfq(publicClient, rfqAddress, { deployment: d });
    const state = await getRfqContractState(publicClient, rfqAddress);
    const ok = isAddressEqual(state.operator, address) || isAddressEqual(state.owner, address);
    if (!ok) {
      throw new StipendError(
        "rfq_wrong_operator",
        `wallet ${address} is neither the operator (${state.operator}) nor the owner of StipendRFQ ${rfqAddress}`,
      );
    }
    return state;
  }

  return {
    address,
    rfqAddress,
    deployment: d,
    getState: () => getRfqContractState(publicClient, rfqAddress),
    assertAuthorized,
    getRfq: (rfqId) => getRfqRecord(publicClient, rfqAddress, rfqId),
    listRfqs: (limit) => listRfqRecords(publicClient, rfqAddress, limit !== undefined ? { limit } : {}),
    getOrderHolder: (orderRef) =>
      wrapRead("rfqOfOrder", () =>
        publicClient.readContract({ address: rfqAddress, abi: stipendRfqAbi, functionName: "rfqOfOrder", args: [orderRef] }),
      ),

    async openRfq(params, hooks = {}) {
      const v = validateOpenParamsStatic(params);
      const state = await assertAuthorized();
      if (v.pricingCode === RfqPricing.SecondPrice && !isAddressEqual(state.owner, address) && !state.operatorMaySecondPrice) {
        throw new ContractRevertError("openRfq refused: second-price auctions require owner opt-in (operatorMaySecondPrice)", {
          errorName: "PricingNotAllowed",
        });
      }
      return openRfqCall(w, rfqAddress, params, hooks);
    },

    async settle(rfqId, hooks = {}) {
      if (rfqId <= 0n) throw new ConfigError("rfqId must be positive");
      const state = await assertAuthorized();
      return settleRfqCall(w, rfqAddress, rfqId, state, address, hooks);
    },

    async cancel(rfqId, hooks = {}) {
      if (rfqId <= 0n) throw new ConfigError("rfqId must be positive");
      await assertAuthorized();
      return cancelRfqCall(w, rfqAddress, rfqId, hooks);
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Seller client — encrypts only its own quote; decrypts ONLY its own quote (RFQ context) and own payout (TOKEN context)
// ---------------------------------------------------------------------------------------------------------------------

export interface StipendRfqSellerOptions extends StipendContext {
  readonly publicClient: PublicClient;
  readonly walletClient: WalletClient;
  readonly fhe: FheClient;
  readonly rfqAddress: Address;
}

export interface StipendRfqSeller {
  readonly address: Address;
  readonly rfqAddress: Address;
  readonly deployment: StipendDeployment;
  getState(): Promise<RfqContractState>;
  getRfq(rfqId: bigint): Promise<RfqPublicRecord>;
  /** RFQs on `rfqAddress` where this wallet is in `sellers`, newest first. */
  listInvitedRfqs(limit?: number): Promise<RfqPublicRecord[]>;
  /**
   * Encrypts `amount` locally for `(rfqAddress, seller)` with a fresh Zama input proof and submits `submitQuote`.
   * Re-encrypting always produces a fresh handle (required by M-03 handle-reuse protection).
   */
  submitQuote(
    rfqId: bigint,
    amount: bigint,
    hooks?: {
      onEncrypting?: () => void;
      onSubmitted?: (hash: Hex) => void;
      /** Sends with exactly this account nonce (for callers that must tie a retry to an earlier attempt's nonce). */
      nonce?: number;
    },
  ): Promise<SubmitQuoteResult>;
  /** Decrypts ONLY this seller's own submitted quote (RFQ contract context). */
  decryptOwnQuote(rfqId: bigint, options?: DecryptOptions): Promise<bigint>;
  /**
   * Decrypts ONLY this seller's own payout (TOKEN context) after settlement, and returns an explicit
   * `deliveryAuthorized` flag (`payout > 0n`) plus honest inference disclosures.
   */
  verifyOwnPayout(rfqId: bigint, options?: DecryptOptions): Promise<SellerPayoutVerification>;
}

export function createStipendRfqSeller(options: StipendRfqSellerOptions): StipendRfqSeller {
  const d = options.deployment ?? defaultDeployment;
  const { publicClient, walletClient, fhe, rfqAddress } = options;
  const address = accountOf(walletClient).address;
  if (!isAddressEqual(address, fhe.account)) throw new ConfigError("fhe client is bound to another account");
  const w: Writer = {
    publicClient,
    walletClient,
    ...(options.gasPrice !== undefined ? { gasPrice: options.gasPrice } : {}),
    ...(options.receiptTimeoutMs !== undefined ? { receiptTimeoutMs: options.receiptTimeoutMs } : {}),
  };

  return {
    address,
    rfqAddress,
    deployment: d,
    getState: () => getRfqContractState(publicClient, rfqAddress),
    getRfq: (rfqId) => getRfqRecord(publicClient, rfqAddress, rfqId),

    async listInvitedRfqs(limit) {
      const all = await listRfqRecords(publicClient, rfqAddress, limit !== undefined ? { limit } : {});
      return all.filter((r) => r.sellers.some((s) => isAddressEqual(s, address)));
    },

    async submitQuote(rfqId, amount, hooks = {}) {
      if (rfqId <= 0n) throw new ConfigError("rfqId must be positive");
      if (amount < 0n || amount > 0xffff_ffff_ffff_ffffn) {
        throw new ConfigError("quote amount must fit in uint64 base units");
      }
      await assertExpectedChain(publicClient, d.chainId, walletClient);
      await assertVerifiedStipendRfq(publicClient, rfqAddress, { deployment: d });
      const state = await getRfqContractState(publicClient, rfqAddress);
      const record = await getRfqRecord(publicClient, rfqAddress, rfqId, state);
      if (record.status !== "open") {
        throw new ContractRevertError(`RFQ #${rfqId} is ${record.status}, not open`, { errorName: "NotOpen" });
      }
      if (!record.bindingCurrent) {
        throw new StipendError("rfq_stale_binding", `RFQ #${rfqId} binding is stale; quotes are no longer accepted`);
      }
      const chainNow = await readChainNowSeconds(publicClient);
      if (chainNow >= record.deadline) {
        throw new StipendError("rfq_expired", `RFQ #${rfqId} quote deadline has passed`);
      }
      const myState = record.sellerStates.find((s) => isAddressEqual(s.seller, address));
      if (!myState) {
        throw new StipendError("rfq_unauthorized_seller", `wallet ${address} is not an invited seller on RFQ #${rfqId}`);
      }
      if (!myState.authorized) {
        throw new StipendError(
          "rfq_unauthorized_seller",
          `seller ${address} is no longer authorized for RFQ #${rfqId} (approval epoch changed)`,
        );
      }

      hooks.onEncrypting?.();
      const { handles, inputProof } = await fhe.encryptUint64([amount], rfqAddress);
      const quoteHandle = handles[0];
      if (!quoteHandle || quoteHandle.toLowerCase() === ZERO_HANDLE) {
        throw new ConfigError("FHE encryption returned an empty or zero quote handle");
      }
      if (!inputProof || inputProof === "0x") {
        throw new ConfigError("encrypted quote requires a non-empty input proof");
      }
      let r;
      try {
        r = await sendContract(
          w,
          {
            address: rfqAddress,
            abi: stipendRfqAbi,
            functionName: "submitQuote",
            args: [rfqId, quoteHandle, inputProof],
          },
          "submitQuote",
          {
            ...(hooks.onSubmitted ? { onSubmitted: hooks.onSubmitted } : {}),
            ...(hooks.nonce !== undefined ? { nonce: hooks.nonce } : {}),
          },
        );
      } catch (e) {
        if (e instanceof ContractRevertError) {
          if (e.errorName === "QuoteHandleReused") {
            throw new StipendError(
              "rfq_quote_handle_reused",
              "ciphertext handle was already submitted; encrypt a fresh quote and retry",
              { cause: e },
            );
          }
          if (e.errorName === "DeadlinePassed") {
            throw new StipendError("rfq_expired", `RFQ #${rfqId} quote deadline has passed`, { cause: e });
          }
          if (e.errorName === "AllowanceRebound") {
            throw new StipendError("rfq_stale_binding", `RFQ #${rfqId} binding is stale; quotes are no longer accepted`, { cause: e });
          }
        }
        throw e;
      }
      const ev = parseRfqReceiptEvents(r.receipt, rfqAddress).quotesSubmitted.find((q) => isAddressEqual(q.seller, address));
      return {
        rfqId,
        seller: address,
        replaced: ev?.replaced ?? myState.quoted,
        quoteHandle,
        txHash: r.hash,
        blockNumber: r.receipt.blockNumber,
      };
    },

    async decryptOwnQuote(rfqId, decryptOpts) {
      if (rfqId <= 0n) throw new ConfigError("rfqId must be positive");
      await assertExpectedChain(publicClient, d.chainId, walletClient);
      await assertVerifiedStipendRfq(publicClient, rfqAddress, { deployment: d });
      const record = await getRfqRecord(publicClient, rfqAddress, rfqId);
      const myState = record.sellerStates.find((s) => isAddressEqual(s.seller, address));
      if (!myState) {
        throw new StipendError("rfq_unauthorized_seller", `wallet ${address} is not an invited seller on RFQ #${rfqId}`);
      }
      if (!myState.quoted) {
        throw new StipendError("rfq_not_ready", `seller ${address} has not submitted a quote on RFQ #${rfqId}`);
      }
      const [val] = await fhe.decryptUint64([{ handle: myState.quoteHandle, contractAddress: rfqAddress }], decryptOpts);
      return val!;
    },

    async verifyOwnPayout(rfqId, decryptOpts) {
      if (rfqId <= 0n) throw new ConfigError("rfqId must be positive");
      await assertExpectedChain(publicClient, d.chainId, walletClient);
      await assertVerifiedStipendRfq(publicClient, rfqAddress, { deployment: d });
      const state = await getRfqContractState(publicClient, rfqAddress);
      const record = await getRfqRecord(publicClient, rfqAddress, rfqId, state);
      if (record.status !== "settled") {
        throw new StipendError("rfq_not_ready", `RFQ #${rfqId} is ${record.status}, not settled`);
      }
      const myState = record.sellerStates.find((s) => isAddressEqual(s.seller, address));
      if (!myState) {
        throw new StipendError("rfq_unauthorized_seller", `wallet ${address} is not an invited seller on RFQ #${rfqId}`);
      }
      if (!myState.quoted || myState.payoutHandle.toLowerCase() === ZERO_HANDLE) {
        return {
          rfqId,
          seller: address,
          quoted: false,
          payoutHandle: ZERO_HANDLE,
          payout: 0n,
          deliveryAuthorized: false,
          atPriceFloor: false,
          disclosure: "You did not submit a quote for this RFQ. No transfer was sent; do not deliver.",
        };
      }
      const [payout] = await fhe.decryptUint64(
        [{ handle: myState.payoutHandle, contractAddress: state.token }],
        decryptOpts,
      );
      const deliveryAuthorized = payout! > 0n;
      const atPriceFloor = payout === RFQ_MIN_PRICE;

      let disclosure: string;
      if (!deliveryAuthorized) {
        disclosure =
          "Payout decrypted to 0. Do not deliver. A zero payout does not prove you lost: it can also mean the winning price exceeded the owner's encrypted cap, the tripwire locked the period, the owner's balance was short, or forwarding moved 0.";
      } else if (record.pricing === "second_price" && record.quoteCount >= 2) {
        disclosure = atPriceFloor
          ? "Positive payout confirmed at the 1-unit price floor (0.000001). Delivery authorized. Depending on your own quote and public tie order, this may pin down p2 = 1."
          : "Positive payout confirmed under second-price settlement (floored runner-up quote p2). Delivery authorized. With 2 quoting sellers, p2 belongs to the single known rival.";
      } else {
        disclosure = atPriceFloor
          ? "Positive payout confirmed at the 1-unit price floor (0.000001). Delivery authorized."
          : "Positive payout confirmed (your own quote). Delivery authorized. Earlier quoting sellers quoted strictly more; later quoting sellers quoted at least as much.";
      }

      return {
        rfqId,
        seller: address,
        quoted: true,
        payoutHandle: myState.payoutHandle,
        payout: payout!,
        deliveryAuthorized,
        atPriceFloor,
        disclosure,
      };
    },
  };
}
