/**
 * M-01 Regression Suite — Provider Quote Idempotency, Crash-Safe Journal, Tx Recovery & HTTP Authorization.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { keccak256, toBytes, zeroHash } from "viem";
import type { Address, Hex, TransactionReceipt } from "viem";
import { ConfigError, ContractRevertError, RfqPricing, RfqStatus, StipendError, deployment, hashRfqSpec, stipendRfqBuildMetadata } from "@stipend-protocol/sdk";
import type { AllowanceInfo, RfqPublicRecord, StipendRfqSeller, TxReceiptRecovery } from "@stipend-protocol/sdk";
import {
  DEFAULT_DEMO_PROVIDER_PROFILES,
  ProviderRequestError,
  createDemoProvider,
  handleProviderHttpRequest,
  startDemoProviderServer,
} from "../src/providers.js";
import { createRfqTools } from "../src/rfq-tools.js";
import type { RfqOperatorPort } from "../src/rfq-tools.js";
import { SecretRegistry } from "../src/redact.js";

const RFQ_A: Address = "0xD8505C19d13F09D05fa44D1b838557B9fc85898D";
const RFQ_B: Address = "0x000000000000000000000000000000000000dEaD";
const SELLER: Address = "0x21789dc925Fb23f42998aBA55848F1a9B8b064f3";
const OTHER_SELLER: Address = "0x6bEfDc670E25466205104d1a6397370C9241e090";

interface MockSellerHarness {
  readonly seller: StipendRfqSeller;
  readonly rfqs: Map<bigint, { specHash: Hex; quoted: boolean; quoteHandle: Hex; amount: bigint }>;
  submitCalls: number;
  sendNonces: Array<number | undefined>;
  delayMs: number;
  failBeforeOnSubmittedError: Error | null;
  failAfterSubmitError: Error | null;
  recoveries: Map<string, TxReceiptRecovery>;
}

function makeMockSeller(rfqAddress: Address = RFQ_A, chainId = 97): MockSellerHarness {
  const rfqs = new Map<bigint, { specHash: Hex; quoted: boolean; quoteHandle: Hex; amount: bigint }>();
  const recoveries = new Map<string, TxReceiptRecovery>();
  let seq = 1;
  const h = (tag: string): Hex => keccak256(toBytes(`${rfqAddress}:${tag}:${seq++}`));

  const harness: MockSellerHarness = {
    rfqs,
    submitCalls: 0,
    sendNonces: [],
    delayMs: 0,
    failBeforeOnSubmittedError: null,
    failAfterSubmitError: null,
    recoveries,
    seller: {
      address: SELLER,
      rfqAddress,
      deployment: { ...deployment, chainId },
      getState: async () => ({
        rfqAddress,
        owner: "0x358aC78450594066376737E1bad32a22e772aB5B",
        stipend: deployment.stipend,
        token: deployment.token,
        operator: "0x2443eC1e086c674Ef28AA891a0e3a0Af5DB57b79",
        allowanceId: 1n,
        bindingEpoch: 1n,
        minQuotes: 2,
        operatorMaySecondPrice: false,
        nextRfqId: BigInt(rfqs.size + 1),
      }),
      getRfq: async (rfqId: bigint): Promise<RfqPublicRecord> => {
        const entry = rfqs.get(rfqId);
        if (!entry) throw new Error(`Unknown RFQ #${rfqId}`);
        return {
          rfqId,
          rfqAddress,
          status: "open",
          statusCode: RfqStatus.Open,
          pricing: "first_price",
          pricingCode: RfqPricing.FirstPrice,
          deadline: 1_900_000_000,
          settleBy: 1_900_003_600,
          quoteCount: entry.quoted ? 1 : 0,
          minQuotesAtOpen: 2,
          effectiveQuorum: 2,
          specHash: entry.specHash,
          orderRef: zeroHash,
          boundAllowanceId: 1n,
          boundEpoch: 1n,
          bindingCurrent: true,
          sellers: [SELLER, OTHER_SELLER],
          sellerEpochs: [1n, 1n],
          sellerStates: [
            {
              index: 0,
              seller: SELLER,
              quoted: entry.quoted,
              authorized: true,
              epochAtOpen: 1n,
              quoteHandle: entry.quoteHandle,
              winnerHandle: zeroHash,
              payoutHandle: zeroHash,
            },
            {
              index: 1,
              seller: OTHER_SELLER,
              quoted: false,
              authorized: true,
              epochAtOpen: 1n,
              quoteHandle: zeroHash,
              winnerHandle: zeroHash,
              payoutHandle: zeroHash,
            },
          ],
          handles: { quotes: [entry.quoteHandle, zeroHash], received: zeroHash, isWinner: [zeroHash, zeroHash], payouts: [zeroHash, zeroHash] },
        };
      },
      listInvitedRfqs: async () => [],
      submitQuote: async (rfqId, amount, hooks) => {
        harness.submitCalls++;
        harness.sendNonces.push(hooks?.nonce);
        if (harness.delayMs > 0) await new Promise((r) => setTimeout(r, harness.delayMs));
        const entry = rfqs.get(rfqId)!;
        if (harness.failBeforeOnSubmittedError) {
          const err = harness.failBeforeOnSubmittedError;
          harness.failBeforeOnSubmittedError = null;
          throw err;
        }
        const txHash = h(`tx-${rfqId}`);
        hooks?.onSubmitted?.(txHash);
        if (harness.failAfterSubmitError) {
          const err = harness.failAfterSubmitError;
          harness.failAfterSubmitError = null;
          throw err;
        }
        const replaced = entry.quoted;
        entry.quoted = true;
        entry.amount = amount;
        entry.quoteHandle = h(`handle-${rfqId}`);
        recoveries.set(txHash, {
          state: "confirmed",
          receipt: { transactionHash: txHash, blockNumber: 155_000_000n, status: "success" } as unknown as TransactionReceipt,
          events: { quotesSubmitted: [] },
        });
        return {
          rfqId,
          seller: SELLER,
          replaced,
          quoteHandle: entry.quoteHandle,
          txHash,
          blockNumber: 155_000_000n,
        };
      },
      decryptOwnQuote: async (rfqId) => rfqs.get(rfqId)!.amount,
      verifyOwnPayout: async (rfqId) => ({
        rfqId,
        seller: SELLER,
        quoted: true,
        payoutHandle: zeroHash,
        payout: 0n,
        deliveryAuthorized: false,
        atPriceFloor: false,
        disclosure: "zero",
      }),
    },
  };
  return harness;
}

const dirs: string[] = [];
const servers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.close();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("M-01: Provider quote idempotency, recovery, and HTTP authorization", () => {
  it("submits exactly once across simultaneous, sequential, 10x retry, response-loss, and post-restart calls", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stipend-m01-"));
    dirs.push(dir);
    const journalPath = join(dir, "provider-journal.json");

    const h = makeMockSeller(RFQ_A, 97);
    const spec1 = hashRfqSpec("BSC Liquidity Report v1");
    h.rfqs.set(1n, { specHash: spec1, quoted: false, quoteHandle: zeroHash, amount: 0n });
    h.delayMs = 25;

    const provider = createDemoProvider({
      profile: DEFAULT_DEMO_PROVIDER_PROFILES[0]!,
      seller: h.seller,
      quoteAmount: 2_345_678n,
      journalPath,
      recoverTx: async (tx) => h.recoveries.get(tx) ?? { state: "unknown", reason: "not found" },
    });

    // 1. Two simultaneous identical requests -> submit ONCE!
    const [r1, r2] = await Promise.all([
      provider.handleQuote({ rfqId: "1", rfqAddress: RFQ_A, specHash: spec1, chainId: 97 }),
      provider.handleQuote({ rfqId: "1", rfqAddress: RFQ_A, specHash: spec1, chainId: 97 }),
    ]);
    expect(h.submitCalls).toBe(1);
    expect(r1.txHash).toBe(r2.txHash);
    expect(r1.quoteHandle).toBe(r2.quoteHandle);

    // 2. Two sequential & 10 sequential retries -> STILL submit ONCE!
    h.delayMs = 0;
    for (let i = 0; i < 10; i++) {
      const retry = await provider.handleQuote({ rfqId: "1", rfqAddress: RFQ_A, specHash: spec1, chainId: 97 });
      expect(retry.idempotentReplay).toBe(true);
      expect(retry.replaced).toBe(false);
      expect(retry.txHash).toBe(r1.txHash);
    }
    expect(h.submitCalls).toBe(1);

    // 3. Journal NEVER contains plaintext quote amount!
    const rawJournal = readFileSync(journalPath, "utf8");
    expect(rawJournal).not.toContain("2345678");
    expect(rawJournal).not.toContain("2.345678");

    // 4. Process restart WITH journal -> does NOT resubmit!
    const restartedWithJournal = createDemoProvider({
      profile: DEFAULT_DEMO_PROVIDER_PROFILES[0]!,
      seller: h.seller,
      quoteAmount: 2_345_678n,
      journalPath,
      recoverTx: async (tx) => h.recoveries.get(tx) ?? { state: "unknown", reason: "not found" },
    });
    const afterRestart = await restartedWithJournal.handleQuote({ rfqId: "1", rfqAddress: RFQ_A, specHash: spec1, chainId: 97 });
    expect(afterRestart.idempotentReplay).toBe(true);
    expect(afterRestart.txHash).toBe(r1.txHash);
    expect(h.submitCalls).toBe(1);

    // 5. Process restart WITHOUT journal (or response loss) -> inspects authoritative on-chain state and does NOT resubmit!
    for (const missing of ["", "  ", undefined]) {
      expect(() => createDemoProvider({
        journalPath: missing!, profile: DEFAULT_DEMO_PROVIDER_PROFILES[0]!, seller: h.seller, quoteAmount: 1n,
      })).toThrow(/journalPath/);
    }
    const restartedNoJournal = createDemoProvider({
      journalPath: join(dir, "fresh.json"),
      profile: DEFAULT_DEMO_PROVIDER_PROFILES[0]!,
      seller: h.seller,
      quoteAmount: 2_345_678n,
    });
    const onChainReplay = await restartedNoJournal.handleQuote({ rfqId: "1", rfqAddress: RFQ_A, specHash: spec1, chainId: 97 });
    expect(onChainReplay.idempotentReplay).toBe(true);
    expect(onChainReplay.txHash).toBeNull();
    expect(onChainReplay.quoteHandle).toBe(r1.quoteHandle);
    expect(h.submitCalls).toBe(1);
  });

  it("fails closed on pending/unknown outcomes, recovers cleanly after confirmed revert, and rejects specHash conflict", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stipend-m01-rec-"));
    dirs.push(dir);
    const journalPath = join(dir, "journal.json");

    const h = makeMockSeller(RFQ_A, 97);
    const spec1 = hashRfqSpec("Recovery Spec 1");
    const specConflict = hashRfqSpec("Conflicting Spec");
    h.rfqs.set(1n, { specHash: spec1, quoted: false, quoteHandle: zeroHash, amount: 0n });

    // Simulate RPC disconnect AFTER broadcast (leaves status="unknown" in journal with txHash).
    h.failAfterSubmitError = new Error("RPC socket hang up after broadcast");
    const provider = createDemoProvider({
      profile: DEFAULT_DEMO_PROVIDER_PROFILES[0]!,
      seller: h.seller,
      quoteAmount: 1_500_000n,
      journalPath,
      recoverTx: async (tx) => h.recoveries.get(tx) ?? { state: "unknown", reason: "receipt not indexed yet" },
    });

    await expect(provider.handleQuote({ rfqId: "1", rfqAddress: RFQ_A, specHash: spec1 })).rejects.toThrow("RPC socket hang up");
    expect(h.submitCalls).toBe(1);

    // Unknown outcome -> MUST fail closed (NO duplicate submission!)
    await expect(provider.handleQuote({ rfqId: "1", rfqAddress: RFQ_A, specHash: spec1 })).rejects.toMatchObject({
      code: "quote_tx_unknown",
      statusCode: 409,
    });
    expect(h.submitCalls).toBe(1);

    // Pending tx -> MUST fail closed (NO duplicate submission!)
    const journalObj = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: Record<string, { txHash: Hex }> };
    const prevHash = Object.values(journalObj.entries)[0]!.txHash;
    h.recoveries.set(prevHash, { state: "pending" });
    await expect(provider.handleQuote({ rfqId: "1", rfqAddress: RFQ_A, specHash: spec1 })).rejects.toMatchObject({
      code: "quote_tx_pending",
      statusCode: 409,
    });
    expect(h.submitCalls).toBe(1);

    // Conflicting specHash rejected before any retry
    await expect(provider.handleQuote({ rfqId: "1", rfqAddress: RFQ_A, specHash: specConflict })).rejects.toMatchObject({
      code: "spec_hash_conflict",
      statusCode: 409,
    });

    // Confirmed revert -> safe recovery permitted -> submits ONCE more and succeeds!
    h.recoveries.set(prevHash, {
      state: "reverted",
      receipt: { transactionHash: prevHash, blockNumber: 155_000_001n, status: "reverted" } as unknown as TransactionReceipt,
    });
    const recovered = await provider.handleQuote({ rfqId: "1", rfqAddress: RFQ_A, specHash: spec1 });
    expect(recovered.submitted).toBe(true);
    expect(recovered.idempotentReplay).toBe(false);
    expect(h.submitCalls).toBe(2);

    // Subsequent retry after recovery returns idempotent replay (no 3rd tx).
    const replay = await provider.handleQuote({ rfqId: "1", rfqAddress: RFQ_A, specHash: spec1 });
    expect(replay.idempotentReplay).toBe(true);
    expect(h.submitCalls).toBe(2);

    // Also test direct ContractRevertError after broadcast -> marks reverted immediately so retry works.
    const spec2 = hashRfqSpec("Revert Immediate Spec 2");
    h.rfqs.set(2n, { specHash: spec2, quoted: false, quoteHandle: zeroHash, amount: 0n });
    h.failAfterSubmitError = new ContractRevertError("QuoteHandleReused", { errorName: "QuoteHandleReused" });
    await expect(provider.handleQuote({ rfqId: "2", rfqAddress: RFQ_A, specHash: spec2 })).rejects.toBeInstanceOf(ContractRevertError);
    const retry2 = await provider.handleQuote({ rfqId: "2", rfqAddress: RFQ_A, specHash: spec2 });
    expect(retry2.submitted).toBe(true);
    expect(h.submitCalls).toBe(4);
  });

  it("isolates different RFQs & contracts, enforces HTTP auth & blocks unauthorized revisions while allowing explicit seller replacement", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stipend-m01-auth-"));
    dirs.push(dir);
    const journalPath = join(dir, "journal.json");

    const hA = makeMockSeller(RFQ_A, 97);
    const hB = makeMockSeller(RFQ_B, 97);
    const spec1 = hashRfqSpec("RFQ #1");
    const spec2 = hashRfqSpec("RFQ #2");
    hA.rfqs.set(1n, { specHash: spec1, quoted: false, quoteHandle: zeroHash, amount: 0n });
    hA.rfqs.set(2n, { specHash: spec2, quoted: false, quoteHandle: zeroHash, amount: 0n });
    hB.rfqs.set(1n, { specHash: spec1, quoted: false, quoteHandle: zeroHash, amount: 0n });

    let dynamicPrice = 2_000_000n;
    const revToken = "seller-rev-secret-token-123";
    const apiToken = "mcp-provider-bearer-456";

    const provA = createDemoProvider({
      profile: DEFAULT_DEMO_PROVIDER_PROFILES[0]!,
      seller: hA.seller,
      quoteAmount: () => dynamicPrice,
      journalPath,
      revisionAuthToken: revToken,
    });
    const provB = createDemoProvider({
      journalPath: join(dir, "b.json"),
      profile: DEFAULT_DEMO_PROVIDER_PROFILES[0]!,
      seller: hB.seller,
      quoteAmount: 3_000_000n,
    });

    const srv = await startDemoProviderServer(provA, { port: 0, authToken: apiToken });
    servers.push(srv);

    // 1. Unauthorized HTTP request (missing / wrong bearer) -> 401
    const unauth = await fetch(`${srv.baseUrl}/quote`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ rfqId: "1", rfqAddress: RFQ_A, specHash: spec1 }),
    });
    expect(unauth.status).toBe(401);
    expect(hA.submitCalls).toBe(0);

    // 2. Authorized HTTP quote -> 200, submits once
    const ok1 = await fetch(`${srv.baseUrl}/quote`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiToken}` },
      body: JSON.stringify({ rfqId: "1", rfqAddress: RFQ_A, specHash: spec1, chainId: 97 }),
    });
    expect(ok1.status).toBe(200);
    expect(hA.submitCalls).toBe(1);

    // 3. Unauthorized HTTP quote revision (missing revision token) -> 403, does NOT resubmit!
    const badRev = await fetch(`${srv.baseUrl}/quote`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${apiToken}` },
      body: JSON.stringify({ rfqId: "1", rfqAddress: RFQ_A, specHash: spec1, replaceQuote: true, revision: 1 }),
    });
    expect(badRev.status).toBe(403);
    expect(hA.submitCalls).toBe(1);

    // 4. Explicit authorized HTTP quote replacement with revision=1 -> 200, replaced=true!
    dynamicPrice = 1_850_000n;
    const goodRev = await fetch(`${srv.baseUrl}/quote`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiToken}`,
        "x-stipend-revision-token": revToken,
      },
      body: JSON.stringify({ rfqId: "1", rfqAddress: RFQ_A, specHash: spec1, replaceQuote: true, revision: 1 }),
    });
    expect(goodRev.status).toBe(200);
    const revBody = (await goodRev.json()) as { replaced: boolean; revision: number; idempotentReplay: boolean };
    expect(revBody).toMatchObject({ replaced: true, revision: 1, idempotentReplay: false });
    expect(hA.submitCalls).toBe(2);

    // 5. Stale revision (revision=1 again) -> 409 stale_revision
    const staleRev = await fetch(`${srv.baseUrl}/quote`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiToken}`,
        "x-stipend-revision-token": revToken,
      },
      body: JSON.stringify({ rfqId: "1", rfqAddress: RFQ_A, specHash: spec1, replaceQuote: true, revision: 1 }),
    });
    expect(staleRev.status).toBe(409);
    expect(hA.submitCalls).toBe(2);

    // 6. Explicit in-process seller replacement (`replaceQuote`) with revision=2 works cleanly
    dynamicPrice = 1_700_000n;
    const inProcRev = await provA.replaceQuote({ rfqId: "1", rfqAddress: RFQ_A, specHash: spec1, revision: 2 });
    expect(inProcRev.replaced).toBe(true);
    expect(inProcRev.revision).toBe(2);
    expect(hA.submitCalls).toBe(3);

    // 7. Different RFQ #2 on same contract & RFQ #1 on different contract B remain independent
    const rfq2 = await provA.handleQuote({ rfqId: "2", rfqAddress: RFQ_A, specHash: spec2 });
    expect(rfq2.idempotentReplay).toBe(false);
    expect(hA.submitCalls).toBe(4);

    const rfqB1 = await provB.handleQuote({ rfqId: "1", rfqAddress: RFQ_B, specHash: spec1 });
    expect(rfqB1.idempotentReplay).toBe(false);
    expect(hB.submitCalls).toBe(1);

    // 8. Wrong contract or wrong chain rejected
    await expect(provA.handleQuote({ rfqId: "1", rfqAddress: RFQ_B, specHash: spec1 })).rejects.toBeInstanceOf(ProviderRequestError);
    await expect(provA.handleQuote({ rfqId: "1", rfqAddress: RFQ_A, specHash: spec1, chainId: 56 })).rejects.toMatchObject({
      code: "wrong_chain",
    });

    // 9. Unwritable journal path fails closed BEFORE calling submitQuote!
    const badPathFile = join(dir, "blocker-file");
    writeFileSync(badPathFile, "not-a-directory");
    const hFail = makeMockSeller(RFQ_A, 97);
    hFail.rfqs.set(9n, { specHash: spec1, quoted: false, quoteHandle: zeroHash, amount: 0n });
    const unwritableProv = createDemoProvider({
      profile: DEFAULT_DEMO_PROVIDER_PROFILES[0]!,
      seller: hFail.seller,
      quoteAmount: 1_000_000n,
      journalPath: join(badPathFile, "nested", "journal.json"),
    });
    await expect(unwritableProv.handleQuote({ rfqId: "9", rfqAddress: RFQ_A, specHash: spec1 })).rejects.toMatchObject({
      code: "journal_write_failed",
    });
    expect(hFail.submitCalls).toBe(0);
  });

  it("handles pre-onSubmitted RPC disconnect fail-closed, post-restart pending/confirmed recovery, reverted replacement preservation, concurrent races, journal hygiene, HTTP auth & MCP integration", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stipend-m01-r2-"));
    dirs.push(dir);
    const spec1 = hashRfqSpec("Round 2 crash and auth coverage");

    // 1. Pre-onSubmitted RPC disconnect writes write-ahead status="unknown" -> retry & post-restart fail closed without resubmitting!
    const hPre = makeMockSeller(RFQ_A, 97);
    hPre.rfqs.set(1n, { specHash: spec1, quoted: false, quoteHandle: zeroHash, amount: 0n });
    const preJournal = join(dir, "pre-disconnect.json");
    const provPre1 = createDemoProvider({
      profile: DEFAULT_DEMO_PROVIDER_PROFILES[0]!,
      seller: hPre.seller,
      quoteAmount: 2_000_000n,
      journalPath: preJournal,
    });
    hPre.failBeforeOnSubmittedError = new StipendError("transaction_failed", "TCP reset mid-broadcast");
    await expect(provPre1.handleQuote({ rfqId: "1", rfqAddress: RFQ_A, specHash: spec1 })).rejects.toThrow(/TCP reset/);
    expect(hPre.submitCalls).toBe(1);
    // Journal must be mode 0600 with zero leftover .tmp files
    expect(statSync(preJournal).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir).filter((f) => f.includes(".tmp."))).toHaveLength(0);
    // Immediate retry & post-restart instance both fail closed with 409 quote_tx_unknown!
    await expect(provPre1.handleQuote({ rfqId: "1", rfqAddress: RFQ_A, specHash: spec1 })).rejects.toMatchObject({
      statusCode: 409,
      code: "quote_tx_unknown",
    });
    const provPre2 = createDemoProvider({
      profile: DEFAULT_DEMO_PROVIDER_PROFILES[0]!,
      seller: hPre.seller,
      quoteAmount: 2_000_000n,
      journalPath: preJournal,
    });
    await expect(provPre2.handleQuote({ rfqId: "1", rfqAddress: RFQ_A, specHash: spec1 })).rejects.toMatchObject({
      statusCode: 409,
      code: "quote_tx_unknown",
    });
    expect(hPre.submitCalls).toBe(1);
    // Once the lost broadcast mines on chain, next retry reconciles to confirmed idempotently with ZERO new tx!
    const landedHandle = keccak256(toBytes("landed-pre-broadcast-handle"));
    hPre.rfqs.get(1n)!.quoted = true;
    hPre.rfqs.get(1n)!.quoteHandle = landedHandle;
    const reconciled = await provPre2.handleQuote({ rfqId: "1", rfqAddress: RFQ_A, specHash: spec1 });
    expect(reconciled).toMatchObject({ idempotentReplay: true, quoteHandle: landedHandle, txHash: null });
    expect(hPre.submitCalls).toBe(1);

    // 2. Post-restart pending tx -> recoverTx returns "pending" (409) -> then "confirmed" (re-reads fresh on-chain handle, zero resubmit)!
    const hRec = makeMockSeller(RFQ_A, 97);
    hRec.rfqs.set(2n, { specHash: spec1, quoted: false, quoteHandle: zeroHash, amount: 0n });
    const recJournal = join(dir, "recover-confirmed.json");
    let recState: TxReceiptRecovery = { state: "pending" };
    let recCalls = 0;
    const provRec1 = createDemoProvider({
      profile: DEFAULT_DEMO_PROVIDER_PROFILES[0]!,
      seller: hRec.seller,
      quoteAmount: 2_100_000n,
      journalPath: recJournal,
      recoverTx: async () => {
        recCalls++;
        if (recState.state === "confirmed") {
          // Simulate tx confirming between initial getRfq() and recoverTx()!
          hRec.rfqs.get(2n)!.quoted = true;
          hRec.rfqs.get(2n)!.quoteHandle = keccak256(toBytes("confirmed-after-recover"));
        }
        return recState;
      },
    });
    hRec.failAfterSubmitError = new Error("timeout waiting for receipt");
    await expect(provRec1.handleQuote({ rfqId: "2", rfqAddress: RFQ_A, specHash: spec1 })).rejects.toThrow(/timeout/);
    expect(hRec.submitCalls).toBe(1);
    const provRec2 = createDemoProvider({
      profile: DEFAULT_DEMO_PROVIDER_PROFILES[0]!,
      seller: hRec.seller,
      quoteAmount: 2_100_000n,
      journalPath: recJournal,
      recoverTx: async () => {
        recCalls++;
        if (recState.state === "confirmed") {
          hRec.rfqs.get(2n)!.quoted = true;
          hRec.rfqs.get(2n)!.quoteHandle = keccak256(toBytes("confirmed-after-recover"));
        }
        return recState;
      },
    });
    await expect(provRec2.handleQuote({ rfqId: "2", rfqAddress: RFQ_A, specHash: spec1 })).rejects.toMatchObject({
      statusCode: 409,
      code: "quote_tx_pending",
    });
    recState = {
      state: "confirmed",
      receipt: { blockNumber: 155_123_456n, status: "success", transactionHash: `0x${"aa".repeat(32)}` } as unknown as TransactionReceipt,
      events: { quotesSubmitted: [] },
    };
    const recConfirmed = await provRec2.handleQuote({ rfqId: "2", rfqAddress: RFQ_A, specHash: spec1 });
    expect(recCalls).toBeGreaterThanOrEqual(2);
    expect(recConfirmed.idempotentReplay).toBe(true);
    expect(recConfirmed.blockNumber).toBe("155123456");
    expect(recConfirmed.quoteHandle).toBe(keccak256(toBytes("confirmed-after-recover")));
    expect(hRec.submitCalls).toBe(1);

    // 3. Reverted replacement preserves prior confirmed revision & txHash (prevents stale revision replay)!
    const hRep = makeMockSeller(RFQ_A, 97);
    hRep.rfqs.set(3n, { specHash: spec1, quoted: false, quoteHandle: zeroHash, amount: 0n });
    const repJournal = join(dir, "reverted-replacement.json");
    const provRep = createDemoProvider({
      profile: DEFAULT_DEMO_PROVIDER_PROFILES[0]!,
      seller: hRep.seller,
      quoteAmount: 2_000_000n,
      journalPath: repJournal,
    });
    const rev0 = await provRep.handleQuote({ rfqId: "3", rfqAddress: RFQ_A, specHash: spec1 });
    const rev1 = await provRep.replaceQuote({ rfqId: "3", rfqAddress: RFQ_A, specHash: spec1, revision: 1 });
    expect(rev1.revision).toBe(1);
    // Attempt rev 2 which reverts (SDK-wrapped ContractRevertError!)
    hRep.failAfterSubmitError = new StipendError("rfq_not_ready", "QuoteHandleReused", {
      cause: new ContractRevertError("handle reused", { errorName: "QuoteHandleReused" }),
    });
    await expect(provRep.replaceQuote({ rfqId: "3", rfqAddress: RFQ_A, specHash: spec1, revision: 2 })).rejects.toThrow(/QuoteHandleReused/);
    // Prior confirmed revision=1 and txHash MUST still be intact!
    const retryAfterRevert = await provRep.handleQuote({ rfqId: "3", rfqAddress: RFQ_A, specHash: spec1 });
    expect(retryAfterRevert).toMatchObject({
      idempotentReplay: true,
      revision: 1,
      txHash: rev1.txHash,
      quoteHandle: rev1.quoteHandle,
    });
    expect(rev0.txHash).not.toBe(rev1.txHash);
    // Replaying already-confirmed revision=1 MUST fail with 409 stale_revision!
    await expect(provRep.replaceQuote({ rfqId: "3", rfqAddress: RFQ_A, specHash: spec1, revision: 1 })).rejects.toMatchObject({
      statusCode: 409,
      code: "stale_revision",
    });

    // 4. Concurrent replacement race + HTTP response-loss abort retry + strict HTTP field validation & auth!
    const hHttp = makeMockSeller(RFQ_A, 97);
    hHttp.rfqs.set(4n, { specHash: spec1, quoted: false, quoteHandle: zeroHash, amount: 0n });
    hHttp.delayMs = 50;
    const provHttp = createDemoProvider({
      profile: DEFAULT_DEMO_PROVIDER_PROFILES[0]!,
      seller: hHttp.seller,
      quoteAmount: 1_900_000n,
      journalPath: join(dir, "http-race.json"),
      // revisionAuthToken intentionally omitted -> HTTP revisions disabled by default!
    });
    // Default startDemoProviderServer auto-generates a 32-byte authToken (secure by default!)
    const srvDefault = await startDemoProviderServer(provHttp, 0);
    servers.push(srvDefault);
    expect(srvDefault.authToken).toMatch(/^[0-9a-f]{64}$/);
    // Empty authToken / revisionAuthToken rejected
    await expect(startDemoProviderServer(provHttp, { port: 0, authToken: "   " })).rejects.toThrow(/non-empty/);
    expect(() =>
      createDemoProvider({
        profile: DEFAULT_DEMO_PROVIDER_PROFILES[0]!,
        seller: hHttp.seller,
        quoteAmount: 1_000_000n,
        journalPath: join(dir, "invalid-token.json"),
        revisionAuthToken: "",
      }),
    ).toThrow(/non-empty/);

    // Wrong bearer on /quote and /deliver -> 401
    expect(
      (
        await fetch(`${srvDefault.baseUrl}/quote`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer wrong-token" },
          body: JSON.stringify({ rfqId: "4", rfqAddress: RFQ_A, specHash: spec1 }),
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await fetch(`${srvDefault.baseUrl}/deliver`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer wrong-token" },
          body: JSON.stringify({ rfqId: "4", rfqAddress: RFQ_A, specHash: spec1 }),
        })
      ).status,
    ).toBe(401);

    // Malformed chainId ("56" string) MUST be rejected with 400 (never silently dropped!)
    expect(
      (
        await fetch(`${srvDefault.baseUrl}/quote`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${srvDefault.authToken}` },
          body: JSON.stringify({ rfqId: "4", rfqAddress: RFQ_A, specHash: spec1, chainId: "56" }),
        })
      ).status,
    ).toBe(400);
    // HTTP replacement disabled when revisionAuthToken unset -> 403
    expect(
      (
        await fetch(`${srvDefault.baseUrl}/quote`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${srvDefault.authToken}`,
            "x-stipend-revision-token": "forged",
          },
          body: JSON.stringify({ rfqId: "4", rfqAddress: RFQ_A, specHash: spec1, replaceQuote: true, revision: 1 }),
        })
      ).status,
    ).toBe(403);

    // Concurrent race: initial handleQuote in-flight while replaceQuote arrives -> 409 quote_in_flight
    const pInit = provHttp.handleQuote({ rfqId: "4", rfqAddress: RFQ_A, specHash: spec1 });
    await expect(provHttp.replaceQuote({ rfqId: "4", rfqAddress: RFQ_A, specHash: spec1, revision: 1 })).rejects.toMatchObject({
      statusCode: 409,
      code: "quote_in_flight",
    });
    const initDone = await pInit;
    expect(hHttp.submitCalls).toBe(1);

    // Genuine HTTP response loss (client aborts mid-request) followed by HTTP retry -> idempotent replay, ZERO duplicate tx!
    hHttp.rfqs.set(5n, { specHash: spec1, quoted: false, quoteHandle: zeroHash, amount: 0n });
    const ac = new AbortController();
    const aborted = fetch(`${srvDefault.baseUrl}/quote`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${srvDefault.authToken}` },
      body: JSON.stringify({ rfqId: "5", rfqAddress: RFQ_A, specHash: spec1, chainId: 97 }),
      signal: ac.signal,
    });
    setTimeout(() => ac.abort(), 15);
    await expect(aborted).rejects.toThrow();
    await new Promise((r) => setTimeout(r, 80));
    const afterAbortRetry = await fetch(`${srvDefault.baseUrl}/quote`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${srvDefault.authToken}` },
      body: JSON.stringify({ rfqId: "5", rfqAddress: RFQ_A, specHash: spec1, chainId: 97 }),
    });
    expect(afterAbortRetry.status).toBe(200);
    const afterAbortJson = (await afterAbortRetry.json()) as { idempotentReplay: boolean };
    expect(afterAbortJson.idempotentReplay).toBe(true);
    expect(hHttp.submitCalls).toBe(2); // 1 for RFQ #4, 1 for RFQ #5!
    expect(initDone.quoteHandle).toMatch(/^0x[0-9a-f]{64}$/);

    // 5. Corrupt journal key mismatch fails closed on startup!
    const badKeyPath = join(dir, "bad-key.json");
    writeFileSync(
      badKeyPath,
      JSON.stringify({
        version: 1,
        sellerAddress: SELLER,
        entries: {
          "UPPERCASE_WRONG_KEY": {
            chainId: 97,
            rfqAddress: RFQ_A,
            rfqId: "1",
            sellerAddress: SELLER,
            specHash: spec1,
            revision: 0,
            status: "confirmed",
            txHash: null,
            blockNumber: null,
            quoteHandle: keccak256(toBytes("h")),
            replaced: false,
            updatedAt: new Date().toISOString(),
          },
        },
      }),
    );
    expect(() =>
      createDemoProvider({
        profile: DEFAULT_DEMO_PROVIDER_PROFILES[0]!,
        seller: hHttp.seller,
        quoteAmount: 1_000_000n,
        journalPath: badKeyPath,
      }),
    ).toThrow(/canonical identity tuple/);

    // 6. MCP requestQuotesTool surfaces safe structured providerError (`unauthorized` on 401, `quote_tx_pending` + txHash on 409) & scrubs short auth tokens!
    const shortToken = "mcp-short-token-1234";
    const secrets = new SecretRegistry();
    secrets.add(shortToken);
    expect(secrets.scrub(`leaked ${shortToken} here`)).toBe("leaked [redacted] here");

    const opPort: RfqOperatorPort = {
      address: "0x2443eC1e086c674Ef28AA891a0e3a0Af5DB57b79",
      rfqAddress: RFQ_A,
      deployment,
      verifyContract: async () => ({
        status: "verified",
        reason: "ok",
        label: "Verified implementation",
        message: "ok",
        rfqAddress: RFQ_A,
        chainId: 97,
        expectedStipend: deployment.stipend,
        expectedToken: deployment.token,
        buildMetadata: stipendRfqBuildMetadata,
      }),
      getState: async () => hHttp.seller.getState(),
      getRfq: async (id) => hHttp.seller.getRfq(id),
      listRfqs: async () => [],
      getOrderHolder: async () => 0n,
      isSellerApproved: async () => ({ approved: true, epoch: 1n }),
      getBoundAllowance: async () => ({
        allowance: {} as AllowanceInfo,
        viewers: [],
        escrowAllowed: true,
      }),
      getChainTimestamp: async () => 1_800_000_000,
      openRfq: async () => {
        throw new Error("unused");
      },
      settle: async () => {
        throw new Error("unused");
      },
      cancel: async () => {
        throw new Error("unused");
      },
      recoverTx: async () => ({ state: "unknown", reason: "unused" }),
    };
    hHttp.rfqs.set(6n, { specHash: spec1, quoted: false, quoteHandle: zeroHash, amount: 0n });
    const mcpToolsBadAuth = createRfqTools(opPort, {
      rfqAddress: RFQ_A,
      providers: [
        { ...DEFAULT_DEMO_PROVIDER_PROFILES[0]!, sellerAddress: SELLER, endpointUrl: srvDefault.baseUrl, authToken: "wrong-token", demoLocalProvider: true },
        { ...DEFAULT_DEMO_PROVIDER_PROFILES[1]!, sellerAddress: OTHER_SELLER, endpointUrl: srvDefault.baseUrl, authToken: "wrong-token", demoLocalProvider: true },
      ],
    });
    const badAuthOut = await mcpToolsBadAuth.requestQuotesTool({ rfq_id: "6" });
    const provResults = badAuthOut.data.providerResponses as Array<{ httpStatus?: number; providerError?: string; txHash?: string | null; idempotentReplay?: boolean }>;
    expect(provResults[0]).toMatchObject({ httpStatus: 401, providerError: "unauthorized" });

    // Also verify MCP requestQuotesTool propagates 409 quote_tx_pending + txHash AND handles idempotentReplay with txHash: null!
    hHttp.rfqs.set(7n, { specHash: spec1, quoted: false, quoteHandle: zeroHash, amount: 0n });
    const pendingJournal = join(dir, "mcp-pending.json");
    const pendingTxHash = keccak256(toBytes("mcp-pending-tx-hash"));
    writeFileSync(
      pendingJournal,
      JSON.stringify({
        version: 1,
        sellerAddress: SELLER,
        entries: {
          [`97:${RFQ_A.toLowerCase()}:7:${SELLER.toLowerCase()}`]: {
            chainId: 97,
            rfqAddress: RFQ_A,
            rfqId: "7",
            sellerAddress: SELLER,
            specHash: spec1,
            revision: 0,
            status: "pending",
            txHash: pendingTxHash,
            blockNumber: null,
            quoteHandle: null,
            replaced: false,
            updatedAt: new Date().toISOString(),
          },
        },
      }),
    );
    const provPending = createDemoProvider({
      profile: DEFAULT_DEMO_PROVIDER_PROFILES[0]!,
      seller: hHttp.seller,
      quoteAmount: 1_800_000n,
      journalPath: pendingJournal,
      recoverTx: async () => ({ state: "pending" }),
    });
    const srvPending = await startDemoProviderServer(provPending, 0);
    servers.push(srvPending);
    const mcpToolsPending = createRfqTools(opPort, {
      rfqAddress: RFQ_A,
      providers: [
        { ...DEFAULT_DEMO_PROVIDER_PROFILES[0]!, sellerAddress: SELLER, endpointUrl: srvPending.baseUrl, authToken: srvPending.authToken!, demoLocalProvider: true },
        { ...DEFAULT_DEMO_PROVIDER_PROFILES[1]!, sellerAddress: OTHER_SELLER, endpointUrl: srvPending.baseUrl, authToken: srvPending.authToken!, demoLocalProvider: true },
      ],
    });
    const pendOut = await mcpToolsPending.requestQuotesTool({ rfq_id: "7" });
    const pendResp = (pendOut.data.providerResponses as Array<{ httpStatus?: number; providerError?: string; txHash?: string }>)[0];
    expect(pendResp).toMatchObject({ httpStatus: 409, providerError: "quote_tx_pending", txHash: pendingTxHash });
  });
});

describe("Serverless journal store (journalStore) for hosted providers", () => {
  function memoryStore(initial: string | null = null, opts: { failSaves?: boolean; firstSaveDelayMs?: number } = {}) {
    const state = { saved: initial, saves: 0 };
    return {
      state,
      store: {
        snapshot: initial,
        async save(serialized: string) {
          const n = ++state.saves;
          if (opts.failSaves) throw new Error("kv down");
          if (n === 1 && opts.firstSaveDelayMs) await new Promise((r) => setTimeout(r, opts.firstSaveDelayMs));
          state.saved = serialized;
        },
      },
    };
  }

  it("rejects configuring both journalPath and journalStore, and requires one", () => {
    const h = makeMockSeller();
    const { store } = memoryStore();
    expect(() =>
      createDemoProvider({ profile: DEFAULT_DEMO_PROVIDER_PROFILES[0]!, seller: h.seller, quoteAmount: 1n, journalPath: "/tmp/x.json", journalStore: store }),
    ).toThrow(/exactly one/);
    expect(() => createDemoProvider({ profile: DEFAULT_DEMO_PROVIDER_PROFILES[0]!, seller: h.seller, quoteAmount: 1n })).toThrow(/journalPath/);
  });

  it("fails closed before signing when the write-ahead save fails", async () => {
    const h = makeMockSeller();
    const spec = hashRfqSpec("serverless spec A");
    h.rfqs.set(1n, { specHash: spec, quoted: false, quoteHandle: zeroHash, amount: 0n });
    const { store } = memoryStore(null, { failSaves: true });
    const provider = createDemoProvider({ profile: DEFAULT_DEMO_PROVIDER_PROFILES[0]!, seller: h.seller, quoteAmount: 2n, journalStore: store });
    await expect(provider.handleQuote({ rfqId: "1", rfqAddress: RFQ_A, specHash: spec, chainId: 97 })).rejects.toMatchObject({
      code: "journal_write_failed",
    });
    expect(h.submitCalls).toBe(0);
  });

  it("carries an unknown-outcome quote to the next instance, which refuses to resubmit while the tx is pending", async () => {
    const h = makeMockSeller();
    const spec = hashRfqSpec("serverless spec B");
    h.rfqs.set(1n, { specHash: spec, quoted: false, quoteHandle: zeroHash, amount: 0n });
    h.failAfterSubmitError = new StipendError("transaction_failed", "receipt timeout");
    const first = memoryStore();
    const p1 = createDemoProvider({ profile: DEFAULT_DEMO_PROVIDER_PROFILES[0]!, seller: h.seller, quoteAmount: 2n, journalStore: first.store });
    await expect(p1.handleQuote({ rfqId: "1", rfqAddress: RFQ_A, specHash: spec, chainId: 97 })).rejects.toThrow();
    expect(h.submitCalls).toBe(1);
    const saved = JSON.parse(first.state.saved!) as { entries: Record<string, { status: string; txHash: string | null }> };
    const entry = Object.values(saved.entries)[0]!;
    expect(entry.status).toBe("unknown");
    expect(entry.txHash).toMatch(/^0x[0-9a-f]{64}$/);

    // A fresh instance (another serverless invocation) loads the saved journal: pending tx -> 409, no new submit.
    const second = memoryStore(first.state.saved);
    const p2 = createDemoProvider({
      profile: DEFAULT_DEMO_PROVIDER_PROFILES[0]!,
      seller: h.seller,
      quoteAmount: 2n,
      journalStore: second.store,
      recoverTx: async () => ({ state: "pending" }),
    });
    await expect(p2.handleQuote({ rfqId: "1", rfqAddress: RFQ_A, specHash: spec, chainId: 97 })).rejects.toMatchObject({
      code: "quote_tx_pending",
    });
    expect(h.submitCalls).toBe(1);
  });

  it("applies saves in order, so a slow earlier save never overwrites the confirmed entry", async () => {
    const h = makeMockSeller();
    const spec = hashRfqSpec("serverless spec C");
    h.rfqs.set(1n, { specHash: spec, quoted: false, quoteHandle: zeroHash, amount: 0n });
    const m = memoryStore(null, { firstSaveDelayMs: 40 });
    const provider = createDemoProvider({ profile: DEFAULT_DEMO_PROVIDER_PROFILES[0]!, seller: h.seller, quoteAmount: 2n, journalStore: m.store });
    const out = await provider.handleQuote({ rfqId: "1", rfqAddress: RFQ_A, specHash: spec, chainId: 97 });
    // onSubmitted's save is fire-and-forget; let the queue drain.
    await new Promise((r) => setTimeout(r, 60));
    const saved = JSON.parse(m.state.saved!) as { entries: Record<string, { status: string; txHash: string }> };
    const entry = Object.values(saved.entries)[0]!;
    expect(entry.status).toBe("confirmed");
    expect(entry.txHash).toBe(out.txHash);
    expect(m.state.saves).toBe(3);
  });

  it("rejects a corrupt or foreign journal snapshot", () => {
    const h = makeMockSeller();
    for (const snapshot of ["{not json", JSON.stringify({ version: 1, sellerAddress: OTHER_SELLER, entries: {} })]) {
      expect(() =>
        createDemoProvider({
          profile: DEFAULT_DEMO_PROVIDER_PROFILES[0]!,
          seller: h.seller,
          quoteAmount: 2n,
          journalStore: { snapshot, save: async () => undefined },
        }),
      ).toThrow(ProviderRequestError);
    }
  });

  it("handleProviderHttpRequest validates bodies and maps provider errors like the local server", async () => {
    const h = makeMockSeller();
    const spec = hashRfqSpec("serverless spec D");
    h.rfqs.set(1n, { specHash: spec, quoted: false, quoteHandle: zeroHash, amount: 0n });
    const provider = createDemoProvider({
      profile: DEFAULT_DEMO_PROVIDER_PROFILES[0]!,
      seller: h.seller,
      quoteAmount: 2n,
      journalStore: memoryStore().store,
    });
    const bad = await handleProviderHttpRequest(provider, "/quote", { rfqId: "1" });
    expect(bad.status).toBe(400);
    const wrongContract = await handleProviderHttpRequest(provider, "/quote", { rfqId: "1", rfqAddress: RFQ_B, specHash: spec });
    expect(wrongContract).toMatchObject({ status: 400, body: { error: "wrong_contract" } });
    const revision = await handleProviderHttpRequest(provider, "/quote", {
      rfqId: "1",
      rfqAddress: RFQ_A,
      specHash: spec,
      replaceQuote: true,
      revision: 1,
    });
    expect(revision).toMatchObject({ status: 403, body: { error: "unauthorized_revision" } });
    const ok = await handleProviderHttpRequest(provider, "/quote", { rfqId: "1", rfqAddress: RFQ_A, specHash: spec, chainId: 97 });
    expect(ok.status).toBe(200);
    expect(JSON.stringify(ok.body)).not.toContain("2n");
    expect(h.submitCalls).toBe(1);
  });

  it("rolls back an attempt that never broadcast (same pending nonce) and refuses while the nonce moved", async () => {
    for (const nonceMoved of [false, true]) {
      const h = makeMockSeller();
      const spec = hashRfqSpec(`serverless spec E ${nonceMoved}`);
      h.rfqs.set(1n, { specHash: spec, quoted: false, quoteHandle: zeroHash, amount: 0n });
      // Encryption (or a killed function) fails before any broadcast: no txHash, entry left unknown.
      h.failBeforeOnSubmittedError = new Error("relayer unreachable");
      let nonce = 5;
      const first = memoryStore();
      const p1 = createDemoProvider({
        profile: DEFAULT_DEMO_PROVIDER_PROFILES[0]!,
        seller: h.seller,
        quoteAmount: 2n,
        journalStore: first.store,
        pendingNonce: async () => nonce,
      });
      await expect(p1.handleQuote({ rfqId: "1", rfqAddress: RFQ_A, specHash: spec, chainId: 97 })).rejects.toThrow(/relayer/);
      const saved = JSON.parse(first.state.saved!) as { entries: Record<string, { status: string; txHash: null; nonceAtWriteAhead: number }> };
      expect(Object.values(saved.entries)[0]).toMatchObject({ status: "unknown", txHash: null, nonceAtWriteAhead: 5 });

      if (nonceMoved) nonce = 6;
      const second = memoryStore(first.state.saved);
      let reads = 0;
      const p2 = createDemoProvider({
        profile: DEFAULT_DEMO_PROVIDER_PROFILES[0]!,
        seller: h.seller,
        quoteAmount: 2n,
        journalStore: second.store,
        // A later read sees the (unseen) first broadcast: it must not change the nonce the retry is pinned to.
        pendingNonce: async () => (reads++ === 0 ? nonce : nonce + 1),
      });
      const retry = p2.handleQuote({ rfqId: "1", rfqAddress: RFQ_A, specHash: spec, chainId: 97 });
      if (nonceMoved) {
        await expect(retry).rejects.toMatchObject({ code: "quote_tx_unknown" });
        expect(h.submitCalls).toBe(1);
      } else {
        const out = await retry;
        expect(out.idempotentReplay).toBe(false);
        expect(h.submitCalls).toBe(2);
        // Both attempts are pinned to the recorded nonce, so an unseen first broadcast and the retry cannot both mine.
        expect(h.sendNonces).toEqual([5, 5]);
      }
    }
  });

  it("does not sign when the seller nonce cannot be read", async () => {
    const h = makeMockSeller();
    const spec = hashRfqSpec("serverless spec F");
    h.rfqs.set(1n, { specHash: spec, quoted: false, quoteHandle: zeroHash, amount: 0n });
    const m = memoryStore();
    const provider = createDemoProvider({
      profile: DEFAULT_DEMO_PROVIDER_PROFILES[0]!,
      seller: h.seller,
      quoteAmount: 2n,
      journalStore: m.store,
      pendingNonce: async () => {
        throw new Error("rpc down");
      },
    });
    await expect(provider.handleQuote({ rfqId: "1", rfqAddress: RFQ_A, specHash: spec, chainId: 97 })).rejects.toMatchObject({
      code: "chain_read_failed",
    });
    expect(h.submitCalls).toBe(0);
    expect(m.state.saves).toBe(0);
  });

  it("records the on-chain quote as confirmed when its recorded tx is unknown but a new handle landed", async () => {
    const h = makeMockSeller();
    const spec = hashRfqSpec("serverless spec G");
    h.rfqs.set(1n, { specHash: spec, quoted: false, quoteHandle: zeroHash, amount: 0n });
    h.failAfterSubmitError = new StipendError("transaction_failed", "receipt timeout");
    const first = memoryStore();
    const p1 = createDemoProvider({ profile: DEFAULT_DEMO_PROVIDER_PROFILES[0]!, seller: h.seller, quoteAmount: 2n, journalStore: first.store });
    await expect(p1.handleQuote({ rfqId: "1", rfqAddress: RFQ_A, specHash: spec, chainId: 97 })).rejects.toThrow();
    // Another same-nonce attempt won: the chain holds a quote, but the recorded tx can never be found.
    const entry = h.rfqs.get(1n)!;
    entry.quoted = true;
    entry.quoteHandle = keccak256(toBytes("winner-handle"));
    const p2 = createDemoProvider({
      profile: DEFAULT_DEMO_PROVIDER_PROFILES[0]!,
      seller: h.seller,
      quoteAmount: 2n,
      journalStore: memoryStore(first.state.saved).store,
      recoverTx: async () => ({ state: "unknown", reason: "transaction not found" }),
    });
    const out = await p2.handleQuote({ rfqId: "1", rfqAddress: RFQ_A, specHash: spec, chainId: 97 });
    expect(out.idempotentReplay).toBe(true);
    expect(out.quoteHandle).toBe(entry.quoteHandle);
    expect(h.submitCalls).toBe(1);
  });

  it("keeps the nonce reservation durable when the retry fails after a rollback", async () => {
    const h = makeMockSeller();
    const spec = hashRfqSpec("serverless spec H");
    h.rfqs.set(1n, { specHash: spec, quoted: false, quoteHandle: zeroHash, amount: 0n });
    h.failBeforeOnSubmittedError = new Error("killed mid-send");
    const first = memoryStore();
    const mk = (store: { snapshot: string | null; save(s: string): Promise<void> }, nonce: number) =>
      createDemoProvider({
        profile: DEFAULT_DEMO_PROVIDER_PROFILES[0]!,
        seller: h.seller,
        quoteAmount: 2n,
        journalStore: store,
        pendingNonce: async () => nonce,
      });
    await expect(mk(first.store, 5).handleQuote({ rfqId: "1", rfqAddress: RFQ_A, specHash: spec, chainId: 97 })).rejects.toThrow();
    const reserved = first.state.saved!;

    // R2: the rollback is allowed (nonce still 5), but its write-ahead save fails: storage must still hold nonce 5.
    const failing = { state: { saved: reserved }, store: { snapshot: reserved, save: async () => Promise.reject(new Error("kv down")) } };
    await expect(mk(failing.store, 5).handleQuote({ rfqId: "1", rfqAddress: RFQ_A, specHash: spec, chainId: 97 })).rejects.toMatchObject({
      code: "journal_write_failed",
    });
    expect(failing.state.saved).toBe(reserved);
    expect(h.submitCalls).toBe(1);

    // R3: the unseen first broadcast is now visible (pending nonce 6): fail closed, nothing sent.
    await expect(mk(memoryStore(reserved).store, 6).handleQuote({ rfqId: "1", rfqAddress: RFQ_A, specHash: spec, chainId: 97 })).rejects.toMatchObject({
      code: "quote_tx_unknown",
    });
    expect(h.submitCalls).toBe(1);

    // A definitive pre-broadcast error after a committed rollback restores the original reservation, not an empty entry.
    h.failBeforeOnSubmittedError = new ConfigError("gas estimate reverted");
    const r4 = memoryStore(reserved);
    await expect(mk(r4.store, 5).handleQuote({ rfqId: "1", rfqAddress: RFQ_A, specHash: spec, chainId: 97 })).rejects.toThrow();
    const after = JSON.parse(r4.state.saved!) as { entries: Record<string, { status: string; nonceAtWriteAhead: number }> };
    expect(Object.values(after.entries)[0]).toMatchObject({ status: "unknown", nonceAtWriteAhead: 5 });
    expect(h.sendNonces).toEqual([5, 5]);
  });
});
