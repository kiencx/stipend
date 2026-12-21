// The seller bot's Stipend read: whatever the decryption attempt does, the public answer never depends on the caps.
import { describe, expect, it, vi } from "vitest";

const PER_TX = `0x${"11".repeat(32)}`;
const PERIOD = `0x${"22".repeat(32)}`;
const decryption: { impl: () => Promise<bigint[]> } = { impl: async () => [] };

vi.mock("@/lib/server/merchant", () => ({
  getMerchant: () => ({
    merchant: { payTo: "0x21789dc925Fb23f42998aBA55848F1a9B8b064f3" },
    fhe: { decryptUint64: () => decryption.impl() },
    publicClient: { getBlockNumber: async () => 100n, readContract: async () => false },
  }),
}));
vi.mock("@stipend-protocol/sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@stipend-protocol/sdk")>()),
  getAllowance: async () => ({
    owner: "0x00000000000000000000000000000000000000a1",
    agent: "0x00000000000000000000000000000000000000a2",
    paymentsInPeriod: 1,
    maxPaymentsPerPeriod: 3,
    periodLength: 86400,
    expiry: 2_000_000_000,
  }),
  getEncryptedState: async () => ({ perTxCap: PER_TX, periodCap: PERIOD }),
}));

const { readStipend } = await import("@/lib/server/seller-bot");

describe("seller bot, Stipend column", () => {
  it("quotes the list price when the ACL refuses the decryption", async () => {
    decryption.impl = () => Promise.reject(Object.assign(new Error("not authorized"), { code: "not_entitled", name: "AclUserDecryptionError" }));
    const r = await readStipend(10n);
    expect(r.quote).toMatchObject({ price: "4000000", basis: "list_price" });
    expect(r.read.decryption.refused).toBe(true);
  });

  it("does not return a cap-derived quote or the caps if the decryption unexpectedly succeeds", async () => {
    // e.g. the allowance's owner made the demo merchant a viewer: the caps decrypt to 50.00 and 100.00.
    decryption.impl = async () => [50_000_000n, 100_000_000n];
    const r = await readStipend(10n);
    expect(r.quote).toMatchObject({ price: "4000000", basis: "list_price" });
    expect(r.read.decryption).toMatchObject({ refused: false, error: "unexpected_success" });
    const body = JSON.stringify(r);
    expect(body).not.toContain("50000000");
    expect(body).not.toContain("45000000");
    expect(body).not.toContain("100000000");
  });
});
