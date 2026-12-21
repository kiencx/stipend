import type { Address, Hex, PublicClient, WalletClient } from "viem";
import { MemoryStorage, NotEntitledError as ZamaNotEntitledError, ZamaError, ZamaSDK } from "@zama-fhe/sdk";
import type { GenericStorage, RelayerConfig } from "@zama-fhe/sdk";
import { createConfig } from "@zama-fhe/sdk/viem";
import { bscTestnet as bscTestnetFhe, sepolia as sepoliaFhe } from "@zama-fhe/sdk/chains";
import type { FheChain } from "@zama-fhe/sdk/chains";
import { ConfigError, DecryptionError, NotEntitledError, StipendError } from "./errors.js";

/** One handle to decrypt and the contract whose ACL entry makes it decryptable (the "decryption context"). */
export interface DecryptItem {
  readonly handle: Hex;
  readonly contractAddress: Address;
}

/**
 * The FHE operations the SDK needs. {@link createZamaFhe} implements it with `@zama-fhe/sdk`; tests use a fake.
 * One instance is bound to one account (the signer of decryption permits and the user bound into input proofs).
 */
export interface FheClient {
  readonly account: Address;
  /** Pre-fetches the FHE public key (and its Sepolia verification) and the decryption key pair, so the first
   *  encryption does not take ~30 s. Safe to call more than once. */
  warmUp(): Promise<void>;
  /** Encrypts 64-bit values under ONE input proof bound to (`contractAddress`, this account). */
  encryptUint64(values: readonly bigint[], contractAddress: Address): Promise<{ handles: Hex[]; inputProof: Hex }>;
  /** User-decrypts handles. Retries while the ciphertext is not ready. Throws {@link NotEntitledError} when the
   *  account is not on a handle's ACL. Results are in input order. */
  decryptUint64(items: readonly DecryptItem[], options?: DecryptOptions): Promise<bigint[]>;
  /** Releases workers and subscriptions. */
  dispose(): void;
}

export interface DecryptOptions {
  /** Give up after this long, in ms, whatever the relayer does (a hard deadline). Default 90 000. */
  readonly timeoutMs?: number;
  /** Wait between attempts, in ms. Default 3 000. */
  readonly retryDelayMs?: number;
  readonly signal?: AbortSignal;
}

export interface CreateZamaFheOptions {
  /** Chain-97 public client. */
  readonly publicClient: PublicClient;
  /** Wallet client WITH an account. Signs the EIP-712 decryption permit; never sends a transaction here. */
  readonly walletClient: WalletClient;
  /** `node()` from `@zama-fhe/sdk/node` or `web()` from `@zama-fhe/sdk/web`. Use the `@stipend-protocol/sdk/node` or
   *  `@stipend-protocol/sdk/web` helpers to get the right one. */
  readonly relayer: RelayerConfig;
  /** Chain-97 RPC the Zama SDK uses for its own reads (ACL checks). Defaults to the preset's. */
  readonly rpcUrl?: string;
  /** Sepolia RPC used to verify the FHE public key against Zama's KMSGeneration contract. Defaults to the preset's
   *  (publicnode). Clients on chain 97 still need Sepolia access. */
  readonly sepoliaRpcUrl?: string;
  /** Override the relayer URL, for example to proxy it through the app's backend. */
  readonly relayerUrl?: string;
  /** Credential and decrypted-value cache. Default: in memory, so nothing decrypted is persisted. */
  readonly storage?: GenericStorage;
  /** Zama SDK usage labels on relayer requests. Default "off". */
  readonly telemetry?: "header" | "query" | "off";
}

/** The chain-97 FHE preset with optional RPC/relayer overrides. */
export function stipendFheChain(options: Pick<CreateZamaFheOptions, "rpcUrl" | "sepoliaRpcUrl" | "relayerUrl"> = {}): FheChain {
  const keyChain = options.sepoliaRpcUrl ? { ...sepoliaFhe, network: options.sepoliaRpcUrl } : undefined;
  return {
    ...bscTestnetFhe,
    ...(options.rpcUrl ? { network: options.rpcUrl } : {}),
    ...(options.relayerUrl ? { relayerUrl: options.relayerUrl } : {}),
    ...(keyChain ? { keyVerification: { chain: keyChain } } : {}),
  } as FheChain;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(signal.reason);
    });
  });

/** Creates an {@link FheClient} backed by `@zama-fhe/sdk`. */
export function createZamaFhe(options: CreateZamaFheOptions): FheClient {
  const account = options.walletClient.account?.address;
  if (!account) throw new ConfigError("walletClient needs an account");
  const chain = stipendFheChain(options);
  const config = createConfig({
    chains: [chain],
    publicClient: options.publicClient,
    walletClient: options.walletClient,
    storage: options.storage ?? new MemoryStorage(),
    relayers: { [chain.id]: options.relayer },
    telemetry: options.telemetry ?? "off",
  });
  const sdk = new ZamaSDK(config);
  let warm: Promise<void> | undefined;

  return {
    account,
    warmUp() {
      warm ??= (async () => {
        // The encryption key download (with its Sepolia verification) is the slow part of the first encryption.
        await sdk.relayer.fetchFheEncryptionKeyBytes();
        await sdk.permits.warmTransportKeyPair();
      })().catch((e) => {
        warm = undefined;
        throw e;
      });
      return warm;
    },
    async encryptUint64(values, contractAddress) {
      if (values.length === 0) throw new ConfigError("nothing to encrypt");
      for (const v of values) {
        if (v < 0n || v > 0xffff_ffff_ffff_ffffn) throw new ConfigError("value does not fit in a uint64");
      }
      const r = await sdk.encrypt({
        values: values.map((value) => ({ value, type: "euint64" as const })),
        contractAddress,
        userAddress: account,
      });
      return { handles: [...r.encryptedValues], inputProof: r.inputProof };
    },
    decryptUint64(items, opts = {}) {
      return decryptWithRetry(
        account,
        items,
        (signal) =>
          sdk.decryption.decryptValues(
            items.map((it) => ({ encryptedValue: it.handle, contractAddress: it.contractAddress })),
            signal ? { signal } : undefined,
          ) as Promise<Record<string, unknown>>,
        opts,
      );
    },
    dispose() {
      sdk.terminate();
    },
  };
}

/**
 * The decryption retry loop and error mapping, separate from the Zama SDK so it can be tested offline.
 * - ACL refusal (`NotEntitledError`, `AclUserDecryptionError` anywhere in the cause chain) -> {@link NotEntitledError},
 *   immediately, never retried.
 * - `NO_CIPHERTEXT` (ciphertext not computed yet), retryable Zama errors and non-Zama errors (network) -> retried
 *   every `retryDelayMs` until `timeoutMs`, then {@link DecryptionError} (retryable).
 * - Other Zama errors -> {@link DecryptionError} (not retryable), immediately.
 */
export async function decryptWithRetry(
  account: Address,
  items: readonly DecryptItem[],
  decrypt: (signal?: AbortSignal) => Promise<Record<string, unknown>>,
  opts: DecryptOptions = {},
): Promise<bigint[]> {
  const timeoutMs = opts.timeoutMs ?? 90_000;
  const delay = opts.retryDelayMs ?? 3_000;
  const deadline = Date.now() + timeoutMs;
  // `timeoutMs` is a hard bound, not only a bound on retries: one relayer attempt can otherwise hang until the Zama SDK's
  // own request timeout (an hour). The attempt is aborted through its signal and abandoned at the deadline.
  const hard = AbortSignal.timeout(timeoutMs);
  const signal = opts.signal && typeof AbortSignal.any === "function" ? AbortSignal.any([opts.signal, hard]) : (opts.signal ?? hard);
  for (;;) {
    try {
      const res = await beforeDeadline(decrypt(signal), deadline);
      return items.map((it) => {
        const v = res[it.handle] ?? res[it.handle.toLowerCase()];
        if (v === undefined || v === null) throw new DecryptionError("relayer returned no value for a handle", { retryable: false });
        return toBigIntValue(v);
      });
    } catch (e) {
      if (e instanceof ZamaNotEntitledError || isNotEntitled(e)) throw new NotEntitledError(account, { cause: e });
      if (e instanceof StipendError) throw e;
      const retryable =
        !(e instanceof ZamaError) || e.retryable || e.code === "NO_CIPHERTEXT" || e.name === "NoCiphertextError";
      if (!retryable || Date.now() + delay > deadline) {
        throw new DecryptionError(`decryption failed: ${errorName(e)}`, { retryable, cause: e });
      }
      await sleep(delay, opts.signal);
    }
  }
}

/** A relayer value as a bigint. The relayer returns booleans for an `ebool` (the tripwire state): true / "true" -> 1n,
 *  false / "false" -> 0n, explicitly, as `BigInt("true")` would throw (and be retried as if it were a network error). */
function toBigIntValue(v: unknown): bigint {
  if (v === true || v === "true") return 1n;
  if (v === false || v === "false") return 0n;
  if (typeof v === "bigint") return v;
  if (typeof v === "number" || typeof v === "string") {
    try {
      return BigInt(v);
    } catch (e) {
      throw new DecryptionError(`relayer returned a value that is not a number: ${String(v)}`, { retryable: false, cause: e });
    }
  }
  throw new DecryptionError(`relayer returned a value of type ${typeof v}`, { retryable: false });
}

/** `p`, or a retryable {@link DecryptionError} once `deadline` (epoch ms) passes. */
function beforeDeadline<T>(p: Promise<T>, deadline: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DecryptionError("decryption timed out", { retryable: true })), Math.max(0, deadline - Date.now()));
  });
  p.catch(() => {}); // an attempt abandoned at the deadline may still reject later
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
}

function isNotEntitled(e: unknown): boolean {
  let cur: unknown = e;
  for (let i = 0; i < 5 && cur; i++) {
    const c = cur as { name?: string; code?: string };
    if (c.name === "NotEntitledError" || c.name === "AclUserDecryptionError" || c.code === "NOT_ENTITLED") return true;
    cur = (cur as { cause?: unknown }).cause;
  }
  return false;
}

function errorName(e: unknown): string {
  if (e instanceof Error) return `${e.name}: ${e.message.slice(0, 200)}`;
  return String(e).slice(0, 200);
}
