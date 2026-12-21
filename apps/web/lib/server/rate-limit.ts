// A small fixed-window rate limit per client IP, in this server instance's memory. On a serverless platform each
// instance counts separately, so it is a first line only; the platform's firewall rule (docs/deploy-vercel.md) is the
// real limit.
import "server-only";

/** What a rate-limited client is told (the same words as the web app shows for the platform firewall's 403). */
export const RATE_LIMITED_MESSAGE = "Too many requests from your network to this demo in the last minute. Wait a minute and try again.";

/** Requests per minute per IP and instance, by route. The platform firewall (docs/deploy-vercel.md) allows 30 per
 *  minute per IP across all of /api/. */
export const LIMITS = {
  /** /api/merchant/[product]: one purchase takes 2 to 4 (the 402, the paid request, a retry or two before finality). */
  merchant: 30,
  /** /api/merchant/ledger: the merchant page polls with backoff. */
  ledger: 30,
  /** /api/merchant/catalog. */
  catalog: 30,
  /** /api/leak-lab/seller: a live run uses 2, "Ask the bot now" uses 2. */
  seller: 12,
  /** /api/leak-lab/item. */
  item: 40,
  /** /api/procurement/delivery and /api/procurement/delivery/retrieve. */
  procurementDelivery: 30,
  /** /api/procurement/live-run*: a watching page polls `advance` every 4 s (15 per minute) plus a status read. */
  liveRun: 30,
} as const;

/** The ledger is the same for every visitor: the CDN may serve it for 5 s, and a stale copy for 5 s more while it
 *  refreshes (a new purchase shows within about 10 s). */
export const LEDGER_CACHE_CONTROL = "public, s-maxage=5, stale-while-revalidate=5";

const windows = new Map<string, { start: number; count: number }>();

export function clientIp(request: Request): string {
  const fwd = request.headers.get("x-forwarded-for");
  return (fwd?.split(",")[0]?.trim() || request.headers.get("x-real-ip") || "local").slice(0, 64);
}

/** True when the request is allowed. `limit` requests per `windowMs` per key. */
export function allow(key: string, limit: number, windowMs: number, now = Date.now()): boolean {
  const w = windows.get(key);
  if (!w || now - w.start >= windowMs) {
    windows.set(key, { start: now, count: 1 });
    if (windows.size > 5_000) {
      for (const [k, v] of windows) if (now - v.start >= windowMs) windows.delete(k);
    }
    return true;
  }
  w.count++;
  return w.count <= limit;
}
