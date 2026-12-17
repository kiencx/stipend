import type { Hex } from "viem";
import type { Invoice } from "./invoice.js";

/**
 * Life of an invoice on the merchant side:
 *   open ──claim──▶ verifying ──▶ paid      (delivered; terminal)
 *                        │     └──▶ refused  (receipt decrypted to 0 or less than the price; terminal)
 *                        └──▶ open          (transient failure: not final yet, ciphertext not ready, relayer error)
 * Only one request can hold `verifying`, so one payment is delivered at most once. Only a presenter holding the
 * invoice secret reaches the claim (the gate checks it first), so no one else can change an invoice's state.
 */
export type InvoiceState = "open" | "verifying" | "paid" | "refused";

/** What the merchant keeps about an invoice: the terms (including its own price), never the secret, never a
 *  decrypted receipt. */
export interface InvoiceRecord {
  /** Terms without the secret. */
  readonly invoice: Invoice;
  readonly state: InvoiceState;
  /** Allowance the invoice was bound to when issued (the request named it). Never changed afterwards. */
  readonly allowanceId?: string;
  /** Allowance whose payment is being verified or was settled. Cleared when a claim is reopened. */
  readonly paidByAllowanceId?: string;
  readonly txHash?: Hex;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** Fields a transition may set; a key present with value `undefined` is cleared. */
export type InvoicePatch = { paidByAllowanceId?: string | undefined; txHash?: Hex | undefined };

export interface InvoiceStore {
  put(record: InvoiceRecord): Promise<void>;
  get(invoiceId: Hex): Promise<InvoiceRecord | undefined>;
  /** Atomically moves the record to `to` if its state is one of `from`; returns the new record, or undefined when the
   *  state did not match (someone else holds or settled it). Must be atomic across every process sharing the store. */
  transition(invoiceId: Hex, from: readonly InvoiceState[], to: InvoiceState, patch?: InvoicePatch): Promise<InvoiceRecord | undefined>;
  /** Deletes records whose invoice expired more than `retentionSeconds` before `nowSeconds` (except `verifying`).
   *  Safe for single use: an unknown invoice is never delivered. Returns how many were deleted. */
  prune(nowSeconds: number, retentionSeconds: number): Promise<number>;
}

function applyPatch(cur: InvoiceRecord, patch: InvoicePatch, to: InvoiceState): InvoiceRecord {
  const next: Record<string, unknown> = { ...cur, state: to, updatedAt: Date.now() };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete next[k];
    else next[k] = v;
  }
  return next as unknown as InvoiceRecord;
}

/** In-memory store (default). Single process. */
export class MemoryInvoiceStore implements InvoiceStore {
  protected readonly records = new Map<string, InvoiceRecord>();

  async put(record: InvoiceRecord): Promise<void> {
    const id = record.invoice.invoiceId.toLowerCase();
    if (this.records.has(id)) throw new Error("invoice id already exists");
    this.records.set(id, record);
    this.onChange(id, record);
  }

  async get(invoiceId: Hex): Promise<InvoiceRecord | undefined> {
    return this.records.get(invoiceId.toLowerCase());
  }

  async transition(invoiceId: Hex, from: readonly InvoiceState[], to: InvoiceState, patch: InvoicePatch = {}): Promise<InvoiceRecord | undefined> {
    // Check and set happen synchronously (no await in between), so concurrent callers in one process cannot both win.
    const id = invoiceId.toLowerCase();
    const cur = this.records.get(id);
    if (!cur || !from.includes(cur.state)) return undefined;
    const next = applyPatch(cur, patch, to);
    this.records.set(id, next);
    this.onChange(id, next);
    return next;
  }

  async prune(nowSeconds: number, retentionSeconds: number): Promise<number> {
    let n = 0;
    for (const [id, r] of this.records) {
      if (r.state !== "verifying" && r.invoice.expiresAt + retentionSeconds < nowSeconds) {
        this.records.delete(id);
        this.onChange(id, undefined);
        n++;
      }
    }
    return n;
  }

  /** Number of records held. */
  get size(): number {
    return this.records.size;
  }

  /** Hook for subclasses that persist changes (`undefined` = deleted). Called synchronously. */
  protected onChange(_id: string, _record: InvoiceRecord | undefined): void {}
}
