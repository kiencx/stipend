"use client";
/**
 * The auction a visitor to /try sits in, from the open to its own decrypted payout. This tab encrypts the price, submits
 * it and decrypts the payout with the session's throwaway key; the server (lib/server/guest-run.ts) only sees the address.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { isAddressEqual } from "viem";
import type { LiveRun } from "@/lib/server/live-run";
import { TOKEN_SYMBOL, txUrl } from "@/lib/config";
import { errorMessage, formatToken } from "@/lib/format";
import { SETTLED, TERMINAL, seconds, shortName } from "@/lib/rfq/guest-api";
import { assertPaidAsBid, guestAddressOf, guestSeller, guestVerdict } from "@/lib/rfq/guest-session";
import type { GuestSession } from "@/lib/rfq/guest-session";
import { cancelExplanation } from "@/lib/rfq/live-run-copy";
import type { RoleSeller } from "@/lib/rfq/role-view";
import { SealedValue, StepRow, useTicker } from "../client-ui";
import type { RowStatus } from "../client-ui";
import { useFheState } from "../fhe-status";
import { AddressLink, Badge, Button, Card, ExternalLink, Spinner, cx } from "../ui";
import { GuestTryRead } from "./guest-try-read";
import { PastAuction } from "./past-auction";
import { RoleView } from "./role-view";

const GUEST = "guest";
/** Do not start encrypting with less than this left: the transaction could miss the on-chain deadline. */
const MIN_SECONDS_TO_BID = 12;
/** Zama's testnet decryption usually answers within seconds, but has taken many minutes: say so, and keep asking this long. */
const SLOW_DECRYPT_MS = 20_000;
const GIVE_UP_DECRYPT_MS = 15 * 60_000;

type Local = { readonly phase: "idle" | "encrypting" | "sending" | "error"; readonly message?: string; readonly slow?: boolean };

/** One auction as its seller sees it, against the demo suppliers or (`session.roomId`) against friends. */
export function Auction({
  session,
  run,
  skew,
  takeFocus,
  update,
  onReset,
  onFriends,
}: {
  session: GuestSession;
  run: LiveRun | null;
  skew: number;
  takeFocus: boolean;
  update: (patch: Partial<GuestSession>) => void;
  onReset: () => void;
  /** Against the demo suppliers: leaves for a room of the visitor's own. */
  onFriends?: () => void;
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
  const me = guestAddressOf(session);
  const friends = session.roomId !== null;
  const guestQuote = run?.quotes.find((q) => isAddressEqual(q.seller, me));
  const rivals = run?.quotes.filter((q) => q !== guestQuote) ?? [];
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
      await assertPaidAsBid(seller, BigInt(rfqId));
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
      {showResult && run && <Result session={session} run={run} missed={missed} onReset={onReset} onFriends={onFriends} />}
      {awaitingPayout && run && <Expected price={price} run={run} />}
      {/* Wait for the suppliers' answers unless we won: until then the page does not know who was paid. */}
      {showResult && run && rfqId && (phase === "done" || (session.payout !== null && session.payout !== "0")) && <RoleView rfqId={rfqId} sellers={roleSellers(session, run, missed)} friends={friends} />}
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
            detail={<AddressLink address={me} label="your throwaway wallet" />}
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
            label={rivalsIn > 0 ? `${rivalsIn} of ${rivals.length} rivals have bid, also encrypted` : friends ? "The others encrypt their own prices" : "Two rivals encrypt their own bids"}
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
      {run && !showResult && phase !== "failed" && phase !== "cancelled" && <PastAuction waiting />}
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

/** What this page knows about each seller that bid: our own price and payout, and what the demo suppliers published. */
function roleSellers(session: GuestSession, run: LiveRun, missed: boolean): RoleSeller[] {
  const me = guestAddressOf(session);
  const known = run.sellers.flatMap((s): RoleSeller[] => {
    if (isAddressEqual(s.seller, me)) {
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

function Result({ session, run, missed, onReset, onFriends }: { session: GuestSession; run: LiveRun; missed: boolean; onReset: () => void; onFriends?: (() => void) | undefined }) {
  const price = BigInt(session.price);
  const payout = BigInt(session.payout ?? "0");
  const rivalBids = run.sealedBids?.bids ?? [];
  const paidRival = run.deliveries.find((d) => d.status === "delivered");
  const friends = session.roomId !== null;
  const verdict = guestVerdict({ friends, quoted: !missed, price, payout, rivals: rivalBids.map((b) => BigInt(b.price)), rivalPaid: Boolean(paidRival) });
  const bids = [
    ...(missed ? [] : [{ id: GUEST, name: "You", price }]),
    ...rivalBids.map((b) => ({ id: b.providerId, name: shortName(b.providerName), price: BigInt(b.price) })),
  ].sort((a, b) => (a.price < b.price ? -1 : a.price > b.price ? 1 : a.id === GUEST ? -1 : 1));
  const v = VERDICT[verdict];
  const tied = friends ? undefined : bids.find((b) => b.id !== GUEST && b.price === price);
  return (
    <section className={cx("rounded-[var(--radius-card)] border p-6 sm:p-8", v.tone)} data-testid="guest-result" data-verdict={verdict} aria-live="polite">
      <h2 className="font-display text-3xl font-medium">{v.title}</h2>
      <p className="mt-2 max-w-xl text-[15px] leading-relaxed text-ink-2">
        {verdict === "won" && (
          <>
            Your wallet received <strong className="tabular text-ink">{formatToken(payout)}</strong> {TOKEN_SYMBOL}. The buyer can read that amount
            too, because it paid it. On chain, {friends ? "the others" : "your rivals"} can decrypt only their own zero.
            {tied && <> {tied.name} bid the same price: equal bids go to the earlier seat, and yours is the first.</>}
          </>
        )}
        {verdict === "lost" && friends && (
          <>
            Your payout decrypts to <strong className="tabular text-ink">0.00</strong>: somebody else bid lower, or the same from an earlier seat. The chain
            does not tell you {run.sellers.length > 2 && "who, or "}at what price. Your own price was never revealed: not to the others, the buyer or this site&apos;s server.
          </>
        )}
        {verdict === "lost" && !friends && (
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
        {verdict === "no_bid" && <>The auction settled between the {friends ? "others" : "two rivals"}. Start another one and keep this tab open while it runs.</>}
      </p>
      {friends && !missed && (
        <p className="mt-4 max-w-xl text-[14px] leading-relaxed text-ink-2">
          Your price: <strong className="tabular text-ink">{formatToken(price)}</strong>.{" "}
          {payout > 0n
            ? "Nobody else in the room can see it unless you tell them."
            : "Compare notes: one of you was paid. If every page shows 0, the buyer's encrypted limits stopped the payment."}
        </p>
      )}
      {!friends && bids.length > 0 && (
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
      {run.rfqId && (
        <GuestTryRead
          session={session}
          rfqId={run.rfqId}
          sellers={run.sellers.map((s) => ({ address: s.seller, name: shortName(s.providerName) }))}
          published={!friends && rivalBids.length > 0}
        />
      )}
      <div className="mt-6 flex flex-wrap items-center gap-3">
        <Button onClick={onReset} data-testid="guest-again">
          {friends ? "Open a new room" : "Bid again"}
        </Button>
        {run.txs.settle && <ExternalLink href={txUrl(run.txs.settle)}>See the settlement on BscScan</ExternalLink>}
      </div>
      {onFriends && (
        <p className="mt-6 border-t border-line-2/70 pt-4 text-[14px] text-ink-2">
          Rather have rivals we don&apos;t run?{" "}
          <Button variant="quiet" className="text-left" onClick={onFriends} data-testid="guest-friends">
            Bid against a friend, or yourself in a second window
          </Button>
        </p>
      )}
    </section>
  );
}
