// The demo merchant's books: Payment events to the merchant (public, from the chain) and their amounts, decrypted
// here with the merchant's own key (token context). Server only. Decrypted amounts are kept in this process's memory
// (handle -> value; a handle never changes value) and are never logged.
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
/** New receipts decrypted per request (one relayer call, a few seconds). The rest are returned as pending and the page
 *  polls, so a cold load never approaches the function time limit. */
const DECRYPT_PER_REQUEST = 6;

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
  __stipendLedgerInflight?: Promise<Ledger>;
};
const blockTimes = (state.__stipendBlockTimes ??= new Map());

const paymentEvent = stipendAbi.find((x) => x.type === "event" && x.name === "Payment")!;

async function scanRange(from: bigint, to: bigint): Promise<PaymentLog[]> {
  const { publicClient, merchant } = getMerchant();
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

async function build(): Promise<Ledger> {
  const { merchant, fhe, publicClient } = getMerchant();
  const { from, to, logs } = await refreshLogs();
  const newest = [...logs].sort((a, b) => (a.blockNumber === b.blockNumber ? b.logIndex - a.logIndex : a.blockNumber > b.blockNumber ? -1 : 1)).slice(0, SHOWN);

  const missing = newest.filter((l) => !amounts.has(l.transferred.toLowerCase())).slice(0, DECRYPT_PER_REQUEST);
  let decryptMs: number | null = null;
  let decryptError: string | null = null;
  if (missing.length > 0) {
    const t0 = Date.now();
    try {
      // The merchant's FHE client caches what it decrypts (shared with the payment gates).
      await fhe.decryptUint64(
        missing.map((l) => ({ handle: l.transferred, contractAddress: ADDRESSES.token })),
        { timeoutMs: 25_000 },
      );
      decryptMs = Date.now() - t0;
    } catch (e) {
      decryptError = (e as { code?: string }).code ?? (e as Error).name ?? "decryption_failed";
    }
  }

  await Promise.all(
    [...new Set(newest.map((l) => l.blockNumber.toString()))]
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
  const entries: LedgerEntry[] = newest.map((l) => {
    const v = amounts.get(l.transferred.toLowerCase());
    if (v !== undefined) {
      revenue += v;
      if (v === 0n) refused++;
    }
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
  });

  return {
    payTo: merchant.payTo,
    fromBlock: from.toString(),
    toBlock: to.toString(),
    totalPayments: logs.length,
    shown: entries.length,
    entries,
    revenue: revenue.toString(),
    refused,
    decryptMs,
    decryptError,
  };
}

/** Concurrent requests share one scan and one decryption. */
export function getLedger(): Promise<Ledger> {
  state.__stipendLedgerInflight ??= build().finally(() => {
    state.__stipendLedgerInflight = undefined;
  });
  return state.__stipendLedgerInflight;
}
