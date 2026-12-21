/** GET /api/procurement/live-run/{runId}: one live run as public JSON (shareable). */
import { liveRunByIdResponse } from "@/lib/server/live-run-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: Request, ctx: { params: Promise<{ runId: string }> }) {
  return liveRunByIdResponse(request, (await ctx.params).runId);
}
