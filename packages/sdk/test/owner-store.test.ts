import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { encodeErrorResult } from "viem";
import {
  ContractRevertError,
  OperatorRemovalError,
  TransactionError,
  createStipendMerchant,
  createStipendOwner,
  stipendFaucetAbi,
} from "../src/index.js";
import { FileInvoiceStore } from "../src/node.js";
import { AGENT, D, FakeKms, MERCHANT, MockChain, OWNER, paymentLog } from "./helpers.js";

function owner() {
  const kms = new FakeKms();
  const chain = new MockChain(kms);
  const o = createStipendOwner({ publicClient: chain.publicClient(), walletClient: chain.walletClient(OWNER), fhe: kms.client(OWNER.address) });
  return { kms, chain, o };
}

describe("owner", () => {
  it("createAllowance encrypts both caps under one proof and returns the new id", async () => {
    const { o, chain, kms } = owner();
    const r = await o.createAllowance({
      agent: AGENT.address,
      perTxCap: 5_000_000n,
      periodCap: 12_000_000n,
      periodSeconds: 86_400,
      expiresAt: Math.floor(Date.now() / 1000) + 86_400,
      maxPaymentsPerPeriod: 10,
      gasForAgent: 1n,
    });
    expect(r.id).toBe(1n);
    const sent = chain.sent[0]!;
    expect(sent.functionName).toBe("createAllowance");
    expect(sent.value).toBe(1n);
    const [agent, h1, h2, proof] = sent.args as [string, `0x${string}`, `0x${string}`, string];
    expect(agent).toBe(AGENT.address);
    expect(proof).toBe("0xbeef");
    expect([kms.values.get(h1), kms.values.get(h2)]).toEqual([5_000_000n, 12_000_000n]);
  });

  it("refuses an agent equal to the owner, and bad periods", async () => {
    const { o } = owner();
    const p = { agent: AGENT.address, perTxCap: 1n, periodCap: 1n, periodSeconds: 60, expiresAt: 2e9, maxPaymentsPerPeriod: 1 };
    await expect(o.createAllowance({ ...p, agent: OWNER.address })).rejects.toThrow(/agent/);
    await expect(o.createAllowance({ ...p, periodSeconds: 0 })).rejects.toThrow(/periodSeconds/);
    await expect(o.createAllowance({ ...p, maxPaymentsPerPeriod: 70_000 })).rejects.toThrow(/maxPayments/);
  });

  it("authorize uses a short default `until`, refuses long grants unless confirmed", async () => {
    const { o, chain } = owner();
    const now = Math.floor(Date.now() / 1000);
    const r = await o.authorize();
    expect(r.until - now).toBeGreaterThanOrEqual(7 * 86400 - 2);
    expect(r.until - now).toBeLessThanOrEqual(7 * 86400 + 2);
    expect(chain.sent[0]).toMatchObject({ functionName: "setOperator", to: D.token, args: [D.stipend, r.until] });
    await expect(o.authorize({ durationSeconds: 365 * 86400 })).rejects.toThrow(/90 days/);
    await expect(o.authorize({ durationSeconds: 365 * 86400, allowLong: true })).resolves.toBeTruthy();
  });

  it("revoke can also remove the token operator", async () => {
    const { o, chain } = owner();
    await o.revoke(3n);
    expect(chain.sent.map((s) => s.functionName)).toEqual(["revoke"]);
    const r = await o.revoke(4n, { removeOperator: true });
    expect(chain.sent.map((s) => s.functionName)).toEqual(["revoke", "revoke", "setOperator"]);
    expect(chain.sent[2]).toMatchObject({ to: D.token, args: [D.stipend, 0] });
    expect(r.operatorRemoval?.txHash).toMatch(/^0x/);
  });

  it("revoke with removeOperator reports a mined revoke when setOperator(0) fails", async () => {
    const { chain } = owner();
    // The revoke goes through; the setOperator(0) that follows fails with an RPC error.
    let n = 0;
    const pc = chain.publicClient();
    const o2 = createStipendOwner({
      publicClient: { ...pc, estimateContractGas: async (...a: unknown[]) => {
        if (++n === 2) throw new Error("connection reset");
        return (pc.estimateContractGas as (...x: unknown[]) => Promise<bigint>)(...a);
      } } as typeof pc,
      walletClient: chain.walletClient(OWNER),
      fhe: chain.kms.client(OWNER.address),
    });
    const e = await o2.revoke(7n, { removeOperator: true }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(OperatorRemovalError);
    expect((e as OperatorRemovalError).revokeTxHash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(chain.sent.at(-1)?.functionName).toBe("revoke");
  });

  it("labels RPC and wallet failures as TransactionError, not as reverts", async () => {
    const { o, chain } = owner();
    chain.nextRevert = new Error("fetch failed: ECONNRESET");
    const e1 = await o.pause(1n).catch((x: unknown) => x);
    expect(e1).toBeInstanceOf(TransactionError);
    expect(e1).not.toBeInstanceOf(ContractRevertError);
    chain.nextWriteError = new Error("User rejected the request.");
    const e2 = await o.pause(1n).catch((x: unknown) => x);
    expect(e2).toBeInstanceOf(TransactionError);
  });

  it("management calls target Stipend with an explicit gas price", async () => {
    const { o, chain } = owner();
    await o.pause(1n);
    await o.unpause(1n);
    await o.addViewer(1n, MERCHANT.address);
    await o.removeViewer(1n, MERCHANT.address);
    await o.setMerchants(1n, [{ merchant: MERCHANT.address, allowed: true }]);
    await o.setAllowlistEnabled(1n, true);
    await o.updateCaps(1n, { perTxCap: 1n, periodCap: 2n });
    expect(chain.sent.map((s) => s.functionName)).toEqual([
      "pause", "unpause", "addViewer", "removeViewer", "setMerchants", "setAllowlistEnabled", "updateCaps",
    ]);
    expect(chain.sent.every((s) => s.to === D.stipend && s.gasPrice === 120_000_000n)).toBe(true);
    expect(chain.sent[4]!.args).toEqual([1n, [MERCHANT.address], [true]]);
  });

  it("getTestFunds reports the faucet cooldown instead of throwing", async () => {
    const { o, chain } = owner();
    chain.nextRevert = encodeErrorResult({ abi: stipendFaucetAbi, errorName: "TooSoon", args: [1_900_000_000n] });
    expect(await o.getTestFunds()).toEqual({ claimed: false, reason: "cooldown", nextClaimAt: 1_900_000_000n });
    const ok = await o.getTestFunds();
    expect(ok.claimed).toBe(true);
  });

  it("decodes Stipend reverts into ContractRevertError", async () => {
    const { o, chain } = owner();
    const { stipendAbi } = await import("../src/index.js");
    chain.nextRevert = encodeErrorResult({ abi: stipendAbi, errorName: "AllowanceRevoked", args: [5n] });
    const e = await o.pause(5n).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ContractRevertError);
    expect((e as ContractRevertError).errorName).toBe("AllowanceRevoked");
  });
});

describe("FileInvoiceStore", () => {
  const dir = mkdtempSync(join(tmpdir(), "stipend-store-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("keeps single use across a restart and never writes decrypted amounts", async () => {
    const path = join(dir, "invoices.json");
    const kms = new FakeKms();
    const chain = new MockChain(kms);
    const mk = () => createStipendMerchant({ publicClient: chain.publicClient(), fhe: kms.client(MERCHANT.address), store: new FileInvoiceStore(path) });
    const m1 = mk();
    const inv = await m1.createInvoice(1_234_567n);
    const transferred = kms.register(7_654_321n, [MERCHANT.address]);
    const tx = chain.addReceipt({
      status: "success",
      blockNumber: chain.head - 4n,
      logs: [paymentLog({ id: 1n, merchant: MERCHANT.address, invoiceId: inv.invoiceId, transferred })],
    });
    expect((await m1.verifyPayment(tx, inv.invoiceId)).amount).toBe(7_654_321n);
    const file = readFileSync(path, "utf8");
    expect(file).toContain('"paid"');
    expect(file).not.toContain("7654321");
    expect(file).not.toContain(inv.secret.slice(2));
    // Journal: one appended line per change (put, claim, settle), not a rewrite.
    expect(file.trim().split("\n")).toHaveLength(3);

    const m2 = mk(); // "restart"
    await expect(m2.verifyPayment(tx, inv.invoiceId)).rejects.toMatchObject({ code: "invoice_used" });
  });

  it("reopens invoices left in `verifying` by a crash", async () => {
    const path = join(dir, "crash.json");
    const s1 = new FileInvoiceStore(path);
    const now = Date.now();
    const invoice = {
      scheme: "stipend-fhe" as const, chainId: 97, stipend: D.stipend, token: D.token, payTo: MERCHANT.address,
      invoiceId: `0x${"12".repeat(32)}` as const, price: "1", expiresAt: 2e9,
    };
    await s1.put({ invoice, state: "open", createdAt: now, updatedAt: now });
    await s1.transition(invoice.invoiceId, ["open"], "verifying");
    await s1.transition(invoice.invoiceId, ["verifying"], "verifying", { paidByAllowanceId: "3", txHash: `0x${"34".repeat(32)}` });
    const lines = readFileSync(path, "utf8").trim().split("\n");
    expect(JSON.parse(lines.at(-1)!).r.state).toBe("verifying");
    const s2 = new FileInvoiceStore(path);
    const r = await s2.get(invoice.invoiceId);
    expect(r?.state).toBe("open");
    expect(r?.paidByAllowanceId).toBeUndefined();
    expect(r?.txHash).toBeUndefined();
    // Loading compacts the journal to one line per live record.
    expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("persists pruning", async () => {
    const path = join(dir, "prune.json");
    const s1 = new FileInvoiceStore(path);
    const now = Date.now();
    const mk = (b: string, expiresAt: number) => ({
      invoice: {
        scheme: "stipend-fhe" as const, chainId: 97, stipend: D.stipend, token: D.token, payTo: MERCHANT.address,
        invoiceId: `0x${b.repeat(32)}` as `0x${string}`, price: "1", expiresAt,
      },
      state: "paid" as const, createdAt: now, updatedAt: now,
    });
    await s1.put(mk("aa", 1_000));
    await s1.put(mk("bb", 4_000_000_000));
    expect(await s1.prune(Math.floor(now / 1000), 600)).toBe(1);
    const s2 = new FileInvoiceStore(path);
    expect(s2.size).toBe(1);
    writeFileSync(join(dir, "unused"), "");
  });
});
