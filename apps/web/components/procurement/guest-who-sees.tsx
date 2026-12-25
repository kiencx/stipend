"use client";
import { ADDRESSES } from "@/lib/config";
import { AddressLink, Card } from "../ui";

const DEMO: readonly [string, string][] = [
  ["You", "Your own price and your own payout. Never how much the buyer could spend."],
  ["The other sellers", "On chain, only their own price and payout."],
  ["The buyer", "Its own spending limits, who won and what it paid. Never a losing price."],
  ["This site's server", "It plays the buyer and runs both rivals, so it knows the limits, their bids and, if you win, your price. If you lose, it never learns your price: your browser sends it only a wallet address."],
  ["Everyone else", "Which wallets were invited, who bid and when. On chain, every amount is ciphertext. After settlement this site publishes the two rivals' bids and who was paid."],
];

const FRIENDS: readonly [string, string][] = [
  ["You", "Your own price and your own payout. Never how much the buyer could spend."],
  ["The others in the room", "On chain, only their own price and payout. Whoever is paid 0 learns that somebody bid no more than they did, not the price."],
  ["The buyer", "Its own spending limits, who won and what it paid. Never a losing price."],
  ["This site's server", "It plays the buyer, so it knows the limits and learns the winning price, and it knows who is in the room. It never learns a losing price: your browser sends it only a wallet address."],
  ["Everyone else", "Which wallets were invited, who bid and when. Every amount is ciphertext, and this site publishes no bid afterwards."],
];

export function WhoSees({ friends = false }: { friends?: boolean }) {
  const rows = friends ? FRIENDS : DEMO;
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
        invited. {friends ? "Whoever is paid 0 can infer that someone else bid no more." : "If you win, each rival can infer that someone bid no more than it did."}
      </p>
    </Card>
  );
}
