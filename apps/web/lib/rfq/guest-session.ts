// A guest seller's session: a throwaway key, the price it bid and its run id. Generated in this tab and kept ONLY in
// sessionStorage (cleared when the tab closes). The key and the price are never sent anywhere: the browser signs, encrypts
// and decrypts locally, and the server only learns the address.
import { createWalletClient } from "viem";
import type { Hex, WalletClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { bscTestnet } from "@stipend-protocol/sdk";
import type { FheClient, StipendRfqSeller } from "@stipend-protocol/sdk";
import { publicClient } from "../chain";
import { ADDRESSES } from "../config";
import { fheFor } from "../fhe-runtime";
import { chainTransport } from "../transport";

const STORAGE_KEY = "stipend.guestSeller.v1";

export interface GuestSession {
  readonly key: Hex;
  /** Base units, decimal string. */
  readonly price: string;
  readonly runId: string | null;
  /** The waiting room, when bidding against friends. */
  readonly roomId: string | null;
  /** This visitor opened that room. */
  readonly host?: boolean;
  readonly quoteTx: Hex | null;
  readonly quoteHandle: Hex | null;
  /** Base units, decimal string; null until decrypted. */
  readonly payout: string | null;
}

const HEX32 = /^0x[0-9a-fA-F]{64}$/;
/** Run and room ids, as the server makes them. */
export const ROOM_ID = /^[A-Za-z0-9_-]{8,32}$/;

/** Parses a stored session; anything malformed counts as none. */
export function parseGuestSession(raw: string | null): GuestSession | null {
  if (!raw) return null;
  try {
    const s = JSON.parse(raw) as Record<string, unknown>;
    if (typeof s.key !== "string" || !HEX32.test(s.key)) return null;
    if (typeof s.price !== "string" || !/^\d{1,20}$/.test(s.price)) return null;
    const hex = (v: unknown) => (typeof v === "string" && HEX32.test(v) ? (v as Hex) : null);
    const id = (v: unknown) => (typeof v === "string" && ROOM_ID.test(v) ? v : null);
    return {
      key: s.key as Hex,
      price: s.price,
      runId: id(s.runId),
      roomId: id(s.roomId),
      ...(s.host === true ? { host: true } : {}),
      quoteTx: hex(s.quoteTx),
      quoteHandle: hex(s.quoteHandle),
      payout: typeof s.payout === "string" && /^\d{1,20}$/.test(s.payout) ? s.payout : null,
    };
  } catch {
    return null;
  }
}

export function loadGuestSession(): GuestSession | null {
  try {
    return parseGuestSession(sessionStorage.getItem(STORAGE_KEY));
  } catch {
    return null;
  }
}

export function saveGuestSession(s: GuestSession | null): void {
  try {
    if (s) sessionStorage.setItem(STORAGE_KEY, JSON.stringify(s));
    else sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Storage blocked: the auction still works, it just does not survive a reload.
  }
}

export function newGuestSession(price: bigint): GuestSession {
  return { key: generatePrivateKey(), price: price.toString(), runId: null, roomId: null, quoteTx: null, quoteHandle: null, payout: null };
}

/** The session for a new click on "start": keeps the key of one the server may already have seated (its answer was lost). */
export function sessionToStart(previous: GuestSession | null, price: bigint): GuestSession {
  const fresh = newGuestSession(price);
  return previous && previous.runId === null ? { ...fresh, key: previous.key } : fresh;
}

export const guestAddressOf = (s: GuestSession) => privateKeyToAccount(s.key).address;

const guestWallet = (s: GuestSession): WalletClient => createWalletClient({ account: privateKeyToAccount(s.key), chain: bscTestnet, transport: chainTransport() });

/** The guest's decryption client: it signs requests with the throwaway key, in this tab. */
export const guestFhe = (s: GuestSession): Promise<FheClient> => fheFor(publicClient(), guestWallet(s));

/** The guest's seller client. Every signature is made locally by the throwaway key; nothing prompts the visitor. */
export async function guestSeller(s: GuestSession): Promise<StipendRfqSeller> {
  const walletClient = guestWallet(s);
  const [{ createStipendRfqSeller }, fhe] = await Promise.all([import("@stipend-protocol/sdk"), fheFor(publicClient(), walletClient)]);
  return createStipendRfqSeller({ publicClient: publicClient(), walletClient, fhe, rfqAddress: ADDRESSES.guestRfq });
}

/**
 * The page promises "the lowest bid is paid exactly what it asked". The contract also has a second-price mode, which its
 * owner may choose, so read the auction's own mode (fixed when it opened) before a bid is sent.
 */
export async function assertPaidAsBid(seller: Pick<StipendRfqSeller, "getRfq">, rfqId: bigint): Promise<void> {
  if ((await seller.getRfq(rfqId)).pricing !== "first_price") throw new Error("This auction would not pay the winner its own price, so your bid was not sent.");
}

export interface GuestBid {
  readonly name: string;
  readonly price: bigint;
  readonly you: boolean;
}

export type GuestVerdict =
  /** You were paid: your bid was the lowest. */
  | "won"
  /** You were paid 0 and a rival's bid was lower. Among friends (no bid is published) also: equal, from an earlier seat. */
  | "lost"
  /** You were paid 0 although no revealed bid beat yours: a cap, the tripwire or the balance stopped the payment. */
  | "unpaid"
  /** You were paid 0, and neither the rivals' bids nor a paid rival is known: the page cannot say why. */
  | "unexplained"
  /** Your quote was not on chain when bidding closed. */
  | "no_bid";

/** What the guest's own decrypted payout means, given the rivals' bids published after settlement. */
export function guestVerdict(p: { friends?: boolean; quoted: boolean; price: bigint; payout: bigint; rivals: readonly bigint[]; rivalPaid: boolean }): GuestVerdict {
  if (!p.quoted) return "no_bid";
  if (p.payout > 0n) return "won";
  // The guest sits first, so an equal bid still wins: only a strictly lower rival explains a zero payout.
  if (p.friends || p.rivalPaid || p.rivals.some((r) => r < p.price)) return "lost";
  return p.rivals.length > 0 ? "unpaid" : "unexplained";
}
