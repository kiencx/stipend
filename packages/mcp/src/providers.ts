/**
 * Three independent local demo procurement providers for Stipend V4.
 *
 * Honesty note: These are locally controlled demo services built to demonstrate independent seller encryption and
 * verified-payout delivery gating. They are NOT independent third-party commercial vendors.
 *
 * Trust boundary & Idempotency (M-01):
 * - Each provider owns its own seller wallet and FHE client (never shared with the owner or MCP operator).
 * - Request identity is strictly bound to `(chainId, rfqAddress, rfqId, sellerAddress)` + immutable `specHash`
 *   (NEVER keyed solely by randomized encrypted ciphertext handles).
 * - Authoritative on-chain state (`seller.getRfq`) and mandatory persistent `0600` journal + `recoverTx` are
 *   inspected BEFORE calling `submitQuote`, guaranteeing identical concurrent, sequential, response-lost, or
 *   post-restart retries never submit duplicate transactions.
 * - Pending or unknown prior transactions fail closed (never silently double-submit); confirmed reverts allow
 *   safe recovery.
 * - Deliberate quote replacement requires explicit `replaceQuote: true` + strictly higher `revision` + explicit
 *   seller revision authorization (rejected by default over HTTP unless `revisionAuthToken` is presented).
 * - Optional HTTP bearer auth (`authToken`) protects `/quote` and `/deliver` using constant-time comparison.
 * - On `/deliver`, each provider independently verifies its OWN decrypted payout (`verifyOwnPayout(rfqId)`) with the
 *   token as decryption context. Delivery occurs ONLY when `payout > 0n`. A zero payout returns HTTP 402 with no report.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { dirname } from "node:path";
import { isAddress, isAddressEqual, isHex } from "viem";
import type { Address, Hex } from "viem";
import { ConfigError, ContractRevertError, StipendError, hashRfqSpec } from "@stipend-protocol/sdk";
import type {
  RfqPublicRecord,
  SellerPayoutVerification,
  StipendRfqSeller,
  SubmitQuoteResult,
  TxReceiptRecovery,
} from "@stipend-protocol/sdk";
import { redactUrls } from "./redact.js";

export interface DemoProviderProfile {
  readonly id: string;
  readonly name: string;
  readonly specialty: string;
  readonly serviceTitle: string;
  readonly sellerAddress: Address;
  /** Clearly labels these services as locally controlled demo providers. */
  readonly demoLocalProvider: true;
}

export interface DemoProviderQuoteRequest {
  readonly rfqId: string;
  readonly rfqAddress: Address;
  readonly specHash: Hex;
  readonly chainId?: number;
  readonly serviceDescription?: string;
  /** Explicit deliberate quote replacement flag (false/omitted for normal idempotent quote submission). */
  readonly replaceQuote?: boolean;
  /** Explicit monotonically increasing revision number (0 for initial quote; >= current + 1 for replacement). */
  readonly revision?: number;
  /** Seller-only revision authorization token when calling over untrusted/HTTP transport. */
  readonly revisionAuthToken?: string;
}

export interface DemoProviderQuoteResponse {
  readonly providerId: string;
  readonly providerName: string;
  readonly sellerAddress: Address;
  readonly rfqId: string;
  readonly rfqAddress: Address;
  readonly chainId: number;
  readonly specHash: Hex;
  readonly submitted: true;
  readonly replaced: boolean;
  /** True when returned from confirmed idempotent state (journal or on-chain) without sending a new transaction. */
  readonly idempotentReplay: boolean;
  readonly revision: number;
  readonly txHash: Hex | null;
  readonly blockNumber: string | null;
  readonly quoteHandle: Hex;
  readonly demoLocalProvider: true;
  readonly note: string;
}

export interface DemoProviderDeliverRequest {
  readonly rfqId: string;
  readonly rfqAddress: Address;
  readonly specHash: Hex;
  readonly chainId?: number;
}

export type DemoProviderDeliverResponse =
  | {
      readonly providerId: string;
      readonly providerName: string;
      readonly sellerAddress: Address;
      readonly rfqId: string;
      readonly delivered: true;
      readonly verifiedPositivePayout: true;
      readonly demoLocalProvider: true;
      readonly report: {
        readonly title: string;
        readonly specHash: Hex;
        readonly summary: string;
        readonly findings: readonly string[];
        readonly generatedForRfq: string;
      };
    }
  | {
      readonly providerId: string;
      readonly providerName: string;
      readonly sellerAddress: Address;
      readonly rfqId: string;
      readonly delivered: false;
      readonly verifiedPositivePayout: false;
      readonly demoLocalProvider: true;
      readonly reason: "zero_payout" | "not_settled" | "not_quoted" | "unauthorized_seller" | "invalid_request";
      readonly message: string;
    };

export type ProviderQuoteStatus = "pending" | "confirmed" | "reverted" | "unknown";

/** Snapshot of the last confirmed quote preserved across any pending, unknown, or reverted replacement attempt. */
export interface ProviderConfirmedQuoteSnapshot {
  readonly revision: number;
  readonly txHash: Hex | null;
  readonly blockNumber: string | null;
  readonly quoteHandle: Hex;
  readonly replaced: boolean;
}

/** Public-only provider journal record (NEVER stores plaintext quote amounts, private keys, or raw signed txs). */
export interface ProviderQuoteJournalEntry {
  readonly chainId: number;
  readonly rfqAddress: Address;
  readonly rfqId: string;
  readonly sellerAddress: Address;
  readonly specHash: Hex;
  revision: number;
  status: ProviderQuoteStatus;
  txHash: Hex | null;
  blockNumber: string | null;
  quoteHandle: Hex | null;
  replaced: boolean;
  /** Preserved confirmed quote metadata while a replacement attempt is pending/unknown so reverts never wipe confirmed revision/txHash. */
  lastConfirmed?: ProviderConfirmedQuoteSnapshot | null;
  /**
   * The seller's pending-pool nonce read just before the write-ahead entry was saved (only with `pendingNonce`). While
   * it is unchanged, nothing was broadcast from this wallet since, so an attempt that left no txHash can be retried.
   */
  nonceAtWriteAhead?: number;
  updatedAt: string;
}

interface ProviderQuoteJournalFile {
  readonly version: 1;
  readonly sellerAddress: Address;
  readonly entries: Record<string, ProviderQuoteJournalEntry>;
}

export class ProviderRequestError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly txHash: Hex | null;
  constructor(statusCode: number, code: string, message: string, txHash: Hex | null = null) {
    super(message);
    this.name = "ProviderRequestError";
    this.statusCode = statusCode;
    this.code = code;
    this.txHash = txHash;
  }
}

export interface DemoProviderInstance {
  readonly profile: DemoProviderProfile;
  /** Handles a quote request idempotently bound to `(chainId, rfqAddress, rfqId, sellerAddress, specHash)`. */
  handleQuote(req: DemoProviderQuoteRequest, context?: { readonly internalSellerCall?: boolean }): Promise<DemoProviderQuoteResponse>;
  /** Explicit in-process seller API for deliberate quote replacement (bumps revision cleanly). */
  replaceQuote(req: {
    readonly rfqId: string;
    readonly rfqAddress: Address;
    readonly specHash: Hex;
    readonly chainId?: number;
    readonly serviceDescription?: string;
    readonly revision: number;
  }): Promise<DemoProviderQuoteResponse>;
  /** Handles a delivery request: verifies own decrypted payout > 0n before releasing the report. */
  handleDeliver(req: DemoProviderDeliverRequest): Promise<{ readonly status: number; readonly body: DemoProviderDeliverResponse }>;
}

/** Strategy for computing a provider's private quote (stays strictly inside the provider process). */
export type QuotePricingStrategy = (req: DemoProviderQuoteRequest, record: RfqPublicRecord) => bigint;

/** Optional custom report body builder (e.g. for adversarial prompt-injection tests). */
export type ReportBuilder = (req: DemoProviderDeliverRequest, verification: SellerPayoutVerification) => {
  readonly title: string;
  readonly summary: string;
  readonly findings: readonly string[];
};

/** Durable journal storage for hosts without a persistent disk. `save` must be durable when it resolves. */
export interface ProviderJournalStore {
  /** The serialized journal as last saved, or `null` when this seller has none yet. */
  readonly snapshot: string | null;
  save(serialized: string): Promise<void>;
}

export interface CreateDemoProviderOptions {
  readonly profile: Omit<DemoProviderProfile, "sellerAddress" | "demoLocalProvider">;
  readonly seller: StipendRfqSeller;
  readonly quoteAmount: bigint | QuotePricingStrategy;
  readonly buildReport?: ReportBuilder;
  /** Optional finality check before decrypting payout on live networks. */
  readonly assertSettledFinal?: (rfqId: bigint, rfqAddress: Address) => Promise<void>;
  /**
   * Required stable per-seller JSON file (mode 0600, atomic write) persisting public quote tx state across process restarts.
   * Each `journalPath` MUST be owned by a single `DemoProviderInstance` at a time (do not share one path across
   * concurrent instances in the same process or across processes).
   */
  readonly journalPath?: string;
  /**
   * Alternative to `journalPath` for hosts without a persistent disk (serverless functions): the journal as last saved
   * plus an async writer. The caller must hold an exclusive per-seller lock for the instance's whole lifetime, load
   * `snapshot` under that lock, and create a fresh instance per lock. Exactly one of `journalPath` and `journalStore`.
   */
  readonly journalStore?: ProviderJournalStore;
  /**
   * Optional: the seller wallet's pending-pool transaction count. When set, each write-ahead entry records it, and an
   * attempt that ended without a txHash (encryption failure, function killed before broadcast) is rolled back once the
   * count is still the same and the on-chain quote is unchanged. Every send is pinned to the nonce recorded in its
   * write-ahead entry, so even if a broadcast went unseen by this RPC, it and the retry share one nonce and at most one
   * can be mined. If the wallet sends other transactions meanwhile, the count moves and the entry stays fail-closed.
   */
  readonly pendingNonce?: () => Promise<number>;
  /** Optional transaction receipt recovery helper for reconciling pending/unknown quote txs after timeout or restart. */
  readonly recoverTx?: (txHash: Hex) => Promise<TxReceiptRecovery>;
  /** Optional shared secret authorizing explicit HTTP quote revisions (`replaceQuote: true`). Unset = HTTP revisions forbidden. */
  readonly revisionAuthToken?: string;
  /** Optional hook invoked after a provider verifies payout > 0 and builds a report (for bridging to shared delivery stores). */
  readonly onDelivered?: (event: {
    readonly chainId: number;
    readonly rfqAddress: Address;
    readonly rfqId: string;
    readonly specHash: Hex;
    readonly sellerAddress: Address;
    readonly payoutHandle: Hex;
    readonly report: {
      readonly title: string;
      readonly specHash: Hex;
      readonly summary: string;
      readonly findings: readonly string[];
      readonly generatedForRfq: string;
    };
  }) => Promise<void> | void;
}

export const DEFAULT_DEMO_PROVIDER_PROFILES: readonly Omit<DemoProviderProfile, "sellerAddress" | "demoLocalProvider">[] = [
  {
    id: "alphaflow-research",
    name: "AlphaFlow Research (Local Demo Provider)",
    specialty: "DEX depth, whale clustering, and MEV flow analytics on BNB Smart Chain",
    serviceTitle: "BSC Market Intelligence Report — Liquidity & Orderflow",
  },
  {
    id: "meridian-onchain",
    name: "Meridian Onchain Desk (Local Demo Provider)",
    specialty: "Stablecoin velocity, bridge inflows, and lending utilization on BNB Smart Chain",
    serviceTitle: "BSC Market Intelligence Report — Capital & Credit Flows",
  },
  {
    id: "keystone-liquidity",
    name: "Keystone Liquidity Labs (Local Demo Provider)",
    specialty: "Perpetuals funding dispersion, validator fee pressure, and LP risk metrics",
    serviceTitle: "BSC Market Intelligence Report — Derivatives & Yield Risk",
  },
];

export function constantTimeEquals(a: string, b: string): boolean {
  if (!a || !b) return false;
  // Compare fixed 32-byte SHA-256 digests so token length is never leaked by early length mismatch return.
  const da = createHash("sha256").update(a, "utf8").digest();
  const db = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(da, db);
}

function isBytes32(v: unknown): v is Hex {
  return typeof v === "string" && isHex(v) && v.length === 66;
}

function isNonNegativeIntString(v: unknown): v is string {
  return typeof v === "string" && /^[0-9]{1,30}$/.test(v);
}

function isDefinitiveRevert(e: unknown): boolean {
  return e instanceof ContractRevertError || (e instanceof StipendError && e.cause instanceof ContractRevertError);
}

function isDefinitivePreBroadcastError(e: unknown): boolean {
  if (isDefinitiveRevert(e)) return true;
  if (e instanceof ConfigError) return true;
  if (e instanceof StipendError && e.code !== "transaction_failed") return true;
  return false;
}

function requestIdentityKey(chainId: number, rfqAddress: Address, rfqId: string, sellerAddress: Address): string {
  return `${chainId}:${rfqAddress.toLowerCase()}:${rfqId}:${sellerAddress.toLowerCase()}`;
}

const PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function parseConfirmedSnapshot(raw: unknown): ProviderConfirmedQuoteSnapshot | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new ProviderRequestError(500, "journal_corrupt", "Corrupt lastConfirmed snapshot in provider journal");
  }
  const s = raw as Record<string, unknown>;
  if (
    typeof s.revision !== "number" ||
    !Number.isInteger(s.revision) ||
    s.revision < 0 ||
    (s.txHash !== null && !isBytes32(s.txHash)) ||
    (s.blockNumber !== null && !isNonNegativeIntString(s.blockNumber)) ||
    !isBytes32(s.quoteHandle) ||
    typeof s.replaced !== "boolean"
  ) {
    throw new ProviderRequestError(500, "journal_corrupt", "Invalid fields in provider journal lastConfirmed snapshot");
  }
  return {
    revision: s.revision,
    txHash: s.txHash,
    blockNumber: s.blockNumber,
    quoteHandle: s.quoteHandle,
    replaced: s.replaced,
  };
}

function loadProviderJournalStrict(journalPath: string, expectedSeller: Address): ProviderQuoteJournalFile {
  return parseProviderJournalStrict(existsSync(journalPath) ? readFileSync(journalPath, "utf8") : null, expectedSeller);
}

/** Parses and validates a serialized journal (`null` = no journal yet). Fails closed on any corruption or mismatch. */
export function parseProviderJournalStrict(serialized: string | null, expectedSeller: Address): ProviderQuoteJournalFile {
  if (serialized === null) {
    return { version: 1, sellerAddress: expectedSeller, entries: Object.create(null) as Record<string, ProviderQuoteJournalEntry> };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialized) as unknown;
  } catch {
    throw new ProviderRequestError(500, "journal_corrupt", "Provider idempotency journal is corrupt JSON; failing closed.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ProviderRequestError(500, "journal_corrupt", "Provider journal root must be a JSON object");
  }
  const obj = parsed as Record<string, unknown>;
  if (
    obj.version !== 1 ||
    typeof obj.sellerAddress !== "string" ||
    !isAddress(obj.sellerAddress) ||
    !isAddressEqual(obj.sellerAddress, expectedSeller) ||
    !obj.entries ||
    typeof obj.entries !== "object" ||
    Array.isArray(obj.entries)
  ) {
    throw new ProviderRequestError(500, "journal_mismatch", "Provider journal version or sellerAddress mismatch");
  }
  const rawEntries = obj.entries as Record<string, unknown>;
  const clean = Object.create(null) as Record<string, ProviderQuoteJournalEntry>;
  const validStatuses = new Set<ProviderQuoteStatus>(["pending", "confirmed", "reverted", "unknown"]);
  for (const k of Object.getOwnPropertyNames(rawEntries)) {
    if (PROTO_KEYS.has(k)) {
      throw new ProviderRequestError(500, "journal_corrupt", "Disallowed prototype key in provider journal");
    }
    const raw = rawEntries[k];
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new ProviderRequestError(500, "journal_corrupt", "Corrupt journal entry in provider journal");
    }
    const r = raw as Record<string, unknown>;
    if (
      typeof r.chainId !== "number" ||
      !Number.isInteger(r.chainId) ||
      r.chainId <= 0 ||
      typeof r.rfqAddress !== "string" ||
      !isAddress(r.rfqAddress) ||
      typeof r.rfqId !== "string" ||
      !/^[1-9][0-9]{0,30}$/.test(r.rfqId) ||
      typeof r.sellerAddress !== "string" ||
      !isAddress(r.sellerAddress) ||
      !isAddressEqual(r.sellerAddress, expectedSeller) ||
      !isBytes32(r.specHash) ||
      typeof r.revision !== "number" ||
      !Number.isInteger(r.revision) ||
      r.revision < 0 ||
      typeof r.status !== "string" ||
      !validStatuses.has(r.status as ProviderQuoteStatus) ||
      (r.txHash !== null && !isBytes32(r.txHash)) ||
      (r.blockNumber !== null && !isNonNegativeIntString(r.blockNumber)) ||
      (r.quoteHandle !== null && !isBytes32(r.quoteHandle)) ||
      typeof r.replaced !== "boolean" ||
      typeof r.updatedAt !== "string" ||
      (r.nonceAtWriteAhead !== undefined &&
        (typeof r.nonceAtWriteAhead !== "number" || !Number.isSafeInteger(r.nonceAtWriteAhead) || r.nonceAtWriteAhead < 0))
    ) {
      throw new ProviderRequestError(500, "journal_corrupt", "Invalid fields in provider journal entry");
    }
    if (r.status === "confirmed" && !isBytes32(r.quoteHandle)) {
      throw new ProviderRequestError(500, "journal_corrupt", "Confirmed provider journal entry is missing quoteHandle");
    }
    const expectedKey = requestIdentityKey(r.chainId, r.rfqAddress, r.rfqId, r.sellerAddress);
    if (k !== expectedKey || Object.hasOwn(clean, expectedKey)) {
      throw new ProviderRequestError(500, "journal_corrupt", "Provider journal entry key does not match canonical identity tuple");
    }
    const lastConfirmed = parseConfirmedSnapshot(r.lastConfirmed);
    clean[expectedKey] = {
      chainId: r.chainId,
      rfqAddress: r.rfqAddress,
      rfqId: r.rfqId,
      sellerAddress: r.sellerAddress,
      specHash: r.specHash,
      revision: r.revision,
      status: r.status as ProviderQuoteStatus,
      txHash: r.txHash,
      blockNumber: r.blockNumber,
      quoteHandle: r.quoteHandle,
      replaced: r.replaced,
      ...(lastConfirmed ? { lastConfirmed } : {}),
      ...(typeof r.nonceAtWriteAhead === "number" ? { nonceAtWriteAhead: r.nonceAtWriteAhead } : {}),
      updatedAt: r.updatedAt,
    };
  }
  return { version: 1, sellerAddress: expectedSeller, entries: clean };
}

function serializeProviderJournal(data: ProviderQuoteJournalFile): string {
  // Plain object clone so JSON.stringify emits clean entries with zero plaintext quotes or secrets.
  return JSON.stringify({ version: data.version, sellerAddress: data.sellerAddress, entries: { ...data.entries } }, null, 2);
}

function saveProviderJournalAtomic(journalPath: string, serialized: string): void {
  const tmp = `${journalPath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
  try {
    mkdirSync(dirname(journalPath), { recursive: true, mode: 0o700 });
    writeFileSync(tmp, serialized, { mode: 0o600, flag: "wx" });
    renameSync(tmp, journalPath);
  } catch {
    try {
      unlinkSync(tmp);
    } catch {
      // Ignore cleanup error if tmp file was never created.
    }
    throw new ProviderRequestError(
      500,
      "journal_write_failed",
      "Failed to persist provider idempotency journal (failing closed).",
    );
  }
}

function defaultReport(
  profile: DemoProviderProfile,
  req: DemoProviderDeliverRequest,
): { readonly title: string; readonly summary: string; readonly findings: readonly string[] } {
  return {
    title: profile.serviceTitle,
    summary: `Demo market intelligence report prepared by ${profile.name} for RFQ #${req.rfqId} (synthetic demo dataset; demo provider, not an independent vendor).`,
    findings: [
      `Primary focus: ${profile.specialty}.`,
      `Specification hash verified: ${req.specHash}.`,
      "Synthetic BSC Liquidity Index: 74.2 (+3.1% 24h); top-3 DEX 1% depth balanced across BNB/USDT and BNB/USDC pools.",
      "Synthetic Funding & Risk Snapshot: neutral 8h perpetual funding (+0.008%), stablecoin net bridge inflow positive over the last 24h window.",
    ],
  };
}

export function createDemoProvider(options: CreateDemoProviderOptions): DemoProviderInstance {
  if (options.revisionAuthToken !== undefined && !options.revisionAuthToken.trim()) {
    throw new Error("revisionAuthToken must be a non-empty string when configured");
  }
  const revisionAuthTokenConfigured = options.revisionAuthToken?.trim();
  const profile: DemoProviderProfile = {
    ...options.profile,
    sellerAddress: options.seller.address,
    demoLocalProvider: true,
  };
  const chainId = options.seller.deployment.chainId;
  const journalPath = options.journalPath;
  const journalStore = options.journalStore;
  if (journalPath !== undefined && journalStore !== undefined) {
    throw new Error("Configure exactly one of journalPath and journalStore");
  }
  if (journalStore === undefined && (typeof journalPath !== "string" || !journalPath.trim())) {
    throw new Error("A persistent journalPath (or journalStore) is required before submitting quotes");
  }
  const journal = journalStore
    ? parseProviderJournalStrict(journalStore.snapshot, profile.sellerAddress)
    : loadProviderJournalStrict(journalPath!, profile.sellerAddress);

  const quoteInFlight = new Map<
    string,
    {
      readonly specHash: string;
      readonly replaceQuote: boolean;
      readonly revision: number;
      readonly promise: Promise<DemoProviderQuoteResponse>;
    }
  >();

  // Saves run one after another, each with the journal as it was when requested, so a slow write can never land after
  // (and overwrite) a later one. A failed save rejects its own promise only.
  let saveChain: Promise<void> = Promise.resolve();
  function persistJournal(): Promise<void> {
    const serialized = serializeProviderJournal(journal);
    const run = saveChain
      .catch(() => undefined)
      .then(async () => {
        if (!journalStore) {
          saveProviderJournalAtomic(journalPath!, serialized);
          return;
        }
        try {
          await journalStore.save(serialized);
        } catch {
          throw new ProviderRequestError(
            500,
            "journal_write_failed",
            "Failed to persist provider idempotency journal (failing closed).",
          );
        }
      });
    saveChain = run;
    return run;
  }

  async function readPendingNonce(): Promise<number> {
    let n: number;
    try {
      n = await options.pendingNonce!();
    } catch {
      throw new ProviderRequestError(503, "chain_read_failed", "Could not read the seller nonce; try again.");
    }
    if (!Number.isSafeInteger(n) || n < 0) {
      throw new ProviderRequestError(503, "chain_read_failed", "Invalid seller nonce from RPC; try again.");
    }
    return n;
  }

  function assertRfqMatch(reqRfqAddress: Address, reqChainId?: number): void {
    if (reqChainId !== undefined && reqChainId !== chainId) {
      throw new ProviderRequestError(
        400,
        "wrong_chain",
        `provider ${profile.id} operates on chain ${chainId}, not chain ${reqChainId}`,
      );
    }
    if (!isAddressEqual(reqRfqAddress, options.seller.rfqAddress)) {
      throw new ProviderRequestError(
        400,
        "wrong_contract",
        `provider ${profile.id} is configured for RFQ contract ${options.seller.rfqAddress}, not ${reqRfqAddress}`,
      );
    }
  }

  function assertRevisionAuthorized(req: DemoProviderQuoteRequest, internalSellerCall: boolean): void {
    if (internalSellerCall) return;
    if (!revisionAuthTokenConfigured || !req.revisionAuthToken) {
      throw new ProviderRequestError(
        403,
        "unauthorized_revision",
        "Deliberate quote replacement is disabled over unauthenticated HTTP; explicit seller revision authorization is required.",
      );
    }
    if (!constantTimeEquals(req.revisionAuthToken, revisionAuthTokenConfigured)) {
      throw new ProviderRequestError(403, "unauthorized_revision", "Invalid seller revision authorization token.");
    }
  }

  function buildResponse(entry: ProviderQuoteJournalEntry, idempotentReplay: boolean): DemoProviderQuoteResponse {
    return {
      providerId: profile.id,
      providerName: profile.name,
      sellerAddress: profile.sellerAddress,
      rfqId: entry.rfqId,
      rfqAddress: entry.rfqAddress,
      chainId: entry.chainId,
      specHash: entry.specHash,
      submitted: true,
      replaced: idempotentReplay ? false : entry.replaced,
      idempotentReplay,
      revision: entry.revision,
      txHash: entry.txHash,
      blockNumber: entry.blockNumber,
      quoteHandle: entry.quoteHandle!,
      demoLocalProvider: true,
      note: idempotentReplay
        ? "Idempotent replay: encrypted quote was already submitted on chain for this RFQ; no duplicate transaction was sent."
        : "Quote encrypted locally with this provider's FHE client and submitted on-chain. Plaintext quote is withheld.",
    };
  }

  async function handleQuoteInternal(
    req: DemoProviderQuoteRequest,
    internalSellerCall: boolean,
  ): Promise<DemoProviderQuoteResponse> {
    assertRfqMatch(req.rfqAddress, req.chainId);
    if (!/^[1-9][0-9]{0,30}$/.test(req.rfqId)) {
      throw new ProviderRequestError(400, "invalid_request", "rfqId must be a positive integer");
    }
    if (!isBytes32(req.specHash)) {
      throw new ProviderRequestError(400, "invalid_request", "specHash must be a 32-byte hex string");
    }
    if (req.serviceDescription !== undefined) {
      const desc = req.serviceDescription.trim();
      if (!desc || desc.length > 1_000 || hashRfqSpec(desc).toLowerCase() !== req.specHash.toLowerCase()) {
        throw new ProviderRequestError(400, "spec_hash_mismatch", `serviceDescription does not match specHash for RFQ #${req.rfqId}`);
      }
    }

    const replaceQuote = Boolean(req.replaceQuote);
    const requestedRevision = req.revision ?? (replaceQuote ? -1 : 0);
    if (!Number.isSafeInteger(requestedRevision) || (replaceQuote ? requestedRevision < 1 : requestedRevision < 0)) {
      throw new ProviderRequestError(
        400,
        "invalid_revision",
        replaceQuote
          ? "Explicit quote replacement requires a positive integer revision (>= 1) strictly greater than the previous revision."
          : "revision must be a non-negative integer.",
      );
    }
    if (replaceQuote) {
      assertRevisionAuthorized(req, internalSellerCall);
    } else if (req.revision !== undefined && req.revision > 0) {
      throw new ProviderRequestError(
        400,
        "invalid_revision",
        "Non-zero revision requires explicit replaceQuote: true with seller revision authorization.",
      );
    }

    const key = requestIdentityKey(chainId, options.seller.rfqAddress, req.rfqId, profile.sellerAddress);
    const reqSpecLower = req.specHash.toLowerCase();

    const existingFlight = quoteInFlight.get(key);
    if (existingFlight) {
      if (existingFlight.specHash !== reqSpecLower) {
        throw new ProviderRequestError(409, "spec_hash_conflict", `specHash mismatch for in-flight quote on RFQ #${req.rfqId}`);
      }
      if (existingFlight.replaceQuote !== replaceQuote || existingFlight.revision !== requestedRevision) {
        throw new ProviderRequestError(
          409,
          "quote_in_flight",
          `Another quote submission for RFQ #${req.rfqId} is already in flight; wait before submitting a revision.`,
        );
      }
      return existingFlight.promise;
    }

    const work = (async (): Promise<DemoProviderQuoteResponse> => {
      // An unbroadcast attempt at nonce N that is rolled back stays durable (never saved away on its own) until the
      // replacement's write-ahead entry, pinned to the same N, overwrites it in one save. Until then every exit puts the
      // original entry back, so a crash or failed save can never forget that N may carry an unseen broadcast.
      let rolledBackOriginal: ProviderQuoteJournalEntry | undefined;
      let reservationCommitted = false;
      try {
      const rfqId = BigInt(req.rfqId);
      let record = await options.seller.getRfq(rfqId);
      if (record.specHash.toLowerCase() !== reqSpecLower) {
        throw new ProviderRequestError(409, "spec_hash_conflict", `specHash mismatch against on-chain RFQ #${rfqId}`);
      }
      let myState = record.sellerStates.find((s) => isAddressEqual(s.seller, profile.sellerAddress));
      let prior = Object.hasOwn(journal.entries, key) ? journal.entries[key]! : undefined;
      // Set when an unbroadcast attempt at nonce N is rolled back: the replacement attempt MUST be pinned to N (never a
      // fresh read), so it and any unseen earlier broadcast compete for the same nonce.
      let rolledBackNonce: number | undefined;

      // 1. Validate immutable specHash against any prior journal entry.
      if (prior && prior.specHash.toLowerCase() !== reqSpecLower) {
        throw new ProviderRequestError(
          409,
          "spec_hash_conflict",
          `Request specHash conflicts with previously journaled specHash for RFQ #${req.rfqId}`,
        );
      }

      // 2. Reconcile any pending / unknown prior transaction BEFORE ever signing another tx!
      if (prior && (prior.status === "pending" || prior.status === "unknown")) {
        if (!prior.txHash) {
          // Write-ahead attempt crashed or disconnected before txHash was observed:
          // check if on-chain state already proves the attempt landed with a new quoteHandle.
          const baselineHandle = prior.lastConfirmed?.quoteHandle?.toLowerCase() ?? null;
          if (myState?.quoted && myState.quoteHandle.toLowerCase() !== baselineHandle) {
            prior.status = "confirmed";
            prior.blockNumber = null;
            prior.quoteHandle = myState.quoteHandle;
            prior.lastConfirmed = null;
            prior.updatedAt = new Date().toISOString();
            await persistJournal();
          } else if (
            options.pendingNonce &&
            typeof prior.nonceAtWriteAhead === "number" &&
            (await readPendingNonce()) === prior.nonceAtWriteAhead
          ) {
            // Nothing was broadcast from this wallet since the write-ahead: roll the attempt back and quote normally.
            rolledBackNonce = prior.nonceAtWriteAhead;
            rolledBackOriginal = { ...prior };
            if (prior.lastConfirmed) {
              const lc = prior.lastConfirmed;
              journal.entries[key] = {
                chainId: prior.chainId,
                rfqAddress: prior.rfqAddress,
                rfqId: prior.rfqId,
                sellerAddress: prior.sellerAddress,
                specHash: prior.specHash,
                revision: lc.revision,
                status: "confirmed",
                txHash: lc.txHash,
                blockNumber: lc.blockNumber,
                quoteHandle: lc.quoteHandle,
                replaced: lc.replaced,
                updatedAt: new Date().toISOString(),
              };
            } else {
              delete journal.entries[key];
            }
            // In memory only: see rolledBackOriginal. INVARIANT: no `await` may run between this mutation and the
            // write-ahead save below (which carries the same nonce), or a concurrent save could persist the rolled-back
            // state and erase the reservation of nonce N.
            prior = Object.hasOwn(journal.entries, key) ? journal.entries[key]! : undefined;
          } else {
            throw new ProviderRequestError(
              409,
              "quote_tx_unknown",
              `Previous quote attempt for RFQ #${req.rfqId} has unknown outcome (no txHash recorded); failing closed without resubmitting.`,
            );
          }
        } else {
          if (!options.recoverTx) {
            throw new ProviderRequestError(
              409,
              prior.status === "pending" ? "quote_tx_pending" : "quote_tx_unknown",
              `Previous quote tx ${prior.txHash} for RFQ #${req.rfqId} is ${prior.status} and cannot be reconciled; refusing to resubmit.`,
              prior.txHash,
            );
          }
          const rec = await options.recoverTx(prior.txHash);
          if (rec.state === "confirmed") {
            // Re-read authoritative on-chain RFQ state AFTER receipt confirmation so quoteHandle is never stale.
            const postRecord = await options.seller.getRfq(rfqId);
            record = postRecord;
            myState = postRecord.sellerStates.find((s) => isAddressEqual(s.seller, profile.sellerAddress));
            const evMatch = rec.events.quotesSubmitted.find(
              (ev) => ev.rfqId === rfqId && isAddressEqual(ev.seller, profile.sellerAddress),
            );
            const handle = myState?.quoted ? myState.quoteHandle : prior.quoteHandle;
            if (!handle || !isBytes32(handle)) {
              throw new ProviderRequestError(
                409,
                "quote_tx_unknown",
                `Previous quote tx ${prior.txHash} confirmed but on-chain quoteHandle is unavailable; failing closed.`,
                prior.txHash,
              );
            }
            prior.status = "confirmed";
            prior.blockNumber = rec.receipt.blockNumber.toString();
            prior.quoteHandle = handle;
            if (evMatch) prior.replaced = evMatch.replaced;
            prior.lastConfirmed = null;
            prior.updatedAt = new Date().toISOString();
            await persistJournal();
            // Fall through to confirmed-state handling below (returns idempotent replay or checks replacement).
          } else if (rec.state === "reverted") {
            if (prior.lastConfirmed) {
              // Restore the prior confirmed revision/txHash so a reverted replacement NEVER wipes confirmed history!
              prior.revision = prior.lastConfirmed.revision;
              prior.txHash = prior.lastConfirmed.txHash;
              prior.blockNumber = prior.lastConfirmed.blockNumber;
              prior.quoteHandle = prior.lastConfirmed.quoteHandle;
              prior.replaced = prior.lastConfirmed.replaced;
              prior.status = "confirmed";
              prior.lastConfirmed = null;
              prior.updatedAt = new Date().toISOString();
              await persistJournal();
            } else {
              prior.status = "reverted";
              prior.updatedAt = new Date().toISOString();
              await persistJournal();
              // Safe recovery permitted below!
            }
          } else if (rec.state === "pending") {
            prior.status = "pending";
            prior.updatedAt = new Date().toISOString();
            await persistJournal();
            throw new ProviderRequestError(
              409,
              "quote_tx_pending",
              `Previous quote tx ${prior.txHash} for RFQ #${req.rfqId} is still pending in the mempool; refusing duplicate submission.`,
              prior.txHash,
            );
          } else if (
            myState?.quoted &&
            myState.quoteHandle.toLowerCase() !== (prior.lastConfirmed?.quoteHandle?.toLowerCase() ?? null)
          ) {
            // The recorded tx is unknown (e.g. it lost a same-nonce race), but the chain already holds a new quote from
            // this seller: record it as confirmed. Nothing is sent.
            prior.status = "confirmed";
            prior.txHash = null;
            prior.blockNumber = null;
            prior.quoteHandle = myState.quoteHandle;
            prior.lastConfirmed = null;
            prior.updatedAt = new Date().toISOString();
            await persistJournal();
          } else {
            prior.status = "unknown";
            prior.updatedAt = new Date().toISOString();
            await persistJournal();
            throw new ProviderRequestError(
              409,
              "quote_tx_unknown",
              `Previous quote tx ${prior.txHash} for RFQ #${req.rfqId} has unknown on-chain outcome (${rec.reason}); failing closed without resubmitting.`,
              prior.txHash,
            );
          }
        }
      }

      // 3. Authoritative confirmed-state check (journal OR on-chain after process restart without journal).
      const confirmedEntry = prior && prior.status === "confirmed" ? prior : undefined;
      let baselineConfirmed: ProviderConfirmedQuoteSnapshot | null = null;
      if (confirmedEntry) {
        const latestHandle = myState?.quoted ? myState.quoteHandle : confirmedEntry.quoteHandle!;
        if (latestHandle && confirmedEntry.quoteHandle && latestHandle.toLowerCase() !== confirmedEntry.quoteHandle.toLowerCase()) {
          // On-chain handle changed externally (e.g. direct Seller Portal tx): clear stale txHash/blockNumber so pair stays consistent.
          confirmedEntry.quoteHandle = latestHandle;
          confirmedEntry.txHash = null;
          confirmedEntry.blockNumber = null;
          confirmedEntry.updatedAt = new Date().toISOString();
          await persistJournal();
        }
        if (!replaceQuote) {
          // Identical retry (same specHash, no replaceQuote): return idempotent response with ZERO new tx!
          return buildResponse(confirmedEntry, true);
        }
        if (requestedRevision <= confirmedEntry.revision) {
          throw new ProviderRequestError(
            409,
            "stale_revision",
            `Quote replacement revision ${requestedRevision} must be strictly greater than confirmed revision ${confirmedEntry.revision}.`,
          );
        }
        baselineConfirmed = {
          revision: confirmedEntry.revision,
          txHash: confirmedEntry.txHash,
          blockNumber: confirmedEntry.blockNumber,
          quoteHandle: confirmedEntry.quoteHandle!,
          replaced: confirmedEntry.replaced,
        };
      } else if (myState?.quoted) {
        // Seller already quoted on chain (e.g., process restarted without journal file, or quoted via Seller Portal).
        const synced: ProviderQuoteJournalEntry = {
          chainId,
          rfqAddress: options.seller.rfqAddress,
          rfqId: req.rfqId,
          sellerAddress: profile.sellerAddress,
          specHash: req.specHash,
          revision: 0,
          status: "confirmed",
          txHash: null,
          blockNumber: null,
          quoteHandle: myState.quoteHandle,
          replaced: false,
          updatedAt: new Date().toISOString(),
        };
        journal.entries[key] = synced;
        await persistJournal();
        if (!replaceQuote) {
          return buildResponse(synced, true);
        }
        if (requestedRevision <= synced.revision) {
          throw new ProviderRequestError(
            409,
            "stale_revision",
            `Quote replacement revision ${requestedRevision} must be at least 1 for an existing on-chain quote.`,
          );
        }
        baselineConfirmed = {
          revision: synced.revision,
          txHash: synced.txHash,
          blockNumber: synced.blockNumber,
          quoteHandle: synced.quoteHandle!,
          replaced: synced.replaced,
        };
      }

      // 4. Pre-flight RFQ lifecycle & seller authorization checks BEFORE computing quote or writing write-ahead journal.
      if (record.status !== "open") {
        throw new ProviderRequestError(409, "not_open", `RFQ #${req.rfqId} is ${record.status}; quotes can only be submitted while open.`);
      }
      if (!myState) {
        throw new ProviderRequestError(403, "unauthorized_seller", `Seller ${profile.sellerAddress} is not invited to RFQ #${req.rfqId}.`);
      }
      if (!myState.authorized) {
        throw new ProviderRequestError(403, "unauthorized_seller", `Seller ${profile.sellerAddress} is not authorized for RFQ #${req.rfqId}.`);
      }

      // 5. Write-ahead journal entry BEFORE broadcasting so a crash or RPC disconnect mid-broadcast fails closed!
      const amount =
        typeof options.quoteAmount === "function" ? options.quoteAmount(req, record) : options.quoteAmount;

      const nonceAtWriteAhead =
        rolledBackNonce !== undefined ? rolledBackNonce : options.pendingNonce ? await readPendingNonce() : undefined;
      const priorBackup =
        rolledBackOriginal ?? (Object.hasOwn(journal.entries, key) ? { ...journal.entries[key]! } : undefined);
      let submittedTxHash: Hex | null = null;
      const pendingEntry: ProviderQuoteJournalEntry = {
        chainId,
        rfqAddress: options.seller.rfqAddress,
        rfqId: req.rfqId,
        sellerAddress: profile.sellerAddress,
        specHash: req.specHash,
        revision: requestedRevision,
        status: "pending",
        txHash: null,
        blockNumber: null,
        quoteHandle: baselineConfirmed?.quoteHandle ?? null,
        replaced: Boolean(replaceQuote || baselineConfirmed),
        ...(baselineConfirmed ? { lastConfirmed: baselineConfirmed } : {}),
        ...(nonceAtWriteAhead !== undefined ? { nonceAtWriteAhead } : {}),
        updatedAt: new Date().toISOString(),
      };
      journal.entries[key] = pendingEntry;
      try {
        await persistJournal();
        reservationCommitted = true;
      } catch (err) {
        if (priorBackup) journal.entries[key] = priorBackup;
        else delete journal.entries[key];
        // Best effort: if a concurrent save for another RFQ already captured this unsent pending entry, overwrite it.
        await persistJournal().catch(() => undefined);
        throw err;
      }

      let submitted: SubmitQuoteResult;
      try {
        submitted = await options.seller.submitQuote(rfqId, amount, {
          // Pinned to the nonce recorded at write-ahead: an attempt that went out unseen and any retry after a
          // rollback compete for the same nonce, so at most one of them can ever be mined.
          ...(nonceAtWriteAhead !== undefined ? { nonce: nonceAtWriteAhead } : {}),
          onSubmitted: (txHash) => {
            submittedTxHash = txHash;
            pendingEntry.txHash = txHash;
            pendingEntry.status = "pending";
            pendingEntry.updatedAt = new Date().toISOString();
            journal.entries[key] = pendingEntry;
            // Keep in-memory txHash tracked; the final persist after confirmation (queued behind this one) fails
            // closed if storage stays unwritable.
            void persistJournal().catch(() => undefined);
          },
        });
      } catch (e) {
        const reverted = isDefinitiveRevert(e);
        if (submittedTxHash) {
          if (reverted && baselineConfirmed) {
            // Reverted replacement: restore last confirmed quote revision/txHash cleanly!
            journal.entries[key] = {
              chainId,
              rfqAddress: options.seller.rfqAddress,
              rfqId: req.rfqId,
              sellerAddress: profile.sellerAddress,
              specHash: req.specHash,
              revision: baselineConfirmed.revision,
              status: "confirmed",
              txHash: baselineConfirmed.txHash,
              blockNumber: baselineConfirmed.blockNumber,
              quoteHandle: baselineConfirmed.quoteHandle,
              replaced: baselineConfirmed.replaced,
              updatedAt: new Date().toISOString(),
            };
          } else {
            pendingEntry.txHash = submittedTxHash;
            pendingEntry.status = reverted ? "reverted" : "unknown";
            pendingEntry.updatedAt = new Date().toISOString();
            journal.entries[key] = pendingEntry;
          }
          try {
            await persistJournal();
          } catch {
            // Preserve original error while keeping in-memory state fail-closed.
          }
        } else if (isDefinitivePreBroadcastError(e) && nonceAtWriteAhead !== undefined) {
          // A "revert" can also come back from a send that another node already accepted. With a recorded nonce, keep
          // the attempt (unknown, no txHash, nonce N): the next request rolls it back only if N is still unused.
          pendingEntry.status = "unknown";
          pendingEntry.txHash = null;
          pendingEntry.updatedAt = new Date().toISOString();
          journal.entries[key] = pendingEntry;
          try {
            await persistJournal();
          } catch {
            // Preserve original error; storage still holds the write-ahead entry with the same nonce.
          }
        } else if (isDefinitivePreBroadcastError(e)) {
          // Definitive pre-broadcast validation/revert error: safely roll back the write-ahead entry.
          if (priorBackup) journal.entries[key] = priorBackup;
          else delete journal.entries[key];
          try {
            await persistJournal();
          } catch {
            // Preserve original error.
          }
        } else {
          // Unknown failure before onSubmitted hook fired (e.g. RPC disconnect/timeout mid-broadcast):
          // re-check on-chain state; if not yet confirmed, persist status="unknown" so retries fail closed!
          const recheck = await options.seller.getRfq(rfqId).catch(() => null);
          const reState = recheck?.sellerStates.find((s) => isAddressEqual(s.seller, profile.sellerAddress));
          if (
            reState?.quoted &&
            reState.quoteHandle.toLowerCase() !== (baselineConfirmed?.quoteHandle?.toLowerCase() ?? null)
          ) {
            const recovered: ProviderQuoteJournalEntry = {
              chainId,
              rfqAddress: options.seller.rfqAddress,
              rfqId: req.rfqId,
              sellerAddress: profile.sellerAddress,
              specHash: req.specHash,
              revision: requestedRevision,
              status: "confirmed",
              txHash: null,
              blockNumber: null,
              quoteHandle: reState.quoteHandle,
              replaced: Boolean(replaceQuote || baselineConfirmed),
              updatedAt: new Date().toISOString(),
            };
            journal.entries[key] = recovered;
            try {
              await persistJournal();
            } catch {
              // ignore secondary write error
            }
            return buildResponse(recovered, false);
          }
          pendingEntry.status = "unknown";
          pendingEntry.txHash = null;
          pendingEntry.updatedAt = new Date().toISOString();
          journal.entries[key] = pendingEntry;
          try {
            await persistJournal();
          } catch {
            // Preserve original error while keeping fail-closed in-memory unknown entry.
          }
        }
        throw e;
      }

      const finalEntry: ProviderQuoteJournalEntry = {
        chainId,
        rfqAddress: options.seller.rfqAddress,
        rfqId: rfqId.toString(),
        sellerAddress: profile.sellerAddress,
        specHash: req.specHash,
        revision: requestedRevision,
        status: "confirmed",
        txHash: submitted.txHash,
        blockNumber: submitted.blockNumber.toString(),
        quoteHandle: submitted.quoteHandle,
        replaced: submitted.replaced,
        updatedAt: new Date().toISOString(),
      };
      journal.entries[key] = finalEntry;
      // Always attempt final journal persist even if an earlier onSubmitted write failed transiently.
      await persistJournal();
      return buildResponse(finalEntry, false);
      } finally {
        if (rolledBackOriginal && !reservationCommitted) journal.entries[key] = rolledBackOriginal;
      }
    })();

    quoteInFlight.set(key, {
      specHash: reqSpecLower,
      replaceQuote,
      revision: requestedRevision,
      promise: work,
    });
    try {
      return await work;
    } finally {
      quoteInFlight.delete(key);
    }
  }

  return {
    profile,

    handleQuote(req, context) {
      return handleQuoteInternal(req, Boolean(context?.internalSellerCall));
    },

    replaceQuote(req) {
      return handleQuoteInternal({ ...req, replaceQuote: true }, true);
    },

    async handleDeliver(req) {
      assertRfqMatch(req.rfqAddress, req.chainId);
      if (!/^[1-9][0-9]{0,30}$/.test(req.rfqId)) {
        return {
          status: 400,
          body: {
            providerId: profile.id,
            providerName: profile.name,
            sellerAddress: profile.sellerAddress,
            rfqId: req.rfqId,
            delivered: false,
            verifiedPositivePayout: false,
            demoLocalProvider: true,
            reason: "invalid_request",
            message: "Invalid rfqId.",
          },
        };
      }
      const rfqId = BigInt(req.rfqId);
      const record = await options.seller.getRfq(rfqId);
      if (record.specHash.toLowerCase() !== req.specHash.toLowerCase()) {
        return {
          status: 400,
          body: {
            providerId: profile.id,
            providerName: profile.name,
            sellerAddress: profile.sellerAddress,
            rfqId: rfqId.toString(),
            delivered: false,
            verifiedPositivePayout: false,
            demoLocalProvider: true,
            reason: "invalid_request",
            message: "specHash does not match the on-chain RFQ.",
          },
        };
      }
      const invited = record.sellers.some((s) => isAddressEqual(s, profile.sellerAddress));
      if (!invited) {
        return {
          status: 402,
          body: {
            providerId: profile.id,
            providerName: profile.name,
            sellerAddress: profile.sellerAddress,
            rfqId: rfqId.toString(),
            delivered: false,
            verifiedPositivePayout: false,
            demoLocalProvider: true,
            reason: "unauthorized_seller",
            message: "This provider is not an invited seller on this RFQ. Delivery refused.",
          },
        };
      }
      if (record.status !== "settled") {
        return {
          status: 402,
          body: {
            providerId: profile.id,
            providerName: profile.name,
            sellerAddress: profile.sellerAddress,
            rfqId: rfqId.toString(),
            delivered: false,
            verifiedPositivePayout: false,
            demoLocalProvider: true,
            reason: "not_settled",
            message: `RFQ #${rfqId} is ${record.status}, not settled. Delivery refused.`,
          },
        };
      }
      if (options.assertSettledFinal) {
        await options.assertSettledFinal(rfqId, options.seller.rfqAddress);
      }

      const verification = await options.seller.verifyOwnPayout(rfqId);
      if (!verification.quoted) {
        return {
          status: 402,
          body: {
            providerId: profile.id,
            providerName: profile.name,
            sellerAddress: profile.sellerAddress,
            rfqId: rfqId.toString(),
            delivered: false,
            verifiedPositivePayout: false,
            demoLocalProvider: true,
            reason: "not_quoted",
            message: "This provider did not submit a quote for this RFQ. Delivery refused.",
          },
        };
      }
      if (!verification.deliveryAuthorized || verification.payout <= 0n) {
        return {
          status: 402,
          body: {
            providerId: profile.id,
            providerName: profile.name,
            sellerAddress: profile.sellerAddress,
            rfqId: rfqId.toString(),
            delivered: false,
            verifiedPositivePayout: false,
            demoLocalProvider: true,
            reason: "zero_payout",
            message:
              "Verified decrypted payout is 0 (lost auction, cap exceeded, tripwire locked, or insufficient owner balance). Delivery refused.",
          },
        };
      }

      const rawReport = options.buildReport ? options.buildReport(req, verification) : defaultReport(profile, req);
      const report = {
        ...rawReport,
        specHash: req.specHash,
        generatedForRfq: rfqId.toString(),
      };
      if (options.onDelivered) {
        await options.onDelivered({
          chainId,
          rfqAddress: options.seller.rfqAddress,
          rfqId: rfqId.toString(),
          specHash: req.specHash,
          sellerAddress: profile.sellerAddress,
          payoutHandle: verification.payoutHandle,
          report,
        });
      }
      return {
        status: 200,
        body: {
          providerId: profile.id,
          providerName: profile.name,
          sellerAddress: profile.sellerAddress,
          rfqId: rfqId.toString(),
          delivered: true,
          verifiedPositivePayout: true,
          demoLocalProvider: true,
          report,
        },
      };
    },
  };
}

export interface RunningDemoProviderServer {
  readonly profile: DemoProviderProfile;
  readonly baseUrl: string;
  /** Required bearer token for POST /quote and POST /deliver (null only if `allowUnauthenticated: true` was explicitly set). */
  readonly authToken: string | null;
  readonly server: http.Server;
  close(): Promise<void>;
}

export interface StartDemoProviderServerOptions {
  readonly port?: number;
  /**
   * Bearer token required on POST /quote and POST /deliver (`Authorization: Bearer <token>`).
   * Secure by default: if omitted (and `allowUnauthenticated` is not true), a random 32-byte token is generated
   * and returned on `RunningDemoProviderServer.authToken`. Empty/whitespace strings throw immediately.
   */
  readonly authToken?: string;
  /** Explicit opt-out for local legacy tests only; defaults to `false` (authenticated). */
  readonly allowUnauthenticated?: boolean;
}

const MAX_REQ_BYTES = 16_384;

class PayloadTooLargeError extends Error {
  constructor() {
    super("request body too large");
  }
}

class InvalidJsonError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidJsonError";
  }
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let total = 0;
    let tooLarge = false;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      if (tooLarge) return;
      total += c.length;
      if (total > MAX_REQ_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      if (tooLarge) {
        reject(new PayloadTooLargeError());
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(new InvalidJsonError("JSON body must be an object"));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch (e) {
        reject(new InvalidJsonError((e as Error)?.message ?? "invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function extractBearerToken(req: http.IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.startsWith("Bearer ")) {
    const token = auth.slice(7).trim();
    if (token) return token;
  }
  const alt = req.headers["x-stipend-provider-token"];
  if (typeof alt === "string" && alt.trim()) return alt.trim();
  return null;
}

/** Starts a standalone local HTTP server (127.0.0.1) for one independent demo provider. */
/**
 * Validates and handles one `/quote` or `/deliver` request body for `provider`, mapping every error to the same HTTP
 * status and redacted JSON body as `startDemoProviderServer`. Callers authenticate the request first. Never throws.
 */
export async function handleProviderHttpRequest(
  provider: DemoProviderInstance,
  path: "/quote" | "/deliver",
  body: Record<string, unknown>,
  revisionAuthToken?: string,
): Promise<{ readonly status: number; readonly body: unknown }> {
  try {
    if (
      typeof body.rfqId !== "string" ||
      typeof body.rfqAddress !== "string" ||
      !isAddress(body.rfqAddress) ||
      typeof body.specHash !== "string" ||
      !isHex(body.specHash) ||
      body.specHash.length !== 66
    ) {
      return { status: 400, body: { error: "invalid_request", message: "rfqId, rfqAddress (address), and specHash (bytes32) are required" } };
    }
    if (body.chainId !== undefined && (typeof body.chainId !== "number" || !Number.isInteger(body.chainId) || body.chainId <= 0)) {
      return { status: 400, body: { error: "invalid_request", message: "chainId must be a positive integer when provided" } };
    }
    const reqChainId = body.chainId as number | undefined;
    if (path === "/quote") {
      if (body.serviceDescription !== undefined && (typeof body.serviceDescription !== "string" || body.serviceDescription.length > 1_000)) {
        return { status: 400, body: { error: "invalid_request", message: "serviceDescription must be a string <= 1000 characters" } };
      }
      if (body.replaceQuote !== undefined && typeof body.replaceQuote !== "boolean") {
        return { status: 400, body: { error: "invalid_request", message: "replaceQuote must be a boolean when provided" } };
      }
      if (body.revision !== undefined && (typeof body.revision !== "number" || !Number.isInteger(body.revision))) {
        return { status: 400, body: { error: "invalid_request", message: "revision must be an integer when provided" } };
      }
      const out = await provider.handleQuote({
        rfqId: body.rfqId,
        rfqAddress: body.rfqAddress,
        specHash: body.specHash,
        ...(reqChainId !== undefined ? { chainId: reqChainId } : {}),
        ...(body.serviceDescription !== undefined ? { serviceDescription: body.serviceDescription as string } : {}),
        ...(body.replaceQuote !== undefined ? { replaceQuote: body.replaceQuote as boolean } : {}),
        ...(body.revision !== undefined ? { revision: body.revision as number } : {}),
        ...(revisionAuthToken !== undefined ? { revisionAuthToken } : {}),
      });
      return { status: 200, body: out };
    }
    const out = await provider.handleDeliver({
      rfqId: body.rfqId,
      rfqAddress: body.rfqAddress,
      specHash: body.specHash,
      ...(reqChainId !== undefined ? { chainId: reqChainId } : {}),
    });
    return { status: out.status, body: out.body };
  } catch (e) {
    if (e instanceof ProviderRequestError) {
      return {
        status: e.statusCode,
        body: { error: e.code, message: redactUrls(e.message).slice(0, 220), ...(e.txHash ? { txHash: e.txHash } : {}) },
      };
    }
    if (isDefinitiveRevert(e)) {
      const rawMsg = String((e as Error)?.message ?? e).split("\n")[0]!;
      return { status: 409, body: { error: "contract_revert", message: redactUrls(rawMsg).slice(0, 200) } };
    }
    const statusCode = e instanceof StipendError && e.code === "transaction_failed" ? 502 : 500;
    const rawMsg = String((e as Error)?.message ?? e).split("\n")[0]!;
    return { status: statusCode, body: { error: "provider_error", message: redactUrls(rawMsg).slice(0, 200) } };
  }
}

export async function startDemoProviderServer(
  provider: DemoProviderInstance,
  portOrOptions: number | StartDemoProviderServerOptions = 0,
): Promise<RunningDemoProviderServer> {
  const opts: StartDemoProviderServerOptions =
    typeof portOrOptions === "number" ? { port: portOrOptions } : portOrOptions;
  const port = opts.port ?? 0;
  if (opts.authToken !== undefined && !opts.authToken.trim()) {
    throw new Error("authToken must be a non-empty string when provided");
  }
  const authToken = opts.authToken
    ? opts.authToken.trim()
    : opts.allowUnauthenticated === true
      ? null
      : randomBytes(32).toString("hex");

  const server = http.createServer((req, res) => {
    const send = (status: number, body: unknown, closeAfter = false) => {
      if (res.writableEnded || res.destroyed) return;
      res.statusCode = status;
      res.setHeader("content-type", "application/json");
      res.setHeader("cache-control", "no-store");
      if (closeAfter) res.setHeader("connection", "close");
      res.end(JSON.stringify(body));
    };
    const path = (req.url ?? "/").split("?")[0];
    if (req.method === "GET" && path === "/profile") {
      send(200, provider.profile);
      return;
    }
    if (req.method === "POST" && (path === "/quote" || path === "/deliver")) {
      if (authToken !== null) {
        const provided = extractBearerToken(req);
        if (!provided || !constantTimeEquals(provided, authToken)) {
          send(401, { error: "unauthorized", message: "Missing or invalid provider authorization token." }, true);
          return;
        }
      }
      const revHeader = req.headers["x-stipend-revision-token"];
      const revisionAuthToken = typeof revHeader === "string" && revHeader.trim() ? revHeader.trim() : undefined;
      void readJsonBody(req)
        .then(async (body) => {
          const out = await handleProviderHttpRequest(provider, path, body, revisionAuthToken);
          send(out.status, out.body);
        })
        .catch((e: unknown) => {
          if (e instanceof PayloadTooLargeError) {
            send(413, { error: "payload_too_large", message: "request body exceeds maximum size" }, true);
            return;
          }
          if (e instanceof InvalidJsonError) {
            send(400, { error: "invalid_request", message: "Malformed JSON request body." });
            return;
          }
          send(500, { error: "provider_error", message: "Unexpected provider error." });
        });
      return;
    }
    send(404, { error: "not_found" });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    profile: provider.profile,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    authToken,
    server,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
