import { describe, expect, it } from "vitest";
import type { VerifiedPayment } from "@stipend-protocol/sdk";
import { deliver } from "@/lib/server/merchant";

const payment = (over: Partial<VerifiedPayment> = {}): VerifiedPayment =>
  ({
    invoice: { invoiceId: `0x${"3c".repeat(32)}`, price: "1500000", expiresAt: 1_900_000_000 },
    allowanceId: 6n,
    txHash: `0x${"ab".repeat(32)}`,
    blockNumber: 148_962_198n,
    blockTimestamp: 1_797_492_000n,
    confirmations: 3n,
    finality: "finalized",
    amount: 1_500_000n,
    ...over,
  }) as unknown as VerifiedPayment;

describe("deliver (re-delivery returns the same purchase)", () => {
  it("is a pure function of the verified payment: later presentations, other clock, same response", () => {
    const first = deliver("quote", payment());
    const later = deliver("quote", payment({ confirmations: 40n, finality: "confirmations" }));
    expect(later).toEqual(first);
    expect(JSON.stringify(first)).toContain("2026-12-17T");
    expect(deliver("report", payment({ confirmations: 9n }))).toEqual(deliver("report", payment()));
  });

  it("differs between purchases (seeded by the invoice id) and stays in the demo range", () => {
    const a = deliver("quote", payment()) as { data: { price: string } };
    const b = deliver("quote", payment({ invoice: { invoiceId: `0x${"91".repeat(32)}` } as never })) as { data: { price: string } };
    for (const p of [a, b]) expect(Math.abs(Number(p.data.price) - 612.4)).toBeLessThanOrEqual(2);
    expect(a.data.price).not.toBe(b.data.price);
  });
});
