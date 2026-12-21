/**
 * Vercel-compatible authenticated delivery storage for Stipend V4 (M-02).
 *
 * Deployment compatibility:
 * - Zero persistent local filesystem writes (safe inside stateless Vercel serverless functions).
 * - Automatically uses shared Upstash / Vercel KV REST storage ONLY when `KV_REST_API_URL` and `KV_REST_API_TOKEN`
 *   are explicitly configured in the deployment environment (supports separate devices and cold serverless instances).
 * - Defaults cleanly to an in-process `globalThis` memory store for local development, warm serverless instances,
 *   and isolated automated Playwright / Vitest runs with zero external infrastructure required.
 *
 * Concurrency & Privacy invariants:
 * - Atomic `putRecordIfAbsent` eliminates TOCTOU overwrite races (via `SET ... NX EX` on KV REST and atomic map
 *   check-and-set in memory) and repairs index membership on idempotent replay.
 * - Records are keyed strictly by `(chainId, rfqAddress, rfqId, seller)` so a malicious losing seller can NEVER
 *   overwrite or DoS the honest winning seller's fulfillment.
 * - Single-use EIP-712 nonces stay valid strictly past `expiresAt` (`NONCE_TTL_SECONDS = 420` + boundary `>=`).
 * - Never stores plaintext payout amounts, quotes, spending caps, or private keys.
 */
import "server-only";
import type { Address } from "viem";
import { deliveryRecordKey, deliveryRfqPrefix } from "../rfq/delivery-protocol";
import type { StoredDeliveryRecord } from "../rfq/delivery-protocol";

/** Strictly greater than MAX_DELIVERY_AUTH_TTL_SECONDS (300) + MAX_DELIVERY_CLOCK_SKEW_SECONDS (60) + 60s safety margin. */
export const NONCE_TTL_SECONDS = 420;

/**
 * Lifetime of a delivered report in shared KV. 120 days keeps reports from a December or January run retrievable through
 * the hackathon judging period. Re-filing the identical report (same hash) refreshes the lifetime.
 */
export const RECORD_TTL_SECONDS = 120 * 86_400;
const MAX_MEMORY_RECORDS = 1_000;
const MAX_MEMORY_NONCES = 10_000;

export type PutRecordIfAbsentResult =
  | { readonly outcome: "created"; readonly record: StoredDeliveryRecord }
  | { readonly outcome: "duplicate_same_hash"; readonly record: StoredDeliveryRecord }
  | { readonly outcome: "conflict"; readonly record: StoredDeliveryRecord };

export interface DeliveryStore {
  readonly backend: "memory" | "kv_rest";
  getRecord(chainId: number, rfqAddress: Address, rfqId: string, seller: Address): Promise<StoredDeliveryRecord | null>;
  /**
   * Atomically inserts `record` if absent for `(chainId, rfqAddress, rfqId, seller)`.
   * If already present, returns `"duplicate_same_hash"` when `reportHash` matches (and repairs index) or `"conflict"`.
   */
  putRecordIfAbsent(record: StoredDeliveryRecord): Promise<PutRecordIfAbsentResult>;
  listByRfq(chainId: number, rfqAddress: Address, rfqId: string): Promise<StoredDeliveryRecord[]>;
  /** Atomically consumes an EIP-712 replay-protection nonce. Returns `true` if fresh, `false` if already used. */
  consumeNonce(scope: string, nonce: string, ttlSeconds?: number, nowSeconds?: number): Promise<boolean>;
}

interface MemoryState {
  records: Map<string, StoredDeliveryRecord>;
  nonces: Map<string, number>;
}

export function createMemoryDeliveryStore(backing?: MemoryState): DeliveryStore {
  const state: MemoryState = backing ?? {
    records: new Map<string, StoredDeliveryRecord>(),
    nonces: new Map<string, number>(),
  };

  function pruneNonces(nowSeconds: number): void {
    if (state.nonces.size <= MAX_MEMORY_NONCES) return;
    for (const [k, exp] of state.nonces) {
      if (exp < nowSeconds) state.nonces.delete(k);
    }
    if (state.nonces.size > MAX_MEMORY_NONCES) {
      const drop = state.nonces.size - MAX_MEMORY_NONCES;
      let i = 0;
      for (const k of state.nonces.keys()) {
        state.nonces.delete(k);
        if (++i >= drop) break;
      }
    }
  }

  return {
    backend: "memory",

    async getRecord(chainId, rfqAddress, rfqId, seller) {
      const key = deliveryRecordKey(chainId, rfqAddress, rfqId, seller);
      return state.records.get(key) ?? null;
    },

    async putRecordIfAbsent(record) {
      const key = deliveryRecordKey(record.chainId, record.rfqAddress, record.rfqId, record.seller);
      const existing = state.records.get(key);
      if (existing) {
        if (existing.reportHash.toLowerCase() === record.reportHash.toLowerCase()) {
          return { outcome: "duplicate_same_hash", record: existing };
        }
        return { outcome: "conflict", record: existing };
      }
      state.records.set(key, record);
      if (state.records.size > MAX_MEMORY_RECORDS) {
        const oldest = state.records.keys().next().value;
        if (oldest !== undefined) state.records.delete(oldest);
      }
      return { outcome: "created", record };
    },

    async listByRfq(chainId, rfqAddress, rfqId) {
      const prefix = deliveryRfqPrefix(chainId, rfqAddress, rfqId);
      const out: StoredDeliveryRecord[] = [];
      for (const [k, v] of state.records) {
        if (k.startsWith(prefix)) out.push(v);
      }
      out.sort((a, b) => a.deliveredAt.localeCompare(b.deliveredAt));
      return out;
    },

    async consumeNonce(scope, nonce, ttlSeconds = NONCE_TTL_SECONDS, nowSeconds = Math.floor(Date.now() / 1000)) {
      const k = `${scope}:${nonce.toLowerCase()}`;
      const existingExp = state.nonces.get(k);
      // Inclusive `>=` guarantees zero boundary replay window at `nowSeconds === existingExp`!
      if (existingExp !== undefined && existingExp >= nowSeconds) return false;
      state.nonces.set(k, nowSeconds + ttlSeconds);
      pruneNonces(nowSeconds);
      return true;
    },
  };
}

function safeParseRecord(raw: string | null): StoredDeliveryRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as StoredDeliveryRecord;
    if (!parsed || typeof parsed !== "object" || typeof parsed.reportHash !== "string") return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Optional Upstash / Vercel KV REST adapter enabled only when `KV_REST_API_URL` + `KV_REST_API_TOKEN` exist.
 * Uses atomic `SET ... NX EX` and `/pipeline` for consistent index updates.
 */
export function createKvRestDeliveryStore(restUrl: string, restToken: string): DeliveryStore {
  const base = restUrl.replace(/\/+$/, "");

  async function kvCommand<T>(command: readonly (string | number)[]): Promise<T> {
    const res = await fetch(base, {
      method: "POST",
      headers: {
        authorization: `Bearer ${restToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(command),
      cache: "no-store",
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) throw new Error(`KV REST error (${res.status})`);
    const json = (await res.json()) as { result?: T; error?: string };
    if (json.error) throw new Error(`KV REST command error: ${json.error}`);
    return json.result as T;
  }

  async function kvPipeline(commands: readonly (readonly (string | number)[])[]): Promise<unknown[]> {
    const res = await fetch(`${base}/pipeline`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${restToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(commands),
      cache: "no-store",
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) throw new Error(`KV REST pipeline error (${res.status})`);
    const arr = (await res.json()) as Array<{ result?: unknown; error?: string }>;
    for (const item of arr) {
      if (item.error) throw new Error(`KV REST pipeline command error: ${item.error}`);
    }
    return arr.map((item) => item.result);
  }


  return {
    backend: "kv_rest",

    async getRecord(chainId, rfqAddress, rfqId, seller) {
      const k = `stipend:v4:delivery:${deliveryRecordKey(chainId, rfqAddress, rfqId, seller)}`;
      const raw = await kvCommand<string | null>(["GET", k]);
      return safeParseRecord(raw);
    },

    async putRecordIfAbsent(record) {
      const itemKey = `stipend:v4:delivery:${deliveryRecordKey(record.chainId, record.rfqAddress, record.rfqId, record.seller)}`;
      const indexKey = `stipend:v4:delivery-idx:${deliveryRfqPrefix(record.chainId, record.rfqAddress, record.rfqId)}`;
      // Atomic SET ... NX EX eliminates TOCTOU concurrent overwrite races!
      const setRes = await kvCommand<string | null>(["SET", itemKey, JSON.stringify(record), "NX", "EX", RECORD_TTL_SECONDS]);
      if (setRes === "OK") {
        await kvPipeline([
          ["SADD", indexKey, itemKey],
          ["EXPIRE", indexKey, RECORD_TTL_SECONDS],
        ]);
        return { outcome: "created", record };
      }
      const existing = safeParseRecord(await kvCommand<string | null>(["GET", itemKey]));
      if (!existing) {
        throw new Error("KV REST concurrent record disappeared or is corrupt");
      }
      if (existing.reportHash.toLowerCase() === record.reportHash.toLowerCase()) {
        // Repair index membership idempotently if an earlier SADD failed after SET succeeded, and refresh both lifetimes.
        await kvPipeline([
          ["EXPIRE", itemKey, RECORD_TTL_SECONDS],
          ["SADD", indexKey, itemKey],
          ["EXPIRE", indexKey, RECORD_TTL_SECONDS],
        ]);
        return { outcome: "duplicate_same_hash", record: existing };
      }
      return { outcome: "conflict", record: existing };
    },

    async listByRfq(chainId, rfqAddress, rfqId) {
      const indexKey = `stipend:v4:delivery-idx:${deliveryRfqPrefix(chainId, rfqAddress, rfqId)}`;
      const keys = (await kvCommand<string[] | null>(["SMEMBERS", indexKey])) ?? [];
      if (keys.length === 0) return [];
      const raws = (await kvPipeline(keys.map((k) => ["GET", k] as const))) as Array<string | null>;
      const out: StoredDeliveryRecord[] = [];
      for (const raw of raws) {
        const parsed = safeParseRecord(raw);
        if (parsed) out.push(parsed);
      }
      out.sort((a, b) => a.deliveredAt.localeCompare(b.deliveredAt));
      return out;
    },

    async consumeNonce(scope, nonce, ttlSeconds = NONCE_TTL_SECONDS) {
      const k = `stipend:v4:delivery-nonce:${scope}:${nonce.toLowerCase()}`;
      const res = await kvCommand<string | null>(["SET", k, "1", "NX", "EX", ttlSeconds]);
      return res === "OK";
    },
  };
}

const g = globalThis as unknown as {
  __stipendV4DeliveryMemory?: MemoryState;
  __stipendV4DeliveryStore?: DeliveryStore;
};

export function getDeliveryStore(): DeliveryStore {
  const kvUrl = process.env.KV_REST_API_URL?.trim();
  const kvToken = process.env.KV_REST_API_TOKEN?.trim();
  if (kvUrl && kvToken) {
    return createKvRestDeliveryStore(kvUrl, kvToken);
  }
  const mem = (g.__stipendV4DeliveryMemory ??= {
    records: new Map<string, StoredDeliveryRecord>(),
    nonces: new Map<string, number>(),
  });
  return (g.__stipendV4DeliveryStore ??= createMemoryDeliveryStore(mem));
}
