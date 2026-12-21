/**
 * GET  /api/procurement/live-run: availability, today's quota and the current (or last) live run.
 * POST /api/procurement/live-run: starts a live sealed auction on chain 97, or returns the one in progress.
 * See lib/server/live-run.ts.
 */
import { liveRunStartResponse, liveRunStatusResponse } from "@/lib/server/live-run-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: Request) {
  return liveRunStatusResponse(request);
}

export async function POST(request: Request) {
  return liveRunStartResponse(request);
}
