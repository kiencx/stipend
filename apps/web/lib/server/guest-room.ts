/**
 * Waiting rooms for friends auctions: two or three visitors with the same invite link, bidding only against each other.
 *
 * A room holds no seat in the market. Its auction starts when everyone in it is present, so nobody's bidding time runs
 * out while another person still looks for the link. Being present means the page asked again within ROOM_PRESENT_MS; a
 * page asks for the first time only once its encryption keys are loaded.
 *
 * The room id is the invitation (72 random bits). The server learns an address per person and never a price. While people
 * wait, room answers contain no address; the auction they lead to lists its sellers, as the chain does.
 */
import "server-only";
import type { Address } from "viem";
import { isAddressEqual } from "viem";
import { MAX_FRIENDS, RUN_ID_PATTERN, START_ATTEMPTS_PER_RUN, utcDay } from "./live-run";
import type { LiveRun, LiveRunKv, LiveRunQuota, LiveRunService } from "./live-run";

export const ROOM_TTL_SECONDS = 2 * 3_600;
/** Pages ask every 4 to 9 s; phones in the background stop asking. */
export const ROOM_PRESENT_MS = 25_000;
/** In a full room, a seat silent for this long goes to the next arrival (e.g. the same friend in another browser). */
export const ROOM_REPLACE_MS = 45_000;
/** A host silent for this long loses the room to the next person in it (e.g. they came back through their own link). */
export const ROOM_HOST_MS = 300_000;
const ROOM_LOCK_MS = 30_000;
/** How many leavers a room remembers. */
const MAX_LEFT = 20;

interface Seat {
  readonly address: Address;
  seenAt: number;
}

interface Room {
  readonly version: 1;
  readonly id: string;
  /** Salted hash of the host's network: the auction counts against its daily limit. Never returned. */
  readonly client: string;
  /** The host is first. On equal bids the earlier seat wins. */
  seats: Seat[];
  /** Addresses that left: a request of theirs that was still under way must not seat them again. */
  left: Address[];
  runId: string | null;
}

/** What a person in the room may know. */
export interface RoomView {
  readonly id: string;
  readonly capacity: number;
  readonly seats: readonly { readonly you: boolean; readonly present: boolean }[];
  readonly host: boolean;
  readonly runId: string | null;
}

export type RoomResult =
  | { readonly kind: "room"; readonly room: RoomView; readonly run: LiveRun | null; readonly behind: LiveRun | null }
  | { readonly kind: "quota_exhausted"; readonly scope: "global" | "client" | "starts"; readonly quota: LiveRunQuota; /** Whose limit: the asker's own, or that of the room's host. */ readonly own: boolean }
  | { readonly kind: "not_found" | "full" | "started" | "left" | "busy" | "not_a_wallet" | "paused" };

export interface GuestRoomDeps {
  readonly kv: LiveRunKv;
  readonly keyPrefix: string;
  readonly perClientDailyLimit: number;
  readonly runs: Pick<LiveRunService, "start" | "loadRun" | "quota">;
  /** False for an address that cannot be a throwaway wallet: refused before the buyer pays for anybody's seat. */
  isWallet(address: Address): Promise<boolean>;
  /** False when the demo buyer cannot pay for an auction. */
  canPay(): Promise<boolean>;
  now(): number;
  newRoomId(): string;
}

function parseRoom(raw: string | null): Room | null {
  if (!raw) return null;
  try {
    const r = JSON.parse(raw) as Room;
    return r && r.version === 1 && Array.isArray(r.seats) && Array.isArray(r.left) ? r : null;
  } catch {
    return null;
  }
}

export function createGuestRoomService(deps: GuestRoomDeps) {
  const { kv, runs } = deps;
  const roomKey = (id: string) => `${deps.keyPrefix}:room:v1:${id}`;
  const lockKey = (id: string) => `${deps.keyPrefix}:room-lock:v1:${id}`;
  const createdKey = (day: string, client: string) => `${deps.keyPrefix}:rooms:v1:${day}:${client}`;

  const seatOf = (room: Room, who: Address) => room.seats.find((s) => isAddressEqual(s.address, who));
  const present = (s: Seat) => deps.now() - s.seenAt <= ROOM_PRESENT_MS;
  const view = (room: Room, who: Address): RoomView => ({
    id: room.id,
    capacity: MAX_FRIENDS,
    seats: room.seats.map((s) => ({ you: isAddressEqual(s.address, who), present: present(s) })),
    host: isAddressEqual(room.seats[0]!.address, who),
    runId: room.runId,
  });

  async function outOfQuota(client: string): Promise<RoomResult | null> {
    const q = await runs.quota(client);
    if (q.usedToday >= q.dailyLimit) return { kind: "quota_exhausted", scope: "global", quota: q, own: true };
    if (q.yourRemaining <= 0) return { kind: "quota_exhausted", scope: q.tooManyStarts ? "starts" : "client", quota: q, own: true };
    return null;
  }

  async function create(client: string, host: Address): Promise<RoomResult> {
    if (!(await deps.canPay())) return { kind: "paused" };
    if (!(await deps.isWallet(host))) return { kind: "not_a_wallet" };
    const refused = await outOfQuota(client);
    if (refused) return refused;
    // Rooms are free until they start, so they get their own, wider limit.
    const made = await kv.incr(createdKey(utcDay(deps.now()), client), 2 * 86_400);
    if (made > START_ATTEMPTS_PER_RUN * deps.perClientDailyLimit) return { kind: "quota_exhausted", scope: "starts", quota: await runs.quota(client), own: true };
    const room: Room = { version: 1, id: deps.newRoomId(), client, seats: [{ address: host, seenAt: deps.now() }], left: [], runId: null };
    await kv.set(roomKey(room.id), JSON.stringify(room), ROOM_TTL_SECONDS);
    return { kind: "room", room: view(room, host), run: null, behind: null };
  }

  /** Runs `fn` on the stored room, alone. `fn` calls `save` to keep its changes; false means the lock was lost. */
  async function withRoom(id: string, fn: (room: Room, save: () => Promise<boolean>) => Promise<RoomResult>): Promise<RoomResult> {
    if (!RUN_ID_PATTERN.test(id)) return { kind: "not_found" };
    if (!(await kv.get(roomKey(id)))) return { kind: "not_found" }; // no lock traffic for unknown ids
    let token: string | null = null;
    for (let i = 0; i < 6 && !token; i++) {
      token = await kv.acquire(lockKey(id), ROOM_LOCK_MS);
      if (!token) await new Promise((r) => setTimeout(r, 150));
    }
    if (!token) return { kind: "busy" };
    const held = token;
    try {
      const room = parseRoom(await kv.get(roomKey(id)));
      if (!room || room.seats.length === 0) return { kind: "not_found" }; // closed by its host
      return await fn(room, () => kv.setIfHolder(lockKey(id), held, roomKey(id), JSON.stringify(room), ROOM_TTL_SECONDS));
    } finally {
      await kv.release(lockKey(id), held);
    }
  }

  /**
   * Takes a seat or, for someone who has one, says they are still here; then starts the auction if the room is ready.
   * Repeating it is safe. `startNow`: the host does not want to wait any longer; whoever is away loses their seat.
   */
  async function enter(id: string, who: Address, startNow = false): Promise<RoomResult> {
    // Asked of newcomers only, and before the room is locked: a slow node must not hold up the others.
    const seen = RUN_ID_PATTERN.test(id) ? parseRoom(await kv.get(roomKey(id))) : null;
    if (seen && !seen.runId && !seatOf(seen, who) && !(await deps.isWallet(who))) return { kind: "not_a_wallet" };
    return withRoom(id, async (room, save) => {
      const mine = seatOf(room, who);
      if (room.runId) {
        if (!mine) return { kind: "started" };
        return { kind: "room", room: view(room, who), run: await runs.loadRun(room.runId), behind: null };
      }
      if (room.left.some((a) => isAddressEqual(a, who))) return { kind: "left" };
      if (room.seats[0] !== mine && deps.now() - room.seats[0]!.seenAt > ROOM_HOST_MS) room.seats.shift();
      if (mine) mine.seenAt = deps.now();
      else if (room.seats.length < MAX_FRIENDS) room.seats.push({ address: who, seenAt: deps.now() });
      else {
        // Not the host yet: they are likely in another app, sending the link.
        const gone = room.seats.slice(1).filter((s) => deps.now() - s.seenAt > ROOM_REPLACE_MS).sort((a, b) => a.seenAt - b.seenAt)[0];
        if (!gone) return { kind: "full" };
        room.seats = [...room.seats.filter((s) => s !== gone), { address: who, seenAt: deps.now() }];
      }
      const isHost = view(room, who).host;
      if (startNow && isHost && room.seats.filter(present).length >= 2) room.seats = room.seats.filter(present);
      if (!(await save())) return { kind: "busy" };

      const answer = (run: LiveRun | null, behind: LiveRun | null): RoomResult => ({ kind: "room", room: view(room, who), run, behind });
      const complete = room.seats.length === MAX_FRIENDS || (startNow && isHost && room.seats.length >= 2);
      if (!complete || !room.seats.every(present)) return answer(null, null);

      if (!(await deps.canPay())) return { kind: "paused" };
      const seats = room.seats.map((s) => s.address);
      const out = await runs.start(room.client, seats);
      if (out.kind === "busy") return answer(null, null); // somebody else is starting: the next request tries again
      if (out.kind === "quota_exhausted") return { kind: "quota_exhausted", scope: out.scope, quota: out.quota, own: isHost };
      // Our own run, when an earlier start got through but its room was not saved.
      const ours = out.kind === "started" || sameSeats(out.run, seats);
      if (!ours) return answer(null, out.run); // another visitor's auction: ours starts when it is over
      room.runId = out.run.id;
      if (!(await save())) return { kind: "busy" }; // the next request finds the run by its seats
      return answer(out.run, null);
    });
  }

  /** Gives the seat back. The room closes with its host. */
  function leave(id: string, who: Address): Promise<RoomResult> {
    return withRoom(id, async (room, save) => {
      const mine = seatOf(room, who);
      if (room.runId) return { kind: "left" };
      room.seats = room.seats[0] === mine ? [] : room.seats.filter((s) => s !== mine);
      room.left = [...room.left.filter((a) => !isAddressEqual(a, who)), who].slice(-MAX_LEFT);
      await save();
      return { kind: "left" };
    });
  }

  return { create, enter, leave };
}

function sameSeats(run: LiveRun, seats: readonly Address[]): boolean {
  return run.friends?.length === seats.length && run.friends.every((f, i) => isAddressEqual(f.seller, seats[i]!));
}
