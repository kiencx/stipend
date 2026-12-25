// What the two modes of /try (guest-auction.tsx, guest-room.tsx) share: the guest-run API, its phases and small helpers.
import type { LiveRun, LiveRunPhase } from "../server/live-run";
import { publicClient } from "../chain";
import { startWarmUp } from "../fhe-runtime";
import { RATE_LIMITED_MESSAGE, isRateLimited } from "../http";
import type { RoomView } from "../server/guest-room";

const API = "/api/procurement/guest-run";
export const TERMINAL: ReadonlySet<LiveRunPhase> = new Set(["done", "failed", "cancelled"]);
export const SETTLED: ReadonlySet<LiveRunPhase> = new Set(["delivering", "done"]);

export interface ApiView {
  readonly run?: LiveRun | null;
  readonly serverTime?: number;
  readonly error?: string;
  readonly message?: string;
  readonly available?: boolean;
  /** Friends auctions: the waiting room, and another visitor's auction it waits for. */
  readonly room?: RoomView;
  readonly behind?: LiveRun | null;
  readonly quota?: { readonly yourRemaining: number; readonly usedToday: number; readonly dailyLimit: number; readonly tooManyStarts?: boolean; readonly resetsAt: string } | null;
}

export async function callGuestRun(path: string, body?: object): Promise<{ status: number; data: ApiView }> {
  const res = await fetch(`${API}${path}`, {
    method: body ? "POST" : "GET",
    cache: "no-store",
    ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
  });
  if (isRateLimited(res.status)) {
    const data = (await res.json().catch(() => ({}))) as ApiView;
    return { status: res.status, data: data.error ? data : { error: "rate_limited", message: RATE_LIMITED_MESSAGE } };
  }
  return { status: res.status, data: (await res.json().catch(() => ({}))) as ApiView };
}

export const shortName = (name: string) => name.replace(/\s*\((Hosted|Local) Demo Provider\)/, "");
export const loadKeys = () => void startWarmUp(publicClient()).catch(() => {}); // the outcome is read from the FHE store
export const seconds = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
