import { describe, expect, it } from "vitest";
import { RATE_LIMITED_MESSAGE, apiErrorMessage, isRateLimited, ledgerPollDelay } from "@/lib/http";

describe("API answers in the browser", () => {
  it("treats the firewall's 403 and a route's 429 as rate limiting, with one plain message", () => {
    expect(isRateLimited(403)).toBe(true);
    expect(isRateLimited(429)).toBe(true);
    expect(isRateLimited(402)).toBe(false);
    expect(apiErrorMessage("The ledger", 403)).toBe(RATE_LIMITED_MESSAGE);
    expect(apiErrorMessage("The ledger", 429, { message: "x" })).toBe(RATE_LIMITED_MESSAGE);
  });

  it("uses the server's message without a shouting full stop, or a neutral fallback", () => {
    expect(apiErrorMessage("The bot", 502, { message: "The bot could not read the chain (HttpRequestError)!" })).toBe(
      "The bot could not read the chain (HttpRequestError).",
    );
    expect(apiErrorMessage("The bot", 500)).toBe("The bot is not available right now (HTTP 500). Try again in a moment.");
    expect(apiErrorMessage("The bot", 503)).toMatch(/not configured/);
  });

  it("backs the ledger polling off while receipts decrypt, then polls every 30 s", () => {
    expect([0, 1, 2, 3, 4, 5, 9].map((n) => ledgerPollDelay(n, true))).toEqual([3_000, 4_000, 6_000, 10_000, 20_000, 30_000, 30_000]);
    expect(ledgerPollDelay(0, false)).toBe(30_000);
    // Worst case in the first minute: the load plus polls at 3, 7, 13, 23 and 43 s = 6 requests, far under 30 per minute.
    let t = 0;
    let n = 1;
    for (let i = 0; t + ledgerPollDelay(i, true) <= 60_000; i++, n++) t += ledgerPollDelay(i, true);
    expect(n).toBe(6);
  });
});
