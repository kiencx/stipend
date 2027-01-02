/**
 * "Try to read the others' numbers" on /try: real decryption requests, made with the visitor's own key, for the visitor's
 * bid (which opens) and for the rivals' bids and the buyer's limit (which must not).
 */
import type { Address, Hex } from "viem";
import type { FheClient } from "@stipend-protocol/sdk";
import { ADDRESSES } from "../config";
import type { RfqHandles } from "./role-view";

export interface ReadTarget {
  readonly key: string;
  readonly label: string;
  /** The visitor's own number: the one this key should open. */
  readonly own: boolean;
  readonly handle: Hex;
  readonly contractAddress: Address;
}

export type ReadOutcome =
  | { readonly kind: "opened"; readonly units: bigint }
  /** The visitor's wallet is not on the number's access list. */
  | { readonly kind: "refused" }
  /** Anything else, such as a network error. It proves nothing, so it must never be shown as a refusal. */
  | { readonly kind: "unanswered" };

const ZERO_HANDLE = `0x${"0".repeat(64)}`;
const DECRYPT_TIMEOUT_MS = 60_000;

/** The visitor's bid first, then each rival's bid and the buyer's limit per payment. Sellers that did not bid are left out. */
export function readTargets(h: RfqHandles, me: Address, names: readonly { readonly address: Address; readonly name: string }[]): ReadTarget[] {
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const bids = h.sellers.flatMap((address, i): ReadTarget[] => {
    const handle = h.quotes[i];
    if (handle === undefined || handle === ZERO_HANDLE) return [];
    const own = same(address, me);
    const name = names.find((n) => same(n.address, address))?.name ?? `${address.slice(0, 6)}…${address.slice(-4)}`;
    return [{ key: `bid-${i}`, label: own ? "Your bid" : `Bid of ${name}`, own, handle, contractAddress: ADDRESSES.guestRfq as Address }];
  });
  return [
    ...bids.filter((b) => b.own),
    ...bids.filter((b) => !b.own),
    { key: "limit", label: "Most the buyer may pay", own: false, handle: h.limits.perPayment, contractAddress: ADDRESSES.stipend as Address },
  ];
}

export async function tryRead(fhe: Pick<FheClient, "decryptUint64">, t: ReadTarget): Promise<ReadOutcome> {
  try {
    const [units] = await fhe.decryptUint64([{ handle: t.handle, contractAddress: t.contractAddress }], { timeoutMs: DECRYPT_TIMEOUT_MS });
    return units === undefined ? { kind: "unanswered" } : { kind: "opened", units };
  } catch (e) {
    return { kind: (e as { code?: unknown } | null)?.code === "not_entitled" ? "refused" : "unanswered" };
  }
}
