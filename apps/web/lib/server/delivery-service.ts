/**
 * Server-side verifier & orchestrator for Stipend V4 Seller-to-Buyer delivery (M-02).
 *
 * Security & privacy model:
 * 1. NEVER trusts a browser boolean claiming `payout > 0`.
 * 2. Independently verifies on chain:
 *    - Exact chain ID (`CHAIN_ID = 97`).
 *    - H-01 runtime bytecode + ERC-7201 Zama FHEVM CoprocessorConfig authenticity of `rfqAddress`.
 *    - `record.status === "settled"` and exact `record.specHash === payload.specHash`.
 *    - On fulfillment: `seller` is an invited quoting seller on that RFQ, `payload.payoutHandle` matches the exact
 *      on-chain non-zero `sellerState.payoutHandle`, and any supplied `settlementTxHash` is verified against the
 *      on-chain `RfqSettled(rfqId)` receipt log from `rfqAddress`!
 *    - On retrieval: `viewer` is the on-chain `state.owner` or non-zero `state.operator` (any other wallet -> 403).
 * 3. Authenticates both seller fulfillment and buyer retrieval via EIP-712 typed-data signatures bound to
 *    `(chainId, verifyingContract=rfqAddress, rfqId, specHash, settlementTxHash, nonce, issuedAt, expiresAt)`,
 *    with strict `< expiresAt` expiry and single-use nonce TTL extending strictly past `expiresAt` (zero boundary replay).
 * 4. Atomic `putRecordIfAbsent` prevents concurrent overwrite races and repairs index membership on idempotent replay.
 * 5. Preserves FHE ACL privacy: the server holds NO FHE decryption key and requests NO extra decryption grants.
 */
import "server-only";
import { createHash } from "node:crypto";
import { createPublicClient, isAddressEqual, parseEventLogs, verifyTypedData, zeroAddress, zeroHash } from "viem";
import type { Address, Hex, PublicClient } from "viem";
import {
  ContractRevertError,
  bscTestnet,
  getRfqContractState,
  getRfqRecord,
  stipendRfqAbi,
  verifyStipendRfqDeployment,
} from "@stipend-protocol/sdk";
import type { RfqContractState, RfqContractVerification, RfqPublicRecord } from "@stipend-protocol/sdk";
import { CHAIN_ID } from "../config";
import { RPC_URL } from "../endpoints";
import { chainTransport } from "../transport";
import {
  MAX_DELIVERY_AUTH_TTL_SECONDS,
  MAX_DELIVERY_CLOCK_SKEW_SECONDS,
  buildFulfillTypedData,
  buildRetrieveTypedData,
  canonicalizeDeliveryReport,
  isBytes32Hex,
  isPositiveUintString,
  isSignatureHex,
  normalizeCheckedAddress,
} from "../rfq/delivery-protocol";
import type {
  DeliveryVerificationMode,
  FulfillDeliveryResponse,
  RetrieveDeliveryResponse,
  StoredDeliveryRecord,
} from "../rfq/delivery-protocol";
import { NONCE_TTL_SECONDS, getDeliveryStore } from "./delivery-store";
import type { DeliveryStore } from "./delivery-store";

export interface DeliveryChainReader {
  readonly expectedChainId: number;
  verifyContract(rfqAddress: Address): Promise<RfqContractVerification>;
  getContractState(rfqAddress: Address): Promise<RfqContractState>;
  getRfqRecord(rfqAddress: Address, rfqId: bigint): Promise<RfqPublicRecord>;
  /** Verifies that `txHash` succeeded and emitted `RfqSettled(rfqId)` from `rfqAddress`. */
  verifySettlementTx?(rfqAddress: Address, rfqId: bigint, txHash: Hex): Promise<boolean>;
}

export interface DeliveryServiceDeps {
  readonly store?: DeliveryStore;
  readonly chain?: DeliveryChainReader;
  readonly nowSeconds?: () => number;
  /**
   * In-process only, never from an HTTP body: set by a hosted demo provider that has itself decrypted its own payout and
   * found it > 0 before filing this delivery. Labels the record `provider_fhe_verified`; all checks below still run.
   */
  readonly providerVerified?: boolean;
}

export interface DeliveryApiFailure {
  readonly ok: false;
  readonly error: string;
  readonly message: string;
}

export type DeliveryServiceResult<T> = { readonly status: number; readonly body: T | DeliveryApiFailure };

let serverRpcClient: PublicClient | undefined;
function serverPublicClient(): PublicClient {
  serverRpcClient ??= createPublicClient({
    chain: bscTestnet,
    transport: chainTransport(process.env.BSC_RPC_URL || RPC_URL),
  }) as PublicClient;
  return serverRpcClient;
}

export function createLiveDeliveryChainReader(): DeliveryChainReader {
  return {
    expectedChainId: CHAIN_ID,
    verifyContract: (rfqAddress) => verifyStipendRfqDeployment(serverPublicClient(), rfqAddress),
    getContractState: (rfqAddress) => getRfqContractState(serverPublicClient(), rfqAddress),
    getRfqRecord: (rfqAddress, rfqId) => getRfqRecord(serverPublicClient(), rfqAddress, rfqId),
    verifySettlementTx: async (rfqAddress, rfqId, txHash) => {
      const receipt = await serverPublicClient().getTransactionReceipt({ hash: txHash });
      if (receipt.status !== "success") return false;
      const settled = parseEventLogs({
        abi: stipendRfqAbi,
        eventName: "RfqSettled",
        logs: receipt.logs,
      });
      return settled.some((ev) => isAddressEqual(ev.address, rfqAddress) && ev.args.rfqId === rfqId);
    },
  };
}

function fail(status: number, error: string, message: string): DeliveryServiceResult<never> {
  return { status, body: { ok: false, error, message } };
}

function isUnknownRfqError(e: unknown): boolean {
  return e instanceof ContractRevertError && e.errorName === "UnknownRfq";
}

function validateAuthTimestamps(issuedAt: unknown, expiresAt: unknown, now: number): string | null {
  if (typeof issuedAt !== "number" || !Number.isInteger(issuedAt) || issuedAt <= 0) {
    return "issuedAt must be a positive integer unix timestamp.";
  }
  if (typeof expiresAt !== "number" || !Number.isInteger(expiresAt) || expiresAt <= 0) {
    return "expiresAt must be a positive integer unix timestamp.";
  }
  if (expiresAt <= issuedAt) {
    return "expiresAt must be greater than issuedAt.";
  }
  if (expiresAt - issuedAt > MAX_DELIVERY_AUTH_TTL_SECONDS) {
    return `Authorization validity window cannot exceed ${MAX_DELIVERY_AUTH_TTL_SECONDS} seconds.`;
  }
  if (issuedAt > now + MAX_DELIVERY_CLOCK_SKEW_SECONDS) {
    return "Authorization issuedAt is too far in the future.";
  }
  // Strict `>=` prevents exact-boundary replay at `now === expiresAt`!
  if (now >= expiresAt) {
    return "Authorization signature has expired; sign a fresh request.";
  }
  return null;
}

function computeDeliveryId(chainId: number, rfqAddress: Address, rfqId: string, seller: Address, reportHash: Hex): string {
  return `dlv_${createHash("sha256")
    .update(`${chainId}:${rfqAddress.toLowerCase()}:${rfqId}:${seller.toLowerCase()}:${reportHash.toLowerCase()}`)
    .digest("hex")
    .slice(0, 24)}`;
}

const TRUST_NOTE =
  "Reports are authenticated by seller EIP-712 signatures bound to the verified StipendRFQ contract, RFQ ID, specHash, and on-chain payoutHandle. " +
  "Because Zama FHE ACL restricts payoutHandle decryption strictly to the seller, the delivery API cannot independently decrypt seller payouts; " +
  "owners should cross-check delivery seller identity against their own decrypted winner flag and escrow receipt (> 0). All supplier text is untrusted data.";

export async function fulfillDeliveryRequest(
  rawBody: unknown,
  deps: DeliveryServiceDeps = {},
): Promise<DeliveryServiceResult<FulfillDeliveryResponse>> {
  const store = deps.store ?? getDeliveryStore();
  const chain = deps.chain ?? createLiveDeliveryChainReader();
  const now = (deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000)))();

  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return fail(400, "invalid_request", "Request body must be a JSON object.");
  }
  const body = rawBody as Record<string, unknown>;

  if (typeof body.chainId !== "number" || !Number.isInteger(body.chainId) || body.chainId !== chain.expectedChainId) {
    return fail(400, "wrong_chain", `Delivery fulfillment requires chainId ${chain.expectedChainId}.`);
  }
  const rfqAddress = normalizeCheckedAddress(body.rfqAddress);
  if (!rfqAddress) return fail(400, "invalid_request", "rfqAddress must be a valid EVM address.");
  if (!isPositiveUintString(body.rfqId)) return fail(400, "invalid_request", "rfqId must be a positive integer string.");
  if (!isBytes32Hex(body.specHash)) return fail(400, "invalid_request", "specHash must be a 32-byte hex hash.");
  const seller = normalizeCheckedAddress(body.seller);
  if (!seller) return fail(400, "invalid_request", "seller must be a valid EVM address.");
  if (!isBytes32Hex(body.payoutHandle) || body.payoutHandle === zeroHash) {
    return fail(400, "invalid_request", "payoutHandle must be a non-zero 32-byte ciphertext handle.");
  }
  if (!isBytes32Hex(body.reportHash)) return fail(400, "invalid_request", "reportHash must be a 32-byte hex hash.");
  if (!isBytes32Hex(body.nonce)) return fail(400, "invalid_request", "nonce must be a 32-byte hex value.");
  if (!isSignatureHex(body.signature)) return fail(400, "invalid_request", "signature must be a valid EIP-712 hex signature.");

  let settlementTxHash: Hex | null = null;
  if (body.settlementTxHash !== undefined && body.settlementTxHash !== null) {
    if (!isBytes32Hex(body.settlementTxHash) || body.settlementTxHash === zeroHash) {
      return fail(400, "invalid_request", "settlementTxHash must be a non-zero 32-byte tx hash when provided.");
    }
    settlementTxHash = body.settlementTxHash;
  }

  const tsErr = validateAuthTimestamps(body.issuedAt, body.expiresAt, now);
  if (tsErr) return fail(401, "expired_or_invalid_auth", tsErr);
  const issuedAt = body.issuedAt as number;
  const expiresAt = body.expiresAt as number;

  // Browser submissions can never self-upgrade to server-verified FHE mode (only an in-process provider can); label honestly.
  const verificationMode: DeliveryVerificationMode = deps.providerVerified === true ? "provider_fhe_verified" : "seller_eip712_attestation";

  let canonical;
  try {
    canonical = canonicalizeDeliveryReport(body.report);
  } catch (e) {
    return fail(400, "invalid_report", (e as Error).message);
  }
  if (canonical.reportHash.toLowerCase() !== body.reportHash.toLowerCase()) {
    return fail(400, "report_hash_mismatch", "Signed reportHash does not match canonicalized report contents.");
  }

  // Verify EIP-712 signature bound strictly to (chainId, rfqAddress, rfqId, specHash, seller, payoutHandle, settlementTxHash, reportHash, nonce, issuedAt, expiresAt).
  const typed = buildFulfillTypedData({
    chainId: chain.expectedChainId,
    rfqAddress,
    message: {
      rfqId: BigInt(body.rfqId),
      specHash: body.specHash,
      seller,
      payoutHandle: body.payoutHandle,
      settlementTxHash: settlementTxHash ?? zeroHash,
      reportHash: canonical.reportHash,
      nonce: body.nonce,
      issuedAt: BigInt(issuedAt),
      expiresAt: BigInt(expiresAt),
    },
  });
  let sigOk = false;
  try {
    sigOk = await verifyTypedData({
      address: seller,
      domain: typed.domain,
      types: typed.types,
      primaryType: typed.primaryType,
      message: typed.message,
      signature: body.signature,
    });
  } catch {
    sigOk = false;
  }
  if (!sigOk) {
    return fail(401, "invalid_signature", "Seller EIP-712 fulfillment signature verification failed.");
  }

  // H-01 fail-closed contract authenticity check.
  let verification: RfqContractVerification;
  try {
    verification = await chain.verifyContract(rfqAddress);
  } catch {
    return fail(503, "verification_unavailable", "Could not verify StipendRFQ contract authenticity via RPC; failing closed.");
  }
  if (verification.status === "verification_unavailable") {
    return fail(503, "verification_unavailable", verification.message);
  }
  if (verification.status !== "verified") {
    return fail(403, "unverified_contract", verification.message);
  }

  // Authoritative on-chain RFQ check.
  let record: RfqPublicRecord;
  try {
    record = await chain.getRfqRecord(rfqAddress, BigInt(body.rfqId));
  } catch (e) {
    if (isUnknownRfqError(e)) {
      return fail(404, "unknown_rfq", `RFQ #${body.rfqId} does not exist on ${rfqAddress}.`);
    }
    return fail(503, "chain_read_failed", "Could not read authoritative RFQ state from chain.");
  }
  if (record.status !== "settled") {
    return fail(409, "not_settled", `RFQ #${body.rfqId} is ${record.status}; delivery is only accepted after settlement.`);
  }
  if (record.specHash.toLowerCase() !== body.specHash.toLowerCase()) {
    return fail(400, "spec_hash_mismatch", "Delivery specHash does not match the on-chain RFQ specification hash.");
  }
  const sellerState = record.sellerStates.find((s) => isAddressEqual(s.seller, seller));
  if (!sellerState || !sellerState.quoted) {
    return fail(403, "unauthorized_seller", "Wallet is not a quoting invited supplier on this settled RFQ.");
  }
  if (sellerState.payoutHandle === zeroHash || sellerState.payoutHandle.toLowerCase() !== body.payoutHandle.toLowerCase()) {
    return fail(400, "payout_handle_mismatch", "Signed payoutHandle does not match the on-chain encrypted payout handle.");
  }

  // M-04: If seller supplied settlementTxHash, verify on chain that the tx succeeded and emitted RfqSettled(rfqId) from rfqAddress!
  if (settlementTxHash && chain.verifySettlementTx) {
    let validTx = false;
    try {
      validTx = await chain.verifySettlementTx(rfqAddress, BigInt(body.rfqId), settlementTxHash);
    } catch {
      return fail(503, "chain_read_failed", "Could not verify settlementTxHash receipt on chain.");
    }
    if (!validTx) {
      return fail(400, "invalid_settlement_tx", "Supplied settlementTxHash did not emit RfqSettled for this RFQ on this contract.");
    }
  }

  // Single-use nonce check with TTL strictly exceeding `expiresAt` (+60s safety margin) -> zero boundary replay window!
  const nonceTtl = Math.max(NONCE_TTL_SECONDS, expiresAt - now + 60);
  const nonceScope = `fulfill:${chain.expectedChainId}:${rfqAddress.toLowerCase()}:${seller.toLowerCase()}`;
  let nonceFresh: boolean;
  try {
    nonceFresh = await store.consumeNonce(nonceScope, body.nonce, nonceTtl, now);
  } catch {
    return fail(503, "storage_unavailable", "Delivery nonce store is temporarily unavailable.");
  }
  if (!nonceFresh) {
    return fail(401, "replayed_nonce", "Fulfillment authorization nonce was already used; sign a fresh request.");
  }

  const candidate: StoredDeliveryRecord = {
    deliveryId: computeDeliveryId(chain.expectedChainId, rfqAddress, body.rfqId, seller, canonical.reportHash),
    chainId: chain.expectedChainId,
    rfqAddress,
    rfqId: body.rfqId,
    specHash: record.specHash,
    seller,
    payoutHandle: sellerState.payoutHandle,
    settlementTxHash,
    report: {
      title: canonical.title,
      summary: canonical.summary,
      findings: canonical.findings,
    },
    reportHash: canonical.reportHash,
    deliveredAt: new Date(now * 1000).toISOString(),
    verificationMode,
    trustBoundary: "untrusted_supplier_data",
    promptInjectionSuspected: canonical.promptInjectionSuspected,
    matchedSignals: canonical.matchedSignals,
    htmlTagsEscapedNotice: canonical.htmlTagsEscapedNotice,
    attestation: {
      nonce: body.nonce,
      issuedAt,
      expiresAt,
      signature: body.signature,
    },
  };

  let putRes;
  try {
    putRes = await store.putRecordIfAbsent(candidate);
  } catch {
    return fail(503, "storage_unavailable", "Delivery storage is temporarily unavailable; please retry.");
  }

  if (putRes.outcome === "conflict") {
    return fail(
      409,
      "delivery_conflict",
      "This seller already delivered a different report for this RFQ; conflicting overwrites are rejected.",
    );
  }

  return {
    status: 200,
    body: {
      ok: true,
      idempotentReplay: putRes.outcome === "duplicate_same_hash",
      storageBackend: store.backend,
      status: "service_delivered",
      delivery: putRes.record,
    },
  };
}

export async function retrieveDeliveryRequest(
  rawBody: unknown,
  deps: DeliveryServiceDeps = {},
): Promise<DeliveryServiceResult<RetrieveDeliveryResponse>> {
  const store = deps.store ?? getDeliveryStore();
  const chain = deps.chain ?? createLiveDeliveryChainReader();
  const now = (deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000)))();

  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return fail(400, "invalid_request", "Request body must be a JSON object.");
  }
  const body = rawBody as Record<string, unknown>;

  if (typeof body.chainId !== "number" || !Number.isInteger(body.chainId) || body.chainId !== chain.expectedChainId) {
    return fail(400, "wrong_chain", `Delivery retrieval requires chainId ${chain.expectedChainId}.`);
  }
  const rfqAddress = normalizeCheckedAddress(body.rfqAddress);
  if (!rfqAddress) return fail(400, "invalid_request", "rfqAddress must be a valid EVM address.");
  if (!isPositiveUintString(body.rfqId)) return fail(400, "invalid_request", "rfqId must be a positive integer string.");
  if (!isBytes32Hex(body.specHash)) return fail(400, "invalid_request", "specHash must be a 32-byte hex hash.");
  const viewer = normalizeCheckedAddress(body.viewer);
  if (!viewer) return fail(400, "invalid_request", "viewer must be a valid EVM address.");
  if (!isBytes32Hex(body.nonce)) return fail(400, "invalid_request", "nonce must be a 32-byte hex value.");
  if (!isSignatureHex(body.signature)) return fail(400, "invalid_request", "signature must be a valid EIP-712 hex signature.");

  const tsErr = validateAuthTimestamps(body.issuedAt, body.expiresAt, now);
  if (tsErr) return fail(401, "expired_or_invalid_auth", tsErr);
  const issuedAt = body.issuedAt as number;
  const expiresAt = body.expiresAt as number;

  const typed = buildRetrieveTypedData({
    chainId: chain.expectedChainId,
    rfqAddress,
    message: {
      rfqId: BigInt(body.rfqId),
      specHash: body.specHash,
      viewer,
      nonce: body.nonce,
      issuedAt: BigInt(issuedAt),
      expiresAt: BigInt(expiresAt),
    },
  });
  let sigOk = false;
  try {
    sigOk = await verifyTypedData({
      address: viewer,
      domain: typed.domain,
      types: typed.types,
      primaryType: typed.primaryType,
      message: typed.message,
      signature: body.signature,
    });
  } catch {
    sigOk = false;
  }
  if (!sigOk) {
    return fail(401, "invalid_signature", "Buyer EIP-712 retrieval signature verification failed.");
  }

  let verification: RfqContractVerification;
  try {
    verification = await chain.verifyContract(rfqAddress);
  } catch {
    return fail(503, "verification_unavailable", "Could not verify StipendRFQ contract authenticity via RPC; failing closed.");
  }
  if (verification.status === "verification_unavailable") {
    return fail(503, "verification_unavailable", verification.message);
  }
  if (verification.status !== "verified") {
    return fail(403, "unverified_contract", verification.message);
  }

  let state: RfqContractState;
  let record: RfqPublicRecord;
  try {
    [state, record] = await Promise.all([
      chain.getContractState(rfqAddress),
      chain.getRfqRecord(rfqAddress, BigInt(body.rfqId)),
    ]);
  } catch (e) {
    if (isUnknownRfqError(e)) {
      return fail(404, "unknown_rfq", `RFQ #${body.rfqId} does not exist on ${rfqAddress}.`);
    }
    return fail(503, "chain_read_failed", "Could not read authoritative RFQ state from chain.");
  }

  const isOwner = isAddressEqual(viewer, state.owner);
  const isOperator = !isAddressEqual(state.operator, zeroAddress) && isAddressEqual(viewer, state.operator);
  if (!isOwner && !isOperator) {
    return fail(
      403,
      "unauthorized_buyer",
      "Connected wallet is neither the StipendRFQ owner nor the authorized operator; access to purchased reports is denied.",
    );
  }

  if (record.status !== "settled") {
    return fail(409, "not_settled", `RFQ #${body.rfqId} is ${record.status}; service delivery is only available after settlement.`);
  }
  if (record.specHash.toLowerCase() !== body.specHash.toLowerCase()) {
    return fail(400, "spec_hash_mismatch", "Requested specHash does not match the on-chain RFQ specification hash.");
  }

  const nonceTtl = Math.max(NONCE_TTL_SECONDS, expiresAt - now + 60);
  const nonceScope = `retrieve:${chain.expectedChainId}:${rfqAddress.toLowerCase()}:${viewer.toLowerCase()}`;
  let nonceFresh: boolean;
  try {
    nonceFresh = await store.consumeNonce(nonceScope, body.nonce, nonceTtl, now);
  } catch {
    return fail(503, "storage_unavailable", "Delivery nonce store is temporarily unavailable.");
  }
  if (!nonceFresh) {
    return fail(401, "replayed_nonce", "Retrieval authorization nonce was already used; sign a fresh request.");
  }

  let all: StoredDeliveryRecord[];
  try {
    all = await store.listByRfq(chain.expectedChainId, rfqAddress, body.rfqId);
  } catch {
    return fail(503, "storage_unavailable", "Delivery storage is temporarily unavailable; please retry.");
  }
  const deliveries = all.filter((d) => d.specHash.toLowerCase() === record.specHash.toLowerCase());

  return {
    status: 200,
    body: {
      ok: true,
      chainId: chain.expectedChainId,
      rfqAddress,
      rfqId: body.rfqId,
      specHash: record.specHash,
      viewerRole: isOwner ? "owner" : "operator",
      storageBackend: store.backend,
      status: deliveries.length > 0 ? "service_delivered" : "awaiting_delivery",
      deliveries,
      trustNote: TRUST_NOTE,
    },
  };
}

/** Streams a request body up to `maxBytes` without buffering unbounded payloads into memory (L-03). */
export async function readBoundedJsonBody(
  request: Request,
  maxBytes: number,
): Promise<{ readonly ok: true; readonly data: unknown } | { readonly ok: false; readonly status: 400 | 413; readonly error: string; readonly message: string }> {
  const cl = request.headers.get("content-length");
  if (cl !== null) {
    const declared = Number(cl);
    if (Number.isFinite(declared) && declared > maxBytes) {
      return { ok: false, status: 413, error: "payload_too_large", message: `Payload exceeds ${maxBytes} byte limit.` };
    }
  }
  if (!request.body) {
    return { ok: false, status: 400, error: "invalid_request", message: "Empty request body." };
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false, status: 413, error: "payload_too_large", message: `Payload exceeds ${maxBytes} byte limit.` };
        }
        chunks.push(value);
      }
    }
  } catch {
    return { ok: false, status: 400, error: "invalid_request", message: "Could not read request body." };
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    combined.set(c, offset);
    offset += c.byteLength;
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(combined);
    return { ok: true, data: JSON.parse(text) as unknown };
  } catch {
    return { ok: false, status: 400, error: "invalid_request", message: "Malformed JSON request body." };
  }
}
