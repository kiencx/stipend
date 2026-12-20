/**
 * Typed errors. Every error the SDK throws on purpose is a {@link StipendError} with a machine-readable `code` and a
 * `retryable` flag. Messages never contain a decrypted amount.
 */

export type StipendErrorCode =
  // configuration and input
  | "config"
  | "invalid_invoice"
  | "invoice_expired"
  | "price_limit"
  // merchant-side invoice state
  | "invoice_not_found"
  | "invoice_used"
  | "invoice_busy"
  | "resource_mismatch"
  | "invalid_payment_proof"
  // payment verification
  | "payment_not_found"
  | "payment_reverted"
  | "payment_unconfirmed"
  | "payment_reorged"
  | "no_payment_event"
  | "wrong_chain"
  | "wrong_contract"
  | "wrong_merchant"
  | "wrong_invoice"
  | "wrong_allowance"
  | "paid_after_expiry"
  | "payment_refused"
  | "underpaid"
  // chain and FHE
  | "contract_revert"
  | "transaction_failed"
  | "operator_removal_failed"
  | "decryption_failed"
  | "not_entitled"
  | "faucet_cooldown"
  // HTTP 402 client
  | "payment_rejected"
  | "payment_delivery"
  | "merchant_protocol"
  // RFQ procurement
  | "rfq_wrong_owner"
  | "rfq_wrong_operator"
  | "rfq_unauthorized_seller"
  | "rfq_stale_binding"
  | "rfq_not_ready"
  | "rfq_expired"
  | "rfq_duplicate_order"
  | "rfq_quote_handle_reused"
  | "rfq_recovery_required"
  | "rfq_unverified_contract";

export class StipendError extends Error {
  readonly code: StipendErrorCode;
  readonly retryable: boolean;
  constructor(code: StipendErrorCode, message: string, options?: { retryable?: boolean; cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = new.target.name;
    this.code = code;
    this.retryable = options?.retryable ?? false;
  }
}

export class ConfigError extends StipendError {
  constructor(message: string) {
    super("config", message);
  }
}

/** The invoice is malformed, expired, or does not match this client's chain/contract/token. */
export class InvoiceError extends StipendError {
  constructor(code: "invalid_invoice" | "invoice_expired", message: string) {
    super(code, message);
  }
}

/** The client-side price guard refused an invoice. Nothing was paid. */
export class PriceLimitError extends StipendError {
  readonly price: bigint;
  readonly maxPrice: bigint;
  constructor(price: bigint, maxPrice: bigint) {
    super("price_limit", "invoice price is above the client's maximum price; nothing was paid");
    this.price = price;
    this.maxPrice = maxPrice;
  }
}

export type VerificationErrorCode = Extract<
  StipendErrorCode,
  | "invoice_not_found"
  | "invoice_used"
  | "invoice_busy"
  | "invoice_expired"
  | "resource_mismatch"
  | "invalid_payment_proof"
  | "payment_not_found"
  | "payment_reverted"
  | "payment_unconfirmed"
  | "payment_reorged"
  | "no_payment_event"
  | "wrong_chain"
  | "wrong_contract"
  | "wrong_merchant"
  | "wrong_invoice"
  | "wrong_allowance"
  | "paid_after_expiry"
  | "payment_refused"
  | "underpaid"
  | "decryption_failed"
>;

const RETRYABLE_VERIFICATION: ReadonlySet<VerificationErrorCode> = new Set([
  "payment_not_found",
  "payment_unconfirmed",
  "payment_reorged",
  "invoice_busy",
  "decryption_failed",
]);

/** Merchant-side payment verification failed. `retryable` errors (not mined yet, not confirmed yet, ciphertext not
 *  ready yet) can be retried with the same transaction; the others cannot. */
export class VerificationError extends StipendError {
  declare readonly code: VerificationErrorCode;
  constructor(code: VerificationErrorCode, message: string, options?: { cause?: unknown }) {
    super(code, message, { retryable: RETRYABLE_VERIFICATION.has(code), cause: options?.cause });
  }
}

/** A contract call reverted (in simulation or on chain). `errorName` is the decoded Solidity error when known. */
export class ContractRevertError extends StipendError {
  readonly errorName: string | undefined;
  readonly args: readonly unknown[] | undefined;
  readonly txHash: `0x${string}` | undefined;
  constructor(
    message: string,
    details: { errorName?: string; args?: readonly unknown[]; txHash?: `0x${string}`; cause?: unknown } = {},
  ) {
    super("contract_revert", message, { cause: details.cause });
    this.errorName = details.errorName;
    this.args = details.args;
    this.txHash = details.txHash;
  }
}

/** A transaction could not be sent or its outcome could not be read (RPC error, wallet rejection, receipt timeout).
 *  Not a revert. When `txHash` is set the transaction was broadcast and may still be mined. */
export class TransactionError extends StipendError {
  readonly txHash: `0x${string}` | undefined;
  /** Set (non-enumerable) by `agent.pay` / `fetchWithPay` when the payment was BROADCAST but its receipt could not be
   *  read: the payment may still be mined. Resume with `fetchWithPay(url, init, { resume: err.proof })` instead of
   *  paying again. Contains the invoice secret: do not log it. */
  declare readonly proof?: { readonly txHash: `0x${string}`; readonly invoiceId: `0x${string}`; readonly secret: `0x${string}` };
  constructor(message: string, details: { txHash?: `0x${string}`; cause?: unknown } = {}) {
    super("transaction_failed", message, { retryable: true, cause: details.cause });
    this.txHash = details.txHash;
  }
}

/** `revoke(id, { removeOperator: true })`: the revoke WAS mined, but `setOperator(stipend, 0)` failed. Stipend is still
 *  the token operator; retry with `removeOperator()`. */
export class OperatorRemovalError extends StipendError {
  readonly revokeTxHash: `0x${string}`;
  constructor(revokeTxHash: `0x${string}`, cause: unknown) {
    super("operator_removal_failed", "revoke was mined, but removing the token operator failed; call removeOperator()", { cause });
    this.revokeTxHash = revokeTxHash;
  }
}

/** Decryption through the relayer/KMS failed. Usually retryable (ciphertext not ready, relayer busy). */
export class DecryptionError extends StipendError {
  constructor(message: string, options?: { retryable?: boolean; cause?: unknown }) {
    super("decryption_failed", message, { retryable: options?.retryable ?? true, cause: options?.cause });
  }
}

/** The account is not on the ACL of the handle (for example the agent asking for its caps). Never retryable. */
export class NotEntitledError extends StipendError {
  readonly account: `0x${string}`;
  constructor(account: `0x${string}`, options?: { cause?: unknown }) {
    super("not_entitled", "this account is not allowed to decrypt the requested value", { cause: options?.cause });
    this.account = account;
  }
}

/** The faucet refused: one claim per address per 24 h. */
export class FaucetCooldownError extends StipendError {
  readonly nextClaimAt: bigint;
  constructor(nextClaimAt: bigint) {
    super("faucet_cooldown", `faucet already claimed; next claim at ${new Date(Number(nextClaimAt) * 1000).toISOString()}`);
    this.nextClaimAt = nextClaimAt;
  }
}

/** Proof of a payment, kept so a failed delivery can be resumed (`fetchWithPay(..., { resume })`). The secret is
 *  non-enumerable so logging or serialising the error does not print it. */
function attachProof(target: object, proof: unknown): void {
  if (proof !== undefined) Object.defineProperty(target, "proof", { value: proof, enumerable: false });
}

/** The payment was made but delivering the paid request failed (network error, merchant down). Resume with
 *  `fetchWithPay(url, init, { resume: err.proof })`; do NOT pay again. */
export class PaymentDeliveryError extends StipendError {
  readonly txHash: `0x${string}`;
  /** The HTTP status when the paid request was answered but refused before the merchant's check (429 rate limit, 403
   *  firewall); undefined on a network error. */
  readonly status: number | undefined;
  declare readonly proof: { readonly txHash: `0x${string}`; readonly invoiceId: `0x${string}`; readonly secret: `0x${string}` };
  constructor(txHash: `0x${string}`, proof: unknown, cause: unknown, details: { status?: number } = {}) {
    super(
      "payment_delivery",
      details.status !== undefined
        ? `payment made, but the paid request was refused with HTTP ${details.status} (rate limit or firewall); resume with err.proof later`
        : "payment made, but the paid request failed; resume with err.proof",
      { retryable: true, cause },
    );
    this.txHash = txHash;
    this.status = details.status;
    attachProof(this, proof);
  }
}

/** The merchant answered the paid retry with another 402 (payment refused, underpaid, invoice reused...). */
export class PaymentRejectedError extends StipendError {
  readonly status: number;
  readonly reason: string | undefined;
  readonly txHash: `0x${string}` | undefined;
  readonly body: unknown;
  /** Present (non-enumerable) when the payment may still be accepted later (reason `payment_pending`). */
  declare readonly proof?: { readonly txHash: `0x${string}`; readonly invoiceId: `0x${string}`; readonly secret: `0x${string}` };
  constructor(details: { status: number; reason?: string; message?: string; txHash?: `0x${string}`; body?: unknown; proof?: unknown }) {
    super(
      "payment_rejected",
      `merchant did not accept the payment (HTTP ${details.status}${details.reason ? `, ${details.reason}` : ""})`,
    );
    this.status = details.status;
    this.reason = details.reason;
    this.txHash = details.txHash;
    this.body = details.body;
    attachProof(this, details.proof);
  }
}

/** The merchant answered something that is not a valid x402-style Stipend response. */
export class MerchantProtocolError extends StipendError {
  constructor(message: string) {
    super("merchant_protocol", message);
  }
}
