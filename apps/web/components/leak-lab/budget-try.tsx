"use client";
// Leak Lab, first thing on the page: the visitor types a budget and sees what the scripted seller bot would quote with
// and without reading it. Arithmetic with the bot's own rule (lib/leak-lab/rules.ts), in the browser: no transaction.
import { useState } from "react";
import { formatToken, parseTokenInput, tokenInputError } from "@/lib/format";
import { BUDGET, ITEM, agentAccepts, sellerQuote } from "@/lib/leak-lab/rules";
import { Card, Field, inputClass } from "../ui";

/** Far above any sensible demo budget; keeps the prices on one line on a phone. */
const MAX_BUDGET = 100_000_000_000n;

export function BudgetTry() {
  const [input, setInput] = useState((BUDGET.ceiling / 1_000_000n).toString());
  const budget = parseTokenInput(input);
  const tooLarge = budget !== undefined && budget > MAX_BUDGET;
  const error = tooLarge ? `At most ${formatToken(MAX_BUDGET)} here.` : tokenInputError(input);
  const valid = budget !== undefined && !tooLarge ? budget : undefined;
  const read = valid === undefined ? undefined : sellerQuote(valid).price;
  const sealed = sellerQuote(undefined).price;

  return (
    <Card className="overflow-hidden" data-testid="budget-try">
      <div className="grid md:grid-cols-[1fr_1fr_1fr]">
        <div className="border-b border-line p-6 md:border-b-0 md:border-r">
          <Field label="Give your agent a budget" htmlFor="budget-try" error={error} hint={`It wants one item, listed at ${formatToken(ITEM.listPrice)}.`}>
            <input
              id="budget-try"
              inputMode="decimal"
              autoComplete="off"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? "budget-try-error" : "budget-try-hint"}
              className={`${inputClass} text-base`}
            />
          </Field>
        </div>
        <Price label="If the seller bot can read it" value={read} tone="text-seal-ink" testid="try-read" />
        <Price label="If the budget is encrypted" value={valid === undefined ? undefined : sealed} tone="text-moss" testid="try-sealed" last />
      </div>
      <div className="border-t border-line bg-paper-2/60 px-6 py-3 text-[13px] text-ink-2">
        <p aria-live="polite" data-testid="try-verdict">
          {valid === undefined || read === undefined ? (
            "Type a budget to see both prices."
          ) : !agentAccepts(sealed, valid) ? (
            <>This budget is below the list price, so the agent buys nothing either way.</>
          ) : read > sealed ? (
            <>
              A readable budget costs your agent <strong className="tabular">{formatToken(read - sealed)}</strong> more for the same item.
            </>
          ) : (
            <>This budget is so close to the list price that reading it gains the seller nothing.</>
          )}
        </p>
        <p className="mt-1 text-muted">
          Calculated in your browser with the bot&apos;s scripted rule: 90% of any budget it can read, never below the list price. No transaction. The
          run below did this on chain with a 50.00 budget.
        </p>
      </div>
    </Card>
  );
}

function Price({ label, value, tone, testid, last }: { label: string; value: bigint | undefined; tone: string; testid: string; last?: boolean }) {
  return (
    <div className={last ? "p-6" : "border-b border-line p-6 md:border-b-0 md:border-r"}>
      <p className="text-[13px] font-medium text-ink-2">{label}</p>
      <p className={`mt-1 font-display text-4xl tabular ${tone}`} data-testid={testid}>
        {value === undefined ? <span className="text-line-2">…</span> : formatToken(value)}
      </p>
      <p className="mt-1 text-[13px] text-muted">the price it asks</p>
    </div>
  );
}
