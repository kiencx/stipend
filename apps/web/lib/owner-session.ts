"use client";
// Builds SDK clients for the connected owner, wiring wallet prompts into the step runner so every encrypt / sign /
// mine / decrypt phase shows its own state.
import type { FheClient, StipendOwner } from "@stipend/sdk";
import type { Hex, WalletClient } from "viem";
import { publicClient } from "./chain";
import { fheFor, onPermit } from "./fhe-runtime";
import type { RunControl } from "./use-runner";

/** A wallet client whose transaction prompts are reported to `ctl`: "Confirm in your wallet", then "Waiting for the
 *  block" with the hash. */
export function trackedWallet(walletClient: WalletClient, ctl?: RunControl, what = "transaction"): WalletClient {
  if (!ctl) return walletClient;
  type AnyFn = (a: unknown) => Promise<Hex>;
  const track = (fn: AnyFn): AnyFn => async (a) => {
    ctl.step("sign", `Confirm the ${what} in your wallet`);
    const hash = await fn(a);
    ctl.step("mine", "Waiting for the block", { txHash: hash });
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
  const [{ createStipendOwner }, fhe] = await Promise.all([import("@stipend/sdk"), ownerFhe(walletClient)]);
  return createStipendOwner({ publicClient: publicClient(), walletClient: trackedWallet(walletClient, ctl, what), fhe });
}

/** Runs a decryption, showing "sign the permit" (only when the wallet is actually asked) and "decrypting". */
export async function withDecryptSteps<T>(ctl: RunControl, account: string, fn: () => Promise<T>): Promise<T> {
  ctl.step("decrypt", "Preparing the decryption request");
  const off = onPermit((acct, phase) => {
    if (acct.toLowerCase() !== account.toLowerCase()) return;
    if (phase === "requested") ctl.step("permit", "Sign the decryption permit in your wallet (one per contract: Stipend for caps, the token for receipts; reused afterwards)");
    if (phase === "signed") ctl.step("decrypt2", "Decrypting through the Zama relayer");
  });
  try {
    return await fn();
  } finally {
    off();
  }
}
