import { BaseError, ContractFunctionRevertedError, ExecutionRevertedError, decodeErrorResult } from "viem";
import type { Abi, Account, Address, Hex, PublicClient, TransactionReceipt, WalletClient } from "viem";
import { DEFAULT_GAS_PRICE } from "./chain.js";
import { ConfigError, ContractRevertError, TransactionError } from "./errors.js";
import { confidentialTokenAbi, stipendAbi, stipendFaucetAbi, stipendRfqAbi } from "./generated/abis.js";

/** Everything a role needs to send transactions. */
export interface Writer {
  readonly publicClient: PublicClient;
  readonly walletClient: WalletClient;
  readonly gasPrice?: bigint;
  readonly receiptTimeoutMs?: number;
}

export interface WriteRequest {
  readonly address: Address;
  readonly abi: Abi;
  readonly functionName: string;
  readonly args?: readonly unknown[];
  readonly value?: bigint;
}

export interface SentTransaction {
  readonly hash: Hex;
  readonly receipt: TransactionReceipt;
}

const ALL_ERRORS = [...stipendAbi, ...stipendFaucetAbi, ...confidentialTokenAbi, ...stipendRfqAbi].filter(
  (x) => x.type === "error",
) as Abi;

export function accountOf(walletClient: WalletClient): Account {
  const account = walletClient.account;
  if (!account) throw new ConfigError("walletClient needs an account");
  return account;
}

/** Maps a failure to {@link ContractRevertError} when it is a revert (Stipend, faucet and token errors are decoded),
 *  else to {@link TransactionError} (RPC/network failure, wallet rejection, timeout). */
export function toRevertError(e: unknown, label: string, txHash?: Hex): ContractRevertError | TransactionError {
  if (e instanceof BaseError) {
    const reverted = e.walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
    if (reverted?.data?.errorName) {
      return new ContractRevertError(`${label} reverted: ${reverted.data.errorName}`, {
        errorName: reverted.data.errorName,
        args: reverted.data.args as readonly unknown[] | undefined,
        txHash,
        cause: e,
      });
    }
    const withData = e.walk((x) => typeof (x as { data?: unknown }).data === "string") as { data?: Hex } | null;
    if (withData?.data && withData.data.length >= 10) {
      try {
        const d = decodeErrorResult({ abi: ALL_ERRORS, data: withData.data });
        return new ContractRevertError(`${label} reverted: ${d.errorName}`, {
          errorName: d.errorName,
          args: d.args as readonly unknown[] | undefined,
          txHash,
          cause: e,
        });
      } catch {
        // unknown selector
      }
    }
    const isRevert = e.walk((x) => x instanceof ContractFunctionRevertedError || x instanceof ExecutionRevertedError);
    if (isRevert) return new ContractRevertError(`${label} reverted: ${e.shortMessage}`, { txHash, cause: e });
    return new TransactionError(`${label} failed: ${e.shortMessage}`, { ...(txHash ? { txHash } : {}), cause: e });
  }
  return new TransactionError(`${label} failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`, {
    ...(txHash ? { txHash } : {}),
    cause: e,
  });
}

/**
 * Simulates, sends with an explicit legacy gas price, and waits for the receipt. Reverts become
 * {@link ContractRevertError} with the decoded Solidity error.
 */
export async function sendContract(
  w: Writer,
  req: WriteRequest,
  label: string,
  hooks: { beforeSend?: () => void; onSubmitted?: (hash: Hex) => void; nonce?: number } = {},
): Promise<SentTransaction> {
  const account = accountOf(w.walletClient);
  const base = {
    address: req.address,
    abi: req.abi,
    functionName: req.functionName,
    args: req.args ?? [],
    ...(req.value !== undefined ? { value: req.value } : {}),
  };
  let gas: bigint;
  try {
    gas = await w.publicClient.estimateContractGas({ ...base, account } as Parameters<PublicClient["estimateContractGas"]>[0]);
  } catch (e) {
    throw toRevertError(e, label);
  }
  hooks.beforeSend?.();
  let hash: Hex;
  try {
    hash = await w.walletClient.writeContract({
      ...base,
      account,
      chain: w.walletClient.chain ?? null,
      gas: (gas * 12n) / 10n,
      gasPrice: w.gasPrice ?? DEFAULT_GAS_PRICE,
      ...(hooks.nonce !== undefined ? { nonce: hooks.nonce } : {}),
    } as Parameters<WalletClient["writeContract"]>[0]);
  } catch (e) {
    throw toRevertError(e, label);
  }
  hooks.onSubmitted?.(hash);
  let receipt: TransactionReceipt;
  try {
    receipt = await w.publicClient.waitForTransactionReceipt({ hash, timeout: w.receiptTimeoutMs ?? 180_000 });
  } catch (e) {
    throw new TransactionError(`${label}: sent, but the receipt could not be read (it may still be mined)`, { txHash: hash, cause: e });
  }
  if (receipt.status !== "success") throw new ContractRevertError(`${label} reverted on chain`, { txHash: hash });
  return { hash, receipt };
}
