/** Limits of the live run shared by the server state machine and the page (client-safe: no server imports). */

/** Gas receipts are read at most this many times per finished run (an RPC failure leaves the total null). */
export const MAX_GAS_ATTEMPTS = 3;
