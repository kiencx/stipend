/**
 * HTTP layer of guest auctions (`/api/procurement/guest-run*`): see guest-run.ts. Reading, advancing and looking up a run
 * are the live run's handlers on the guest market; only starting differs (it takes the visitor's throwaway address).
 * No response or stored record ever contains the visitor's price: the server does not have it.
 */
import "server-only";
import { readBoundedJsonBody } from "./delivery-service";
import { defaultGuestRunDeps, guestAddress, guestRunConfig, sameGuest } from "./guest-run";
import type { GuestRunDeps } from "./guest-run";
import { clientKey, createLiveRunService } from "./live-run";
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
        return json(429, {
          error: "quota_exhausted",
          scope: out.scope,
          resetsAt: out.resetsAt,
          quota: out.quota,
          message:
            out.scope === "global"
              ? "Today's guest auctions are used up."
              : out.scope === "starts"
                ? "Too many auctions from your network stopped before opening today."
                : "You have used your guest auctions for today.",
        });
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
