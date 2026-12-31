/**
 * Live sealed auction (no wallet): phase machine, lease idempotency, crash recovery without re-sending, cancel on
 * low quorum, zero-payout outcome, quotas and the production feature switch. Fake operator / providers / KV; no network.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { keccak256, toBytes, zeroHash } from "viem";
import type { Address, Hex } from "viem";
import { ContractRevertError, RfqPricing, RfqStatus, StipendError } from "@stipend-protocol/sdk";
import type { OpenRfqParams, RfqPublicRecord } from "@stipend-protocol/sdk";

vi.mock("server-only", () => ({}));

import { ADDRESSES } from "@/lib/config";
import { AUCTIONS_PER_DAY } from "@/lib/rfq/live-run-limits";
import { buildFulfillTypedData, canonicalizeDeliveryReport } from "@/lib/rfq/delivery-protocol";
import { verifyReportSignature } from "@/lib/rfq/verify-attestation";
import { privateKeyToAccount } from "viem/accounts";
import { cancelExplanation, cancelStepLabel } from "@/lib/rfq/live-run-copy";
import type { StoredDeliveryRecord } from "@/lib/rfq/delivery-protocol";
import { HOSTED_PROVIDERS } from "@/lib/server/demo-providers";
import {
  LIVE_RUN_STALE_MS,
  MAIN_MARKET,
  START_ATTEMPTS_PER_RUN,
  nextUtcMidnight,
  LiveRunLeaseLostError,
  OPEN_LOG_WINDOW_BLOCKS,
  cachedFor,
  clientKey,
  openLogWindow,
  clientNetwork,
  createKvRestLiveRunKv,
  createLiveRunService,
  createMemoryLiveRunKv,
  liveRunConfig,
  lowestBidder,
  MAX_GAS_ATTEMPTS,
  publicLiveRun,
} from "@/lib/server/live-run";
import type { LiveRun, LiveRunDeps, LiveRunKv, LiveRunOperator, LiveRunPhase, ProviderCallResult } from "@/lib/server/live-run";
import {
  liveRunAdvanceResponse,
  liveRunByIdResponse,
  liveRunStartResponse,
  liveRunStatusResponse,
} from "@/lib/server/live-run-routes";

const T0 = Date.UTC(2026, 11, 21, 12, 0, 0);
const AUTH = "a".repeat(48);
const SALT = "s".repeat(64);
const IP = "203.0.113.77";
const WINNER = HOSTED_PROVIDERS[1]!; // the fake's winner (only providers decide delivery; prices are secret per RFQ)
const hash = (label: string): Hex => keccak256(toBytes(label));
const tick = () => new Promise((r) => setTimeout(r, 0));

interface FakeChain {
  now: number;
  chainTime: number;
  nonce: number;
  holder: bigint;
  rfq: {
    status: "none" | "open" | "settled" | "cancelled";
    deadline: number;
    settleBy: number;
    specHash: Hex;
    quoted: Set<string>;
  };
  receipts: Map<string, "success" | "reverted" | "pending">;
  calls: { open: number; settle: number; cancel: number; quote: number; deliver: number };
}

function record(c: FakeChain): RfqPublicRecord {
  return {
    rfqId: 7n,
    rfqAddress: ADDRESSES.rfq,
    status: c.rfq.status,
    statusCode: { none: 0, open: RfqStatus.Open, settled: RfqStatus.Settled, cancelled: RfqStatus.Cancelled }[c.rfq.status],
    pricing: "first_price",
    pricingCode: RfqPricing.FirstPrice,
    deadline: c.rfq.deadline,
    settleBy: c.rfq.settleBy,
    quoteCount: c.rfq.quoted.size,
    minQuotesAtOpen: 2,
    effectiveQuorum: 2,
    specHash: c.rfq.specHash,
    orderRef: zeroHash,
    boundAllowanceId: 1n,
    boundEpoch: 1n,
    bindingCurrent: true,
    sellers: HOSTED_PROVIDERS.map((p) => p.sellerAddress),
    sellerEpochs: [1n, 1n, 1n],
    sellerStates: HOSTED_PROVIDERS.map((p, index) => ({ index, seller: p.sellerAddress, quoted: c.rfq.quoted.has(p.sellerAddress) })),
    handles: { quotes: [], received: zeroHash, isWinner: [], payouts: [] },
  } as unknown as RfqPublicRecord;
}

interface Options {
  /** Providers whose /quote fails. */
  quoteFail?: Record<string, ProviderCallResult>;
  /** Every /deliver answers 402 zero_payout. */
  allZero?: boolean;
  /** Called inside openRfq after the hash is announced; may throw to simulate a crash. */
  afterOpenSubmit?: () => void;
  afterSettleSubmit?: () => void;
  /** Throw inside openRfq before any hash is announced, after the tx "reached" the chain. */
  openCrashBeforeHash?: boolean;
  openGate?: Promise<void>;
  kv?: LiveRunKv;
  dailyLimit?: number;
  /** Thrown by settle before anything is sent (simulation revert); return null to proceed. */
  settleThrow?: () => Error | null;
  /** Replaces a provider's /quote: e.g. land the quote on chain and never answer. */
  quoteImpl?: Record<string, (seller: Address) => Promise<ProviderCallResult>>;
  /** Replaces a provider's /deliver answer. */
  deliverImpl?: Record<string, () => ProviderCallResult>;
  stepBudgetMs?: number;
  /** The providers' secret bids (revealed after settlement). */
  bidPrices?: Record<string, bigint>;
  /** Current price-key fingerprint (default "fp-1" when bidPrices is given). */
  fingerprint?: () => string | null;
  /** Receipt gasUsed reader for the chain fake. */
  gasUsed?: (hash: Hex) => Promise<bigint>;
}

function harness(o: Options = {}) {
  const c: FakeChain = {
    now: T0,
    chainTime: Math.floor(T0 / 1000),
    nonce: 10,
    holder: 0n,
    rfq: { status: "none", deadline: 0, settleBy: 0, specHash: zeroHash, quoted: new Set() },
    receipts: new Map(),
    calls: { open: 0, settle: 0, cancel: 0, quote: 0, deliver: 0 },
  };
  const operator: LiveRunOperator = {
    address: "0x0000000000000000000000000000000000000abc",
    getOrderHolder: async () => c.holder,
    getRfq: async () => record(c),
    async openRfq(params: OpenRfqParams, hooks) {
      c.calls.open += 1;
      if (o.openGate) await o.openGate;
      if (c.holder !== 0n) throw new StipendError("rfq_duplicate_order", "held");
      const h = hash(`open-${c.calls.open}`);
      c.nonce += 1;
      c.holder = 7n;
      c.rfq = { status: "open", deadline: params.deadline, settleBy: params.settleBy!, specHash: params.specHash, quoted: new Set() };
      c.receipts.set(h, "success");
      if (o.openCrashBeforeHash) throw new Error("function killed");
      hooks?.onSubmitted?.(h);
      o.afterOpenSubmit?.();
      return { rfqId: 7n, allowanceId: 1n, orderRef: params.orderRef!, pricing: "first_price", deadline: params.deadline, settleBy: params.settleBy!, txHash: h, blockNumber: 1n };
    },
    async settle(rfqId, hooks) {
      c.calls.settle += 1;
      const pre = o.settleThrow?.();
      if (pre) throw pre;
      if (c.rfq.status !== "open") throw new Error("double settle");
      const h = hash(`settle-${c.calls.settle}`);
      c.nonce += 1;
      c.rfq.status = "settled";
      c.receipts.set(h, "success");
      hooks?.onSubmitted?.(h);
      o.afterSettleSubmit?.();
      return { rfqId, quoteCount: c.rfq.quoted.size, receivedHandle: zeroHash, stipendInvoiceId: undefined, txHash: h, blockNumber: 2n };
    },
    async cancel(_rfqId, hooks) {
      c.calls.cancel += 1;
      const h = hash(`cancel-${c.calls.cancel}`);
      c.nonce += 1;
      c.rfq.status = "cancelled";
      c.holder = 0n;
      c.receipts.set(h, "success");
      hooks?.onSubmitted?.(h);
      return { txHash: h, blockNumber: 3n };
    },
  };

  const report = { title: "Stablecoin flows", summary: "Synthetic summary.", findings: ["one", "two"] };
  const reportHash = canonicalizeDeliveryReport(report).reportHash;
  const signature = `0x${"5a".repeat(65)}` as Hex;

  async function callProvider(id: string, path: "/quote" | "/deliver", body: Record<string, unknown>): Promise<ProviderCallResult> {
    const seller = HOSTED_PROVIDERS.find((p) => p.id === id)!.sellerAddress;
    if (path === "/quote") {
      c.calls.quote += 1;
      expect(body.serviceDescription).toMatch(/^Stipend live demo/);
      const fail = o.quoteFail?.[id];
      if (fail) return fail;
      const impl = o.quoteImpl?.[id];
      if (impl) return impl(seller);
      c.rfq.quoted.add(seller);
      return { status: 200, body: { submitted: true, txHash: hash(`quote-${id}`), quoteHandle: hash(`h-${id}`) } };
    }
    c.calls.deliver += 1;
    const dImpl = o.deliverImpl?.[id];
    if (dImpl) return dImpl();
    if (!o.allZero && id === WINNER.id) {
      return { status: 200, body: { delivered: true, verifiedPositivePayout: true, report: { ...report, specHash: body.specHash, generatedForRfq: "7" } } };
    }
    return { status: 402, body: { delivered: false, reason: c.rfq.quoted.has(seller) ? "zero_payout" : "not_quoted" } };
  }

  const writes: string[] = [];
  const baseKv = o.kv ?? createMemoryLiveRunKv(() => c.now);
  const kv: LiveRunKv = {
    ...baseKv,
    backend: baseKv.backend,
    get: (k) => baseKv.get(k),
    acquire: (k, t) => baseKv.acquire(k, t),
    release: (k, t) => baseKv.release(k, t),
    async set(k, v, t) {
      writes.push(k, v);
      return baseKv.set(k, v, t);
    },
    async setIfHolder(l, t, k, v, ttl) {
      writes.push(k, v);
      return baseKv.setIfHolder(l, t, k, v, ttl);
    },
    async incr(k, t) {
      writes.push(k);
      return baseKv.incr(k, t);
    },
  };

  let n = 0;
  const deps: LiveRunDeps = {
    kv,
    operator: () => operator,
    chain: {
      blockTimestamp: async () => c.chainTime,
      pendingNonce: async () => c.nonce,
      receiptStatus: async (h) => c.receipts.get(h) ?? "pending",
      findOpenTx: async (_ref, rfqId) => (rfqId === 7n ? hash("open-1") : null),
      findQuoteTxs: async (rfqId) =>
        rfqId === 7n ? Object.fromEntries(HOSTED_PROVIDERS.map((p) => [p.sellerAddress.toLowerCase(), hash(`quote-log-${p.id}`)])) : {},
      ...(o.gasUsed ? { gasUsed: o.gasUsed } : {}),
    },
    ...(o.bidPrices ? { bidPrices: () => new Map(Object.entries(o.bidPrices!)) } : {}),
    ...(o.bidPrices || o.fingerprint ? { bidKeyFingerprint: o.fingerprint ?? (() => "fp-1") } : {}),
    callProvider,
    findDelivery: async (_rfqId: string, seller: Address) =>
      seller === WINNER.sellerAddress
        ? ({ seller, reportHash, verificationMode: "provider_fhe_verified", attestation: { signature } } as unknown as StoredDeliveryRecord)
        : null,
    now: () => c.now,
    newRunId: () => `run${String(++n).padStart(6, "0")}`,
    market: { ...MAIN_MARKET, perClientDailyLimit: 2 }, // low enough to reach in a test
    dailyLimit: o.dailyLimit ?? 6,
    clientSalt: SALT,
    stepBudgetMs: o.stepBudgetMs ?? 5_000,
    startLockRetries: 1,
  };
  const svc = createLiveRunService(deps);
  const passTime = (seconds: number) => {
    c.now += seconds * 1000;
    c.chainTime += seconds;
  };
  return { c, deps, svc, writes, reportHash, signature, passTime };
}

async function startRun(h: ReturnType<typeof harness>, client = "client-a"): Promise<LiveRun> {
  const out = await h.svc.start(client);
  if (out.kind !== "started" && out.kind !== "active") throw new Error(`not started: ${out.kind}`);
  return out.run;
}

async function adv(h: ReturnType<typeof harness>, id: string): Promise<LiveRun> {
  const out = await h.svc.advance(id);
  return out.run!;
}

describe("live run phase machine", () => {
  it("runs open → quoting → waiting → settling → delivering → done with the signed report", async () => {
    const h = harness();
    const run = await startRun(h);
    expect(run.phase).toBe("opening");
    expect(run.specText).toContain(run.id);

    let r = await adv(h, run.id);
    expect(r.phase).toBe("quoting");
    expect(r.rfqId).toBe("7");
    expect(r.txs.open).toBe(hash("open-1"));
    expect(r.deadline).toBe(Math.floor(T0 / 1000) + 150);
    expect(r.settleBy).toBe(r.deadline! + 3600);
    expect(r.pendingTx).toBeNull();

    r = await adv(h, run.id);
    expect(r.phase).toBe("waiting");
    expect(r.quotes.map((q) => q.status)).toEqual(["submitted", "submitted", "submitted"]);

    r = await adv(h, run.id); // bidding still open: no-op
    expect(r.phase).toBe("waiting");
    expect(h.c.calls.settle).toBe(0);

    h.passTime(151);
    r = await adv(h, run.id);
    expect(r.phase).toBe("settling");
    expect(r.onChainQuoteCount).toBe(3);

    r = await adv(h, run.id);
    expect(r.phase).toBe("delivering");
    expect(r.txs.settle).toBe(hash("settle-1"));

    r = await adv(h, run.id);
    expect(r.phase).toBe("done");
    expect(r.outcome).toBe("delivered");
    expect(r.deliveries.map((d) => d.status)).toEqual(["zero_payout", "delivered", "zero_payout"]);
    expect(r.report).toMatchObject({ providerId: WINNER.id, reportHash: h.reportHash, signature: h.signature, verificationMode: "provider_fhe_verified", archived: true });

    // Terminal: further advances change nothing and send nothing.
    await adv(h, run.id);
    expect(h.c.calls).toMatchObject({ open: 1, settle: 1, cancel: 0, quote: 3, deliver: 3 });
    const loaded = await h.svc.loadRun(run.id);
    expect(loaded?.phase).toBe("done");
  });

  it("concurrent advances perform one step only (lease)", async () => {
    let releaseGate!: () => void;
    const gate = new Promise<void>((r) => (releaseGate = r));
    const h = harness({ openGate: gate });
    const run = await startRun(h);
    const first = h.svc.advance(run.id);
    await tick();
    await tick();
    const second = await h.svc.advance(run.id);
    expect(second.busy).toBe(true);
    expect(second.run?.phase).toBe("opening");
    releaseGate();
    const one = await first;
    expect(one.busy).toBe(false);
    expect(one.run?.phase).toBe("quoting");
    expect(h.c.calls.open).toBe(1);
  });

  it("a crash after the open tx was sent reconciles from chain without a second open", async () => {
    const h = harness({
      afterOpenSubmit: () => {
        throw new StipendError("transaction_failed", "receipt timeout");
      },
    });
    const run = await startRun(h);
    let r = await adv(h, run.id);
    expect(r.phase).toBe("opening");
    expect(r.pendingTx?.hash).toBe(hash("open-1"));
    expect(r.txs.open).toBe(hash("open-1"));

    r = await adv(h, run.id);
    expect(r.phase).toBe("quoting");
    expect(r.rfqId).toBe("7");
    expect(r.txs.open).toBe(hash("open-1"));
    expect(h.c.calls.open).toBe(1);
  });

  it("a crash between the write-ahead marker and the hash still never opens twice", async () => {
    const h = harness({ openCrashBeforeHash: true });
    const run = await startRun(h);
    let r = await adv(h, run.id);
    expect(r.phase).toBe("opening");
    expect(r.pendingTx).toMatchObject({ kind: "open", hash: null, nonce: 10 });
    r = await adv(h, run.id);
    expect(r.phase).toBe("quoting"); // orderRef holder found on chain
    expect(r.txs.open).toBe(hash("open-1")); // recovered from the RfqOpened log
    expect(h.c.calls.open).toBe(1);
  });

  it("a marker without a hash waits while the operator nonce moved, and re-sends only if it did not", async () => {
    const h = harness();
    const run = await startRun(h);
    // Simulate a previous attempt that wrote its marker and died before broadcasting.
    const stored = (await h.svc.loadRun(run.id))!;
    stored.pendingTx = { kind: "open", startedAt: new Date(h.c.now).toISOString(), nonce: 10, hash: null };
    stored.txAttempts.open = 1;
    await h.deps.kv.set(`stipend:live:run:v1:${run.id}`, JSON.stringify(stored), 60);

    h.c.nonce = 11; // something was broadcast from the operator wallet
    let r = await adv(h, run.id);
    expect(r.phase).toBe("opening");
    expect(h.c.calls.open).toBe(0);

    h.c.nonce = 10; // nothing was broadcast after all
    r = await adv(h, run.id);
    expect(r.phase).toBe("quoting");
    expect(h.c.calls.open).toBe(1);
  });

  it("a crash after the settle tx was sent reconciles without a second settle", async () => {
    let crash = true;
    const h = harness({
      afterSettleSubmit: () => {
        if (crash) {
          crash = false;
          throw new Error("socket hang up");
        }
      },
    });
    const run = await startRun(h);
    await adv(h, run.id);
    await adv(h, run.id);
    h.passTime(151);
    await adv(h, run.id);
    let r = await adv(h, run.id);
    expect(r.phase).toBe("settling");
    expect(r.pendingTx?.hash).toBe(hash("settle-1"));
    r = await adv(h, run.id);
    expect(r.phase).toBe("delivering");
    expect(r.txs.settle).toBe(hash("settle-1"));
    expect(h.c.calls.settle).toBe(1);
  });

  it("a sent tx that never confirms is given up on, never re-sent", async () => {
    const h = harness({
      afterOpenSubmit: () => {
        throw new StipendError("transaction_failed", "receipt timeout");
      },
    });
    const run = await startRun(h);
    await adv(h, run.id);
    // The tx vanished: chain shows no holder and no receipt.
    h.c.holder = 0n;
    h.c.receipts.clear();
    let r = await adv(h, run.id);
    expect(r.phase).toBe("opening");
    h.passTime(200);
    r = await adv(h, run.id);
    expect(r.phase).toBe("failed");
    expect(r.error?.code).toBe("open_unconfirmed");
    expect((await h.svc.quota("client-a")).usedToday).toBe(1); // it was sent and may still open
    expect(h.c.calls.open).toBe(1);
  });

  it("fewer than 2 quotes → cancel → cancelled", async () => {
    const busy = { status: 503, body: { error: "provider_unavailable", message: "x" } };
    const h = harness({ quoteFail: { "meridian-onchain": busy, "keystone-liquidity": { status: 400, body: { error: "spec_hash_mismatch" } } } });
    const run = await startRun(h);
    await adv(h, run.id);
    let r = await adv(h, run.id);
    // Meridian is retryable (503) and time remains: still quoting for one more attempt.
    expect(r.phase).toBe("quoting");
    r = await adv(h, run.id);
    expect(r.phase).toBe("waiting");
    expect(r.quotes.map((q) => [q.status, q.error])).toEqual([
      ["submitted", null],
      ["error", "provider_unavailable"],
      ["error", "spec_hash_mismatch"],
    ]);
    h.passTime(151);
    r = await adv(h, run.id);
    expect(r.phase).toBe("cancelling");
    r = await adv(h, run.id);
    expect(r.phase).toBe("cancelled");
    expect(r.outcome).toBe("insufficient_quotes");
    expect(r.txs.cancel).toBe(hash("cancel-1"));
    expect(h.c.calls.settle).toBe(0);
  });

  it("all deliveries 402 → done with outcome no_payout", async () => {
    const h = harness({ allZero: true });
    const run = await startRun(h);
    await adv(h, run.id);
    await adv(h, run.id);
    h.passTime(151);
    await adv(h, run.id);
    await adv(h, run.id);
    const r = await adv(h, run.id);
    expect(r.phase).toBe("done");
    expect(r.outcome).toBe("no_payout");
    expect(r.report).toBeNull();
    expect(r.deliveries.every((d) => d.status === "zero_payout" && d.httpStatus === 402)).toBe(true);
  });

  it("a definitive refusal before sending fails the run without a transaction", async () => {
    const h = harness();
    const op = h.deps.operator();
    op.openRfq = async () => {
      throw new StipendError("rfq_wrong_operator", "wallet is not the operator");
    };
    const run = await startRun(h);
    const r = await adv(h, run.id);
    expect(r.phase).toBe("failed");
    expect(r.error?.code).toBe("rfq_wrong_operator");
    expect(r.pendingTx).toBeNull();
  });
});

describe("live run quotas", () => {
  it("one active run at a time: a second start returns the active run and uses no quota", async () => {
    const h = harness();
    const a = await h.svc.start("client-a");
    const b = await h.svc.start("client-b");
    expect(a.kind).toBe("started");
    expect(b.kind).toBe("active");
    expect(b.kind === "active" && a.kind === "started" && b.run.id === a.run.id).toBe(true);
    expect((await h.svc.quota("client-b")).usedToday).toBe(0); // counted once the RFQ is open
    await adv(h, (a as { run: LiveRun }).run.id);
    expect((await h.svc.quota("client-b")).usedToday).toBe(1);
    expect((await h.svc.quota("client-b")).yourRemaining).toBe(2);
    expect((await h.svc.quota("client-a")).yourRemaining).toBe(1);
  });

  /** Starts a run, then lets it go stale and closes it (nothing opened on chain), so it no longer blocks. */
  async function startAndClose(h: ReturnType<typeof harness>, client: string): Promise<string> {
    const out = await h.svc.start(client);
    expect(out.kind).toBe("started");
    const id = (out as { run: LiveRun }).run.id;
    h.passTime(LIVE_RUN_STALE_MS / 1000 + 1);
    expect((await h.svc.start("someone-else")).kind).toBe("active"); // a stale run is still returned, not skipped
    expect((await adv(h, id)).phase).toBe("failed");
    return id;
  }

  /** Starts a run, opens its RFQ, then ends it as if finished, so it no longer blocks. */
  async function openAndEnd(h: ReturnType<typeof harness>, client: string): Promise<string> {
    const out = await h.svc.start(client);
    expect(out.kind).toBe("started");
    const id = (out as { run: LiveRun }).run.id;
    expect((await adv(h, id)).phase).toBe("quoting");
    const ended = { ...(await h.svc.loadRun(id))!, phase: "failed" };
    await h.deps.kv.set(`stipend:live:run:v1:${id}`, JSON.stringify(ended), 1_000);
    h.c.holder = 0n;
    return id;
  }

  it("per-client limit of 2 per UTC day", async () => {
    const h = harness();
    await openAndEnd(h, "client-a");
    await openAndEnd(h, "client-a");
    expect(await h.svc.start("client-a")).toMatchObject({ kind: "quota_exhausted", scope: "client" });
    expect((await h.svc.quota("client-a")).yourRemaining).toBe(0);
    expect((await h.svc.quota("client-z")).yourRemaining).toBe(2);
  });

  it("global daily limit", async () => {
    const h = harness({ dailyLimit: 2 });
    await openAndEnd(h, "c1");
    await openAndEnd(h, "c2");
    expect(await h.svc.start("c3")).toMatchObject({ kind: "quota_exhausted", scope: "global" });
    expect((await h.svc.quota("c3")).yourRemaining).toBe(0);
  });

  it("a run that never opened uses no quota, but starts are bounded per client", async () => {
    const h = harness();
    const starts = START_ATTEMPTS_PER_RUN * 2;
    for (let i = 0; i < starts; i++) {
      expect((await h.svc.quota("client-a")).yourRemaining).toBe(2);
      await startAndClose(h, "client-a");
    }
    expect(await h.svc.quota("client-a")).toMatchObject({ usedToday: 0, yourRemaining: 0, tooManyStarts: true });
    expect(await h.svc.start("client-a")).toMatchObject({ kind: "quota_exhausted", scope: "starts" });
    expect((await h.svc.start("client-b")).kind).toBe("started");
  });

  it("an open whose quota write failed is counted by the next advance, not lost", async () => {
    const h = harness();
    const run = await startRun(h);
    const incr = h.deps.kv.incr;
    h.deps.kv.incr = async () => {
      throw new Error("kv down");
    };
    expect((await adv(h, run.id)).phase).toBe("opening");
    h.deps.kv.incr = incr;
    expect((await adv(h, run.id)).phase).toBe("quoting");
    expect(h.c.calls.open).toBe(1);
    expect(await h.svc.quota("client-a")).toMatchObject({ usedToday: 1, yourRemaining: 1 });
    await adv(h, run.id);
    expect((await h.svc.quota("client-a")).usedToday).toBe(1);
  });

  it("counts a run on the day it started", async () => {
    const h = harness();
    const run = await startRun(h);
    h.passTime((Date.parse(nextUtcMidnight(h.c.now)) - h.c.now) / 1000 - 60);
    const late = await h.svc.loadRun(run.id);
    await h.deps.kv.set(`stipend:live:run:v1:${run.id}`, JSON.stringify({ ...late, createdAt: new Date(h.c.now).toISOString() }), 1_000);
    const startDay = new Date(h.c.now).toISOString().slice(0, 10);
    h.passTime(120);
    await adv(h, run.id);
    expect((await h.svc.quota("client-a")).usedToday).toBe(0);
    expect(await h.deps.kv.get(`stipend:live:quota:v1:${startDay}`)).toBe("1");
  });

  it("a run without a client on record (started before this rule) is not counted again", async () => {
    const h = harness();
    const run = await startRun(h);
    await h.deps.kv.set(`stipend:live:charge:v1:${run.id}`, "", 1_000);
    await adv(h, run.id);
    expect((await h.svc.quota("client-a")).usedToday).toBe(0);
  });

  it("a stale run is closed as failed on its next advance", async () => {
    const h = harness();
    const run = await startRun(h);
    h.passTime(LIVE_RUN_STALE_MS / 1000 + 1);
    const r = await adv(h, run.id);
    expect(r.phase).toBe("failed");
    expect(r.error?.code).toBe("stalled");
  });
});

describe("live run routes", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const req = (method: string, path: string, body?: unknown, ip = IP) =>
    new Request(`http://localhost${path}`, {
      method,
      headers: { "x-forwarded-for": `${ip}, 10.0.0.1`, "content-type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  it("start, advance, read by id and status over HTTP; responses carry no secrets or IPs", async () => {
    const h = harness();
    const startRes = await liveRunStartResponse(req("POST", "/api/procurement/live-run", undefined, "198.51.100.1"), { deps: h.deps });
    expect(startRes.status).toBe(201);
    const started = (await startRes.json()) as { run: LiveRun; serverTime: number };
    const id = started.run.id;

    const again = await liveRunStartResponse(req("POST", "/api/procurement/live-run", undefined, "198.51.100.2"), { deps: h.deps });
    expect(again.status).toBe(200);
    expect(((await again.json()) as { run: LiveRun }).run.id).toBe(id);

    const bodies: string[] = [];
    for (let i = 0; i < 3; i++) {
      const res = await liveRunAdvanceResponse(req("POST", "/api/procurement/live-run/advance", { runId: id }), { deps: h.deps });
      expect(res.status).toBe(200);
      bodies.push(await res.text());
    }
    h.passTime(151);
    for (let i = 0; i < 3; i++) {
      const res = await liveRunAdvanceResponse(req("POST", "/api/procurement/live-run/advance", { runId: id }), { deps: h.deps });
      bodies.push(await res.text());
    }
    const byId = await liveRunByIdResponse(req("GET", `/api/procurement/live-run/${id}`), id, { deps: h.deps });
    expect(byId.status).toBe(200);
    const finalRun = ((await byId.clone().json()) as { run: LiveRun }).run;
    expect(finalRun.phase).toBe("done");
    bodies.push(await byId.text());

    const status = await liveRunStatusResponse(req("GET", "/api/procurement/live-run", undefined, "198.51.100.1"), { deps: h.deps });
    const statusBody = (await status.json()) as { available: boolean; quota: { usedToday: number; yourRemaining: number; dailyLimit: number }; run: LiveRun };
    expect(statusBody.available).toBe(true);
    expect(statusBody.quota).toMatchObject({ usedToday: 1, dailyLimit: 6, yourRemaining: 1 });
    expect(statusBody.run.id).toBe(id);
    bodies.push(JSON.stringify(statusBody));

    const all = [...bodies, ...h.writes].join("\n");
    for (const secret of [IP, "198.51.100.1", "198.51.100.2", AUTH, SALT, "Bearer"]) expect(all).not.toContain(secret);
    expect(all).not.toMatch(/stack|at Object\.|\n\s+at /);
    expect(all).not.toMatch(/"price"|3100000|2400000|2750000/);
  });

  it("validates runId and answers 404 for an unknown run", async () => {
    const h = harness();
    const bad = await liveRunAdvanceResponse(req("POST", "/x", { runId: "../etc" }), { deps: h.deps });
    expect(bad.status).toBe(400);
    const missing = await liveRunAdvanceResponse(req("POST", "/x", { runId: "abcdefgh" }), { deps: h.deps });
    expect(missing.status).toBe(404);
    const byId = await liveRunByIdResponse(req("GET", "/x"), "nope!", { deps: h.deps });
    expect(byId.status).toBe(404);
  });

  it("pauses, instead of opening an auction it cannot settle, when the operator is out of gas", async () => {
    const h = harness();
    const at = async (operatorHasGas: () => Promise<boolean>) => {
      const deps = { ...h.deps, operatorHasGas };
      const status = await (await liveRunStatusResponse(req("GET", "/api/procurement/live-run"), { deps })).json();
      return { status, start: await liveRunStartResponse(req("POST", "/api/procurement/live-run"), { deps }) };
    };
    const dry = await at(async () => false);
    expect(dry.status).toMatchObject({ available: false, reason: "operator_out_of_gas" });
    expect(dry.start.status).toBe(503);
    const unknown = await at(async () => Promise.reject(new Error("rpc down"))); // a failed read stops nobody
    expect(unknown.status).toMatchObject({ available: true });
    expect(unknown.start.status).toBe(201);
  });

  it("returns 429 quota_exhausted with the reset time", async () => {
    const h = harness({ dailyLimit: 0 });
    const res = await liveRunStartResponse(req("POST", "/api/procurement/live-run"), { deps: h.deps });
    expect(res.status).toBe(429);
    const body = (await res.json()) as { error: string; resetsAt: string; scope: string };
    expect(body).toMatchObject({ error: "quota_exhausted", scope: "global", resetsAt: "2026-12-22T00:00:00.000Z" });
  });

  it("is disabled in production when the operator key, provider token or KV is missing", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("STIPEND_LIVE_OPERATOR_KEY", "");
    vi.stubEnv("STIPEND_PROVIDER_AUTH_TOKEN", AUTH);
    vi.stubEnv("KV_REST_API_URL", "");
    vi.stubEnv("KV_REST_API_TOKEN", "");
    expect(liveRunConfig()).toEqual({ available: false, reason: "operator_not_configured" });

    const status = await liveRunStatusResponse(req("GET", "/api/procurement/live-run"));
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ available: false, reason: "operator_not_configured", run: null });
    const start = await liveRunStartResponse(req("POST", "/api/procurement/live-run"));
    expect(start.status).toBe(503);
    expect(await start.json()).toMatchObject({ error: "live_run_unavailable" });
    const advance = await liveRunAdvanceResponse(req("POST", "/x", { runId: "abcdefgh" }));
    expect(advance.status).toBe(503);

    vi.stubEnv("STIPEND_LIVE_OPERATOR_KEY", `0x${"11".repeat(32)}`);
    // No seller key resolves to the hosted suppliers' addresses: a run would open an RFQ nobody can quote.
    for (const name of ["STIPEND_PROVIDER_ALPHAFLOW_KEY", "MERCHANT_PRIVATE_KEY", "STIPEND_PROVIDER_MERIDIAN_KEY", "STIPEND_PROVIDER_KEYSTONE_KEY"]) {
      vi.stubEnv(name, "");
    }
    expect(liveRunConfig()).toEqual({ available: false, reason: "providers_not_configured" });
    expect(liveRunConfig({ providersReady: () => false })).toEqual({ available: false, reason: "providers_not_configured" });
    expect(liveRunConfig({ providersReady: () => true })).toEqual({ available: false, reason: "storage_not_configured" });
    vi.stubEnv("STIPEND_PROVIDER_AUTH_TOKEN", "");
    expect(liveRunConfig({ providersReady: () => true })).toEqual({ available: false, reason: "providers_not_configured" });

    vi.stubEnv("STIPEND_PROVIDER_AUTH_TOKEN", AUTH);
    vi.stubEnv("KV_REST_API_URL", "https://kv.invalid");
    vi.stubEnv("KV_REST_API_TOKEN", "kv-token");
    vi.stubEnv("STIPEND_LIVE_RUN_DAILY_LIMIT", "3");
    // A dedicated price secret that is too short is refused (never a default price), so the feature stays off.
    vi.stubEnv("STIPEND_PROVIDER_PRICE_SECRET", "short");
    expect(liveRunConfig({ providersReady: () => true })).toEqual({ available: false, reason: "providers_not_configured" });
    vi.stubEnv("STIPEND_PROVIDER_PRICE_SECRET", "p".repeat(40));
    const ok = liveRunConfig({ providersReady: () => true });
    expect(ok.available).toBe(true);
    expect(ok.available && ok.dailyLimit).toBe(3);
    vi.stubEnv("STIPEND_LIVE_RUN_DAILY_LIMIT", ""); // unset: no visitor meets a limit
    expect(liveRunConfig({ providersReady: () => true })).toMatchObject({ dailyLimit: AUCTIONS_PER_DAY });
    // The response never carries the configuration values.
    expect(JSON.stringify(await (await liveRunStartResponse(req("POST", "/x"), { config: { available: false, reason: "operator_not_configured" } })).json())).not.toContain("11111111");
  });
});

describe("live run KV REST adapter", () => {
  it("speaks SET NX PX, compare-and-set, compare-and-delete and INCR with expiry", async () => {
    const data = new Map<string, string>();
    const calls: (string | number)[][] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const cmd = JSON.parse(String(init?.body)) as (string | number)[];
      calls.push(cmd);
      const op = String(cmd[0]);
      let result: unknown = null;
      if (op === "GET") result = data.get(String(cmd[1])) ?? null;
      else if (op === "SET") {
        const nx = cmd.includes("NX");
        if (nx && data.has(String(cmd[1]))) result = null;
        else {
          data.set(String(cmd[1]), String(cmd[2]));
          result = "OK";
        }
      } else if (op === "EVAL") {
        const script = String(cmd[1]);
        const keys = cmd.slice(3, 3 + Number(cmd[2])).map(String);
        const args = cmd.slice(3 + Number(cmd[2])).map(String);
        if (script.includes("INCR")) {
          const v = Number(data.get(keys[0]!) ?? 0) + 1;
          data.set(keys[0]!, String(v));
          result = v;
        } else if (script.includes("'SET'")) {
          const holder = data.get(keys[0]!) === args[0];
          if (holder) data.set(keys[1]!, args[1]!);
          result = holder ? 1 : 0;
        } else {
          const holder = data.get(keys[0]!) === args[0];
          if (holder) data.delete(keys[0]!);
          result = holder ? 1 : 0;
        }
      }
      return new Response(JSON.stringify({ result }), { status: 200 });
    };
    const kv = createKvRestLiveRunKv("https://kv.invalid/", "tok", fetchImpl);
    const t = await kv.acquire("lock", 90_000);
    expect(t).toBeTruthy();
    expect(await kv.acquire("lock", 90_000)).toBeNull();
    expect(await kv.setIfHolder("lock", t!, "k", "v", 60)).toBe(true);
    expect(await kv.setIfHolder("lock", "other", "k", "w", 60)).toBe(false);
    expect(await kv.get("k")).toBe("v");
    await kv.release("lock", "other");
    expect(data.has("lock")).toBe(true);
    await kv.release("lock", t!);
    expect(data.has("lock")).toBe(false);
    expect(await kv.incr("q", 100)).toBe(1);
    expect(await kv.incr("q", 100)).toBe(2);
    expect(calls.find((c) => c[0] === "SET" && c.includes("NX"))).toEqual(["SET", "lock", t, "NX", "PX", 90_000]);
  });
});

describe("live run: review regressions", () => {
  const never = () => new Promise<ProviderCallResult>(() => undefined);

  /** Drives a fresh run up to `waiting` → `settling`. */
  async function toSettling(h: ReturnType<typeof harness>): Promise<LiveRun> {
    const run = await startRun(h);
    await adv(h, run.id);
    await adv(h, run.id);
    h.passTime(151);
    const r = await adv(h, run.id);
    expect(r.phase).toBe("settling");
    return r;
  }

  it("quote calls are capped by the step budget: partial results are saved, the rest stay pending", async () => {
    const landsButHangs = (seller: Address) => {
      h.c.rfq.quoted.add(seller); // the quote reached the chain…
      return never(); // …but the HTTP call never answers within this function
    };
    const h = harness({ stepBudgetMs: 20, quoteImpl: { "meridian-onchain": landsButHangs, "keystone-liquidity": landsButHangs } });
    const run = await startRun(h);
    await adv(h, run.id);
    let r = await adv(h, run.id);
    expect(r.phase).toBe("quoting");
    expect(r.quotes.map((q) => q.status)).toEqual(["submitted", "pending", "pending"]);
    expect((await h.svc.loadRun(run.id))?.quotes[0]?.status).toBe("submitted"); // persisted
    expect(r.quotes.map((q) => q.attempts)).toEqual([1, 1, 0]); // Keystone never got its turn…
    r = await adv(h, run.id);
    expect(r.quotes.map((q) => q.attempts)).toEqual([1, 1, 1]); // …so it goes first now, before Meridian is asked again

    h.passTime(151); // past the deadline before anyone polls again
    r = await adv(h, run.id);
    expect(r.phase).toBe("waiting");
    expect(r.quotes.some((q) => q.error === "bidding_closed")).toBe(false);
    r = await adv(h, run.id);
    expect(r.quotes.map((q) => q.status)).toEqual(["submitted", "submitted", "submitted"]); // from chain
    expect(r.onChainQuoteCount).toBe(3);
    expect(r.phase).toBe("settling");
  });

  it("suppliers quote one at a time, and a slow quote ends the step", async () => {
    let inFlight = 0;
    let most = 0;
    const asked: string[] = [];
    const slow = (id: string, seconds: number) => async (seller: Address) => {
      asked.push(id);
      most = Math.max(most, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      h.passTime(seconds);
      h.c.rfq.quoted.add(seller);
      inFlight -= 1;
      return { status: 200, body: { submitted: true, txHash: hash(`quote-${id}`) } };
    };
    // 16 s is a cold function's proof; the last two are quick, so they share a step.
    const h = harness({
      quoteImpl: { "alphaflow-research": slow("a", 16), "meridian-onchain": slow("m", 3), "keystone-liquidity": slow("k", 3) },
    });
    const run = await startRun(h);
    await adv(h, run.id);
    let r = await adv(h, run.id);
    expect(asked).toEqual(["a"]);
    expect(r.phase).toBe("quoting");
    expect(r.quotes.map((q) => q.status)).toEqual(["submitted", "pending", "pending"]);
    r = await adv(h, run.id);
    expect(asked).toEqual(["a", "m", "k"]);
    expect(most).toBe(1);
    expect(r.phase).toBe("waiting");
    expect(r.quotes.map((q) => [q.status, q.attempts])).toEqual([["submitted", 1], ["submitted", 1], ["submitted", 1]]);
  });

  it("a quote step killed before saving anything: statuses come from chain and settle proceeds with ≥2 quotes", async () => {
    const h = harness();
    const run = await startRun(h);
    let r = await adv(h, run.id);
    expect(r.phase).toBe("quoting");
    // The function doing the quote step was killed: two quotes landed on chain, nothing was saved here.
    h.c.rfq.quoted.add(HOSTED_PROVIDERS[0]!.sellerAddress);
    h.c.rfq.quoted.add(HOSTED_PROVIDERS[2]!.sellerAddress);
    h.passTime(200);
    r = await adv(h, run.id);
    expect(r.phase).toBe("waiting");
    expect(h.c.calls.quote).toBe(0); // no quote call after the deadline
    r = await adv(h, run.id);
    expect(r.quotes.map((q) => [q.status, q.error])).toEqual([
      ["submitted", null],
      ["error", "no_quote_on_chain"],
      ["submitted", null],
    ]);
    // Quotes whose HTTP answer was lost are linked from their QuoteSubmitted logs; a seller with no quote gets none.
    expect(r.quotes.map((q) => q.txHash)).toEqual([hash(`quote-log-${HOSTED_PROVIDERS[0]!.id}`), null, hash(`quote-log-${HOSTED_PROVIDERS[2]!.id}`)]);
    expect(r.phase).toBe("settling");
    r = await adv(h, run.id);
    expect(r.phase).toBe("delivering");
  });

  it("delivery calls are capped by the step budget too", async () => {
    const h = harness({ stepBudgetMs: 20 });
    // Keystone's /deliver never answers inside the function.
    h.deps.callProvider = ((orig) => async (id, path, body) => (id === "keystone-liquidity" && path === "/deliver" ? never() : orig(id, path, body)))(h.deps.callProvider);
    const svc = createLiveRunService(h.deps);
    const run = (await svc.start("x")) as { run: LiveRun };
    await svc.advance(run.run.id);
    await svc.advance(run.run.id);
    h.passTime(151);
    await svc.advance(run.run.id);
    await svc.advance(run.run.id);
    let r = (await svc.advance(run.run.id)).run!;
    expect(r.phase).toBe("delivering");
    expect(r.deliveries.map((d) => d.status)).toEqual(["zero_payout", "delivered", "pending"]);
    r = (await svc.advance(run.run.id)).run!;
    r = (await svc.advance(run.run.id)).run!;
    expect(r.phase).toBe("done");
    expect(r.outcome).toBe("delivered");
    expect(r.deliveries[2]).toMatchObject({ status: "error", reason: "provider_timeout", attempts: 3 });
  });

  it("lease lost at the write-ahead save: nothing is sent", async () => {
    const h = harness();
    const run = await startRun(h);
    const original = h.deps.kv.setIfHolder;
    h.deps.kv.setIfHolder = async () => false; // another holder took over (e.g. this function outlived its lease)
    await expect(h.svc.advance(run.id)).rejects.toBeInstanceOf(LiveRunLeaseLostError);
    expect(h.c.calls.open).toBe(0);
    expect((await h.svc.loadRun(run.id))?.pendingTx).toBeNull(); // nothing was written either
    // Our own lease was released: once storage is consistent again the run proceeds normally.
    h.deps.kv.setIfHolder = original;
    const r = await adv(h, run.id);
    expect(r.phase).toBe("quoting");
    expect(h.c.calls.open).toBe(1);
  });

  it("a reverted open receipt fails the run with a terminal message and no re-send", async () => {
    const h = harness({
      afterOpenSubmit: () => {
        throw new StipendError("transaction_failed", "receipt timeout");
      },
    });
    const run = await startRun(h);
    await adv(h, run.id);
    h.c.holder = 0n;
    h.c.receipts.set(hash("open-1"), "reverted");
    const r = await adv(h, run.id);
    expect(r.phase).toBe("failed");
    expect(r.error?.code).toBe("open_reverted");
    expect(r.error?.message).not.toMatch(/retries/);
    expect(h.c.calls.open).toBe(1);
  });

  it("an unmapped terminal code gets a terminal message", async () => {
    const h = harness();
    h.deps.operator().openRfq = async () => {
      throw new ContractRevertError("revert", { errorName: "InvalidDeadline" });
    };
    const run = await startRun(h);
    const r = await adv(h, run.id);
    expect(r.phase).toBe("failed");
    expect(r.error?.code).toBe("revert_invalid_deadline");
    expect(r.error?.message).toMatch(/stopped/);
    expect(r.error?.message).not.toMatch(/retries/);
  });

  it("settle refused with DeadlineNotReached (lagging RPC) is retried, not final", async () => {
    let lag = true;
    const h = harness({
      settleThrow: () => {
        if (!lag) return null;
        lag = false;
        return new ContractRevertError("settle simulation reverted", { errorName: "DeadlineNotReached" });
      },
    });
    const run = await toSettling(h);
    let r = await adv(h, run.id);
    expect(r.phase).toBe("settling");
    expect(r.pendingTx).toBeNull();
    expect(r.error?.code).toBe("revert_deadline_not_reached");
    r = await adv(h, run.id);
    expect(r.phase).toBe("delivering");
    expect(r.txs.settle).toBe(hash("settle-2"));
  });

  it("settle refused for good goes to cancelling, so the RFQ is not left open", async () => {
    const h = harness({ settleThrow: () => new ContractRevertError("quorum", { errorName: "QuorumNotMet" }) });
    const run = await toSettling(h);
    let r = await adv(h, run.id);
    expect(r.phase).toBe("cancelling");
    expect(r.error?.code).toBe("revert_quorum_not_met");
    r = await adv(h, run.id);
    expect(r.phase).toBe("cancelled");
    expect(h.c.rfq.status).toBe("cancelled");
  });

  it("delivery not_settled is retried, and exhaustion ends delivery_incomplete", async () => {
    let calls = 0;
    const h = harness({
      deliverImpl: {
        "meridian-onchain": () => {
          calls += 1;
          return { status: 402, body: { delivered: false, reason: "not_settled" } };
        },
      },
    });
    const run = await toSettling(h);
    await adv(h, run.id); // settle
    let r = await adv(h, run.id);
    expect(r.phase).toBe("delivering");
    expect(r.deliveries[1]).toMatchObject({ status: "error", reason: "not_settled", attempts: 1 });
    await adv(h, run.id);
    r = await adv(h, run.id);
    expect(calls).toBe(3);
    expect(r.phase).toBe("done");
    expect(r.outcome).toBe("delivery_incomplete");
  });

  it("delivery not_settled then delivered on retry", async () => {
    let calls = 0;
    const h = harness();
    const orig = h.deps.callProvider;
    h.deps.callProvider = async (id, path, body) => {
      if (id === "meridian-onchain" && path === "/deliver" && calls++ === 0) return { status: 402, body: { reason: "not_settled" } };
      return orig(id, path, body);
    };
    const svc = createLiveRunService(h.deps);
    const run = ((await svc.start("x")) as { run: LiveRun }).run;
    for (const pass of [0, 0, 151, 0, 0]) {
      h.passTime(pass);
      await svc.advance(run.id);
    }
    let r = (await svc.loadRun(run.id))!;
    expect(r.phase).toBe("delivering");
    r = (await svc.advance(run.id)).run!;
    expect(r.outcome).toBe("delivered");
  });

  it("a run past 30 minutes in waiting/settling keeps going (only a run that never opened is stalled)", async () => {
    const h = harness();
    const run = await startRun(h);
    await adv(h, run.id);
    await adv(h, run.id);
    h.passTime(LIVE_RUN_STALE_MS / 1000 + 1);
    let r = await adv(h, run.id);
    expect(r.phase).toBe("settling"); // past the deadline, still before settleBy: settle, do not fail
    expect(r.error).toBeNull();
    r = await adv(h, run.id);
    expect(r.phase).toBe("delivering");
    expect(h.c.calls.settle).toBe(1);
  });

  it("start() answers busy when the start lock stays held; the route maps it to 409", async () => {
    const h = harness();
    expect(await h.deps.kv.acquire("stipend:live:start-lock:v1", 60_000)).toBeTruthy();
    expect(await h.svc.start("c")).toEqual({ kind: "busy" });
    const res = await liveRunStartResponse(new Request("http://x/", { method: "POST" }), { deps: h.deps });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: "busy" });
  });

  it("quota counters expire one window after the first increment (not extended by later ones)", async () => {
    let now = 0;
    const kv = createMemoryLiveRunKv(() => now);
    expect(await kv.incr("q", 10)).toBe(1);
    now = 5_000;
    expect(await kv.incr("q", 10)).toBe(2);
    now = 10_001;
    expect(await kv.get("q")).toBeNull();
    expect(await kv.incr("q", 10)).toBe(1);

    const cmds: (string | number)[][] = [];
    const rest = createKvRestLiveRunKv("https://kv.invalid", "t", async (_u, init) => {
      cmds.push(JSON.parse(String(init?.body)) as (string | number)[]);
      return new Response(JSON.stringify({ result: 1 }));
    });
    await rest.incr("q2", 172_800);
    const [op, script, nkeys, key, ttl] = cmds[0]!;
    expect([op, nkeys, key, ttl]).toEqual(["EVAL", 1, "q2", 172_800]);
    // INCR and EXPIRE in one script; EXPIRE only on the first increment, so the window is fixed.
    expect(String(script)).toMatch(/INCR.*if v == 1 then redis\.call\('EXPIRE', KEYS\[1\], ARGV\[1\]\)/);
  });

  it("counts IPv6 clients by /64 and IPv4-mapped addresses as IPv4", () => {
    expect(clientNetwork("2001:db8:abcd:12:1::5")).toBe("2001:db8:abcd:12::/64");
    expect(clientNetwork("2001:0DB8:ABCD:0012:ffff:1:2:3")).toBe("2001:db8:abcd:12::/64");
    expect(clientNetwork("[2001:db8::1]:443")).toBe("2001:db8:0:0::/64");
    expect(clientNetwork("::ffff:203.0.113.5")).toBe("203.0.113.5");
    expect(clientNetwork("203.0.113.5")).toBe("203.0.113.5");
    expect(clientNetwork("203.0.113.5:4431")).toBe("203.0.113.5");
    const k = (ip: string) => clientKey(new Request("http://x/", { headers: { "x-forwarded-for": ip } }), SALT);
    expect(k("2001:db8:abcd:12::1")).toBe(k("2001:db8:abcd:12:ffff::9"));
    expect(k("2001:db8:abcd:12::1")).not.toBe(k("2001:db8:abcd:13::1"));
  });
});

describe("live run: second review regressions", () => {
  async function toSettling(h: ReturnType<typeof harness>): Promise<LiveRun> {
    const run = await startRun(h);
    await adv(h, run.id);
    await adv(h, run.id);
    h.passTime(151);
    const r = await adv(h, run.id);
    expect(r.phase).toBe("settling");
    return r;
  }

  it("settle refused with PaymentLimitReached while 3 quotes landed → cancelled with that reason, not 'fewer than 2 quotes'", async () => {
    const h = harness({ settleThrow: () => new ContractRevertError("limit", { errorName: "PaymentLimitReached" }) });
    const run = await toSettling(h);
    expect(run.onChainQuoteCount).toBe(3);
    let r = await adv(h, run.id);
    expect(r.phase).toBe("cancelling");
    expect(r.cancelReason).toBe("settle_refused:revert_payment_limit_reached");
    r = await adv(h, run.id);
    expect(r.phase).toBe("cancelled");
    expect(r.cancelReason).toBe("settle_refused:revert_payment_limit_reached"); // survives the cancel send
    expect(r.outcome).toBe("settle_refused");
    expect(cancelStepLabel(r.cancelReason)).toBe("Cancel: settlement refused");
    expect(cancelExplanation(r.cancelReason)).toMatch(/public payment-count limit for this period is used up/);
    expect(cancelExplanation(r.cancelReason)).not.toMatch(/fewer than two/i);
  });

  it("settleBy passed before anyone advanced → cancelled as settle_window_expired", async () => {
    const h = harness();
    const run = await startRun(h);
    await adv(h, run.id);
    await adv(h, run.id);
    h.passTime(150 + 3_600 + 5);
    let r = await adv(h, run.id);
    expect(r.phase).toBe("cancelling");
    expect(r.cancelReason).toBe("settle_window_expired");
    r = await adv(h, run.id);
    expect(r).toMatchObject({ phase: "cancelled", outcome: "settle_window_expired" });
    expect(cancelStepLabel(r.cancelReason)).toBe("Cancel: settlement window expired");
    expect(cancelExplanation(r.cancelReason)).toMatch(/settlement window/);
    expect(h.c.calls.settle).toBe(0);
  });

  it("fewer than 2 quotes keeps the insufficient_quotes reason and copy", () => {
    expect(cancelStepLabel("insufficient_quotes")).toBe("Cancel: fewer than 2 quotes");
    expect(cancelExplanation("insufficient_quotes")).toMatch(/Fewer than two quotes/);
  });

  it("a stale opening whose open actually landed is reconciled, not orphaned", async () => {
    const h = harness({ openCrashBeforeHash: true });
    const run = await startRun(h);
    let r = await adv(h, run.id);
    expect(r.pendingTx).toMatchObject({ kind: "open", hash: null });
    h.passTime(LIVE_RUN_STALE_MS / 1000 + 1);
    r = await adv(h, run.id);
    expect(r.phase).toBe("quoting");
    expect(r.rfqId).toBe("7");
    expect(r.txs.open).toBe(hash("open-1"));
    r = await adv(h, run.id); // bidding long over
    expect(r.phase).toBe("waiting");
    r = await adv(h, run.id);
    expect(r).toMatchObject({ phase: "cancelling", cancelReason: "insufficient_quotes" });
    r = await adv(h, run.id);
    expect(r.phase).toBe("cancelled");
    expect(h.c.calls.open).toBe(1);
  });

  it("settle out of send attempts → cancelling (RFQ not left open), not failed", async () => {
    const h = harness({ settleThrow: () => new Error("rpc down") });
    const run = await toSettling(h);
    let r = run;
    for (let i = 0; i < 3; i++) {
      r = await adv(h, run.id);
      expect(r.phase).toBe("settling");
    }
    expect(r.txAttempts.settle).toBe(3);
    r = await adv(h, run.id);
    expect(r).toMatchObject({ phase: "cancelling", cancelReason: "settle_refused:tx_attempts_exhausted" });
    r = await adv(h, run.id);
    expect(r).toMatchObject({ phase: "cancelled", outcome: "settle_refused" });
  });

  it("a mined revert re-checks the chain: a competing open that landed is not reported as a failure", async () => {
    const h = harness();
    const op = h.deps.operator();
    op.openRfq = async (params, hooks) => {
      h.c.calls.open += 1;
      hooks?.onSubmitted?.(hash("ours"));
      // A duplicate send from another instance landed first; ours reverted with DuplicateOrder.
      h.c.holder = 7n;
      h.c.rfq = { status: "open", deadline: params.deadline, settleBy: params.settleBy!, specHash: params.specHash, quoted: new Set() };
      throw new ContractRevertError("openRfq reverted on chain", { errorName: "DuplicateOrder", txHash: hash("ours") });
    };
    h.deps.chain.findOpenTx = async () => hash("competing");
    const run = await startRun(h);
    const r = await adv(h, run.id);
    expect(r.phase).toBe("quoting");
    expect(r.error).toBeNull();
    expect(r.txs.open).toBe(hash("competing"));
  });

  it("a mined settle revert after the RFQ is settled moves on to delivery", async () => {
    const h = harness();
    const op = h.deps.operator();
    const run = await toSettling(h);
    op.settle = async (_id, hooks) => {
      hooks?.onSubmitted?.(hash("ours-settle"));
      h.c.rfq.status = "settled";
      throw new ContractRevertError("settle reverted on chain", { errorName: "NotOpen", txHash: hash("ours-settle") });
    };
    const r = await adv(h, run.id);
    expect(r.phase).toBe("delivering");
  });

  it("does not start a send late in a step (lease budget), and sends on the next advance", async () => {
    const h = harness();
    const op = h.deps.operator();
    const holder = op.getOrderHolder;
    let slow = true;
    op.getOrderHolder = async (ref) => {
      if (slow) h.passTime(30); // the chain read took 30 s of this step
      return holder(ref);
    };
    const run = await startRun(h);
    let r = await adv(h, run.id);
    expect(r.phase).toBe("opening");
    expect(r.pendingTx).toBeNull();
    expect(h.c.calls.open).toBe(0);
    slow = false;
    r = await adv(h, run.id);
    expect(r.phase).toBe("quoting");
    expect(h.c.calls.open).toBe(1);
  });

  it("keeps provider calls that outlive the step budget alive (after/waitUntil)", async () => {
    const kept: Promise<unknown>[] = [];
    const h = harness({ stepBudgetMs: 20 });
    (h.deps as { keepAlive?: (p: Promise<unknown>) => void }).keepAlive = (p) => kept.push(p);
    const orig = h.deps.callProvider;
    h.deps.callProvider = (id, path, body) => (id === "keystone-liquidity" && path === "/quote" ? new Promise(() => undefined) : orig(id, path, body));
    const svc = createLiveRunService(h.deps);
    const run = ((await svc.start("x")) as { run: LiveRun }).run;
    await svc.advance(run.id);
    await svc.advance(run.id);
    expect(kept).toHaveLength(1);
  });

  it("start() writes nothing and uses no quota if it lost the start lock", async () => {
    const h = harness();
    const realSetIfHolder = h.deps.kv.setIfHolder;
    h.deps.kv.setIfHolder = async (lock, t, k, v, ttl) => (lock === "stipend:live:start-lock:v1" ? false : realSetIfHolder(lock, t, k, v, ttl));
    expect(await h.svc.start("c")).toEqual({ kind: "busy" });
    expect(await h.svc.currentRun()).toBeNull();
    expect((await h.svc.quota("c")).usedToday).toBe(0);
  });

  it("advance on an unknown or finished run does no lease traffic", async () => {
    const h = harness();
    let acquires = 0;
    const acquire = h.deps.kv.acquire;
    h.deps.kv.acquire = async (k, t) => {
      acquires += 1;
      return acquire(k, t);
    };
    expect(await h.svc.advance("unknown1")).toEqual({ run: null, busy: false });
    expect(acquires).toBe(0);
  });

  it("caches chain time briefly and estimates a ≤5,000-block log window around the run's creation", async () => {
    let calls = 0;
    let now = 0;
    const read = cachedFor(3_000, async () => ++calls, () => now);
    expect(await read()).toBe(1);
    now = 2_000;
    expect(await read()).toBe(1);
    now = 3_500;
    expect(await read()).toBe(2);

    // 1 s blocks; created 2 hours ago → ≈ 7,200 blocks back.
    const w = openLogWindow({ latestBlock: 100_000n, latestTimestamp: 1_000_000, sampleBlock: 99_000n, sampleTimestamp: 999_000, createdAtSeconds: 1_000_000 - 7_200 });
    expect(w.toBlock - w.fromBlock + 1n).toBeLessThanOrEqual(OPEN_LOG_WINDOW_BLOCKS);
    expect(w.fromBlock).toBeLessThanOrEqual(92_800n);
    expect(w.toBlock).toBeGreaterThan(92_800n + 200n);
    const recent = openLogWindow({ latestBlock: 100_000n, latestTimestamp: 1_000_000, sampleBlock: 99_000n, sampleTimestamp: 999_000, createdAtSeconds: 999_900 });
    expect(recent.toBlock).toBe(100_000n);
  });
});

describe("live run: third review regressions", () => {
  it("an RFQ cancelled outside the run is reported as cancelled_on_chain, not insufficient quotes", async () => {
    const { outcomeOfCancel } = await import("../lib/server/live-run");
    expect(outcomeOfCancel("cancelled_on_chain")).toBe("cancelled_on_chain");
    expect(outcomeOfCancel("insufficient_quotes")).toBe("insufficient_quotes");
    expect(outcomeOfCancel("settle_window_expired")).toBe("settle_window_expired");
    expect(outcomeOfCancel("settle_refused:revert_payment_limit_reached")).toBe("settle_refused");
  });
});

describe("live run: sealed bids revealed after settlement", () => {
  // Meridian (the fake's winner) bids lowest here; the others' bids are distinct and higher.
  const BIDS = { "alphaflow-research": 2_310_000n, "meridian-onchain": 1_870_000n, "keystone-liquidity": 2_050_000n };
  const PRICE_TEXT = /"price"|2310000|1870000|2050000|sealedBids"\s*:\s*\{/;

  const req = (method: string, path: string, body?: unknown) =>
    new Request(`http://localhost${path}`, {
      method,
      headers: { "x-forwarded-for": "198.51.100.9", "content-type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  it("no price is stored or returned before settlement; after it, only quoted providers' bids and the lowest bidder", async () => {
    const h = harness({
      bidPrices: BIDS,
      // Keystone never quotes: it has no bid to reveal.
      quoteFail: { "keystone-liquidity": { status: 503, body: { error: "provider_unavailable" } } },
    });
    const started = await liveRunStartResponse(req("POST", "/api/procurement/live-run"), { deps: h.deps });
    const id = ((await started.clone().json()) as { run: LiveRun }).run.id;
    const before: string[] = [await started.text()];
    const seen = new Set<LiveRunPhase>();
    let writesBeforeSettlement = 0;
    for (let i = 0; i < 12; i++) {
      writesBeforeSettlement = h.writes.length;
      const res = await liveRunAdvanceResponse(req("POST", "/api/procurement/live-run/advance", { runId: id }), { deps: h.deps });
      const text = await res.text();
      const run = (JSON.parse(text) as { run: LiveRun }).run;
      seen.add(run.phase);
      if (run.phase === "delivering" || run.phase === "done") break;
      before.push(text);
      const byId = await liveRunByIdResponse(req("GET", `/x/${id}`), id, { deps: h.deps });
      before.push(await byId.text());
      const status = await liveRunStatusResponse(req("GET", "/api/procurement/live-run"), { deps: h.deps });
      before.push(await status.text());
      if (run.phase === "waiting") h.passTime(151);
    }
    expect([...seen]).toEqual(expect.arrayContaining(["quoting", "waiting", "settling"]));
    // Every response and every stored record before settlement: no bid, no price.
    const stored = h.writes.slice(0, writesBeforeSettlement).join("\n");
    expect(stored).toContain('"phase":"settling"');
    expect([...before].join("\n")).not.toMatch(PRICE_TEXT);
    expect(stored).not.toMatch(PRICE_TEXT);

    const r = await adv(h, id);
    expect(r.phase).toBe("done");
    // Every record ever written in a phase before settlement carries no bid.
    const records = h.writes.filter((w) => w.startsWith("{")).map((w) => JSON.parse(w) as LiveRun);
    const unsettledRecords = records.filter((x) => x.phase !== "delivering" && x.phase !== "done");
    expect(unsettledRecords.length).toBeGreaterThan(5);
    for (const x of unsettledRecords) expect(JSON.stringify(x)).not.toMatch(PRICE_TEXT);
    expect(r.sealedBids).toMatchObject({
      bids: [
        { providerId: "alphaflow-research", price: "2310000", quoted: true },
        { providerId: "meridian-onchain", price: "1870000", quoted: true },
      ],
      lowestBidder: "meridian-onchain",
    });
    expect(r.sealedBids!.bids.some((b) => b.providerId === "keystone-liquidity")).toBe(false);
    expect(r.deliveries.find((d) => d.status === "delivered")?.providerId).toBe(r.sealedBids!.lowestBidder);
    const byId = await liveRunByIdResponse(req("GET", `/x/${id}`), id, { deps: h.deps });
    expect(((await byId.json()) as { run: LiveRun }).run.sealedBids?.lowestBidder).toBe("meridian-onchain");
  });

  it("a cancelled run (never settled) reveals nothing", async () => {
    const h = harness({
      bidPrices: BIDS,
      quoteFail: {
        "alphaflow-research": { status: 503, body: { error: "x" } },
        "keystone-liquidity": { status: 503, body: { error: "x" } },
      },
    });
    const run = await startRun(h);
    let r = await adv(h, run.id);
    r = await adv(h, run.id);
    h.passTime(151);
    for (let i = 0; i < 4 && r.phase !== "cancelled"; i++) r = await adv(h, run.id);
    expect(r.phase).toBe("cancelled");
    expect(r.sealedBids ?? null).toBeNull();
    expect(h.writes.join("\n")).not.toMatch(PRICE_TEXT);
  });

  it("publicLiveRun strips bids from a record in every non-settled phase (defence in depth)", async () => {
    const h = harness({ bidPrices: BIDS });
    const base = await startRun(h);
    const bids = { bids: [{ providerId: "meridian-onchain", providerName: "M", price: "1870000", quoted: true as const }], lowestBidder: "meridian-onchain", revealedAt: "x" };
    const unsettled: LiveRunPhase[] = ["opening", "quoting", "waiting", "settling", "cancelling", "failed", "cancelled"];
    for (const phase of unsettled) {
      const shown = publicLiveRun({ ...base, phase, sealedBids: bids });
      const text = JSON.stringify({ run: shown });
      expect(text).not.toMatch(PRICE_TEXT);
      expect("sealedBids" in shown).toBe(false);
    }
    for (const phase of ["delivering", "done"] as const) {
      expect(publicLiveRun({ ...base, phase, sealedBids: bids }).sealedBids).toEqual(bids);
    }
    expect(publicLiveRun(null)).toBeNull();
  });

  it("a missing price key leaves the bids unrevealed and the run goes on", async () => {
    const h = harness();
    h.deps = { ...h.deps, bidPrices: () => { throw new Error("no key"); } } as LiveRunDeps;
    const svc = createLiveRunService(h.deps);
    const run = await startRun({ ...h, svc });
    let r = run;
    for (let i = 0; i < 8 && r.phase !== "done"; i++) {
      r = (await svc.advance(run.id)).run!;
      if (r.phase === "waiting") h.passTime(151);
    }
    expect(r.phase).toBe("done");
    expect(r.outcome).toBe("delivered");
    expect(r.sealedBids ?? null).toBeNull();
  });

  it("a run created before secret prices (no bidPricing) never gets bids revealed", async () => {
    const h = harness({ bidPrices: BIDS });
    const run = await startRun(h);
    // Simulate an older stored record: drop the pricing marker.
    const key = `stipend:live:run:v1:${run.id}`;
    const stored = JSON.parse((await h.deps.kv.get(key))!) as Record<string, unknown>;
    delete stored.bidPricing;
    await h.deps.kv.set(key, JSON.stringify(stored), 3600);
    let r = run;
    for (let i = 0; i < 8 && r.phase !== "done"; i++) {
      r = await adv(h, run.id);
      if (r.phase === "waiting") h.passTime(151);
    }
    expect(r.phase).toBe("done");
    expect(r.sealedBids ?? null).toBeNull();
  });

  it("publishes no bids if the price key changed after the run quoted (fingerprint mismatch)", async () => {
    let fp: string | null = "fp-1";
    const h = harness({ bidPrices: BIDS, fingerprint: () => fp });
    const run = await startRun(h);
    expect(run.bidKeyFingerprint).toBe("fp-1");
    let r = run;
    for (let i = 0; i < 8 && r.phase !== "done"; i++) {
      if (r.phase === "settling") fp = "fp-2"; // key rotated between quoting and settlement
      r = await adv(h, run.id);
      if (r.phase === "waiting") h.passTime(151);
    }
    expect(r.phase).toBe("done");
    expect(r.sealedBids ?? null).toBeNull();
    expect(r.bidsWithheld).toBe("key_changed");
    expect(r.outcome).toBe("delivered");
  });

  it("publishes no bids when the price key is unavailable at reveal or was at creation", async () => {
    for (const [atStart, atReveal] of [["fp-1", null], [null, "fp-1"]] as const) {
      let fp: string | null = atStart;
      const h = harness({ bidPrices: BIDS, fingerprint: () => fp });
      const run = await startRun(h);
      fp = atReveal;
      let r = run;
      for (let i = 0; i < 8 && r.phase !== "done"; i++) {
        r = await adv(h, run.id);
        if (r.phase === "waiting") h.passTime(151);
      }
      expect(r.sealedBids ?? null).toBeNull();
      expect(r.bidsWithheld).toBe("key_unavailable");
    }
  });

  it("lowestBidder ignores providers without a quote on chain", () => {
    expect(lowestBidder([])).toBeNull();
    expect(
      lowestBidder([
        { providerId: "a", price: "2000000", quoted: true },
        { providerId: "b", price: "1600000", quoted: false },
        { providerId: "c", price: "1700000", quoted: true },
      ]),
    ).toBe("c");
  });
});

describe("live run: total gas", () => {
  async function finish(h: ReturnType<typeof harness>): Promise<LiveRun> {
    const run = await startRun(h);
    let r = run;
    for (let i = 0; i < 8 && r.phase !== "done"; i++) {
      r = await adv(h, run.id);
      if (r.phase === "waiting") h.passTime(151);
    }
    expect(r.phase).toBe("done");
    return r;
  }

  it("reads every receipt once when the run finishes and never again", async () => {
    let reads = 0;
    const h = harness({
      gasUsed: async (hsh) => {
        reads += 1;
        return hsh === hash("open-1") ? 1_000_000n : hsh === hash("settle-1") ? 900_000n : 600_000n;
      },
    });
    const r = await finish(h);
    expect(r.gas).toMatchObject({ total: String(1_000_000 + 900_000 + 3 * 600_000) });
    expect(r.gas!.txs.map((t) => t.kind)).toEqual(["open", "quote", "quote", "quote", "settle"]);
    expect(r.gas!.txs.filter((t) => t.kind === "quote").map((t) => t.providerId)).toEqual(HOSTED_PROVIDERS.map((p) => p.id));
    expect(reads).toBe(5);
    const updatedAt = r.updatedAt;
    await adv(h, r.id);
    await adv(h, r.id);
    expect(reads).toBe(5);
    expect((await h.svc.loadRun(r.id))!.updatedAt).toBe(updatedAt);
  });

  it("tolerates RPC failure: gas stays null and is retried on later advances, at most MAX_GAS_ATTEMPTS times", async () => {
    let calls = 0;
    let failing = true;
    const h = harness({
      gasUsed: async () => {
        calls += 1;
        if (failing) throw new Error("rpc down");
        return 100_000n;
      },
    });
    const r = await finish(h);
    expect(r.gas ?? null).toBeNull();
    expect(r.gasAttempts).toBe(1);
    expect(r.error).toBeNull();
    const finishedAt = r.updatedAt;
    let again = await adv(h, r.id);
    expect(again.gasAttempts).toBe(2);
    expect(again.gas ?? null).toBeNull();
    expect(again.updatedAt).toBe(finishedAt); // the "took" time is not stretched by gas reads
    failing = true;
    again = await adv(h, r.id);
    expect(again.gasAttempts).toBe(MAX_GAS_ATTEMPTS);
    const before = calls;
    failing = false;
    again = await adv(h, r.id); // out of attempts: no more reads, no lease traffic
    expect(calls).toBe(before);
    expect(again.gas ?? null).toBeNull();
  });

  it("a later attempt succeeds after an RPC failure", async () => {
    let failing = true;
    const h = harness({
      gasUsed: async () => {
        if (failing) throw new Error("rpc down");
        return 200_000n;
      },
    });
    const r = await finish(h);
    failing = false;
    const again = await adv(h, r.id);
    expect(again.gas?.total).toBe("1000000");
    expect(again.gasAttempts).toBe(2);
  });

  it("is recorded for cancelled runs too (open, quotes, cancel), once", async () => {
    let reads = 0;
    const h = harness({
      gasUsed: async () => {
        reads += 1;
        return 1_000n;
      },
      quoteFail: {
        "alphaflow-research": { status: 503, body: { error: "x" } },
        "keystone-liquidity": { status: 503, body: { error: "x" } },
      },
    });
    const run = await startRun(h);
    let r = await adv(h, run.id);
    r = await adv(h, run.id);
    h.passTime(151);
    for (let i = 0; i < 4 && r.phase !== "cancelled"; i++) r = await adv(h, run.id);
    expect(r.phase).toBe("cancelled");
    expect(r.gas?.txs.map((t) => t.kind)).toEqual(["open", "quote", "cancel"]);
    expect(r.gas?.total).toBe("3000");
    expect(reads).toBe(3);
    await adv(h, run.id);
    expect(reads).toBe(3);
  });

  it("a cancelled run retries gas on later advances within the same bound", async () => {
    let failing = true;
    const h = harness({
      gasUsed: async () => {
        if (failing) throw new Error("rpc down");
        return 10n;
      },
      quoteFail: {
        "alphaflow-research": { status: 503, body: { error: "x" } },
        "keystone-liquidity": { status: 503, body: { error: "x" } },
      },
    });
    const run = await startRun(h);
    let r = await adv(h, run.id);
    r = await adv(h, run.id);
    h.passTime(151);
    for (let i = 0; i < 4 && r.phase !== "cancelled"; i++) r = await adv(h, run.id);
    expect(r.phase).toBe("cancelled");
    expect(r.gas ?? null).toBeNull();
    const finishedAt = r.updatedAt;
    failing = false;
    r = await adv(h, run.id);
    expect(r.gas?.total).toBe("30");
    expect(r.gasAttempts).toBe(2);
    expect(r.updatedAt).toBe(finishedAt);
  });

  it("failed runs record no gas", async () => {
    let reads = 0;
    const h = harness({
      gasUsed: async () => {
        reads += 1;
        return 1n;
      },
    });
    const run = await startRun(h);
    // Force a failed run: a reverted open receipt.
    const stored = JSON.parse((await h.deps.kv.get(`stipend:live:run:v1:${run.id}`))!) as LiveRun;
    await h.deps.kv.set(`stipend:live:run:v1:${run.id}`, JSON.stringify({ ...stored, phase: "failed" }), 3600);
    await adv(h, run.id);
    expect(reads).toBe(0);
  });
});

describe("live run: report signature can be verified from the run record", () => {
  it("stores the public signed message, and the browser check recovers the seller", async () => {
    const h = harness();
    const winnerKey = privateKeyToAccount(`0x${"77".repeat(32)}`);
    const nonce = hash("nonce");
    const archivedRecord = (rfqId: string): StoredDeliveryRecord => ({
      deliveryId: "d",
      chainId: 97,
      rfqAddress: ADDRESSES.rfq,
      rfqId,
      specHash: h.c.rfq.specHash,
      seller: winnerKey.address,
      payoutHandle: hash("payout"),
      settlementTxHash: null,
      report: { title: "Stablecoin flows", summary: "Synthetic summary.", findings: ["one", "two"] },
      reportHash: h.reportHash,
      deliveredAt: "x",
      verificationMode: "provider_fhe_verified",
      trustBoundary: "untrusted_supplier_data",
      promptInjectionSuspected: false,
      matchedSignals: [],
      htmlTagsEscapedNotice: false,
      attestation: { nonce, issuedAt: 1_900_000_000, expiresAt: 1_900_000_120, signature: "0x" as Hex },
    });
    let sig: Hex = "0x";
    const deps: LiveRunDeps = {
      ...h.deps,
      async findDelivery(rfqId) {
        const rec = archivedRecord(rfqId);
        const typed = buildFulfillTypedData({
          chainId: 97,
          rfqAddress: ADDRESSES.rfq,
          message: {
            rfqId: BigInt(rfqId),
            specHash: rec.specHash,
            seller: rec.seller,
            payoutHandle: rec.payoutHandle,
            settlementTxHash: zeroHash,
            reportHash: rec.reportHash,
            nonce,
            issuedAt: 1_900_000_000n,
            expiresAt: 1_900_000_120n,
          },
        });
        sig = await winnerKey.signTypedData(typed);
        return { ...rec, attestation: { ...rec.attestation, signature: sig } };
      },
    };
    // The fake's winning seller address is the hosted one; the archive record's seller must match the delivering seller.
    const svc = createLiveRunService({ ...deps, findDelivery: async (rfqId, seller) => ({ ...(await deps.findDelivery(rfqId, seller))!, seller }) });
    const run = await startRun({ ...h, svc });
    let r = run;
    for (let i = 0; i < 8 && r.phase !== "done"; i++) {
      r = (await svc.advance(run.id)).run!;
      if (r.phase === "waiting") h.passTime(151);
    }
    expect(r.report?.attestation).toMatchObject({ rfqId: "7", seller: WINNER.sellerAddress, settlementTxHash: zeroHash, nonce, reportHash: h.reportHash });
    // The stored message names the hosted seller, but another key signed a different message: explicit failure.
    const expected = { chainId: r.chainId, rfqAddress: r.rfqAddress, rfqId: r.rfqId!, specHash: r.specHash };
    expect(await verifyReportSignature(r.report!, expected)).toMatchObject({ ok: false, reason: "wrong_signer" });
    // Same record with the signer as the seller: passes.
    const asSigner = { ...r.report!, seller: winnerKey.address, attestation: { ...r.report!.attestation!, seller: winnerKey.address } };
    expect(await verifyReportSignature(asSigner, expected)).toEqual({ ok: true, signer: winnerKey.address });
    // The same valid signature does not pass for another run's RFQ.
    expect(await verifyReportSignature(asSigner, { ...expected, rfqId: "8" })).toMatchObject({ ok: false, reason: "wrong_rfq" });
  });
});
