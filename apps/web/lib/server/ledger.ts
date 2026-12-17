// The demo merchant's books: Payment events to the merchant (public, from the chain) and their amounts, decrypted
// here with the merchant's own key (token context). Server only. Decrypted amounts are kept in this process's memory
// (handle -> value; a handle never changes value) and are never logged.
//
// The window covers about the last day. When it holds few payments (a quiet demo), a few pinned earlier receipts are
// added, read from their transactions and decrypted the same way, so the page never looks empty.
import "server-only";
import { parseEventLogs } from "viem";
import type { Hex, Log } from "viem";
import { deployment, stipendAbi, toBaseUnits } from "@stipend/sdk";
import { ADDRESSES } from "../config";
import { ITEM } from "../leak-lab/rules";
import { PRODUCTS } from "../products";
import { amountCache as amounts, getMerchant } from "./merchant";
import type { Ledger, LedgerEntry } from "../server-types";

/** How far back the ledger looks. Default ~200k blocks (about 25 h at 0.45 s per block). */
const WINDOW_BLOCKS = BigInt(process.env.LEDGER_WINDOW_BLOCKS || 200_000);
/** The public RPC refuses eth_getLogs ranges above 10k blocks. */
const CHUNK = 9_000n;
const CONCURRENCY = 4;
/** Receipts shown, newest first. */
const SHOWN = 12;
/** New receipts decrypted per request, in ONE relayer call (a few seconds, about the same for 1 or 16 handles). The
 *  rest are returned as pending and the page polls, so a cold load never approaches the function time limit. */
const DECRYPT_PER_REQUEST = 16;
/** How long a request waits for a cold decryption before answering with the rows still pending. */
const WAIT_FOR_DECRYPT_MS = 2_500;
/** Below this many receipts in the window, the pinned earlier receipts are shown too. */
const PINNED_BELOW = 4;

/** Earlier payments to the demo merchant, recorded on BscScan: the Leak Lab's recorded Stipend payment (4.00) and the
 *  end-to-end run against the production deployment (1.50 delivered, 8.00 refused). */
export const PINNED_TXS: readonly Hex[] = [
  "0x9aa14e8fb800ff9e824d061bc06164528371dba07b5f4b8438f083d1bbc77ebc",
  "0xa92b4d3c89274c3656dcc34785f6fe021300983b7d5b4ba5f5f633ab8eccc750",
  "0x768512ce9ed338ba464b9875ee90978b2e907d62e67b6e1c0be9229425d5bfd7",
];

interface PaymentLog {
  id: bigint;
  invoiceId: Hex;
  transferred: Hex;
  txHash: Hex;
  blockNumber: bigint;
  logIndex: number;
}

const state = globalThis as unknown as {
  __stipendLedger?: { scannedTo: bigint; from: bigint; logs: PaymentLog[] };
  __stipendBlockTimes?: Map<string, number>;
  __stipendLedgerInflight?: Promise<{ ledger: Ledger; background: Promise<unknown> | undefined }>;
  __stipendPinned?: PaymentLog[];
  __stipendDecryptInflight?: Promise<{ ms: number | null; error: string | null }>;
};
const blockTimes = (state.__stipendBlockTimes ??= new Map());

const paymentEvent = stipendAbi.find((x) => x.type === "event" && x.name === "Payment")!;

async function scanRange(from: bigint, to: bigint): Promise<PaymentLog[]> {
  const { logsClient: publicClient, merchant } = getMerchant();
  const ranges: [bigint, bigint][] = [];
  for (let a = from; a <= to; a += CHUNK) ranges.push([a, a + CHUNK - 1n > to ? to : a + CHUNK - 1n]);
  const out: PaymentLog[] = [];
  for (let i = 0; i < ranges.length; i += CONCURRENCY) {
    const batch = await Promise.all(
      ranges.slice(i, i + CONCURRENCY).map(([a, b]) =>
        publicClient.getLogs({
          address: ADDRESSES.stipend,
          event: paymentEvent as never,
          args: { merchant: merchant.payTo } as never,
          fromBlock: a,
          toBlock: b,
        }) as Promise<Log[]>,
      ),
    );
    for (const logs of batch) {
      for (const l of parseEventLogs({ abi: stipendAbi, eventName: "Payment", logs })) {
        out.push({
          id: l.args.id,
          invoiceId: l.args.invoiceId,
          transferred: l.args.transferred,
          txHash: l.transactionHash,
          blockNumber: l.blockNumber,
          logIndex: l.logIndex,
        });
      }
    }
  }
  return out;
}

async function refreshLogs(): Promise<{ from: bigint; to: bigint; logs: PaymentLog[] }> {
  const { publicClient } = getMerchant();
  const head = await publicClient.getBlockNumber({ cacheTime: 0 });
  const windowStart = head > WINDOW_BLOCKS ? head - WINDOW_BLOCKS : 0n;
  const deployBlock = deployment.stipendDeployBlock;
  const from = windowStart > deployBlock ? windowStart : deployBlock;
  const prev = state.__stipendLedger;
  let logs: PaymentLog[];
  if (prev && prev.scannedTo >= from) {
    logs = [...prev.logs.filter((l) => l.blockNumber >= from), ...(head > prev.scannedTo ? await scanRange(prev.scannedTo + 1n, head) : [])];
  } else {
    logs = await scanRange(from, head);
  }
  state.__stipendLedger = { scannedTo: head, from, logs };
  return { from, to: head, logs };
}

/** The pinned earlier payments (read once per process from their receipts). */
async function pinnedLogs(): Promise<PaymentLog[]> {
  if (state.__stipendPinned) return state.__stipendPinned;
  const { publicClient, merchant } = getMerchant();
  const out: PaymentLog[] = [];
  for (const hash of PINNED_TXS) {
    try {
      const r = await publicClient.getTransactionReceipt({ hash });
      for (const l of parseEventLogs({ abi: stipendAbi, eventName: "Payment", logs: r.logs })) {
        if (l.address.toLowerCase() !== ADDRESSES.stipend.toLowerCase() || l.args.merchant.toLowerCase() !== merchant.payTo.toLowerCase()) continue;
        out.push({ id: l.args.id, invoiceId: l.args.invoiceId, transferred: l.args.transferred, txHash: l.transactionHash, blockNumber: l.blockNumber, logIndex: l.logIndex });
      }
    } catch {
      return out; // not cached: tried again on the next request
    }
  }
  state.__stipendPinned = out;
  return out;
}

async function build(): Promise<{ ledger: Ledger; background: Promise<unknown> | undefined }> {
  const { merchant, fhe, publicClient } = getMerchant();
  const { from, to, logs } = await refreshLogs();
  const newest = [...logs].sort((a, b) => (a.blockNumber === b.blockNumber ? b.logIndex - a.logIndex : a.blockNumber > b.blockNumber ? -1 : 1)).slice(0, SHOWN);
  const inWindow = new Set(logs.map((l) => l.txHash.toLowerCase()));
  const earlierLogs = newest.length < PINNED_BELOW ? (await pinnedLogs()).filter((l) => !inWindow.has(l.txHash.toLowerCase())) : [];

  const missing = [...newest, ...earlierLogs].filter((l) => !amounts.has(l.transferred.toLowerCase())).slice(0, DECRYPT_PER_REQUEST);
  let decryptMs: number | null = null;
  let decryptError: string | null = null;
  let background: Promise<unknown> | undefined;
  if (missing.length > 0) {
    // One relayer call for all of them (shared by concurrent requests). A cold one takes 10-20 s: answer after
    // WAIT_FOR_DECRYPT_MS with the rows still "decrypting" and let the call finish in the background (the route keeps
    // the function alive with `after`); the page polls and gets the amounts from this process's cache.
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

  await Promise.all(
    [...new Set([...newest, ...earlierLogs].map((l) => l.blockNumber.toString()).concat(from.toString()))]
      .filter((n) => !blockTimes.has(n))
      .map(async (n) => {
        try {
          const b = await publicClient.getBlock({ blockNumber: BigInt(n) });
          blockTimes.set(n, Number(b.timestamp));
        } catch {
          // timestamp stays unknown
        }
      }),
  );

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
  const earlier = [...earlierLogs].sort((a, b) => (a.blockNumber === b.blockNumber ? b.logIndex - a.logIndex : a.blockNumber > b.blockNumber ? -1 : 1)).map(entry);

  const ledger: Ledger = {
    payTo: merchant.payTo,
    fromBlock: from.toString(),
    toBlock: to.toString(),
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
  state.__stipendLedgerInflight ??= build().finally(() => {
    state.__stipendLedgerInflight = undefined;
  });
  return state.__stipendLedgerInflight;
}
