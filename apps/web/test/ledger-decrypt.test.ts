// The ledger's background decryption is hard-bounded: a relayer call that never settles cannot hold the shared slot
// (and every later ledger request) or the function invocation.
import { describe, expect, it } from "vitest";
import { DECRYPT_DEADLINE_MS, sharedDecrypt } from "@/lib/server/ledger";

describe("ledger decryption deadline", () => {
  it("settles a never-resolving decryption at the deadline, aborts it and frees the shared slot", async () => {
    let signal: AbortSignal | undefined;
    let calls = 0;
    const hang = (s: AbortSignal) => {
      calls++;
      signal = s;
      return new Promise<never>(() => {});
    };
    const t0 = Date.now();
    const first = sharedDecrypt(hang, 60);
    expect(sharedDecrypt(hang, 60)).toBe(first); // concurrent requests share it
    await expect(first).resolves.toEqual({ ms: null, error: "decryption_timeout" });
    expect(Date.now() - t0).toBeLessThan(1_000);
    await new Promise((r) => setTimeout(r, 20));
    expect(signal?.aborted).toBe(true);
    expect(calls).toBe(1);
    // The slot is free: the next request starts a new call.
    await expect(sharedDecrypt(async () => [1n], 60)).resolves.toMatchObject({ error: null });
  });

  it("reports a failed decryption by its code, and the production deadline fits the 60 s function limit", async () => {
    await expect(sharedDecrypt(async () => Promise.reject(Object.assign(new Error("x"), { code: "decryption_failed" })), 60)).resolves.toEqual({
      ms: null,
      error: "decryption_failed",
    });
    expect(DECRYPT_DEADLINE_MS).toBeLessThan(60_000);
  });
});
