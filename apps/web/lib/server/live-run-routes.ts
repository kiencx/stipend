/**
 * HTTP layer of the live sealed auction (`/api/procurement/live-run*`). See live-run.ts for the state machine.
 * Every response is public JSON: no key, token, raw IP or error stack, and no provider price before the RFQ is settled
 * on chain (every run passes through `publicLiveRun`). Unconfigured deployments answer
 * 503 `live_run_unavailable` (the page then shows the replay only).
 */
import "server-only";
import { readBoundedJsonBody } from "./delivery-service";
import {
  LiveRunStorageError,
  MAIN_MARKET,
  RUN_ID_PATTERN,
  clientKey,
  createLiveRunService,
  defaultLiveRunDeps,
  liveRunConfig,
  publicLiveRun,
} from "./live-run";
import type { LiveRun, LiveRunConfig, LiveRunDeps } from "./live-run";
import { LIMITS, RATE_LIMITED_MESSAGE, allow, clientIp } from "./rate-limit";

const HEADERS = { "cache-control": "no-store, private" } as const;

export interface LiveRunRouteOptions {
  /** Test seam: replaces every network and storage dependency (implies the feature is available). */
  readonly deps?: LiveRunDeps;
  /** Test seam: replaces the environment check. */
  readonly config?: LiveRunConfig;
}

export function json(status: number, body: unknown): Response {
  return Response.json(body, { status, headers: HEADERS });
}

const UNAVAILABLE = {
  error: "live_run_unavailable",
  message: "Live runs are not enabled on this deployment. The verified replay below shows a recorded chain-97 run.",
} as const;

const OUT_OF_GAS = "operator_out_of_gas";
/** A failed balance read does not stop a run. */
const hasGas = (deps: LiveRunDeps) => deps.operatorHasGas?.().catch(() => true) ?? Promise.resolve(true);

function resolve(opts: LiveRunRouteOptions): { deps: LiveRunDeps } | { unavailable: string } {
  if (opts.deps) return { deps: opts.deps };
  const config = opts.config ?? liveRunConfig();
  if (!config.available) return { unavailable: config.reason };
  return { deps: defaultLiveRunDeps(config) };
}

/** What a page needs, plus the server clock so it can count down without trusting the visitor's clock. */
export function view(run: LiveRun | null) {
  return { run: publicLiveRun(run), serverTime: Math.floor(Date.now() / 1000) };
}

export function failure(e: unknown): Response {
  if (e instanceof LiveRunStorageError) {
    return json(503, { error: "storage_unavailable", message: "Live run storage is unavailable; try again shortly." });
  }
  return json(500, { error: "live_run_error", message: "Unexpected live run error." });
}

export function rateLimited(request: Request): Response | null {
  if (allow(`live-run:${clientIp(request)}`, LIMITS.liveRun, 60_000)) return null;
  return json(429, { error: "rate_limited", message: RATE_LIMITED_MESSAGE });
}

/** GET /api/procurement/live-run */
export async function liveRunStatusResponse(request: Request, opts: LiveRunRouteOptions = {}): Promise<Response> {
  const limited = rateLimited(request);
  if (limited) return limited;
  const r = resolve(opts);
  if ("unavailable" in r) {
    return json(200, { available: false, reason: r.unavailable, quota: null, perClientDailyLimit: MAIN_MARKET.perClientDailyLimit, ...view(null) });
  }
  try {
    const svc = createLiveRunService(r.deps);
    const perClientDailyLimit = (r.deps.market ?? MAIN_MARKET).perClientDailyLimit;
    const [quota, run, gas] = await Promise.all([svc.quota(clientKey(request, r.deps.clientSalt)), svc.currentRun(), hasGas(r.deps)]);
    if (!gas) return json(200, { available: false, reason: OUT_OF_GAS, quota, perClientDailyLimit, ...view(run) });
    return json(200, { available: true, quota, perClientDailyLimit, ...view(run) });
  } catch (e) {
    return failure(e);
  }
}

/** POST /api/procurement/live-run: starts a run, or returns the one already in progress. */
export async function liveRunStartResponse(request: Request, opts: LiveRunRouteOptions = {}): Promise<Response> {
  const limited = rateLimited(request);
  if (limited) return limited;
  const r = resolve(opts);
  if ("unavailable" in r) return json(503, UNAVAILABLE);
  try {
    if (!(await hasGas(r.deps))) return json(503, { ...UNAVAILABLE, reason: OUT_OF_GAS, message: "Live runs are paused: the demo wallet is out of test gas. The verified replay below still works." });
    const svc = createLiveRunService(r.deps);
    const out = await svc.start(clientKey(request, r.deps.clientSalt));
    switch (out.kind) {
      case "started":
        return json(201, { started: true, ...view(out.run) });
      case "active":
        return json(200, { started: false, ...view(out.run) });
      case "busy":
        return json(409, { error: "busy", message: "Another visitor is starting a run; try again in a moment." });
      case "quota_exhausted":
        return json(429, {
          error: "quota_exhausted",
          scope: out.scope,
          resetsAt: out.resetsAt,
          quota: out.quota,
          message:
            out.scope === "global"
              ? "Today's live runs are used up. The verified replay stays available."
              : out.scope === "starts"
                ? "Too many runs from your network stopped before opening today. The verified replay stays available."
                : "You have used your live runs for today. The verified replay stays available.",
        });
    }
  } catch (e) {
    return failure(e);
  }
}

/** POST /api/procurement/live-run/advance  body {runId}: performs at most one step and returns the run. */
export async function liveRunAdvanceResponse(request: Request, opts: LiveRunRouteOptions = {}): Promise<Response> {
  const limited = rateLimited(request);
  if (limited) return limited;
  const r = resolve(opts);
  if ("unavailable" in r) return json(503, UNAVAILABLE);
  const body = await readBoundedJsonBody(request, 1_024);
  if (!body.ok) return json(body.status, { error: body.error, message: body.message });
  const runId = (body.data as { runId?: unknown } | null)?.runId;
  if (typeof runId !== "string" || !RUN_ID_PATTERN.test(runId)) {
    return json(400, { error: "invalid_request", message: "runId is required." });
  }
  try {
    const out = await createLiveRunService(r.deps).advance(runId);
    if (!out.run) return json(404, { error: "not_found" });
    return json(200, { busy: out.busy, ...view(out.run) });
  } catch (e) {
    return failure(e);
  }
}

/** GET /api/procurement/live-run/{runId}: one run, public and shareable. */
export async function liveRunByIdResponse(request: Request, runId: string, opts: LiveRunRouteOptions = {}): Promise<Response> {
  const limited = rateLimited(request);
  if (limited) return limited;
  if (!RUN_ID_PATTERN.test(runId)) return json(404, { error: "not_found" });
  const r = resolve(opts);
  if ("unavailable" in r) return json(503, UNAVAILABLE);
  try {
    const run = await createLiveRunService(r.deps).loadRun(runId);
    if (!run) return json(404, { error: "not_found" });
    return json(200, view(run));
  } catch (e) {
    return failure(e);
  }
}
