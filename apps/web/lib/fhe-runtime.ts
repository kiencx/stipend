// Browser FHE runtime: one Zama relayer shared by every FHE client of the page (owner, demo agent), a warm-up started
// as soon as an app page loads, and a small store the UI subscribes to for an honest status.
//
// The relayer is account-agnostic (key download, WASM, encryption worker); each FHE client is bound to one account
// (it signs that account's decryption permits). Sharing the relayer means the FHE key and the WASM are loaded once.
// Decrypted values live only in the FHE clients' in-memory storage and in React state; `forgetAccounts` drops the
// clients of accounts that are no longer in use (wallet change).
import type { FheClient } from "@stipend-protocol/sdk";
import type { PublicClient, WalletClient } from "viem";
import { RPC_URL } from "./endpoints";

export type FhePhase = "idle" | "loading" | "warming" | "ready" | "error";

export interface FheState {
  readonly phase: FhePhase;
  readonly startedAt: number | undefined;
  readonly readyAt: number | undefined;
  readonly error: string | undefined;
  /** Cross-origin isolated: TFHE can use threads (faster encryption). */
  readonly isolated: boolean;
}

const INITIAL: FheState = { phase: "idle", startedAt: undefined, readyAt: undefined, error: undefined, isolated: false };
let state: FheState = INITIAL;
const listeners = new Set<() => void>();

function set(patch: Partial<FheState>): void {
  state = { ...state, ...patch };
  for (const l of listeners) l();
}

export const fheStore = {
  subscribe(l: () => void): () => void {
    listeners.add(l);
    return () => listeners.delete(l);
  },
  getSnapshot: (): FheState => state,
  getServerSnapshot: (): FheState => INITIAL,
};

type Modules = {
  createZamaFhe: typeof import("@stipend-protocol/sdk").createZamaFhe;
  relayer: Parameters<typeof import("@stipend-protocol/sdk").createZamaFhe>[0]["relayer"];
};
let modules: Promise<Modules> | undefined;

/** Loads the SDK (WASM is embedded in this chunk, ~3 MB gzipped) and builds one shared web relayer. */
function loadModules(): Promise<Modules> {
  modules ??= (async () => {
    const [{ createZamaFhe }, { web }] = await Promise.all([import("@stipend-protocol/sdk"), import("@stipend-protocol/sdk/web")]);
    // `createRelayer` is how the Zama SDK instantiates a relayer from its config (not part of the public type). Memoize
    // it so every FHE client of the page shares one relayer; if the shape ever changes, fall back to one per client.
    const base = web() as ReturnType<typeof web> & { createRelayer?: (...a: unknown[]) => unknown };
    const create = base.createRelayer;
    if (typeof create !== "function") return { createZamaFhe, relayer: base };
    let instance: unknown;
    const relayer = { ...base, createRelayer: (...a: unknown[]) => (instance ??= create.apply(base, a)) };
    return { createZamaFhe, relayer };
  })().catch((e) => {
    modules = undefined;
    throw e;
  });
  return modules;
}

const clients = new Map<string, Promise<FheClient>>();

/** Listeners told when an FHE client asks its wallet to sign a decryption permit (EIP-712), so the UI can show that
 *  step. */
type PermitPhase = "requested" | "signed" | "rejected";
const permitListeners = new Set<(account: string, phase: PermitPhase) => void>();
export function onPermit(cb: (account: string, phase: PermitPhase) => void): () => void {
  permitListeners.add(cb);
  return () => permitListeners.delete(cb);
}

/** The wallet client most recently handed to `fheFor` for each account. Permits are signed with THIS one, so an FHE
 *  client created earlier (cached per account) never signs through a provider the user has since switched away from
 *  (several wallet extensions can hold the same address). */
const signers = new Map<string, WalletClient>();

function withPermitHook(walletClient: WalletClient): WalletClient {
  const account = walletClient.account!.address;
  const emit = (p: PermitPhase) => {
    for (const l of permitListeners) l(account, p);
  };
  return {
    ...walletClient,
    signTypedData: (async (args: Parameters<WalletClient["signTypedData"]>[0]) => {
      emit("requested");
      try {
        const signer = signers.get(account.toLowerCase()) ?? walletClient;
        const sig = await signer.signTypedData(args);
        emit("signed");
        return sig;
      } catch (e) {
        emit("rejected");
        throw e;
      }
    }) as WalletClient["signTypedData"],
  };
}
let warmPromise: Promise<void> | undefined;

/** Starts the one-time warm-up (FHE public key + Sepolia verification + WASM + a transport key pair) with a throwaway
 *  in-memory account that never signs anything. Idempotent; safe to call from every app page. */
export function startWarmUp(publicClient: PublicClient): Promise<void> {
  if (warmPromise) return warmPromise;
  set({ phase: "loading", startedAt: Date.now(), error: undefined, isolated: globalThis.crossOriginIsolated === true });
  warmPromise = (async () => {
    const [{ createZamaFhe, relayer }, viem, { generatePrivateKey, privateKeyToAccount }, { bscTestnet }] = await Promise.all([
      loadModules(),
      import("viem"),
      import("viem/accounts"),
      import("viem/chains"),
    ]);
    set({ phase: "warming" });
    const walletClient = viem.createWalletClient({ chain: bscTestnet, transport: viem.http(RPC_URL), account: privateKeyToAccount(generatePrivateKey()) });
    const bootstrap = createZamaFhe({ publicClient, walletClient, relayer, rpcUrl: RPC_URL });
    await bootstrap.warmUp();
    set({ phase: "ready", readyAt: Date.now() });
  })().catch((e: unknown) => {
    warmPromise = undefined;
    set({ phase: "error", error: (e as Error)?.message?.slice(0, 200) ?? "warm-up failed" });
    throw e;
  });
  return warmPromise;
}

/** The FHE client bound to `walletClient`'s account (created once per account, warmed in the background). */
export function fheFor(publicClient: PublicClient, walletClient: WalletClient): Promise<FheClient> {
  const address = walletClient.account?.address.toLowerCase();
  if (!address) return Promise.reject(new Error("wallet client has no account"));
  signers.set(address, walletClient);
  let p = clients.get(address);
  if (!p) {
    p = (async () => {
      const { createZamaFhe, relayer } = await loadModules();
      const fhe = createZamaFhe({ publicClient, walletClient: withPermitHook(walletClient), relayer, rpcUrl: RPC_URL });
      void fhe.warmUp().catch(() => {});
      return fhe;
    })();
    p.catch(() => clients.delete(address));
    clients.set(address, p);
  }
  return p;
}

/** "Decrypted something in this session" flags, per account (a flag only, never a value). They live as long as the
 *  account's FHE client and its permits: `forgetAccounts` drops both, so the UI never promises a signature-free
 *  decryption after the permit is gone. */
const decryptedFlags = new Map<string, Set<string>>();
export function markDecrypted(account: string, what: string): void {
  const a = account.toLowerCase();
  const set = decryptedFlags.get(a) ?? new Set<string>();
  set.add(what);
  decryptedFlags.set(a, set);
}
export function wasDecrypted(account: string, what: string): boolean {
  return clients.has(account.toLowerCase()) && (decryptedFlags.get(account.toLowerCase())?.has(what) ?? false);
}

/** Drops FHE clients (and their in-memory decrypted values and permits) of every account not in `keep`. */
export function forgetAccounts(keep: readonly string[]): void {
  const k = new Set(keep.map((a) => a.toLowerCase()));
  for (const a of [...decryptedFlags.keys()]) if (!k.has(a)) decryptedFlags.delete(a);
  for (const a of [...clients.keys()]) if (!k.has(a)) clients.delete(a);
  for (const a of [...signers.keys()]) if (!k.has(a)) signers.delete(a);
}

/** True once warm-up finished: encrypt actions are enabled. */
export const isFheReady = () => state.phase === "ready";
