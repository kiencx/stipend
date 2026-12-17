// The demo merchant's books, decrypted on this server with the merchant's key (see lib/server/ledger.ts). In a real
// deployment this endpoint sits behind the merchant's login; the demo opens it so judges can see the merchant's side.
import { getLedger } from "@/lib/server/ledger";
import { MerchantUnavailableError } from "@/lib/server/merchant";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET() {
  try {
    return Response.json(await getLedger(), { headers: { "cache-control": "no-store" } });
  } catch (e) {
    if (e instanceof MerchantUnavailableError) return Response.json({ error: "merchant_unavailable" }, { status: 503 });
    console.error(`GET /api/merchant/ledger -> 500 (${(e as Error)?.name ?? "error"})`);
    return Response.json({ error: "ledger_unavailable" }, { status: 502, headers: { "cache-control": "no-store" } });
  }
}
