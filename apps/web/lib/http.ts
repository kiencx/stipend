// Client-side handling of this site's own API answers. The deployment's firewall answers 403 to an IP that sent too
// many /api/ requests in a minute (docs/deploy-vercel.md); the routes' own limiters answer 429. Neither is a failure of
// the demo: say so plainly. Pure helpers (unit tested in test/http.test.ts).

export const RATE_LIMITED_MESSAGE = "Too many requests from your network to this demo in the last minute. Wait a minute and try again.";

/** 429 from a route's limiter, or 403 from the platform firewall (no route of this app answers 403 otherwise). */
export function isRateLimited(status: number): boolean {
  return status === 429 || status === 403;
}

/** A user-facing message for a failed call to one of this site's API routes. */
export function apiErrorMessage(what: string, status: number, body?: { message?: unknown; error?: unknown }): string {
  if (isRateLimited(status)) return RATE_LIMITED_MESSAGE;
  if (status === 503) return "The demo merchant is not configured on this deployment.";
  const msg = typeof body?.message === "string" ? body.message.trim() : "";
  if (msg) return msg.replace(/[!.]*$/, ".");
  return `${what} is not available right now (HTTP ${status}). Try again in a moment.`;
}

/** Delay before the next poll of the merchant ledger. While receipts are still being decrypted (a cold decryption
 *  takes 10-20 s on the server): 3, 4, 6, 10 and 20 s, then the idle rate. Idle: every 30 s, so a new purchase shows
 *  up within about 40 s with the edge cache. One visitor sends at most 6 ledger requests in its first minute and 2 per
 *  minute after that, well under the firewall's 30 requests per minute. */
export const LEDGER_PENDING_DELAYS: readonly number[] = [3_000, 4_000, 6_000, 10_000, 20_000];
export const LEDGER_IDLE_DELAY = 30_000;
export function ledgerPollDelay(pendingPolls: number, hasPending: boolean): number {
  if (!hasPending) return LEDGER_IDLE_DELAY;
  return LEDGER_PENDING_DELAYS[pendingPolls] ?? LEDGER_IDLE_DELAY;
}
