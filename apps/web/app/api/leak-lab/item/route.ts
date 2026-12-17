// Leak Lab's item, sold for an encrypted Stipend payment. The invoice comes from the seller bot
// (/api/leak-lab/seller); this route only verifies a presented payment with the SDK gate (secret, chain, finality,
// decryption with the merchant key) and answers what the seller received. Without a payment it answers 402 with a
// list-price invoice, like the other paid endpoints.
import { deliverLabItem, getMerchant, MerchantUnavailableError } from "@/lib/server/merchant";
import { allow, clientIp } from "@/lib/server/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const json = (status: number, body: unknown) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

export async function GET(request: Request) {
  if (!allow(`item:${clientIp(request)}`, 40, 60_000)) return json(429, { error: "rate_limited" });
  let gate;
  try {
    gate = getMerchant().labGate;
  } catch (e) {
    if (e instanceof MerchantUnavailableError) return json(503, { error: "merchant_unavailable" });
    throw e;
  }
  try {
    const res = await gate.handle(request, (payment) => Response.json(deliverLabItem(payment), { headers: { "cache-control": "no-store" } }));
    console.info(`GET /api/leak-lab/item -> ${res.status}`);
    return res;
  } catch (e) {
    console.error(`GET /api/leak-lab/item -> 500 (${(e as Error)?.name ?? "error"})`);
    return json(500, { error: "internal_error" });
  }
}
