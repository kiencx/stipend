/**
 * Browser client for Stipend V4 Seller-to-Buyer authenticated service delivery (M-02).
 *
 * Signs short-lived EIP-712 typed-data payloads with the connected wallet (`signTypedData`, zero gas)
 * and communicates with `/api/procurement/delivery` and `/api/procurement/delivery/retrieve`.
 * NEVER embeds private keys and NEVER reads another wallet's browser storage.
 */
import { zeroHash } from "viem";
import type { Address, Hex, WalletClient } from "viem";
import { CHAIN_ID } from "../config";
import {
  buildFulfillTypedData,
  buildRetrieveTypedData,
  canonicalizeDeliveryReport,
  randomDeliveryNonce,
} from "./delivery-protocol";
import type {
  DeliveryReportInput,
  FulfillDeliveryPayload,
  FulfillDeliveryResponse,
  RetrieveDeliveryPayload,
  RetrieveDeliveryResponse,
} from "./delivery-protocol";

export type DeliveryClientErrorKind = "verification_failed" | "unavailable" | "retryable";

export class DeliveryClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly kind: DeliveryClientErrorKind;

  constructor(status: number, code: string, message: string, kind: DeliveryClientErrorKind) {
    super(message);
    this.name = "DeliveryClientError";
    this.status = status;
    this.code = code;
    this.kind = kind;
  }
}

function classifyHttpError(status: number, code: string): DeliveryClientErrorKind {
  if (
    status === 401 ||
    status === 403 ||
    code === "unverified_contract" ||
    code === "invalid_signature" ||
    code === "unauthorized_buyer" ||
    code === "unauthorized_seller" ||
    code === "spec_hash_mismatch" ||
    code === "payout_handle_mismatch" ||
    code === "report_hash_mismatch" ||
    code === "invalid_settlement_tx"
  ) {
    return "verification_failed";
  }
  if (status === 503 || status === 502 || code === "verification_unavailable" || code === "chain_read_failed") {
    return "unavailable";
  }
  return "retryable";
}

const DEFAULT_AUTH_TTL_SECONDS = 180;

/**
 * Seller signs an EIP-712 `FulfillDelivery` attestation AFTER locally verifying `payout > 0n`
 * and submits the purchased report to `POST /api/procurement/delivery`.
 */
export async function signAndFulfillDelivery(params: {
  readonly walletClient: WalletClient;
  readonly seller: Address;
  readonly rfqAddress: Address;
  readonly rfqId: bigint;
  readonly specHash: Hex;
  readonly payoutHandle: Hex;
  readonly settlementTxHash?: Hex | null;
  readonly report: DeliveryReportInput;
  readonly chainId?: number;
  readonly doFetch?: typeof fetch;
}): Promise<FulfillDeliveryResponse> {
  const chainId = params.chainId ?? CHAIN_ID;
  const canonical = canonicalizeDeliveryReport(params.report);
  const now = Math.floor(Date.now() / 1000);
  const issuedAt = now;
  const expiresAt = now + DEFAULT_AUTH_TTL_SECONDS;
  const nonce = randomDeliveryNonce();

  const signedSettlementTxHash: Hex = params.settlementTxHash ?? zeroHash;
  const typed = buildFulfillTypedData({
    chainId,
    rfqAddress: params.rfqAddress,
    message: {
      rfqId: params.rfqId,
      specHash: params.specHash,
      seller: params.seller,
      payoutHandle: params.payoutHandle,
      settlementTxHash: signedSettlementTxHash,
      reportHash: canonical.reportHash,
      nonce,
      issuedAt: BigInt(issuedAt),
      expiresAt: BigInt(expiresAt),
    },
  });

  const signature = await params.walletClient.signTypedData({
    account: params.walletClient.account ?? params.seller,
    domain: typed.domain,
    types: typed.types,
    primaryType: typed.primaryType,
    message: typed.message,
  });

  const payload: FulfillDeliveryPayload = {
    chainId,
    rfqAddress: params.rfqAddress,
    rfqId: params.rfqId.toString(),
    specHash: params.specHash,
    seller: params.seller,
    payoutHandle: params.payoutHandle,
    settlementTxHash: params.settlementTxHash ?? null,
    report: {
      title: canonical.title,
      summary: canonical.summary,
      findings: canonical.findings,
    },
    reportHash: canonical.reportHash,
    nonce,
    issuedAt,
    expiresAt,
    signature,
    verificationMode: "seller_eip712_attestation",
  };

  const fetchImpl = params.doFetch ?? fetch;
  let res: Response;
  try {
    res = await fetchImpl("/api/procurement/delivery", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      cache: "no-store",
    });
  } catch (e) {
    throw new DeliveryClientError(
      0,
      "network_error",
      `Could not reach the delivery service: ${(e as Error)?.message ?? "network error"}`,
      "retryable",
    );
  }

  let json: Record<string, unknown> | null = null;
  try {
    json = (await res.json()) as Record<string, unknown>;
  } catch {
    json = null;
  }
  if (!res.ok || !json || json.ok !== true) {
    const code = typeof json?.error === "string" ? json.error : "delivery_failed";
    const msg = typeof json?.message === "string" ? json.message : `Delivery request failed (HTTP ${res.status}).`;
    throw new DeliveryClientError(res.status, code, msg, classifyHttpError(res.status, code));
  }
  return json as unknown as FulfillDeliveryResponse;
}

/**
 * Authorized Buyer (owner or operator) signs a short-lived EIP-712 `RetrieveDelivery` request
 * and retrieves delivered reports from `POST /api/procurement/delivery/retrieve`.
 */
export async function signAndRetrieveDeliveries(params: {
  readonly walletClient: WalletClient;
  readonly viewer: Address;
  readonly rfqAddress: Address;
  readonly rfqId: bigint;
  readonly specHash: Hex;
  readonly chainId?: number;
  readonly doFetch?: typeof fetch;
}): Promise<RetrieveDeliveryResponse> {
  const chainId = params.chainId ?? CHAIN_ID;
  const now = Math.floor(Date.now() / 1000);
  const issuedAt = now;
  const expiresAt = now + DEFAULT_AUTH_TTL_SECONDS;
  const nonce = randomDeliveryNonce();

  const typed = buildRetrieveTypedData({
    chainId,
    rfqAddress: params.rfqAddress,
    message: {
      rfqId: params.rfqId,
      specHash: params.specHash,
      viewer: params.viewer,
      nonce,
      issuedAt: BigInt(issuedAt),
      expiresAt: BigInt(expiresAt),
    },
  });

  const signature = await params.walletClient.signTypedData({
    account: params.walletClient.account ?? params.viewer,
    domain: typed.domain,
    types: typed.types,
    primaryType: typed.primaryType,
    message: typed.message,
  });

  const payload: RetrieveDeliveryPayload = {
    chainId,
    rfqAddress: params.rfqAddress,
    rfqId: params.rfqId.toString(),
    specHash: params.specHash,
    viewer: params.viewer,
    nonce,
    issuedAt,
    expiresAt,
    signature,
  };

  const fetchImpl = params.doFetch ?? fetch;
  let res: Response;
  try {
    res = await fetchImpl("/api/procurement/delivery/retrieve", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      cache: "no-store",
    });
  } catch (e) {
    throw new DeliveryClientError(
      0,
      "network_error",
      `Could not reach the delivery service: ${(e as Error)?.message ?? "network error"}`,
      "retryable",
    );
  }

  let json: Record<string, unknown> | null = null;
  try {
    json = (await res.json()) as Record<string, unknown>;
  } catch {
    json = null;
  }
  if (!res.ok || !json || json.ok !== true) {
    const code = typeof json?.error === "string" ? json.error : "retrieval_failed";
    const msg = typeof json?.message === "string" ? json.message : `Delivery retrieval failed (HTTP ${res.status}).`;
    throw new DeliveryClientError(res.status, code, msg, classifyHttpError(res.status, code));
  }
  return json as unknown as RetrieveDeliveryResponse;
}
