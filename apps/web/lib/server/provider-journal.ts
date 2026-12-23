/**
 * Durable quote journal for the hosted demo providers (serverless functions have no persistent disk).
 *
 * One journal per (chainId, rfqAddress, seller) in Upstash / Vercel KV REST, guarded by a lease per seller wallet
 * (shared by all RFQ contracts, since one wallet has one nonce sequence):
 * - `acquire` takes the lease with `SET lock token NX PX ttl` and reads the journal under it. A second request for the
 *   same seller while the lease is held gets `null` (the route answers 409 provider_busy; the agent retries).
 * - `save` writes the journal only while this lease is still the holder (one Lua script: compare, then SET), so a
 *   function that outlived its lease can never overwrite a newer journal. A lost lease fails closed.
 * - `release` deletes the lease only if it is still ours.
 * The lease TTL is longer than the route's `maxDuration`, so the platform stops a function before its lease can
 * expire; a function killed mid-quote leaves a write-ahead `pending`/`unknown` entry that the next request reconciles
 * from chain (receipt recovery) before it signs anything.
 *
 * The journal holds public quote metadata only (tx hash, block, ciphertext handle, revision); never a price or a key.
 */
import "server-only";
import { randomBytes } from "node:crypto";
import type { Address } from "viem";
import type { ProviderJournalStore } from "@stipend-protocol/mcp/providers";

/** Longer than the quote route's maxDuration (60 s). */
export const PROVIDER_LEASE_MS = 120_000;

export interface ProviderJournalLease {
  readonly store: ProviderJournalStore;
  release(): Promise<void>;
}

export interface ProviderJournalBackend {
  readonly backend: "kv_rest" | "memory";
  /** Takes this seller's lease and loads its journal, or `null` when another request holds the lease. */
  acquire(chainId: number, rfqAddress: Address, seller: Address): Promise<ProviderJournalLease | null>;
}

export class ProviderJournalUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderJournalUnavailableError";
  }
}

function keys(chainId: number, rfqAddress: Address, seller: Address) {
  const id = `${chainId}:${rfqAddress.toLowerCase()}:${seller.toLowerCase()}`;
  // The lease covers the seller WALLET on every RFQ contract: quotes for two contracts at once would race for one nonce.
  return { lock: `stipend:provider:lease:v2:${chainId}:${seller.toLowerCase()}`, journal: `stipend:provider:journal:v1:${id}` };
}

const SAVE_IF_HOLDER = "if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('SET', KEYS[2], ARGV[2]) return 1 end return 0";
const RELEASE_IF_HOLDER = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0";

export function createKvProviderJournal(restUrl: string, restToken: string, fetchImpl: typeof fetch = fetch): ProviderJournalBackend {
  const base = restUrl.replace(/\/+$/, "");
  async function kv<T>(command: readonly (string | number)[]): Promise<T> {
    let res: Response;
    try {
      res = await fetchImpl(base, {
        method: "POST",
        headers: { authorization: `Bearer ${restToken}`, "content-type": "application/json" },
        body: JSON.stringify(command),
        cache: "no-store",
        signal: AbortSignal.timeout(8_000),
      });
    } catch {
      throw new ProviderJournalUnavailableError("Provider journal storage is unreachable.");
    }
    if (!res.ok) throw new ProviderJournalUnavailableError(`Provider journal storage error (${res.status}).`);
    const json = (await res.json()) as { result?: T; error?: string };
    if (json.error) throw new ProviderJournalUnavailableError("Provider journal storage command failed.");
    return json.result as T;
  }

  return {
    backend: "kv_rest",
    async acquire(chainId, rfqAddress, seller) {
      const k = keys(chainId, rfqAddress, seller);
      const token = randomBytes(16).toString("hex");
      const ok = await kv<string | null>(["SET", k.lock, token, "NX", "PX", PROVIDER_LEASE_MS]);
      if (ok !== "OK") return null;
      let snapshot: string | null;
      try {
        snapshot = await kv<string | null>(["GET", k.journal]);
      } catch (e) {
        await kv(["EVAL", RELEASE_IF_HOLDER, 1, k.lock, token]).catch(() => undefined);
        throw e;
      }
      return {
        store: {
          snapshot: typeof snapshot === "string" ? snapshot : null,
          async save(serialized) {
            const written = await kv<number>(["EVAL", SAVE_IF_HOLDER, 2, k.lock, k.journal, token, serialized]);
            if (written !== 1) throw new ProviderJournalUnavailableError("Provider journal lease was lost; refusing to write.");
          },
        },
        // Retried once; a lease that still cannot be released expires after PROVIDER_LEASE_MS (quotes for this seller
        // answer provider_busy until then, which the agent retries).
        async release() {
          const once = () => kv(["EVAL", RELEASE_IF_HOLDER, 1, k.lock, token]);
          await once().catch(() => once().catch(() => undefined));
        },
      };
    },
  };
}

/** In-process journal for local development and tests only (one process; not durable across restarts). */
export function createMemoryProviderJournal(): ProviderJournalBackend {
  const journals = new Map<string, string>();
  const leases = new Map<string, string>();
  return {
    backend: "memory",
    async acquire(chainId, rfqAddress, seller) {
      const k = keys(chainId, rfqAddress, seller);
      if (leases.has(k.lock)) return null;
      const token = randomBytes(16).toString("hex");
      leases.set(k.lock, token);
      return {
        store: {
          snapshot: journals.get(k.journal) ?? null,
          async save(serialized) {
            if (leases.get(k.lock) !== token) throw new ProviderJournalUnavailableError("Provider journal lease was lost; refusing to write.");
            journals.set(k.journal, serialized);
          },
        },
        async release() {
          if (leases.get(k.lock) === token) leases.delete(k.lock);
        },
      };
    },
  };
}

const g = globalThis as unknown as { __stipendProviderJournal?: ProviderJournalBackend };

/**
 * KV when `KV_REST_API_URL` and `KV_REST_API_TOKEN` are set. Without them, the memory journal only outside production:
 * a production deployment without KV fails closed (quotes are refused) rather than lose idempotency across instances.
 */
export function getProviderJournal(): ProviderJournalBackend {
  if (g.__stipendProviderJournal) return g.__stipendProviderJournal;
  const url = process.env.KV_REST_API_URL?.trim();
  const token = process.env.KV_REST_API_TOKEN?.trim();
  if (url && token) {
    g.__stipendProviderJournal = createKvProviderJournal(url, token);
  } else if (process.env.VERCEL_ENV === "production" || process.env.NODE_ENV === "production") {
    throw new ProviderJournalUnavailableError("Provider journal storage (KV) is not configured.");
  } else {
    g.__stipendProviderJournal = createMemoryProviderJournal();
  }
  return g.__stipendProviderJournal;
}
