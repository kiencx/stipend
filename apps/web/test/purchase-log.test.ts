import { describe, expect, it } from "vitest";
import type { FetchWithPayEvent, PaymentResult } from "@stipend-protocol/sdk";
import { newPurchase, reducePurchase } from "@/lib/purchase-log";
import type { PurchaseEvent, PurchaseLog } from "@/lib/purchase-log";

const invoice = {
  scheme: "stipend-fhe" as const, chainId: 97, stipend: "0xCB6695B2083ac9A6be7Deac0e5F04c3be2987A30" as const,
  token: "0xbD875FBC6048461f703691793049Da082CeF9e78" as const, payTo: "0x21789dc925Fb23f42998aBA55848F1a9B8b064f3" as const,
  invoiceId: `0x${"ab".repeat(32)}` as const, price: "1500000", expiresAt: 2_000_000_000,
};
const tx = `0x${"cd".repeat(32)}` as const;
const payment = { txHash: tx, blockNumber: 123n, invoiceId: invoice.invoiceId, payTo: invoice.payTo, transferred: tx, paymentIndex: 1, timings: { encryptMs: 5000, txMs: 4000 } } as unknown as PaymentResult;

function play(events: PurchaseEvent[]): PurchaseLog {
  let t = 1000;
  return events.reduce((l, e) => reducePurchase(l, e, (t += 1000), (u) => (Number(u) / 1e6).toFixed(2)), newPurchase(1, "Quote", "/q", 1000));
}

const happy: FetchWithPayEvent[] = [
  { type: "payment_required", invoice, status: 402 },
  { type: "encrypting" },
  { type: "submitted", txHash: tx, encryptMs: 900 },
  { type: "paid", payment },
  { type: "presenting", attempt: 0 },
  { type: "pending", attempt: 1, reason: "payment_unconfirmed" },
  { type: "presenting", attempt: 1 },
  { type: "done", status: 200 },
];

describe("purchase log", () => {
  it("walks every step of a delivered purchase with timings and the tx", () => {
    const l = play([...happy, { type: "delivered", data: { ok: true } }]);
    expect(l.outcome).toBe("delivered");
    expect(l.price).toBe("1.50");
    expect(l.steps.map((s) => s.status)).toEqual(["done", "done", "done", "done", "done"]);
    const enc = l.steps.find((s) => s.key === "encrypt")!;
    expect(enc.endedAt! - enc.startedAt!).toBe(900);
    expect(l.steps.find((s) => s.key === "tx")!.txHash).toBe(tx);
    expect(l.steps.find((s) => s.key === "verify")!.startedAt).toBeDefined();
  });

  it("marks a refused payment: verification done, delivery failed", () => {
    const l = play([...happy.slice(0, 5), { type: "refused", reason: "payment_refused", message: "moved 0" }]);
    expect(l.outcome).toBe("refused");
    expect(l.steps.find((s) => s.key === "verify")!.status).toBe("done");
    expect(l.steps.find((s) => s.key === "result")!.status).toBe("failed");
  });

  it("a blocked purchase (price guard) skips the remaining steps", () => {
    const l = play([{ type: "payment_required", invoice, status: 402 }, { type: "blocked", message: "above max price" }]);
    expect(l.outcome).toBe("blocked");
    expect(l.steps.map((s) => s.status)).toEqual(["done", "skipped", "skipped", "skipped", "skipped"]);
  });

  it("a failure while encrypting marks that step failed", () => {
    const l = play([{ type: "payment_required", invoice, status: 402 }, { type: "encrypting" }, { type: "failed", message: "boom" }]);
    expect(l.steps.find((s) => s.key === "encrypt")!.status).toBe("failed");
    expect(l.outcome).toBe("error");
  });

  it("a payment refused in simulation: encryption done, the transaction failed as not sent", () => {
    const l = play([
      { type: "payment_required", invoice, status: 402 },
      { type: "encrypting" },
      { type: "blocked", simulated: true, message: "The owner paused this allowance." },
    ]);
    expect(l.outcome).toBe("blocked");
    expect(l.steps.map((s) => s.status)).toEqual(["done", "done", "failed", "skipped", "skipped"]);
    const enc = l.steps.find((s) => s.key === "encrypt")!;
    expect(enc.endedAt).toBeDefined();
    expect(l.steps.find((s) => s.key === "tx")!.detail).toMatch(/^Simulated, not sent/);
    expect(l.steps.find((s) => s.key === "tx")!.txHash).toBeUndefined();
  });

  it("never stores the invoice secret", () => {
    const l = play([{ type: "payment_required", invoice: { ...invoice, secret: "0xsecret" } as never, status: 402 }]);
    expect(JSON.stringify(l)).not.toContain("0xsecret");
  });
});
