"use client";
// Builds SDK clients for the connected owner, wiring wallet prompts into the step runner so every encrypt / sign /
// mine / decrypt phase shows its own state.
import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import type { FheClient, StipendOwner } from "@stipend-protocol/sdk";
import type { Hex, WalletClient } from "viem";
import { publicClient } from "./chain";
import { fheFor, onPermit } from "./fhe-runtime";
import type { RunControl } from "./use-runner";

/** Fired on `window` with the hash whenever a transaction from the connected wallet is broadcast. Balance views
 *  listen to it (`useRefreshAfterTx`) and refresh once the transaction is mined. */
export const OWNER_TX_EVENT = "stipend:owner-tx";

/** A wallet client whose transaction prompts are reported to `ctl` (when given): "Confirm in your wallet", then
 *  "Waiting for the block" with the hash. Every broadcast is also announced with {@link OWNER_TX_EVENT}. */
export function trackedWallet(walletClient: WalletClient, ctl?: RunControl, what = "transaction"): WalletClient {
  type AnyFn = (a: unknown) => Promise<Hex>;
  const track = (fn: AnyFn): AnyFn => async (a) => {
    ctl?.step("sign", `Confirm the ${what} in your wallet`);
    const hash = await fn(a);
    ctl?.step("mine", "Waiting for the block", { txHash: hash });
    if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(OWNER_TX_EVENT, { detail: hash }));
    return hash;
  };
  return {
    ...walletClient,
    writeContract: track(walletClient.writeContract as unknown as AnyFn) as unknown as WalletClient["writeContract"],
    sendTransaction: track(walletClient.sendTransaction as unknown as AnyFn) as unknown as WalletClient["sendTransaction"],
  };
}

export async function ownerFhe(walletClient: WalletClient): Promise<FheClient> {
  return fheFor(publicClient(), walletClient);
}

export async function ownerClient(walletClient: WalletClient, ctl?: RunControl, what?: string): Promise<StipendOwner> {
  const [{ createStipendOwner }, fhe] = await Promise.all([import("@stipend-protocol/sdk"), ownerFhe(walletClient)]);
  return createStipendOwner({ publicClient: publicClient(), walletClient: trackedWallet(walletClient, ctl, what), fhe });
}

/** Runs a decryption, showing "sign the permit" (only when the wallet is actually asked) and "decrypting". */
export async function withDecryptSteps<T>(ctl: RunControl, account: string, fn: () => Promise<T>): Promise<T> {
  ctl.step("decrypt", "Preparing the decryption request");
  const off = onPermit((acct, phase) => {
    if (acct.toLowerCase() !== account.toLowerCase()) return;
    if (phase === "requested") ctl.step("permit", "Sign the decryption permit in your wallet (one per contract: Stipend, StipendRFQ, or the token; reused afterwards)");
    if (phase === "signed") ctl.step("decrypt2", "Decrypting through the Zama relayer");
  });
  try {
    return await fn();
  } finally {
    off();
  }
}

/** Refreshes the queries under `keys` after every transaction of the connected wallet is mined (gas and token
 *  balances, which a transaction changes: gas, tBNB forwarded to an agent, faucet claims). */
export function useRefreshAfterTx(keys: readonly (readonly unknown[])[]): void {
  const qc = useQueryClient();
  const serialized = JSON.stringify(keys);
  useEffect(() => {
    const list = JSON.parse(serialized) as unknown[][];
    const onTx = (e: Event) => {
      const hash = (e as CustomEvent<Hex>).detail;
      void publicClient()
        .waitForTransactionReceipt({ hash, timeout: 180_000 })
        .catch(() => undefined)
        .then(() => Promise.all(list.map((queryKey) => qc.invalidateQueries({ queryKey }))));
    };
    window.addEventListener(OWNER_TX_EVENT, onTx);
    return () => window.removeEventListener(OWNER_TX_EVENT, onTx);
  }, [qc, serialized]);
}
