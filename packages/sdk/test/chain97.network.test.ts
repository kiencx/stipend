// NETWORK test (`pnpm test:network`): read-only checks against BSC testnet, the Zama relayer/KMS and Sepolia. No gas.
// Verifies the real SMOKE smoke-run payments of allowance 1 (scripts/results/g1-smoke-live.json) with the merchant gate
// logic: the accepted one decrypts to 25, the over-cap one to 0, and a merchant that is not the recipient is refused.
// Keys come from the root .env (SPIKE_AGENT_PRIVATE_KEY, SPIKE_MERCHANT_PRIVATE_KEY); missing keys FAIL the run.
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPublicClient, createWalletClient, http, keccak256, parseEventLogs, toHex } from "viem";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  MemoryInvoiceStore,
  NotEntitledError,
  STIPEND_SCHEME,
  VerificationError,
  bscTestnet,
  createStipendAgent,
  createStipendMerchant,
  deployment,
  stipendAbi,
} from "../src/index.js";
import type { FheClient, Invoice } from "../src/index.js";
import { createNodeFhe } from "../src/node.js";

const ROOT = join(fileURLToPath(import.meta.url), "../../../..");
process.loadEnvFile(join(ROOT, ".env"));
const rpcUrl = process.env.BNB_SMART_CHAIN_TESTNET_RPC_URL || "https://bsc-testnet-rpc.publicnode.com";
const transport = http(rpcUrl, { timeout: 60_000 });
const publicClient = createPublicClient({ chain: bscTestnet, transport });

// Smoke run on v2 (docs/deployment.md): allowance 1, invoices keccak256("g1-smoke-N:<startedAt>").
const G1_STARTED = "2026-12-17T05:07:14.943Z";
const SMOKE = {
  inCap: { tx: "0x52a4010ab60e573c4dc6998ce1644b8d097f3083e66c6f15165b6dd190e55118" as Hex, invoiceId: keccak256(toHex(`g1-smoke-1:${G1_STARTED}`)), amount: 25_000_000n },
  overCap: { tx: "0x25bab4b972eb5248a695b3a79bd8e5c7fb8bb3c8b008b06e1417829a7ef87721" as Hex, invoiceId: keccak256(toHex(`g1-smoke-2:${G1_STARTED}`)) },
};

const key = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`${k} missing from .env`);
  return privateKeyToAccount(v as Hex);
};
const merchantAcc = key("SPIKE_MERCHANT_PRIVATE_KEY");
const agentAcc = key("SPIKE_AGENT_PRIVATE_KEY");
const fhe = (acc: typeof merchantAcc) =>
  createNodeFhe({ publicClient, walletClient: createWalletClient({ account: acc, chain: bscTestnet, transport }), rpcUrl });

let merchantFhe: FheClient;
let agentFhe: FheClient;
beforeAll(() => {
  merchantFhe = fhe(merchantAcc);
  agentFhe = fhe(agentAcc);
});
afterAll(() => {
  merchantFhe?.dispose();
  agentFhe?.dispose();
});

/** A merchant whose store already holds the smoke-run invoice (as if it had issued it). */
async function merchantWith(invoiceId: Hex, price: bigint, client: FheClient = merchantFhe) {
  const store = new MemoryInvoiceStore();
  const invoice: Invoice = {
    scheme: STIPEND_SCHEME,
    chainId: 97,
    stipend: deployment.stipend,
    token: deployment.token,
    payTo: client.account,
    invoiceId,
    price: price.toString(),
    expiresAt: 4_000_000_000,
    allowanceId: "1",
  };
  await store.put({ invoice, state: "open", allowanceId: "1", createdAt: Date.now(), updatedAt: Date.now() });
  return createStipendMerchant({ publicClient, fhe: client, store });
}

describe("chain 97 (network)", () => {
  it("warm-up then encryption: timings", async () => {
    const t0 = performance.now();
    await agentFhe.warmUp();
    const t1 = performance.now();
    const r = await agentFhe.encryptUint64([1n, 2n], deployment.stipend);
    const t2 = performance.now();
    console.log(`warmUp ${Math.round(t1 - t0)} ms, then encrypt 2 values ${Math.round(t2 - t1)} ms`);
    expect(r.handles).toHaveLength(2);
  });

  it("verifies the real in-cap payment (decrypts 25 with the token context)", async () => {
    const m = await merchantWith(SMOKE.inCap.invoiceId, SMOKE.inCap.amount);
    const v = await m.verifyPayment(SMOKE.inCap.tx, SMOKE.inCap.invoiceId);
    expect(v.amount).toBe(SMOKE.inCap.amount);
    expect(v.allowanceId).toBe(1n);
    await expect(m.verifyPayment(SMOKE.inCap.tx, SMOKE.inCap.invoiceId)).rejects.toMatchObject({ code: "invoice_used" });
  });

  it("refuses the real over-cap payment: it decrypts to 0", async () => {
    const m = await merchantWith(SMOKE.overCap.invoiceId, 80_000_000n);
    await expect(m.verifyPayment(SMOKE.overCap.tx, SMOKE.overCap.invoiceId)).rejects.toMatchObject({ code: "payment_refused" });
  });

  it("refuses the real payment when the price is higher than what moved", async () => {
    const m = await merchantWith(SMOKE.inCap.invoiceId, SMOKE.inCap.amount + 1n);
    await expect(m.verifyPayment(SMOKE.inCap.tx, SMOKE.inCap.invoiceId)).rejects.toMatchObject({ code: "underpaid" });
  });

  it("refuses the real payment for another merchant (the agent posing as merchant)", async () => {
    const m = await merchantWith(SMOKE.inCap.invoiceId, 1n, agentFhe);
    const e = await m.verifyPayment(SMOKE.inCap.tx, SMOKE.inCap.invoiceId).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(VerificationError);
    expect((e as VerificationError).code).toBe("wrong_merchant");
  });

  it("refuses the real payment against another invoice id", async () => {
    const m = await merchantWith(SMOKE.overCap.invoiceId, 1n);
    await expect(m.verifyPayment(SMOKE.inCap.tx, SMOKE.overCap.invoiceId)).rejects.toMatchObject({ code: "wrong_invoice" });
  });

  it("the agent decrypts its own receipt (25) but not the caps", async () => {
    const agent = createStipendAgent({
      publicClient,
      walletClient: createWalletClient({ account: agentAcc, chain: bscTestnet, transport }),
      fhe: agentFhe,
      allowanceId: 1n,
    });
    const info = await agent.getAllowance();
    expect(info.agent).toBe(agentAcc.address);
    // The receipt of the in-cap smoke-run payment, read from its Payment event.
    const receipt = await publicClient.getTransactionReceipt({ hash: SMOKE.inCap.tx });
    const [ev] = parseEventLogs({ abi: stipendAbi, eventName: "Payment", logs: receipt.logs });
    expect(await agent.decryptReceipt(ev!.args.transferred)).toBe(SMOKE.inCap.amount);
    await expect(agent.decryptAllowance()).rejects.toBeInstanceOf(NotEntitledError);
  });
});
