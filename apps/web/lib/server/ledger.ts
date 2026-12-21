// The demo merchant's books: Payment events to the merchant (public, from the chain) and their amounts, decrypted
// here with the merchant's own key (token context). Server only. Decrypted amounts are never logged.
//
// The window covers about the last day. When it holds few payments (a quiet demo), a few pinned earlier receipts are
// added, so the page never looks empty.
//
// Cold starts are cheap because almost everything here is immutable:
// - ledger-seed.json (scripts/seed-ledger.mjs) holds the payments up to a finalized block, with their timestamps and the
//   amounts of the receipts this page shows; nothing before its last block is scanned or decrypted again;
// - later blocks are read in fixed 9,000-block chunks; a chunk well below the head is closed, and its logs (with block
//   timestamps) are kept in this process and in the shared data cache (persist.ts), so a cold instance reads them
//   instead of calling eth_getLogs; only the open chunk at the head is scanned on each request;
// - decrypted amounts are shared the same way (merchant.ts): the payment gate stores each receipt it decrypts, so the
//   ledger rarely needs a relayer call at all.
import "server-only";
import { parseEventLogs } from "viem";
import type { Hex, Log } from "viem";
import { deployment, stipendAbi, toBaseUnits } from "@stipend-protocol/sdk";
import { ADDRESSES } from "../config";
import { ITEM } from "../leak-lab/rules";
import { PRODUCTS } from "../products";
import { amountCache as amounts, getMerchant, recallAmounts } from "./merchant";
import { cachedForever } from "./persist";
import seedFile from "./ledger-seed.json";
import type { Ledger, LedgerEntry } from "../server-types";

/** How far back the ledger looks. Default ~200k blocks (about 25 h at 0.45 s per block). */
const WINDOW_BLOCKS = BigInt(process.env.LEDGER_WINDOW_BLOCKS || 200_000);
/** The public RPC refuses eth_getLogs ranges above 10k blocks. */
export const CHUNK = 9_000n;
/** Chunks read in parallel on a cold start (most come from the data cache). */
const CONCURRENCY = 8;
/** A chunk is closed (immutable, cached) once its last block is this far below the head: about 90 s, far past the
 *  chain's finality. */
export const FINAL_MARGIN = 200n;
/** Receipts shown, newest first. Also in scripts/seed-ledger.mjs. */
export const SHOWN = 12;
/** New receipts decrypted per request, in ONE relayer call (a few seconds, about the same for 1 or 16 handles). The
 *  rest are returned as pending and the page polls, so a cold load never approaches the function time limit. */
const DECRYPT_PER_REQUEST = 16;
/** How long a request waits for a relayer decryption before answering with the rows still pending. Short: a first
 *  answer with the rows matters more, and the page polls for the amounts. */
const WAIT_FOR_DECRYPT_MS = 1_000;
/** Below this many receipts in the window, the pinned earlier receipts are shown too. */
const PINNED_BELOW = 4;

/** Earlier payments to the demo merchant on the current deployment (v3), recorded on BscScan: the Leak Lab's recorded
 *  Stipend payment (4.00) and the end-to-end run against the production deployment (1.50 delivered, 8.00 refused).
 *  Also in scripts/seed-ledger.mjs; the seed holds them (test/ledger-seed.test.ts). */
export const PINNED_TXS: readonly Hex[] = [
  "0x423fcb6233aa9926905d258d13ce8c8dbef3962beda386108c63f508793ff31d",
  "0x43abca082cc87f0f45441bcdc6766698084e7d6bdf73a7c16371929180ea9b43",
  "0x59665fc77c9635ef58a40aec964f229ef94460cb78c9a07911ef3046caec980b",
];

export interface PaymentLog {
  id: bigint;
  invoiceId: Hex;
  transferred: Hex;
  txHash: Hex;
  blockNumber: bigint;
  logIndex: number;
}

/** A log as stored in the data cache (JSON) and in the seed. */
interface StoredLog {
  id: string;
  invoiceId: Hex;
  transferred: Hex;
  txHash: Hex;
  blockNumber: string;
  logIndex: number;
  timestamp: number;
}

/** scripts/seed-ledger.mjs's output. */
export interface LedgerSeed {
  chainId: number;
  stipend: string;
  payTo: string;
  fromBlock: string;
  toBlock: string;
  payments: { allowanceId: string; invoiceId: string; handle: string; txHash: string; blockNumber: string; logIndex: number; timestamp: number; amount?: string }[];
}

const state = globalThis as unknown as {
  __stipendBlockTimes?: Map<string, number>;
  __stipendChunks?: Map<string, PaymentLog[]>;
  __stipendOpenChunk?: { start: bigint; scannedTo: bigint; logs: PaymentLog[] };
  __stipendSeed?: { toBlock: bigint; logs: PaymentLog[] } | null;
  __stipendLedgerInflight?: Promise<{ ledger: Ledger; background: Promise<unknown> | undefined }>;
  __stipendLastLedger?: { at: number; ledger: Ledger };
  __stipendDecryptInflight?: Promise<{ ms: number | null; error: string | null }>;
};
const blockTimes = (state.__stipendBlockTimes ??= new Map());
/** Closed chunks read by this process, by first block. */
const chunks = (state.__stipendChunks ??= new Map());

const paymentEvent = stipendAbi.find((x) => x.type === "event" && x.name === "Payment")!;

/**
 * The seed's payments if it was made for this deployment and this merchant (else null: everything is read from the
 * chain). Loads its block timestamps and decrypted amounts into this process's caches.
 */
export function loadSeed(seed: LedgerSeed, payTo: string): { toBlock: bigint; logs: PaymentLog[] } | null {
  if (
    seed.chainId !== deployment.chainId ||
    seed.stipend.toLowerCase() !== deployment.stipend.toLowerCase() ||
    seed.payTo.toLowerCase() !== payTo.toLowerCase() ||
    BigInt(seed.fromBlock) > deployment.stipendDeployBlock
  ) {
    return null;
  }
  const logs = seed.payments.map((p): PaymentLog => {
    blockTimes.set(p.blockNumber, p.timestamp);
    if (p.amount !== undefined) amounts.set(p.handle.toLowerCase(), BigInt(p.amount));
    return { id: BigInt(p.allowanceId), invoiceId: p.invoiceId as Hex, transferred: p.handle as Hex, txHash: p.txHash as Hex, blockNumber: BigInt(p.blockNumber), logIndex: p.logIndex };
  });
  return { toBlock: BigInt(seed.toBlock), logs };
}

function seeded(payTo: string): { toBlock: bigint; logs: PaymentLog[] } | null {
  if (state.__stipendSeed === undefined) state.__stipendSeed = loadSeed(seedFile as LedgerSeed, payTo);
  return state.__stipendSeed;
}

/** The fixed chunks (aligned on `base`) that cover blocks `from`..`head`. A chunk ending FINAL_MARGIN or more below
 *  the head is closed; the others end at the head and are read live. */
export function chunkPlan(base: bigint, from: bigint, head: bigint): { start: bigint; end: bigint; closed: boolean }[] {
  if (from < base) from = base;
  if (from > head) return [];
  const out: { start: bigint; end: bigint; closed: boolean }[] = [];
  for (let k = (from - base) / CHUNK; base + k * CHUNK <= head; k++) {
    const start = base + k * CHUNK;
    const last = start + CHUNK - 1n;
    const closed = last + FINAL_MARGIN <= head;
    out.push({ start, end: closed || last < head ? last : head, closed });
  }
  return out;
}

/** Payment logs to the merchant in one range of at most CHUNK blocks (one eth_getLogs call). */
async function scan(from: bigint, to: bigint): Promise<PaymentLog[]> {
  const { logsClient, merchant } = getMerchant();
  const logs = (await logsClient.getLogs({
    address: ADDRESSES.stipend,
    event: paymentEvent as never,
    args: { merchant: merchant.payTo } as never,
    fromBlock: from,
    toBlock: to,
  })) as Log[];
  return parseEventLogs({ abi: stipendAbi, eventName: "Payment", logs }).map((l) => ({
    id: l.args.id,
    invoiceId: l.args.invoiceId,
    transferred: l.args.transferred,
    txHash: l.transactionHash,
    blockNumber: l.blockNumber,
    logIndex: l.logIndex,
  }));
}

async function blockTime(n: bigint): Promise<number | undefined> {
  const k = n.toString();
  if (!blockTimes.has(k)) {
    try {
      const b = await getMerchant().publicClient.getBlock({ blockNumber: n });
      blockTimes.set(k, Number(b.timestamp));
    } catch {
      // timestamp stays unknown
    }
  }
  return blockTimes.get(k);
}

/** A closed chunk: this process's copy, else the shared data cache, else the chain (then stored in both). */
async function closedChunk(start: bigint, end: bigint): Promise<PaymentLog[]> {
  const mem = chunks.get(start.toString());
  if (mem) return mem;
  const { merchant } = getMerchant();
  let logs: PaymentLog[];
  try {
    const stored = await cachedForever(
      ["ledger-chunk-v1", String(deployment.chainId), ADDRESSES.stipend.toLowerCase(), merchant.payTo.toLowerCase(), start.toString(), end.toString()],
      async (): Promise<StoredLog[]> => {
        const found = await scan(start, end);
        const times = await Promise.all(found.map((l) => blockTime(l.blockNumber)));
        if (times.some((t) => t === undefined)) throw new Error("block timestamp unavailable"); // store only complete chunks
        return found.map((l, i) => ({ ...l, id: l.id.toString(), blockNumber: l.blockNumber.toString(), timestamp: times[i]! }));
      },
    );
    logs = stored.map((l) => {
      blockTimes.set(l.blockNumber, l.timestamp);
      return { id: BigInt(l.id), invoiceId: l.invoiceId, transferred: l.transferred, txHash: l.txHash, blockNumber: BigInt(l.blockNumber), logIndex: l.logIndex };
    });
  } catch {
    logs = await scan(start, end); // not cached: tried again on the next request
    return logs;
  }
  chunks.set(start.toString(), logs);
  return logs;
}

/** The open chunk at the head, scanned incrementally by this process. */
async function openChunk(start: bigint, end: bigint): Promise<PaymentLog[]> {
  const o = state.__stipendOpenChunk;
  if (o && o.start === start) {
    if (end > o.scannedTo) {
      o.logs = [...o.logs, ...(await scan(o.scannedTo + 1n, end))];
      o.scannedTo = end;
    }
    return o.logs.filter((l) => l.blockNumber <= end);
  }
  const logs = await scan(start, end);
  state.__stipendOpenChunk = { start, scannedTo: end, logs };
  return logs;
}

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}

/** Payment logs in blocks `from`..`head`: the seed's, then the chunks after it. */
async function windowLogs(from: bigint, head: bigint): Promise<PaymentLog[]> {
  const { merchant } = getMerchant();
  const seed = seeded(merchant.payTo);
  const base = seed ? seed.toBlock + 1n : deployment.stipendDeployBlock;
  const plan = chunkPlan(base, from, head);
  const parts = await mapLimit(plan, CONCURRENCY, (c) => (c.closed ? closedChunk(c.start, c.end) : openChunk(c.start, c.end)));
  const seen = new Set<string>();
  const out: PaymentLog[] = [];
  for (const l of [...(seed?.logs ?? []), ...parts.flat()]) {
    const k = `${l.txHash.toLowerCase()}:${l.logIndex}`;
    if (l.blockNumber < from || l.blockNumber > head || seen.has(k)) continue;
    seen.add(k);
    out.push(l);
  }
  return out;
}

/** The pinned earlier payments: from the seed, else read once per process from their receipts. */
async function pinnedLogs(): Promise<PaymentLog[]> {
  const { publicClient, merchant } = getMerchant();
  const seed = seeded(merchant.payTo);
  const pinned = new Set(PINNED_TXS.map((h) => h.toLowerCase()));
  const fromSeed = (seed?.logs ?? []).filter((l) => pinned.has(l.txHash.toLowerCase()));
  const have = new Set(fromSeed.map((l) => l.txHash.toLowerCase()));
  const out = [...fromSeed];
  for (const hash of PINNED_TXS.filter((h) => !have.has(h.toLowerCase()))) {
    try {
      const r = await publicClient.getTransactionReceipt({ hash });
      for (const l of parseEventLogs({ abi: stipendAbi, eventName: "Payment", logs: r.logs })) {
        if (l.address.toLowerCase() !== ADDRESSES.stipend.toLowerCase() || l.args.merchant.toLowerCase() !== merchant.payTo.toLowerCase()) continue;
        out.push({ id: l.args.id, invoiceId: l.args.invoiceId, transferred: l.args.transferred, txHash: l.transactionHash, blockNumber: l.blockNumber, logIndex: l.logIndex });
      }
    } catch {
      // shown without it this time
    }
  }
  return out;
}

const newestFirst = (a: PaymentLog, b: PaymentLog) => (a.blockNumber === b.blockNumber ? b.logIndex - a.logIndex : a.blockNumber > b.blockNumber ? -1 : 1);

async function build(): Promise<{ ledger: Ledger; background: Promise<unknown> | undefined }> {
  const { merchant, fhe, publicClient } = getMerchant();
  const head = await publicClient.getBlockNumber({ cacheTime: 0 });
  const windowStart = head > WINDOW_BLOCKS ? head - WINDOW_BLOCKS : 0n;
  const from = windowStart > deployment.stipendDeployBlock ? windowStart : deployment.stipendDeployBlock;
  const [logs] = await Promise.all([windowLogs(from, head), blockTime(from)]);
  const newest = [...logs].sort(newestFirst).slice(0, SHOWN);
  const inWindow = new Set(logs.map((l) => l.txHash.toLowerCase()));
  const earlierLogs = newest.length < PINNED_BELOW ? (await pinnedLogs()).filter((l) => !inWindow.has(l.txHash.toLowerCase())) : [];
  const rows = [...newest, ...earlierLogs];

  // Amounts another instance already decrypted, and timestamps the seed and the chunks did not bring, in parallel.
  await Promise.all([
    recallAmounts(rows.filter((l) => !amounts.has(l.transferred.toLowerCase())).map((l) => l.transferred)),
    ...[...new Set(rows.map((l) => l.blockNumber))].map((n) => blockTime(n)),
  ]);

  const missing = rows.filter((l) => !amounts.has(l.transferred.toLowerCase())).slice(0, DECRYPT_PER_REQUEST);
  let decryptMs: number | null = null;
  let decryptError: string | null = null;
  let background: Promise<unknown> | undefined;
  if (missing.length > 0) {
    // One relayer call for all of them (shared by concurrent requests). A cold one takes 10-20 s: answer after
    // WAIT_FOR_DECRYPT_MS with the rows still "decrypting" and let the call finish in the background (the route keeps
    // the function alive with `after`); the page polls and gets the amounts from the caches.
    const call = sharedDecrypt((signal) =>
      fhe.decryptUint64(
        missing.map((l) => ({ handle: l.transferred, contractAddress: ADDRESSES.token })),
        { timeoutMs: DECRYPT_DEADLINE_MS, signal },
      ),
    );
    const done = await Promise.race([call, new Promise<undefined>((r) => setTimeout(r, WAIT_FOR_DECRYPT_MS))]);
    if (done) {
      decryptMs = done.ms;
      decryptError = done.error;
    } else {
      background = call;
    }
  }

  const prices = [...PRODUCTS.map((p) => ({ title: p.title, units: toBaseUnits(p.price) })), { title: `Leak Lab: ${ITEM.title}`, units: ITEM.listPrice }];
  let revenue = 0n;
  let refused = 0;
  const entry = (l: PaymentLog): LedgerEntry => {
    const v = amounts.get(l.transferred.toLowerCase());
    return {
      allowanceId: l.id.toString(),
      invoiceId: l.invoiceId,
      txHash: l.txHash,
      blockNumber: l.blockNumber.toString(),
      timestamp: blockTimes.get(l.blockNumber.toString()) ?? null,
      handle: l.transferred,
      amount: v === undefined ? null : v.toString(),
      status: v === undefined ? "unknown" : v === 0n ? "refused" : "paid",
      product: v === undefined || v === 0n ? null : (prices.find((p) => p.units === v)?.title ?? null),
    };
  };
  const entries = newest.map(entry);
  for (const e of entries) {
    if (e.amount === null) continue;
    revenue += BigInt(e.amount);
    if (e.status === "refused") refused++;
  }
  const earlier = [...earlierLogs].sort(newestFirst).map(entry);

  const ledger: Ledger = {
    payTo: merchant.payTo,
    fromBlock: from.toString(),
    toBlock: head.toString(),
    fromTimestamp: blockTimes.get(from.toString()) ?? null,
    totalPayments: logs.length,
    shown: entries.length,
    entries,
    earlier,
    revenue: revenue.toString(),
    refused,
    decryptMs,
    decryptError,
  };
  return { ledger, background };
}

/** Hard bound on one ledger decryption, background part included (the route's maxDuration is 60 s). */
export const DECRYPT_DEADLINE_MS = 45_000;

/**
 * The ledger's one relayer call, shared by concurrent requests (`state.__stipendDecryptInflight`). Settles by
 * `deadlineMs` whatever the relayer does: the attempt is aborted through its signal and the result is
 * `decryption_timeout`; the slot is then freed, so the next request starts a fresh call instead of waiting on a stuck one.
 */
export function sharedDecrypt(
  run: (signal: AbortSignal) => Promise<unknown>,
  deadlineMs: number = DECRYPT_DEADLINE_MS,
): Promise<{ ms: number | null; error: string | null }> {
  if (state.__stipendDecryptInflight) return state.__stipendDecryptInflight;
  const t0 = Date.now();
  const signal = AbortSignal.timeout(deadlineMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const attempt = run(signal)
    .then(() => ({ ms: Date.now() - t0, error: null as string | null }))
    .catch((e: unknown) => ({ ms: null, error: (e as { code?: string }).code ?? (e as Error).name ?? "decryption_failed" }));
  const late = new Promise<{ ms: null; error: string }>((resolve) => {
    timer = setTimeout(() => resolve({ ms: null, error: "decryption_timeout" }), deadlineMs);
  });
  const call = Promise.race([attempt, late]).finally(() => {
    clearTimeout(timer);
    state.__stipendDecryptInflight = undefined;
  });
  state.__stipendDecryptInflight = call;
  return call;
}

/** Concurrent requests share one scan. `background` is a decryption still running after the answer: the caller keeps
 *  the process alive until it settles (Next.js `after`). */
export function getLedger(): Promise<{ ledger: Ledger; background: Promise<unknown> | undefined }> {
  state.__stipendLedgerInflight ??= build()
    .then((r) => {
      state.__stipendLastLedger = { at: Date.now(), ledger: r.ledger };
      return r;
    })
    .finally(() => {
      state.__stipendLedgerInflight = undefined;
    });
  return state.__stipendLedgerInflight;
}

/** How old a complete ledger the page may reuse: page views are not rate limited like the API, so they must not each
 *  read the chain. The same age the edge cache allows the API's answer. */
const PAGE_REUSE_MS = 5_000;

/** For the page's server render: a complete ledger built less than PAGE_REUSE_MS ago, else a fresh build. */
export function getLedgerForPage(now = Date.now()): Promise<{ ledger: Ledger; background: Promise<unknown> | undefined }> {
  const last = state.__stipendLastLedger;
  const complete = last && [...last.ledger.entries, ...last.ledger.earlier].every((e) => e.amount !== null);
  if (last && complete && now - last.at < PAGE_REUSE_MS) return Promise.resolve({ ledger: last.ledger, background: undefined });
  return getLedger();
}
