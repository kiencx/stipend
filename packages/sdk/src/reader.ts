import { BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError, ExecutionRevertedError, parseEventLogs } from "viem";
import type { Address, Hex, Log, PublicClient } from "viem";
import type { StipendDeployment } from "./chain.js";
import type { DecryptOptions, FheClient } from "./fhe.js";
import { stipendAbi } from "./generated/abis.js";

/** Public fields of an allowance (`Stipend.getAllowance`). */
export interface AllowanceInfo {
  readonly id: bigint;
  readonly owner: Address;
  readonly agent: Address;
  readonly periodStart: number;
  readonly expiry: number;
  readonly periodLength: number;
  readonly maxPaymentsPerPeriod: number;
  readonly paymentsInPeriod: number;
  readonly paused: boolean;
  readonly revoked: boolean;
  readonly allowlistEnabled: boolean;
  /** The stored period has ended; the next payment starts a new one. */
  readonly periodElapsed: boolean;
}

/** Encrypted handles of an allowance. */
export interface EncryptedAllowanceState {
  readonly perTxCap: Hex;
  readonly periodCap: Hex;
  readonly spentInPeriod: Hex;
  readonly lifetimeSpent: Hex;
}

/** The tripwire (`Stipend.setTripwire`): whether it is on is public; whether it has tripped is encrypted. */
export interface TripwireState {
  readonly enabled: boolean;
  /** Encrypted: true while armed, false once a payment in the current period was refused by a cap. The zero handle
   *  while the tripwire has never been turned on. Decrypt with Stipend as the context (owner and viewers only). */
  readonly armed: Hex;
}

/** Decrypted caps and spending. Keep in memory only. */
export interface DecryptedAllowance {
  readonly perTxCap: bigint;
  readonly periodCap: bigint;
  readonly spentInPeriod: bigint;
  readonly lifetimeSpent: bigint;
  /** The tripwire, when it is on: `tripped` is true once a payment in the period was refused by a cap and every later
   *  payment of the period moves zero (see `info.periodElapsed`: it may describe the last period). */
  readonly tripwire?: { readonly tripped: boolean };
  /** Public fields at the time of reading (see `periodElapsed`: `spentInPeriod` may describe the last period). */
  readonly info: AllowanceInfo;
}

/** One `Payment` event. `transferred` is the encrypted receipt; decrypt it with the TOKEN as context. */
export interface PaymentRecord {
  readonly allowanceId: bigint;
  readonly merchant: Address;
  readonly invoiceId: Hex;
  readonly transferred: Hex;
  readonly paymentIndex: number;
  readonly txHash: Hex;
  readonly blockNumber: bigint;
  readonly logIndex: number;
}

export async function getAllowance(publicClient: PublicClient, d: StipendDeployment, id: bigint): Promise<AllowanceInfo> {
  const r = await publicClient.readContract({ address: d.stipend, abi: stipendAbi, functionName: "getAllowance", args: [id] });
  return {
    id,
    owner: r.owner,
    agent: r.agent,
    periodStart: Number(r.periodStart),
    expiry: Number(r.expiry),
    periodLength: Number(r.periodLength),
    maxPaymentsPerPeriod: Number(r.maxPaymentsPerPeriod),
    paymentsInPeriod: Number(r.paymentsInPeriod),
    paused: r.paused,
    revoked: r.revoked,
    allowlistEnabled: r.allowlistEnabled,
    periodElapsed: r.periodElapsed,
  };
}

export async function getEncryptedState(
  publicClient: PublicClient,
  d: StipendDeployment,
  id: bigint,
): Promise<EncryptedAllowanceState> {
  const [perTxCap, periodCap, spentInPeriod, lifetimeSpent] = await publicClient.readContract({
    address: d.stipend,
    abi: stipendAbi,
    functionName: "getEncryptedState",
    args: [id],
  });
  return { perTxCap, periodCap, spentInPeriod, lifetimeSpent };
}

const ZERO_HANDLE = `0x${"00".repeat(32)}` as Hex;

export async function getTripwireState(publicClient: PublicClient, d: StipendDeployment, id: bigint): Promise<TripwireState> {
  const [enabled, armed] = await publicClient.readContract({
    address: d.stipend,
    abi: stipendAbi,
    functionName: "getTripwireState",
    args: [id],
  });
  return { enabled, armed };
}

/** The call reached the contract and reverted (or returned nothing), as opposed to a network or RPC failure. */
function isRevert(e: unknown): boolean {
  return (
    e instanceof BaseError &&
    e.walk((x) => x instanceof ContractFunctionRevertedError || x instanceof ContractFunctionZeroDataError || x instanceof ExecutionRevertedError) !== null
  );
}

/** Decrypts caps and spending with Stipend as the decryption context. Only the owner and the viewers can; the agent
 *  gets {@link NotEntitledError}. */
export async function decryptAllowanceWith(
  fhe: FheClient,
  publicClient: PublicClient,
  d: StipendDeployment,
  id: bigint,
  options?: DecryptOptions,
): Promise<DecryptedAllowance> {
  const [info, s, t] = await Promise.all([
    getAllowance(publicClient, d, id),
    getEncryptedState(publicClient, d, id),
    // A deployment older than v3 has no `getTripwireState`: the call reverts, and the allowance has no tripwire.
    getTripwireState(publicClient, d, id).catch((e: unknown) => {
      if (isRevert(e)) return undefined;
      throw e;
    }),
  ]);
  const withTripwire = t !== undefined && t.enabled && t.armed.toLowerCase() !== ZERO_HANDLE;
  const handles = [s.perTxCap, s.periodCap, s.spentInPeriod, s.lifetimeSpent, ...(withTripwire ? [t.armed] : [])];
  // One request, so one decryption permit covers the caps, the spending and the tripwire.
  const v = await fhe.decryptUint64(
    handles.map((handle) => ({ handle, contractAddress: d.stipend })),
    options,
  );
  return {
    perTxCap: v[0]!,
    periodCap: v[1]!,
    spentInPeriod: v[2]!,
    lifetimeSpent: v[3]!,
    ...(withTripwire ? { tripwire: { tripped: v[4] === 0n } } : {}),
    info,
  };
}

export interface LogRange {
  readonly fromBlock?: bigint;
  readonly toBlock?: bigint;
  /** Blocks per eth_getLogs call. Default 20 000 (halved on RPC range errors). */
  readonly chunkSize?: bigint;
}

/** eth_getLogs over a range in chunks (public RPCs limit the range). */
export async function getLogsChunked(
  publicClient: PublicClient,
  params: { address: Address; event: (typeof stipendAbi)[number] & { type: "event" }; args?: Record<string, unknown> },
  range: LogRange & { fromBlock: bigint },
): Promise<Log[]> {
  const to = range.toBlock ?? (await publicClient.getBlockNumber());
  let chunk = range.chunkSize ?? 20_000n;
  const out: Log[] = [];
  let from = range.fromBlock;
  while (from <= to) {
    const end = from + chunk - 1n > to ? to : from + chunk - 1n;
    try {
      const logs = await publicClient.getLogs({
        address: params.address,
        event: params.event,
        args: params.args,
        fromBlock: from,
        toBlock: end,
      } as Parameters<PublicClient["getLogs"]>[0]);
      out.push(...(logs as Log[]));
      from = end + 1n;
    } catch (e) {
      if (chunk <= 500n) throw e;
      chunk /= 2n;
    }
  }
  return out;
}

const paymentEvent = stipendAbi.find((x) => x.type === "event" && x.name === "Payment") as (typeof stipendAbi)[number] & {
  type: "event";
};
const createdEvent = stipendAbi.find((x) => x.type === "event" && x.name === "AllowanceCreated") as (typeof stipendAbi)[number] & {
  type: "event";
};

/** `Payment` events, optionally filtered by allowance and merchant (both indexed). */
export async function listPaymentsFrom(
  publicClient: PublicClient,
  d: StipendDeployment,
  filter: { allowanceId?: bigint; merchant?: Address } & LogRange = {},
): Promise<PaymentRecord[]> {
  const args: Record<string, unknown> = {};
  if (filter.allowanceId !== undefined) args.id = filter.allowanceId;
  if (filter.merchant !== undefined) args.merchant = filter.merchant;
  const logs = await getLogsChunked(
    publicClient,
    { address: d.stipend, event: paymentEvent, args },
    { ...filter, fromBlock: filter.fromBlock ?? d.stipendDeployBlock },
  );
  return parseEventLogs({ abi: stipendAbi, eventName: "Payment", logs }).map((l) => ({
    allowanceId: l.args.id,
    merchant: l.args.merchant,
    invoiceId: l.args.invoiceId,
    transferred: l.args.transferred,
    paymentIndex: Number(l.args.paymentIndex),
    txHash: l.transactionHash,
    blockNumber: l.blockNumber,
    logIndex: l.logIndex,
  }));
}

/** Allowance ids created by `owner` (from `AllowanceCreated`, owner is indexed). */
export async function listAllowanceIdsOf(
  publicClient: PublicClient,
  d: StipendDeployment,
  filter: { owner?: Address; agent?: Address } & LogRange,
): Promise<bigint[]> {
  const args: Record<string, unknown> = {};
  if (filter.owner) args.owner = filter.owner;
  if (filter.agent) args.agent = filter.agent;
  const logs = await getLogsChunked(
    publicClient,
    { address: d.stipend, event: createdEvent, args },
    { ...filter, fromBlock: filter.fromBlock ?? d.stipendDeployBlock },
  );
  return parseEventLogs({ abi: stipendAbi, eventName: "AllowanceCreated", logs }).map((l) => l.args.id);
}
