"use client";
/**
 * Shown on /try once the visitor's auction has settled (until then for a past one, see past-auction.tsx): the same on-chain record as the buyer, the winner, a losing seller
 * and an outsider can read it. Permissions come from Zama's ACL contract (lib/rfq/role-view.ts).
 */
import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import type { Address } from "viem";
import { generatePrivateKey, privateKeyToAddress } from "viem/accounts";
import { publicClient } from "@/lib/chain";
import { ADDRESSES } from "@/lib/config";
import { formatToken } from "@/lib/format";
import { canRead, readPermissions, readRfqHandles, rolesOf, rowsOf } from "@/lib/rfq/role-view";
import type { Role, RfqHandles, RoleSeller, RowGroup } from "@/lib/rfq/role-view";
import { SealedValue } from "../client-ui";
import { AddressLink, Button, Card, Spinner, cx } from "../ui";

const GROUPS: readonly (readonly [RowGroup, string])[] = [
  ["limit", "The buyer's spending limits"],
  ["bid", "Bids"],
  ["payout", "Payouts"],
  ["settlement", "Settlement"],
];

function summary(role: Role, paid: boolean): string {
  switch (role.id) {
    case "buyer":
      return paid
        ? "Knows who won and what it paid, so it also knows the winning price. Only it can open its spending limits. It cannot open a losing bid, even though it ran the auction."
        : "Knows who bid lowest and whether anything was paid. Only it can open its spending limits. It cannot open any bid.";
    case "winner":
      return `${role.you ? "You can" : "Can"} open only ${role.you ? "your" : "its"} own bid and payout. A payout above 0 means the win; how close the others came, and how much the buyer would have paid, stay sealed.`;
    case "loser":
      return `${role.you ? "You can" : "Can"} open only ${role.you ? "your" : "its"} own bid and a payout of 0. The chain does not say who won, at what price, or how much the buyer could spend.`;
    case "outsider":
      return "Sees who was invited, who bid and when. Every amount and the winner are ciphertext.";
  }
}

type Loaded = { readonly handles: RfqHandles; readonly allowed: ReadonlySet<string> };

export function RoleView({
  rfqId,
  sellers,
  friends = false,
  title = "See this auction as someone else",
  intro = "The same record on chain, read by different wallets.",
  amounts = friends
    ? "it shows an amount only where your own price and payout already tell it."
    : "the amounts shown for them are the bids the demo suppliers published after settlement and the resulting payments.",
}: {
  rfqId: string;
  sellers: readonly RoleSeller[];
  friends?: boolean;
  title?: string;
  intro?: ReactNode;
  /** Where the amounts of the other wallets come from; ends the sentence about their keys. */
  amounts?: string;
}) {
  // A wallet nobody has seen before, made for this view only: its key is dropped at once.
  const [outsider] = useState<Address>(() => privateKeyToAddress(generatePrivateKey()));
  const [data, setData] = useState<Loaded | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [selected, setSelected] = useState<string>("buyer");
  const tabs = useRef<(HTMLButtonElement | null)[]>([]);

  useEffect(() => {
    let live = true;
    const load = async () => {
      const client = publicClient();
      const handles = await readRfqHandles(client, BigInt(rfqId));
      const all = rowsOf(handles, []).flatMap((r) => r.handles);
      return { handles, allowed: await readPermissions(client, all, [ADDRESSES.guestRfqOwner, ...handles.sellers, outsider]) };
    };
    load().then(
      (d) => live && setData(d),
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [rfqId, outsider, attempt]);

  const roles = rolesOf(sellers, outsider);
  const role = roles.find((r) => r.id === selected) ?? roles[0]!;
  const rows = data ? rowsOf(data.handles, sellers) : [];
  const open = data ? rows.filter((r) => canRead(data.allowed, r, role.address)).length : 0;
  const paid = sellers.some((s) => s.payout !== null && s.payout > 0n);

  const onKeyDown = (e: KeyboardEvent, i: number) => {
    const next = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: roles.length - 1 }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    const to = (next + roles.length) % roles.length;
    setSelected(roles[to]!.id);
    tabs.current[to]?.focus();
  };

  return (
    <Card className="p-6 sm:p-8" data-testid="role-view">
      <h2 className="font-display text-2xl font-medium">{title}</h2>
      <p className="mt-2 max-w-xl text-[15px] leading-relaxed text-ink-2">{intro}</p>
      <div className="mt-5 flex flex-wrap gap-2" role="tablist" aria-label="Read the auction as">
        {roles.map((r, i) => (
          <button
            key={r.id}
            ref={(el) => {
              tabs.current[i] = el;
            }}
            type="button"
            role="tab"
            id={`role-tab-${r.id}`}
            aria-selected={r.id === role.id}
            aria-controls="role-panel"
            tabIndex={r.id === role.id ? 0 : -1}
            onClick={() => setSelected(r.id)}
            onKeyDown={(e) => onKeyDown(e, i)}
            className={cx(
              "min-h-10 rounded-full border px-4 text-[14px] font-medium transition-colors",
              r.id === role.id ? "border-ink bg-ink text-paper" : "border-line-2 bg-card text-ink hover:border-ink",
            )}
          >
            {r.tab}
          </button>
        ))}
      </div>
      <div role="tabpanel" id="role-panel" aria-labelledby={`role-tab-${role.id}`} tabIndex={0} className="mt-5" data-role={role.id}>
        <p className="text-[14px]">
          <strong className="font-semibold">{role.who}</strong> <AddressLink address={role.address} />
        </p>
        <p className="mt-1 max-w-xl text-[14px] leading-relaxed text-ink-2">{summary(role, paid)}</p>
        {data ? (
          <>
            <p className="mt-4 text-[13px] font-medium text-ink" data-testid="role-count">
              Can decrypt {open} of {rows.length}
            </p>
            {GROUPS.map(([group, title]) => {
              const inGroup = rows.filter((r) => r.group === group);
              return inGroup.length === 0 ? null : (
                <section key={group} className="mt-3">
                  <h3 className="text-[13px] text-muted">{title}</h3>
                  <dl className="mt-1">
                    {inGroup.map((r) => {
                      const readable = canRead(data.allowed, r, role.address);
                      return (
                        <div key={r.key} className="flex min-h-11 items-center justify-between gap-4 border-t border-line py-1.5" data-testid={`role-row-${r.key}`} data-readable={readable}>
                          <dt className="min-w-0 text-[14px] text-ink-2">{r.label}</dt>
                          <dd className="shrink-0 text-right">
                            {!readable ? (
                              <SealedValue size="sm" state="sealed" handle={r.handles[0] ?? ""} />
                            ) : r.value === null ? (
                              <span className="text-[13px] text-muted">Readable, not published here</span>
                            ) : (
                              <span className="tabular font-mono text-[14px] font-semibold text-moss">{r.value.kind === "amount" ? formatToken(r.value.units) : r.value.text}</span>
                            )}
                          </dd>
                        </div>
                      );
                    })}
                  </dl>
                </section>
              );
            })}
            <p className="mt-5 border-t border-line pt-4 text-[13px] leading-relaxed text-muted">
              Who can decrypt what is read live from Zama&apos;s <AddressLink address={ADDRESSES.acl} label="access contract" />. This page does not hold the other wallets&apos; keys: {amounts}
            </p>
          </>
        ) : failed ? (
          <p className="mt-4 text-[14px] text-ink-2" role="status">
            The permissions could not be read from the chain.{" "}
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setFailed(false);
                setAttempt((n) => n + 1);
              }}
            >
              Try again
            </Button>
          </p>
        ) : (
          <p className="mt-4 flex items-center gap-2 text-[14px] text-ink-2" role="status">
            <Spinner className="size-3.5" /> Reading the permissions from the chain
          </p>
        )}
      </div>
    </Card>
  );
}
