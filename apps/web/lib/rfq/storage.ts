/**
 * Browser storage for PUBLIC Stipend V4 RFQ metadata ONLY (saved RFQ addresses, off-chain order descriptions,
 * pending transaction recovery records, and per-seller local demo delivery receipts).
 *
 * STRICT PRIVACY INVARIANTS:
 * - NEVER store decrypted amounts, caps, quotes, winner flags, payouts, zero-escrow release decisions, or private keys here.
 * - EVERY key is scoped strictly by `(chainId, account)` so switching wallets or roles NEVER leaks cached entries across accounts.
 * - Every read/write validates types defensively so corrupted `localStorage` data never throws or crashes the UI.
 */
import { getAddress, isAddress, isHex } from "viem";
import type { Address, Hex } from "viem";
import type { PendingRfqTx } from "@stipend-protocol/sdk";
import { CHAIN_ID } from "../config";

export interface SavedOrderMeta {
  readonly rfqAddress: Address;
  readonly rfqId?: string;
  readonly orderId: string;
  readonly orderRef: Hex;
  readonly specHash: Hex;
  readonly serviceDescription: string;
  readonly createdAt: number;
}

/**
 * Per-seller local demo-fulfillment record created ONLY after that seller verified `payout > 0n` in the current session.
 * Scoped strictly to `accountKey(seller, "deliveries")` — NEVER shared across wallets or exposed before decryption.
 */
export interface LocalSellerDeliveryRecord {
  readonly rfqAddress: Address;
  readonly rfqId: string;
  readonly seller: Address;
  readonly reportTitle: string;
  readonly reportSummary: string;
  readonly deliveredAt: number;
}

/**
 * Public-only interrupted allowance setup checkpoint (M-03).
 * Preserves a newly created `allowanceId` after a partial failure (e.g. `setTripwire` or `bindAllowance` interrupted)
 * so recovery resumes WITHOUT creating a duplicate allowance and WITHOUT storing plaintext spending caps.
 */
export interface AllowanceSetupCheckpoint {
  readonly rfqAddress: Address;
  readonly account: Address;
  readonly allowanceId: string | null;
  readonly enableTripwire: boolean;
  readonly authorizedDone: boolean;
  readonly allowanceCreatedDone: boolean;
  readonly tripwireDone: boolean;
  readonly bindDone: boolean;
  readonly lastFailedStep: "authorize" | "create_allowance" | "set_tripwire" | "bind_allowance" | null;
  readonly updatedAt: number;
}

const KEY_PREFIX = `stipend.v4.rfq.${CHAIN_ID}`;

function safeStorage(): Storage | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

function readJsonArray(key: string): unknown[] {
  const s = safeStorage();
  if (!s) return [];
  try {
    const raw = s.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeJson(key: string, value: unknown): void {
  const s = safeStorage();
  if (!s) return;
  try {
    s.setItem(key, JSON.stringify(value));
  } catch {
    // Quota or private-browsing storage denial: fail gracefully without breaking UX.
  }
}

function accountKey(account: Address, suffix: string): string {
  return `${KEY_PREFIX}.${account.toLowerCase()}.${suffix}`;
}

export function loadSavedRfqAddresses(account: Address): Address[] {
  const raw = readJsonArray(accountKey(account, "contracts"));
  const out: Address[] = [];
  for (const a of raw) {
    if (typeof a === "string" && isAddress(a)) {
      const c = getAddress(a);
      if (!out.includes(c)) out.push(c);
    }
  }
  return out;
}

export function rememberRfqAddress(account: Address, rfqAddress: Address): Address[] {
  const c = getAddress(rfqAddress);
  const existing = loadSavedRfqAddresses(account).filter((x) => x.toLowerCase() !== c.toLowerCase());
  const next = [c, ...existing].slice(0, 12);
  writeJson(accountKey(account, "contracts"), next);
  return next;
}

export function forgetRfqAddress(account: Address, rfqAddress: Address): Address[] {
  const target = rfqAddress.toLowerCase();
  const next = loadSavedRfqAddresses(account).filter((x) => x.toLowerCase() !== target);
  writeJson(accountKey(account, "contracts"), next);
  return next;
}

function isValidOrderMeta(item: unknown): item is SavedOrderMeta {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const m = item as Record<string, unknown>;
  return (
    typeof m.rfqAddress === "string" &&
    isAddress(m.rfqAddress) &&
    typeof m.orderId === "string" &&
    typeof m.orderRef === "string" &&
    isHex(m.orderRef) &&
    typeof m.specHash === "string" &&
    isHex(m.specHash) &&
    typeof m.serviceDescription === "string" &&
    typeof m.createdAt === "number"
  );
}

export function loadOrderMeta(account: Address, rfqAddress: Address): SavedOrderMeta[] {
  const target = rfqAddress.toLowerCase();
  return readJsonArray(accountKey(account, "orders"))
    .filter(isValidOrderMeta)
    .filter((m) => m.rfqAddress.toLowerCase() === target);
}

export function saveOrderMeta(account: Address, meta: SavedOrderMeta): void {
  const all = readJsonArray(accountKey(account, "orders")).filter(isValidOrderMeta);
  const filtered = all.filter(
    (m) => !(m.rfqAddress.toLowerCase() === meta.rfqAddress.toLowerCase() && m.orderRef.toLowerCase() === meta.orderRef.toLowerCase()),
  );
  writeJson(accountKey(account, "orders"), [meta, ...filtered].slice(0, 40));
}

function isValidPendingTx(item: unknown): item is PendingRfqTx {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const t = item as Record<string, unknown>;
  return (
    t.chainId === CHAIN_ID &&
    typeof t.id === "string" &&
    typeof t.rfqAddress === "string" &&
    isAddress(t.rfqAddress) &&
    typeof t.account === "string" &&
    isAddress(t.account) &&
    typeof t.action === "string" &&
    typeof t.status === "string"
  );
}

export function pendingCreate(tx: PendingRfqTx): boolean {
  return tx.id.startsWith("create-allowance-") && (tx.status === "submitted" || tx.status === "awaiting_signature");
}

export function loadPendingTxs(account: Address, rfqAddress?: Address): PendingRfqTx[] {
  const list = readJsonArray(accountKey(account, "pendingTxs")).filter(isValidPendingTx);
  if (!rfqAddress) return list;
  const target = rfqAddress.toLowerCase();
  return list.filter((t) => t.rfqAddress.toLowerCase() === target);
}

export function upsertPendingTx(account: Address, tx: PendingRfqTx, filterRfqAddress?: Address): PendingRfqTx[] {
  const all = loadPendingTxs(account);
  const next = [tx, ...all.filter((t) => t.id !== tx.id)].filter((t, i) => i < 25 || pendingCreate(t));
  writeJson(accountKey(account, "pendingTxs"), next);
  return filterRfqAddress ? loadPendingTxs(account, filterRfqAddress) : next;
}

export function removePendingTx(account: Address, id: string, filterRfqAddress?: Address): PendingRfqTx[] {
  const next = loadPendingTxs(account).filter((t) => t.id !== id);
  writeJson(accountKey(account, "pendingTxs"), next);
  return filterRfqAddress ? loadPendingTxs(account, filterRfqAddress) : next;
}

function isValidSellerDelivery(item: unknown): item is LocalSellerDeliveryRecord {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const d = item as Record<string, unknown>;
  return (
    typeof d.rfqAddress === "string" &&
    isAddress(d.rfqAddress) &&
    typeof d.rfqId === "string" &&
    /^[1-9][0-9]*$/.test(d.rfqId) &&
    typeof d.seller === "string" &&
    isAddress(d.seller) &&
    typeof d.reportTitle === "string" &&
    typeof d.reportSummary === "string" &&
    typeof d.deliveredAt === "number"
  );
}

/** Loads local demo delivery records strictly scoped to `sellerAccount` and `rfqAddress`. */
export function loadSellerDeliveries(sellerAccount: Address, rfqAddress: Address): LocalSellerDeliveryRecord[] {
  const targetRfq = rfqAddress.toLowerCase();
  const targetSeller = sellerAccount.toLowerCase();
  return readJsonArray(accountKey(sellerAccount, "deliveries"))
    .filter(isValidSellerDelivery)
    .filter((d) => d.rfqAddress.toLowerCase() === targetRfq && d.seller.toLowerCase() === targetSeller);
}

export function saveSellerDelivery(sellerAccount: Address, record: LocalSellerDeliveryRecord): void {
  if (sellerAccount.toLowerCase() !== record.seller.toLowerCase()) return;
  const key = accountKey(sellerAccount, "deliveries");
  const existing = readJsonArray(key)
    .filter(isValidSellerDelivery)
    .filter(
      (d) =>
        !(
          d.rfqAddress.toLowerCase() === record.rfqAddress.toLowerCase() &&
          d.rfqId === record.rfqId &&
          d.seller.toLowerCase() === record.seller.toLowerCase()
        ),
    );
  writeJson(key, [record, ...existing].slice(0, 40));
}

const VALID_CHECKPOINT_STEPS = new Set(["authorize", "create_allowance", "set_tripwire", "bind_allowance"]);

function isValidAllowanceCheckpoint(item: unknown): item is AllowanceSetupCheckpoint {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const c = item as Record<string, unknown>;
  const validId = c.allowanceId === null || (typeof c.allowanceId === "string" && /^[1-9][0-9]*$/.test(c.allowanceId));
  const idMatchesCreated = c.allowanceCreatedDone === true ? typeof c.allowanceId === "string" : c.allowanceId === null;
  return (
    typeof c.rfqAddress === "string" &&
    isAddress(c.rfqAddress) &&
    typeof c.account === "string" &&
    isAddress(c.account) &&
    validId &&
    typeof c.enableTripwire === "boolean" &&
    typeof c.authorizedDone === "boolean" &&
    typeof c.allowanceCreatedDone === "boolean" &&
    idMatchesCreated &&
    typeof c.tripwireDone === "boolean" &&
    typeof c.bindDone === "boolean" &&
    (c.lastFailedStep === null || (typeof c.lastFailedStep === "string" && VALID_CHECKPOINT_STEPS.has(c.lastFailedStep))) &&
    typeof c.updatedAt === "number"
  );
}

/** Loads an interrupted allowance setup checkpoint strictly scoped to `(account, rfqAddress)`. */
export function loadAllowanceCheckpoint(account: Address, rfqAddress: Address): AllowanceSetupCheckpoint | null {
  const targetRfq = rfqAddress.toLowerCase();
  const targetAcc = account.toLowerCase();
  const list = readJsonArray(accountKey(account, "allowanceCheckpoints")).filter(isValidAllowanceCheckpoint);
  return (
    list.find((c) => c.rfqAddress.toLowerCase() === targetRfq && c.account.toLowerCase() === targetAcc && !c.bindDone) ??
    null
  );
}

export function saveAllowanceCheckpoint(account: Address, cp: AllowanceSetupCheckpoint): void {
  if (account.toLowerCase() !== cp.account.toLowerCase()) return;
  const key = accountKey(account, "allowanceCheckpoints");
  const rest = readJsonArray(key)
    .filter(isValidAllowanceCheckpoint)
    .filter((c) => c.rfqAddress.toLowerCase() !== cp.rfqAddress.toLowerCase());
  writeJson(key, [cp, ...rest].slice(0, 12));
}

export function clearAllowanceCheckpoint(account: Address, rfqAddress: Address): void {
  const key = accountKey(account, "allowanceCheckpoints");
  const rest = readJsonArray(key)
    .filter(isValidAllowanceCheckpoint)
    .filter((c) => c.rfqAddress.toLowerCase() !== rfqAddress.toLowerCase());
  writeJson(key, rest);
}
