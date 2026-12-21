// Public catalogue of the demo merchant: what it sells, list prices, and the address payments must go to.
import { deployment } from "@stipend-protocol/sdk";
import { getMerchant, MerchantUnavailableError } from "@/lib/server/merchant";
import { PRODUCTS } from "@/lib/products";
import { allow, clientIp, LIMITS, RATE_LIMITED_MESSAGE } from "@/lib/server/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  if (!allow(`catalog:${clientIp(request)}`, LIMITS.catalog, 60_000)) {
    return Response.json({ error: "rate_limited", message: RATE_LIMITED_MESSAGE }, { status: 429, headers: { "cache-control": "no-store", "retry-after": "60" } });
  }
  try {
    const { merchant } = getMerchant();
    return Response.json(
      { payTo: merchant.payTo, chainId: deployment.chainId, stipend: deployment.stipend, token: deployment.token, products: PRODUCTS, invoices: "signed (stateless)" },
      { headers: { "cache-control": "public, max-age=300, s-maxage=300" } }, // the same for everyone; changes only with a redeploy
    );
  } catch (e) {
    if (e instanceof MerchantUnavailableError) return Response.json({ error: "merchant_unavailable" }, { status: 503, headers: { "cache-control": "no-store" } });
    throw e;
  }
}
