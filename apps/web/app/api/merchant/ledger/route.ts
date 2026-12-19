// The demo merchant's books, decrypted on this server with the merchant's key (see lib/server/ledger.ts). In a real
// deployment this endpoint sits behind the merchant's login; the demo opens it so judges can see the merchant's side.
// Public and the same for everyone: cached at the edge for a few seconds, and rate limited per IP.
import { after } from "next/server";
import { getLedger } from "@/lib/server/ledger";
import { MerchantUnavailableError } from "@/lib/server/merchant";
import { allow, clientIp, LEDGER_CACHE_CONTROL, LIMITS, RATE_LIMITED_MESSAGE } from "@/lib/server/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const noStore = { "cache-control": "no-store" };
/** Requests this instance has served: the first one reports the instance's start-up time in Server-Timing. */
let served = 0;

export async function GET(request: Request) {
  if (!allow(`ledger:${clientIp(request)}`, LIMITS.ledger, 60_000)) {
    return Response.json({ error: "rate_limited", message: RATE_LIMITED_MESSAGE }, { status: 429, headers: { ...noStore, "retry-after": "60" } });
  }
  try {
    const boot = served++ === 0 ? `, boot;desc="cold start";dur=${Math.round(process.uptime() * 1000)}` : "";
    const t0 = performance.now();
    const { ledger, background } = await getLedger();
    if (background) after(() => background.then(() => undefined));
    // Rows still decrypting: do not let a CDN keep this answer; the page polls for the amounts.
    const pending = [...ledger.entries, ...ledger.earlier].some((e) => e.amount === null);
    return Response.json(ledger, {
      headers: { "cache-control": pending ? "no-store" : LEDGER_CACHE_CONTROL, "server-timing": `ledger;dur=${Math.round(performance.now() - t0)}${boot}` },
    });
  } catch (e) {
    if (e instanceof MerchantUnavailableError) return Response.json({ error: "merchant_unavailable" }, { status: 503, headers: noStore });
    console.error(`GET /api/merchant/ledger -> 500 (${(e as Error)?.name ?? "error"})`);
    return Response.json({ error: "ledger_unavailable" }, { status: 502, headers: noStore });
  }
}
