"use client";
/**
 * /try with friends: two or three people with one invite link bid only against each other. The host opens a room, each
 * person types a price and waits here, and the server (lib/server/guest-room.ts) opens the auction once everyone is on the
 * page. No demo supplier takes part, and no price ever leaves the browser that typed it.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { LiveRun } from "@/lib/server/live-run";
import type { RoomView } from "@/lib/server/guest-room";
import { formatToken } from "@/lib/format";
import { isRateLimited } from "@/lib/http";
import { TERMINAL, callGuestRun, loadKeys, seconds } from "@/lib/rfq/guest-api";
import type { ApiView } from "@/lib/rfq/guest-api";
import { ROOM_ID, guestAddressOf, loadGuestSession, newGuestSession, saveGuestSession } from "@/lib/rfq/guest-session";
import type { GuestSession } from "@/lib/rfq/guest-session";
import { FRIENDS_MAX_PRICE } from "@/lib/rfq/live-run-limits";
import { StepRow, useTicker } from "../client-ui";
import { useFheState } from "../fhe-status";
import { Button, Card, inputClass, cx } from "../ui";
import { Auction } from "./guest-auction-card";
import { PriceField, usePriceInput } from "./guest-price-field";
import { WhoSees } from "./guest-who-sees";

const PARAM = "room";

/** The room of the invite link this page was opened with. */
export function invitedRoom(): string | null {
  const id = new URLSearchParams(window.location.search).get(PARAM);
  return id && ROOM_ID.test(id) ? id : null;
}
/** Opens the form for a new room. */
export const FRIENDS_URL = "/try?friends";
export const opensRooms = () => invitedRoom() !== null || new URLSearchParams(window.location.search).has("friends");
const showRoomInUrl = (id: string | null) => window.history.replaceState(null, "", id ? `/try?${PARAM}=${id}` : FRIENDS_URL);
const inviteLink = (id: string) => `${window.location.origin}/try?${PARAM}=${id}`;

/** Friends often share one network, whose requests are limited together: the more of them, the less often each asks. */
const pollMs = (people: number) => [4_000, 4_000, 6_000, 9_000][people] ?? 9_000;
const RETRY_MS = 8_000;
const RATE_LIMITED_MS = 12_000;

/** Gives the seat back. The room may be busy with somebody else's request for a moment. */
async function sendLeave(roomId: string, address: string) {
  for (let i = 0; i < 3; i++) {
    const answer = await callGuestRun("/room", { address, roomId, leave: true }).catch(() => null);
    if (answer && answer.data.error !== "busy") return;
    await new Promise((r) => setTimeout(r, 1_500));
  }
}

/** Asks the phone to keep the screen on: a sleeping page stops answering, and the room waits for it. Best effort. */
function useScreenOn(active: boolean) {
  useEffect(() => {
    if (!active || !("wakeLock" in navigator)) return;
    let lock: WakeLockSentinel | null = null;
    let live = true;
    const ask = () => {
      if (document.visibilityState !== "visible") return;
      navigator.wakeLock.request("screen").then(
        (l) => (live ? (lock = l) : void l.release()),
        () => {},
      );
    };
    ask();
    document.addEventListener("visibilitychange", ask);
    return () => {
      live = false;
      document.removeEventListener("visibilitychange", ask);
      void lock?.release().catch(() => {});
    };
  }, [active]);
}

/** Counts up each time the page comes back to the foreground, so that polling resumes at once. */
function useReturns(): number {
  const [n, setN] = useState(0);
  useEffect(() => {
    const on = () => document.visibilityState === "visible" && setN((x) => x + 1);
    document.addEventListener("visibilitychange", on);
    return () => document.removeEventListener("visibilitychange", on);
  }, []);
  return n;
}

export function FriendSeat({ onSolo }: { onSolo: () => void }) {
  /** An invite link wins over whatever this tab did before; a reload finds its own room again. */
  const [link, setLink] = useState(invitedRoom);
  const [session, setSession] = useState<GuestSession | null>(() => {
    const s = loadGuestSession();
    return s?.roomId && (!link || s.roomId === link) ? s : null;
  });
  const [room, setRoom] = useState<RoomView | null>(null);
  const [run, setRun] = useState<LiveRun | null>(null);
  const [behind, setBehind] = useState<LiveRun | null>(null);
  const [skew, setSkew] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  /** A price was submitted and no room answered yet. */
  const [pending, setPending] = useState(false);
  const [startNow, setStartNow] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const keys = useFheState().phase;
  const returns = useReturns();

  const roomId = session?.roomId ?? null;
  const runId = session?.runId ?? null;
  const finished = Boolean(run && run.id === runId && TERMINAL.has(run.phase));
  useScreenOn(roomId !== null && !finished);

  const update = useCallback((patch: Partial<GuestSession>) => {
    setSession((s) => {
      if (!s) return s;
      const next = { ...s, ...patch };
      saveGuestSession(next);
      return next;
    });
  }, []);
  const absorb = useCallback((v: ApiView) => {
    if (v.serverTime) setSkew(v.serverTime - Date.now() / 1000);
  }, []);
  /** Back to the form, with the reason. */
  const stop = useCallback((why: string | null) => {
    saveGuestSession(null);
    setSession(null);
    setRoom(null);
    setRun(null);
    setBehind(null);
    setPending(false);
    setStartNow(false);
    setSubmitted(false);
    setNotice(why);
  }, []);

  // The host's first request opens the room. Like every seat, only once this browser can encrypt.
  const opening = pending && session !== null && roomId === null && keys === "ready";
  const address = session ? guestAddressOf(session) : null;
  useEffect(() => {
    if (!opening || !address) return;
    let live = true;
    callGuestRun("/room", { address }).then(
      ({ status, data }) => {
        if (!live) return;
        absorb(data);
        if (status !== 200 || !data.room) return stop(data.message ?? "The room could not be opened. Try again in a moment.");
        setRoom(data.room);
        setPending(false);
        update({ roomId: data.room.id, host: true });
        showRoomInUrl(data.room.id);
        setLink(data.room.id);
      },
      () => live && stop("The network request failed. Check your connection and try again."),
    );
    return () => {
      live = false;
    };
  }, [opening, address, absorb, stop, update]);

  /** Moving another visitor's auction along, one request at a time. */
  const driving = useRef(false);
  // In the room: say "still here" until the auction starts.
  const waiting = roomId !== null && runId === null && keys === "ready";
  useEffect(() => {
    if (!waiting || !address) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    let beats = 0;
    const beat = async () => {
      let delay = RETRY_MS;
      beats += 1;
      try {
        const { status, data } = await callGuestRun("/room", { address, roomId, ...(startNow ? { start: true } : {}) });
        if (!live) return;
        absorb(data);
        if (status === 200 && data.room) {
          setRoom(data.room);
          setPending(false);
          setBehind(data.behind ?? null);
          if (data.run) {
            setRun(data.run);
            update({ runId: data.run.id });
            return;
          }
          delay = pollMs(data.room.seats.length);
          // Someone has to keep the auction ahead moving if its own visitor left. Its first step spends gas on them, so not
          // that one. Not awaited: a step can take 40 s, and this page must keep saying that it is here.
          if (data.behind && data.room.host && data.behind.phase !== "preparing" && beats % 2 === 0 && !driving.current) {
            driving.current = true;
            void callGuestRun("/advance", { runId: data.behind.id })
              .catch(() => null)
              .finally(() => (driving.current = false));
          }
        } else if (data.error === "guest_run_unavailable") return stop(data.message ?? "Guest bidding is paused.");
        else if (data.error === "busy") delay = 2_000;
        else if (data.error !== "quota_exhausted" && isRateLimited(status)) delay = RATE_LIMITED_MS;
        else if (status < 500) return stop(data.message ?? "You left this room. Take a new seat to come back.");
      } catch {
        // Offline for a moment: ask again.
      }
      if (live) timer = setTimeout(() => void beat(), delay);
    };
    void beat();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [waiting, address, roomId, startNow, returns, absorb, stop, update]);

  // In the auction: any of the friends' pages moves it along; the server's lease makes that safe.
  const people = run?.sellers.length ?? 3;
  useEffect(() => {
    if (!runId || finished) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      let delay = pollMs(people);
      try {
        const { status, data } = await callGuestRun("/advance", { runId });
        if (!live) return;
        absorb(data);
        if (status === 200 && data.run) setRun(data.run);
        else if (status === 404) return stop("That auction is no longer stored. Open a new room.");
        else if (isRateLimited(status)) delay = RATE_LIMITED_MS;
      } catch {
        delay = RETRY_MS;
      }
      if (live) timer = setTimeout(() => void poll(), delay);
    };
    void poll();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [runId, finished, people, returns, absorb, stop]);

  const toNewRoom = () => {
    showRoomInUrl(null);
    setLink(null);
    stop(null);
  };
  const leave = () => {
    if (roomId && address) void sendLeave(roomId, address);
    if (room ? room.host : session?.host) toNewRoom();
    else stop(null); // still invited: they may come back with another price
  };

  const inRoom = session !== null && room !== null;
  return (
    <div className="mt-8 grid items-start gap-6 lg:grid-cols-[1.15fr_0.85fr]">
      {session && runId ? (
        <Auction key={runId} session={session} run={run?.id === runId ? run : null} skew={skew} takeFocus={submitted} update={update} onReset={toNewRoom} />
      ) : inRoom && !pending ? (
        <Lobby room={room} price={BigInt(session.price)} behind={behind} skew={skew} starting={startNow} onStart={() => setStartNow(true)} onLeave={leave} />
      ) : (
        <JoinForm
          key={link ? "join" : "open"}
          invited={link !== null}
          initialPrice={session?.price ?? null}
          busy={session !== null}
          keys={keys === "ready" || !session ? null : keys === "error" ? "failed" : "loading"}
          notice={notice}
          onCancel={leave}
          onOwnRoom={toNewRoom}
          onSolo={onSolo}
          onSubmit={(price) => {
            const s = { ...newGuestSession(price), roomId: link };
            if (link) saveGuestSession(s); // a room to be opened is saved once it exists
            setSession(s);
            setPending(true);
            setSubmitted(true);
            setNotice(null);
            loadKeys(); // already loaded or loading: does nothing
          }}
        />
      )}
      <WhoSees friends />
    </div>
  );
}

function JoinForm({
  invited,
  initialPrice,
  busy,
  keys,
  notice,
  onSubmit,
  onCancel,
  onOwnRoom,
  onSolo,
}: {
  invited: boolean;
  initialPrice: string | null;
  busy: boolean;
  /** Set while the seat waits for the encryption keys. */
  keys: "loading" | "failed" | null;
  notice: string | null;
  onSubmit: (price: bigint) => void;
  onCancel: () => void;
  onOwnRoom: () => void;
  onSolo: () => void;
}) {
  const price = usePriceInput(initialPrice, FRIENDS_MAX_PRICE);
  return (
    <Card className="p-6 sm:p-8" data-testid="room-form">
      <h2 className="font-display text-2xl font-medium">{invited ? "You are invited to bid" : "Bid against your friends"}</h2>
      <p className="mt-2 max-w-xl text-[15px] leading-relaxed text-ink-2">
        {invited
          ? "Each person in this room types a price for the same report. The lowest one wins, and the losing prices stay secret for good."
          : "Open a room and send the link to one or two people. You bid only against each other: no demo supplier takes part."}
      </p>
      <form
        className="mt-5"
        onSubmit={(e) => {
          e.preventDefault();
          if (price.units !== undefined && !busy) onSubmit(price.units);
        }}
      >
        <PriceField price={price} disabled={busy} hint={`The lowest bid wins and is paid exactly what it asked. To keep the test budget small, rooms take prices up to ${formatToken(FRIENDS_MAX_PRICE)}.`} />
        <div className="mt-6 flex flex-wrap items-center gap-3">
          <Button type="submit" variant="seal" size="lg" busy={busy && keys !== "failed"} disabled={busy || price.units === undefined} data-testid="room-submit">
            {keys === "loading" ? "Preparing encryption…" : busy && !keys ? (invited ? "Taking a seat…" : "Opening the room…") : invited ? "Take my seat" : "Open a room"}
          </Button>
          {busy ? (
            <Button variant="ghost" onClick={onCancel}>
              Cancel
            </Button>
          ) : (
            <Button variant="ghost" onClick={invited ? onOwnRoom : onSolo}>
              {invited ? "Open my own room" : "Bid against the demo suppliers"}
            </Button>
          )}
        </div>
      </form>
      <div aria-live="polite" className="mt-4 text-[14px]">
        {keys === "loading" && <p className="text-ink-2">Loading the encryption keys. You take your seat when they are ready.</p>}
        {keys === "failed" && (
          <p className="text-seal-ink">
            The encryption keys could not be loaded. If you opened this link inside a chat app, open it in Safari or Chrome instead.{" "}
            <Button size="sm" variant="outline" onClick={loadKeys}>
              Try again
            </Button>
          </p>
        )}
        {notice && <p className="text-seal-ink">{notice}</p>}
      </div>
      <p className="mt-6 border-t border-line pt-4 text-[13px] leading-relaxed text-muted">
        This tab creates a throwaway test wallet and the demo buyer sends it a little test gas. All tokens are testnet tokens with no value. The buyer is a
        script run by the Stipend team.
      </p>
    </Card>
  );
}

function CopyLink({ link, primary }: { link: string; primary: boolean }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      variant={primary ? "ink" : "outline"}
      onClick={() => {
        void navigator.clipboard?.writeText(link).then(() => {
          setCopied(true);
          setTimeout(() => setCopied(false), 2_000);
        });
      }}
    >
      {copied ? "Copied" : "Copy link"}
    </Button>
  );
}

function Lobby({
  room,
  price,
  behind,
  skew,
  starting,
  onStart,
  onLeave,
}: {
  room: RoomView;
  price: bigint;
  behind: LiveRun | null;
  skew: number;
  starting: boolean;
  onStart: () => void;
  onLeave: () => void;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => heading.current?.focus({ preventScroll: true }), []);
  const now = useTicker(behind !== null, 1000);
  const left = behind?.deadline ? Math.round(behind.deadline - (now / 1000 + skew)) : null;
  const link = inviteLink(room.id);
  const free = room.capacity - room.seats.length;
  const here = room.seats.filter((s) => s.you || s.present).length;
  const canShare = typeof navigator.share === "function";
  return (
    <Card className="p-6 sm:p-8" data-testid="room-lobby">
      <h2 ref={heading} tabIndex={-1} className="font-display text-2xl font-medium outline-none">
        {room.host ? "Your room is open" : "You have a seat"}
      </h2>
      <p className="mt-2 max-w-xl text-[15px] leading-relaxed text-ink-2">
        The auction starts by itself when three people are here. With two, the host can start it. Keep this page open and in front.
      </p>
      {free > 0 && (
        <div className="mt-5">
          <label htmlFor="room-link" className="text-[13px] font-medium text-ink-2">
            Invite link
          </label>
          <div className="mt-1.5 flex flex-wrap items-center gap-2">
            <input id="room-link" readOnly value={link} onFocus={(e) => e.target.select()} className={cx(inputClass, "min-w-0 flex-1 basis-56 font-mono text-[16px]! sm:text-[13px]!")} />
            {canShare && (
              <Button onClick={() => void navigator.share({ title: "Bid against me", url: link }).catch(() => {})}>
                Share
              </Button>
            )}
            <CopyLink link={link} primary={!canShare} />
          </div>
          {room.host && here < 2 && (
            <p className="mt-2 max-w-xl text-[13px] leading-relaxed text-muted">
              Trying this alone? Paste the link into a second browser window next to this one, type another price there, then press &ldquo;Start with two&rdquo; here.
            </p>
          )}
        </div>
      )}
      <ol className="mt-5 divide-y divide-line" aria-live="polite" data-testid="room-seats">
        {room.seats.map((s, i) => (
          <StepRow
            key={i}
            status={s.you || s.present ? "done" : "warn"}
            label={s.you ? `Seat ${i + 1}: you` : s.present ? `Seat ${i + 1}: here, with a price` : `Seat ${i + 1}: away`}
            detail={s.you ? `Your price is ${formatToken(price)}. It has not left this browser.` : s.present ? undefined : "Their page is closed or in the background."}
          />
        ))}
        {Array.from({ length: free }, (_, i) => (
          <StepRow key={`free-${i}`} status={i === 0 ? "running" : "pending"} label={`Seat ${room.seats.length + i + 1}: waiting for someone to open the link`} />
        ))}
      </ol>
      <div className="mt-5 flex flex-wrap items-center gap-3">
        {room.host && (starting || (here === 2 && !behind)) && (
          <Button onClick={onStart} busy={starting} disabled={starting} data-testid="room-start">
            {starting ? "Starting…" : "Start with two"}
          </Button>
        )}
        <Button variant="ghost" onClick={onLeave}>
          {room.host ? "Close the room" : "Leave"}
        </Button>
      </div>
      <div aria-live="polite" className="mt-3 text-[14px] text-ink-2">
        {behind && (
          <p>
            Another auction is running. Yours starts when it ends.
            {left !== null && left > 0 && <span aria-hidden> About {seconds(left + 25)} left.</span>}
          </p>
        )}
        {starting && here < 2 && <p>Starting as soon as somebody else is on the page.</p>}
      </div>
    </Card>
  );
}
