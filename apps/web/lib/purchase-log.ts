// The demo agent's step-by-step log of one purchase, driven by `fetchWithPay` events. Pure reducer (unit tested).
// Holds the invoice terms (the agent's own quote, without the secret) and public data only.
import type { FetchWithPayEvent } from "@stipend-protocol/sdk";

export type StepKey = "request" | "encrypt" | "tx" | "verify" | "result";
export type StepStatus = "pending" | "running" | "done" | "failed" | "skipped";

export interface Step {
  readonly key: StepKey;
  readonly label: string;
  readonly status: StepStatus;
  readonly startedAt?: number;
  readonly endedAt?: number;
  readonly detail?: string;
  readonly txHash?: string;
}

export type Outcome = "delivered" | "refused" | "blocked" | "error";

export interface PurchaseLog {
  readonly id: number;
  readonly product: string;
  readonly path: string;
  readonly startedAt: number;
  readonly steps: readonly Step[];
  readonly outcome?: Outcome;
  readonly message?: string;
  readonly data?: unknown;
  readonly price?: string;
  readonly invoiceId?: string;
  readonly payTo?: string;
}

const LABELS: Record<StepKey, string> = {
  request: "Request the resource",
  encrypt: "Encrypt the amount in the browser (FHE)",
  tx: "Send Stipend.pay",
  verify: "Merchant verifies: finality, then decrypts its receipt",
  result: "Delivery",
};

export function newPurchase(id: number, product: string, path: string, now: number): PurchaseLog {
  const steps = (Object.keys(LABELS) as StepKey[]).map((key) => ({ key, label: LABELS[key], status: "pending" as const }));
  return { id, product, path, startedAt: now, steps: steps.map((s, i) => (i === 0 ? { ...s, status: "running", startedAt: now } : s)) };
}

function patch(log: PurchaseLog, key: StepKey, p: Partial<Step>): PurchaseLog {
  return { ...log, steps: log.steps.map((s) => (s.key === key ? { ...s, ...p } : s)) };
}

function start(log: PurchaseLog, key: StepKey, now: number, p: Partial<Step> = {}): PurchaseLog {
  return patch(log, key, { status: "running", startedAt: now, ...p });
}

function finish(log: PurchaseLog, key: StepKey, now: number, p: Partial<Step> = {}): PurchaseLog {
  const s = log.steps.find((x) => x.key === key)!;
  return patch(log, key, { status: "done", startedAt: s.startedAt ?? now, endedAt: now, ...p });
}

export type PurchaseEvent =
  | FetchWithPayEvent
  | { readonly type: "delivered"; readonly data: unknown }
  | { readonly type: "refused"; readonly reason: string; readonly message: string }
  /** `simulated`: the contract refused the payment in the pre-send simulation (after the amount was encrypted). */
  | { readonly type: "blocked"; readonly message: string; readonly simulated?: boolean }
  | { readonly type: "failed"; readonly message: string };

/** Formats base units for the log without importing viem formatting into the reducer's callers. */
export type PriceFormatter = (units: bigint) => string;

export function reducePurchase(log: PurchaseLog, e: PurchaseEvent, now: number, fmt: PriceFormatter = (u) => u.toString()): PurchaseLog {
  switch (e.type) {
    case "payment_required": {
      const price = fmt(BigInt(e.invoice.price));
      const next = finish(log, "request", now, { detail: `402 Payment Required: quote ${price}, invoice ${e.invoice.invoiceId.slice(0, 10)}…` });
      return { ...next, price, invoiceId: e.invoice.invoiceId, payTo: e.invoice.payTo };
    }
    case "encrypting":
      return start(log, "encrypt", now);
    case "submitted": {
      const s = log.steps.find((x) => x.key === "encrypt")!;
      const enc = finish(log, "encrypt", (s.startedAt ?? now) + e.encryptMs, { detail: "Amount encrypted under an input proof bound to Stipend and this agent" });
      return start(enc, "tx", now, { txHash: e.txHash, detail: "Broadcast; waiting for the block" });
    }
    case "paid":
      return finish(log, "tx", now, { txHash: e.payment.txHash, detail: `Mined in block ${e.payment.blockNumber}. On chain, an accepted and a refused payment look the same.` });
    case "presenting": {
      const v = log.steps.find((x) => x.key === "verify")!;
      if (v.status === "running") return log;
      return start(log, "verify", now, { detail: "Presenting the payment proof (X-PAYMENT)" });
    }
    case "pending":
      return patch(log, "verify", { detail: `Not final yet (${e.reason ?? "pending"}); retry ${e.attempt}` });
    case "done": {
      // A response without a 402 first (resource was free) or after paying.
      if (log.steps.find((x) => x.key === "verify")!.status === "running") return finish(log, "verify", now, { detail: `HTTP ${e.status}` });
      if (log.steps.find((x) => x.key === "request")!.status === "running") return finish(log, "request", now, { detail: `HTTP ${e.status}` });
      return log;
    }
    case "delivered": {
      const next = finish(log, "result", now, { detail: "200 OK: the merchant delivered" });
      return { ...next, outcome: "delivered", data: e.data };
    }
    case "refused": {
      let next = log;
      if (next.steps.find((x) => x.key === "verify")!.status === "running") next = finish(next, "verify", now, { detail: `402 again: ${e.reason}` });
      next = patch(next, "result", { status: "failed", startedAt: now, endedAt: now, detail: "Not delivered" });
      return { ...next, outcome: "refused", message: e.message };
    }
    case "blocked": {
      let next = log;
      if (e.simulated) {
        // Encryption finished; the transaction was simulated, the contract would revert, so nothing was sent.
        if (next.steps.find((x) => x.key === "encrypt")!.status === "running") next = finish(next, "encrypt", now);
        next = patch(next, "tx", { status: "failed", startedAt: now, endedAt: now, detail: "Simulated, not sent: the contract would revert" });
      }
      const steps = next.steps.map((s) => (s.status === "running" ? { ...s, status: "failed" as const, endedAt: now } : s.status === "pending" ? { ...s, status: "skipped" as const } : s));
      return { ...next, steps, outcome: "blocked", message: e.message };
    }
    case "failed": {
      const steps = log.steps.map((s) => (s.status === "running" ? { ...s, status: "failed" as const, endedAt: now } : s.status === "pending" ? { ...s, status: "skipped" as const } : s));
      return { ...log, steps, outcome: "error", message: e.message };
    }
  }
}
