/**
 * POST /api/procurement/delivery/retrieve — Owner/Operator-authenticated report retrieval endpoint (M-02).
 * GET  /api/procurement/delivery/retrieve — Always 401 (no unauthenticated access to private reports).
 */
import { NextResponse } from "next/server";
import { readBoundedJsonBody, retrieveDeliveryRequest } from "@/lib/server/delivery-service";
import { LIMITS, RATE_LIMITED_MESSAGE, allow, clientIp } from "@/lib/server/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const MAX_BODY_BYTES = 16_384;
const NO_STORE_HEADERS = { "cache-control": "no-store, private" } as const;

export async function GET() {
  return NextResponse.json(
    {
      ok: false,
      error: "authentication_required",
      message: "Signed EIP-712 buyer authorization via POST is required to retrieve purchased procurement reports.",
    },
    { status: 401, headers: NO_STORE_HEADERS },
  );
}

export async function POST(request: Request) {
  const ip = clientIp(request);
  if (!allow(`procurement-retrieve:${ip}`, LIMITS.procurementDelivery, 60_000)) {
    return NextResponse.json(
      { ok: false, error: "rate_limited", message: RATE_LIMITED_MESSAGE },
      { status: 429, headers: NO_STORE_HEADERS },
    );
  }

  const bodyRes = await readBoundedJsonBody(request, MAX_BODY_BYTES);
  if (!bodyRes.ok) {
    return NextResponse.json(
      { ok: false, error: bodyRes.error, message: bodyRes.message },
      { status: bodyRes.status, headers: NO_STORE_HEADERS },
    );
  }

  try {
    const res = await retrieveDeliveryRequest(bodyRes.data);
    return NextResponse.json(res.body, { status: res.status, headers: NO_STORE_HEADERS });
  } catch {
    return NextResponse.json(
      { ok: false, error: "storage_unavailable", message: "Delivery service encountered an unexpected error; please retry." },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }
}
