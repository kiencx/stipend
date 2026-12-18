// Offline tests of the decryption retry loop and error mapping (fhe.ts), with the real Zama SDK error classes.
import { describe, expect, it } from "vitest";
import { NoCiphertextError, NotEntitledError as ZamaNotEntitledError, ZamaError } from "@zama-fhe/sdk";
import { DecryptionError, NotEntitledError, decryptWithRetry } from "../src/index.js";
import type { DecryptItem } from "../src/index.js";
import { AGENT, D } from "./helpers.js";

const H = `0x${"AB".repeat(32)}` as const;
const items: DecryptItem[] = [{ handle: H, contractAddress: D.token }];
const fast = { retryDelayMs: 1, timeoutMs: 200 };

function scripted(steps: (() => Record<string, unknown>)[]) {
  let calls = 0;
  const fn = async () => {
    const step = steps[Math.min(calls, steps.length - 1)]!;
    calls++;
    return step();
  };
  return { fn, calls: () => calls };
}

describe("decryptWithRetry", () => {
  it("returns values in input order, whatever the key case", async () => {
    const s = scripted([() => ({ [H.toLowerCase()]: 25n })]);
    expect(await decryptWithRetry(AGENT.address, items, s.fn, fast)).toEqual([25n]);
  });

  it("maps ebool results (booleans or their strings) to 1n / 0n, without retrying", async () => {
    const H2 = `0x${"CD".repeat(32)}` as const;
    const H3 = `0x${"EF".repeat(32)}` as const;
    const H4 = `0x${"12".repeat(32)}` as const;
    const four: DecryptItem[] = [H, H2, H3, H4].map((handle) => ({ handle, contractAddress: D.token }));
    const s = scripted([() => ({ [H]: true, [H2]: false, [H3]: "true", [H4]: "false" })]);
    expect(await decryptWithRetry(AGENT.address, four, s.fn, fast)).toEqual([1n, 0n, 1n, 0n]);
    expect(s.calls()).toBe(1);
  });

  it("refuses a value that is not a number at once, not as a retryable network error", async () => {
    const s = scripted([() => ({ [H]: "yes" })]);
    const e = await decryptWithRetry(AGENT.address, items, s.fn, fast).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(DecryptionError);
    expect((e as DecryptionError).retryable).toBe(false);
    expect(s.calls()).toBe(1);
  });

  it("maps the Zama NotEntitledError to NotEntitledError at once (no retry)", async () => {
    const s = scripted([
      () => {
        throw new ZamaNotEntitledError({ encryptedValue: H, contractAddress: D.token, account: AGENT.address });
      },
    ]);
    const e = await decryptWithRetry(AGENT.address, items, s.fn, fast).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(NotEntitledError);
    expect((e as NotEntitledError).account).toBe(AGENT.address);
    expect(s.calls()).toBe(1);
  });

  it("finds an ACL refusal deeper in the cause chain", async () => {
    const s = scripted([
      () => {
        throw new Error("wrapped", { cause: Object.assign(new Error("acl"), { name: "AclUserDecryptionError" }) });
      },
    ]);
    await expect(decryptWithRetry(AGENT.address, items, s.fn, fast)).rejects.toBeInstanceOf(NotEntitledError);
    expect(s.calls()).toBe(1);
  });

  it("retries while the ciphertext is not ready, then succeeds", async () => {
    const s = scripted([
      () => {
        throw new NoCiphertextError("not yet");
      },
      () => {
        throw new NoCiphertextError("not yet");
      },
      () => ({ [H]: "7" }),
    ]);
    expect(await decryptWithRetry(AGENT.address, items, s.fn, fast)).toEqual([7n]);
    expect(s.calls()).toBe(3);
  });

  it("retries network errors until the deadline, then fails retryable", async () => {
    const s = scripted([
      () => {
        throw new TypeError("fetch failed");
      },
    ]);
    const e = await decryptWithRetry(AGENT.address, items, s.fn, { retryDelayMs: 5, timeoutMs: 60 }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(DecryptionError);
    expect((e as DecryptionError).retryable).toBe(true);
    expect(s.calls()).toBeGreaterThan(2);
  });

  it("fails at once, not retryable, on a non-retryable Zama error", async () => {
    const s = scripted([
      () => {
        throw new ZamaError("CONFIGURATION", "bad config", { retryable: false });
      },
    ]);
    const e = await decryptWithRetry(AGENT.address, items, s.fn, fast).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(DecryptionError);
    expect((e as DecryptionError).retryable).toBe(false);
    expect(s.calls()).toBe(1);
  });

  it("refuses an answer without the requested handle", async () => {
    const s = scripted([() => ({ "0x00": 1n })]);
    const e = await decryptWithRetry(AGENT.address, items, s.fn, fast).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(DecryptionError);
    expect((e as DecryptionError).retryable).toBe(false);
  });

  it("gives up at the deadline even if one attempt never settles, and aborts it", async () => {
    let seen: AbortSignal | undefined;
    const hang = (signal?: AbortSignal) => {
      seen = signal;
      return new Promise<Record<string, unknown>>(() => {});
    };
    const t0 = Date.now();
    const e = await decryptWithRetry(AGENT.address, items, hang, { retryDelayMs: 5, timeoutMs: 80 }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(DecryptionError);
    expect((e as DecryptionError).retryable).toBe(true);
    expect((e as Error).message).toMatch(/timed out/);
    expect(Date.now() - t0).toBeLessThan(2_000);
    await new Promise((r) => setTimeout(r, 30));
    expect(seen?.aborted).toBe(true);
  });

  it("stops waiting when aborted", async () => {
    const s = scripted([
      () => {
        throw new NoCiphertextError("not yet");
      },
    ]);
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error("stop")), 20);
    await expect(decryptWithRetry(AGENT.address, items, s.fn, { retryDelayMs: 1_000, timeoutMs: 10_000, signal: ac.signal })).rejects.toThrow(
      "stop",
    );
  });
});
