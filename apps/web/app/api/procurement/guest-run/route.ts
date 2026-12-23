/**
 * GET  /api/procurement/guest-run: availability, today's quota and the current (or last) guest auction.
 * POST /api/procurement/guest-run {address}: seats a visitor's throwaway wallet as a seller and starts an auction.
 * See lib/server/guest-run.ts.
 */
import { guestRunStartResponse, guestRunStatusResponse } from "@/lib/server/guest-run-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: Request) {
  return guestRunStatusResponse(request);
}

export async function POST(request: Request) {
  return guestRunStartResponse(request);
}
