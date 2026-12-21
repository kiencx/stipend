/**
 * Browser-side "Verify signature": rebuilds the FulfillDelivery typed data from the run's public message fields, recovers
 * the signer and checks the displayed report against the signed reportHash.
 */
import { describe, expect, it } from "vitest";
import { keccak256, toBytes, zeroHash } from "viem";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ADDRESSES } from "@/lib/config";
import { buildFulfillTypedData, canonicalizeDeliveryReport } from "@/lib/rfq/delivery-protocol";
import { verifyReportSignature } from "@/lib/rfq/verify-attestation";
import type { LiveRunAttestation, VerifiableReport } from "@/lib/rfq/verify-attestation";

const SELLER = privateKeyToAccount(`0x${"42".repeat(32)}`);
const OTHER = privateKeyToAccount(`0x${"43".repeat(32)}`);
const SPEC = keccak256(toBytes("spec"));
const EXPECTED = { chainId: 97, rfqAddress: ADDRESSES.rfq, rfqId: "9", specHash: SPEC };
const REPORT = { title: "Stablecoin flows", summary: "Synthetic summary.", findings: ["one", "two"] };

async function signed(signer = SELLER): Promise<VerifiableReport> {
  const reportHash = canonicalizeDeliveryReport(REPORT).reportHash;
  const attestation: LiveRunAttestation = {
    chainId: 97,
    rfqAddress: ADDRESSES.rfq,
    rfqId: "9",
    specHash: SPEC,
    seller: SELLER.address,
    payoutHandle: keccak256(toBytes("payout")),
    settlementTxHash: zeroHash,
    reportHash,
    nonce: keccak256(toBytes("nonce")),
    issuedAt: 1_900_000_000,
    expiresAt: 1_900_000_120,
  };
  const typed = buildFulfillTypedData({
    chainId: attestation.chainId,
    rfqAddress: attestation.rfqAddress,
    message: {
      rfqId: 9n,
      specHash: attestation.specHash,
      seller: attestation.seller,
      payoutHandle: attestation.payoutHandle,
      settlementTxHash: attestation.settlementTxHash,
      reportHash,
      nonce: attestation.nonce,
      issuedAt: BigInt(attestation.issuedAt),
      expiresAt: BigInt(attestation.expiresAt),
    },
  });
  const signature = await signer.signTypedData(typed);
  return { seller: SELLER.address, ...REPORT, reportHash, signature, attestation };
}

describe("verifyReportSignature", () => {
  it("passes for a signature by the delivering seller over the displayed report", async () => {
    const out = await verifyReportSignature(await signed(), EXPECTED);
    expect(out).toEqual({ ok: true, signer: SELLER.address });
  });

  it("fails when the displayed report was tampered with", async () => {
    const r = await signed();
    const out = await verifyReportSignature({ ...r, summary: "Edited summary." }, EXPECTED);
    expect(out).toMatchObject({ ok: false, reason: "report_hash_mismatch" });
    const out2 = await verifyReportSignature({ ...r, findings: [...r.findings, "three"] }, EXPECTED);
    expect(out2).toMatchObject({ ok: false, reason: "report_hash_mismatch" });
  });

  it("fails when another key signed, or when the signed message is altered", async () => {
    const wrong = await verifyReportSignature(await signed(OTHER), EXPECTED);
    expect(wrong).toMatchObject({ ok: false, reason: "wrong_signer", signer: OTHER.address });
    const r = await signed();
    const altered = await verifyReportSignature({ ...r, attestation: { ...r.attestation!, nonce: keccak256(toBytes("other nonce")) } }, EXPECTED);
    expect(altered).toMatchObject({ ok: false, reason: "wrong_signer" });
    const otherSeller = await verifyReportSignature({ ...r, seller: OTHER.address }, EXPECTED);
    expect(otherSeller).toMatchObject({ ok: false, reason: "wrong_signer" });
  });

  it("fails with wrong_rfq when the signed message names another chain, contract, RFQ or spec than the run", async () => {
    const r = await signed();
    // Checksum vs lowercase address and "09" vs "9" are the same run.
    expect(await verifyReportSignature(r, { ...EXPECTED, rfqAddress: ADDRESSES.rfq.toLowerCase() as Hex, rfqId: "09" })).toMatchObject({ ok: true });
    for (const other of [
      { ...EXPECTED, chainId: 56 },
      { ...EXPECTED, rfqAddress: "0x0000000000000000000000000000000000000001" as Hex },
      { ...EXPECTED, rfqId: "10" },
      { ...EXPECTED, specHash: keccak256(toBytes("other spec")) },
    ]) {
      expect(await verifyReportSignature(r, other)).toMatchObject({ ok: false, reason: "wrong_rfq" });
    }
  });

  it("reports a missing or malformed signature explicitly", async () => {
    const r = await signed();
    expect(await verifyReportSignature({ ...r, signature: null }, EXPECTED)).toMatchObject({ ok: false, reason: "no_signature" });
    expect(await verifyReportSignature({ ...r, attestation: null }, EXPECTED)).toMatchObject({ ok: false, reason: "no_signature" });
    expect(await verifyReportSignature({ ...r, signature: "0x1234" as Hex }, EXPECTED)).toMatchObject({ ok: false, reason: "invalid_signature" });
  });
});
