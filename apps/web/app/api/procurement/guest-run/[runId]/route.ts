/** GET /api/procurement/guest-run/{runId}: one guest auction as public JSON. */
import { guestRunByIdResponse } from "@/lib/server/guest-run-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: Request, ctx: { params: Promise<{ runId: string }> }) {
  return guestRunByIdResponse(request, (await ctx.params).runId);
}
