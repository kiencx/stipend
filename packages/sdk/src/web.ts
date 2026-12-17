/**
 * Browser entry: an FHE client with the `web()` relayer (encryption in a Web Worker, WASM embedded in the bundle).
 * Storage defaults to memory, so permits, transport keys and decrypted values are not persisted in IndexedDB.
 */
import { web } from "@zama-fhe/sdk/web";
import type { WebRelayerOptions } from "@zama-fhe/sdk/web";
import { createZamaFhe } from "./fhe.js";
import type { CreateZamaFheOptions, FheClient } from "./fhe.js";

export { web };

export function createWebFhe(
  options: Omit<CreateZamaFheOptions, "relayer"> & { readonly relayerOptions?: WebRelayerOptions },
): FheClient {
  const { relayerOptions, ...rest } = options;
  return createZamaFhe({ ...rest, relayer: web(relayerOptions) });
}
