/**
 * Browser-side check of a live run's seller signature: rebuilds the EIP-712 FulfillDelivery typed data from the public
 * message fields stored with the run, recovers the signer with viem, and checks that the signed reportHash is the
 * canonical hash of the report shown on the page. Every input is public; nothing is sent anywhere.
 */
import { isAddressEqual, recoverTypedDataAddress } from "viem";
import type { Address, Hex } from "viem";
import { buildFulfillTypedData, canonicalizeDeliveryReport } from "./delivery-protocol";

/** The public message a seller signed when it filed the report into the buyer's delivery archive. */
export interface LiveRunAttestation {
  readonly chainId: number;
  readonly rfqAddress: Address;
  readonly rfqId: string;
  readonly specHash: Hex;
  readonly seller: Address;
  readonly payoutHandle: Hex;
  /** zeroHash when the seller did not bind a settlement tx (the hosted providers do not). */
  readonly settlementTxHash: Hex;
  readonly reportHash: Hex;
  readonly nonce: Hex;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

export interface VerifiableReport {
  readonly seller: Address;
  readonly title: string;
  readonly summary: string;
  readonly findings: readonly string[];
  readonly reportHash: Hex;
  readonly signature: Hex | null;
  readonly attestation?: LiveRunAttestation | null;
}

/** The run the report is shown for: the signed message must name exactly this RFQ. */
export interface ExpectedRfq {
  readonly chainId: number;
  readonly rfqAddress: Address;
  readonly rfqId: string;
  readonly specHash: Hex;
}

export type SignatureCheck =
  | { readonly ok: true; readonly signer: Address }
  | {
      readonly ok: false;
      readonly reason: "no_signature" | "wrong_rfq" | "report_hash_mismatch" | "wrong_signer" | "invalid_signature";
      readonly message: string;
      readonly signer?: Address;
    };

function sameRfqId(a: string, b: string): boolean {
  try {
    return BigInt(a) === BigInt(b);
  } catch {
    return false;
  }
}

/**
 * Checks the report against the seller's signature, and the signed message against the run it is displayed in (chain,
 * RFQ contract, RFQ id and spec hash), so a valid signature for another RFQ cannot pass for this one.
 */
export async function verifyReportSignature(report: VerifiableReport, expected: ExpectedRfq): Promise<SignatureCheck> {
  const a = report.attestation;
  if (!report.signature || !a) {
    return { ok: false, reason: "no_signature", message: "No archived signature to check for this report." };
  }
  if (
    a.chainId !== expected.chainId ||
    a.rfqAddress.toLowerCase() !== expected.rfqAddress.toLowerCase() ||
    !sameRfqId(a.rfqId, expected.rfqId) ||
    a.specHash.toLowerCase() !== expected.specHash.toLowerCase()
  ) {
    return { ok: false, reason: "wrong_rfq", message: "The signed message names a different chain, contract, RFQ or spec than this run." };
  }
  // The displayed report must hash to the signed reportHash, and so must the hash the run recorded.
  let displayedHash: Hex;
  try {
    displayedHash = canonicalizeDeliveryReport({ title: report.title, summary: report.summary, findings: [...report.findings] }).reportHash;
  } catch {
    return { ok: false, reason: "report_hash_mismatch", message: "The displayed report is not a valid canonical report." };
  }
  if (displayedHash.toLowerCase() !== a.reportHash.toLowerCase() || report.reportHash.toLowerCase() !== a.reportHash.toLowerCase()) {
    return { ok: false, reason: "report_hash_mismatch", message: "The displayed report does not match the signed report hash." };
  }
  let signer: Address;
  try {
    const typed = buildFulfillTypedData({
      chainId: a.chainId,
      rfqAddress: a.rfqAddress,
      message: {
        rfqId: BigInt(a.rfqId),
        specHash: a.specHash,
        seller: a.seller,
        payoutHandle: a.payoutHandle,
        settlementTxHash: a.settlementTxHash,
        reportHash: a.reportHash,
        nonce: a.nonce,
        issuedAt: BigInt(a.issuedAt),
        expiresAt: BigInt(a.expiresAt),
      },
    });
    signer = await recoverTypedDataAddress({ ...typed, signature: report.signature });
  } catch {
    return { ok: false, reason: "invalid_signature", message: "The signature could not be checked against the signed message." };
  }
  if (!isAddressEqual(signer, report.seller) || !isAddressEqual(a.seller, report.seller)) {
    return { ok: false, reason: "wrong_signer", message: "The signature was not made by the supplier that delivered.", signer };
  }
  return { ok: true, signer };
}
