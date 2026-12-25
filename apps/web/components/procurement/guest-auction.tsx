"use client";
/**
 * "Bid in a sealed auction": the visitor is one of three sellers in a real StipendRFQ round on chain 97, with no wallet
 * extension. This tab makes a throwaway wallet, encrypts the price, submits it, and decrypts its own payout after
 * settlement. The server (lib/server/guest-run.ts) plays the buyer and never receives the price.
 */
import Link from "next/link";
import { formatUnits } from "viem";
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { LiveRun, LiveRunPhase } from "@/lib/server/live-run";
import { publicClient } from "@/lib/chain";
import { ADDRESSES, TOKEN_SYMBOL, txUrl } from "@/lib/config";
import { startWarmUp } from "@/lib/fhe-runtime";
import { errorMessage, formatDate, formatToken, parseTokenInput, tokenInputError } from "@/lib/format";
import { RATE_LIMITED_MESSAGE, isRateLimited } from "@/lib/http";
import { cancelExplanation } from "@/lib/rfq/live-run-copy";
import { guestAddressOf, guestSeller, guestVerdict, loadGuestSession, saveGuestSession, sessionToStart } from "@/lib/rfq/guest-session";
import type { GuestSession } from "@/lib/rfq/guest-session";
import type { RoleSeller } from "@/lib/rfq/role-view";
import { SealedValue, StepRow, useMounted, useTicker } from "../client-ui";
import type { RowStatus } from "../client-ui";
import { useFheState } from "../fhe-status";
import { AddressLink, Badge, Button, Card, ExternalLink, Eyebrow, Field, Spinner, cx, inputClass } from "../ui";
import { RoleView } from "./role-view";

const API = "/api/procurement/guest-run";
const POLL_MS = 4_000;
const TERMINAL: ReadonlySet<LiveRunPhase> = new Set(["done", "failed", "cancelled"]);
const SETTLED: ReadonlySet<LiveRunPhase> = new Set(["delivering", "done"]);
const GUEST = "guest";
/** Do not start encrypting with less than this left: the transaction could miss the on-chain deadline. */
const MIN_SECONDS_TO_BID = 12;
const MAX_PRICE = 100_000_000n; // 100.00
/** Zama's testnet decryption usually answers within seconds, but has taken many minutes: say so, and keep asking this long. */
const SLOW_DECRYPT_MS = 20_000;
const GIVE_UP_DECRYPT_MS = 15 * 60_000;

interface ApiView {
  readonly run?: LiveRun | null;
  readonly serverTime?: number;
  readonly error?: string;
  readonly message?: string;
  readonly available?: boolean;
  readonly quota?: { readonly yourRemaining: number; readonly usedToday: number; readonly dailyLimit: number; readonly tooManyStarts?: boolean; readonly resetsAt: string } | null;
}

async function call(path: string, body?: object): Promise<{ status: number; data: ApiView }> {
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

const shortName = (name: string) => name.replace(/\s*\((Hosted|Local) Demo Provider\)/, "");
const loadKeys = () => void startWarmUp(publicClient()).catch(() => {}); // the outcome is read from the FHE store
const seconds = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

export function GuestAuction() {
  const mounted = useMounted();
  return (
    <div className="mx-auto max-w-6xl px-4 py-10 sm:px-6 md:py-14">
      <Eyebrow>Live on BNB Smart Chain testnet · no wallet needed</Eyebrow>
      <h1 className="text-balance mt-3 max-w-3xl font-display text-4xl font-medium tracking-tight sm:text-5xl">Take a seat. Bid a price your rivals can&apos;t read.</h1>
      <p className="mt-4 max-w-2xl text-[16px] leading-relaxed text-ink-2">
        A scripted buyer wants one market report. Two demo suppliers are bidding, and the third seat is yours. Your price is encrypted in this browser;
        the contract picks the lowest bid without decrypting any of them.
      </p>
      {mounted ? <Seat /> : <div className="mt-8 min-h-[420px]" />}
    </div>
  );
}

function Seat() {
  const [session, setSession] = useState<GuestSession | null>(() => loadGuestSession());
  const [run, setRun] = useState<LiveRun | null>(null);
  const [status, setStatus] = useState<ApiView | null>(null);
  const [clockSkew, setClockSkew] = useState(0);
  /** Another visitor's auction we are waiting for. */
  const [queuedBehind, setQueuedBehind] = useState<LiveRun | null>(null);
  const [starting, setStarting] = useState(false);
  /** A seat is wanted (pressed start, or a reload before the server's answer) but not asked for until the keys are loaded:
   *  bidding lasts two minutes, and a slow download must not use them up. */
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
      const { data } = await call("");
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
        const { status: code, data } = await call("", { address: guestAddressOf(s) });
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
        const { status: code, data } = await call("/advance", { runId: watchId });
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
        <Auction key={session.runId} session={session} run={run?.id === session.runId ? run : null} skew={clockSkew} takeFocus={submitted} update={update} onReset={reset} />
      ) : (
        <BidForm
          status={status}
          busy={wanted || starting || queuedBehind !== null}
          keys={!wanted ? null : keys === "error" ? "failed" : "loading"}
          queuedBehind={queuedBehind}
          skew={clockSkew}
          notice={notice}
          onCancel={reset}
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
}) {
  const [input, setInput] = useState(() => (initialPrice ? formatUnits(BigInt(initialPrice), 6) : "1.40"));
  /** The field starts filled in, so typing should replace the price. Safari drops that selection on mouse up unless prevented. */
  const justFocused = useRef(false);
  const now = useTicker(queuedBehind !== null, 1000);
  const units = parseTokenInput(input);
  const error = tokenInputError(input) ?? (units !== undefined && units > MAX_PRICE ? "At most 100.00." : undefined);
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
          if (units !== undefined && !error && !busy && !unavailable && !usedUp) onBid(units);
        }}
      >
        <Field
          label={`Your price for the report, in ${TOKEN_SYMBOL}`}
          htmlFor="guest-price"
          error={error}
          hint="Your rivals bid somewhere between 1.20 and 1.87. The lowest bid wins and is paid exactly what it asked."
        >
          <input
            id="guest-price"
            inputMode="decimal"
            autoComplete="off"
            value={input}
            disabled={busy}
            aria-invalid={Boolean(error)}
            aria-describedby={error ? "guest-price-error" : "guest-price-hint"}
            onFocus={(e) => {
              justFocused.current = true;
              e.target.select();
            }}
            onMouseUp={(e) => {
              if (justFocused.current) e.preventDefault();
              justFocused.current = false;
            }}
            onChange={(e) => setInput(e.target.value)}
            className={cx(inputClass, "tabular h-14 max-w-[220px] font-mono text-2xl!")}
          />
        </Field>
        <div className="mt-6 flex flex-wrap items-center gap-3">
          <Button type="submit" variant="seal" size="lg" busy={busy && keys !== "failed"} disabled={busy || Boolean(error) || unavailable || usedUp} data-testid="guest-start">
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
          {!busy && <span className="text-[13px] text-muted">Takes about 3 minutes</span>}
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

type Local = { readonly phase: "idle" | "encrypting" | "sending" | "error"; readonly message?: string; readonly slow?: boolean };

function Auction({
  session,
  run,
  skew,
  takeFocus,
  update,
  onReset,
}: {
  session: GuestSession;
  run: LiveRun | null;
  skew: number;
  takeFocus: boolean;
  update: (patch: Partial<GuestSession>) => void;
  onReset: () => void;
}) {
  const fhe = useFheState();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (takeFocus) heading.current?.focus({ preventScroll: true });
  }, [takeFocus]);
  const phase = run?.phase ?? "preparing";
  const over = TERMINAL.has(phase);
  const now = useTicker(!over, 1000) / 1000 + skew;
  const left = run?.deadline ? Math.max(0, Math.round(run.deadline - now)) : null;
  const [bid, setBid] = useState<Local>({ phase: "idle" });
  const [reveal, setReveal] = useState<Local>({ phase: "idle" });
  const price = BigInt(session.price);

  const rfqId = run?.rfqId ?? null;
  const guestQuote = run?.quotes.find((q) => q.providerId === GUEST);
  const rivals = run?.quotes.filter((q) => q.providerId !== GUEST) ?? [];
  const onChain = guestQuote?.status === "submitted";
  const settled = SETTLED.has(phase);
  const biddingOpen = (phase === "quoting" || phase === "waiting") && left !== null && left > 0;

  // Submit the sealed bid as soon as the RFQ is open. The ref makes it once per attempt, also under StrictMode.
  const bidding = useRef(false);
  const submit = useCallback(async () => {
    if (bidding.current || !rfqId) return;
    bidding.current = true;
    setBid({ phase: "encrypting" });
    try {
      const seller = await guestSeller(session);
      const res = await seller.submitQuote(BigInt(rfqId), price, {
        onSubmitted: (hash) => {
          update({ quoteTx: hash });
          setBid({ phase: "sending" });
        },
      });
      update({ quoteTx: res.txHash, quoteHandle: res.quoteHandle });
      setBid({ phase: "idle" });
    } catch (e) {
      setBid({ phase: "error", message: errorMessage(e) });
    } finally {
      bidding.current = false;
    }
  }, [rfqId, session, price, update]);
  const canBid = biddingOpen && left >= MIN_SECONDS_TO_BID && !session.quoteTx && !onChain;
  const autoBid = canBid && bid.phase === "idle";
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- starts the async submission once the RFQ opens
    if (autoBid) void submit();
  }, [autoBid, submit]);

  // After settlement, decrypt our own payout. Zama's gateway may need a few seconds to see the new permission.
  const revealing = useRef(false);
  const decrypt = useCallback(async () => {
    if (revealing.current || !rfqId) return;
    revealing.current = true;
    setReveal({ phase: "encrypting" });
    const slow = setTimeout(() => setReveal({ phase: "encrypting", slow: true }), SLOW_DECRYPT_MS);
    const giveUpAt = Date.now() + GIVE_UP_DECRYPT_MS;
    try {
      const seller = await guestSeller(session);
      for (let attempt = 1; ; attempt++) {
        try {
          const res = await seller.verifyOwnPayout(BigInt(rfqId));
          update({ payout: res.payout.toString() });
          setReveal({ phase: "idle" });
          return;
        } catch (e) {
          const unanswered = (e as { retryable?: unknown }).retryable === true;
          if (unanswered ? Date.now() >= giveUpAt : attempt >= 5) throw e;
          await new Promise((r) => setTimeout(r, 3_000));
        }
      }
    } catch (e) {
      setReveal({ phase: "error", message: errorMessage(e) });
    } finally {
      clearTimeout(slow);
      revealing.current = false;
    }
  }, [rfqId, session, update]);
  const autoReveal = settled && onChain && session.payout === null && reveal.phase === "idle";
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- starts the async decryption once settled
    if (autoReveal) void decrypt();
  }, [autoReveal, decrypt]);

  const bidsPublished = settled && Boolean(run?.sealedBids);
  const missed = Boolean(run) && !onChain && (settled || phase === "settling" || (left === 0 && phase === "waiting" && !session.quoteTx));
  /** Settled and bids published, but Zama has not answered our decryption: say what the published bids already imply. */
  const awaitingPayout = settled && onChain && session.payout === null && bidsPublished && (reveal.slow === true || reveal.phase === "error");
  const showResult = settled && (missed || session.payout !== null) && (bidsPublished || phase === "done");

  const row = (done: boolean, running: boolean): RowStatus => (done ? "done" : running && !over ? "running" : over ? "skipped" : "pending");
  const opened = Boolean(rfqId);
  const rivalsIn = rivals.filter((q) => q.status === "submitted").length;
  return (
    <div className="space-y-6">
      {showResult && run && <Result session={session} run={run} missed={missed} onReset={onReset} />}
      {awaitingPayout && run && <Expected price={price} run={run} />}
      {/* Wait for the suppliers' answers unless we won: until then the page does not know who was paid. */}
      {showResult && run && rfqId && (phase === "done" || (session.payout !== null && session.payout !== "0")) && <RoleView rfqId={rfqId} sellers={roleSellers(session, run, missed)} />}
      {(phase === "failed" || phase === "cancelled") && (
        <Card className="p-6" data-testid="guest-stopped">
          <h2 className="font-display text-2xl font-medium">This auction did not finish</h2>
          <p className="mt-2 text-[15px] text-ink-2">
            {phase === "cancelled" ? cancelExplanation(run?.cancelReason ?? null) : `${run?.error?.message ?? "The run stopped."} Nothing was paid.`} Every bid stays encrypted.
          </p>
          <Button className="mt-4" onClick={onReset}>
            Try again
          </Button>
        </Card>
      )}
      <Card className="p-6 sm:p-8" data-testid="guest-auction">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 ref={heading} tabIndex={-1} className="font-display text-2xl font-medium outline-none">{rfqId ? `Auction #${rfqId}` : "Your auction"}</h2>
          {biddingOpen ? <Badge tone="brass">Bidding closes in {seconds(left)}</Badge> : settled ? <Badge tone="moss">Settled on chain</Badge> : null}
        </div>
        <ol className="mt-4 divide-y divide-line" aria-live="polite">
          <StepRow
            status={row(opened, true)}
            label={opened ? "The buyer opened the auction and gave you a seat" : "The buyer is giving your throwaway wallet a seat"}
            detail={<AddressLink address={guestAddressOf(session)} label="your throwaway wallet" />}
            txHash={run?.txs.open ?? undefined}
          />
          <StepRow
            status={onChain || session.quoteHandle ? "done" : bid.phase === "error" ? "failed" : missed ? "warn" : row(false, opened)}
            label={
              onChain || session.quoteHandle
                ? "Your bid is on chain, encrypted"
                : missed
                  ? "Your bid did not arrive before the deadline"
                  : bid.phase === "sending" || session.quoteTx
                    ? "Sending your encrypted bid"
                    : bid.phase === "encrypting"
                      ? fhe.phase === "ready"
                        ? "Encrypting your price in this browser"
                        : "Loading the encryption keys, then encrypting your price"
                      : "Your price is encrypted in this browser"
            }
            detail={
              bid.phase === "error" ? (
                <>
                  {bid.message}{" "}
                  {canBid && (
                    <Button size="sm" variant="outline" onClick={() => void submit()}>
                      Try again
                    </Button>
                  )}
                </>
              ) : session.quoteHandle ? (
                <>
                  You typed {formatToken(price)}. The chain stores <SealedValue size="sm" state="sealed" handle={session.quoteHandle} />
                </>
              ) : undefined
            }
            txHash={session.quoteTx ?? undefined}
          />
          <StepRow
            status={row(rivals.length > 0 && rivalsIn === rivals.length, opened)}
            label={rivalsIn > 0 ? `${rivalsIn} of ${rivals.length} rivals have bid, also encrypted` : "Two rivals encrypt their own bids"}
            detail={
              rivalsIn > 0 ? (
                <span className="flex flex-wrap gap-x-4">
                  {rivals.map((q) =>
                    q.txHash ? (
                      <ExternalLink key={q.providerId} href={txUrl(q.txHash)}>
                        {shortName(q.providerName)}
                      </ExternalLink>
                    ) : null,
                  )}
                </span>
              ) : undefined
            }
          />
          <StepRow
            status={row(settled, phase === "settling" || (phase === "waiting" && left === 0))}
            label={settled ? "The contract picked the lowest bid without decrypting any" : "The contract compares the encrypted bids"}
            txHash={run?.txs.settle ?? undefined}
          />
          <StepRow
            // Decrypting goes on after the run itself is over, so it does not follow row()'s "over means skipped".
            status={session.payout !== null ? "done" : reveal.phase === "error" ? "failed" : settled && onChain ? "running" : row(false, false)}
            label={session.payout !== null ? "You decrypted your own payout" : settled && onChain ? "Decrypting your own payout" : "You decrypt your own payout"}
            detail={
              reveal.phase === "error" ? (
                <>
                  {reveal.message}{" "}
                  <Button size="sm" variant="outline" onClick={() => void decrypt()}>
                    Try again
                  </Button>
                </>
              ) : session.payout === null && reveal.slow ? (
                "This is taking longer than usual: Zama's testnet decryption service can be slow. Your auction is settled and nothing is lost. Keep this tab open and the page keeps asking."
              ) : undefined
            }
          />
        </ol>
        {run?.error && !over && <p className="mt-3 text-[13px] text-muted">{run.error.message}</p>}
      </Card>
    </div>
  );
}

/** Shown while our own payout cannot be decrypted yet. The published bids point to an outcome; only the payout proves it. */
function Expected({ price, run }: { price: bigint; run: LiveRun }) {
  const lowest = (run.sealedBids?.bids ?? []).map((b) => ({ name: shortName(b.providerName), price: BigInt(b.price) })).sort((a, b) => (a.price < b.price ? -1 : 1))[0];
  if (!lowest) return null;
  const beaten = lowest.price < price; // equal bids go to the visitor, who sits first
  return (
    <section className="rounded-[var(--radius-card)] border border-brass/40 bg-brass-wash p-6 sm:p-8" data-testid="guest-expected" aria-live="polite">
      <h2 className="font-display text-2xl font-medium">{beaten ? "It looks like you were outbid" : "It looks like you won"}</h2>
      <p className="mt-2 max-w-xl text-[15px] leading-relaxed text-ink-2">
        {beaten ? (
          <>
            {lowest.name} published a bid of <strong className="tabular text-ink">{formatToken(lowest.price)}</strong>, below your {formatToken(price)}.
          </>
        ) : (
          <>
            The lowest rival bid was <strong className="tabular text-ink">{formatToken(lowest.price)}</strong>, not below your {formatToken(price)}.
          </>
        )}{" "}
        The proof is your own payout, which this page could not decrypt yet.
      </p>
      {run.txs.settle && (
        <p className="mt-4 text-[14px]">
          <ExternalLink href={txUrl(run.txs.settle)}>See the settlement on BscScan</ExternalLink>
        </p>
      )}
    </section>
  );
}

/** What this page knows about each seller that bid: our own price and payout, and what the rivals published. */
function roleSellers(session: GuestSession, run: LiveRun, missed: boolean): RoleSeller[] {
  const known = run.sellers.flatMap((s): RoleSeller[] => {
    if (s.providerId === GUEST) {
      return missed ? [] : [{ address: s.seller, name: "You", you: true, price: BigInt(session.price), payout: session.payout === null ? null : BigInt(session.payout) }];
    }
    if (run.quotes.find((q) => q.providerId === s.providerId)?.status !== "submitted") return [];
    const bid = run.sealedBids?.bids.find((b) => b.providerId === s.providerId);
    const price = bid ? BigInt(bid.price) : null;
    const delivery = run.deliveries.find((d) => d.providerId === s.providerId)?.status;
    // First price: the paid seller receives exactly its own bid. A supplier delivers only after decrypting its payout.
    const payout = delivery === "delivered" ? price : delivery === "zero_payout" ? 0n : null;
    return [{ address: s.seller, name: shortName(s.providerName), you: false, price, payout }];
  });
  // One seller is paid at most, so once we know who, the others received 0.
  return known.some((s) => s.payout !== null && s.payout > 0n) ? known.map((s) => (s.payout === null ? { ...s, payout: 0n } : s)) : known;
}

const VERDICT = {
  won: { title: "You won the auction", tone: "border-moss/40 bg-moss-wash" },
  lost: { title: "You were outbid", tone: "border-line-2 bg-card" },
  unpaid: { title: "Nobody was paid this time", tone: "border-brass/40 bg-brass-wash" },
  unexplained: { title: "You were not paid", tone: "border-line-2 bg-card" },
  no_bid: { title: "Your bid missed the deadline", tone: "border-brass/40 bg-brass-wash" },
} as const;

function Result({ session, run, missed, onReset }: { session: GuestSession; run: LiveRun; missed: boolean; onReset: () => void }) {
  const price = BigInt(session.price);
  const payout = BigInt(session.payout ?? "0");
  const rivalBids = run.sealedBids?.bids ?? [];
  const paidRival = run.deliveries.find((d) => d.status === "delivered");
  const verdict = guestVerdict({ quoted: !missed, price, payout, rivals: rivalBids.map((b) => BigInt(b.price)), rivalPaid: Boolean(paidRival) });
  const bids = [
    ...(missed ? [] : [{ id: GUEST, name: "You", price }]),
    ...rivalBids.map((b) => ({ id: b.providerId, name: shortName(b.providerName), price: BigInt(b.price) })),
  ].sort((a, b) => (a.price < b.price ? -1 : a.price > b.price ? 1 : a.id === GUEST ? -1 : 1));
  const v = VERDICT[verdict];
  return (
    <section className={cx("rounded-[var(--radius-card)] border p-6 sm:p-8", v.tone)} data-testid="guest-result" data-verdict={verdict} aria-live="polite">
      <h2 className="font-display text-3xl font-medium">{v.title}</h2>
      <p className="mt-2 max-w-xl text-[15px] leading-relaxed text-ink-2">
        {verdict === "won" && (
          <>
            Your wallet received <strong className="tabular text-ink">{formatToken(payout)}</strong> {TOKEN_SYMBOL}. The buyer can read that amount
            too, because it paid it. On chain, your rivals can decrypt only their own zero.
          </>
        )}
        {verdict === "lost" && (
          <>
            Your payout decrypts to <strong className="tabular text-ink">0.00</strong>. Your losing price was never revealed: not to the buyer, the winner or
            this site&apos;s server.
          </>
        )}
        {verdict === "unpaid" && (
          <>
            Your payout decrypts to 0 although no published bid was lower. One of the buyer&apos;s encrypted limits, or its balance, stopped the payment. The
            contract moved 0 instead of reverting.
          </>
        )}
        {verdict === "unexplained" && <>Your payout decrypts to 0. The rivals&apos; bids are not available for this auction, so this page cannot tell you why.</>}
        {verdict === "no_bid" && <>The auction settled between the two rivals. Start another one and keep this tab open while it runs.</>}
      </p>
      {bids.length > 0 && (
        <table className="mt-5 w-full max-w-md text-[14px]">
          <caption className="pb-2 text-left text-[13px] text-muted">Your own bid, and the bids the demo suppliers published after settlement</caption>
          <tbody>
            {bids.map((b, i) => {
              const paid = b.id === GUEST ? payout > 0n : paidRival?.providerId === b.id;
              return (
                <tr key={b.id} className="border-t border-line-2/70">
                  <th scope="row" className={cx("py-2 text-left font-normal", b.id === GUEST && "font-semibold")}>
                    {b.name}
                  </th>
                  <td className="tabular py-2 text-right font-mono">{formatToken(b.price)}</td>
                  <td className="w-28 py-2 text-right">{paid ? <Badge tone="moss">Paid</Badge> : i === 0 && bids.length > 1 && !paidRival && run.phase !== "done" ? <Spinner className="ml-auto size-3.5" /> : null}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <div className="mt-6 flex flex-wrap items-center gap-3">
        <Button onClick={onReset} data-testid="guest-again">
          Bid again
        </Button>
        {run.txs.settle && <ExternalLink href={txUrl(run.txs.settle)}>See the settlement on BscScan</ExternalLink>}
      </div>
    </section>
  );
}

function WhoSees() {
  const rows: readonly [string, string][] = [
    ["You", "Your own price and your own payout."],
    ["The other sellers", "On chain, only their own price and payout."],
    ["The buyer", "Who won and what it paid. Never a losing price."],
    ["This site's server", "It plays the buyer and runs both rivals, so it knows their bids and, if you win, your price. If you lose, it never learns your price: your browser sends it only a wallet address."],
    ["Everyone else", "Which wallets were invited, who bid and when. On chain, every amount is ciphertext. After settlement this site publishes the two rivals' bids and who was paid."],
  ];
  return (
    <Card className="p-6" data-testid="guest-who-sees">
      <h2 className="font-display text-xl font-medium">Who can read what</h2>
      <dl className="mt-3 divide-y divide-line text-[14px]">
        {rows.map(([who, what]) => (
          <div key={who} className="py-3">
            <dt className="font-semibold text-ink">{who}</dt>
            <dd className="mt-0.5 leading-relaxed text-ink-2">{what}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-2 border-t border-line pt-4 text-[13px] leading-relaxed text-muted">
        Contract: <AddressLink address={ADDRESSES.guestRfq} label="StipendRFQ, guest market" />, the same contract code as the main one with a different owner. Everyone can read who was
        invited. If you win, each rival can infer that someone bid no more than it did.
      </p>
    </Card>
  );
}
