// A small shared cache for IMMUTABLE server data: Next's data cache through `unstable_cache` (on Vercel, shared by
// every function instance and kept across deployments), so a cold instance does not redo work another one already did.
// Used only for values that can never change: closed block ranges of public Payment logs, and the merchant's decrypted
// receipt amounts by ciphertext handle (a handle never changes value; /merchant shows these amounts to everyone).
// Nothing secret goes in: no key, no invoice secret, no cap of any allowance.
import "server-only";
import { unstable_cache } from "next/cache";

/** Thrown by a `compute` that has nothing to store (the value is unknown here). Never cached. */
export class CacheMiss extends Error {
  constructor() {
    super("cache miss");
    this.name = "CacheMiss";
  }
}

/**
 * The value stored under `key`, or `compute()`'s, stored forever (JSON-serializable values only). A `compute` that
 * throws stores nothing and its error is rethrown. Outside a Next.js request (unit tests, scripts) there is no data
 * cache: `compute()` runs directly.
 */
export async function cachedForever<T>(key: readonly string[], compute: () => Promise<T>): Promise<T> {
  let ran = false;
  try {
    return (await unstable_cache(
      async () => {
        ran = true;
        return compute();
      },
      ["stipend", ...key],
      { revalidate: false },
    )()) as T;
  } catch (e) {
    if (ran) throw e;
    return compute(); // no data cache in this context
  }
}
