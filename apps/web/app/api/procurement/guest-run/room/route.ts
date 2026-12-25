/** POST /api/procurement/guest-run/room: opens, joins or leaves a waiting room for friends (lib/server/guest-room.ts). */
import { guestRoomResponse } from "@/lib/server/guest-run-routes";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(request: Request) {
  return guestRoomResponse(request);
}
