"use client";
/**
 * "Bid in a sealed auction": the visitor is one of three sellers in a real StipendRFQ round on chain 97, with no wallet
 * extension. This tab makes a throwaway wallet, encrypts the price, submits it, and decrypts its own payout after
 * settlement. The server (lib/server/guest-run.ts) plays the buyer and never receives the price.
 */
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { LiveRun } from "@/lib/server/live-run";
import { formatDate } from "@/lib/format";
import { isRateLimited } from "@/lib/http";
import { SETTLED, TERMINAL, callGuestRun, loadKeys, seconds } from "@/lib/rfq/guest-api";
import type { ApiView } from "@/lib/rfq/guest-api";
import { guestAddressOf, loadGuestSession, saveGuestSession, sessionToStart } from "@/lib/rfq/guest-session";
import type { GuestSession } from "@/lib/rfq/guest-session";
import { useMounted, useTicker } from "../client-ui";
import { useFheState } from "../fhe-status";
import { Button, Card, Eyebrow } from "../ui";
import { Auction } from "./guest-auction-card";
import { PriceField, usePriceInput } from "./guest-price-field";
import { FRIENDS_URL, FriendSeat, opensRooms } from "./guest-room";
import { WhoSees } from "./guest-who-sees";
import { PastAuction } from "./past-auction";

const POLL_MS = 4_000;
const MAX_PRICE = 100_000_000n; // 100.00

export function GuestAuction() {
  const mounted = useMounted();
  return (
    <div className="mx-auto max-w-6xl px-4 py-10 sm:px-6 md:py-14">
      <Eyebrow>Live on BNB Smart Chain testnet · no wallet needed</Eyebrow>
      <h1 className="text-balance mt-3 max-w-3xl font-display text-4xl font-medium tracking-tight sm:text-5xl">Take a seat. Bid a price your rivals can&apos;t read.</h1>
      {mounted ? (
        <Rivals />
      ) : (
        <>
          <Intro friends={false} />
          <div className="mt-8 min-h-[420px]" />
        </>
      )}
    </div>
  );
}

function Intro({ friends }: { friends: boolean }) {
  return (
    <p className="mt-4 max-w-2xl text-[16px] leading-relaxed text-ink-2">
      A scripted buyer wants one market report. {friends ? "You and the people you invite are the only sellers." : "Two demo suppliers are bidding, and the third seat is yours."}{" "}
      Your price is encrypted in this browser; the contract picks the lowest bid without decrypting any of them.{" "}
      <Link href="/#claude" className="underline decoration-line-2 underline-offset-4 hover:decoration-ink">
        See Claude as the buyer
      </Link>
      .
    </p>
  );
}

/**
 * Who the visitor bids against: the demo suppliers, or friends in a room. Most visitors are alone, so the page never asks:
 * the room is a line of text under the form and after a result, and opens directly by /try?friends or an invite link.
 */
function Rivals() {
  const [friends, setFriends] = useState(() => opensRooms() || Boolean(loadGuestSession()?.roomId));
  const change = (to: boolean) => {
    window.history.replaceState(null, "", to ? FRIENDS_URL : "/try");
    window.scrollTo(0, 0);
    setFriends(to);
  };
  return (
    <>
      <Intro friends={friends} />
      {friends ? <FriendSeat onSolo={() => change(false)} /> : <Seat onFriends={() => change(true)} />}
    </>
  );
}

function Seat({ onFriends }: { onFriends: () => void }) {
  const [session, setSession] = useState<GuestSession | null>(() => {
    const s = loadGuestSession();
    return s?.roomId ? null : s;
  });
  const [run, setRun] = useState<LiveRun | null>(null);
  const [status, setStatus] = useState<ApiView | null>(null);
  const [clockSkew, setClockSkew] = useState(0);
  /** Another visitor's auction we are waiting for. */
  const [queuedBehind, setQueuedBehind] = useState<LiveRun | null>(null);
  const [starting, setStarting] = useState(false);
  /** A seat is wanted (pressed start, or a reload before the server's answer) but not asked for until the keys are loaded:
   *  bidding lasts 90 seconds, and a slow download must not use them up. */
  const [wanted, setWanted] = useState(() => Boolean(session && !session.runId));
  const keys = useFheState().phase;
  const [notice, setNotice] = useState<string | null>(null);
  /** The visitor pressed start on this page (not a reload): then the auction card takes over the focus. */
  const [submitted, setSubmitted] = useState(false);

  const update = useCallback((patch: Partial<GuestSession>) => {
    setSession((s) => {
      if (!s) return s;
      const next = { ...s, ...patch };
      saveGuestSession(next);
      return next;
    });
  }, []);
  const absorb = useCallback((v: ApiView) => {
    if (v.serverTime) setClockSkew(v.serverTime - Date.now() / 1000);
  }, []);

  const refreshStatus = useCallback(async () => {
    try {
      const { data } = await callGuestRun("");
      absorb(data);
      setStatus(data);
    } catch {
      setStatus((s) => s ?? { available: true });
    }
  }, [absorb]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- state is set after the fetch resolves
    void refreshStatus();
  }, [refreshStatus]);

  /**
   * Asks for a seat. The same address always gets the same run back, so asking again is safe. `queued`: we already hold a
   * place in the queue and keep it through a dropped request; only a refusal (quota, pause) ends it. An answer that arrives
   * after the visitor left or bid again is ignored; a seat it gave closes by itself (GUEST_ABANDONED_MS).
   */
  const generation = useRef(0);
  const start = useCallback(
    async (s: GuestSession, queued = false): Promise<"seated" | "retry" | "stopped" | LiveRun> => {
      const mine = generation.current;
      const stale = () => generation.current !== mine;
      setStarting(true);
      try {
        const { status: code, data } = await callGuestRun("", { address: guestAddressOf(s) });
        if (stale()) return "stopped";
        absorb(data);
        if ((code === 200 || code === 201) && data.run) {
          const next = { ...s, runId: data.run.id };
          saveGuestSession(next);
          setSession(next);
          setRun(data.run);
          setQueuedBehind(null);
          setNotice(null);
          return "seated";
        }
        if (data.error === "seat_taken" && data.run) {
          setQueuedBehind(data.run);
          setNotice(null);
          return data.run;
        }
        const passing = code === 409 || (code >= 500 && data.error !== "guest_run_unavailable") || (isRateLimited(code) && data.error !== "quota_exhausted");
        if (passing && queued) return "retry";
        setQueuedBehind(null);
        setNotice(data.message ?? "The auction could not start. Try again in a moment.");
        if (!passing) {
          // Refused: forget the wallet, so that a later reload does not start an auction nobody asked for.
          saveGuestSession(null);
          setSession(null);
          void refreshStatus();
        }
        return "stopped";
      } catch {
        if (stale()) return "stopped";
        if (queued) return "retry";
        setNotice("The network request failed. Check your connection and try again.");
        return "stopped";
      } finally {
        if (!stale()) setStarting(false);
      }
    },
    [absorb, refreshStatus],
  );

  // Asking again after a reload uses the same wallet, so it gets our run or our place back.
  useEffect(() => {
    if (!wanted || keys !== "ready" || !session) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- hands the request over once the encryption keys are loaded
    setWanted(false);
    void start(session);
  }, [wanted, keys, session, start]);

  // Poll the run: ours, or the one we are queued behind (any page may advance a run; the server lease makes it safe).
  const watchId = session?.runId ?? queuedBehind?.id ?? null;
  const finished = Boolean(session?.runId && run && run.id === session.runId && TERMINAL.has(run.phase));
  useEffect(() => {
    if (!watchId || finished || !session) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    let ahead = session?.runId ? null : queuedBehind;
    const poll = async () => {
      let delay = POLL_MS;
      // The run ahead is over, or its visitor may have left before it opened: ask for the seat instead of driving it.
      if (ahead && (ahead.phase === "preparing" || TERMINAL.has(ahead.phase))) {
        const answer = await start(session, true);
        if (!live || answer === "seated" || answer === "stopped") return;
        if (answer === "retry") delay = 8_000;
        else ahead = answer; // still queued; another run id restarts this effect
        timer = setTimeout(() => void poll(), delay);
        return;
      }
      try {
        const { status: code, data } = await callGuestRun("/advance", { runId: watchId });
        if (!live) return;
        absorb(data);
        const ours = session?.runId === watchId;
        if (code === 200 && data.run) {
          if (ours) setRun(data.run);
          else {
            ahead = data.run;
            setQueuedBehind(data.run);
            if (TERMINAL.has(data.run.phase)) delay = 1_000;
          }
        } else if (code === 404) {
          if (ours) {
            saveGuestSession(null);
            setSession(null);
            setRun(null);
            setNotice("That auction is no longer stored. Start a new one.");
            return;
          }
          if (ahead) ahead = { ...ahead, phase: "failed" }; // no longer stored: the seat is free
          delay = 1_000;
        } else if (isRateLimited(code)) delay = 12_000;
      } catch {
        delay = 8_000;
      }
      if (live) timer = setTimeout(() => void poll(), delay);
    };
    void poll();
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // `session` and `queuedBehind` are read once per watched run; their other changes must not restart the poll.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [watchId, finished, absorb, start]);

  const reset = () => {
    generation.current += 1;
    setStarting(false);
    setWanted(false);
    saveGuestSession(null);
    setSession(null);
    setRun(null);
    setQueuedBehind(null);
    setNotice(null);
    setSubmitted(false);
    void refreshStatus();
  };

  const inAuction = Boolean(session?.runId);
  return (
    <div className="mt-8 grid items-start gap-6 lg:grid-cols-[1.15fr_0.85fr]">
      {inAuction && session ? (
        <Auction key={session.runId} session={session} run={run?.id === session.runId ? run : null} skew={clockSkew} takeFocus={submitted} update={update} onReset={reset} onFriends={onFriends} />
      ) : (
        <div className="space-y-6">
          <BidForm
            status={status}
            busy={wanted || starting || queuedBehind !== null}
            keys={!wanted ? null : keys === "error" ? "failed" : "loading"}
            queuedBehind={queuedBehind}
            skew={clockSkew}
            notice={notice}
            onCancel={reset}
            onFriends={onFriends}
            initialPrice={session?.price ?? null}
            onBid={(price) => {
              generation.current += 1;
              const s = sessionToStart(session, price);
              setSubmitted(true);
              setNotice(null);
              saveGuestSession(s);
              setSession(s);
              setWanted(true);
              loadKeys(); // already loaded or loading: does nothing
            }}
          />
          <PastAuction />
        </div>
      )}
      <WhoSees />
    </div>
  );
}

function BidForm({
  status,
  busy,
  keys,
  queuedBehind,
  skew,
  notice,
  initialPrice,
  onBid,
  onCancel,
  onFriends,
}: {
  status: ApiView | null;
  busy: boolean;
  /** Set while the start waits for the encryption keys. */
  keys: "loading" | "failed" | null;
  queuedBehind: LiveRun | null;
  skew: number;
  notice: string | null;
  initialPrice: string | null;
  onBid: (price: bigint) => void;
  onCancel: () => void;
  onFriends: () => void;
}) {
  const price = usePriceInput(initialPrice, MAX_PRICE);
  const now = useTicker(queuedBehind !== null, 1000);
  const unavailable = status?.available === false;
  const quota = status?.quota ?? null;
  const usedUp = quota !== null && quota.yourRemaining <= 0;
  const biddingLeft = queuedBehind?.deadline ? Math.round(queuedBehind.deadline - (now / 1000 + skew)) : null;
  const closing = queuedBehind !== null && ((biddingLeft !== null && biddingLeft <= 0) || SETTLED.has(queuedBehind.phase) || TERMINAL.has(queuedBehind.phase));
  return (
    <Card className="p-6 sm:p-8" data-testid="guest-bid-form">
      <h2 className="font-display text-2xl font-medium">Your sealed bid</h2>
      <form
        className="mt-5"
        onSubmit={(e) => {
          e.preventDefault();
          if (price.units !== undefined && !busy && !unavailable && !usedUp) onBid(price.units);
        }}
      >
        <PriceField
          price={price}
          disabled={busy}
          hint="Your rivals bid somewhere between 1.20 and 1.87. The lowest bid wins and is paid exactly what it asked. The buyer's spending limit is encrypted: no seller can read it."
        />
        <div className="mt-6 flex flex-wrap items-center gap-3">
          <Button type="submit" variant="seal" size="lg" busy={busy && keys !== "failed"} disabled={busy || price.units === undefined || unavailable || usedUp} data-testid="guest-start">
            {queuedBehind ? "Waiting for your turn" : keys === "loading" ? "Preparing encryption…" : busy && !keys ? "Starting…" : "Encrypt my bid and start"}
          </Button>
          {queuedBehind && (
            <Button variant="ghost" onClick={onCancel}>
              Leave the queue
            </Button>
          )}
          {keys && (
            <Button variant="ghost" onClick={onCancel}>
              Cancel
            </Button>
          )}
          {!busy && <span className="text-[13px] text-muted">Takes about 2 minutes</span>}
        </div>
      </form>
      <div aria-live="polite" className="mt-4 text-[14px]">
        {queuedBehind && (
          <p className="text-ink-2">
            {closing
              ? "The previous auction is being settled. Keep this tab open: yours starts right after."
              : "Another visitor is bidding right now. Keep this tab open: your auction starts when theirs ends."}
            {/* Ticks every second, so it stays out of the live announcement. */}
            {!closing && biddingLeft !== null && <span aria-hidden> About {seconds(biddingLeft + 25)} left.</span>}
          </p>
        )}
        {keys === "loading" && (
          <p className="text-ink-2">
            Loading the encryption keys. Your auction opens when they are ready, so a slow connection does not use up your bidding time.
          </p>
        )}
        {keys === "failed" && (
          <p className="text-seal-ink">
            The encryption keys could not be loaded, so no auction was started.{" "}
            <Button size="sm" variant="outline" onClick={loadKeys}>
              Try again
            </Button>
          </p>
        )}
        {notice && <p className="text-seal-ink">{notice}</p>}
        {!notice && unavailable && (
          <p className="text-ink-2">
            Guest bidding is paused right now. You can still <InlineLink href="/procurement#sealed-auction">step through a recorded auction</InlineLink>.
          </p>
        )}
        {!notice && !unavailable && usedUp && quota && (
          <p className="text-ink-2">
            {quota.usedToday >= quota.dailyLimit
              ? "Today's guest auctions are used up"
              : quota.tooManyStarts
                ? "Too many auctions from your network stopped before opening today"
                : "You have used your guest auctions for today"}
            . More open{" "}
            {formatDate(Math.floor(Date.parse(quota.resetsAt) / 1000))}. Meanwhile, <InlineLink href="/procurement">watch a live purchase</InlineLink>.
          </p>
        )}
      </div>
      <p className="mt-6 border-t border-line pt-4 text-[13px] leading-relaxed text-muted">
        This tab creates a throwaway test wallet and the demo buyer sends it a little test gas. All tokens are testnet tokens with no value. The two rivals
        are demo suppliers run by the Stipend team.
        {!busy && (
          <>
            {" "}
            Want rivals we don&apos;t run?{" "}
            <Button variant="quiet" onClick={onFriends} data-testid="guest-open-room">
              Open a room
            </Button>{" "}
            for a friend, or for yourself in a second window.
          </>
        )}
      </p>
    </Card>
  );
}

function InlineLink({ href, children }: { href: string; children: ReactNode }) {
  return (
    <Link href={href} className="underline decoration-seal/40 underline-offset-4 hover:decoration-seal">
      {children}
    </Link>
  );
}
