/** Limits of the live run shared by the server state machine and the page (client-safe: no server imports). */

/** Gas receipts are read at most this many times per finished run (an RPC failure leaves the total null). */
export const MAX_GAS_ATTEMPTS = 3;

/**
 * Guest auctions. Allowance #19 allows 60 payments and 120.00 cUSDC per period; its period is not aligned with the UTC day
 * that quotas count, so one period can hold two days' quota: 2 × 30 = 60 payments of at most 1.87 = 112.20.
 */
export const GUEST_RUN_DAILY_LIMIT = 30;
export const GUEST_PER_CLIENT_DAILY_LIMIT = 5;
/**
 * Bidding time. The contract settles only after the deadline, so everybody waits for it. The keys are loaded before the
 * auction opens: a browser then needs 15 to 20 s to encrypt and send, a cold supplier up to 46 s.
 */
export const GUEST_BIDDING_SECONDS = 90;

/**
 * Friends auctions: two or three visitors bid only against each other, and count against the same daily limits. The page
 * allows prices up to 2.00, so that 60 payments still fit allowance #19 (60 × 2.00 = 120.00). Nothing but the allowance can
 * enforce that: a bid is encrypted, and a round without a hosted supplier can end above it. So the allowance itself caps
 * a payment at 2.00 and has no tripwire: one refused payment must not stop the auctions after it.
 */
/** Phones took up to 41 s to bid in auction #26. */
export const FRIENDS_BIDDING_SECONDS = 100;
export const FRIENDS_MAX_PRICE = 2_000_000n;
