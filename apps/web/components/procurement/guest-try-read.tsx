"use client";
/** On the result of a guest auction: the visitor asks, with its own key, for numbers that are not its own (lib/rfq/try-read.ts). */
import { useEffect, useRef, useState } from "react";
import type { Address } from "viem";
import { publicClient } from "@/lib/chain";
import { ADDRESSES } from "@/lib/config";
import { formatToken } from "@/lib/format";
import { guestAddressOf, guestFhe } from "@/lib/rfq/guest-session";
import type { GuestSession } from "@/lib/rfq/guest-session";
import { readRfqHandles } from "@/lib/rfq/role-view";
import { readTargets, tryRead } from "@/lib/rfq/try-read";
import type { ReadOutcome, ReadTarget } from "@/lib/rfq/try-read";
import { AddressLink, Badge, Button, Spinner } from "../ui";

type Row = { readonly target: ReadTarget; readonly outcome: ReadOutcome | null };

export function GuestTryRead({ session, rfqId, sellers, published }: {
  session: GuestSession;
  rfqId: string;
  sellers: readonly { readonly address: Address; readonly name: string }[];
  /** The page already shows the rivals' prices, because they published them after settlement. */
  published: boolean;
}) {
  const [rows, setRows] = useState<readonly Row[]>([]);
  const [state, setState] = useState<"idle" | "asking" | "failed" | "done">("idle");
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const ask = async () => {
    setState("asking");
    setRows([]);
    try {
      const [fhe, handles] = await Promise.all([guestFhe(session), readRfqHandles(publicClient(), BigInt(rfqId))]);
      const targets = readTargets(handles, guestAddressOf(session), sellers);
      if (!mounted.current) return;
      setRows(targets.map((target) => ({ target, outcome: null })));
      await Promise.all(
        targets.map(async (target) => {
          const outcome = await tryRead(fhe, target);
          if (mounted.current) setRows((all) => all.map((r) => (r.target.key === target.key ? { target, outcome } : r)));
        }),
      );
      if (mounted.current) setState("done");
    } catch {
      if (mounted.current) setState("failed");
    }
  };

  const others = rows.filter((r) => !r.target.own);
  const allRefused = others.length > 0 && others.every((r) => r.outcome?.kind === "refused");
  const unanswered = state === "failed" || (state === "done" && rows.some((r) => r.outcome?.kind === "unanswered"));
  const ownOpened = rows.some((r) => r.target.own && r.outcome?.kind === "opened");

  return (
    <div className="mt-6 border-t border-line-2/70 pt-5" data-testid="try-read">
      <h3 className="font-display text-xl font-medium">Try to read the others&apos; numbers</h3>
      <p className="mt-1 max-w-xl text-[14px] leading-relaxed text-ink-2">
        They sit on a public chain, encrypted. See what happens when your key asks to open each one.
      </p>
      {rows.length > 0 && (
        <dl className="mt-3 w-full max-w-md" aria-live="polite">
          {rows.map(({ target, outcome }) => (
            <div key={target.key} className="flex min-h-11 items-center justify-between gap-4 border-t border-line-2/70 py-1.5" data-testid={`try-read-${target.key}`} data-outcome={outcome?.kind ?? "asking"}>
              <dt className="min-w-0 text-[14px] text-ink-2">{target.label}</dt>
              <dd className="shrink-0 text-right text-[14px]">
                {outcome === null ? (
                  <span className="inline-flex items-center gap-2 text-muted">
                    <Spinner className="size-3.5" /> Asking
                  </span>
                ) : outcome.kind === "opened" ? (
                  <span className="tabular font-mono font-semibold text-moss">{formatToken(outcome.units)}</span>
                ) : outcome.kind === "refused" ? (
                  <Badge tone="seal">Refused</Badge>
                ) : (
                  <span className="text-muted">No answer</span>
                )}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {allRefused && (
        <p className="mt-3 max-w-xl text-[14px] leading-relaxed text-ink-2" data-testid="try-read-verdict">
          <strong className="font-semibold text-ink">{ownOpened ? "Your key opens your own bid and none of theirs." : "Your key cannot open any of them."}</strong>{" "}
          Each encrypted number has its own list of wallets that may open it, kept in Zama&apos;s <AddressLink address={ADDRESSES.acl} label="access contract" />. Yours is
          not on their lists, so Zama&apos;s library refused.
          {published && " You see the rivals' prices above only because those demo suppliers published them after the auction."}
        </p>
      )}
      {unanswered && (
        <p className="mt-3 text-[14px] text-ink-2" role="status">
          {state === "failed" ? "The auction could not be read from the chain." : "Zama's testnet service did not answer every request."}
        </p>
      )}
      {(state === "idle" || unanswered) && (
        <Button variant="outline" className="mt-4" onClick={() => void ask()} data-testid="try-read-start">
          {state === "idle" ? "Try to read them" : "Try again"}
        </Button>
      )}
      {state === "asking" && rows.length === 0 && (
        <p className="mt-4 flex items-center gap-2 text-[14px] text-ink-2" role="status">
          <Spinner className="size-3.5" /> Reading the encrypted numbers from the chain
        </p>
      )}
    </div>
  );
}
