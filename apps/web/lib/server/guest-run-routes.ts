/**
 * HTTP layer of guest auctions (`/api/procurement/guest-run*`): see guest-run.ts. Reading, advancing and looking up a run
 * are the live run's handlers on the guest market; only starting differs (it takes the visitor's throwaway address).
 * No response or stored record ever contains the visitor's price: the server does not have it.
 */
import "server-only";
import { randomBytes } from "node:crypto";
import { readBoundedJsonBody } from "./delivery-service";
import { GUEST_MARKET, defaultGuestRunDeps, guestAddress, guestRunConfig, sameGuest } from "./guest-run";
import type { GuestRunDeps } from "./guest-run";
import type { LiveRunQuota } from "./live-run";
import { createGuestRoomService } from "./guest-room";
import type { RoomResult } from "./guest-room";
import { clientKey, createLiveRunService, publicLiveRun } from "./live-run";
import { failure, json, liveRunAdvanceResponse, liveRunByIdResponse, liveRunStatusResponse, rateLimited, view } from "./live-run-routes";

export interface GuestRunRouteOptions {
  /** Test seam: replaces every network and storage dependency. */
  readonly deps?: GuestRunDeps;
}

function resolve(opts: GuestRunRouteOptions): { deps: GuestRunDeps } | { unavailable: string } {
  if (opts.deps) return { deps: opts.deps };
  const config = guestRunConfig();
  return config.available ? { deps: defaultGuestRunDeps(config) } : { unavailable: config.reason };
}

const OUT_OF_GAS = "buyer_out_of_gas";
const UNAVAILABLE = {
  error: "guest_run_unavailable",
  message: "Guest bidding is paused on this deployment. The recorded auction on the Procurement page still works.",
} as const;

const passOn = (r: { deps: GuestRunDeps } | { unavailable: string }) =>
  "deps" in r ? { deps: r.deps } : { config: { available: false, reason: "operator_not_configured" } as const };

/** GET /api/procurement/guest-run */
export async function guestRunStatusResponse(request: Request, opts: GuestRunRouteOptions = {}): Promise<Response> {
  const r = resolve(opts);
  const res = await liveRunStatusResponse(request, passOn(r));
  if (!("deps" in r) || res.status !== 200) return res;
  // A failed balance read does not block bidding: the server checks again before it spends anything.
  if (await r.deps.buyerHasGas().catch(() => true)) return res;
  return json(200, { ...((await res.json()) as object), available: false, reason: OUT_OF_GAS });
}

/** POST /api/procurement/guest-run  body {address}: seats the visitor's throwaway wallet and starts an auction. */
export async function guestRunStartResponse(request: Request, opts: GuestRunRouteOptions = {}): Promise<Response> {
  const limited = rateLimited(request);
  if (limited) return limited;
  const r = resolve(opts);
  if ("unavailable" in r) return json(503, UNAVAILABLE);
  const body = await readBoundedJsonBody(request, 512);
  if (!body.ok) return json(body.status, { error: body.error, message: body.message });
  const guest = guestAddress((body.data as { address?: unknown } | null)?.address);
  if (!guest) return json(400, { error: "invalid_address", message: "A fresh wallet address is required." });
  try {
    if (!(await r.deps.buyerHasGas().catch(() => true))) return json(503, { ...UNAVAILABLE, reason: OUT_OF_GAS });
    const out = await createLiveRunService(r.deps).start(clientKey(request, r.deps.clientSalt), guest);
    switch (out.kind) {
      case "started":
        return json(201, { started: true, ...view(out.run) });
      case "active":
        if (sameGuest(out.run.guest?.seller, guest)) return json(200, { started: false, ...view(out.run) });
        return json(409, { error: "seat_taken", message: "Another visitor is bidding right now. Your auction starts when theirs ends.", ...view(out.run) });
      case "busy":
        return json(409, { error: "busy", message: "Another visitor is starting an auction; try again in a moment." });
      case "quota_exhausted":
        return quotaExhausted(out);
    }
  } catch (e) {
    return failure(e);
  }
}

function quotaExhausted(out: { readonly scope: "global" | "client" | "starts"; readonly quota: LiveRunQuota }, own = true): Response {
  return json(429, {
    error: "quota_exhausted",
    scope: out.scope,
    resetsAt: out.quota.resetsAt,
    quota: out.quota,
    message:
      out.scope === "global"
        ? "Today's guest auctions are used up."
        : !own
          ? "The host of this room has no guest auctions left today. Open your own room instead."
          : out.scope === "starts"
            ? "Too many auctions from your network stopped before opening today."
            : "You have used your guest auctions for today.",
  });
}

const ROOM_REFUSALS = {
  not_found: { status: 404, error: "room_not_found", message: "This room is closed. Ask for a new link, or open your own room." },
  full: { status: 409, error: "room_full", message: "All three seats in this room are taken." },
  started: { status: 409, error: "room_started", message: "This room's auction has already started." },
  busy: { status: 409, error: "busy", message: "The room is busy; try again in a moment." },
  not_a_wallet: { status: 400, error: "invalid_address", message: "A fresh wallet address is required." },
} as const;

/**
 * POST /api/procurement/guest-run/room: a waiting room for a friends auction (guest-room.ts).
 * body {address} opens one; {address, roomId} takes a seat or says "still here" and starts the auction once the room is
 * ready; `start: true` (host) does not wait for a third person; `leave: true` gives the seat back.
 */
export async function guestRoomResponse(request: Request, opts: GuestRunRouteOptions & { readonly newRoomId?: () => string } = {}): Promise<Response> {
  const limited = rateLimited(request);
  if (limited) return limited;
  const r = resolve(opts);
  if ("unavailable" in r) return json(503, UNAVAILABLE);
  const { deps } = r;
  const body = await readBoundedJsonBody(request, 512);
  if (!body.ok) return json(body.status, { error: body.error, message: body.message });
  const input = (body.data ?? {}) as { address?: unknown; roomId?: unknown; start?: unknown; leave?: unknown };
  const who = guestAddress(input.address);
  if (!who) return json(400, { error: "invalid_address", message: "A fresh wallet address is required." });
  if (input.roomId !== undefined && typeof input.roomId !== "string") return json(400, { error: "invalid_request", message: "roomId must be a string." });
  try {
    const rooms = createGuestRoomService({
      kv: deps.kv,
      keyPrefix: GUEST_MARKET.keyPrefix,
      perClientDailyLimit: (deps.market ?? GUEST_MARKET).perClientDailyLimit,
      runs: createLiveRunService(deps),
      isWallet: async (address) => !(await deps.hasCode(address).catch(() => false)), // seating checks again
      canPay: () => deps.buyerHasGas().catch(() => true),
      now: deps.now,
      newRoomId: opts.newRoomId ?? (() => randomBytes(9).toString("base64url")),
    });
    let out: RoomResult;
    if (input.roomId === undefined) out = await rooms.create(clientKey(request, deps.clientSalt), who);
    else if (input.leave === true) out = await rooms.leave(input.roomId, who);
    else out = await rooms.enter(input.roomId, who, input.start === true);
    switch (out.kind) {
      case "room":
        return json(200, { room: out.room, behind: publicLiveRun(out.behind), ...view(out.run) });
      case "left":
        return json(200, { left: true });
      case "quota_exhausted":
        return quotaExhausted(out, out.own);
      case "paused":
        return json(503, { ...UNAVAILABLE, reason: OUT_OF_GAS });
      default: {
        const { status, ...refusal } = ROOM_REFUSALS[out.kind];
        return json(status, refusal);
      }
    }
  } catch (e) {
    return failure(e);
  }
}

/** POST /api/procurement/guest-run/advance  body {runId} */
export function guestRunAdvanceResponse(request: Request, opts: GuestRunRouteOptions = {}): Promise<Response> {
  return liveRunAdvanceResponse(request, passOn(resolve(opts)));
}

/** GET /api/procurement/guest-run/{runId} */
export function guestRunByIdResponse(request: Request, runId: string, opts: GuestRunRouteOptions = {}): Promise<Response> {
  return liveRunByIdResponse(request, runId, passOn(resolve(opts)));
}
