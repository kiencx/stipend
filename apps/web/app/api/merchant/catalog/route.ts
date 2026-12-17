// Public catalogue of the demo merchant: what it sells, list prices, and the address payments must go to.
import { deployment } from "@stipend/sdk";
import { getMerchant, MerchantUnavailableError } from "@/lib/server/merchant";
import { PRODUCTS } from "@/lib/products";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const { merchant } = getMerchant();
    return Response.json(
      { payTo: merchant.payTo, chainId: deployment.chainId, stipend: deployment.stipend, token: deployment.token, products: PRODUCTS, invoices: "signed (stateless)" },
      { headers: { "cache-control": "no-store" } },
    );
  } catch (e) {
    if (e instanceof MerchantUnavailableError) return Response.json({ error: "merchant_unavailable" }, { status: 503 });
    throw e;
  }
}
