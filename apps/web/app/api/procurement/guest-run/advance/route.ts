/** POST /api/procurement/guest-run/advance {runId}: performs at most one step of a guest auction (lease-guarded). */
import { guestRunAdvanceResponse } from "@/lib/server/guest-run-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// One step: an open/settle/cancel transaction with its receipt, or three provider calls in parallel.
export const maxDuration = 60;

export async function POST(request: Request) {
  return guestRunAdvanceResponse(request);
}
