import { isAddressEqual, parseEventLogs, zeroAddress } from "viem";
import type { Address, Hex, PublicClient, WalletClient } from "viem";
import { deployment as defaultDeployment } from "./chain.js";
import type { StipendContext, StipendDeployment } from "./chain.js";
import { ConfigError, ContractRevertError, OperatorRemovalError } from "./errors.js";
import type { DecryptOptions, FheClient } from "./fhe.js";
import { confidentialTokenAbi, stipendAbi, stipendFaucetAbi } from "./generated/abis.js";
import {
  decryptAllowanceWith,
  getAllowance,
  getTripwireState,
  listAllowanceIdsOf,
  listPaymentsFrom,
} from "./reader.js";
import type { AllowanceInfo, DecryptedAllowance, LogRange, PaymentRecord, TripwireState } from "./reader.js";
import { accountOf, sendContract } from "./tx.js";
import type { Writer } from "./tx.js";

export interface StipendOwnerOptions extends StipendContext {
  readonly publicClient: PublicClient;
  /** The owner's wallet (with account). */
  readonly walletClient: WalletClient;
  /** FHE client bound to the owner's account (encrypts caps, decrypts spending). */
  readonly fhe: FheClient;
}

export interface TxResult {
  readonly txHash: Hex;
  readonly blockNumber: bigint;
}

export interface CreateAllowanceParams {
  readonly agent: Address;
  /** Cap on one payment, token base units. Encrypted client-side. */
  readonly perTxCap: bigint;
  /** Budget per period, token base units. Encrypted client-side (same proof as `perTxCap`). */
  readonly periodCap: bigint;
  /** Period length in seconds. */
  readonly periodSeconds: number;
  /** Unix seconds; the allowance pays while `block.timestamp < expiresAt`. */
  readonly expiresAt: number;
  /** Public limit on payment attempts per period, refused attempts included. Keep it low: it bounds cap probing. */
  readonly maxPaymentsPerPeriod: number;
  /** tBNB (wei) forwarded to the agent for gas. Default 0. */
  readonly gasForAgent?: bigint;
}

export interface MerchantEntry {
  readonly merchant: Address;
  readonly allowed: boolean;
}

export type FaucetResult =
  | { readonly claimed: true; readonly txHash: Hex; readonly blockNumber: bigint }
  | { readonly claimed: false; readonly reason: "cooldown"; readonly nextClaimAt: bigint };

/** Default operator lifetime for {@link StipendOwner.authorize}: 7 days. */
export const DEFAULT_OPERATOR_SECONDS = 7 * 24 * 3600;
/** {@link StipendOwner.authorize} refuses longer operator grants unless `allowLong` is set. */
export const MAX_OPERATOR_SECONDS = 90 * 24 * 3600;

export interface StipendOwner {
  readonly address: Address;
  readonly deployment: StipendDeployment;
  /** One faucet claim: 100 cUSDCMock into the owner's confidential balance. Cooldown is reported, not thrown. */
  getTestFunds(): Promise<FaucetResult>;
  /** `token.setOperator(stipend, until)`. Required once before any payment. Keep `until` short. */
  authorize(options?: { durationSeconds?: number; until?: number; allowLong?: boolean }): Promise<TxResult & { until: number }>;
  /** Whether Stipend is currently the owner's token operator. */
  isAuthorized(): Promise<boolean>;
  /** `token.setOperator(stipend, 0)`: Stipend can no longer move any of the owner's funds (all allowances). */
  removeOperator(): Promise<TxResult>;
  /** Encrypts both caps under one proof and creates the allowance. */
  createAllowance(params: CreateAllowanceParams, hooks?: { beforeSend?: () => void; onSubmitted?: (hash: Hex) => void }): Promise<TxResult & { id: bigint }>;
  updateCaps(id: bigint, caps: { perTxCap: bigint; periodCap: bigint }): Promise<TxResult>;
  pause(id: bigint): Promise<TxResult>;
  unpause(id: bigint): Promise<TxResult>;
  /**
   * Permanently disables the allowance. `revoke` alone leaves Stipend as the token operator (other allowances of the
   * same owner need it). Pass `removeOperator: true` to also call `token.setOperator(stipend, 0)`, which stops EVERY
   * allowance of this owner. If that second call fails, {@link OperatorRemovalError} reports the mined revoke.
   */
  revoke(id: bigint, options?: { removeOperator?: boolean }): Promise<TxResult & { operatorRemoval?: TxResult }>;
  addViewer(id: bigint, viewer: Address): Promise<TxResult>;
  removeViewer(id: bigint, viewer: Address): Promise<TxResult>;
  setMerchants(id: bigint, entries: readonly MerchantEntry[]): Promise<TxResult>;
  setAllowlistEnabled(id: bigint, enabled: boolean): Promise<TxResult>;
  /**
   * Turns the tripwire on or off (turning it on arms it). While on, the first payment in a period that a cap refuses
   * locks the rest of that period: later payments move an encrypted zero. Neither the agent nor merchants can tell a
   * locked period from a refusal; only the owner and viewers can decrypt the state. Defence against cap probing, at the
   * cost that an honest over-cap payment also locks the period.
   */
  setTripwire(id: bigint, enabled: boolean): Promise<TxResult>;
  /** Re-arms a tripped tripwire for the rest of the current period. Public: an agent may guess it had tripped. */
  rearmTripwire(id: bigint): Promise<TxResult>;
  /** Whether the tripwire is on, and its encrypted state (decrypted by {@link StipendOwner.decryptAllowance}). */
  getTripwireState(id: bigint): Promise<TripwireState>;
  getAllowance(id: bigint): Promise<AllowanceInfo>;
  /** Caps and spending, decrypted with Stipend as the context. */
  decryptAllowance(id: bigint, options?: DecryptOptions): Promise<DecryptedAllowance>;
  /** Allowance ids this owner created. */
  listAllowances(range?: LogRange): Promise<bigint[]>;
  /** `Payment` events of one allowance (or all), from the chain. Amounts stay encrypted; see `decryptPayments`. */
  listPayments(filter?: { allowanceId?: bigint; merchant?: Address } & LogRange): Promise<PaymentRecord[]>;
  /** Decrypts receipts (token context; the token grants the owner, the `from`, every receipt). */
  decryptPayments(payments: readonly PaymentRecord[], options?: DecryptOptions): Promise<bigint[]>;
}

export function createStipendOwner(options: StipendOwnerOptions): StipendOwner {
  const d = options.deployment ?? defaultDeployment;
  const { publicClient, walletClient, fhe } = options;
  const address = accountOf(walletClient).address;
  if (!isAddressEqual(address, fhe.account)) throw new ConfigError("fhe client is bound to another account");
  const w: Writer = {
    publicClient,
    walletClient,
    ...(options.gasPrice !== undefined ? { gasPrice: options.gasPrice } : {}),
    ...(options.receiptTimeoutMs !== undefined ? { receiptTimeoutMs: options.receiptTimeoutMs } : {}),
  };
  const tx = async (functionName: string, args: readonly unknown[], label = functionName, value?: bigint): Promise<TxResult> => {
    const r = await sendContract(
      w,
      { address: d.stipend, abi: stipendAbi, functionName, args, ...(value !== undefined ? { value } : {}) },
      label,
    );
    return { txHash: r.hash, blockNumber: r.receipt.blockNumber };
  };
  const setOperator = async (until: number): Promise<TxResult> => {
    const r = await sendContract(
      w,
      { address: d.token, abi: confidentialTokenAbi, functionName: "setOperator", args: [d.stipend, until] },
      "setOperator",
    );
    return { txHash: r.hash, blockNumber: r.receipt.blockNumber };
  };

  return {
    address,
    deployment: d,

    async getTestFunds() {
      try {
        const r = await sendContract(w, { address: d.stipendFaucet, abi: stipendFaucetAbi, functionName: "claim" }, "faucet claim");
        return { claimed: true, txHash: r.hash, blockNumber: r.receipt.blockNumber };
      } catch (e) {
        if (e instanceof ContractRevertError && e.errorName === "TooSoon") {
          return { claimed: false, reason: "cooldown", nextClaimAt: BigInt(e.args?.[0] as bigint) };
        }
        throw e;
      }
    },

    async authorize(opts = {}) {
      const now = Math.floor(Date.now() / 1000);
      const until = opts.until ?? now + (opts.durationSeconds ?? DEFAULT_OPERATOR_SECONDS);
      if (until <= now) throw new ConfigError("operator `until` must be in the future");
      if (until - now > MAX_OPERATOR_SECONDS && !opts.allowLong) {
        throw new ConfigError("operator grant longer than 90 days; pass allowLong to confirm");
      }
      if (until >= 2 ** 48) throw new ConfigError("until does not fit in uint48");
      return { ...(await setOperator(until)), until };
    },

    async isAuthorized() {
      return publicClient.readContract({
        address: d.token,
        abi: confidentialTokenAbi,
        functionName: "isOperator",
        args: [address, d.stipend],
      });
    },

    removeOperator: () => setOperator(0),

    async createAllowance(p, hooks) {
      if (p.agent === zeroAddress || isAddressEqual(p.agent, address)) throw new ConfigError("agent must be another address");
      if (!Number.isInteger(p.periodSeconds) || p.periodSeconds <= 0 || p.periodSeconds >= 2 ** 32) {
        throw new ConfigError("periodSeconds out of range");
      }
      if (!Number.isInteger(p.maxPaymentsPerPeriod) || p.maxPaymentsPerPeriod <= 0 || p.maxPaymentsPerPeriod >= 2 ** 16) {
        throw new ConfigError("maxPaymentsPerPeriod out of range");
      }
      const { handles, inputProof } = await fhe.encryptUint64([p.perTxCap, p.periodCap], d.stipend);
      const r = await sendContract(
        w,
        {
          address: d.stipend,
          abi: stipendAbi,
          functionName: "createAllowance",
          args: [p.agent, handles[0], handles[1], inputProof, p.periodSeconds, p.expiresAt, p.maxPaymentsPerPeriod],
          ...(p.gasForAgent ? { value: p.gasForAgent } : {}),
        },
        "createAllowance",
        hooks,
      );
      const ev = parseEventLogs({ abi: stipendAbi, eventName: "AllowanceCreated", logs: r.receipt.logs }).find((l) =>
        isAddressEqual(l.address, d.stipend),
      );
      if (!ev) throw new ContractRevertError("createAllowance: no AllowanceCreated event", { txHash: r.hash });
      return { id: ev.args.id, txHash: r.hash, blockNumber: r.receipt.blockNumber };
    },

    async updateCaps(id, caps) {
      const { handles, inputProof } = await fhe.encryptUint64([caps.perTxCap, caps.periodCap], d.stipend);
      return tx("updateCaps", [id, handles[0], handles[1], inputProof]);
    },
    pause: (id) => tx("pause", [id]),
    unpause: (id) => tx("unpause", [id]),
    async revoke(id, opts = {}) {
      const r = await tx("revoke", [id]);
      if (!opts.removeOperator) return r;
      try {
        return { ...r, operatorRemoval: await setOperator(0) };
      } catch (e) {
        throw new OperatorRemovalError(r.txHash, e);
      }
    },
    addViewer: (id, viewer) => tx("addViewer", [id, viewer]),
    removeViewer: (id, viewer) => tx("removeViewer", [id, viewer]),
    setMerchants: (id, entries) =>
      tx("setMerchants", [id, entries.map((e) => e.merchant), entries.map((e) => e.allowed)]),
    setAllowlistEnabled: (id, enabled) => tx("setAllowlistEnabled", [id, enabled]),
    setTripwire: (id, enabled) => tx("setTripwire", [id, enabled]),
    rearmTripwire: (id) => tx("rearmTripwire", [id]),
    getTripwireState: (id) => getTripwireState(publicClient, d, id),

    getAllowance: (id) => getAllowance(publicClient, d, id),
    decryptAllowance: (id, o) => decryptAllowanceWith(fhe, publicClient, d, id, o),
    listAllowances: (range = {}) => listAllowanceIdsOf(publicClient, d, { ...range, owner: address }),
    listPayments: (filter = {}) => listPaymentsFrom(publicClient, d, filter),
    decryptPayments: (payments, o) =>
      payments.length === 0
        ? Promise.resolve([])
        : fhe.decryptUint64(
            payments.map((p) => ({ handle: p.transferred, contractAddress: d.token })),
            o,
          ),
  };
}

