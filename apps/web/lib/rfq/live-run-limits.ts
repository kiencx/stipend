/** Limits of the live run shared by the server state machine and the page (client-safe: no server imports). */

/** Gas receipts are read at most this many times per finished run (an RPC failure leaves the total null). */
export const MAX_GAS_ATTEMPTS = 3;

/**
 * Guest auctions. Allowance #18 allows 20 payments and 40.00 cUSDC per period; its period is not aligned with the UTC day
 * that quotas count, so one period can hold two days' quota: 2 × 10 = 20 payments of at most 1.87 = 37.40.
 */
export const GUEST_RUN_DAILY_LIMIT = 10;
export const GUEST_PER_CLIENT_DAILY_LIMIT = 5;
/** Bidding time: the visitor's browser needs about 15 s to encrypt and send, a cold supplier up to 40 s. */
export const GUEST_BIDDING_SECONDS = 120;
