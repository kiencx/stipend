/**
 * "The same auction, four readers" on /try: which of a settled guest auction's ciphertexts each participant can decrypt.
 *
 * The permissions are read from Zama's ACL contract on chain 97, never assumed. The amounts come from what this page
 * already holds: the visitor's own price and payout, and what the demo suppliers published after settlement. A value the
 * page does not know stays `null`, also for a reader who could decrypt it.
 */
import { parseAbi } from "viem";
import type { Address, Hex, PublicClient } from "viem";
import { stipendAbi, stipendRfqAbi } from "@stipend-protocol/sdk";
import { ADDRESSES } from "../config";

const ZERO_HANDLE = `0x${"0".repeat(64)}`;
const aclAbi = parseAbi(["function persistAllowed(bytes32 handle, address account) view returns (bool)"]);

export type RoleId = "buyer" | "winner" | "loser" | "outsider";
export type RowGroup = "limit" | "bid" | "payout" | "settlement";

export interface RoleSeller {
  readonly address: Address;
  readonly name: string;
  readonly you: boolean;
  /** Base units; null when this page does not know it. */
  readonly price: bigint | null;
  readonly payout: bigint | null;
}

export interface Role {
  readonly id: RoleId;
  readonly tab: string;
  /** Who plays it in this auction. */
  readonly who: string;
  readonly address: Address;
  readonly you: boolean;
}

export type RoleValue = { readonly kind: "amount"; readonly units: bigint } | { readonly kind: "text"; readonly text: string };

/** One encrypted value (or one flag per seller), before anyone's permissions are applied. */
export interface RoleRow {
  readonly key: string;
  readonly group: RowGroup;
  readonly label: string;
  readonly handles: readonly Hex[];
  readonly value: RoleValue | null;
}

export interface RfqHandles {
  /** The buyer's encrypted spending limits, as they are now: the allowance this auction pays from. */
  readonly limits: { readonly perPayment: Hex; readonly perPeriod: Hex };
  readonly sellers: readonly Address[];
  readonly quotes: readonly Hex[];
  readonly received: Hex;
  readonly isWinner: readonly Hex[];
  readonly payouts: readonly Hex[];
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const known = (h: Hex | undefined): h is Hex => h !== undefined && h !== ZERO_HANDLE;
const nameOf = (s: RoleSeller) => (s.you ? "You" : s.name);

/** The four readers. Without a paid seller (refused payment, or not known yet) there is no winner to show. */
export function rolesOf(sellers: readonly RoleSeller[], outsider: Address): Role[] {
  const winner = sellers.find((s) => s.payout !== null && s.payout > 0n);
  // Prefer the visitor's own seat: it is the losing price this page can show without anybody having published it. Friends
  // publish no price at all: once somebody else is known to have won, any of them is still a loser.
  const unpaid = sellers.filter((s) => s !== winner);
  const loser = unpaid.find((s) => s.you && s.price !== null) ?? unpaid.find((s) => s.price !== null) ?? (winner ? unpaid[0] : undefined);
  const seller = (id: "winner" | "loser", tab: string, s: RoleSeller): Role => ({ id, tab: s.you ? `${tab} (you)` : tab, who: nameOf(s), address: s.address, you: s.you });
  return [
    { id: "buyer", tab: "Buyer", who: "The demo buyer", address: ADDRESSES.guestRfqOwner, you: false },
    ...(winner ? [seller("winner", "Winner", winner)] : []),
    ...(loser ? [seller("loser", winner ? "Losing seller" : "Unpaid seller", loser)] : []),
    { id: "outsider", tab: "Outsider", who: "A wallet that took no part", address: outsider, you: false },
  ];
}

/** The buyer's limits and every ciphertext the auction left on chain, with its value where this page knows it (never a limit). */
export function rowsOf(h: RfqHandles, sellers: readonly RoleSeller[]): RoleRow[] {
  const at = h.sellers.map((address, i) => ({ i, address, info: sellers.find((s) => same(s.address, address)) })).filter(({ i }) => known(h.quotes[i]));
  const amount = (units: bigint | null | undefined): RoleValue | null => (units === null || units === undefined ? null : { kind: "amount", units });
  const label = (s: RoleSeller | undefined, address: Address) => (s ? nameOf(s) : `${address.slice(0, 6)}…${address.slice(-4)}`);

  const infos = at.map((s) => s.info);
  const paid = infos.find((s) => s && s.payout !== null && s.payout > 0n);
  const nobodyPaid = infos.length > 0 && infos.every((s) => s?.payout === 0n);
  const received = paid ? paid.payout : nobodyPaid ? 0n : null;
  // The flags mark the lowest bid, paid or not. Equal bids go to the earlier seat, as in the contract.
  const lowest = paid ?? (infos.every((s) => s && s.price !== null) ? infos.reduce((a, b) => (b!.price! < a!.price! ? b : a), infos[0]) : undefined);

  return [
    { key: "limit-payment", group: "limit", label: "Most it may pay at once", handles: [h.limits.perPayment], value: null },
    { key: "limit-period", group: "limit", label: "Most it may pay per day", handles: [h.limits.perPeriod], value: null },
    ...at.map(({ i, info, address }): RoleRow => ({ key: `bid-${i}`, group: "bid", label: label(info, address), handles: [h.quotes[i]!], value: amount(info?.price) })),
    ...at.filter(({ i }) => known(h.payouts[i])).map(({ i, info, address }): RoleRow => ({ key: `payout-${i}`, group: "payout", label: label(info, address), handles: [h.payouts[i]!], value: amount(info?.payout) })),
    ...(known(h.received) ? [{ key: "received", group: "settlement" as const, label: "Total the buyer paid", handles: [h.received], value: amount(received) }] : []),
    { key: "winner", group: "settlement", label: "Who bid lowest", handles: at.map(({ i }) => h.isWinner[i]).filter(known), value: lowest ? { kind: "text", text: nameOf(lowest) } : null },
  ];
}

export const permissionKey = (handle: Hex, account: Address) => `${handle}:${account.toLowerCase()}`;

/** A row is readable only when the account may decrypt every ciphertext behind it. */
export const canRead = (allowed: ReadonlySet<string>, row: RoleRow, account: Address) => row.handles.length > 0 && row.handles.every((h) => allowed.has(permissionKey(h, account)));

export async function readRfqHandles(client: PublicClient, rfqId: bigint): Promise<RfqHandles> {
  const at = { address: ADDRESSES.guestRfq as Address, abi: stipendRfqAbi, args: [rfqId] } as const;
  const readLimits = async () => {
    const [allowanceId] = await client.readContract({ ...at, functionName: "getRfqBinding" });
    return client.readContract({ address: ADDRESSES.stipend as Address, abi: stipendAbi, functionName: "getEncryptedState", args: [allowanceId] });
  };
  const [rfq, enc, limits] = await Promise.all([
    client.readContract({ ...at, functionName: "getRfq" }),
    client.readContract({ ...at, functionName: "getEncryptedRfq" }),
    readLimits(),
  ]);
  return { limits: { perPayment: limits[0], perPeriod: limits[1] }, sellers: rfq[5], quotes: enc[0], received: enc[1], isWinner: enc[2], payouts: enc[3] };
}

/** Asks the ACL contract about every ciphertext and every account. Throws if any answer is missing: a gap must not look like "no". */
export async function readPermissions(client: PublicClient, handles: readonly Hex[], accounts: readonly Address[]): Promise<ReadonlySet<string>> {
  const pairs = handles.flatMap((handle) => accounts.map((account) => ({ handle, account })));
  const answers = await client.multicall({
    contracts: pairs.map((p) => ({ address: ADDRESSES.acl as Address, abi: aclAbi, functionName: "persistAllowed", args: [p.handle, p.account] }) as const),
    allowFailure: false,
  });
  return new Set(pairs.filter((_, i) => answers[i]).map((p) => permissionKey(p.handle, p.account)));
}
