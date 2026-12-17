// Shapes returned by the merchant API routes (shared with client components; no server code here).
import type { Hex } from "viem";

export interface LedgerEntry {
  readonly allowanceId: string;
  readonly invoiceId: Hex;
  readonly txHash: Hex;
  readonly blockNumber: string;
  readonly timestamp: number | null;
  readonly handle: Hex;
  /** Base units as a decimal string; null when not decrypted (yet). */
  readonly amount: string | null;
  /** paid: the receipt is above 0 (the ledger cannot know whether goods were delivered); refused: it is 0. */
  readonly status: "paid" | "refused" | "unknown";
  /** Product whose list price matches the amount, when one does. */
  readonly product: string | null;
}

export interface Ledger {
  readonly payTo: Hex;
  readonly fromBlock: string;
  readonly toBlock: string;
  readonly totalPayments: number;
  readonly shown: number;
  readonly entries: LedgerEntry[];
  readonly revenue: string;
  readonly refused: number;
  readonly decryptMs: number | null;
  readonly decryptError: string | null;
}

