/** GET /api/providers/{id}: the hosted demo provider's public profile (no secrets, no prices). */
import { providerProfileResponse } from "@/lib/server/provider-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(_request: Request, ctx: { params: Promise<{ id: string }> }) {
  return providerProfileResponse((await ctx.params).id);
}
