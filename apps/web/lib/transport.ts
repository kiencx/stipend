// Chain-97 transports. Reads and sends go to RPC_URL first and fall back to other public RPCs when it fails (viem
// `fallback`); eth_getLogs scans use `logsTransport`, which has a fallback of its own.
import { fallback, hexToBigInt, http, keccak256, numberToHex } from "viem";
import type { Hex, Transport } from "viem";
import { LOGS_FALLBACK_URL, RPC_FALLBACK_URLS, RPC_URL } from "./endpoints";

const opts = { retryCount: 2, timeout: 30_000 } as const;

/** The node already has this exact signed transaction (it accepted an earlier send that then timed out for us). */
const ALREADY_KNOWN = /already known|already imported|already exists|known transaction/i;
/** Its nonce is used: by this very transaction if it was already mined or pooled, or by another one. */
const NONCE_TOO_LOW = /nonce too low/i;

function errorText(e: unknown): string {
  const x = e as { details?: unknown; shortMessage?: unknown; message?: unknown };
  return [x?.details, x?.shortMessage, x?.message].filter((v) => typeof v === "string").join(" ");
}

/**
 * Makes `eth_sendRawTransaction` idempotent. A transaction signed with a local key (demo agent, Leak Lab throwaway keys)
 * has a hash known before it is sent: keccak256 of the raw bytes. When a send is retried (viem's retry, or the fallback
 * to another RPC) after the first node accepted it but the answer was lost, the next node answers "already known", or
 * "nonce too low" once it is mined. That is not a failure: return the hash (for "nonce too low" only if the chain knows
 * that exact transaction) and let the caller wait for the receipt as usual. Other methods pass through untouched.
 */
export function idempotentSends(inner: Transport): Transport {
  return ((config: Parameters<Transport>[0]) => {
    const t = inner(config);
    return {
      ...t,
      async request(args: { method: string; params?: unknown }) {
        try {
          return await t.request(args as never);
        } catch (e) {
          if (args.method !== "eth_sendRawTransaction") throw e;
          const raw = (args.params as readonly unknown[] | undefined)?.[0];
          if (typeof raw !== "string" || !raw.startsWith("0x")) throw e;
          const hash = keccak256(raw as Hex);
          const text = errorText(e);
          if (ALREADY_KNOWN.test(text)) return hash;
          if (NONCE_TOO_LOW.test(text)) {
            const known = await t.request({ method: "eth_getTransactionByHash", params: [hash] } as never).catch(() => null);
            if (known) return hash;
          }
          throw e;
        }
      },
    };
  }) as Transport;
}

/** `primary` (default RPC_URL) first, then the public fallbacks. Raw sends are idempotent on each of them. */
export function chainTransport(primary: string = RPC_URL): Transport {
  const urls = [primary, ...RPC_FALLBACK_URLS.filter((u) => u !== primary)];
  return fallback(
    urls.map((u) => idempotentSends(http(u, opts))),
    { rank: false, retryCount: 1 },
  );
}

/** The fallback for logs refuses ranges above 5,000 blocks. */
const LOGS_FALLBACK_RANGE = 5_000n;

/** Splits an eth_getLogs over a wide block range into calls of at most `max` blocks and joins the answers in order. */
export function splitLogRanges(inner: Transport, max: bigint): Transport {
  return ((config: Parameters<Transport>[0]) => {
    const t = inner(config);
    return {
      ...t,
      async request(args: { method: string; params?: unknown }) {
        const filter = (args.params as readonly { fromBlock?: Hex; toBlock?: Hex }[] | undefined)?.[0];
        const numeric = [filter?.fromBlock, filter?.toBlock].every((b) => b?.startsWith("0x"));
        if (args.method !== "eth_getLogs" || !numeric) return t.request(args as never);
        const to = hexToBigInt(filter!.toBlock!);
        const logs: unknown[] = [];
        for (let a = hexToBigInt(filter!.fromBlock!); a <= to; a += max) {
          const b = a + max - 1n < to ? a + max - 1n : to;
          logs.push(...((await t.request({ method: args.method, params: [{ ...filter, fromBlock: numberToHex(a), toBlock: numberToHex(b) }] } as never)) as unknown[]));
        }
        return logs;
      },
    };
  }) as Transport;
}

/** For eth_getLogs over ranges of up to 9,000 blocks: `primary`, then the logs fallback in smaller pieces, then `primary` once
 *  more (it is a pool: another of its nodes may still have the range, and viem does not retry "pruned history" itself). */
export function logsTransport(primary: string = RPC_URL, backup: string = LOGS_FALLBACK_URL): Transport {
  const retry = { retryCount: 2, retryDelay: 400, timeout: 30_000 } as const;
  return fallback([http(primary, retry), splitLogRanges(http(backup, retry), LOGS_FALLBACK_RANGE), http(primary, retry)], { rank: false, retryCount: 0, shouldThrow: () => false });
}
