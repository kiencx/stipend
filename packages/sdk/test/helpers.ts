// Test doubles: an in-memory chain (just the viem client methods the SDK calls) and a fake FHE client. No network.
import {
  TransactionReceiptNotFoundError,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  getAddress,
  isAddressEqual,
  keccak256,
  toHex,
} from "viem";
import type { Address, Hex, PublicClient, WalletClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { confidentialTokenAbi, deployment, stipendAbi, stipendFaucetAbi } from "../src/index.js";
import type { DecryptItem, FheClient, StipendDeployment } from "../src/index.js";
import { NotEntitledError, DecryptionError } from "../src/errors.js";

export const D: StipendDeployment = deployment;
export const OWNER = privateKeyToAccount("0x1111111111111111111111111111111111111111111111111111111111111111");
export const AGENT = privateKeyToAccount("0x2222222222222222222222222222222222222222222222222222222222222222");
export const MERCHANT = privateKeyToAccount("0x3333333333333333333333333333333333333333333333333333333333333333");
export const OTHER = privateKeyToAccount("0x4444444444444444444444444444444444444444444444444444444444444444");

let counter = 0;
export const randomHandle = (): Hex => keccak256(toHex(`handle-${++counter}-${Math.random()}`));
export const randomTxHash = (): Hex => keccak256(toHex(`tx-${++counter}-${Math.random()}`));

/** Plaintext store shared by every fake FHE client: handle -> value, and who may decrypt it. */
export class FakeKms {
  readonly values = new Map<string, bigint>();
  readonly acl = new Map<string, Set<string>>();
  /** Handles that fail N more times with a retryable error ("ciphertext not ready"). */
  readonly notReady = new Map<string, number>();
  decryptCalls = 0;

  register(value: bigint, allowed: Address[]): Hex {
    const h = randomHandle();
    this.values.set(h, value);
    this.acl.set(h, new Set(allowed.map((a) => a.toLowerCase())));
    return h;
  }

  client(account: Address): FheClient {
    const kms = this;
    return {
      account,
      async warmUp() {},
      async encryptUint64(values) {
        return { handles: values.map((v) => kms.register(v, [account])), inputProof: "0xbeef" };
      },
      async decryptUint64(items: readonly DecryptItem[]) {
        kms.decryptCalls++;
        return items.map((it) => {
          const h = it.handle.toLowerCase();
          const left = kms.notReady.get(h) ?? 0;
          if (left > 0) {
            kms.notReady.set(h, left - 1);
            throw new DecryptionError("not ready");
          }
          if (!kms.acl.get(h)?.has(account.toLowerCase())) throw new NotEntitledError(account);
          return kms.values.get(h)!;
        });
      },
      dispose() {},
    };
  }
}

interface MockLog {
  address: Address;
  topics: [Hex, ...Hex[]];
  data: Hex;
  blockNumber: bigint;
  transactionHash: Hex;
  logIndex: number;
  transactionIndex: number;
  blockHash: Hex;
  removed: boolean;
}

export interface MockReceipt {
  transactionHash: Hex;
  status: "success" | "reverted";
  blockNumber: bigint;
  blockHash: Hex;
  logs: MockLog[];
}

export const blockHashOf = (n: bigint): Hex => keccak256(toHex(`block-${n}`));

export function paymentLog(p: {
  address?: Address;
  id: bigint;
  merchant: Address;
  invoiceId: Hex;
  transferred: Hex;
  paymentIndex?: number;
  blockNumber?: bigint;
  txHash?: Hex;
}): MockLog {
  return {
    address: p.address ?? D.stipend,
    topics: encodeEventTopics({
      abi: stipendAbi,
      eventName: "Payment",
      args: { id: p.id, merchant: p.merchant, invoiceId: p.invoiceId },
    }) as [Hex, ...Hex[]],
    data: encodeAbiParameters([{ type: "bytes32" }, { type: "uint16" }], [p.transferred, p.paymentIndex ?? 1]),
    blockNumber: p.blockNumber ?? 0n,
    transactionHash: p.txHash ?? "0x00",
    logIndex: 0,
    transactionIndex: 0,
    blockHash: "0x0000000000000000000000000000000000000000000000000000000000000001",
    removed: false,
  };
}

/** A minimal chain. `pay` applies a single per-payment cap (`perTxCap`) to decide the moved amount. */
export class MockChain {
  chainId = 97;
  head = 1000n;
  timestamp = BigInt(Math.floor(Date.now() / 1000));
  /** Blocks mined per `pay` (head advance), so confirmations are immediate by default. */
  autoMine = 5n;
  readonly receipts = new Map<string, MockReceipt>();
  readonly sent: { functionName: string; args: readonly unknown[]; value?: bigint; to: Address; gasPrice?: bigint }[] = [];
  perTxCap = 50_000_000n;
  /** The `finalized` block is `head - finalizedLag`. */
  finalizedLag = 2n;
  /** False: the RPC rejects the `finalized` tag. */
  supportsFinalized = true;
  /** Called on every `finalized` query (lets a test change the chain while the merchant waits). */
  onFinalizedQuery: (() => void) | undefined;
  /** Canonical block hash overrides (simulated reorgs). */
  readonly canonical = new Map<bigint, Hex>();
  /** Next estimateContractGas failure: ABI-encoded revert data, or an Error to throw as is. */
  nextRevert: Hex | Error | undefined;
  /** Throw this from the next writeContract call. */
  nextWriteError: Error | undefined;
  /** Throw this from the next waitForTransactionReceipt call (the transaction is still "mined"). */
  nextReceiptError: Error | undefined;
  allowances = new Map<bigint, { owner: Address; agent: Address }>();
  private nextId = 1n;

  constructor(readonly kms: FakeKms) {}

  addReceipt(r: Omit<MockReceipt, "transactionHash" | "blockHash"> & { transactionHash?: Hex; blockHash?: Hex }): Hex {
    const hash = r.transactionHash ?? randomTxHash();
    const blockHash = r.blockHash ?? blockHashOf(r.blockNumber);
    const logs = r.logs.map((l) => ({ ...l, blockNumber: r.blockNumber, blockHash, transactionHash: hash }));
    this.receipts.set(hash.toLowerCase(), { ...r, transactionHash: hash, blockHash, logs });
    return hash;
  }

  canonicalHash(n: bigint): Hex {
    return this.canonical.get(n) ?? blockHashOf(n);
  }

  publicClient(): PublicClient {
    const c = this;
    return {
      getChainId: async () => c.chainId,
      getBlockNumber: async () => c.head,
      getBlock: async (p: { blockNumber?: bigint; blockTag?: string }) => {
        if (p.blockTag === "finalized") {
          if (!c.supportsFinalized) throw new Error("unsupported block tag");
          c.onFinalizedQuery?.();
          const n = c.head - c.finalizedLag;
          return { number: n, hash: c.canonicalHash(n), timestamp: c.timestamp };
        }
        return { number: p.blockNumber!, hash: c.canonicalHash(p.blockNumber!), timestamp: c.timestamp };
      },
      getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
        const r = c.receipts.get(hash.toLowerCase());
        if (!r) throw new TransactionReceiptNotFoundError({ hash });
        return r;
      },
      waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => {
        if (c.nextReceiptError) {
          const e = c.nextReceiptError;
          c.nextReceiptError = undefined;
          throw e;
        }
        return c.receipts.get(hash.toLowerCase())!;
      },
      estimateContractGas: async () => {
        if (c.nextRevert) {
          const data = c.nextRevert;
          c.nextRevert = undefined;
          if (data instanceof Error) throw data;
          const { BaseError } = await import("viem");
          throw new BaseError("execution reverted", { cause: Object.assign(new Error("rpc error"), { data }) });
        }
        return 900_000n;
      },
      readContract: async ({ functionName, args }: { functionName: string; args: readonly unknown[] }) => {
        if (functionName === "isOperator") return true;
        if (functionName === "getAllowance") {
          const a = c.allowances.get(args[0] as bigint)!;
          return {
            owner: a.owner, agent: a.agent, periodStart: 0, expiry: 2 ** 40, periodLength: 86400,
            maxPaymentsPerPeriod: 10, paymentsInPeriod: 0, paused: false, revoked: false, allowlistEnabled: false, periodElapsed: false,
          };
        }
        throw new Error(`readContract ${functionName} not mocked`);
      },
    } as unknown as PublicClient;
  }

  walletClient(account: { address: Address }): WalletClient {
    const c = this;
    return {
      account,
      chain: { id: 97 },
      writeContract: async (req: { address: Address; abi: unknown; functionName: string; args?: readonly unknown[]; value?: bigint; gasPrice?: bigint }) => {
        const args = req.args ?? [];
        if (c.nextWriteError) {
          const e = c.nextWriteError;
          c.nextWriteError = undefined;
          throw e;
        }
        c.sent.push({ functionName: req.functionName, args, to: req.address, ...(req.value !== undefined ? { value: req.value } : {}), ...(req.gasPrice !== undefined ? { gasPrice: req.gasPrice } : {}) });
        c.head += c.autoMine;
        const blockNumber = c.head - c.autoMine + 1n;
        const logs: MockLog[] = [];
        if (isAddressEqual(req.address, D.stipend) && req.functionName === "pay") {
          const [id, merchant, handle, , invoiceId] = args as [bigint, Address, Hex, Hex, Hex];
          const amount = c.kms.values.get(handle.toLowerCase())!;
          const moved = amount <= c.perTxCap ? amount : 0n;
          const owner = c.allowances.get(id)?.owner ?? OWNER.address;
          const transferred = c.kms.register(moved, [owner, merchant, account.address]);
          logs.push(paymentLog({ id, merchant, invoiceId, transferred }));
        }
        if (isAddressEqual(req.address, D.stipend) && req.functionName === "createAllowance") {
          const id = c.nextId++;
          c.allowances.set(id, { owner: account.address, agent: getAddress(args[0] as Address) });
          logs.push({
            address: D.stipend,
            topics: encodeEventTopics({ abi: stipendAbi, eventName: "AllowanceCreated", args: { id, owner: account.address, agent: args[0] as Address } }) as [Hex, ...Hex[]],
            data: encodeAbiParameters(
              [{ type: "uint32" }, { type: "uint48" }, { type: "uint16" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }],
              [Number(args[4]), Number(args[5]), Number(args[6]), args[1] as Hex, args[2] as Hex, req.value ?? 0n],
            ),
            blockNumber, transactionHash: "0x00", logIndex: 0, transactionIndex: 0,
            blockHash: "0x0000000000000000000000000000000000000000000000000000000000000001", removed: false,
          });
        }
        return c.addReceipt({ status: "success", blockNumber, logs });
      },
    } as unknown as WalletClient;
  }
}

export { confidentialTokenAbi, stipendFaucetAbi, decodeFunctionData };
