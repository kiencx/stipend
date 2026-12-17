import { describe, expect, it } from "vitest";
import recorded from "@/lib/leak-lab/recorded-run.json";
import { AGENT_LIMIT, BUDGET, ITEM, agentAccepts, outcome, sellerQuote, visibleCeiling } from "@/lib/leak-lab/rules";
import type { LabRun } from "@/lib/leak-lab/rules";
import { allow } from "@/lib/server/rate-limit";

const U = 1_000_000n;

describe("Leak Lab rules", () => {
  it("quotes 90% of a readable ceiling, rounded down to cents, never below the list price", () => {
    expect(sellerQuote(50n * U)).toEqual({ price: 45n * U, basis: "visible_ceiling", ceiling: 50n * U });
    expect(sellerQuote(12_345_678n).price).toBe(11_110_000n);
    expect(sellerQuote(3n * U)).toMatchObject({ price: ITEM.listPrice, basis: "list_price" });
    expect(sellerQuote(0n)).toMatchObject({ price: ITEM.listPrice, basis: "list_price" });
  });

  it("quotes the list price when it cannot read a ceiling", () => {
    expect(sellerQuote(undefined)).toEqual({ price: ITEM.listPrice, basis: "list_price" });
  });

  it("the visible ceiling is the lower of allowance and balance", () => {
    expect(visibleCeiling(50n * U, 100n * U)).toBe(50n * U);
    expect(visibleCeiling(500n * U, 30n * U)).toBe(30n * U);
  });

  it("the agent accepts any quote up to its limit, the same in both columns", () => {
    expect(AGENT_LIMIT).toBe(BUDGET.ceiling);
    expect(agentAccepts(45n * U)).toBe(true);
    expect(agentAccepts(50n * U)).toBe(true);
    expect(agentAccepts(50n * U + 1n)).toBe(false);
    expect(agentAccepts(0n)).toBe(false);
  });

  it("the recorded run is consistent and carries no secret", () => {
    const run = recorded as unknown as LabRun;
    const o = outcome(run);
    expect(o.publicPaid).toBe(45n * U);
    expect(o.stipendPaid).toBe(ITEM.listPrice);
    expect(o.multiple).toBe(11.25);
    expect(run.public.bot.quote.price).toBe(run.public.payment.amount);
    expect(run.stipend.bot.read.acl.seller).toBe(false);
    expect(run.stipend.bot.read.decryption.refused).toBe(true);
    expect(JSON.stringify(run)).not.toMatch(/"secret"/);
    for (const s of run.steps) if (s.txHash) expect(s.txHash).toMatch(/^0x[0-9a-f]{64}$/);
  });
});

describe("rate limit", () => {
  it("allows `limit` requests per window per key", () => {
    const t = 1_000_000;
    for (let i = 0; i < 3; i++) expect(allow("k", 3, 60_000, t + i)).toBe(true);
    expect(allow("k", 3, 60_000, t + 10)).toBe(false);
    expect(allow("other", 3, 60_000, t + 10)).toBe(true);
    expect(allow("k", 3, 60_000, t + 60_000)).toBe(true);
  });
});
