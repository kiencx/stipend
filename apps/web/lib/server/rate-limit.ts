// A small fixed-window rate limit per client IP, in this server instance's memory. On a serverless platform each
// instance counts separately, so it is a first line only; the platform's firewall rule (docs/deploy-vercel.md) is the
// real limit.
import "server-only";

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
