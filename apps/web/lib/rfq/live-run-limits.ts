/** Limits of the live run shared by the server state machine and the page (client-safe: no server imports). */

/** Gas receipts are read at most this many times per finished run (an RPC failure leaves the total null). */
export const MAX_GAS_ATTEMPTS = 3;

/**
 * No visitor meets a daily limit (removed on 31 Dec 2026, for the judging). A market runs one auction at a time and each
 * takes at least 90 s of bidding, so at most 960 fit in 24 hours. The counters stop at 1,000 only to match the allowances
 * that pay: 1,000 payments and 2,000.00 cUSDC per 24 hours, at prices of at most 2.00. What really ends the auctions is
 * the demo wallets' test gas; both pages then say that live auctions are paused.
 */
export const AUCTIONS_PER_DAY = 1_000;
/**
 * Bidding time. The contract settles only after the deadline, so everybody waits for it. The keys are loaded before the
 * auction opens: a browser then needs 15 to 20 s to encrypt and send, a cold supplier up to 46 s.
 */
export const GUEST_BIDDING_SECONDS = 90;

/**
 * Friends auctions: two or three visitors bid only against each other, through the same market. The page
 * allows prices up to 2.00, so that 1,000 payments still fit the allowance (1,000 × 2.00 = 2,000.00). Nothing but the allowance can
 * enforce that: a bid is encrypted, and a round without a hosted supplier can end above it. So the allowance itself caps
 * a payment at 2.00 and has no tripwire: one refused payment must not stop the auctions after it.
 */
/** Phones took up to 41 s to bid in auction #26. */
export const FRIENDS_BIDDING_SECONDS = 100;
export const FRIENDS_MAX_PRICE = 2_000_000n;
