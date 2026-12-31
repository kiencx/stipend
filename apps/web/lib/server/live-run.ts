/**
 * Live sealed auction for visitors (no wallet): the server acts as the buyer's AI operator on chain 97 and runs one real
 * StipendRFQ round against the three hosted demo providers: open → encrypted quotes → bidding closes → settle →
 * delivery of the signed report by the one supplier whose own decrypted payout is positive.
 *
 * Orchestration only; every side effect goes through injected deps so the state machine is unit-testable offline.
 *
 * Safety invariants:
 * - `advance(runId)` performs AT MOST ONE phase step under a per-run KV lease (SET NX PX 65 s, compare-and-delete
 *   release). Provider calls inside a step are capped at LIVE_RUN_STEP_BUDGET_MS so a step finishes and saves well
 *   inside the 60 s function limit; quote status is finally reconciled from the chain, not from HTTP answers.
 *   A second caller while the lease is held gets the current record back unchanged (`busy`).
 * - Run records are written only while this lease is held (compare-then-SET in one script), so a function that outlived
 *   its lease can never overwrite a newer record.
 * - Every transaction step (open / settle / cancel) writes a write-ahead marker with the operator's pending nonce BEFORE
 *   sending, and records the tx hash as soon as the wallet returns it. A retry first reconciles from chain (orderRef
 *   holder for open, RFQ status for settle/cancel, then the recorded receipt, then the nonce) and never sends again
 *   while an earlier attempt may still land. The contract adds a second wall: one orderRef can only hold one RFQ, and a
 *   settled RFQ cannot be settled again.
 * - Records hold public chain data and what the buyer receives. Never a key, a token, a raw IP or an error stack. The
 *   providers' secret per-RFQ bids are added (`sealedBids`) only once the RFQ is settled on chain, so anyone can check
 *   the FHE result; before that no price is stored or returned (`publicLiveRun` also strips them from every response).
 */
import "server-only";
import { createHmac, randomBytes } from "node:crypto";
import { createPublicClient, createWalletClient, isAddressEqual, TransactionReceiptNotFoundError, zeroHash } from "viem";
import type { Account, Address, Chain, Hex, PublicClient, Transport, WalletClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { after } from "next/server";
import {
  ConfigError,
  ContractRevertError,
  StipendError,
  bscTestnet,
  createStipendRfqOperator,
  hashRfqSpec,
  orderRefOf,
  stipendRfqAbi,
} from "@stipend-protocol/sdk";
import type { OpenRfqParams, OpenRfqResult, RfqPublicRecord, RfqTxResult, SettleRfqResult } from "@stipend-protocol/sdk";
import { ADDRESSES, CHAIN_ID, RPC_URL } from "../config";
import { canonicalizeDeliveryReport } from "../rfq/delivery-protocol";
import type { LiveRunAttestation } from "../rfq/verify-attestation";
import { AUCTIONS_PER_DAY, MAX_GAS_ATTEMPTS } from "../rfq/live-run-limits";
import type { StoredDeliveryRecord } from "../rfq/delivery-protocol";
import { RECORD_TTL_SECONDS, getDeliveryStore } from "./delivery-store";
import type { HostedProviderConfig } from "./demo-providers";
import { HOSTED_PROVIDERS, hostedBidKeyFingerprint, hostedBidPrices, hostedProfile, hostedProviderReady, providerAuthToken, providerTransport } from "./demo-providers";
import { providerPriceReady } from "./provider-prices";
import type { SealedBidRfq } from "./provider-prices";
import { providerPostResponse } from "./provider-routes";

// ---------------------------------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------------------------------

/** Longer than the advance route's maxDuration (60 s): the platform stops a function before its lease can expire. */
export const LIVE_RUN_LEASE_MS = 65_000;
/** Seconds between opening and the end of bidding: room for three quotes in turn on a cold function, plus a retry. */
export const LIVE_RUN_BIDDING_SECONDS = 150;
/**
 * Upper bound on the provider calls of one quoting or delivery step, well inside the 60 s function limit. Calls still
 * running then are left `pending` and retried by the next advance (the providers' journals make that idempotent);
 * the partial results are saved.
 */
export const LIVE_RUN_STEP_BUDGET_MS = 40_000;
/** Seconds after the bidding deadline in which the RFQ may be settled. */
export const LIVE_RUN_SETTLE_WINDOW_SECONDS = 3_600;
/** Runs keep as long as the delivery archive. */
export const LIVE_RUN_TTL_SECONDS = RECORD_TTL_SECONDS;
/** Below this no run is started: the operator could not pay for open and settle (about 0.00034 tBNB) with room to spare. */
export const OPERATOR_READY_WEI = 1_000_000_000_000_000n;
/** How long a sent transaction may stay unconfirmed before the run gives up on it (it is never re-sent). */
export const LIVE_RUN_TX_WAIT_MS = 180_000;
/** A run that is not finished after this long is marked failed so it no longer blocks new runs. */
export const LIVE_RUN_STALE_MS = 30 * 60_000;
/** Quote calls are retried only while this many seconds of bidding remain. */
const QUOTE_RETRY_MIN_SECONDS_LEFT = 30;
const MAX_QUOTE_ATTEMPTS = 2;
/**
 * Hosted suppliers quote one after another, and a step starts no further quote after this long. Each quote is seconds of
 * CPU (its zero-knowledge input proof), so three at once in one function ran into the 60 s limit; the killed function
 * then kept the suppliers' wallet leases (120 s) for most of the bidding time and the auction ended without quotes.
 */
const QUOTE_START_CUTOFF_MS = 10_000;
const MAX_DELIVERY_ATTEMPTS = 3;
const MAX_TX_SEND_ATTEMPTS = 3;
export { MAX_GAS_ATTEMPTS };
/** Upper bound on reading the receipts for the gas total inside one advance. */
const GAS_READ_BUDGET_MS = 10_000;
/** Phases in which the RFQ is settled on chain: the only ones whose records may carry the revealed bids. */
export const SETTLED_PHASES: ReadonlySet<LiveRunPhase> = new Set(["delivering", "done"]);
/** Longer than anything start() does (a few KV calls); its writes are also guarded by the lock (setIfHolder). */
const START_LOCK_MS = 45_000;
/** Starts allowed per client and day, as a multiple of its quota: a start that never opens an RFQ costs no quota. */
export const START_ATTEMPTS_PER_RUN = 3;
const QUOTA_TTL_SECONDS = 2 * 86_400;
const CHARGED = "-";
/** A step does not START a transaction after this much of its lease has gone: a send plus receipt must fit. */
const LIVE_RUN_SEND_CUTOFF_MS = 25_000;

const keysOf = (prefix: string) =>
  ({
    run: (id: string) => `${prefix}:run:v1:${id}`,
    lease: (id: string) => `${prefix}:lease:v1:${id}`,
    current: `${prefix}:current:v1`,
    startLock: `${prefix}:start-lock:v1`,
    quotaGlobal: (day: string) => `${prefix}:quota:v1:${day}`,
    quotaClient: (day: string, client: string) => `${prefix}:quota:v1:${day}:${client}`,
    attempts: (day: string, client: string) => `${prefix}:attempts:v1:${day}:${client}`,
    /** Who to charge once the run's RFQ is open. Kept out of the run record, which is public. */
    charge: (id: string) => `${prefix}:charge:v1:${id}`,
  }) as const;

/**
 * One market the state machine can run: an RFQ contract, its hosted suppliers and its limits. Each market has its own
 * storage keys and its own transaction wallet, and runs one auction at a time.
 */
export interface LiveRunMarket {
  readonly keyPrefix: string;
  readonly rfqAddress: Address;
  readonly providers: readonly HostedProviderConfig[];
  readonly biddingSeconds: number;
  /** Friends auctions only: people on phones, who may be reading a chat when it opens. */
  readonly friendsBiddingSeconds?: number;
  readonly perClientDailyLimit: number;
  readonly orderPrefix: string;
  specText(runId: string): string;
}

/** `providerId` of the visitor's own seat in a guest auction (never called as a provider). */
export const GUEST_SELLER_ID = "guest";
/** Seats of a friends auction are "guest-1", "guest-2", …: each is another visitor's throwaway wallet. */
export const isGuestSeat = (providerId: string) => providerId === GUEST_SELLER_ID || providerId.startsWith(`${GUEST_SELLER_ID}-`);
/** A guest run still being prepared, untouched for this long (longer than the lease), was left by its visitor. */
export const GUEST_ABANDONED_MS = 90_000;

/** The buyer's two transactions that give a guest its seat. */
export interface GuestSeatTxs {
  readonly approveTx: Hex | null;
  readonly fundTx: Hex | null;
}
const MAX_PREPARE_ATTEMPTS = 3;
/** The RFQ contract's MAX_SELLERS. */
export const MAX_FRIENDS = 3;
/** After preparing the guest, the RFQ is opened in the same advance only if this much of the step is left. */
const OPEN_AFTER_PREPARE_MS = 12_000;
/** A friend's seat is prepared in this advance only if this much of the step is left: each waits up to 25 s for receipts. */
const NEXT_SEAT_MS = 25_000;

// ---------------------------------------------------------------------------------------------------------------------
// Public record
// ---------------------------------------------------------------------------------------------------------------------

export type LiveRunPhase =
  /** Guest auctions only: the owner approves the visitor's throwaway wallet as a seller and sends it gas. */
  | "preparing"
  | "opening"
  | "quoting"
  | "waiting"
  | "settling"
  | "cancelling"
  | "delivering"
  | "done"
  | "failed"
  | "cancelled";

export const TERMINAL_PHASES: ReadonlySet<LiveRunPhase> = new Set(["done", "failed", "cancelled"]);

export type LiveRunOutcome =
  | "delivered"
  | "no_payout"
  /** Friends auctions: settled, and there is no hosted supplier to deliver anything. */
  | "settled"
  | "delivery_incomplete"
  | "insufficient_quotes"
  | "settle_refused"
  | "settle_window_expired"
  | "cancelled_on_chain";

/**
 * Why a run cancelled its RFQ: `insufficient_quotes`, `settle_window_expired`, or `settle_refused:<code>` (e.g.
 * `settle_refused:revert_payment_limit_reached`). Kept through the cancel step so outcome and copy stay truthful.
 */
export type LiveRunCancelReason = string;

export type LiveRunTxKind = "open" | "settle" | "cancel";

export interface LiveRunQuote {
  readonly providerId: string;
  readonly providerName: string;
  readonly seller: Address;
  status: "pending" | "submitted" | "error";
  txHash: Hex | null;
  httpStatus: number | null;
  error: string | null;
  attempts: number;
}

export interface LiveRunDelivery {
  readonly providerId: string;
  readonly providerName: string;
  readonly seller: Address;
  status: "pending" | "delivered" | "zero_payout" | "refused" | "error";
  httpStatus: number | null;
  /** Short code: the provider's refusal reason (`zero_payout`, `not_quoted`) or an error code. */
  reason: string | null;
  attempts: number;
}

export type { LiveRunAttestation };

export interface LiveRunReport {
  readonly providerId: string;
  readonly providerName: string;
  readonly seller: Address;
  readonly title: string;
  readonly summary: string;
  readonly findings: readonly string[];
  readonly reportHash: Hex;
  /** The seller's EIP-712 attestation from the buyer's delivery archive (null if the archive copy was not filed). */
  readonly signature: Hex | null;
  readonly verificationMode: string | null;
  readonly archived: boolean;
  /**
   * The public EIP-712 message the seller signed (from the buyer's delivery archive), so a browser can recompute the
   * typed data and recover the signer. Null when the archive copy was not filed. Optional: older records lack it.
   */
  readonly attestation?: LiveRunAttestation | null;
}

/** One provider's bid, published after settlement. Only providers whose quote is on chain are listed. */
export interface LiveRunSealedBid {
  readonly providerId: string;
  readonly providerName: string;
  /** Token base units (6 decimals), decimal string. */
  readonly price: string;
  readonly quoted: true;
}

export interface LiveRunSealedBids {
  readonly bids: readonly LiveRunSealedBid[];
  /** The quoted provider with the lowest bid (bids are pairwise distinct); null if nobody quoted. */
  readonly lowestBidder: string | null;
  readonly revealedAt: string;
}

export type LiveRunGasTxKind = "open" | "quote" | "settle" | "cancel";

export interface LiveRunGas {
  readonly txs: readonly { readonly kind: LiveRunGasTxKind; readonly providerId: string | null; readonly txHash: Hex; readonly gasUsed: string }[];
  /** Sum of `gasUsed`, decimal string. */
  readonly total: string;
}

/** The visitor's seat in a guest auction. Public chain data only: the server never receives the visitor's price. */
export interface LiveRunGuest {
  readonly seller: Address;
  approveTx: Hex | null;
  fundTx: Hex | null;
  prepareAttempts: number;
}

/** One seat of a friends auction. */
export interface LiveRunFriend extends LiveRunGuest {
  seated: boolean;
}

export interface LiveRun {
  readonly version: 1;
  readonly id: string;
  readonly createdAt: string;
  updatedAt: string;
  phase: LiveRunPhase;
  outcome: LiveRunOutcome | null;
  cancelReason: LiveRunCancelReason | null;
  readonly chainId: number;
  readonly rfqAddress: Address;
  readonly specText: string;
  readonly specHash: Hex;
  readonly orderRef: Hex;
  readonly pricing: "first_price";
  rfqId: string | null;
  deadline: number | null;
  settleBy: number | null;
  readonly sellers: readonly { readonly providerId: string; readonly providerName: string; readonly seller: Address }[];
  txs: { open: Hex | null; settle: Hex | null; cancel: Hex | null };
  /** Write-ahead marker of a transaction that may be in flight. Public data only (kind, time, operator nonce, hash). */
  pendingTx: { kind: LiveRunTxKind; startedAt: string; nonce: number | null; hash: Hex | null } | null;
  txAttempts: { open: number; settle: number; cancel: number };
  quotes: LiveRunQuote[];
  onChainQuoteCount: number | null;
  deliveries: LiveRunDelivery[];
  report: LiveRunReport | null;
  /** Latest block timestamp seen at the last advance (not persisted on no-op polls). */
  chainTime: number | null;
  /** Last transient problem (the run continues) or the reason it failed. */
  error: { code: string; message: string } | null;
  steps: number;
  /**
   * How the providers priced this run: `secret_per_rfq_v1` for runs created since prices became secret per RFQ. Older
   * records (fixed prices) lack it and never get bids revealed, since today's derivation would not match their quotes.
   */
  readonly bidPricing?: "secret_per_rfq_v1";
  /** Non-secret fingerprint of the price key when the run was created; a reveal needs the same key (else no bids). */
  readonly bidKeyFingerprint?: string | null;
  /** Why bids were not revealed after settlement, when they could not be: the price key changed or is unavailable. */
  bidsWithheld?: "key_changed" | "key_unavailable" | null;
  /** The providers' bids, set only after the RFQ settled on chain (never in earlier phases). Optional: older records. */
  sealedBids?: LiveRunSealedBids | null;
  /** Gas used by the run's transactions, read once after it finished. Optional: older records. */
  gas?: LiveRunGas | null;
  gasAttempts?: number;
  /** Set only for guest auctions. */
  readonly guest?: LiveRunGuest;
  /** Set only for friends auctions: every seller is a visitor, no hosted supplier takes part and no bid is published. */
  readonly friends?: LiveRunFriend[];
}

// ---------------------------------------------------------------------------------------------------------------------
// Dependencies
// ---------------------------------------------------------------------------------------------------------------------

/** The subset of Redis the live run uses (Upstash / Vercel KV REST in production, memory in dev and tests). */
export interface LiveRunKv {
  readonly backend: "kv_rest" | "memory";
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  /** SET key token NX PX ttl; the token on success, null when held. */
  acquire(key: string, ttlMs: number): Promise<string | null>;
  /** Deletes the lock only if `token` still holds it. */
  release(key: string, token: string): Promise<void>;
  /** Writes `key` only while `lockKey` is held by `token`. False when the lease was lost. */
  setIfHolder(lockKey: string, token: string, key: string, value: string, ttlSeconds: number): Promise<boolean>;
  /** INCR with an expiry set on first increment; returns the new value. */
  incr(key: string, ttlSeconds: number): Promise<number>;
}

export interface LiveRunOperator {
  readonly address: Address;
  getOrderHolder(orderRef: Hex): Promise<bigint>;
  getRfq(rfqId: bigint): Promise<RfqPublicRecord>;
  openRfq(params: OpenRfqParams, hooks?: { onSubmitted?: (hash: Hex) => void }): Promise<OpenRfqResult>;
  settle(rfqId: bigint, hooks?: { onSubmitted?: (hash: Hex) => void }): Promise<SettleRfqResult>;
  cancel(rfqId: bigint, hooks?: { onSubmitted?: (hash: Hex) => void }): Promise<RfqTxResult>;
}

export interface LiveRunChain {
  /** Latest block timestamp (seconds). */
  blockTimestamp(): Promise<number>;
  /** The operator's nonce including pooled transactions. */
  pendingNonce(): Promise<number>;
  receiptStatus(hash: Hex): Promise<"success" | "reverted" | "pending">;
  /** gasUsed from the transaction's receipt (throws when the receipt cannot be read). */
  gasUsed?(hash: Hex): Promise<bigint>;
  /** Hash of the RfqOpened transaction for `orderRef` (indexed), when the open landed but its hash was not saved. */
  findOpenTx?(orderRef: Hex, rfqId: bigint, createdAtSeconds: number): Promise<Hex | null>;
  /** Latest QuoteSubmitted tx per seller (lowercase address) for `rfqId`, to link quotes whose HTTP answer was lost. */
  findQuoteTxs?(rfqId: bigint, createdAtSeconds: number): Promise<Record<string, Hex>>;
}

export interface ProviderCallResult {
  readonly status: number;
  readonly body: unknown;
}

export interface LiveRunDeps {
  readonly kv: LiveRunKv;
  /** Defaults to MAIN_MARKET. */
  readonly market?: LiveRunMarket;
  /**
   * Guest auctions: approves `guest` as a seller and sends it gas, skipping what the chain shows is already done and
   * waiting for what an earlier attempt sent (`sent`) instead of sending it again. `onSent` stores each hash as soon as it
   * exists. Resolves once both are confirmed.
   */
  prepareGuest?(guest: Address, sent: GuestSeatTxs, onSent: (txs: GuestSeatTxs) => Promise<void>): Promise<void>;
  /** Lazily built: only transaction and RFQ-read steps touch the operator wallet. */
  operator(): LiveRunOperator;
  readonly chain: LiveRunChain;
  callProvider(providerId: string, path: "/quote" | "/deliver", body: Record<string, unknown>): Promise<ProviderCallResult>;
  findDelivery(rfqId: string, seller: Address): Promise<StoredDeliveryRecord | null>;
  /**
   * The providers' secret bids for one RFQ (base units), keyed by providerId. Called only after the RFQ settled on chain.
   * Optional: without it no bids are revealed.
   */
  bidPrices?(rfq: SealedBidRfq): ReadonlyMap<string, bigint>;
  /** Non-secret fingerprint of the current price key, or null when none is configured. */
  bidKeyFingerprint?(): string | null;
  /** Wall clock, ms. */
  now(): number;
  newRunId(): string;
  readonly dailyLimit: number;
  /** Salt for hashing client IPs (derived from an existing server secret; never stored or returned). */
  readonly clientSalt: string;
  /** Whether the operator wallet can pay for another run. Without it, runs are never paused for gas. */
  operatorHasGas?(): Promise<boolean>;
  /** Test seam: overrides LIVE_RUN_STEP_BUDGET_MS. */
  readonly stepBudgetMs?: number;
  /** Test seam: how many times `start` tries the start lock (250 ms apart). Default 8. */
  readonly startLockRetries?: number;
  /**
   * Keeps provider calls that outlived the step budget running after the response (Next's `after`). Their results are
   * not applied to the run; the next advance retries idempotently, and the provider journal then sees the finished
   * attempt instead of a killed one.
   */
  keepAlive?(work: Promise<unknown>): void;
}

// ---------------------------------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------------------------------

export class LiveRunLeaseLostError extends Error {
  constructor() {
    super("Live run lease was lost; refusing to write.");
    this.name = "LiveRunLeaseLostError";
  }
}

/** A failure whose public code is chosen by the thrower (e.g. the demo buyer has no gas left). */
export class LiveRunStepError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "LiveRunStepError";
  }
}

export const RUN_ID_PATTERN = /^[A-Za-z0-9_-]{8,32}$/;

const SAFE_CODE = /^[a-z0-9_]{1,48}$/;

function safeCode(v: unknown, fallback: string): string {
  return typeof v === "string" && SAFE_CODE.test(v) ? v : fallback;
}

/** Maps an exception to a short public code. Never returns a message, stack, URL or key. */
export function errorCode(e: unknown): string {
  if (e instanceof LiveRunLeaseLostError) return "lease_lost";
  if (e instanceof LiveRunStepError) return safeCode(e.code, "unexpected_error");
  if (e instanceof ContractRevertError) {
    const name = e.errorName && /^[A-Za-z0-9]{1,40}$/.test(e.errorName) ? e.errorName.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase() : null;
    return name ? `revert_${name}` : "contract_revert";
  }
  if (e instanceof StipendError) return safeCode(e.code, "stipend_error");
  return "unexpected_error";
}

const CODE_MESSAGES: Readonly<Record<string, string>> = {
  open_reverted: "The open transaction reverted on chain.",
  settle_reverted: "The settle transaction reverted on chain.",
  cancel_reverted: "The cancel transaction reverted on chain.",
  open_unconfirmed: "The open transaction was not confirmed in time; it was not re-sent.",
  settle_unconfirmed: "The settle transaction was not confirmed in time; it was not re-sent.",
  cancel_unconfirmed: "The cancel transaction was not confirmed in time; it was not re-sent.",
  guest_left: "The visitor left before the auction opened.",
  prepare_failed: "The guest wallet could not be approved and funded.",
  buyer_out_of_gas: "The demo buyer is out of testnet gas.",
  stalled: "The RFQ could not be opened within 30 minutes; the run was closed.",
  rfq_wrong_operator: "The server wallet is not this RFQ contract's operator.",
  rfq_expired: "The settlement window closed before the RFQ could be settled.",
  rfq_stale_binding: "The owner re-bound the allowance; this RFQ can no longer settle.",
  rfq_unverified_contract: "The RFQ contract could not be verified.",
  config: "The run's parameters were refused before sending.",
  tx_attempts_exhausted: "The transaction could not be sent after several attempts.",
  settle_unconfirmed_cancel: "The settle transaction was not confirmed; the RFQ is being cancelled instead.",
};

function publicError(code: string, terminal = false): { code: string; message: string } {
  return {
    code,
    message: CODE_MESSAGES[code] ?? (terminal ? "The run stopped at this step; nothing more will be sent." : "A step failed; the next poll retries it."),
  };
}

/** A refusal that only reflects a lagging RPC view of time: retry rather than give up. */
function isTransientRevert(e: unknown): boolean {
  return e instanceof ContractRevertError && e.errorName === "DeadlineNotReached";
}

/** Errors after which the same step cannot succeed by retrying. */
function isDefinitive(e: unknown): boolean {
  if (isTransientRevert(e)) return false;
  if (e instanceof ContractRevertError) return true;
  if (e instanceof ConfigError) return true;
  if (e instanceof StipendError) {
    return ["rfq_wrong_operator", "rfq_wrong_owner", "rfq_unverified_contract", "rfq_stale_binding", "rfq_expired", "wrong_chain"].includes(e.code);
  }
  return false;
}

export function outcomeOfCancel(reason: LiveRunCancelReason | null): LiveRunOutcome {
  if (reason === "settle_window_expired") return "settle_window_expired";
  if (reason?.startsWith("settle_refused:")) return "settle_refused";
  if (reason === "cancelled_on_chain") return "cancelled_on_chain";
  return "insufficient_quotes";
}

export function utcDay(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

export function nextUtcMidnight(nowMs: number): string {
  const d = new Date(nowMs);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)).toISOString();
}

/**
 * The network a quota is counted for: an IPv4 address as is, an IPv6 address by its /64 (one subscriber usually holds a
 * whole /64, so per-address counting would be trivial to evade). IPv4-mapped IPv6 counts as the IPv4 address.
 */
export function clientNetwork(raw: string): string {
  let ip = raw.trim().toLowerCase().replace(/^\[|\](:\d+)?$/g, "").replace(/%.*$/, "");
  if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(ip)) ip = ip.replace(/:\d+$/, ""); // IPv4 with a port
  if (!ip.includes(":")) return ip;
  const mapped = /^(?:0{0,4}:){0,5}(?:0{0,4}:)?ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip) ?? /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(ip);
  if (mapped) return mapped[1]!;
  if (/\d+\.\d+\.\d+\.\d+$/.test(ip)) ip = ip.replace(/:[^:]*$/, ":0:0"); // embedded IPv4 tail: not part of the /64
  const [head, tail] = ip.split("::", 2) as [string, string | undefined];
  const h = head ? head.split(":") : [];
  const t = tail !== undefined && tail ? tail.split(":") : [];
  const groups = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return ip; // not parseable: count as is
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":")}::/64`;
}

/** Salted one-way hash of the client's network (first `x-forwarded-for` hop). The raw IP is never stored or returned. */
export function clientKey(request: Request, salt: string): string {
  const fwd = request.headers.get("x-forwarded-for");
  const ip = (fwd?.split(",")[0]?.trim() || request.headers.get("x-real-ip") || "local").slice(0, 64);
  return createHmac("sha256", salt).update(`stipend-live-run-client:${clientNetwork(ip)}`).digest("hex").slice(0, 32);
}

export function liveRunSpecText(runId: string): string {
  return `Stipend live demo: synthetic market-intelligence report on BNB Chain stablecoin flows (run ${runId})`;
}

export const MAIN_MARKET: LiveRunMarket = {
  keyPrefix: "stipend:live",
  rfqAddress: ADDRESSES.rfq,
  providers: HOSTED_PROVIDERS,
  biddingSeconds: LIVE_RUN_BIDDING_SECONDS,
  perClientDailyLimit: AUCTIONS_PER_DAY,
  orderPrefix: "live-",
  specText: liveRunSpecText,
};

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function newRun(market: LiveRunMarket, id: string, nowMs: number, bidKeyFingerprint: string | null, guest: Address | null, friends: readonly Address[] | null): LiveRun {
  const specText = market.specText(id);
  const hosted = (friends ? [] : market.providers).map((p) => ({
    providerId: p.id,
    providerName: hostedProfile(p.id)?.name ?? p.id,
    seller: p.sellerAddress,
  }));
  // The guest is listed first: on equal bids the contract picks the earlier seller.
  const sellers = friends
    ? friends.map((seller, i) => ({ providerId: `${GUEST_SELLER_ID}-${i + 1}`, providerName: `Seller ${i + 1}`, seller }))
    : guest
      ? [{ providerId: GUEST_SELLER_ID, providerName: "You (guest seller)", seller: guest }, ...hosted]
      : hosted;
  return {
    version: 1,
    id,
    createdAt: iso(nowMs),
    updatedAt: iso(nowMs),
    phase: guest || friends ? "preparing" : "opening",
    outcome: null,
    cancelReason: null,
    chainId: CHAIN_ID,
    rfqAddress: market.rfqAddress,
    specText,
    specHash: hashRfqSpec(specText),
    orderRef: orderRefOf(`${market.orderPrefix}${id}`),
    pricing: "first_price",
    rfqId: null,
    deadline: null,
    settleBy: null,
    sellers,
    txs: { open: null, settle: null, cancel: null },
    pendingTx: null,
    txAttempts: { open: 0, settle: 0, cancel: 0 },
    quotes: sellers.map((s) => ({ ...s, status: "pending", txHash: null, httpStatus: null, error: null, attempts: 0 })),
    onChainQuoteCount: null,
    deliveries: hosted.map((s) => ({ ...s, status: "pending", httpStatus: null, reason: null, attempts: 0 })),
    report: null,
    chainTime: null,
    error: null,
    steps: 0,
    bidPricing: "secret_per_rfq_v1",
    bidKeyFingerprint,
    bidsWithheld: null,
    sealedBids: null,
    gas: null,
    gasAttempts: 0,
    ...(guest ? { guest: { seller: guest, approveTx: null, fundTx: null, prepareAttempts: 0 } } : {}),
    ...(friends ? { friends: friends.map((seller) => ({ seller, approveTx: null, fundTx: null, prepareAttempts: 0, seated: false })) } : {}),
  };
}

/**
 * The run as any API response may show it. The revealed bids are dropped unless the RFQ is settled on chain (defence in
 * depth: they are only ever set after settlement).
 */
export function publicLiveRun(run: LiveRun): LiveRun;
export function publicLiveRun(run: LiveRun | null): LiveRun | null;
export function publicLiveRun(run: LiveRun | null): LiveRun | null {
  if (!run) return null;
  if (SETTLED_PHASES.has(run.phase) || !("sealedBids" in run)) return run;
  const { sealedBids: _hidden, ...rest } = run;
  void _hidden;
  return rest;
}

/** The quoted provider with the lowest bid. */
export function lowestBidder(bids: readonly { readonly providerId: string; readonly price: string; readonly quoted: boolean }[]): string | null {
  let best: { id: string; price: bigint } | null = null;
  for (const b of bids) {
    if (!b.quoted) continue;
    const price = BigInt(b.price);
    if (!best || price < best.price) best = { id: b.providerId, price };
  }
  return best?.id ?? null;
}

/** True when a finished run (settled or cancelled) still lacks its gas total and may try to read it again. */
export function needsGas(run: LiveRun): boolean {
  return (run.phase === "done" || run.phase === "cancelled") && !run.gas && (run.gasAttempts ?? 0) < MAX_GAS_ATTEMPTS;
}

function parseRun(raw: string | null): LiveRun | null {
  if (!raw) return null;
  try {
    const r = JSON.parse(raw) as LiveRun;
    return r && typeof r === "object" && r.version === 1 && typeof r.id === "string" ? r : null;
  } catch {
    return null;
  }
}

export function isTerminal(run: LiveRun): boolean {
  return TERMINAL_PHASES.has(run.phase);
}

/**
 * Only a run that never managed to open is stale. Every later phase has a way to finish once polled: quoting ends at the
 * bidding deadline, waiting settles or cancels, settle/cancel/delivery have bounded attempts. Failing them instead
 * would leave an open RFQ on chain.
 */
function isStale(run: LiveRun, nowMs: number): boolean {
  return (run.phase === "opening" || run.phase === "preparing") && nowMs - Date.parse(run.createdAt) > LIVE_RUN_STALE_MS;
}

function isHash(v: unknown): v is Hex {
  return typeof v === "string" && /^0x[0-9a-fA-F]{64}$/.test(v);
}

function clip(v: unknown, max: number): string {
  return typeof v === "string" ? v.slice(0, max) : "";
}

// ---------------------------------------------------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------------------------------------------------

export interface LiveRunQuota {
  readonly usedToday: number;
  readonly dailyLimit: number;
  readonly yourRemaining: number;
  /** True when the client has none left only because too many of its starts never opened an auction. */
  readonly tooManyStarts: boolean;
  readonly resetsAt: string;
}

export type StartResult =
  | { readonly kind: "started" | "active"; readonly run: LiveRun }
  | { readonly kind: "quota_exhausted"; readonly scope: "global" | "client" | "starts"; readonly resetsAt: string; readonly quota: LiveRunQuota }
  | { readonly kind: "busy" };

export interface AdvanceResult {
  readonly run: LiveRun | null;
  /** True when another request holds this run's lease (nothing was done). */
  readonly busy: boolean;
}

export function createLiveRunService(deps: LiveRunDeps) {
  const { kv } = deps;
  const market = deps.market ?? MAIN_MARKET;
  const KEYS = keysOf(market.keyPrefix);
  /** When the current advance began working on a run (send cutoff). */
  const stepStartedAt = new WeakMap<LiveRun, number>();

  async function loadRun(id: string): Promise<LiveRun | null> {
    if (!RUN_ID_PATTERN.test(id)) return null;
    return parseRun(await kv.get(KEYS.run(id)));
  }

  async function quota(client: string): Promise<LiveRunQuota> {
    const nowMs = deps.now();
    const day = utcDay(nowMs);
    const [g, c, a] = await Promise.all([kv.get(KEYS.quotaGlobal(day)), kv.get(KEYS.quotaClient(day, client)), kv.get(KEYS.attempts(day, client))]);
    const usedToday = Number(g ?? 0) || 0;
    const usedByClient = Number(c ?? 0) || 0;
    const outOfAttempts = (Number(a ?? 0) || 0) >= START_ATTEMPTS_PER_RUN * market.perClientDailyLimit;
    const remaining = Math.max(0, Math.min(market.perClientDailyLimit - usedByClient, deps.dailyLimit - usedToday));
    return {
      usedToday,
      dailyLimit: deps.dailyLimit,
      yourRemaining: outOfAttempts ? 0 : remaining,
      tooManyStarts: outOfAttempts && remaining > 0,
      resetsAt: nextUtcMidnight(nowMs),
    };
  }

  /**
   * Counts a run against the daily limits, once its RFQ is open. Runs under the run's lease. Repeating it after a crash can
   * count a run twice, never zero times. No client on record: already counted when it started (runs from before this rule).
   */
  async function chargeQuota(run: LiveRun): Promise<void> {
    const client = await kv.get(KEYS.charge(run.id));
    if (!client || client === CHARGED) return;
    const day = utcDay(Date.parse(run.createdAt));
    await kv.incr(KEYS.quotaGlobal(day), QUOTA_TTL_SECONDS);
    await kv.incr(KEYS.quotaClient(day, client), QUOTA_TTL_SECONDS);
    await kv.set(KEYS.charge(run.id), CHARGED, QUOTA_TTL_SECONDS);
  }

  async function currentRun(): Promise<LiveRun | null> {
    const id = await kv.get(KEYS.current);
    return id ? loadRun(id) : null;
  }

  /** Closes a guest run whose visitor left before anything was opened. True when it no longer blocks a new run. */
  async function closeAbandonedGuest(runId: string): Promise<boolean> {
    const isAbandoned = (r: LiveRun) => r.phase === "preparing" && deps.now() - Date.parse(r.updatedAt) > GUEST_ABANDONED_MS;
    const seen = await loadRun(runId);
    if (!seen || !isAbandoned(seen)) return false;
    const leaseKey = KEYS.lease(runId);
    const token = await kv.acquire(leaseKey, LIVE_RUN_LEASE_MS);
    if (!token) return false;
    try {
      const run = await loadRun(runId);
      if (!run || !isAbandoned(run)) return false;
      fail(run, "guest_left");
      run.updatedAt = iso(deps.now());
      return await kv.setIfHolder(leaseKey, token, KEYS.run(run.id), JSON.stringify(run), LIVE_RUN_TTL_SECONDS);
    } finally {
      await kv.release(leaseKey, token);
    }
  }

  /**
   * `seat`: the visitor's throwaway wallet, for a guest auction, or two or three of them for a friends auction, where they
   * bid only against each other (the market must support it).
   */
  async function start(client: string, seat: Address | readonly Address[] | null = null): Promise<StartResult> {
    if (seat && !deps.prepareGuest) throw new Error("this market has no guest seat");
    const friends = typeof seat === "string" || seat === null ? null : seat;
    const guest = typeof seat === "string" ? seat : null;
    if (friends && (friends.length < 2 || friends.length > MAX_FRIENDS)) throw new Error("a friends auction has two or three sellers");
    let token: string | null = null;
    const tries = deps.startLockRetries ?? 8;
    for (let i = 0; i < tries && !token; i++) {
      token = await kv.acquire(KEYS.startLock, START_LOCK_MS);
      if (!token && i < tries - 1) await new Promise((r) => setTimeout(r, 250));
    }
    if (!token) return { kind: "busy" };
    try {
      const active = await currentRun();
      // A stale run is returned too: the watching page's next advance either closes it (nothing opened on chain) or
      // reconciles the RFQ it opened, so an opened RFQ is never orphaned by starting a new run.
      if (active && !isTerminal(active) && !(await closeAbandonedGuest(active.id))) return { kind: "active", run: active };

      const q = await quota(client);
      const nowMs = deps.now();
      const day = utcDay(nowMs);
      if (q.usedToday >= deps.dailyLimit) return { kind: "quota_exhausted", scope: "global", resetsAt: q.resetsAt, quota: q };
      if (q.yourRemaining <= 0) {
        return { kind: "quota_exhausted", scope: q.tooManyStarts ? "starts" : "client", resetsAt: q.resetsAt, quota: q };
      }
      let fingerprint: string | null = null;
      try {
        fingerprint = deps.bidKeyFingerprint?.() ?? null;
      } catch {
        fingerprint = null;
      }
      const run = newRun(market, deps.newRunId(), nowMs, fingerprint, guest, friends);
      // All writes only while we still hold the start lock: a start that outlived it cannot replace a newer run.
      if (!(await kv.setIfHolder(KEYS.startLock, token, KEYS.charge(run.id), client, QUOTA_TTL_SECONDS))) return { kind: "busy" };
      if (!(await kv.setIfHolder(KEYS.startLock, token, KEYS.run(run.id), JSON.stringify(run), LIVE_RUN_TTL_SECONDS))) return { kind: "busy" };
      if (!(await kv.setIfHolder(KEYS.startLock, token, KEYS.current, run.id, LIVE_RUN_TTL_SECONDS))) return { kind: "busy" };
      await kv.incr(KEYS.attempts(day, client), QUOTA_TTL_SECONDS);
      return { kind: "started", run };
    } finally {
      await kv.release(KEYS.startLock, token);
    }
  }

  async function advance(runId: string): Promise<AdvanceResult> {
    if (!RUN_ID_PATTERN.test(runId)) return { run: null, busy: false };
    const existing = await loadRun(runId);
    const gasWanted = (r: LiveRun) => Boolean(deps.chain.gasUsed) && needsGas(r);
    // No lease traffic for these (a finished run only comes back once or twice to read its gas total).
    if (!existing || (isTerminal(existing) && !gasWanted(existing))) return { run: existing, busy: false };
    const leaseKey = KEYS.lease(runId);
    const token = await kv.acquire(leaseKey, LIVE_RUN_LEASE_MS);
    if (!token) return { run: await loadRun(runId), busy: true };
    try {
      const run = await loadRun(runId);
      if (!run || (isTerminal(run) && !gasWanted(run))) return { run, busy: false };
      stepStartedAt.set(run, deps.now());
      const save = async (opts: { keepUpdatedAt?: boolean } = {}) => {
        if (!opts.keepUpdatedAt) run.updatedAt = iso(deps.now());
        const ok = await kv.setIfHolder(leaseKey, token, KEYS.run(run.id), JSON.stringify(run), LIVE_RUN_TTL_SECONDS);
        if (!ok) throw new LiveRunLeaseLostError();
      };
      if (isTerminal(run)) {
        // Finished earlier: only the gas total is still missing. Keep updatedAt (it marks when the run finished).
        await recordGas(run);
        await save({ keepUpdatedAt: true });
        return { run, busy: false };
      }
      try {
        const changed = await step(run, save);
        if (changed) {
          run.steps += 1;
          if (gasWanted(run) && deps.now() - (stepStartedAt.get(run) ?? deps.now()) < LIVE_RUN_STEP_BUDGET_MS / 2) {
            // Just finished with time to spare: read the gas total now (bounded), so the page has it at once.
            const finishedAt = iso(deps.now());
            await recordGas(run);
            run.updatedAt = finishedAt;
            await save({ keepUpdatedAt: true });
          } else {
            await save();
          }
        }
      } catch (e) {
        if (e instanceof LiveRunLeaseLostError) throw e;
        // A transient failure outside a transaction: keep the phase, report the code; the next poll retries.
        run.error = publicError(errorCode(e));
        await save();
      }
      return { run, busy: false };
    } finally {
      await kv.release(leaseKey, token);
    }
  }

  function fail(run: LiveRun, code: string): true {
    run.phase = "failed";
    run.error = publicError(code, true);
    return true;
  }

  /** One phase step. Returns true when the record changed and must be saved. */
  async function step(run: LiveRun, save: () => Promise<void>): Promise<boolean> {
    // Only a run that never opened is closed as stalled (an open tx in flight is left to txStep's own timeout).
    if (isStale(run, deps.now()) && !run.pendingTx?.hash) {
      // Before giving up, make sure the open did not land: if it did, reconcile it (stepOpen) instead of orphaning it.
      const holder = await deps.operator().getOrderHolder(run.orderRef);
      if (holder === 0n) return fail(run, "stalled");
      run.pendingTx = null;
    }
    switch (run.phase) {
      case "preparing":
        return stepPrepare(run, save);
      case "opening":
        return stepOpen(run, save);
      case "quoting":
        return stepQuote(run);
      case "waiting":
        return stepWait(run);
      case "settling":
        return stepSettle(run, save);
      case "cancelling":
        return stepCancel(run, save);
      case "delivering":
        return stepDeliver(run);
      default:
        return false;
    }
  }

  /** `{refused}`: the step cannot complete (refused before sending, reverted, unconfirmed, or out of attempts). */
  type TxOutcome = "landed" | "waiting" | { readonly refused: string };

  /**
   * Runs a transaction step exactly once across retries.
   * `landed` reads the chain and reports whether the step's effect is already there (then nothing is sent).
   * `{refused}`: the step was refused before anything was sent and retrying cannot help; the caller decides what next.
   */
  async function txStep<T extends { txHash: Hex }>(
    run: LiveRun,
    kind: LiveRunTxKind,
    save: () => Promise<void>,
    landed: () => Promise<boolean>,
    send: (hooks: { onSubmitted: (hash: Hex) => void }) => Promise<T>,
    onSent: (result: T) => void | Promise<void>,
  ): Promise<TxOutcome> {
    if (await landed()) {
      if (run.pendingTx?.kind === kind && run.pendingTx.hash) run.txs[kind] = run.pendingTx.hash;
      run.pendingTx = null;
      return "landed";
    }
    const pending = run.pendingTx?.kind === kind ? run.pendingTx : null;
    if (pending) {
      const age = deps.now() - Date.parse(pending.startedAt);
      if (pending.hash) {
        const status = await deps.chain.receiptStatus(pending.hash);
        if (status === "reverted") {
          run.pendingTx = null;
          return { refused: `${kind}_reverted` };
        }
        // Mined but not yet visible in reads (RPC lag), or still in the pool: wait, never re-send.
        if (age < LIVE_RUN_TX_WAIT_MS) return "waiting";
        return { refused: `${kind}_unconfirmed` };
      }
      // A write-ahead marker without a hash: the previous attempt stopped between marking and the wallet's answer.
      const nonceNow = await deps.chain.pendingNonce();
      if (pending.nonce === null || nonceNow !== pending.nonce) {
        // Something was broadcast from the operator wallet since: it may be our transaction. Wait for it to land.
        if (age < LIVE_RUN_TX_WAIT_MS) return "waiting";
        return { refused: `${kind}_unconfirmed` };
      }
      // Nonce unchanged: nothing was broadcast. Safe to send.
      run.pendingTx = null;
    }

    if (run.txAttempts[kind] >= MAX_TX_SEND_ATTEMPTS) return { refused: "tx_attempts_exhausted" };
    // Never start a send late in a step: the send and its receipt must fit inside this function and its lease.
    const startedAt = stepStartedAt.get(run) ?? deps.now();
    if (deps.now() - startedAt > LIVE_RUN_SEND_CUTOFF_MS) return "waiting";
    run.txAttempts[kind] += 1;
    const nonce = await deps.chain.pendingNonce().catch(() => null);
    run.pendingTx = { kind, startedAt: iso(deps.now()), nonce, hash: null };
    await save(); // write-ahead: must be durable before anything is sent

    let hashSave: Promise<void> | undefined;
    try {
      const result = await send({
        onSubmitted: (hash) => {
          if (run.pendingTx) run.pendingTx.hash = hash;
          run.txs[kind] = hash;
          hashSave = save().catch(() => undefined);
        },
      });
      await hashSave;
      run.txs[kind] = result.txHash;
      run.pendingTx = null;
      run.error = null;
      await onSent(result);
      return "landed";
    } catch (e) {
      await hashSave;
      if (e instanceof LiveRunLeaseLostError) throw e;
      const sent = Boolean(run.pendingTx?.hash);
      if (!sent && e instanceof StipendError && e.code === "rfq_duplicate_order") {
        // Already opened by an earlier attempt: the next advance reconciles through the orderRef holder.
        run.pendingTx = null;
        return "waiting";
      }
      if (e instanceof ContractRevertError && e.txHash) {
        run.pendingTx = null;
        // A mined revert may be a competing duplicate (DuplicateOrder / NotOpen) after the effect already landed.
        if (await landed().catch(() => false)) {
          run.txs[kind] = null; // our tx reverted; the effect came from another one (open: recovered from its log)
          return "landed";
        }
        return { refused: `${kind}_reverted` };
      }
      // An RPC node that has not seen the guest's approval yet: nothing was sent, and the send attempts bound the retries.
      const approvalLag = !sent && kind === "open" && Boolean(run.guest ?? run.friends) && e instanceof ContractRevertError && e.errorName === "SellerNotApproved";
      if (approvalLag) run.pendingTx = null;
      if (!sent && !approvalLag && isDefinitive(e)) {
        // Refused before broadcast (simulation revert or SDK pre-check): nothing was sent.
        run.pendingTx = null;
        return { refused: errorCode(e) };
      }
      // Otherwise transient. If the wallet never returned a hash, the write-ahead marker stays and the next advance
      // compares the operator nonce to decide whether anything was broadcast; if it did, the receipt decides.
      if (!sent && isTransientRevert(e)) run.pendingTx = null; // e.g. DeadlineNotReached from a lagging RPC: not sent
      run.error = publicError(errorCode(e));
      return "waiting";
    }
  }

  async function stepPrepare(run: LiveRun, save: () => Promise<void>): Promise<boolean> {
    const elapsed = () => deps.now() - (stepStartedAt.get(run) ?? deps.now());
    const seats: (LiveRunGuest & { seated?: boolean })[] = run.friends ?? (run.guest ? [run.guest] : []);
    if (seats.length === 0 || !deps.prepareGuest) return fail(run, "prepare_failed");
    for (const seat of seats) {
      if (seat.seated) continue;
      if (elapsed() > NEXT_SEAT_MS) return true; // the next advance goes on with this seat
      if (seat.prepareAttempts >= MAX_PREPARE_ATTEMPTS) return fail(run, run.error?.code === "buyer_out_of_gas" ? "buyer_out_of_gas" : "prepare_failed");
      seat.prepareAttempts += 1;
      await save(); // counted before anything is sent, so a killed function cannot retry without limit
      // Throws on a transient failure: the next advance retries.
      await deps.prepareGuest(seat.seller, { approveTx: seat.approveTx, fundTx: seat.fundTx }, async (txs) => {
        seat.approveTx = txs.approveTx;
        seat.fundTx = txs.fundTx;
        await save();
      });
      if (run.friends) {
        seat.seated = true;
        await chargeQuota(run); // paid for a seat: it counts, whether or not the auction opens
      }
    }
    run.error = null;
    run.phase = "opening";
    // Open at once when time allows, so the visitor does not wait for another poll.
    if (elapsed() > OPEN_AFTER_PREPARE_MS) return true;
    await save();
    return stepOpen(run, save);
  }

  async function stepOpen(run: LiveRun, save: () => Promise<void>): Promise<boolean> {
    const op = deps.operator();
    let holder = 0n;
    const r = await txStep(
      run,
      "open",
      save,
      async () => {
        holder = await op.getOrderHolder(run.orderRef);
        return holder > 0n;
      },
      (hooks) => {
        const nowSec = Math.floor(deps.now() / 1000);
        const deadline = nowSec + ((run.friends && market.friendsBiddingSeconds) || market.biddingSeconds);
        run.deadline = deadline;
        run.settleBy = deadline + LIVE_RUN_SETTLE_WINDOW_SECONDS;
        return op.openRfq(
          {
            sellers: run.sellers.map((s) => s.seller),
            deadline,
            settleBy: run.settleBy,
            pricing: "first_price",
            specHash: run.specHash,
            orderRef: run.orderRef,
          },
          hooks,
        );
      },
      (result) => {
        run.rfqId = result.rfqId.toString();
        run.deadline = result.deadline;
        run.settleBy = result.settleBy;
      },
    );
    if (typeof r === "object") {
      if (r.refused === "open_unconfirmed") await chargeQuota(run); // it was sent and may still open
      return fail(run, r.refused);
    }
    if (r === "landed") {
      if (!run.rfqId) {
        // Reconciled from chain: take the RFQ the orderRef points to and its real timing.
        const rfq = await op.getRfq(holder);
        if (rfq.specHash.toLowerCase() !== run.specHash.toLowerCase()) return fail(run, "order_mismatch");
        run.rfqId = holder.toString();
        run.deadline = rfq.deadline;
        run.settleBy = rfq.settleBy;
      }
      if (!run.txs.open && deps.chain.findOpenTx) {
        // The open landed but its hash was never saved: recover it from the RfqOpened log (orderRef is indexed).
        run.txs.open = await deps.chain
          .findOpenTx(run.orderRef, BigInt(run.rfqId), Math.floor(Date.parse(run.createdAt) / 1000))
          .catch(() => null);
      }
      await chargeQuota(run); // throws on a storage error: the next advance finds the RFQ open and counts it then
      run.error = null;
      run.phase = "quoting";
    }
    return true;
  }

  /**
   * Calls `fn` for each item (at once; `fn` may queue them), but returns after `budgetMs` at the latest. Results of calls that finish
   * later are dropped (the item keeps its previous state and is retried; provider journals make that idempotent).
   */
  async function withinBudget<I>(items: readonly I[], fn: (item: I) => Promise<(() => void) | void>): Promise<void> {
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const budget = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, deps.stepBudgetMs ?? LIVE_RUN_STEP_BUDGET_MS);
    });
    const all = Promise.allSettled(
      items.map(async (item) => {
        const apply = await fn(item);
        if (!closed && apply) apply();
      }),
    );
    const finished = await Promise.race([all.then(() => true), budget.then(() => false)]);
    closed = true;
    clearTimeout(timer);
    if (!finished) deps.keepAlive?.(all);
  }

  async function stepQuote(run: LiveRun): Promise<boolean> {
    const nowSec = Math.floor(deps.now() / 1000);
    const secondsLeft = (run.deadline ?? 0) - nowSec;
    if (secondsLeft <= 0) {
      // Bidding closed. Whatever was not recorded here is reconciled from chain in `waiting`.
      run.phase = "waiting";
      return true;
    }
    const hosted = run.quotes.filter((q) => !isGuestSeat(q.providerId)); // guests bid from their own browsers
    const todo = hosted.filter(
      (q) =>
        q.status === "pending" ||
        (q.status === "error" && q.attempts < MAX_QUOTE_ATTEMPTS && secondsLeft > QUOTE_RETRY_MIN_SECONDS_LEFT && isRetryableStatus(q.httpStatus)),
    );
    todo.sort((a, b) => a.attempts - b.attempts); // a supplier that hangs cannot keep the others from their turn
    const startedAt = deps.now();
    let over = false;
    let turn: Promise<unknown> = Promise.resolve();
    const quote = async (q: (typeof todo)[number]): Promise<(() => void) | void> => {
      if (over || deps.now() - startedAt > QUOTE_START_CUTOFF_MS) return; // still open: the next advance asks it
      q.attempts += 1;
      let res: ProviderCallResult;
      try {
        res = await deps.callProvider(q.providerId, "/quote", {
          rfqId: run.rfqId,
          rfqAddress: run.rfqAddress,
          chainId: run.chainId,
          specHash: run.specHash,
          serviceDescription: run.specText,
        });
      } catch {
        return () => {
          q.status = "error";
          q.httpStatus = null;
          q.error = "provider_call_failed";
        };
      }
      const body = (res.body ?? {}) as Record<string, unknown>;
      return () => {
        q.httpStatus = res.status;
        if (res.status === 200 && body.submitted === true) {
          q.status = "submitted";
          q.txHash = isHash(body.txHash) ? body.txHash : null;
          q.error = null;
        } else if (res.status === 409 && body.error === "provider_busy") {
          // The supplier's wallet is quoting elsewhere (one lease per wallet): ask again, without using up an attempt.
          q.status = "pending";
          q.error = null;
          q.attempts -= 1;
        } else {
          q.status = "error";
          q.error = safeCode(body.error, `http_${res.status}`);
          if (isHash(body.txHash)) q.txHash = body.txHash;
        }
      };
    };
    await withinBudget(todo, (q) => {
      const mine = turn.then(() => quote(q));
      turn = mine.catch(() => undefined);
      return mine;
    });
    over = true;
    const leftAfter = (run.deadline ?? 0) - Math.floor(deps.now() / 1000);
    const moreToTry = hosted.some(
      (q) =>
        (q.status === "pending" && leftAfter > 0) ||
        (q.status === "error" && q.attempts < MAX_QUOTE_ATTEMPTS && leftAfter > QUOTE_RETRY_MIN_SECONDS_LEFT && isRetryableStatus(q.httpStatus)),
    );
    if (!moreToTry) run.phase = "waiting";
    return true;
  }

  /** The chain is the source of truth for who quoted: a quote may land even if its HTTP call timed out here. */
  function reconcileQuotes(run: LiveRun, rfq: RfqPublicRecord): void {
    run.onChainQuoteCount = rfq.quoteCount;
    for (const q of run.quotes) {
      const s = rfq.sellerStates.find((x) => isAddressEqual(x.seller, q.seller));
      if (!s) continue;
      if (s.quoted) {
        q.status = "submitted";
        q.error = null;
      } else {
        // Keep a provider's own refusal code; anything else (timeout, call failure, "submitted" that never landed) is
        // simply "no quote on chain".
        q.error = q.status === "error" && q.error && q.error !== "provider_call_failed" ? q.error : "no_quote_on_chain";
        q.status = "error";
      }
    }
  }

  /** Links quotes that landed on chain but whose tx hash never came back over HTTP (budget cut, kill, provider_busy). */
  async function fillQuoteTxs(run: LiveRun): Promise<void> {
    if (!deps.chain.findQuoteTxs || !run.quotes.some((q) => q.status === "submitted" && !q.txHash)) return;
    const found = await deps.chain
      .findQuoteTxs(BigInt(run.rfqId!), Math.floor(Date.parse(run.createdAt) / 1000))
      .catch(() => ({}) as Record<string, Hex>);
    for (const q of run.quotes) {
      if (q.status === "submitted" && !q.txHash) q.txHash = found[q.seller.toLowerCase()] ?? null;
    }
  }

  async function stepWait(run: LiveRun): Promise<boolean> {
    const chainNow = await deps.chain.blockTimestamp();
    run.chainTime = chainNow;
    if (chainNow < (run.deadline ?? 0)) return run.friends ? noteFriendBids(run) : false; // bidding still open (not persisted)
    const rfq = await deps.operator().getRfq(BigInt(run.rfqId!));
    reconcileQuotes(run, rfq);
    await fillQuoteTxs(run);
    if (rfq.status === "settled") enterDelivering(run);
    else if (rfq.status === "cancelled") finishCancelled(run, run.cancelReason ?? "cancelled_on_chain");
    else if (rfq.quoteCount < Math.max(2, rfq.effectiveQuorum)) startCancel(run, "insufficient_quotes");
    else if (chainNow >= rfq.settleBy) startCancel(run, "settle_window_expired");
    else run.phase = "settling";
    return true;
  }

  /** While bidding is open, marks the friends whose bid is already on chain, so each page can show it. True when one is new. */
  async function noteFriendBids(run: LiveRun): Promise<boolean> {
    const rfq = await deps.operator().getRfq(BigInt(run.rfqId!)).catch(() => null); // only for show: the next poll asks again
    let news = false;
    if (!rfq) return false;
    for (const q of run.quotes) {
      if (q.status === "submitted" || !rfq.sellerStates.some((s) => s.quoted && isAddressEqual(s.seller, q.seller))) continue;
      q.status = "submitted";
      news = true;
    }
    return news;
  }

  /**
   * The RFQ is settled on chain (confirmed): move to delivery and publish the providers' bids. A friends auction ends
   * here: nobody delivers, and the server neither has nor publishes any bid.
   */
  function enterDelivering(run: LiveRun): void {
    if (run.friends) {
      run.phase = "done";
      run.outcome = "settled";
      return;
    }
    run.phase = "delivering";
    revealBids(run);
  }

  /**
   * Publishes the bids of the providers whose quote is on chain. Only called once the RFQ is settled on chain (the phase
   * is then `delivering`), never earlier. A missing price key leaves `sealedBids` null; the run itself goes on.
   */
  function revealBids(run: LiveRun): void {
    if (!SETTLED_PHASES.has(run.phase) || run.sealedBids || !deps.bidPrices || !run.rfqId) return;
    if (run.bidPricing !== "secret_per_rfq_v1") return; // created before secret prices: its quotes used other prices
    // The providers quoted under the key the run saw at creation; publish only if that key is still the one in use.
    let current: string | null = null;
    try {
      current = deps.bidKeyFingerprint?.() ?? null;
    } catch {
      current = null;
    }
    if (!run.bidKeyFingerprint || !current) {
      run.bidsWithheld = "key_unavailable";
      return;
    }
    if (current !== run.bidKeyFingerprint) {
      run.bidsWithheld = "key_changed";
      return;
    }
    let prices: ReadonlyMap<string, bigint>;
    try {
      prices = deps.bidPrices({ chainId: run.chainId, rfqAddress: run.rfqAddress, rfqId: run.rfqId });
    } catch {
      run.bidsWithheld = "key_unavailable"; // never log or return the reason: it concerns the price secret
      return;
    }
    const bids: LiveRunSealedBid[] = [];
    for (const q of run.quotes) {
      const price = prices.get(q.providerId);
      if (q.status !== "submitted" || price === undefined) continue; // no quote on chain: no bid
      bids.push({ providerId: q.providerId, providerName: q.providerName, price: price.toString(), quoted: true });
    }
    // In a guest auction the server does not know the guest's bid, so it cannot name the lowest one.
    run.sealedBids = { bids, lowestBidder: run.guest ? null : lowestBidder(bids), revealedAt: iso(deps.now()) };
    run.bidsWithheld = null;
  }

  /** Reads gasUsed for every transaction of the run, once. Any failure leaves `gas` null and counts an attempt. */
  async function recordGas(run: LiveRun): Promise<void> {
    if (!deps.chain.gasUsed || !needsGas(run)) return;
    const wanted: { kind: LiveRunGasTxKind; providerId: string | null; txHash: Hex }[] = [];
    if (run.txs.open) wanted.push({ kind: "open", providerId: null, txHash: run.txs.open });
    for (const q of run.quotes) if (q.txHash) wanted.push({ kind: "quote", providerId: q.providerId, txHash: q.txHash });
    if (run.txs.settle) wanted.push({ kind: "settle", providerId: null, txHash: run.txs.settle });
    if (run.txs.cancel) wanted.push({ kind: "cancel", providerId: null, txHash: run.txs.cancel });
    if (wanted.length === 0) {
      run.gas = { txs: [], total: "0" }; // nothing was sent: done, no reads and no further attempts
      return;
    }
    run.gasAttempts = (run.gasAttempts ?? 0) + 1;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), GAS_READ_BUDGET_MS);
    });
    const reads = Promise.all(wanted.map((t) => Promise.resolve().then(() => deps.chain.gasUsed!(t.txHash))));
    reads.catch(() => undefined);
    const used = await Promise.race([reads, timeout]).catch(() => null).finally(() => clearTimeout(timer));
    if (!used) return;
    const txs = wanted.map((t, i) => ({ ...t, gasUsed: used[i]!.toString() }));
    run.gas = { txs, total: used.reduce((a, b) => a + b, 0n).toString() };
  }

  /** Moves to `cancelling`, remembering why (the reason survives the cancel step and drives outcome and copy). */
  function startCancel(run: LiveRun, reason: LiveRunCancelReason): void {
    run.cancelReason = reason;
    run.phase = "cancelling";
  }

  function finishCancelled(run: LiveRun, fallback: LiveRunCancelReason): void {
    run.cancelReason ??= fallback;
    run.phase = "cancelled";
    run.outcome = outcomeOfCancel(run.cancelReason);
  }

  async function stepSettle(run: LiveRun, save: () => Promise<void>): Promise<boolean> {
    const op = deps.operator();
    const rfqId = BigInt(run.rfqId!);
    const seen: { status: RfqPublicRecord["status"] } = { status: "none" };
    const r = await txStep(
      run,
      "settle",
      save,
      async () => {
        const rfq = await op.getRfq(rfqId);
        seen.status = rfq.status;
        reconcileQuotes(run, rfq);
        return rfq.status === "settled" || rfq.status === "cancelled";
      },
      (hooks) => op.settle(rfqId, hooks),
      () => undefined,
    );
    if (typeof r === "object") {
      // Settlement cannot complete (refused by the allowance or policy, window expired, reverted, unconfirmed, out of
      // attempts): cancel so the RFQ is not left open. If a settle does land after all, the cancel step sees it.
      run.error = publicError(r.refused);
      startCancel(run, r.refused === "rfq_expired" || r.refused === "revert_settlement_expired" ? "settle_window_expired" : `settle_refused:${r.refused}`);
      return true;
    }
    if (r === "landed") {
      if (seen.status === "cancelled") finishCancelled(run, "cancelled_on_chain");
      else enterDelivering(run);
    }
    return true;
  }

  async function stepCancel(run: LiveRun, save: () => Promise<void>): Promise<boolean> {
    const op = deps.operator();
    const rfqId = BigInt(run.rfqId!);
    const seen: { status: RfqPublicRecord["status"] } = { status: "none" };
    const r = await txStep(
      run,
      "cancel",
      save,
      async () => {
        const rfq = await op.getRfq(rfqId);
        seen.status = rfq.status;
        return rfq.status === "cancelled" || rfq.status === "settled";
      },
      (hooks) => op.cancel(rfqId, hooks),
      () => undefined,
    );
    if (typeof r === "object") return fail(run, r.refused);
    if (r === "landed") {
      if (seen.status === "settled") enterDelivering(run);
      else finishCancelled(run, "insufficient_quotes");
    }
    return true;
  }

  async function stepDeliver(run: LiveRun): Promise<boolean> {
    revealBids(run); // a record that reached delivery without its bids (e.g. older runs) gets them here
    const todo = run.deliveries.filter(
      (d) => d.status === "pending" || (d.status === "error" && d.attempts < MAX_DELIVERY_ATTEMPTS),
    );
    for (const d of todo) d.attempts += 1;
    await withinBudget(todo, async (d) => {
      let res: ProviderCallResult;
      try {
        res = await deps.callProvider(d.providerId, "/deliver", {
          rfqId: run.rfqId,
          rfqAddress: run.rfqAddress,
          chainId: run.chainId,
          specHash: run.specHash,
        });
      } catch {
        return () => {
          d.status = "error";
          d.httpStatus = null;
          d.reason = "provider_call_failed";
        };
      }
      const body = (res.body ?? {}) as Record<string, unknown>;
      if (res.status === 200 && body.delivered === true && body.verifiedPositivePayout === true && body.report && typeof body.report === "object") {
        const report = await buildReport(run, d, body.report as Record<string, unknown>);
        return () => {
          d.httpStatus = res.status;
          d.status = "delivered";
          d.reason = null;
          run.report = report;
        };
      }
      return () => {
        d.httpStatus = res.status;
        if (res.status === 402 && body.reason === "zero_payout") {
          d.status = "zero_payout";
          d.reason = "zero_payout";
        } else if (res.status === 402 && body.reason === "not_settled") {
          d.status = "error"; // settlement not visible to this RPC yet: retried
          d.reason = "not_settled";
        } else if (res.status === 402) {
          d.status = "refused";
          d.reason = safeCode(body.reason, "refused");
        } else {
          d.status = "error";
          d.reason = safeCode(body.error, `http_${res.status}`);
        }
      };
    });
    // A call cut off by the budget keeps its attempt counted and stays retryable while attempts remain.
    for (const d of todo) if (d.status === "pending" && d.attempts >= MAX_DELIVERY_ATTEMPTS) {
      d.status = "error";
      d.reason = "provider_timeout";
    }
    const unfinished = run.deliveries.some((d) => d.status === "pending" || (d.status === "error" && d.attempts < MAX_DELIVERY_ATTEMPTS));
    if (!unfinished) {
      run.phase = "done";
      if (run.deliveries.some((d) => d.status === "delivered")) run.outcome = "delivered";
      else if (run.deliveries.every((d) => d.status === "zero_payout" || d.status === "refused")) run.outcome = "no_payout";
      else run.outcome = "delivery_incomplete";
    }
    return true;
  }

  async function buildReport(run: LiveRun, d: LiveRunDelivery, raw: Record<string, unknown>): Promise<LiveRunReport> {
    const report = {
      title: clip(raw.title, 200),
      summary: clip(raw.summary, 2_000),
      findings: Array.isArray(raw.findings) ? raw.findings.slice(0, 12).map((f) => clip(f, 500)) : [],
    };
    let reportHash: Hex;
    try {
      reportHash = canonicalizeDeliveryReport(raw).reportHash;
    } catch {
      reportHash = canonicalizeDeliveryReport(report).reportHash;
    }
    let archived: StoredDeliveryRecord | null = null;
    try {
      archived = await deps.findDelivery(run.rfqId!, d.seller);
    } catch {
      archived = null;
    }
    const match = archived && archived.reportHash.toLowerCase() === reportHash.toLowerCase() && isAddressEqual(archived.seller, d.seller);
    const at = archived?.attestation;
    const attestation: LiveRunAttestation | null =
      match &&
      at &&
      Number.isInteger(archived!.chainId) &&
      typeof archived!.rfqId === "string" &&
      isHash(archived!.specHash) &&
      isHash(archived!.payoutHandle) &&
      isHash(at.nonce) &&
      Number.isInteger(at.issuedAt) &&
      Number.isInteger(at.expiresAt)
        ? {
            chainId: archived!.chainId,
            rfqAddress: archived!.rfqAddress,
            rfqId: archived!.rfqId,
            specHash: archived!.specHash,
            seller: archived!.seller,
            payoutHandle: archived!.payoutHandle,
            settlementTxHash: archived!.settlementTxHash ?? zeroHash,
            reportHash: archived!.reportHash,
            nonce: archived!.attestation.nonce,
            issuedAt: archived!.attestation.issuedAt,
            expiresAt: archived!.attestation.expiresAt,
          }
        : null;
    return {
      providerId: d.providerId,
      providerName: d.providerName,
      seller: d.seller,
      ...report,
      reportHash,
      signature: match ? archived!.attestation.signature : null,
      verificationMode: match ? archived!.verificationMode : null,
      archived: Boolean(match),
      attestation,
    };
  }

  return { start, advance, quota, currentRun, loadRun };
}

export type LiveRunService = ReturnType<typeof createLiveRunService>;

function isRetryableStatus(status: number | null): boolean {
  return status === null || status === 409 || status >= 500;
}

// ---------------------------------------------------------------------------------------------------------------------
// KV backends
// ---------------------------------------------------------------------------------------------------------------------

export class LiveRunStorageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LiveRunStorageError";
  }
}

const SET_IF_HOLDER = "if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('SET', KEYS[2], ARGV[2], 'EX', ARGV[3]) return 1 end return 0";
const RELEASE_IF_HOLDER = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0";
const INCR_WITH_TTL = "local v = redis.call('INCR', KEYS[1]) if v == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end return v";

export function createKvRestLiveRunKv(restUrl: string, restToken: string, fetchImpl: typeof fetch = fetch): LiveRunKv {
  const base = restUrl.replace(/\/+$/, "");
  async function kv<T>(command: readonly (string | number)[]): Promise<T> {
    let res: Response;
    try {
      res = await fetchImpl(base, {
        method: "POST",
        headers: { authorization: `Bearer ${restToken}`, "content-type": "application/json" },
        body: JSON.stringify(command),
        cache: "no-store",
        signal: AbortSignal.timeout(8_000),
      });
    } catch {
      throw new LiveRunStorageError("Live run storage is unreachable.");
    }
    if (!res.ok) throw new LiveRunStorageError(`Live run storage error (${res.status}).`);
    const json = (await res.json()) as { result?: T; error?: string };
    if (json.error) throw new LiveRunStorageError("Live run storage command failed.");
    return json.result as T;
  }
  return {
    backend: "kv_rest",
    get: (key) => kv<string | null>(["GET", key]).then((v) => (typeof v === "string" ? v : v == null ? null : String(v))),
    async set(key, value, ttlSeconds) {
      await kv(["SET", key, value, "EX", ttlSeconds]);
    },
    async acquire(key, ttlMs) {
      const token = randomBytes(16).toString("hex");
      const ok = await kv<string | null>(["SET", key, token, "NX", "PX", ttlMs]);
      return ok === "OK" ? token : null;
    },
    async release(key, token) {
      const once = () => kv(["EVAL", RELEASE_IF_HOLDER, 1, key, token]);
      await once().catch(() => once().catch(() => undefined));
    },
    async setIfHolder(lockKey, token, key, value, ttlSeconds) {
      return (await kv<number>(["EVAL", SET_IF_HOLDER, 2, lockKey, key, token, value, ttlSeconds])) === 1;
    },
    async incr(key, ttlSeconds) {
      return Number(await kv<number>(["EVAL", INCR_WITH_TTL, 1, key, ttlSeconds]));
    },
  };
}

/** In-process store for local development and tests (one process, not durable). */
export function createMemoryLiveRunKv(now: () => number = Date.now): LiveRunKv {
  const data = new Map<string, { value: string; expiresAt: number }>();
  const read = (key: string) => {
    const e = data.get(key);
    if (!e) return null;
    if (e.expiresAt <= now()) {
      data.delete(key);
      return null;
    }
    return e.value;
  };
  return {
    backend: "memory",
    async get(key) {
      return read(key);
    },
    async set(key, value, ttlSeconds) {
      data.set(key, { value, expiresAt: now() + ttlSeconds * 1000 });
    },
    async acquire(key, ttlMs) {
      if (read(key) !== null) return null;
      const token = randomBytes(16).toString("hex");
      data.set(key, { value: token, expiresAt: now() + ttlMs });
      return token;
    },
    async release(key, token) {
      if (read(key) === token) data.delete(key);
    },
    async setIfHolder(lockKey, token, key, value, ttlSeconds) {
      if (read(lockKey) !== token) return false;
      data.set(key, { value, expiresAt: now() + ttlSeconds * 1000 });
      return true;
    },
    async incr(key, ttlSeconds) {
      const v = Number(read(key) ?? 0) + 1;
      const existing = data.get(key);
      data.set(key, { value: String(v), expiresAt: existing && v > 1 ? existing.expiresAt : now() + ttlSeconds * 1000 });
      return v;
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Production wiring
// ---------------------------------------------------------------------------------------------------------------------

export type LiveRunConfig =
  | { readonly available: true; readonly operatorKey: Hex; readonly authToken: string; readonly dailyLimit: number }
  | { readonly available: false; readonly reason: "operator_not_configured" | "providers_not_configured" | "storage_not_configured" };

export function isProduction(): boolean {
  return process.env.VERCEL_ENV === "production" || process.env.NODE_ENV === "production";
}

export function kvConfigured(): boolean {
  return Boolean(process.env.KV_REST_API_URL?.trim() && process.env.KV_REST_API_TOKEN?.trim());
}

export function testKeyFromEnv(name: "STIPEND_LIVE_OPERATOR_KEY" | "STIPEND_GUEST_OWNER_KEY"): Hex | null {
  const raw = process.env[name]?.trim();
  if (!raw) return null;
  const key = raw.startsWith("0x") ? raw : `0x${raw}`;
  return /^0x[0-9a-fA-F]{64}$/.test(key) ? (key as Hex) : null;
}

/** STIPEND_LIVE_RUN_DAILY_LIMIT is an emergency brake: unset, nobody meets a limit. */
export function liveRunDailyLimit(): number {
  const set = process.env.STIPEND_LIVE_RUN_DAILY_LIMIT?.trim();
  const raw = Number(set);
  return set && Number.isInteger(raw) && raw >= 0 && raw <= AUCTIONS_PER_DAY ? raw : AUCTIONS_PER_DAY;
}

/**
 * Whether this deployment can run live auctions. Names the missing piece without revealing any value. All three hosted
 * suppliers must have a seller key whose address matches, or a run would open (and spend a transaction) on an RFQ a
 * supplier cannot quote.
 */
export function liveRunConfig(opts: { readonly providersReady?: () => boolean } = {}): LiveRunConfig {
  const operatorKey = testKeyFromEnv("STIPEND_LIVE_OPERATOR_KEY");
  if (!operatorKey) return { available: false, reason: "operator_not_configured" };
  const authToken = providerAuthToken();
  const providersReady = opts.providersReady ?? (() => HOSTED_PROVIDERS.every((p) => hostedProviderReady(p)));
  // Without a usable price key the providers refuse to quote (never a default price), so a run could not settle.
  if (!authToken || !providerPriceReady(authToken) || !providersReady()) return { available: false, reason: "providers_not_configured" };
  if (isProduction() && !kvConfigured()) return { available: false, reason: "storage_not_configured" };
  return { available: true, operatorKey, authToken, dailyLimit: liveRunDailyLimit() };
}

export interface OperatorRuntime {
  readonly address: Address;
  readonly operator: LiveRunOperator;
  readonly chain: LiveRunChain;
  readonly publicClient: PublicClient;
  readonly walletClient: WalletClient<Transport, Chain, Account>;
}

const g = globalThis as unknown as {
  __stipendLiveRunKv?: LiveRunKv;
  __stipendLiveRunOperators?: Map<string, OperatorRuntime>;
};

function liveRunKv(): LiveRunKv {
  if (g.__stipendLiveRunKv) return g.__stipendLiveRunKv;
  const url = process.env.KV_REST_API_URL?.trim();
  const token = process.env.KV_REST_API_TOKEN?.trim();
  if (url && token) g.__stipendLiveRunKv = createKvRestLiveRunKv(url, token);
  else if (isProduction()) throw new LiveRunStorageError("Live run storage (KV) is not configured.");
  else g.__stipendLiveRunKv = createMemoryLiveRunKv();
  return g.__stipendLiveRunKv;
}

/** One operator wallet client per RFQ contract and warm instance, on the providers' short-timeout fallback transport. */
export function operatorRuntime(key: Hex, rfqAddress: Address): OperatorRuntime {
  const account = privateKeyToAccount(key);
  const cache = (g.__stipendLiveRunOperators ??= new Map());
  const cacheKey = `${account.address}:${rfqAddress}`.toLowerCase();
  const hit = cache.get(cacheKey);
  if (hit) return hit;
  const primary = process.env.BSC_RPC_URL || RPC_URL;
  const transport = providerTransport(primary);
  const publicClient = createPublicClient({ chain: bscTestnet, transport }) as PublicClient;
  const walletClient = createWalletClient({ chain: bscTestnet, transport, account });
  // The SDK verifies the chain, the RFQ bytecode and that this wallet is the on-chain operator before every send.
  const operator = createStipendRfqOperator({ publicClient, walletClient, rfqAddress, receiptTimeoutMs: 25_000 });
  const chain: LiveRunChain = {
    // Every watching page polls; a few seconds of staleness is harmless next to a 150 s bidding window.
    blockTimestamp: cachedFor(3_000, async () => Number((await publicClient.getBlock({ blockTag: "latest" })).timestamp)),
    pendingNonce: () => publicClient.getTransactionCount({ address: account.address, blockTag: "pending" }),
    async receiptStatus(hash) {
      try {
        const r = await publicClient.getTransactionReceipt({ hash });
        return r.status === "success" ? "success" : "reverted";
      } catch (e) {
        if (e instanceof TransactionReceiptNotFoundError) return "pending";
        throw e;
      }
    },
    async gasUsed(hash) {
      return (await publicClient.getTransactionReceipt({ hash })).gasUsed;
    },
    async findOpenTx(orderRef, rfqId, createdAtSeconds) {
      const latestBlock = await publicClient.getBlock({ blockTag: "latest" });
      const sampleNumber = latestBlock.number > 1_000n ? latestBlock.number - 1_000n : 0n;
      const sample = await publicClient.getBlock({ blockNumber: sampleNumber });
      const { fromBlock, toBlock } = openLogWindow({
        latestBlock: latestBlock.number,
        latestTimestamp: Number(latestBlock.timestamp),
        sampleBlock: sample.number,
        sampleTimestamp: Number(sample.timestamp),
        createdAtSeconds,
      });
      const logs = await publicClient.getContractEvents({
        address: rfqAddress,
        abi: stipendRfqAbi,
        eventName: "RfqOpened",
        args: { orderRef },
        fromBlock,
        toBlock,
      });
      const hit = logs.find((l) => (l.args as { rfqId?: bigint }).rfqId === rfqId);
      return hit?.transactionHash ?? null;
    },
    async findQuoteTxs(rfqId, createdAtSeconds) {
      const latestBlock = await publicClient.getBlock({ blockTag: "latest" });
      const sampleNumber = latestBlock.number > 1_000n ? latestBlock.number - 1_000n : 0n;
      const sample = await publicClient.getBlock({ blockNumber: sampleNumber });
      const { fromBlock, toBlock } = openLogWindow({
        latestBlock: latestBlock.number,
        latestTimestamp: Number(latestBlock.timestamp),
        sampleBlock: sample.number,
        sampleTimestamp: Number(sample.timestamp),
        createdAtSeconds,
      });
      const logs = await publicClient.getContractEvents({
        address: rfqAddress,
        abi: stipendRfqAbi,
        eventName: "QuoteSubmitted",
        args: { rfqId },
        fromBlock,
        toBlock,
      });
      const out: Record<string, Hex> = {};
      for (const l of logs) {
        const seller = (l.args as { seller?: Address }).seller;
        if (seller && l.transactionHash) out[seller.toLowerCase()] = l.transactionHash; // later logs (replacements) win
      }
      return out;
    },
  };
  const runtime: OperatorRuntime = { address: account.address, operator, chain, publicClient, walletClient };
  cache.set(cacheKey, runtime);
  return runtime;
}

/** In-process call of a hosted provider route, exactly as the MCP client would call it over HTTP. */
async function callHostedProvider(
  authToken: string,
  providerId: string,
  path: "/quote" | "/deliver",
  body: Record<string, unknown>,
  rfqAddress: Address,
): Promise<ProviderCallResult> {
  const request = new Request(`https://stipend.internal/api/providers/${providerId}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${authToken}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const res = await providerPostResponse(providerId, path, request, { rfqAddress });
  let json: unknown = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  return { status: res.status, body: json };
}

/** Largest log range the fallback RPCs reliably accept. */
export const OPEN_LOG_WINDOW_BLOCKS = 5_000n;

/**
 * A ≤5,000-block window that should contain the run's open: the block near `createdAtSeconds` is estimated from the
 * chain's recent block time, and the window starts a little before it (the open is sent within seconds of creation).
 */
export function openLogWindow(p: {
  readonly latestBlock: bigint;
  readonly latestTimestamp: number;
  readonly sampleBlock: bigint;
  readonly sampleTimestamp: number;
  readonly createdAtSeconds: number;
}): { fromBlock: bigint; toBlock: bigint } {
  const blocks = Number(p.latestBlock - p.sampleBlock);
  const secondsPerBlock = blocks > 0 && p.latestTimestamp > p.sampleTimestamp ? (p.latestTimestamp - p.sampleTimestamp) / blocks : 3;
  const back = Math.max(0, Math.floor((p.latestTimestamp - p.createdAtSeconds) / secondsPerBlock));
  const estimate = p.latestBlock > BigInt(back) ? p.latestBlock - BigInt(back) : 0n;
  const margin = 300n; // block-time estimate error
  const fromBlock = estimate > margin ? estimate - margin : 0n;
  const end = fromBlock + OPEN_LOG_WINDOW_BLOCKS - 1n;
  return { fromBlock, toBlock: end < p.latestBlock ? end : p.latestBlock };
}

/** Memoizes `fn`'s result for `ms` (a failed call is not cached). */
export function cachedFor<T>(ms: number, fn: () => Promise<T>, now: () => number = Date.now): () => Promise<T> {
  let hit: { value: T; at: number } | null = null;
  return async () => {
    if (hit && now() - hit.at < ms) return hit.value;
    const value = await fn();
    hit = { value, at: now() };
    return value;
  };
}

let operatorGasReader: (() => Promise<boolean>) | undefined;

export function defaultLiveRunDeps(config: Extract<LiveRunConfig, { available: true }>, market: LiveRunMarket = MAIN_MARKET): LiveRunDeps {
  const runtime = () => operatorRuntime(config.operatorKey, market.rfqAddress);
  return {
    kv: liveRunKv(),
    market,
    operator: () => runtime().operator,
    chain: {
      blockTimestamp: () => runtime().chain.blockTimestamp(),
      pendingNonce: () => runtime().chain.pendingNonce(),
      receiptStatus: (hash) => runtime().chain.receiptStatus(hash),
      gasUsed: (hash) => runtime().chain.gasUsed!(hash),
      findOpenTx: (orderRef, rfqId, createdAt) => runtime().chain.findOpenTx!(orderRef, rfqId, createdAt),
      findQuoteTxs: (rfqId, createdAt) => runtime().chain.findQuoteTxs!(rfqId, createdAt),
    },
    callProvider: (id, path, body) => callHostedProvider(config.authToken, id, path, body, market.rfqAddress),
    findDelivery: (rfqId, seller) => getDeliveryStore().getRecord(CHAIN_ID, market.rfqAddress, rfqId, seller),
    // The same derivation the hosted providers quote with (same key source: STIPEND_PROVIDER_PRICE_SECRET, else the token).
    bidPrices: (rfq) => hostedBidPrices(rfq, config.authToken),
    bidKeyFingerprint: () => hostedBidKeyFingerprint(config.authToken),
    // The guest market reads its own buyer wallet (guest-run.ts). Memoized for 20 s per instance: every page load asks.
    ...(market === MAIN_MARKET && {
      operatorHasGas: () => {
        operatorGasReader ??= cachedFor(20_000, async () => (await runtime().publicClient.getBalance({ address: runtime().address })) >= OPERATOR_READY_WEI);
        return operatorGasReader();
      },
    }),
    now: () => Date.now(),
    newRunId: () => randomBytes(9).toString("base64url"),
    keepAlive: (work) => {
      try {
        after(work.then(() => undefined, () => undefined));
      } catch {
        // outside a request scope (scripts): nothing to keep alive
      }
    },
    dailyLimit: config.dailyLimit,
    // Derived from an existing server secret so no new secret is needed; HMAC keeps the token itself out of reach.
    clientSalt: createHmac("sha256", config.authToken).update("stipend-live-run-client-salt").digest("hex"),
  };
}
