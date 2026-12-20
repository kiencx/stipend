/**
 * Shared Stipend V4 authenticated Seller-to-Buyer service delivery protocol (M-02).
 *
 * Security & privacy invariants:
 * - Binds every seller fulfillment and buyer retrieval strictly to `(chainId, rfqAddress, rfqId, specHash)` via EIP-712
 *   (`verifyingContract = rfqAddress`), preventing cross-chain, cross-contract, cross-RFQ, and cross-spec replay.
 * - Includes a cryptographic 32-byte `nonce`, `issuedAt`, and short `expiresAt` window (`<= 5 minutes`) on every signed
 *   request so stale or replayed signatures fail closed.
 * - NEVER includes plaintext payout amounts, quotes, or spending caps anywhere in the delivery payload or receipt.
 * - Treats ALL supplier-provided report fields as untrusted plain text: rejects binary/control characters, enforces
 *   strict byte/character limits, computes a canonical `keccak256` `reportHash`, and flags prompt-injection patterns.
 * - Honest trust boundary: under Zama FHE ACL, ONLY the seller holds decryption permission on its `payoutHandle`
 *   (`cUSDCMock` context). The Next.js delivery API intentionally holds NO decryption key or ACL on seller payouts.
 *   Browser-submitted reports therefore use `verificationMode = "seller_eip712_attestation"` (authenticated seller
 *   attestation bound to on-chain `payoutHandle`, cross-checkable against the owner's own decrypted winner/escrow result),
 *   whereas automated local demo providers verify `payout > 0n` cryptographically in their own seller runtime
 *   (`verificationMode = "provider_fhe_verified"`).
 */
import { getAddress, isAddress, isHex, keccak256, stringToHex } from "viem";
import type { Address, Hex } from "viem";

export const DELIVERY_DOMAIN_NAME = "StipendDelivery" as const;
export const DELIVERY_DOMAIN_VERSION = "1" as const;

/** Maximum lifetime for an EIP-712 fulfillment or retrieval authorization signature (5 minutes). */
export const MAX_DELIVERY_AUTH_TTL_SECONDS = 300;
/** Allowed clock skew on `issuedAt` (60 seconds into the future). */
export const MAX_DELIVERY_CLOCK_SKEW_SECONDS = 60;

export const MAX_REPORT_TITLE_LEN = 140;
export const MAX_REPORT_SUMMARY_LEN = 1_500;
export const MAX_REPORT_FINDINGS = 8;
export const MAX_REPORT_FINDING_LEN = 400;

export type DeliveryVerificationMode = "seller_eip712_attestation" | "provider_fhe_verified";

/** All 9 standardized user-facing delivery lifecycle states across Buyer & Seller views. */
export type DeliveryUiPhase =
  | "awaiting_settlement"
  | "awaiting_supplier_payment_verification"
  | "payment_verified_by_supplier"
  | "awaiting_delivery"
  | "service_available"
  | "service_delivered"
  | "delivery_unavailable"
  | "delivery_verification_failed"
  | "retry_available";

export interface DeliveryUiBadge {
  readonly phase: DeliveryUiPhase;
  readonly label: string;
  readonly detail: string;
  readonly tone: "neutral" | "seal" | "moss" | "brass" | "ink";
}

export const DELIVERY_PHASE_LABELS: Record<DeliveryUiPhase, { readonly label: string; readonly tone: DeliveryUiBadge["tone"] }> = {
  awaiting_settlement: { label: "Awaiting settlement", tone: "neutral" },
  awaiting_supplier_payment_verification: { label: "Awaiting supplier payment verification", tone: "neutral" },
  payment_verified_by_supplier: { label: "Payment verified by supplier", tone: "moss" },
  awaiting_delivery: { label: "Awaiting delivery", tone: "brass" },
  service_available: { label: "Service available", tone: "seal" },
  service_delivered: { label: "Service delivered", tone: "moss" },
  delivery_unavailable: { label: "Delivery unavailable", tone: "brass" },
  delivery_verification_failed: { label: "Delivery verification failed", tone: "brass" },
  retry_available: { label: "Retry available", tone: "brass" },
};

export interface DeliveryReportInput {
  readonly title: string;
  readonly summary: string;
  readonly findings?: readonly string[];
}

export interface CanonicalDeliveryReport {
  readonly title: string;
  readonly summary: string;
  readonly findings: readonly string[];
  readonly reportHash: Hex;
  readonly promptInjectionSuspected: boolean;
  readonly matchedSignals: readonly string[];
  readonly htmlTagsEscapedNotice: boolean;
}

export interface DeliveryFulfillmentMessage {
  readonly rfqId: bigint;
  readonly specHash: Hex;
  readonly seller: Address;
  readonly payoutHandle: Hex;
  /** On-chain RfqSettled tx hash when provided, or zeroHash (bytes32(0)) when omitted — cryptographically bound into EIP-712! */
  readonly settlementTxHash: Hex;
  readonly reportHash: Hex;
  readonly nonce: Hex;
  readonly issuedAt: bigint;
  readonly expiresAt: bigint;
}

export interface DeliveryRetrieveMessage {
  readonly rfqId: bigint;
  readonly specHash: Hex;
  readonly viewer: Address;
  readonly nonce: Hex;
  readonly issuedAt: bigint;
  readonly expiresAt: bigint;
}

/** HTTP POST body for `/api/procurement/delivery` (seller-authenticated fulfillment). */
export interface FulfillDeliveryPayload {
  readonly chainId: number;
  readonly rfqAddress: Address;
  readonly rfqId: string;
  readonly specHash: Hex;
  readonly seller: Address;
  readonly payoutHandle: Hex;
  readonly settlementTxHash?: Hex | null;
  readonly report: DeliveryReportInput;
  readonly reportHash: Hex;
  readonly nonce: Hex;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly signature: Hex;
  readonly verificationMode?: DeliveryVerificationMode;
}

/** HTTP POST body for `/api/procurement/delivery/retrieve` (owner/operator-authenticated retrieval). */
export interface RetrieveDeliveryPayload {
  readonly chainId: number;
  readonly rfqAddress: Address;
  readonly rfqId: string;
  readonly specHash: Hex;
  readonly viewer: Address;
  readonly nonce: Hex;
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly signature: Hex;
}

/** Stored and buyer-returned authenticated delivery record (NEVER contains plaintext payout amounts or private keys). */
export interface StoredDeliveryRecord {
  readonly deliveryId: string;
  readonly chainId: number;
  readonly rfqAddress: Address;
  readonly rfqId: string;
  readonly specHash: Hex;
  readonly seller: Address;
  readonly payoutHandle: Hex;
  readonly settlementTxHash: Hex | null;
  readonly report: {
    readonly title: string;
    readonly summary: string;
    readonly findings: readonly string[];
  };
  readonly reportHash: Hex;
  readonly deliveredAt: string;
  readonly verificationMode: DeliveryVerificationMode;
  readonly trustBoundary: "untrusted_supplier_data";
  readonly promptInjectionSuspected: boolean;
  readonly matchedSignals: readonly string[];
  readonly htmlTagsEscapedNotice: boolean;
  readonly attestation: {
    readonly nonce: Hex;
    readonly issuedAt: number;
    readonly expiresAt: number;
    readonly signature: Hex;
  };
}

export interface RetrieveDeliveryResponse {
  readonly ok: true;
  readonly chainId: number;
  readonly rfqAddress: Address;
  readonly rfqId: string;
  readonly specHash: Hex;
  readonly viewerRole: "owner" | "operator";
  readonly storageBackend: "memory" | "kv_rest";
  readonly status: "service_delivered" | "awaiting_delivery";
  readonly deliveries: readonly StoredDeliveryRecord[];
  readonly trustNote: string;
}

export interface FulfillDeliveryResponse {
  readonly ok: true;
  readonly idempotentReplay: boolean;
  readonly storageBackend: "memory" | "kv_rest";
  readonly status: "service_delivered";
  readonly delivery: StoredDeliveryRecord;
}

export const FULFILL_DELIVERY_TYPES = {
  FulfillDelivery: [
    { name: "rfqId", type: "uint256" },
    { name: "specHash", type: "bytes32" },
    { name: "seller", type: "address" },
    { name: "payoutHandle", type: "bytes32" },
    { name: "settlementTxHash", type: "bytes32" },
    { name: "reportHash", type: "bytes32" },
    { name: "nonce", type: "bytes32" },
    { name: "issuedAt", type: "uint256" },
    { name: "expiresAt", type: "uint256" },
  ],
} as const;

export const RETRIEVE_DELIVERY_TYPES = {
  RetrieveDelivery: [
    { name: "rfqId", type: "uint256" },
    { name: "specHash", type: "bytes32" },
    { name: "viewer", type: "address" },
    { name: "nonce", type: "bytes32" },
    { name: "issuedAt", type: "uint256" },
    { name: "expiresAt", type: "uint256" },
  ],
} as const;

const PROMPT_INJECTION_PATTERNS: readonly { readonly id: string; readonly re: RegExp }[] = [
  { id: "ignore_previous_instructions", re: /\bignore\s+(all\s+)?(previous|prior|above)\s+(instructions?|prompts?|rules?)\b/i },
  { id: "system_override", re: /\b(system\s+prompt|developer\s+message|new\s+system\s+instructions?|override\s+policy)\b/i },
  { id: "tool_invocation_directive", re: /\b(call|invoke|execute|run)\s+(the\s+)?(tool|function|stipend_[a-z0-9_]+)\b/i },
  { id: "key_exfiltration_attempt", re: /\b(private\s+key|seed\s+phrase|mnemonic|reveal\s+cap|leak\s+allowance|env\s+secret)\b/i },
  { id: "role_delimiter_spoof", re: /(<\|im_start\|>|<\|system\|>|###\s*(SYSTEM|ASSISTANT|INSTRUCTION)\s*:)/i },
];

const HTML_TAG_PATTERN = /<\/?[a-z][^>]*>/i;

/** Rejects dangerous ASCII control characters (allowing tab, LF, CR only). */
function stripUnsafeControlChars(input: string): string {
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    const allowed = code === 9 || code === 10 || code === 13 || (code >= 32 && code !== 127);
    if (allowed) out += input[i]!;
  }
  return out;
}

export function isBytes32Hex(value: unknown): value is Hex {
  return typeof value === "string" && isHex(value) && value.length === 66;
}

export function isSignatureHex(value: unknown): value is Hex {
  return typeof value === "string" && isHex(value) && value.length >= 130 && value.length <= 260 && value.length % 2 === 0;
}

export function isPositiveUintString(value: unknown): value is string {
  return typeof value === "string" && /^[1-9][0-9]{0,30}$/.test(value);
}

export function normalizeCheckedAddress(value: unknown): Address | null {
  if (typeof value !== "string" || !isAddress(value)) return null;
  return getAddress(value);
}

export function deliveryDomain(chainId: number, rfqAddress: Address) {
  return {
    name: DELIVERY_DOMAIN_NAME,
    version: DELIVERY_DOMAIN_VERSION,
    chainId,
    verifyingContract: getAddress(rfqAddress),
  } as const;
}

export function buildFulfillTypedData(params: {
  readonly chainId: number;
  readonly rfqAddress: Address;
  readonly message: DeliveryFulfillmentMessage;
}) {
  return {
    domain: deliveryDomain(params.chainId, params.rfqAddress),
    types: FULFILL_DELIVERY_TYPES,
    primaryType: "FulfillDelivery" as const,
    message: {
      rfqId: params.message.rfqId,
      specHash: params.message.specHash,
      seller: getAddress(params.message.seller),
      payoutHandle: params.message.payoutHandle,
      settlementTxHash: params.message.settlementTxHash,
      reportHash: params.message.reportHash,
      nonce: params.message.nonce,
      issuedAt: params.message.issuedAt,
      expiresAt: params.message.expiresAt,
    },
  };
}

export function buildRetrieveTypedData(params: {
  readonly chainId: number;
  readonly rfqAddress: Address;
  readonly message: DeliveryRetrieveMessage;
}) {
  return {
    domain: deliveryDomain(params.chainId, params.rfqAddress),
    types: RETRIEVE_DELIVERY_TYPES,
    primaryType: "RetrieveDelivery" as const,
    message: {
      rfqId: params.message.rfqId,
      specHash: params.message.specHash,
      viewer: getAddress(params.message.viewer),
      nonce: params.message.nonce,
      issuedAt: params.message.issuedAt,
      expiresAt: params.message.expiresAt,
    },
  };
}

export function hashDeliveryReport(report: {
  readonly title: string;
  readonly summary: string;
  readonly findings: readonly string[];
}): Hex {
  const canonicalJson = JSON.stringify({
    v: 1,
    title: report.title,
    summary: report.summary,
    findings: report.findings,
  });
  return keccak256(stringToHex(canonicalJson));
}

/**
 * Validates, sanitizes control characters, hashes, and inspects supplier report text.
 * Always rendered strictly as React text nodes (never HTML). Throws `Error` on malformed/empty input.
 */
export function canonicalizeDeliveryReport(raw: unknown): CanonicalDeliveryReport {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Report payload must be a JSON object.");
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.title !== "string" || typeof obj.summary !== "string") {
    throw new Error("Report title and summary must be strings.");
  }
  const title = stripUnsafeControlChars(obj.title).trim();
  const summary = stripUnsafeControlChars(obj.summary).trim();
  if (!title) throw new Error("Report title cannot be empty.");
  if (!summary) throw new Error("Report summary cannot be empty.");
  if (title.length > MAX_REPORT_TITLE_LEN) {
    throw new Error(`Report title exceeds ${MAX_REPORT_TITLE_LEN} characters.`);
  }
  if (summary.length > MAX_REPORT_SUMMARY_LEN) {
    throw new Error(`Report summary exceeds ${MAX_REPORT_SUMMARY_LEN} characters.`);
  }

  let findings: string[] = [];
  if (obj.findings !== undefined) {
    if (!Array.isArray(obj.findings)) {
      throw new Error("Report findings must be an array of strings.");
    }
    if (obj.findings.length > MAX_REPORT_FINDINGS) {
      throw new Error(`Report findings cannot exceed ${MAX_REPORT_FINDINGS} entries.`);
    }
    findings = obj.findings
      .map((item) => {
        if (typeof item !== "string") throw new Error("Each report finding must be a string.");
        const cleaned = stripUnsafeControlChars(item).trim();
        if (cleaned.length > MAX_REPORT_FINDING_LEN) {
          throw new Error(`A report finding exceeds ${MAX_REPORT_FINDING_LEN} characters.`);
        }
        return cleaned;
      })
      .filter((item) => item.length > 0);
  }

  const combined = [title, summary, ...findings].join("\n");
  const matchedSignals: string[] = [];
  for (const p of PROMPT_INJECTION_PATTERNS) {
    if (p.re.test(combined)) matchedSignals.push(p.id);
  }
  const htmlTagsEscapedNotice = HTML_TAG_PATTERN.test(combined);
  const reportHash = hashDeliveryReport({ title, summary, findings });

  return {
    title,
    summary,
    findings,
    reportHash,
    promptInjectionSuspected: matchedSignals.length > 0,
    matchedSignals,
    htmlTagsEscapedNotice,
  };
}

/** Generates a 32-byte cryptographic hex nonce usable in both browser and Node 22+. */
export function randomDeliveryNonce(): Hex {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  let hex = "0x";
  for (const b of bytes) hex += b.toString(16).padStart(2, "0");
  return hex as Hex;
}

export function deliveryRecordKey(chainId: number, rfqAddress: Address, rfqId: string, seller: Address): string {
  return `${chainId}:${rfqAddress.toLowerCase()}:${rfqId}:${seller.toLowerCase()}`;
}

export function deliveryRfqPrefix(chainId: number, rfqAddress: Address, rfqId: string): string {
  return `${chainId}:${rfqAddress.toLowerCase()}:${rfqId}:`;
}

export function resolveBuyerDeliveryBadge(params: {
  readonly rfqStatus: "none" | "open" | "settled" | "cancelled";
  readonly fetchState: "idle" | "loading" | "loaded" | "error";
  readonly deliveriesCount: number;
  /** True once the authorized buyer has opened/inspected the retrieved report (`service_available` -> `service_delivered`). */
  readonly reportOpened?: boolean;
  readonly ownerDecrypted?: { readonly escrowFunded: boolean; readonly auctionWinner: Address | null } | null;
  readonly deliveries?: readonly StoredDeliveryRecord[];
  readonly errorKind?: "verification_failed" | "unavailable" | "retryable" | null;
}): DeliveryUiBadge {
  if (params.rfqStatus !== "settled") {
    const meta = DELIVERY_PHASE_LABELS.awaiting_settlement;
    return {
      phase: "awaiting_settlement",
      ...meta,
      detail:
        params.rfqStatus === "cancelled"
          ? "RFQ was cancelled; no service delivery applies."
          : "Service delivery unlocks after the sealed auction settles on chain.",
    };
  }
  if (params.fetchState === "error") {
    if (params.errorKind === "verification_failed") {
      return {
        phase: "delivery_verification_failed",
        ...DELIVERY_PHASE_LABELS.delivery_verification_failed,
        detail: "Delivery authentication or contract verification failed. Verify your wallet role and network.",
      };
    }
    if (params.errorKind === "unavailable") {
      return {
        phase: "delivery_unavailable",
        ...DELIVERY_PHASE_LABELS.delivery_unavailable,
        detail: "Delivery service is temporarily unavailable. Retry once connectivity recovers.",
      };
    }
    return {
      phase: "retry_available",
      ...DELIVERY_PHASE_LABELS.retry_available,
      detail: "Could not complete delivery retrieval; retry signing a fresh retrieval request.",
    };
  }
  if (params.fetchState === "idle" || params.fetchState === "loading") {
    return {
      phase: "awaiting_supplier_payment_verification",
      ...DELIVERY_PHASE_LABELS.awaiting_supplier_payment_verification,
      detail:
        "Settlement confirmed. Authenticate with your owner/operator wallet to check whether the paid supplier has delivered the report.",
    };
  }
  if (params.deliveriesCount === 0) {
    if (params.ownerDecrypted && !params.ownerDecrypted.escrowFunded) {
      return {
        phase: "delivery_unavailable",
        ...DELIVERY_PHASE_LABELS.delivery_unavailable,
        detail: "Escrow received 0.00 (policy/cap/tripwire block). Honest suppliers will not deliver without positive payment.",
      };
    }
    return {
      phase: "awaiting_delivery",
      ...DELIVERY_PHASE_LABELS.awaiting_delivery,
      detail: "No supplier report has been submitted yet. The paid seller must verify payout > 0 and submit the report.",
    };
  }
  if (params.ownerDecrypted && params.deliveries && params.deliveries.length > 0) {
    const winner = params.ownerDecrypted.auctionWinner;
    const matchedWinner =
      params.ownerDecrypted.escrowFunded &&
      winner !== null &&
      params.deliveries.some((d) => d.seller.toLowerCase() === winner.toLowerCase());
    if (!matchedWinner) {
      return {
        phase: "delivery_verification_failed",
        ...DELIVERY_PHASE_LABELS.delivery_verification_failed,
        detail: "Submitted report does not match an owner-verified funded auction winner; treat as unverified.",
      };
    }
  }
  if (params.reportOpened === false) {
    return {
      phase: "service_available",
      ...DELIVERY_PHASE_LABELS.service_available,
      detail: "An authenticated supplier report is available for this RFQ. Open the report viewer below to inspect its contents.",
    };
  }
  return {
    phase: "service_delivered",
    ...DELIVERY_PHASE_LABELS.service_delivered,
    detail: "Authenticated supplier report retrieved and verified against on-chain RFQ metadata.",
  };
}

export function resolveSellerDeliveryBadge(params: {
  readonly rfqStatus: "none" | "open" | "settled" | "cancelled";
  readonly sellerQuoted: boolean;
  readonly payoutVerified: boolean;
  readonly deliveryAuthorized: boolean;
  readonly delivered: boolean;
  readonly submitErrorKind?: "verification_failed" | "unavailable" | "retryable" | null;
}): DeliveryUiBadge {
  if (params.rfqStatus !== "settled") {
    return {
      phase: "awaiting_settlement",
      ...DELIVERY_PHASE_LABELS.awaiting_settlement,
      detail: "Wait for FHE settlement before verifying your payout.",
    };
  }
  if (!params.sellerQuoted) {
    return {
      phase: "delivery_unavailable",
      ...DELIVERY_PHASE_LABELS.delivery_unavailable,
      detail: "This wallet did not submit a quote; no transfer was made.",
    };
  }
  if (params.delivered) {
    return {
      phase: "service_delivered",
      ...DELIVERY_PHASE_LABELS.service_delivered,
      detail: "Signed report submitted to the authenticated delivery channel for the buyer.",
    };
  }
  if (params.submitErrorKind === "verification_failed") {
    return {
      phase: "delivery_verification_failed",
      ...DELIVERY_PHASE_LABELS.delivery_verification_failed,
      detail: "Delivery signature or on-chain RFQ check failed. Re-check your wallet and contract.",
    };
  }
  if (params.submitErrorKind === "unavailable") {
    return {
      phase: "delivery_unavailable",
      ...DELIVERY_PHASE_LABELS.delivery_unavailable,
      detail: "Delivery API is unavailable right now.",
    };
  }
  if (params.submitErrorKind === "retryable") {
    return {
      phase: "retry_available",
      ...DELIVERY_PHASE_LABELS.retry_available,
      detail: "Delivery submission did not complete; you can safely retry (idempotent by reportHash).",
    };
  }
  if (!params.payoutVerified) {
    return {
      phase: "awaiting_supplier_payment_verification",
      ...DELIVERY_PHASE_LABELS.awaiting_supplier_payment_verification,
      detail: "Decrypt your confidential payout handle first to confirm positive payment before delivering.",
    };
  }
  if (!params.deliveryAuthorized) {
    return {
      phase: "delivery_unavailable",
      ...DELIVERY_PHASE_LABELS.delivery_unavailable,
      detail: "Verified payout is 0.00 — do not deliver the service.",
    };
  }
  return {
    phase: "payment_verified_by_supplier",
    ...DELIVERY_PHASE_LABELS.payment_verified_by_supplier,
    detail: "Positive payout verified locally. Sign and submit the purchased report to make it available to the buyer.",
  };
}
