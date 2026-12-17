// x402-style paid endpoints of the demo merchant: GET without X-PAYMENT -> 402 with an invoice; GET with a valid
// proof -> 200 with the goods. All payment logic is the SDK gate (`gate.handle`), which checks the invoice secret
// before anything else and verifies the payment on chain (finality, re-check, decryption with the merchant key).
// Logs never contain prices paid, decrypted amounts or secrets.
import { deliver, getMerchant, MerchantUnavailableError } from "@/lib/server/merchant";
import { productBySlug } from "@/lib/products";
import { allow, clientIp, LIMITS, RATE_LIMITED_MESSAGE } from "@/lib/server/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const json = (status: number, body: unknown) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });

export async function GET(request: Request, ctx: { params: Promise<{ product: string }> }) {
  if (!allow(`merchant:${clientIp(request)}`, LIMITS.merchant, 60_000)) {
    console.info("GET /api/merchant/[product] -> 429");
    return Response.json({ error: "rate_limited", message: RATE_LIMITED_MESSAGE }, { status: 429, headers: { "cache-control": "no-store", "retry-after": "60" } });
  }
  const product = productBySlug((await ctx.params).product);
  if (!product) return json(404, { error: "not_found" });
  let gate;
  try {
    gate = getMerchant().gates.get(product.slug)!;
  } catch (e) {
    if (e instanceof MerchantUnavailableError) return json(503, { error: "merchant_unavailable", message: "The demo merchant is not configured on this deployment." });
    throw e;
  }
  try {
    const res = await gate.handle(request, (payment) =>
      Response.json(deliver(product.slug, payment), { headers: { "cache-control": "no-store" } }),
    );
    console.info(`GET ${product.path} -> ${res.status}`);
    return res;
  } catch (e) {
    console.error(`GET ${product.path} -> 500 (${(e as Error)?.name ?? "error"})`);
    return json(500, { error: "internal_error" });
  }
}
