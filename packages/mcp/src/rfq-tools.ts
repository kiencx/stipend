/**
 * Confidential AI Procurement MCP tools (`stipend_rfq_*`) built over `StipendRfqOperator` (operator key ONLY).
 *
 * Security & privacy boundaries:
 * - The operator has ZERO ACL grants on quotes, winner flags, caps, spending, escrow receipts, or seller payouts.
 * - Tools NEVER accept owner or seller private keys (fail closed if `port.address` is the contract owner or a seller)
 *   and NEVER return plaintext seller quotes, caps, or decrypted payouts.
 * - `FirstPrice` is always the default; `SecondPrice` requires BOTH `confirm_second_price: true` AND owner opt-in on chain.
 * - HTTP calls to providers go ONLY to pre-configured provider endpoints (`redirect: "error"`), never arbitrary URLs.
 * - All supplier-returned text and reports are wrapped in {@link isolateUntrustedText} and stripped of any leaked price/secret keys.
 * - Idempotency: `order_id` maps deterministically to `orderRef = orderRefOf(order_id)`, and an optional persistent JSON
 *   journal (keyed by `orderRef`, failing closed on corruption or wrong contract) supports safe recovery across restarts.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { getAddress, isAddress, isAddressEqual, isHex, zeroHash } from "viem";
import type { Address, Hex, PublicClient } from "viem";
import {
  RFQ_MAX_SELLERS,
  RFQ_MAX_SETTLEMENT_WINDOW,
  RFQ_MIN_SELLERS,
  StipendError,
  assessRfqLifecycle,
  getAllowance,
  hashRfqSpec,
  orderRefOf,
  recoverRfqTransaction,
  verifyStipendRfqDeployment,
} from "@stipend-protocol/sdk";
import type {
  AllowanceInfo,
  OpenRfqParams,
  OpenRfqResult,
  RfqContractState,
  RfqContractVerification,
  RfqPricingMode,
  RfqPublicRecord,
  RfqTxResult,
  SettleRfqResult,
  StipendDeployment,
  StipendRfqOperator,
  TxReceiptRecovery,
} from "@stipend-protocol/sdk";
import { SecretRegistry, isolateUntrustedText, redactUrls, stripSecrets } from "./redact.js";
import type { ToolOutput } from "./tools.js";

export interface ConfiguredProcurementProvider {
  readonly id: string;
  readonly name: string;
  readonly specialty: string;
  readonly serviceTitle: string;
  readonly sellerAddress: Address;
  /** Pre-configured provider base URL (e.g. `http://127.0.0.1:4101`). Never chosen by the AI model. */
  readonly endpointUrl: string;
  readonly demoLocalProvider: boolean;
  /** Optional bearer token authenticating MCP calls to this provider (redacted from logs/outputs). */
  readonly authToken?: string;
}

export interface RfqMcpConfig {
  readonly rfqAddress: Address;
  readonly providers: readonly ConfiguredProcurementProvider[];
  readonly explorerBaseUrl?: string;
  /** Optional local JSON file for safe retry/resume across restarts (contains public metadata & tx hashes only; never keys). */
  readonly journalPath?: string;
  /** Minimum quote window in seconds (default 15, prevents 0-second races). */
  readonly minQuoteWindowSeconds?: number;
  /** Maximum quote window in seconds (default 86 400 = 24 h). */
  readonly maxQuoteWindowSeconds?: number;
}

/** Port abstracting the operator client + read-only chain helpers (real SDK in production, fake in unit tests). */
export interface RfqOperatorPort {
  readonly address: Address;
  readonly rfqAddress: Address;
  readonly deployment: StipendDeployment;
  /** Cryptographic runtime bytecode + FHEVM storage authenticity check (H-01). Required and fail-closed. */
  verifyContract(): Promise<RfqContractVerification>;
  getState(): Promise<RfqContractState>;
  getRfq(rfqId: bigint): Promise<RfqPublicRecord>;
  listRfqs(limit?: number): Promise<RfqPublicRecord[]>;
  getOrderHolder(orderRef: Hex): Promise<bigint>;
  isSellerApproved(seller: Address): Promise<{ readonly approved: boolean; readonly epoch: bigint }>;
  getBoundAllowance(allowanceId: bigint): Promise<{
    readonly allowance: AllowanceInfo;
    readonly viewers: readonly Address[];
    readonly escrowAllowed: boolean;
  }>;
  getChainTimestamp(): Promise<number>;
  openRfq(params: OpenRfqParams, hooks?: { onSubmitted?: (hash: Hex) => void }): Promise<OpenRfqResult>;
  settle(rfqId: bigint, hooks?: { onSubmitted?: (hash: Hex) => void }): Promise<SettleRfqResult>;
  cancel(rfqId: bigint, hooks?: { onSubmitted?: (hash: Hex) => void }): Promise<RfqTxResult>;
  recoverTx(txHash: Hex): Promise<TxReceiptRecovery>;
}

/** Builds a production {@link RfqOperatorPort} from `createStipendRfqOperator` + `publicClient`. */
export function createRfqOperatorPort(operator: StipendRfqOperator, publicClient: PublicClient): RfqOperatorPort {
  return {
    address: operator.address,
    rfqAddress: operator.rfqAddress,
    deployment: operator.deployment,
    verifyContract: () => verifyStipendRfqDeployment(publicClient, operator.rfqAddress, { deployment: operator.deployment }),
    getState: () => operator.getState(),
    getRfq: (rfqId) => operator.getRfq(rfqId),
    listRfqs: (limit) => operator.listRfqs(limit),
    getOrderHolder: (orderRef) => operator.getOrderHolder(orderRef),
    async isSellerApproved(seller) {
      const { stipendRfqAbi } = await import("@stipend-protocol/sdk");
      const [approved, epoch] = await Promise.all([
        publicClient.readContract({ address: operator.rfqAddress, abi: stipendRfqAbi, functionName: "approvedSeller", args: [seller] }),
        publicClient.readContract({ address: operator.rfqAddress, abi: stipendRfqAbi, functionName: "sellerEpoch", args: [seller] }),
      ]);
      return { approved, epoch };
    },
    async getBoundAllowance(allowanceId) {
      const { stipendAbi } = await import("@stipend-protocol/sdk");
      const state = await operator.getState();
      const dep: StipendDeployment = { ...operator.deployment, stipend: state.stipend, token: state.token };
      const [allowance, viewers, escrowAllowed] = await Promise.all([
        getAllowance(publicClient, dep, allowanceId),
        publicClient.readContract({ address: state.stipend, abi: stipendAbi, functionName: "getViewers", args: [allowanceId] }),
        publicClient.readContract({
          address: state.stipend,
          abi: stipendAbi,
          functionName: "isMerchantAllowed",
          args: [allowanceId, operator.rfqAddress],
        }),
      ]);
      return { allowance, viewers, escrowAllowed };
    },
    async getChainTimestamp() {
      const b = await publicClient.getBlock({ blockTag: "latest" });
      return Number(b.timestamp);
    },
    openRfq: (p, hooks) => operator.openRfq(p, hooks),
    settle: (id, hooks) => operator.settle(id, hooks),
    cancel: (id, hooks) => operator.cancel(id, hooks),
    recoverTx: async (txHash) => {
      const state = await operator.getState();
      return recoverRfqTransaction(publicClient, txHash, operator.rfqAddress, state.stipend);
    },
  };
}

interface JournalRecord {
  readonly orderId: string;
  readonly orderRef: Hex;
  readonly specHash: Hex;
  readonly serviceDescription?: string;
  readonly sellers: readonly Address[];
  readonly pricing: RfqPricingMode;
  rfqId?: string;
  openTxHash?: Hex;
  openStatus: "submitted" | "confirmed" | "failed";
  quoteTxs: Record<string, { readonly providerId: string; readonly sellerAddress: Address; readonly txHash: Hex; readonly replaced: boolean }>;
  settleTxHash?: Hex;
  settleStatus?: "submitted" | "confirmed" | "failed";
  stipendInvoiceId?: Hex;
  deliveryChecked?: boolean;
  deliveredByProviderId?: string;
  updatedAt: string;
}

interface JournalFile {
  readonly version: 1;
  readonly rfqAddress: Address;
  /** Keyed strictly by lowercase `orderRef` (0x + 64 hex chars), never raw user input. */
  readonly orders: Record<string, JournalRecord>;
}

const DEFAULT_EXPLORER = "https://testnet.bscscan.com";
// Above the hosted providers' 60 s function limit, so the agent sees the provider's own answer (or its replayable
// outcome) rather than abandoning a quote that is still landing.
const PROVIDER_TIMEOUT_MS = 75_000;
const MAX_PROVIDER_BODY_BYTES = 32_768;
const SAFE_PROVIDER_ERROR_CODES = new Set([
  "unauthorized",
  "unauthorized_revision",
  "quote_tx_pending",
  "quote_tx_unknown",
  "quote_in_flight",
  "spec_hash_conflict",
  "stale_revision",
  "wrong_chain",
  "wrong_contract",
  "journal_write_failed",
  "invalid_request",
  "not_open",
  "unauthorized_seller",
  // Hosted (serverless) providers: retry shortly / not configured / storage or RPC temporarily down.
  "provider_busy",
  "provider_unavailable",
  "journal_unavailable",
  "chain_read_failed",
]);

/** Fields a hostile/malformed provider MUST NEVER be allowed to sneak to the AI model. */
const FORBIDDEN_PROVIDER_FIELDS = new Set([
  "quote",
  "price",
  "amount",
  "payout",
  "plaintextquote",
  "plaintext_quote",
  "quoteamount",
  "quote_amount",
  "decryptedpayout",
  "decrypted_payout",
  "decryptedamount",
  "decrypted_amount",
  "cap",
  "caps",
  "pertxcap",
  "per_tx_cap",
  "periodcap",
  "period_cap",
  "privatekey",
  "private_key",
  "ownerkey",
  "owner_key",
  "sellerkey",
  "seller_key",
  "x-payment",
  "secret",
]);

function hasForbiddenProviderField(obj: unknown): string[] {
  const hits = new Set<string>();
  const walk = (v: unknown, depth: number) => {
    if (depth > 8 || !v || typeof v !== "object") return;
    if (Array.isArray(v)) {
      for (const item of v) walk(item, depth + 1);
      return;
    }
    for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
      if (FORBIDDEN_PROVIDER_FIELDS.has(k.toLowerCase())) hits.add(k);
      walk(child, depth + 1);
    }
  };
  walk(obj, 0);
  return [...hits];
}

function parsePositiveId(raw: string | number, label: string): bigint {
  if (typeof raw === "number") {
    if (!Number.isSafeInteger(raw) || raw <= 0) {
      throw new RfqToolInputError(`${label} must be a positive safe integer`);
    }
    return BigInt(raw);
  }
  const s = String(raw).trim();
  if (!/^[1-9][0-9]{0,30}$/.test(s)) throw new RfqToolInputError(`${label} must be a positive integer`);
  return BigInt(s);
}

export class RfqToolInputError extends Error {}

function isValidBytes32(v: unknown): v is Hex {
  return typeof v === "string" && isHex(v) && v.length === 66;
}

const PROVIDER_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const POSITIVE_ID_RE = /^[1-9][0-9]{0,30}$/;

function isValidProviderId(v: unknown): v is string {
  return typeof v === "string" && PROVIDER_ID_RE.test(v) && !PROTO_KEYS.has(v);
}

function sellersMatch(a: readonly Address[], b: readonly Address[]): boolean {
  return a.length === b.length && a.every((addr, i) => isAddressEqual(addr, b[i]!));
}

const ALLOWED_NON_DELIVERY_REASONS = new Set([
  "zero_payout",
  "not_settled",
  "not_quoted",
  "unauthorized_seller",
]);

function normalizeNonDeliveryReason(json: Record<string, unknown> | null, status: number): string {
  if (
    status === 402 &&
    json?.delivered === false &&
    json?.verifiedPositivePayout !== true &&
    typeof json.reason === "string" &&
    ALLOWED_NON_DELIVERY_REASONS.has(json.reason)
  ) {
    return json.reason;
  }
  return `http_${status}`;
}

async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) {
    const t = await res.text();
    return t.length > maxBytes ? t.slice(0, maxBytes) : t;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        chunks.push(value.subarray(0, maxBytes - total));
        total = maxBytes;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8");
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function loadJournalStrict(journalPath: string, expectedRfqAddress: Address): JournalFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(journalPath, "utf8")) as unknown;
  } catch (e) {
    throw new Error(`Refusing to start with corrupt RFQ journal at ${journalPath}: ${(e as Error).message}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`Refusing to start: RFQ journal at ${journalPath} must be a JSON object`);
  }
  if (parsed.version !== 1) {
    throw new Error(`Refusing to start: unsupported RFQ journal version at ${journalPath}`);
  }
  if (typeof parsed.rfqAddress !== "string" || !isAddress(parsed.rfqAddress)) {
    throw new Error(`Refusing to start: invalid rfqAddress in RFQ journal at ${journalPath}`);
  }
  if (!isAddressEqual(parsed.rfqAddress, expectedRfqAddress)) {
    throw new Error(
      `Refusing to start: RFQ journal at ${journalPath} belongs to ${parsed.rfqAddress}, not configured RFQ ${expectedRfqAddress}`,
    );
  }
  if (!isPlainObject(parsed.orders)) {
    throw new Error(`Refusing to start: RFQ journal at ${journalPath} has malformed 'orders' field`);
  }
  const cleanOrders: Record<string, JournalRecord> = {};
  for (const [key, val] of Object.entries(parsed.orders)) {
    if (!isPlainObject(val)) {
      throw new Error(`Refusing to start: RFQ journal entry "${key}" is not an object`);
    }
    if (
      typeof val.orderId !== "string" ||
      !isValidBytes32(val.orderRef) ||
      !isValidBytes32(val.specHash) ||
      (val.pricing !== "first_price" && val.pricing !== "second_price") ||
      !Array.isArray(val.sellers) ||
      val.sellers.some((s) => typeof s !== "string" || !isAddress(s)) ||
      (val.openStatus !== "submitted" && val.openStatus !== "confirmed" && val.openStatus !== "failed") ||
      typeof val.updatedAt !== "string" ||
      !isPlainObject(val.quoteTxs)
    ) {
      throw new Error(`Refusing to start: RFQ journal entry "${key}" is malformed`);
    }
    if (val.rfqId !== undefined && (typeof val.rfqId !== "string" || !POSITIVE_ID_RE.test(val.rfqId))) {
      throw new Error(`Refusing to start: RFQ journal entry "${key}" has invalid rfqId`);
    }
    if (val.openTxHash !== undefined && !isValidBytes32(val.openTxHash)) {
      throw new Error(`Refusing to start: RFQ journal entry "${key}" has invalid openTxHash`);
    }
    if (
      val.settleStatus !== undefined &&
      val.settleStatus !== "submitted" &&
      val.settleStatus !== "confirmed" &&
      val.settleStatus !== "failed"
    ) {
      throw new Error(`Refusing to start: RFQ journal entry "${key}" has invalid settleStatus`);
    }
    if (val.settleTxHash !== undefined && !isValidBytes32(val.settleTxHash)) {
      throw new Error(`Refusing to start: RFQ journal entry "${key}" has invalid settleTxHash`);
    }
    if (val.stipendInvoiceId !== undefined && !isValidBytes32(val.stipendInvoiceId)) {
      throw new Error(`Refusing to start: RFQ journal entry "${key}" has invalid stipendInvoiceId`);
    }
    if (val.serviceDescription !== undefined && typeof val.serviceDescription !== "string") {
      throw new Error(`Refusing to start: RFQ journal entry "${key}" has invalid serviceDescription`);
    }

    const cleanQuoteTxs: JournalRecord["quoteTxs"] = {};
    for (const [qk, qv] of Object.entries(val.quoteTxs)) {
      if (
        !isValidProviderId(qk) ||
        !isPlainObject(qv) ||
        !isValidProviderId(qv.providerId) ||
        typeof qv.sellerAddress !== "string" ||
        !isAddress(qv.sellerAddress) ||
        !isValidBytes32(qv.txHash) ||
        typeof qv.replaced !== "boolean"
      ) {
        throw new Error(`Refusing to start: RFQ journal entry "${key}" has malformed quoteTxs["${qk}"]`);
      }
      cleanQuoteTxs[qk] = {
        providerId: qv.providerId,
        sellerAddress: getAddress(qv.sellerAddress),
        txHash: qv.txHash,
        replaced: qv.replaced,
      };
    }

    let normalizedKey: string;
    if (val.orderRef.toLowerCase() === zeroHash) {
      if (!val.rfqId) {
        throw new Error(`Refusing to start: zero-orderRef journal entry "${key}" is missing rfqId`);
      }
      normalizedKey = orderRefOf(`external-rfq:${val.rfqId}`).toLowerCase();
    } else {
      normalizedKey = val.orderRef.toLowerCase();
    }
    if (Object.hasOwn(cleanOrders, normalizedKey)) {
      throw new Error(`Refusing to start: duplicate normalized journal key "${normalizedKey}" at ${journalPath}`);
    }

    cleanOrders[normalizedKey] = {
      orderId: val.orderId,
      orderRef: val.orderRef,
      specHash: val.specHash,
      ...(val.serviceDescription !== undefined ? { serviceDescription: val.serviceDescription } : {}),
      sellers: (val.sellers as string[]).map((s) => getAddress(s)),
      pricing: val.pricing,
      ...(val.rfqId !== undefined ? { rfqId: val.rfqId } : {}),
      ...(val.openTxHash !== undefined ? { openTxHash: val.openTxHash } : {}),
      openStatus: val.openStatus,
      quoteTxs: cleanQuoteTxs,
      ...(val.settleTxHash !== undefined ? { settleTxHash: val.settleTxHash } : {}),
      ...(val.settleStatus !== undefined ? { settleStatus: val.settleStatus } : {}),
      ...(val.stipendInvoiceId !== undefined ? { stipendInvoiceId: val.stipendInvoiceId } : {}),
      ...(typeof val.deliveryChecked === "boolean" ? { deliveryChecked: val.deliveryChecked } : {}),
      ...(typeof val.deliveredByProviderId === "string" ? { deliveredByProviderId: val.deliveredByProviderId } : {}),
      updatedAt: val.updatedAt,
    };
  }
  return {
    version: 1,
    rfqAddress: getAddress(parsed.rfqAddress),
    orders: cleanOrders,
  };
}

export function createRfqTools(
  port: RfqOperatorPort,
  config: RfqMcpConfig,
  secrets: SecretRegistry = new SecretRegistry(),
  doFetch: typeof fetch = (...a) => globalThis.fetch(...a),
) {
  if (!isAddress(config.rfqAddress) || !isAddressEqual(config.rfqAddress, port.rfqAddress)) {
    throw new Error(`config.rfqAddress (${config.rfqAddress}) must match port.rfqAddress (${port.rfqAddress})`);
  }

  const rawExplorer = config.explorerBaseUrl ?? DEFAULT_EXPLORER;
  let explorerUrl: URL;
  try {
    explorerUrl = new URL(rawExplorer);
  } catch {
    throw new Error("explorerBaseUrl must be a valid http(s) URL");
  }
  if (explorerUrl.protocol !== "http:" && explorerUrl.protocol !== "https:") {
    throw new Error("explorerBaseUrl must use http or https");
  }
  const explorer = (explorerUrl.origin + explorerUrl.pathname).replace(/\/+$/, "");
  const minQuoteWindow = config.minQuoteWindowSeconds ?? 15;
  const maxQuoteWindow = config.maxQuoteWindowSeconds ?? 86_400;

  // Validate configured providers at construction time (unique IDs, unique sellers, no seller==operator overlap).
  const providerById = new Map<string, ConfiguredProcurementProvider>();
  const providerBySeller = new Map<string, ConfiguredProcurementProvider>();
  for (const p of config.providers) {
    const id = p.id?.trim();
    if (!isValidProviderId(id)) throw new Error(`provider id "${p.id}" is empty or contains disallowed characters`);
    if (providerById.has(id)) throw new Error(`duplicate provider id "${id}"`);
    if (!isAddress(p.sellerAddress)) throw new Error(`invalid sellerAddress for provider ${id}`);
    const sellerChecksum = getAddress(p.sellerAddress);
    if (providerBySeller.has(sellerChecksum.toLowerCase())) {
      throw new Error(`duplicate sellerAddress ${sellerChecksum} across configured providers`);
    }
    if (p.authToken) secrets.add(p.authToken);
    if (isAddressEqual(sellerChecksum, port.address)) {
      throw new Error(`MCP operator address (${port.address}) cannot match configured seller address for provider "${id}"`);
    }
    const parsedUrl = new URL(p.endpointUrl);
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new Error(`provider ${id} endpointUrl must be http(s)`);
    }
    const normalized: ConfiguredProcurementProvider = {
      ...p,
      id,
      sellerAddress: sellerChecksum,
      endpointUrl: parsedUrl.origin + parsedUrl.pathname.replace(/\/+$/, ""),
    };
    providerById.set(normalized.id, normalized);
    providerBySeller.set(normalized.sellerAddress.toLowerCase(), normalized);
  }

  // Fail closed on corrupt or wrong-contract journal so recovery data is never silently clobbered.
  const journal: JournalFile =
    config.journalPath && existsSync(config.journalPath)
      ? loadJournalStrict(config.journalPath, port.rfqAddress)
      : { version: 1, rfqAddress: port.rfqAddress, orders: {} };

  const inFlightOrders = new Set<string>();
  const inFlightSettles = new Set<string>();

  function saveJournal(): void {
    if (!config.journalPath) return;
    mkdirSync(dirname(config.journalPath), { recursive: true });
    const tmp = `${config.journalPath}.tmp`;
    writeFileSync(tmp, JSON.stringify(journal, null, 2), { mode: 0o600 });
    renameSync(tmp, config.journalPath);
  }

  function getOrderRecord(orderRef: Hex): JournalRecord | undefined {
    const k = orderRef.toLowerCase();
    return Object.hasOwn(journal.orders, k) ? journal.orders[k] : undefined;
  }

  function findRecordByRfqId(rfqId: bigint): JournalRecord | undefined {
    const target = rfqId.toString();
    return Object.values(journal.orders).find((r) => r.rfqId === target);
  }

  function ensureRecordForRfq(record: RfqPublicRecord, verifiedDescription?: string): JournalRecord {
    const found = findRecordByRfqId(record.rfqId);
    if (found) return found;
    const key = record.orderRef.toLowerCase();
    if (Object.hasOwn(journal.orders, key) && journal.orders[key]!.rfqId === record.rfqId.toString()) {
      return journal.orders[key]!;
    }
    const storeKey = isValidBytes32(record.orderRef) && record.orderRef !== `0x${"00".repeat(32)}`
      ? record.orderRef.toLowerCase()
      : orderRefOf(`external-rfq:${record.rfqId.toString()}`).toLowerCase();
    const created: JournalRecord = {
      orderId: `rfq-${record.rfqId.toString()}`,
      orderRef: record.orderRef,
      specHash: record.specHash,
      ...(verifiedDescription ? { serviceDescription: verifiedDescription } : {}),
      sellers: record.sellers,
      pricing: record.pricing,
      rfqId: record.rfqId.toString(),
      openStatus: "confirmed",
      quoteTxs: {},
      updatedAt: new Date().toISOString(),
    };
    journal.orders[storeKey] = created;
    return created;
  }

  function cleanErrorText(raw: string, maxLen = 300): string {
    return secrets.scrub(redactUrls(raw.split("\n")[0]!)).slice(0, maxLen);
  }

  function fail(e: unknown, extra: Record<string, unknown> = {}): ToolOutput {
    if (e instanceof RfqToolInputError) {
      return { ok: false, data: { error: "invalid_input", message: cleanErrorText(e.message), ...extra } };
    }
    const err = e as { code?: string; errorName?: string; txHash?: Hex; message?: string };
    const data: Record<string, unknown> = {
      error: err.code ?? "error",
      message: cleanErrorText(err.message ?? String(e)),
      ...extra,
    };
    if (err.errorName) data.contractError = err.errorName;
    if (err.txHash) data.txHash = err.txHash;
    return { ok: false, data };
  }

  /** Fail-closed runtime bytecode + FHEVM storage authenticity verification (H-01). */
  async function assertVerifiedContract(): Promise<RfqContractVerification> {
    if (typeof port.verifyContract !== "function") {
      throw new StipendError(
        "rfq_unverified_contract",
        "RFQ operator port does not implement verifyContract(); refusing to operate on an unverified contract.",
      );
    }
    let verification: RfqContractVerification;
    try {
      verification = await port.verifyContract();
    } catch (e) {
      if (e instanceof StipendError && e.code === "rfq_unverified_contract") throw e;
      throw new StipendError(
        "rfq_unverified_contract",
        `Contract verification failed unexpectedly (failing closed): ${cleanErrorText((e as Error)?.message ?? String(e))}`,
        { retryable: true, cause: e },
      );
    }
    if (!verification || verification.status !== "verified") {
      throw new StipendError(
        "rfq_unverified_contract",
        verification?.message ?? "Contract verification did not return verified status; failing closed.",
        {
          retryable: verification?.status === "verification_unavailable",
        },
      );
    }
    return verification;
  }

  /** Enforces strict operator-only trust boundary: MCP NEVER signs with the owner key or an unauthorized wallet. */
  function assertDedicatedOperator(state: RfqContractState): void {
    if (isAddressEqual(state.owner, port.address)) {
      throw new StipendError(
        "rfq_wrong_operator",
        "MCP server refuses to operate with the RFQ owner key; configure a dedicated operator key instead",
      );
    }
    if (!isAddressEqual(state.operator, port.address)) {
      throw new StipendError(
        "rfq_wrong_operator",
        `Configured MCP key (${port.address}) is not the RFQ contract's operator (${state.operator})`,
      );
    }
  }

  async function callProviderJson(
    provider: ConfiguredProcurementProvider,
    path: "/quote" | "/deliver",
    body: Record<string, unknown>,
  ): Promise<{ status: number; json: Record<string, unknown> | null; rawText: string; forbiddenFields: string[] }> {
    const url = `${provider.endpointUrl}${path}`;
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (provider.authToken) headers.authorization = `Bearer ${provider.authToken}`;
    const res = await doFetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
    });
    const text = await readBoundedText(res, MAX_PROVIDER_BODY_BYTES);
    let parsed: Record<string, unknown> | null = null;
    try {
      const v = JSON.parse(text) as unknown;
      if (isPlainObject(v)) parsed = v;
    } catch {
      parsed = null;
    }
    const forbiddenFields = parsed ? hasForbiddenProviderField(parsed) : [];
    return { status: res.status, json: parsed ? (stripSecrets(parsed) as Record<string, unknown>) : null, rawText: text, forbiddenFields };
  }

  /** 1. List pre-configured providers and their current on-chain owner approval status. */
  async function listProvidersTool(): Promise<ToolOutput> {
    try {
      const verification = await assertVerifiedContract();
      const state = await port.getState();
      const rows = await Promise.all(
        [...providerById.values()].map(async (p) => {
          const auth = await port.isSellerApproved(p.sellerAddress);
          return {
            providerId: p.id,
            name: p.name,
            specialty: p.specialty,
            serviceTitle: p.serviceTitle,
            sellerAddress: p.sellerAddress,
            approvedOnChain: auth.approved,
            approvalEpoch: auth.epoch.toString(),
            demoLocalProvider: p.demoLocalProvider,
          };
        }),
      );
      return {
        ok: true,
        data: {
          rfqContract: port.rfqAddress,
          contractVerification: {
            status: verification.status,
            label: verification.label,
            reason: verification.reason,
          },
          operator: port.address,
          boundAllowanceId: state.allowanceId === 0n ? null : state.allowanceId.toString(),
          bindingEpoch: state.bindingEpoch.toString(),
          policy: {
            defaultPricing: "first_price",
            minQuotes: state.minQuotes,
            operatorMaySecondPrice: state.operatorMaySecondPrice,
            minSellers: RFQ_MIN_SELLERS,
            maxSellers: RFQ_MAX_SELLERS,
          },
          providers: rows,
          privacyNote:
            "This AI agent holds only the operator key. Owner spending caps, seller quotes, winner flags, and payout amounts remain encrypted on chain and unreadable by this agent.",
        },
      };
    } catch (e) {
      return fail(e);
    }
  }

  /** 2. Open a new confidential procurement RFQ with strict idempotency (`order_id` -> `orderRef`). */
  async function createRequestTool(input: {
    order_id: string;
    service_description: string;
    provider_ids?: readonly string[] | undefined;
    quote_window_seconds?: number | undefined;
    settle_window_seconds?: number | undefined;
    pricing?: "first_price" | "second_price" | undefined;
    confirm_second_price?: boolean | undefined;
  }): Promise<ToolOutput> {
    let lockedOrderKey: string | undefined;
    try {
      const orderId = input.order_id?.trim();
      if (!orderId || orderId.length > 120) {
        throw new RfqToolInputError("order_id must be a non-empty string (at most 120 chars)");
      }
      const desc = input.service_description?.trim();
      if (!desc || desc.length > 1_000) {
        throw new RfqToolInputError("service_description must be a non-empty string (at most 1000 chars)");
      }

      const pricing: RfqPricingMode = input.pricing ?? "first_price";
      if (pricing !== "first_price" && pricing !== "second_price") {
        throw new RfqToolInputError("pricing must be 'first_price' or 'second_price'");
      }
      if (pricing === "second_price" && input.confirm_second_price !== true) {
        throw new RfqToolInputError(
          "second_price requires explicit owner authorization AND confirm_second_price=true (first_price is the default)",
        );
      }

      if (input.provider_ids !== undefined && input.provider_ids.length === 0) {
        throw new RfqToolInputError(
          `provider_ids cannot be empty; omit to use default providers or select ${RFQ_MIN_SELLERS}-${RFQ_MAX_SELLERS} provider IDs`,
        );
      }
      const ids = input.provider_ids !== undefined ? [...input.provider_ids] : [...providerById.keys()].slice(0, RFQ_MAX_SELLERS);
      if (ids.length < RFQ_MIN_SELLERS || ids.length > RFQ_MAX_SELLERS) {
        throw new RfqToolInputError(`Select between ${RFQ_MIN_SELLERS} and ${RFQ_MAX_SELLERS} providers (got ${ids.length})`);
      }
      const uniqueIds = new Set(ids);
      if (uniqueIds.size !== ids.length) throw new RfqToolInputError("provider_ids must not contain duplicates");
      const selected: ConfiguredProcurementProvider[] = ids.map((id) => {
        const p = providerById.get(id);
        if (!p) throw new RfqToolInputError(`unknown provider_id: ${id}; call stipend_rfq_list_providers first`);
        return p;
      });

      const quoteWindow = input.quote_window_seconds ?? 120;
      if (!Number.isInteger(quoteWindow) || quoteWindow < minQuoteWindow || quoteWindow > maxQuoteWindow) {
        throw new RfqToolInputError(`quote_window_seconds must be an integer between ${minQuoteWindow} and ${maxQuoteWindow}`);
      }
      const settleWindow = input.settle_window_seconds ?? 3_600;
      if (!Number.isInteger(settleWindow) || settleWindow < 60 || settleWindow > RFQ_MAX_SETTLEMENT_WINDOW) {
        throw new RfqToolInputError(`settle_window_seconds must be an integer between 60 and ${RFQ_MAX_SETTLEMENT_WINDOW}`);
      }

      const orderRef = orderRefOf(orderId);
      const orderKey = orderRef.toLowerCase();
      if (inFlightOrders.has(orderKey)) {
        return {
          ok: false,
          data: {
            error: "rfq_recovery_required",
            orderId,
            orderRef,
            message: "An openRfq call for this order_id is already in flight; wait for it to finish rather than sending a duplicate.",
          },
        };
      }
      inFlightOrders.add(orderKey);
      lockedOrderKey = orderKey;

      const specHash = hashRfqSpec(desc);
      const requestedSellers = selected.map((p) => p.sellerAddress);

      await assertVerifiedContract();
      const state = await port.getState();
      assertDedicatedOperator(state);

      // Idempotency & recovery check: if an earlier attempt submitted a tx, reconcile first.
      const existingJournal = getOrderRecord(orderRef);
      if (existingJournal?.openStatus === "submitted" && existingJournal.openTxHash) {
        const rec = await port.recoverTx(existingJournal.openTxHash);
        if (rec.state === "confirmed") {
          const opened = rec.events.opened;
          if (!opened || opened.orderRef.toLowerCase() !== orderKey) {
            return {
              ok: false,
              data: {
                error: "rfq_recovery_required",
                txHash: existingJournal.openTxHash,
                message:
                  "Previous openRfq transaction confirmed without a matching RfqOpened event; inspect the transaction before retrying.",
              },
            };
          }
          existingJournal.rfqId = opened.rfqId.toString();
          existingJournal.openStatus = "confirmed";
          existingJournal.updatedAt = new Date().toISOString();
          saveJournal();
          if (
            opened.specHash.toLowerCase() !== specHash.toLowerCase() ||
            opened.pricing !== pricing ||
            !sellersMatch(opened.sellers, requestedSellers)
          ) {
            return {
              ok: false,
              data: {
                error: "rfq_duplicate_order",
                existingRfqId: existingJournal.rfqId,
                orderId,
                orderRef,
                message: `order_id "${orderId}" was already opened as RFQ #${existingJournal.rfqId} with different parameters (pricing=${opened.pricing}, specHash=${opened.specHash}).`,
              },
            };
          }
          return {
            ok: true,
            data: {
              resumed: true,
              rfqId: existingJournal.rfqId,
              orderId,
              orderRef,
              specHash: opened.specHash,
              pricing: opened.pricing,
              txHash: existingJournal.openTxHash,
              explorerUrl: `${explorer}/tx/${existingJournal.openTxHash}`,
              note: "Recovered previously submitted openRfq transaction without creating a duplicate order.",
            },
          };
        }
        if (rec.state === "pending") {
          return {
            ok: false,
            data: {
              error: "rfq_recovery_required",
              txHash: existingJournal.openTxHash,
              message: "Previous openRfq transaction for this order_id is still pending; wait and retry rather than opening a duplicate.",
            },
          };
        }
        if (rec.state === "reverted") {
          existingJournal.openStatus = "failed";
          existingJournal.openTxHash = undefined;
          existingJournal.updatedAt = new Date().toISOString();
          saveJournal();
        } else if (rec.state === "unknown") {
          const holderCheck = await port.getOrderHolder(orderRef);
          if (holderCheck !== 0n) {
            const onChain = await port.getRfq(holderCheck);
            existingJournal.rfqId = holderCheck.toString();
            existingJournal.openStatus = "confirmed";
            // Do NOT keep an unverified/possibly-dropped txHash as confirmed.
            existingJournal.openTxHash = undefined;
            existingJournal.updatedAt = new Date().toISOString();
            saveJournal();
            if (
              onChain.specHash.toLowerCase() !== specHash.toLowerCase() ||
              onChain.pricing !== pricing ||
              !sellersMatch(onChain.sellers, requestedSellers)
            ) {
              return {
                ok: false,
                data: {
                  error: "rfq_duplicate_order",
                  existingRfqId: existingJournal.rfqId,
                  orderId,
                  orderRef,
                  message: `order_id "${orderId}" is already held on chain by RFQ #${existingJournal.rfqId} with different parameters.`,
                },
              };
            }
            return {
              ok: true,
              data: {
                resumed: true,
                rfqId: existingJournal.rfqId,
                orderId,
                orderRef,
                specHash: onChain.specHash,
                pricing: onChain.pricing,
                txHash: null,
                note: "Recovered previously opened RFQ from on-chain orderRef mapping (original transaction hash could not be verified on RPC).",
              },
            };
          }
          return {
            ok: false,
            data: {
              error: "rfq_recovery_required",
              txHash: existingJournal.openTxHash,
              message:
                "Previous openRfq transaction hash was not found on RPC yet (possible propagation lag or dropped tx). Wait and retry or inspect the hash before opening a new order.",
            },
          };
        }
      }

      const onChainHolder = await port.getOrderHolder(orderRef);
      if (onChainHolder !== 0n) {
        const existing = await port.getRfq(onChainHolder);
        return {
          ok: false,
          data: {
            error: "rfq_duplicate_order",
            existingRfqId: onChainHolder.toString(),
            existingStatus: existing.status,
            orderId,
            orderRef,
            message: `order_id "${orderId}" is already held by RFQ #${onChainHolder} (status: ${existing.status}). Use that rfqId or ask the owner to cancel/releaseOrder.`,
          },
        };
      }

      if (state.allowanceId === 0n) {
        throw new RfqToolInputError("RFQ contract has no bound Stipend allowance; the owner must bind one first");
      }
      if (pricing === "second_price" && !state.operatorMaySecondPrice) {
        throw new RfqToolInputError("owner policy forbids operator second_price RFQs; use first_price");
      }
      // Verify all chosen providers are currently approved on chain before signing.
      for (const p of selected) {
        const auth = await port.isSellerApproved(p.sellerAddress);
        if (!auth.approved) {
          throw new RfqToolInputError(`provider ${p.id} (${p.sellerAddress}) is not currently approved by the owner`);
        }
      }

      const chainNow = await port.getChainTimestamp();
      const deadline = chainNow + quoteWindow;
      const settleBy = deadline + settleWindow;
      const sellers = selected.map((p) => p.sellerAddress);

      const entry: JournalRecord = {
        orderId,
        orderRef,
        specHash,
        serviceDescription: desc,
        sellers,
        pricing,
        openStatus: "submitted",
        quoteTxs: {},
        updatedAt: new Date().toISOString(),
      };

      const opened = await port.openRfq(
        { sellers, deadline, settleBy, pricing, specHash, orderRef },
        {
          onSubmitted: (hash) => {
            entry.openTxHash = hash;
            journal.orders[orderKey] = entry;
            saveJournal();
          },
        },
      );

      entry.rfqId = opened.rfqId.toString();
      entry.openTxHash = opened.txHash;
      entry.openStatus = "confirmed";
      entry.updatedAt = new Date().toISOString();
      journal.orders[orderKey] = entry;
      saveJournal();

      return {
        ok: true,
        data: {
          rfqId: opened.rfqId.toString(),
          orderId,
          orderRef,
          specHash,
          pricing: opened.pricing,
          deadline: opened.deadline,
          settleBy: opened.settleBy,
          allowanceId: opened.allowanceId.toString(),
          invitedProviders: selected.map((p) => ({ providerId: p.id, name: p.name, sellerAddress: p.sellerAddress })),
          txHash: opened.txHash,
          blockNumber: opened.blockNumber.toString(),
          explorerUrl: `${explorer}/tx/${opened.txHash}`,
          nextStep: "Call stipend_rfq_request_quotes to invite the selected providers to encrypt and submit competing quotes before the deadline.",
        },
      };
    } catch (e) {
      return fail(e);
    } finally {
      if (lockedOrderKey) inFlightOrders.delete(lockedOrderKey);
    }
  }

  /** 3. Inspect public procurement status and lifecycle readiness (never any caps or plaintext amounts). */
  async function statusTool(input: { rfq_id: string | number }): Promise<ToolOutput> {
    try {
      const rfqId = parsePositiveId(input.rfq_id, "rfq_id");
      await assertVerifiedContract();
      const [state, record, chainNow] = await Promise.all([
        port.getState(),
        port.getRfq(rfqId),
        port.getChainTimestamp(),
      ]);
      const bound = await port.getBoundAllowance(record.boundAllowanceId);
      const assessment = assessRfqLifecycle(record, {
        nowSeconds: chainNow,
        allowance: bound.allowance,
        viewers: bound.viewers,
        operator: state.operator,
        escrowAllowedOnAllowlist: bound.escrowAllowed,
        callerIsOwner: false,
        operatorMaySecondPrice: state.operatorMaySecondPrice,
      });

      return {
        ok: true,
        data: {
          rfqId: record.rfqId.toString(),
          rfqContract: port.rfqAddress,
          status: record.status,
          phase: assessment.phase,
          pricing: record.pricing,
          deadline: record.deadline,
          settleBy: record.settleBy,
          chainTimestamp: chainNow,
          secondsUntilDeadline: Math.max(0, record.deadline - chainNow),
          quoteCount: record.quoteCount,
          effectiveQuorum: record.effectiveQuorum,
          bindingCurrent: record.bindingCurrent,
          specHash: record.specHash,
          orderRef: record.orderRef,
          canQuote: assessment.canQuote,
          canSettle: assessment.canSettle,
          canCancel: assessment.canCancel,
          blockingReasons: assessment.blockingReasons,
          sellers: record.sellerStates.map((s) => ({
            providerId: providerBySeller.get(s.seller.toLowerCase())?.id ?? null,
            sellerAddress: s.seller,
            quoted: s.quoted,
            authorized: s.authorized,
            quoteHandle: s.quoted ? s.quoteHandle : null,
          })),
          allowancePublicState: {
            allowanceId: bound.allowance.id.toString(),
            paused: bound.allowance.paused,
            revoked: bound.allowance.revoked,
            paymentsThisPeriod: `${bound.allowance.periodElapsed ? 0 : bound.allowance.paymentsInPeriod} of ${bound.allowance.maxPaymentsPerPeriod}`,
            caps: "encrypted on chain; unreadable by this AI agent",
          },
        },
      };
    } catch (e) {
      return fail(e);
    }
  }

  /** 4. Request encrypted quotes from invited pre-configured providers. Never returns plaintext quotes. */
  async function requestQuotesTool(input: { rfq_id: string | number; service_description?: string | undefined }): Promise<ToolOutput> {
    try {
      const rfqId = parsePositiveId(input.rfq_id, "rfq_id");
      await assertVerifiedContract();
      const [record, chainNow] = await Promise.all([port.getRfq(rfqId), port.getChainTimestamp()]);
      if (record.status !== "open") {
        throw new RfqToolInputError(`RFQ #${rfqId} is ${record.status}, not open for quotes`);
      }
      if (!record.bindingCurrent) {
        throw new RfqToolInputError(`RFQ #${rfqId} binding epoch is stale; cancel and open a new RFQ`);
      }
      if (chainNow >= record.deadline) {
        throw new RfqToolInputError(`RFQ #${rfqId} quote deadline has already passed`);
      }

      let verifiedDescription: string | undefined;
      if (input.service_description !== undefined) {
        const trimmed = input.service_description.trim();
        if (!trimmed || trimmed.length > 1_000) {
          throw new RfqToolInputError("service_description must be between 1 and 1000 chars");
        }
        if (hashRfqSpec(trimmed).toLowerCase() !== record.specHash.toLowerCase()) {
          throw new RfqToolInputError("service_description does not match the on-chain specHash for this RFQ");
        }
        verifiedDescription = trimmed;
      }

      const jrec = ensureRecordForRfq(record, verifiedDescription);
      const description =
        verifiedDescription ??
        (jrec.serviceDescription && hashRfqSpec(jrec.serviceDescription).toLowerCase() === record.specHash.toLowerCase()
          ? jrec.serviceDescription
          : undefined);

      type PendingQuoteCandidate = {
        readonly providerId: string;
        readonly sellerAddress: Address;
        readonly txHash: Hex | null;
        readonly replaced: boolean;
        readonly claimedHandle: Hex;
      };
      const pendingBySeller = new Map<string, PendingQuoteCandidate>();

      const responses = await Promise.all(
        record.sellerStates.map(async (s) => {
          const provider = providerBySeller.get(s.seller.toLowerCase());
          if (!provider) {
            return {
              sellerAddress: s.seller,
              providerId: null,
              ok: false,
              error: "provider endpoint not configured in MCP server (manual seller submission required)",
            };
          }
          if (!s.authorized) {
            return {
              sellerAddress: s.seller,
              providerId: provider.id,
              ok: false,
              error: "seller is no longer authorized for this RFQ",
            };
          }
          // Skip redundant network call if this provider already submitted an on-chain quote for this RFQ.
          if (s.quoted) {
            const existingTx = Object.hasOwn(jrec.quoteTxs, provider.id) ? jrec.quoteTxs[provider.id]!.txHash : null;
            return {
              sellerAddress: s.seller,
              providerId: provider.id,
              ok: true,
              alreadyQuoted: true,
              quoteHandle: s.quoteHandle,
              txHash: existingTx,
            };
          }
          try {
            const resp = await callProviderJson(provider, "/quote", {
              rfqId: rfqId.toString(),
              rfqAddress: port.rfqAddress,
              chainId: port.deployment.chainId,
              specHash: record.specHash,
              ...(description ? { serviceDescription: description } : {}),
            });
            if (resp.status < 200 || resp.status >= 300 || !resp.json) {
              const safeCode =
                typeof resp.json?.error === "string" && SAFE_PROVIDER_ERROR_CODES.has(resp.json.error)
                  ? resp.json.error
                  : null;
              const safeTxHash = isValidBytes32(resp.json?.txHash) ? resp.json.txHash : null;
              return {
                sellerAddress: s.seller,
                providerId: provider.id,
                ok: false,
                httpStatus: resp.status,
                ...(safeCode ? { providerError: safeCode } : {}),
                ...(safeTxHash ? { txHash: safeTxHash } : {}),
                error: safeCode
                  ? `provider rejected quote request (${safeCode})`
                  : "provider failed or returned malformed JSON",
              };
            }
            const idempotentReplay = resp.json.idempotentReplay === true;
            // Accept null txHash whenever on-chain quoteHandle was verified (idempotent replay OR pre-onSubmitted disconnect recovery);
            // cross-checked against authoritative on-chain `sellerStates` immediately below!
            const validTxOrRecovered = isValidBytes32(resp.json.txHash) || resp.json.txHash === null;
            if (
              resp.json.submitted !== true ||
              !validTxOrRecovered ||
              !isValidBytes32(resp.json.quoteHandle)
            ) {
              return {
                sellerAddress: s.seller,
                providerId: provider.id,
                ok: false,
                error: "malformed provider quote response (missing valid submitted=true, txHash, or quoteHandle)",
              };
            }
            if (typeof resp.json.rfqId !== "string" || resp.json.rfqId !== rfqId.toString()) {
              return {
                sellerAddress: s.seller,
                providerId: provider.id,
                ok: false,
                error: "provider returned missing or mismatched rfqId",
              };
            }
            if (
              typeof resp.json.sellerAddress !== "string" ||
              !isAddress(resp.json.sellerAddress) ||
              !isAddressEqual(resp.json.sellerAddress, s.seller)
            ) {
              return {
                sellerAddress: s.seller,
                providerId: provider.id,
                ok: false,
                error: "provider returned missing or mismatched sellerAddress",
              };
            }
            const claimedHandle = resp.json.quoteHandle;
            const txHash = isValidBytes32(resp.json.txHash) ? resp.json.txHash : null;
            pendingBySeller.set(s.seller.toLowerCase(), {
              providerId: provider.id,
              sellerAddress: s.seller,
              txHash,
              replaced: Boolean(resp.json.replaced),
              claimedHandle,
            });
            return {
              sellerAddress: s.seller,
              providerId: provider.id,
              providerName: provider.name,
              demoLocalProvider: provider.demoLocalProvider,
              ok: true,
              txHash,
              replaced: Boolean(resp.json.replaced),
              ...(idempotentReplay ? { idempotentReplay: true } : {}),
              quoteHandle: claimedHandle,
              // Explicitly discard any forbidden plaintext price/quote fields a misbehaving provider sent.
              strippedForbiddenFields: resp.forbiddenFields.length > 0 ? resp.forbiddenFields : undefined,
              note: "Encrypted quote submitted on chain; plaintext value is not visible to this agent.",
            };
          } catch (e) {
            return {
              sellerAddress: s.seller,
              providerId: provider.id,
              ok: false,
              error: cleanErrorText(String((e as Error)?.message ?? e), 180),
            };
          }
        }),
      );

      // Re-read on-chain state BEFORE persisting quote txHashes so spoofed providers never pollute journal/receipts.
      const refreshed = await port.getRfq(rfqId);
      let journalDirty = false;
      const verifiedResponses = responses.map((r) => {
        if (!r.ok) return r;
        const onChain = refreshed.sellerStates.find((st) => isAddressEqual(st.seller, r.sellerAddress));
        if (!onChain?.quoted) {
          return {
            sellerAddress: r.sellerAddress,
            providerId: r.providerId,
            ok: false,
            error: "provider claimed quote submission, but on-chain RFQ state shows seller has not quoted",
          };
        }
        const pending = pendingBySeller.get(r.sellerAddress.toLowerCase());
        if (pending) {
          if (pending.claimedHandle.toLowerCase() !== onChain.quoteHandle.toLowerCase()) {
            return {
              sellerAddress: r.sellerAddress,
              providerId: r.providerId,
              ok: false,
              error: "provider returned a quoteHandle that does not match the on-chain handle",
            };
          }
          if (pending.txHash) {
            jrec.quoteTxs[pending.providerId] = {
              providerId: pending.providerId,
              sellerAddress: pending.sellerAddress,
              txHash: pending.txHash,
              replaced: pending.replaced,
            };
            journalDirty = true;
          }
        }
        return { ...r, quoteHandle: onChain.quoteHandle };
      });

      if (journalDirty) {
        jrec.updatedAt = new Date().toISOString();
        saveJournal();
      }

      return {
        ok: verifiedResponses.some((r) => r.ok),
        data: {
          rfqId: rfqId.toString(),
          quoteCountOnChain: refreshed.quoteCount,
          effectiveQuorum: refreshed.effectiveQuorum,
          quorumMet: refreshed.quoteCount >= refreshed.effectiveQuorum,
          deadline: refreshed.deadline,
          providerResponses: verifiedResponses,
          privacyNote: "No plaintext seller quotes are requested, accepted, or returned through MCP.",
        },
      };
    } catch (e) {
      return fail(e);
    }
  }

  /** 5. Settle a sealed RFQ via FHE after the quote deadline. Idempotent across retries. */
  async function settleTool(input: { rfq_id: string | number }): Promise<ToolOutput> {
    let lockedRfqKey: string | undefined;
    try {
      const rfqId = parsePositiveId(input.rfq_id, "rfq_id");
      const rfqKey = rfqId.toString();
      if (inFlightSettles.has(rfqKey)) {
        return {
          ok: false,
          data: {
            error: "rfq_recovery_required",
            rfqId: rfqKey,
            message: "A settle call for this rfq_id is already in flight; wait for it to complete.",
          },
        };
      }
      inFlightSettles.add(rfqKey);
      lockedRfqKey = rfqKey;

      await assertVerifiedContract();
      const state = await port.getState();
      assertDedicatedOperator(state);

      const jrec = findRecordByRfqId(rfqId);

      // Reconcile an interrupted previous settle attempt first.
      if (jrec?.settleStatus === "submitted" && jrec.settleTxHash) {
        const rec = await port.recoverTx(jrec.settleTxHash);
        if (rec.state === "confirmed") {
          const settledEv = rec.events.settled;
          if (!settledEv || settledEv.rfqId !== rfqId) {
            return {
              ok: false,
              data: {
                error: "rfq_recovery_required",
                txHash: jrec.settleTxHash,
                message:
                  "Previous settle transaction confirmed without a matching RfqSettled event; inspect the transaction before retrying.",
              },
            };
          }
          jrec.settleStatus = "confirmed";
          jrec.stipendInvoiceId = rec.events.stipendPayment?.invoiceId;
          jrec.updatedAt = new Date().toISOString();
          saveJournal();
          return {
            ok: true,
            data: {
              resumed: true,
              rfqId: rfqKey,
              quoteCount: settledEv.quoteCount,
              receivedHandle: settledEv.received,
              txHash: jrec.settleTxHash,
              explorerUrl: `${explorer}/tx/${jrec.settleTxHash}`,
              paymentOutcomeKnownToAgent: false,
              note: "Recovered previously settled transaction. Encrypted payment amount is unreadable by this agent; call stipend_rfq_retrieve_service to see if a supplier confirms positive payout and delivers.",
            },
          };
        }
        if (rec.state === "pending") {
          return {
            ok: false,
            data: {
              error: "rfq_recovery_required",
              txHash: jrec.settleTxHash,
              message: "Previous settle transaction is still pending on chain; do not send a duplicate.",
            },
          };
        }
        if (rec.state === "reverted") {
          jrec.settleStatus = "failed";
          jrec.settleTxHash = undefined;
          jrec.updatedAt = new Date().toISOString();
          saveJournal();
        } else if (rec.state === "unknown") {
          const check = await port.getRfq(rfqId);
          if (check.status === "settled") {
            jrec.settleStatus = "confirmed";
            // Do NOT keep an unverified/possibly-dropped txHash as confirmed.
            jrec.settleTxHash = undefined;
            jrec.updatedAt = new Date().toISOString();
            saveJournal();
            return {
              ok: true,
              data: {
                resumed: true,
                rfqId: rfqKey,
                quoteCount: check.quoteCount,
                receivedHandle: check.handles.received,
                txHash: null,
                paymentOutcomeKnownToAgent: false,
                note: "Recovered previously settled RFQ from on-chain state (original transaction hash could not be verified on RPC).",
              },
            };
          }
          return {
            ok: false,
            data: {
              error: "rfq_recovery_required",
              txHash: jrec.settleTxHash,
              message: "Previous settle transaction hash was not found on RPC yet; wait and retry before sending another settle.",
            },
          };
        }
      }

      const current = await port.getRfq(rfqId);
      const tracked = ensureRecordForRfq(current);
      if (current.status === "settled") {
        return {
          ok: true,
          data: {
            alreadySettled: true,
            rfqId: rfqKey,
            quoteCount: current.quoteCount,
            receivedHandle: current.handles.received,
            txHash: tracked.settleStatus === "confirmed" ? (tracked.settleTxHash ?? null) : null,
            paymentOutcomeKnownToAgent: false,
            note: "RFQ is already settled on chain. Settlement confirmation does not prove a positive confidential payment; retrieve service from providers to check verified delivery.",
          },
        };
      }

      const settled = await port.settle(rfqId, {
        onSubmitted: (hash) => {
          tracked.settleTxHash = hash;
          tracked.settleStatus = "submitted";
          tracked.updatedAt = new Date().toISOString();
          saveJournal();
        },
      });

      tracked.settleTxHash = settled.txHash;
      tracked.settleStatus = "confirmed";
      tracked.stipendInvoiceId = settled.stipendInvoiceId;
      tracked.updatedAt = new Date().toISOString();
      saveJournal();

      return {
        ok: true,
        data: {
          rfqId: settled.rfqId.toString(),
          quoteCount: settled.quoteCount,
          receivedHandle: settled.receivedHandle,
          stipendInvoiceId: settled.stipendInvoiceId ?? null,
          txHash: settled.txHash,
          blockNumber: settled.blockNumber.toString(),
          explorerUrl: `${explorer}/tx/${settled.txHash}`,
          paymentOutcomeKnownToAgent: false,
          note: "FHE settlement confirmed on chain. This transaction succeeds whether the winning price fit within encrypted caps or moved 0 (over cap / tripwire locked). Call stipend_rfq_retrieve_service next.",
        },
      };
    } catch (e) {
      return fail(e);
    } finally {
      if (lockedRfqKey) inFlightSettles.delete(lockedRfqKey);
    }
  }

  /** 6. Verifiable public receipt & confirmed transaction history for an RFQ (no unauthorized plaintext). */
  async function receiptTool(input: { rfq_id: string | number }): Promise<ToolOutput> {
    try {
      const rfqId = parsePositiveId(input.rfq_id, "rfq_id");
      await assertVerifiedContract();
      const [state, record] = await Promise.all([port.getState(), port.getRfq(rfqId)]);
      const jrec = findRecordByRfqId(rfqId);
      return {
        ok: true,
        data: {
          rfqId: record.rfqId.toString(),
          rfqContract: port.rfqAddress,
          stipendContract: state.stipend,
          tokenContract: state.token,
          status: record.status,
          pricing: record.pricing,
          specHash: record.specHash,
          orderRef: record.orderRef,
          boundAllowanceId: record.boundAllowanceId.toString(),
          quoteCount: record.quoteCount,
          transactions: {
            open:
              jrec?.openStatus === "confirmed" && jrec.openTxHash
                ? { txHash: jrec.openTxHash, url: `${explorer}/tx/${jrec.openTxHash}` }
                : null,
            quotes: jrec ? Object.values(jrec.quoteTxs).map((q) => ({ ...q, url: `${explorer}/tx/${q.txHash}` })) : [],
            settle:
              jrec?.settleStatus === "confirmed" && jrec.settleTxHash
                ? { txHash: jrec.settleTxHash, url: `${explorer}/tx/${jrec.settleTxHash}` }
                : null,
          },
          encryptedHandles: {
            received: {
              handle: record.handles.received,
              aclAuthorized: "owner_and_viewers_via_token_context",
            },
            winnerFlags: record.sellerStates.map((s) => ({
              seller: s.seller,
              winnerHandle: s.quoted ? s.winnerHandle : null,
              aclAuthorized: "owner_only_via_rfq_context",
            })),
            quotes: record.sellerStates.map((s) => ({
              seller: s.seller,
              quoted: s.quoted,
              quoteHandle: s.quoted ? s.quoteHandle : null,
              aclAuthorized: "quoting_seller_only_via_rfq_context",
            })),
            payouts: record.sellerStates.map((s) => ({
              seller: s.seller,
              payoutHandle: s.quoted ? s.payoutHandle : null,
              aclAuthorized: "that_seller_only_via_token_context_NOT_owner",
            })),
          },
          aclNotice:
            "Encrypted handles cannot be decrypted by the AI agent. Only the owner can decrypt winnerFlags (RFQ context); the owner (and current Stipend viewers) can decrypt received escrow (token context) and Stipend spending/tripwire (Stipend context). The owner CANNOT decrypt seller payoutHandles: each seller can decrypt only its own payoutHandle (token context).",
        },
      };
    } catch (e) {
      return fail(e);
    }
  }

  /**
   * 7. Retrieve the purchased service from quoting providers after settlement.
   * Each provider independently verifies its OWN decrypted payout > 0 before delivering.
   * The operator CANNOT independently verify seller payouts (zero ACL grants) and labels provider assertions honestly.
   * Delivered text is strictly isolated as untrusted data to defend against supplier prompt injection.
   */
  async function retrieveServiceTool(input: { rfq_id: string | number }): Promise<ToolOutput> {
    try {
      const rfqId = parsePositiveId(input.rfq_id, "rfq_id");
      await assertVerifiedContract();
      const record = await port.getRfq(rfqId);
      if (record.status !== "settled") {
        throw new RfqToolInputError(`RFQ #${rfqId} is ${record.status}; settle it before retrieving the purchased service`);
      }

      const jrec = findRecordByRfqId(rfqId);
      const quoting = record.sellerStates.filter((s) => s.quoted);
      const attempts = await Promise.all(
        quoting.map(async (s) => {
          const provider = providerBySeller.get(s.seller.toLowerCase());
          if (!provider) {
            return {
              sellerAddress: s.seller,
              providerId: null,
              delivered: false as const,
              providerClaimedPositivePayout: false as const,
              operatorVerifiedPayout: false as const,
              reason: "provider_not_configured",
            };
          }
          try {
            const resp = await callProviderJson(provider, "/deliver", {
              rfqId: rfqId.toString(),
              rfqAddress: port.rfqAddress,
              chainId: port.deployment.chainId,
              specHash: record.specHash,
            });
            if (
              resp.status === 200 &&
              resp.json?.delivered === true &&
              resp.json.verifiedPositivePayout === true &&
              isPlainObject(resp.json.report)
            ) {
              const rawReport = resp.json.report;
              if (
                typeof resp.json.sellerAddress !== "string" ||
                !isAddress(resp.json.sellerAddress) ||
                !isAddressEqual(resp.json.sellerAddress, s.seller)
              ) {
                return {
                  sellerAddress: s.seller,
                  providerId: provider.id,
                  providerName: provider.name,
                  demoLocalProvider: provider.demoLocalProvider,
                  delivered: false as const,
                  providerClaimedPositivePayout: false as const,
                  operatorVerifiedPayout: false as const,
                  reason: "mismatched_seller_address",
                };
              }
              if (typeof resp.json.rfqId !== "string" || resp.json.rfqId !== rfqId.toString()) {
                return {
                  sellerAddress: s.seller,
                  providerId: provider.id,
                  providerName: provider.name,
                  demoLocalProvider: provider.demoLocalProvider,
                  delivered: false as const,
                  providerClaimedPositivePayout: false as const,
                  operatorVerifiedPayout: false as const,
                  reason: "mismatched_rfq_id",
                };
              }
              if (
                typeof rawReport.specHash !== "string" ||
                rawReport.specHash.toLowerCase() !== record.specHash.toLowerCase()
              ) {
                return {
                  sellerAddress: s.seller,
                  providerId: provider.id,
                  providerName: provider.name,
                  demoLocalProvider: provider.demoLocalProvider,
                  delivered: false as const,
                  providerClaimedPositivePayout: false as const,
                  operatorVerifiedPayout: false as const,
                  reason: "mismatched_spec_hash",
                };
              }
              const title = typeof rawReport.title === "string" && rawReport.title.trim() ? rawReport.title.trim() : provider.serviceTitle;
              const summary = typeof rawReport.summary === "string" ? rawReport.summary.trim() : "";
              const findings = Array.isArray(rawReport.findings)
                ? rawReport.findings.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
                : [];
              if (!summary && findings.length === 0) {
                return {
                  sellerAddress: s.seller,
                  providerId: provider.id,
                  providerName: provider.name,
                  demoLocalProvider: provider.demoLocalProvider,
                  delivered: false as const,
                  providerClaimedPositivePayout: false as const,
                  operatorVerifiedPayout: false as const,
                  reason: "empty_report",
                };
              }
              const combined = [title, summary, ...findings].filter(Boolean).join("\n\n");
              const isolated = isolateUntrustedText(combined, secrets);
              return {
                sellerAddress: s.seller,
                providerId: provider.id,
                providerName: provider.name,
                demoLocalProvider: provider.demoLocalProvider,
                delivered: true as const,
                providerClaimedPositivePayout: true as const,
                operatorVerifiedPayout: false as const,
                strippedForbiddenFields: resp.forbiddenFields.length > 0 ? resp.forbiddenFields : undefined,
                report: isolated,
              };
            }
            const reason = normalizeNonDeliveryReason(resp.json, resp.status);
            return {
              sellerAddress: s.seller,
              providerId: provider.id,
              providerName: provider.name,
              demoLocalProvider: provider.demoLocalProvider,
              delivered: false as const,
              providerClaimedPositivePayout: false as const,
              operatorVerifiedPayout: false as const,
              reason,
            };
          } catch (e) {
            return {
              sellerAddress: s.seller,
              providerId: provider.id,
              delivered: false as const,
              providerClaimedPositivePayout: false as const,
              operatorVerifiedPayout: false as const,
              reason: `network_error: ${cleanErrorText(String((e as Error)?.message ?? e), 120)}`,
            };
          }
        }),
      );

      const delivered = attempts.filter((a) => a.delivered);
      if (jrec) {
        jrec.deliveryChecked = true;
        if (delivered.length === 1) jrec.deliveredByProviderId = delivered[0]!.providerId ?? undefined;
        jrec.updatedAt = new Date().toISOString();
        saveJournal();
      }

      if (delivered.length === 0) {
        const allVerifiedZero = attempts.length > 0 && attempts.every((a) => a.reason === "zero_payout");
        if (allVerifiedZero) {
          return {
            ok: true,
            data: {
              rfqId: rfqId.toString(),
              delivered: false,
              blockedBySpendingPolicyOrUnfunded: true,
              deliveryIncomplete: false,
              providerChecks: attempts,
              note: "Every quoting provider reported a zero decrypted payout (winning price exceeded the owner's encrypted cap, the encrypted tripwire locked the period, or owner balance was short). The owner can independently decrypt escrow received and call releaseOrder(orderRef, rfqId) if retrying.",
            },
          };
        }
        return {
          ok: false,
          data: {
            error: "delivery_incomplete",
            rfqId: rfqId.toString(),
            delivered: false,
            blockedBySpendingPolicyOrUnfunded: false,
            deliveryIncomplete: true,
            providerChecks: attempts,
            note: "No provider delivered a valid report, AND at least one provider failed with a network/HTTP/validation error or is not configured. Retry stipend_rfq_retrieve_service; do NOT release or re-open the order until payment outcome is confirmed.",
          },
        };
      }

      const multipleDeliveriesAnomaly = delivered.length > 1;
      return {
        ok: true,
        data: {
          rfqId: rfqId.toString(),
          delivered: true,
          deliveringProviderCount: delivered.length,
          multipleDeliveriesAnomaly,
          ...(multipleDeliveriesAnomaly
            ? {
                anomalyWarning:
                  "ANOMALY: StipendRFQ pays at most one seller per RFQ, yet multiple providers claimed positive payout and delivered. At least one provider is misbehaving; the owner should verify winner flags and escrow receipt independently.",
              }
            : {}),
          deliveries: delivered,
          nonDeliveringProviders: attempts.filter((a) => !a.delivered),
          privacyNote:
            "This AI operator has zero ACL grants and cannot decrypt seller payouts. Delivery indicates a supplier self-reported a positive payout; the exact clearing price, losing quotes, and owner spending caps remain hidden from this agent. The owner can independently verify escrow funding and winner flags.",
        },
      };
    } catch (e) {
      return fail(e);
    }
  }

  return {
    listProvidersTool,
    createRequestTool,
    statusTool,
    requestQuotesTool,
    settleTool,
    receiptTool,
    retrieveServiceTool,
    secrets,
    getJournal: () => journal,
  };
}

export type RfqTools = ReturnType<typeof createRfqTools>;
