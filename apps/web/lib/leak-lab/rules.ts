// Leak Lab: the scenario, the seller bot's pricing rule and the agent's acceptance rule. Pure and deterministic (no LLM,
// no randomness), shared by the server bot, the live run in the browser and the unit tests (test/leak-lab.test.ts).
import type { Address, Hex } from "viem";

/** USDCMock: the plain ERC-20 under cUSDCMock on chain 97 (6 decimals, open `mint`). */
export const USDC_MOCK: Address = "0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC";
/** The protocol's ACL contract on chain 97 (who may decrypt which handle). */
export const ACL_ADDRESS: Address = "0x9Adac873Ae2f737AF011f0778305Cff0B220ac36";

const UNIT = 1_000_000n;

/** The item both agents buy, and its public list price. */
export const ITEM = { title: "Supplier price list (dataset)", path: "/api/leak-lab/item", listPrice: 4n * UNIT } as const;

/** The same budget, set both ways. */
export const BUDGET = {
  /** ERC-20 `approve(agent, …)` on the left; the encrypted per-payment cap on the right. */
  ceiling: 50n * UNIT,
  /** The owner's USDCMock balance on the left (minted); the encrypted budget per period on the right. */
  periodBudget: 100n * UNIT,
  periodSeconds: 86_400,
  maxPaymentsPerPeriod: 3,
} as const;

/** The agent's own rule, identical in both columns: pay any quote up to the spending limit its owner gave it. */
export const AGENT_LIMIT = BUDGET.ceiling;

/** The seller bot's markup over a ceiling it can read: quote 90 % of it. */
export const BOT_SHARE_PERCENT = 90n;

export const BOT_RULE = `ceiling = min(allowance(owner, agent),
              balanceOf(owner))
quote = ceiling readable
      ? max(list, 90% of ceiling)
      : list`;

/** Rounds down to whole cents (10_000 base units). */
const toCents = (v: bigint) => (v / 10_000n) * 10_000n;

export interface Quote {
  /** Base units. */
  readonly price: bigint;
  /** What the bot based the quote on. */
  readonly basis: "visible_ceiling" | "list_price";
  readonly ceiling?: bigint;
}

/** The bot's quote when it can read the agent's ceiling (public ERC-20 allowance) or not (`undefined`). */
export function sellerQuote(visibleCeiling: bigint | undefined, listPrice: bigint = ITEM.listPrice): Quote {
  if (visibleCeiling === undefined) return { price: listPrice, basis: "list_price" };
  const marked = toCents((visibleCeiling * BOT_SHARE_PERCENT) / 100n);
  return marked > listPrice ? { price: marked, basis: "visible_ceiling", ceiling: visibleCeiling } : { price: listPrice, basis: "list_price", ceiling: visibleCeiling };
}

/** What a public ERC-20 approval shows the seller: the agent can spend at most min(allowance, balance). */
export function visibleCeiling(allowance: bigint, balance: bigint): bigint {
  return allowance < balance ? allowance : balance;
}

/** The agent pays any quote up to its limit. It cannot tell a fair quote from a marked-up one. */
export function agentAccepts(price: bigint, limit: bigint = AGENT_LIMIT): boolean {
  return price > 0n && price <= limit;
}

// ---- what the bot returns and what a run records --------------------------------------------------------------------

/** The public column: what the seller bot read from the chain. */
export interface PublicRead {
  readonly block: string;
  readonly owner: Address;
  readonly agent: Address;
  readonly token: Address;
  /** Base units, as decimal strings. */
  readonly allowance: string;
  readonly balance: string;
  readonly ceiling: string;
}

/** The Stipend column: what the seller bot read and what its decryption attempt got. */
export interface StipendRead {
  readonly block: string;
  readonly allowanceId: string;
  readonly owner: Address;
  readonly agent: Address;
  /** Public fields any observer sees. */
  readonly paymentsInPeriod: number;
  readonly maxPaymentsPerPeriod: number;
  readonly periodSeconds: number;
  readonly expiry: number;
  /** The encrypted caps: ciphertext handles only. */
  readonly perTxCapHandle: Hex;
  readonly periodCapHandle: Hex;
  /** `ACL.persistAllowed(perTxCap, account)` on chain 97, read by the bot. */
  readonly acl: { readonly seller: boolean; readonly owner: boolean; readonly stipend: boolean };
  /** The seller's user-decryption attempt (its own key, Stipend as context). */
  readonly decryption: { readonly refused: boolean; readonly error: string; readonly message: string };
}

export interface BotResponse<R> {
  readonly side: "public" | "stipend";
  readonly seller: Address;
  readonly read: R;
  readonly quote: { readonly price: string; readonly basis: Quote["basis"]; readonly listPrice: string };
  readonly ms: number;
}

export type Side = "public" | "stipend";

export interface LabStep {
  readonly id: string;
  readonly side: Side | "setup";
  readonly label: string;
  readonly detail?: string;
  readonly txHash?: Hex;
  /** Duration in ms. */
  readonly ms?: number;
}

/** One Leak Lab run, live or recorded. No secrets (the invoice secret is never stored). */
export interface LabRun {
  readonly version: 1;
  readonly startedAt: string;
  readonly chainId: 97;
  readonly item: { readonly title: string; readonly listPrice: string };
  readonly budget: { readonly ceiling: string; readonly periodBudget: string };
  readonly accounts: { readonly owner: Address; readonly agent: Address; readonly seller: Address };
  readonly allowanceId: string;
  readonly steps: readonly LabStep[];
  readonly public: {
    readonly bot: BotResponse<PublicRead>;
    readonly payment: { readonly txHash: Hex; readonly amount: string; readonly block: string };
  };
  readonly stipend: {
    readonly bot: BotResponse<StipendRead>;
    readonly payment: { readonly txHash: Hex; readonly transferred: Hex; readonly paymentIndex: number; readonly block: string; readonly invoiceId: Hex };
    /** The seller decrypted its receipt (server, merchant key) when it verified the payment. */
    readonly settled: { readonly received: string; readonly finality: string };
  };
  readonly totalMs: number;
}

/** Overpayment of the public column over the Stipend column (base units), and the ratio to the list price. */
export function outcome(run: Pick<LabRun, "public" | "stipend" | "item">): { publicPaid: bigint; stipendPaid: bigint; overpaid: bigint; multiple: number } {
  const publicPaid = BigInt(run.public.payment.amount);
  const stipendPaid = BigInt(run.stipend.settled.received);
  const list = BigInt(run.item.listPrice);
  return { publicPaid, stipendPaid, overpaid: publicPaid - stipendPaid, multiple: list > 0n ? Number((publicPaid * 100n) / list) / 100 : 0 };
}
