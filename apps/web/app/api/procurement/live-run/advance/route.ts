/** POST /api/procurement/live-run/advance {runId}: performs at most one step of a live run (lease-guarded). */
import { liveRunAdvanceResponse } from "@/lib/server/live-run-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// One step: an open/settle/cancel transaction with its receipt, or the provider calls that fit the step's budget.
export const maxDuration = 60;

export async function POST(request: Request) {
  return liveRunAdvanceResponse(request);
}
