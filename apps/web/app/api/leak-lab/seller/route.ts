// Leak Lab's seller bot (deterministic rules, no LLM). POST { side: "public", owner, agent } or
// { side: "stipend", allowanceId, invoice?: true }. Answers what the bot read on chain and its quote; for the Stipend
// column with `invoice: true`, also a signed x402-style invoice at that quote for /api/leak-lab/item (its secret goes
// only to this requester, the buyer). Reads only: no transaction, no gas. Logs carry no amounts, addresses or secrets.
import { getAddress, isAddress } from "viem";
import { MerchantUnavailableError } from "@/lib/server/merchant";
import { allow, clientIp } from "@/lib/server/rate-limit";
import { invoiceFor, readPublic, readStipend } from "@/lib/server/seller-bot";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });

/** Requests per minute per IP and instance. A live run uses 2; the recorded page's "ask the bot now" uses 2. */
const PER_MINUTE = 12;

export async function POST(request: Request) {
  if (!allow(`seller:${clientIp(request)}`, PER_MINUTE, 60_000)) {
    console.info("POST /api/leak-lab/seller -> 429");
    return json(429, { error: "rate_limited", message: "Too many requests to the seller bot. Try again in a minute." }, { "retry-after": "60" });
  }
  let body: { side?: unknown; owner?: unknown; agent?: unknown; allowanceId?: unknown; invoice?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return json(400, { error: "bad_request", message: "JSON body expected" });
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) return json(400, { error: "bad_request", message: "JSON object expected" });
  try {
    if (body.side === "public") {
      if (typeof body.owner !== "string" || !isAddress(body.owner) || typeof body.agent !== "string" || !isAddress(body.agent)) {
        return json(400, { error: "bad_request", message: "owner and agent addresses are required" });
      }
      const r = await readPublic(getAddress(body.owner), getAddress(body.agent));
      console.info("POST /api/leak-lab/seller public -> 200");
      return json(200, r);
    }
    if (body.side === "stipend") {
      const raw = typeof body.allowanceId === "string" || typeof body.allowanceId === "number" ? String(body.allowanceId) : "";
      if (!/^[1-9][0-9]{0,9}$/.test(raw)) return json(400, { error: "bad_request", message: "allowanceId is required" });
      const id = BigInt(raw);
      const r = await readStipend(id);
      const invoice = body.invoice === true ? await invoiceFor(id, BigInt(r.quote.price)) : undefined;
      console.info(`POST /api/leak-lab/seller stipend -> 200${invoice ? " (invoice)" : ""}`);
      return json(200, invoice ? { ...r, invoice } : r);
    }
    return json(400, { error: "bad_request", message: 'side must be "public" or "stipend"' });
  } catch (e) {
    if (e instanceof MerchantUnavailableError) return json(503, { error: "merchant_unavailable", message: "The demo merchant is not configured on this deployment." });
    const name = (e as { errorName?: string; name?: string }).errorName ?? (e as Error)?.name ?? "error";
    console.error(`POST /api/leak-lab/seller -> 502 (${name})`);
    return json(502, { error: "chain_read_failed", message: `The bot could not read the chain (${name}).` });
  }
}
