/**
 * Guest auctions: a visitor takes a seller's seat in a real StipendRFQ round on chain 97, without a wallet extension.
 *
 * The visitor's browser makes a throwaway wallet, encrypts its own price and later decrypts its own payout. This server
 * plays the buyer: with the demo buyer's key (the OWNER of the guest RFQ contract) it approves that wallet as a seller,
 * sends it a little test gas, opens the RFQ against two hosted demo suppliers and settles it. It never receives the
 * visitor's price: the start request carries an address and nothing else.
 *
 * The state machine and leases are those of live-run.ts, on another market: its own RFQ contract, allowance (#19), wallet
 * and storage keys. The main market and its allowance are never touched. Open, settle and cancel use its write-ahead
 * markers; approving and funding the guest (seatGuest) records each hash as it is sent and waits for it before resending.
 * A function killed between a send and that record can repeat it: harmless for the approval, 0.00012 tBNB for the gas.
 *
 * In a friends auction (guest-room.ts) two or three visitors take all the seats and no hosted supplier bids.
 */
import "server-only";
import { getAddress, isAddress, isAddressEqual, parseEther } from "viem";
import type { Address, Hex, PublicClient, WalletClient } from "viem";
import { stipendRfqAbi } from "@stipend-protocol/sdk";
import { ADDRESSES } from "../config";
import { FRIENDS_BIDDING_SECONDS, GUEST_BIDDING_SECONDS, GUEST_PER_CLIENT_DAILY_LIMIT, GUEST_RUN_DAILY_LIMIT } from "../rfq/live-run-limits";
import { HOSTED_PROVIDERS, hostedProviderReady, providerAuthToken } from "./demo-providers";
import { LiveRunStepError, cachedFor, defaultLiveRunDeps, isProduction, kvConfigured, operatorRuntime, testKeyFromEnv } from "./live-run";
import type { GuestSeatTxs, LiveRunConfig, LiveRunDeps, LiveRunMarket } from "./live-run";
import { providerPriceReady } from "./provider-prices";

/** The two hosted suppliers a guest bids against (an RFQ holds at most three sellers). */
export const GUEST_RIVALS = HOSTED_PROVIDERS.filter((p) => p.id === "alphaflow-research" || p.id === "meridian-onchain");

export const GUEST_MARKET: LiveRunMarket = {
  keyPrefix: "stipend:guest",
  rfqAddress: ADDRESSES.guestRfq,
  providers: GUEST_RIVALS,
  biddingSeconds: GUEST_BIDDING_SECONDS,
  friendsBiddingSeconds: FRIENDS_BIDDING_SECONDS,
  perClientDailyLimit: GUEST_PER_CLIENT_DAILY_LIMIT,
  orderPrefix: "guest-",
  specText: (runId) => `Stipend guest auction: synthetic market-intelligence report on BNB Chain stablecoin flows (run ${runId})`,
};

/** Gas sent to a guest wallet: one quote uses about 0.36M gas (0.000036 tBNB at 0.1 gwei), so room for a retry. */
export const GUEST_GAS_WEI = parseEther("0.00012");
/** A guest wallet holding at least this is not topped up again. */
const GUEST_GAS_ENOUGH_WEI = parseEther("0.00006");
/** Below this the buyer could not finish a round (approve, gas, open, settle: about 0.00045 tBNB). */
export const BUYER_MIN_WEI = parseEther("0.0008");
/** Below this no auction is started: a friends auction seats three people (about 0.00026 tBNB) before the check above is last made. */
export const BUYER_READY_WEI = parseEther("0.0011");
const RECEIPT_TIMEOUT_MS = 25_000;

export function guestRunConfig(opts: { readonly providersReady?: () => boolean } = {}): LiveRunConfig {
  const operatorKey = testKeyFromEnv("STIPEND_GUEST_OWNER_KEY");
  if (!operatorKey) return { available: false, reason: "operator_not_configured" };
  const authToken = providerAuthToken();
  const ready = opts.providersReady ?? (() => GUEST_RIVALS.every((p) => hostedProviderReady(p)));
  if (!authToken || !providerPriceReady(authToken) || !ready()) return { available: false, reason: "providers_not_configured" };
  if (isProduction() && !kvConfigured()) return { available: false, reason: "storage_not_configured" };
  return { available: true, operatorKey, authToken, dailyLimit: GUEST_RUN_DAILY_LIMIT };
}

/** Addresses that already have a role or are contracts of the system: never a guest. */
const RESERVED: readonly string[] = [...Object.values(ADDRESSES), ...HOSTED_PROVIDERS.map((p) => p.sellerAddress)].map((a) => a.toLowerCase());

/** The guest's address from a request body, or null when it is not one this market can seat. */
export function guestAddress(raw: unknown): Address | null {
  if (typeof raw !== "string" || !isAddress(raw, { strict: false })) return null;
  if (/^0x0{30}/i.test(raw) || RESERVED.includes(raw.toLowerCase())) return null; // zero address, precompiles, own roles
  return getAddress(raw.toLowerCase()); // a wrong checksum would only fail later, inside the ABI encoder
}

export interface GuestRunDeps extends LiveRunDeps {
  /** False when the demo buyer's wallet cannot pay for another round. */
  buyerHasGas(): Promise<boolean>;
  /** Whether an address has contract code. A friends auction asks before it pays for the first seat. */
  hasCode(address: Address): Promise<boolean>;
}

export function defaultGuestRunDeps(config: Extract<LiveRunConfig, { available: true }>): GuestRunDeps {
  const runtime = () => operatorRuntime(config.operatorKey, GUEST_MARKET.rfqAddress);
  return {
    ...defaultLiveRunDeps(config, GUEST_MARKET),
    buyerHasGas: () => buyerGasReader(runtime),
    hasCode: async (address) => ((await runtime().publicClient.getCode({ address })) ?? "0x") !== "0x",
    prepareGuest: (guest, sent, onSent) => seatGuest(runtime(), guest, sent, onSent),
  };
}

export interface SeatClients {
  readonly publicClient: Pick<PublicClient, "readContract" | "getCode" | "getBalance" | "getTransactionCount" | "getGasPrice" | "waitForTransactionReceipt">;
  readonly walletClient: Pick<WalletClient, "writeContract" | "sendTransaction">;
  readonly address: Address;
}

/** Approves the guest as a seller and sends it gas. Skips what the chain shows is done and what `sent` has in flight. */
export async function seatGuest(clients: SeatClients, guest: Address, sent: GuestSeatTxs, onSent: (txs: GuestSeatTxs) => Promise<void>): Promise<void> {
  const { publicClient, address } = clients;
  const walletClient = clients.walletClient as WalletClient;
  const [code, approved, guestBalance, buyerBalance] = await Promise.all([
    publicClient.getCode({ address: guest }),
    publicClient.readContract({ address: GUEST_MARKET.rfqAddress, abi: stipendRfqAbi, functionName: "approvedSeller", args: [guest] }),
    publicClient.getBalance({ address: guest }),
    publicClient.getBalance({ address }),
  ]);
  // A throwaway wallet has no code. A contract could refuse the gas after the approval was paid for.
  if (code && code !== "0x") throw new LiveRunStepError("prepare_failed");
  const needApproval = !approved;
  const needGas = guestBalance < GUEST_GAS_ENOUGH_WEI;
  if (!needApproval && !needGas) return;
  let { approveTx, fundTx } = sent;
  const sendApproval = needApproval && !approveTx;
  const sendGas = needGas && !fundTx;
  if (sendApproval || sendGas) {
    if (buyerBalance < BUYER_MIN_WEI) throw new LiveRunStepError("buyer_out_of_gas");
    // One wallet, consecutive nonces, one confirmation wait for both.
    let nonce = await publicClient.getTransactionCount({ address, blockTag: "pending" });
    const gasPrice = await publicClient.getGasPrice();
    const common = { account: walletClient.account!, chain: walletClient.chain, gasPrice };
    if (sendApproval) {
      approveTx = await walletClient.writeContract({ ...common, address: GUEST_MARKET.rfqAddress, abi: stipendRfqAbi, functionName: "setSellers", args: [[guest], true], nonce: nonce++ });
      await onSent({ approveTx, fundTx });
    }
    if (sendGas) {
      fundTx = await walletClient.sendTransaction({ ...common, to: guest, value: GUEST_GAS_WEI, nonce });
      await onSent({ approveTx, fundTx });
    }
  }
  const waitFor = [needApproval ? approveTx : null, needGas ? fundTx : null].filter((h): h is Hex => h !== null);
  const receipts = await Promise.all(waitFor.map((hash) => publicClient.waitForTransactionReceipt({ hash, timeout: RECEIPT_TIMEOUT_MS })));
  if (receipts.some((r) => r.status !== "success")) throw new LiveRunStepError("prepare_reverted");
}

let gasReader: (() => Promise<boolean>) | undefined;
/** Memoized for 20 s per instance: every page load asks. */
function buyerGasReader(runtime: () => ReturnType<typeof operatorRuntime>): Promise<boolean> {
  gasReader ??= cachedFor(20_000, async () => {
    const { publicClient, address } = runtime();
    return (await publicClient.getBalance({ address })) >= BUYER_READY_WEI;
  });
  return gasReader();
}

export function sameGuest(a: Address | undefined, b: Address): boolean {
  return Boolean(a && isAddressEqual(a, b));
}
