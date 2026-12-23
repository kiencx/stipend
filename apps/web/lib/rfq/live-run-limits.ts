/** Limits of the live run shared by the server state machine and the page (client-safe: no server imports). */

/** Gas receipts are read at most this many times per finished run (an RPC failure leaves the total null). */
export const MAX_GAS_ATTEMPTS = 3;

/**
 * Guest auctions. Allowance #19 allows 60 payments and 120.00 cUSDC per period; its period is not aligned with the UTC day
 * that quotas count, so one period can hold two days' quota: 2 × 30 = 60 payments of at most 1.87 = 112.20.
 */
export const GUEST_RUN_DAILY_LIMIT = 30;
export const GUEST_PER_CLIENT_DAILY_LIMIT = 5;
/** Bidding time: the visitor's browser needs about 15 s to encrypt and send, a cold supplier up to 40 s. */
export const GUEST_BIDDING_SECONDS = 120;
