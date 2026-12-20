/**
 * POST /api/procurement/delivery — Seller-authenticated service delivery endpoint (M-02).
 * GET  /api/procurement/delivery — Always 401 (never exposes report contents or supplier identities publicly).
 */
import { NextResponse } from "next/server";
import { fulfillDeliveryRequest, readBoundedJsonBody } from "@/lib/server/delivery-service";
import { LIMITS, RATE_LIMITED_MESSAGE, allow, clientIp } from "@/lib/server/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const MAX_BODY_BYTES = 32_768;
const NO_STORE_HEADERS = { "cache-control": "no-store, private" } as const;

export async function GET() {
  return NextResponse.json(
    {
      ok: false,
      error: "authentication_required",
      message: "Purchased procurement reports are private. Authenticate with POST /api/procurement/delivery/retrieve.",
    },
    { status: 401, headers: NO_STORE_HEADERS },
  );
}

export async function POST(request: Request) {
  const ip = clientIp(request);
  if (!allow(`procurement-delivery:${ip}`, LIMITS.procurementDelivery, 60_000)) {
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
    const res = await fulfillDeliveryRequest(bodyRes.data);
    return NextResponse.json(res.body, { status: res.status, headers: NO_STORE_HEADERS });
  } catch {
    return NextResponse.json(
      { ok: false, error: "storage_unavailable", message: "Delivery service encountered an unexpected error; please retry." },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }
}
