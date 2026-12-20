import { describe, expect, it } from "vitest";
import {
  BaseError,
  HttpRequestError,
  encodeAbiParameters,
  encodeErrorResult,
  encodeEventTopics,
  isAddressEqual,
  zeroAddress,
  zeroHash,
} from "viem";
import type { Address, Hex, Log, PublicClient, TransactionReceipt, WalletClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  ConfigError,
  ContractRevertError,
  DecryptionError,
  NotEntitledError,
  RFQ_MAX_SETTLEMENT_WINDOW,
  RFQ_MIN_PRICE,
  RfqPricing,
  RfqStatus,
  StipendError,
  TransactionError,
  ZAMA_BSC_TESTNET_COPROCESSOR_CONFIG,
  ZAMA_COPROCESSOR_CONFIG_SLOTS,
  ZERO_HANDLE,
  assertVerifiedStipendRfq,
  assessAllowanceRebindImpact,
  assessRfqLifecycle,
  buildExpectedRfqRuntimeBytecode,
  createStipendRfqOperator,
  createStipendRfqOwner,
  createStipendRfqSeller,
  deployStipendRfq,
  getRfqContractState,
  getRfqRecord,
  hashRfqSpec,
  listRfqRecords,
  orderRefOf,
  parseRfqReceiptEvents,
  recoverRfqTransaction,
  scanActiveRfqsForRebind,
  stipendAbi,
  stipendRfqAbi,
  stipendRfqBytecode,
  stipendRfqDeployedBytecode,
  stipendRfqImmutableSlots,
  verifyRfqRuntimeBytecode,
  verifyStipendRfqDeployment,
} from "../src/index.js";
import type { DecryptItem, FheClient, RfqPublicRecord } from "../src/index.js";
import { D } from "./helpers.js";

const OWNER = privateKeyToAccount(`0x${"11".repeat(32)}`);
const OPERATOR = privateKeyToAccount(`0x${"22".repeat(32)}`);
const SELLER_0 = privateKeyToAccount(`0x${"33".repeat(32)}`);
const SELLER_1 = privateKeyToAccount(`0x${"44".repeat(32)}`);
const SELLER_2 = privateKeyToAccount(`0x${"55".repeat(32)}`);
const OUTSIDER = privateKeyToAccount(`0x${"66".repeat(32)}`);
const RFQ_ADDR = "0xD8505C19d13F09D05fa44D1b838557B9fc85898D" as Address;

class ContextKms {
  private seq = 1;
  readonly values = new Map<string, bigint>();
  /** ACL keyed by `${handle.toLowerCase()}|${contract.toLowerCase()}|${account.toLowerCase()}`. */
  readonly acl = new Set<string>();
  failNextEncrypt = false;
  failNextDecrypt = false;
  forceNextHandle: Hex | undefined;

  nextHandle(): Hex {
    return `0x${(this.seq++).toString(16).padStart(64, "0")}` as Hex;
  }

  grant(handle: Hex, contract: Address, accounts: readonly Address[]): void {
    for (const a of accounts) {
      this.acl.add(`${handle.toLowerCase()}|${contract.toLowerCase()}|${a.toLowerCase()}`);
    }
  }

  register(value: bigint, contract: Address, accounts: readonly Address[]): Hex {
    const h = this.nextHandle();
    this.values.set(h.toLowerCase(), value);
    this.grant(h, contract, accounts);
    return h;
  }

  client(account: Address): FheClient {
    return {
      account,
      warmUp: async () => {},
      encryptUint64: async (values, contractAddress) => {
        if (this.failNextEncrypt) {
          this.failNextEncrypt = false;
          throw new DecryptionError("relayer encryption unavailable");
        }
        const handles = values.map((v) => {
          if (this.forceNextHandle) {
            const h = this.forceNextHandle;
            this.forceNextHandle = undefined;
            return h;
          }
          return this.register(v, contractAddress, [account]);
        });
        return { handles, inputProof: `0xdeadbeef${(this.seq++).toString(16).padStart(8, "0")}` as Hex };
      },
      decryptUint64: async (items: readonly DecryptItem[]) => {
        if (this.failNextDecrypt) {
          this.failNextDecrypt = false;
          throw new DecryptionError("relayer temporarily busy");
        }
        return items.map((it) => {
          const key = `${it.handle.toLowerCase()}|${it.contractAddress.toLowerCase()}|${account.toLowerCase()}`;
          if (!this.acl.has(key)) throw new NotEntitledError(account);
          return this.values.get(it.handle.toLowerCase())!;
        });
      },
      dispose: () => {},
    };
  }
}

interface StoredRfq {
  status: number;
  pricing: number;
  deadline: number;
  settleBy: number;
  quoteCount: number;
  minQuotes: number;
  bindingEpoch: bigint;
  allowanceId: bigint;
  specHash: Hex;
  orderRef: Hex;
  sellers: Address[];
  sellerEpochs: bigint[];
  quotes: Hex[];
  received: Hex;
  isWinner: Hex[];
  payouts: Hex[];
}

class MockRfqChain {
  chainId = 97;
  block = 149_532_000n;
  now = Math.floor(Date.now() / 1000);
  owner: Address = OWNER.address;
  operator: Address = OPERATOR.address;
  allowanceId = 15n;
  bindingEpoch = 1n;
  minQuotes = 2;
  operatorMaySecondPrice = false;
  nextRfqId = 1n;
  approvedSeller = new Map<string, boolean>();
  sellerEpoch = new Map<string, bigint>();
  rfqOfOrder = new Map<string, bigint>();
  usedQuoteHandles = new Set<string>();
  rfqs = new Map<bigint, StoredRfq>();
  receipts = new Map<string, TransactionReceipt>();
  pendingTxs = new Set<string>();
  sent: { from: Address; to: Address; functionName: string; args: readonly unknown[]; gasPrice?: bigint }[] = [];
  nextWriteError: unknown;
  nextReadError: unknown;
  nextReceiptError: unknown;
  nextReceiptTimeout = false;
  codeOverride: Hex | undefined = undefined;
  nextCodeError: unknown;
  nextStorageError: unknown;
  getterOwnerOverride: Address | undefined = undefined;
  storageOverrides = new Map<string, Hex>();
  /** Simulated encrypted caps and tripwire on Stipend V3. */
  perTxCap = 5_000_000n;
  tripwireEnabled = true;
  tripwireArmed = true;
  allowanceRevoked = false;
  allowancePaused = false;
  allowlistEnabled = false;
  escrowAllowed = true;
  viewers: Address[] = [];
  private txSeq = 1;

  constructor(readonly kms: ContextKms) {
    for (const s of [SELLER_0.address, SELLER_1.address, SELLER_2.address]) {
      this.approvedSeller.set(s.toLowerCase(), true);
      this.sellerEpoch.set(s.toLowerCase(), 1n);
    }
  }

  private nextHash(): Hex {
    return `0x${(this.txSeq++).toString(16).padStart(64, "0")}` as Hex;
  }

  private mkLog(
    address: Address,
    abi: typeof stipendRfqAbi | typeof stipendAbi,
    eventName: string,
    args: Record<string, unknown>,
    txHash: Hex,
  ): Log {
    const ev = abi.find((x) => x.type === "event" && x.name === eventName)! as {
      inputs: readonly { name: string; type: string; indexed?: boolean }[];
    };
    const topics = encodeEventTopics({ abi, eventName: eventName as never, args: args as never });
    const nonIndexed = ev.inputs.filter((i) => !i.indexed);
    const data =
      nonIndexed.length > 0
        ? encodeAbiParameters(nonIndexed as never, nonIndexed.map((i) => args[i.name]) as never)
        : ("0x" as Hex);
    return {
      address,
      topics,
      data,
      blockHash: `0x${"ab".repeat(32)}`,
      blockNumber: this.block,
      transactionHash: txHash,
      transactionIndex: 0,
      logIndex: 0,
      removed: false,
    } as unknown as Log;
  }

  private revert(errorName: string, args: readonly unknown[] = []): never {
    const data = encodeErrorResult({ abi: stipendRfqAbi, errorName: errorName as never, args: args as never });
    const cause = new BaseError(`execution reverted: ${errorName}`);
    (cause as unknown as { data?: Hex }).data = data;
    throw cause;
  }

  private checkNoViewerOverlap(sellers: readonly Address[]): void {
    const set = new Set(this.viewers.map((v) => v.toLowerCase()));
    if (this.operator !== zeroAddress && set.has(this.operator.toLowerCase())) {
      this.revert("RoleOverlap", [this.operator]);
    }
    for (const s of sellers) {
      if (set.has(s.toLowerCase())) this.revert("RoleOverlap", [s]);
    }
  }

  private execute(from: Address, to: Address, functionName: string, args: readonly unknown[], txHash: Hex): Log[] {
    if (!isAddressEqual(to, RFQ_ADDR)) return [];
    const logs: Log[] = [];
    if (functionName === "setOperator") {
      if (!isAddressEqual(from, this.owner)) this.revert("NotOwner", [from]);
      this.operator = args[0] as Address;
      return logs;
    }
    if (functionName === "bindAllowance") {
      if (!isAddressEqual(from, this.owner)) this.revert("NotOwner", [from]);
      this.allowanceId = args[0] as bigint;
      this.bindingEpoch += 1n;
      logs.push(
        this.mkLog(RFQ_ADDR, stipendRfqAbi, "AllowanceBound", { allowanceId: this.allowanceId, bindingEpoch: this.bindingEpoch }, txHash),
      );
      return logs;
    }
    if (functionName === "setSellers") {
      if (!isAddressEqual(from, this.owner)) this.revert("NotOwner", [from]);
      const sellers = args[0] as Address[];
      const approved = args[1] as boolean;
      for (const s of sellers) {
        const k = s.toLowerCase();
        if (this.approvedSeller.get(k) === approved) continue;
        this.approvedSeller.set(k, approved);
        const ep = (this.sellerEpoch.get(k) ?? 0n) + 1n;
        this.sellerEpoch.set(k, ep);
        logs.push(this.mkLog(RFQ_ADDR, stipendRfqAbi, "SellerApproved", { seller: s, approved, sellerEpoch: ep }, txHash));
      }
      return logs;
    }
    if (functionName === "setPolicy") {
      if (!isAddressEqual(from, this.owner)) this.revert("NotOwner", [from]);
      this.minQuotes = Number(args[0]);
      this.operatorMaySecondPrice = Boolean(args[1]);
      logs.push(
        this.mkLog(RFQ_ADDR, stipendRfqAbi, "PolicySet", { minQuotes: this.minQuotes, operatorMaySecondPrice: this.operatorMaySecondPrice }, txHash),
      );
      return logs;
    }
    if (functionName === "openRfq") {
      const [sellers, deadline, settleBy, pricing, specHash, orderRef] = args as [Address[], number, number, number, Hex, Hex];
      if (!isAddressEqual(from, this.owner) && !isAddressEqual(from, this.operator)) this.revert("NotOwnerOrOperator", [from]);
      if (pricing === RfqPricing.SecondPrice && !isAddressEqual(from, this.owner) && !this.operatorMaySecondPrice) {
        this.revert("PricingNotAllowed", [pricing]);
      }
      if (deadline <= this.now) this.revert("InvalidDeadline", [deadline]);
      if (orderRef !== zeroHash && (this.rfqOfOrder.get(orderRef.toLowerCase()) ?? 0n) !== 0n) {
        this.revert("DuplicateOrder", [orderRef, this.rfqOfOrder.get(orderRef.toLowerCase())!]);
      }
      this.checkNoViewerOverlap(sellers);
      for (const s of sellers) {
        if (!this.approvedSeller.get(s.toLowerCase())) this.revert("SellerNotApproved", [s]);
      }
      const rfqId = this.nextRfqId++;
      if (orderRef !== zeroHash) this.rfqOfOrder.set(orderRef.toLowerCase(), rfqId);
      const sellerEpochs = sellers.map((s) => this.sellerEpoch.get(s.toLowerCase()) ?? 0n);
      this.rfqs.set(rfqId, {
        status: RfqStatus.Open,
        pricing,
        deadline,
        settleBy,
        quoteCount: 0,
        minQuotes: this.minQuotes,
        bindingEpoch: this.bindingEpoch,
        allowanceId: this.allowanceId,
        specHash,
        orderRef,
        sellers,
        sellerEpochs,
        quotes: sellers.map(() => ZERO_HANDLE),
        received: ZERO_HANDLE,
        isWinner: [],
        payouts: [],
      });
      logs.push(
        this.mkLog(
          RFQ_ADDR,
          stipendRfqAbi,
          "RfqOpened",
          { rfqId, allowanceId: this.allowanceId, orderRef, pricing, deadline, settleBy, specHash, sellers },
          txHash,
        ),
      );
      return logs;
    }
    if (functionName === "submitQuote") {
      const [rfqId, encQuote, inputProof] = args as [bigint, Hex, Hex];
      const r = this.rfqs.get(rfqId);
      if (!r) this.revert("UnknownRfq", [rfqId]);
      if (r.status !== RfqStatus.Open) this.revert("NotOpen", [rfqId]);
      if (this.now >= r.deadline) this.revert("DeadlinePassed", [rfqId, r.deadline]);
      if (r.bindingEpoch !== this.bindingEpoch) this.revert("AllowanceRebound", [rfqId]);
      const idx = r.sellers.findIndex((s) => isAddressEqual(s, from));
      if (idx < 0) this.revert("NotASeller", [rfqId, from]);
      if (!this.approvedSeller.get(from.toLowerCase()) || this.sellerEpoch.get(from.toLowerCase()) !== r.sellerEpochs[idx]) {
        this.revert("SellerNotAuthorized", [rfqId, from]);
      }
      if (!inputProof || inputProof === "0x") this.revert("EmptyProof");
      if (this.usedQuoteHandles.has(encQuote.toLowerCase())) this.revert("QuoteHandleReused", [encQuote]);
      this.usedQuoteHandles.add(encQuote.toLowerCase());
      const replaced = r.quotes[idx] !== ZERO_HANDLE;
      if (!replaced) r.quoteCount++;
      r.quotes[idx] = encQuote;
      logs.push(this.mkLog(RFQ_ADDR, stipendRfqAbi, "QuoteSubmitted", { rfqId, seller: from, replaced }, txHash));
      return logs;
    }
    if (functionName === "settle") {
      const [rfqId] = args as [bigint];
      if (!isAddressEqual(from, this.owner) && !isAddressEqual(from, this.operator)) this.revert("NotOwnerOrOperator", [from]);
      const r = this.rfqs.get(rfqId);
      if (!r) this.revert("UnknownRfq", [rfqId]);
      if (r.status !== RfqStatus.Open) this.revert("NotOpen", [rfqId]);
      if (this.allowanceRevoked) this.revert("AllowanceNotUsable", [r.allowanceId]);
      if (this.now < r.deadline) this.revert("DeadlineNotReached", [rfqId, r.deadline]);
      if (this.now >= r.settleBy) this.revert("SettlementExpired", [rfqId, r.settleBy]);
      if (r.quoteCount === 0) this.revert("NoQuotes", [rfqId]);
      const req = Math.max(r.minQuotes, this.minQuotes);
      if (r.quoteCount < req) this.revert("QuorumNotMet", [rfqId, r.quoteCount, req]);
      if (r.bindingEpoch !== this.bindingEpoch) this.revert("AllowanceRebound", [rfqId]);
      if (r.pricing === RfqPricing.SecondPrice && !isAddressEqual(from, this.owner) && !this.operatorMaySecondPrice) {
        this.revert("PricingNotAllowed", [r.pricing]);
      }
      for (let i = 0; i < r.sellers.length; i++) {
        if (r.quotes[i] !== ZERO_HANDLE) {
          const s = r.sellers[i]!;
          if (!this.approvedSeller.get(s.toLowerCase()) || this.sellerEpoch.get(s.toLowerCase()) !== r.sellerEpochs[i]) {
            this.revert("SellerNotAuthorized", [rfqId, s]);
          }
        }
      }
      this.checkNoViewerOverlap(r.sellers);
      r.status = RfqStatus.Settled;
      const quotedIdx: number[] = [];
      const vals: bigint[] = [];
      for (let i = 0; i < r.sellers.length; i++) {
        if (r.quotes[i] !== ZERO_HANDLE) {
          quotedIdx.push(i);
          vals.push(this.kms.values.get(r.quotes[i]!.toLowerCase()) ?? 0n);
        }
      }
      let winPos = 0;
      for (let j = 1; j < vals.length; j++) {
        if (vals[j]! < vals[winPos]!) winPos = j;
      }
      const sorted = [...vals].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      let price = r.pricing === RfqPricing.SecondPrice && sorted.length >= 2 ? sorted[1]! : sorted[0]!;
      if (price < RFQ_MIN_PRICE) price = RFQ_MIN_PRICE;

      const paid = price <= this.perTxCap && (!this.tripwireEnabled || this.tripwireArmed) ? price : 0n;
      if (this.tripwireEnabled && paid === 0n) this.tripwireArmed = false;

      r.received = this.kms.register(paid, D.token, [this.owner, ...this.viewers]);
      r.isWinner = r.sellers.map(() => ZERO_HANDLE);
      r.payouts = r.sellers.map(() => ZERO_HANDLE);
      for (let j = 0; j < quotedIdx.length; j++) {
        const i = quotedIdx[j]!;
        const isWin = j === winPos;
        r.isWinner[i] = this.kms.register(isWin ? 1n : 0n, RFQ_ADDR, [this.owner]);
        r.payouts[i] = this.kms.register(isWin ? paid : 0n, D.token, [r.sellers[i]!]);
      }
      const invoiceId = orderRefOf(`rfq-inv-${rfqId}`);
      logs.push(
        this.mkLog(
          D.stipend,
          stipendAbi,
          "Payment",
          { id: r.allowanceId, merchant: RFQ_ADDR, invoiceId, transferred: r.received, paymentIndex: 1 },
          txHash,
        ),
      );
      logs.push(
        this.mkLog(RFQ_ADDR, stipendRfqAbi, "RfqSettled", { rfqId, quoteCount: quotedIdx.length, received: r.received }, txHash),
      );
      return logs;
    }
    if (functionName === "cancel") {
      if (!isAddressEqual(from, this.owner) && !isAddressEqual(from, this.operator)) this.revert("NotOwnerOrOperator", [from]);
      const [rfqId] = args as [bigint];
      const r = this.rfqs.get(rfqId);
      if (!r || r.status !== RfqStatus.Open) this.revert("NotOpen", [rfqId]);
      r.status = RfqStatus.Cancelled;
      if (r.orderRef !== zeroHash && this.rfqOfOrder.get(r.orderRef.toLowerCase()) === rfqId) {
        this.rfqOfOrder.delete(r.orderRef.toLowerCase());
      }
      logs.push(this.mkLog(RFQ_ADDR, stipendRfqAbi, "RfqCancelled", { rfqId }, txHash));
      return logs;
    }
    if (functionName === "releaseOrder") {
      const [orderRef, expectedRfqId] = args as [Hex, bigint];
      if (!isAddressEqual(from, this.owner)) this.revert("NotOwner", [from]);
      const held = this.rfqOfOrder.get(orderRef.toLowerCase()) ?? 0n;
      if (held === 0n) this.revert("OrderNotHeld", [orderRef]);
      if (held !== expectedRfqId) this.revert("StaleOrderRelease", [orderRef, held, expectedRfqId]);
      const r = this.rfqs.get(held)!;
      if (r.status !== RfqStatus.Settled) this.revert("NotSettled", [held]);
      this.rfqOfOrder.delete(orderRef.toLowerCase());
      logs.push(this.mkLog(RFQ_ADDR, stipendRfqAbi, "OrderReleased", { orderRef, rfqId: held }, txHash));
      return logs;
    }
    if (functionName === "recoverStrayBalance") {
      if (!isAddressEqual(from, this.owner)) this.revert("NotOwner", [from]);
      const recovered = this.kms.register(0n, D.token, [this.owner]);
      logs.push(this.mkLog(RFQ_ADDR, stipendRfqAbi, "StrayBalanceRecovered", { received: recovered }, txHash));
      return logs;
    }
    return logs;
  }

  publicClient(): PublicClient {
    return {
      getChainId: async () => this.chainId,
      getCode: async () => {
        if (this.nextCodeError) {
          const e = this.nextCodeError;
          this.nextCodeError = undefined;
          throw e;
        }
        if (this.codeOverride !== undefined) return this.codeOverride;
        return buildExpectedRfqRuntimeBytecode({ stipend: D.stipend, token: D.token, owner: this.owner });
      },
      getStorageAt: async ({ slot }: { address: Address; slot: Hex }) => {
        if (this.nextStorageError) {
          const e = this.nextStorageError;
          this.nextStorageError = undefined;
          throw e;
        }
        const key = slot.toLowerCase();
        if (this.storageOverrides.has(key)) return this.storageOverrides.get(key)!;
        const pad = (a: Address): Hex => `0x000000000000000000000000${a.slice(2).toLowerCase()}` as Hex;
        if (key === ZAMA_COPROCESSOR_CONFIG_SLOTS.acl.toLowerCase()) return pad(ZAMA_BSC_TESTNET_COPROCESSOR_CONFIG.acl);
        if (key === ZAMA_COPROCESSOR_CONFIG_SLOTS.coprocessor.toLowerCase()) return pad(ZAMA_BSC_TESTNET_COPROCESSOR_CONFIG.coprocessor);
        if (key === ZAMA_COPROCESSOR_CONFIG_SLOTS.kmsVerifier.toLowerCase()) return pad(ZAMA_BSC_TESTNET_COPROCESSOR_CONFIG.kmsVerifier);
        return zeroHash;
      },
      getBlock: async () => ({ number: this.block, timestamp: BigInt(this.now) }),
      estimateGas: async () => 3_500_000n,
      estimateContractGas: async () => 400_000n,
      readContract: async ({ address, functionName, args = [] }: { address: Address; functionName: string; args?: readonly unknown[] }) => {
        if (this.nextReadError) {
          const e = this.nextReadError;
          this.nextReadError = undefined;
          throw e;
        }
        if (isAddressEqual(address, D.stipend)) {
          if (functionName === "getAllowance") {
            return {
              owner: this.owner,
              agent: RFQ_ADDR,
              periodStart: this.now - 100,
              expiry: this.now + 86_400,
              periodLength: 86_400,
              maxPaymentsPerPeriod: 10,
              paymentsInPeriod: 0,
              paused: this.allowancePaused,
              revoked: this.allowanceRevoked,
              allowlistEnabled: this.allowlistEnabled,
              periodElapsed: false,
            };
          }
          if (functionName === "getTripwireState") return [this.tripwireEnabled, ZERO_HANDLE];
          if (functionName === "getViewers") return this.viewers;
          if (functionName === "isMerchantAllowed") return this.escrowAllowed;
        }
        switch (functionName) {
          case "stipend":
            return D.stipend;
          case "token":
            return D.token;
          case "owner":
            return this.getterOwnerOverride ?? this.owner;
          case "operator":
            return this.operator;
          case "allowanceId":
            return this.allowanceId;
          case "bindingEpoch":
            return this.bindingEpoch;
          case "minQuotes":
            return this.minQuotes;
          case "operatorMaySecondPrice":
            return this.operatorMaySecondPrice;
          case "nextRfqId":
            return this.nextRfqId;
          case "approvedSeller":
            return this.approvedSeller.get((args[0] as Address).toLowerCase()) ?? false;
          case "sellerEpoch":
            return this.sellerEpoch.get((args[0] as Address).toLowerCase()) ?? 0n;
          case "rfqOfOrder":
            return this.rfqOfOrder.get((args[0] as Hex).toLowerCase()) ?? 0n;
          case "getRfq": {
            const r = this.rfqs.get(args[0] as bigint);
            if (!r) this.revert("UnknownRfq", [args[0]]);
            return [r.status, r.pricing, r.deadline, r.quoteCount, r.specHash, r.sellers];
          }
          case "getRfqPolicy": {
            const r = this.rfqs.get(args[0] as bigint);
            if (!r) this.revert("UnknownRfq", [args[0]]);
            return [r.minQuotes, r.orderRef];
          }
          case "getRfqBinding": {
            const r = this.rfqs.get(args[0] as bigint);
            if (!r) this.revert("UnknownRfq", [args[0]]);
            return [r.allowanceId, r.bindingEpoch, r.settleBy, r.sellerEpochs];
          }
          case "getEncryptedRfq": {
            const r = this.rfqs.get(args[0] as bigint);
            if (!r) this.revert("UnknownRfq", [args[0]]);
            return [r.quotes, r.received, r.isWinner, r.payouts];
          }
          case "isSellerAuthorized": {
            const r = this.rfqs.get(args[0] as bigint)!;
            const i = Number(args[1]);
            const s = r.sellers[i]!;
            return (
              (this.approvedSeller.get(s.toLowerCase()) ?? false) &&
              (this.sellerEpoch.get(s.toLowerCase()) ?? 0n) === r.sellerEpochs[i] &&
              !isAddressEqual(s, this.owner) &&
              !isAddressEqual(s, this.operator)
            );
          }
          default:
            throw new Error(`unexpected readContract ${functionName}`);
        }
      },
      waitForTransactionReceipt: async ({ hash }: { hash: Hex }) => {
        if (this.nextReceiptTimeout) {
          this.nextReceiptTimeout = false;
          throw new Error("Timed out waiting for transaction receipt");
        }
        const r = this.receipts.get(hash.toLowerCase());
        if (!r) throw new Error(`missing receipt for ${hash}`);
        return r;
      },
      getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
        if (this.nextReceiptError) {
          const e = this.nextReceiptError;
          this.nextReceiptError = undefined;
          throw e;
        }
        const r = this.receipts.get(hash.toLowerCase());
        if (!r) {
          const e = new Error("Transaction receipt not found");
          e.name = "TransactionReceiptNotFoundError";
          throw e;
        }
        return r;
      },
      getTransaction: async ({ hash }: { hash: Hex }) => {
        if (this.pendingTxs.has(hash.toLowerCase())) return { hash };
        const e = new Error("Transaction not found");
        e.name = "TransactionNotFoundError";
        throw e;
      },
    } as unknown as PublicClient;
  }

  walletClient(account: typeof OWNER, opts: { chainId?: number; walletChainProp?: number } = {}): WalletClient {
    const walletChainId = opts.chainId ?? 97;
    return {
      account,
      ...(opts.walletChainProp !== undefined ? { chain: { id: opts.walletChainProp } } : {}),
      getChainId: async () => walletChainId,
      writeContract: async (req: { address: Address; functionName: string; args?: readonly unknown[]; gasPrice?: bigint }) => {
        if (this.nextWriteError) {
          const e = this.nextWriteError;
          this.nextWriteError = undefined;
          throw e;
        }
        const hash = this.nextHash();
        this.block += 1n;
        const logs = this.execute(account.address, req.address, req.functionName, req.args ?? [], hash);
        this.sent.push({ from: account.address, to: req.address, functionName: req.functionName, args: req.args ?? [], gasPrice: req.gasPrice });
        this.receipts.set(hash.toLowerCase(), {
          transactionHash: hash,
          blockNumber: this.block,
          status: "success",
          logs,
        } as unknown as TransactionReceipt);
        return hash;
      },
      sendTransaction: async () => {
        if (this.nextWriteError) {
          const e = this.nextWriteError;
          this.nextWriteError = undefined;
          throw e;
        }
        const hash = this.nextHash();
        this.block += 1n;
        this.receipts.set(hash.toLowerCase(), {
          transactionHash: hash,
          blockNumber: this.block,
          status: "success",
          contractAddress: RFQ_ADDR,
          logs: [],
        } as unknown as TransactionReceipt);
        return hash;
      },
    } as unknown as WalletClient;
  }
}

describe("StipendRFQ SDK", () => {
  it("exports generated ABI, bytecode and validated reference deployment", () => {
    expect(stipendRfqAbi.some((x) => x.type === "function" && x.name === "openRfq")).toBe(true);
    expect(stipendRfqBytecode.startsWith("0x")).toBe(true);
    expect(stipendRfqBytecode.length).toBeGreaterThan(200);
    expect(D.rfq).toBe("0xD8505C19d13F09D05fa44D1b838557B9fc85898D");
    expect(D.rfqOwner).toBe("0x358aC78450594066376737E1bad32a22e772aB5B");
  });

  it("rejects wallet chain mismatch (mainnet) even when publicClient is on chain 97 (Review #1)", async () => {
    const kms = new ContextKms();
    const chain = new MockRfqChain(kms);

    // Wallet on BSC Mainnet (56) via getChainId()
    await expect(
      deployStipendRfq({
        publicClient: chain.publicClient(),
        walletClient: chain.walletClient(OWNER, { chainId: 56 }),
        operator: OPERATOR.address,
      }),
    ).rejects.toMatchObject({ code: "wrong_chain" });

    // Wallet with mismatched .chain.id = 1 (Ethereum Mainnet)
    const ownerWrongChain = createStipendRfqOwner({
      publicClient: chain.publicClient(),
      walletClient: chain.walletClient(OWNER, { walletChainProp: 1 }),
      fhe: kms.client(OWNER.address),
      rfqAddress: RFQ_ADDR,
    });
    await expect(ownerWrongChain.setPolicy({ minQuotes: 2, operatorMaySecondPrice: false })).rejects.toMatchObject({ code: "wrong_chain" });

    // Operator & seller on wrong wallet chain
    const opWrong = createStipendRfqOperator({
      publicClient: chain.publicClient(),
      walletClient: chain.walletClient(OPERATOR, { chainId: 56 }),
      rfqAddress: RFQ_ADDR,
    });
    await expect(
      opWrong.openRfq({ sellers: [SELLER_0.address, SELLER_1.address], deadline: chain.now + 300, specHash: hashRfqSpec("x") }),
    ).rejects.toMatchObject({ code: "wrong_chain" });

    const s0Wrong = createStipendRfqSeller({
      publicClient: chain.publicClient(),
      walletClient: chain.walletClient(SELLER_0, { chainId: 56 }),
      fhe: kms.client(SELLER_0.address),
      rfqAddress: RFQ_ADDR,
    });
    await expect(s0Wrong.submitQuote(1n, 1_000_000n)).rejects.toMatchObject({ code: "wrong_chain" });
    await expect(s0Wrong.verifyOwnPayout(1n)).rejects.toMatchObject({ code: "wrong_chain" });
  });

  it("deploys a dedicated owner-bound StipendRFQ instance and rejects invalid operator", async () => {
    const kms = new ContextKms();
    const chain = new MockRfqChain(kms);
    await expect(
      deployStipendRfq({ publicClient: chain.publicClient(), walletClient: chain.walletClient(OWNER), operator: OWNER.address }),
    ).rejects.toBeInstanceOf(ConfigError);

    let submitted: Hex | undefined;
    const deployed = await deployStipendRfq({
      publicClient: chain.publicClient(),
      walletClient: chain.walletClient(OWNER),
      operator: OPERATOR.address,
      onSubmitted: (h) => {
        submitted = h;
      },
    });
    expect(deployed.rfqAddress).toBe(RFQ_ADDR);
    expect(deployed.owner).toBe(OWNER.address);
    expect(deployed.operator).toBe(OPERATOR.address);
    expect(submitted).toBe(deployed.txHash);
  });

  it("validates params before RPC, defaults to first_price, blocks second_price without opt-in, and is symmetric across owner/operator (Review #3)", async () => {
    const kms = new ContextKms();
    const chain = new MockRfqChain(kms);
    const owner = createStipendRfqOwner({
      publicClient: chain.publicClient(),
      walletClient: chain.walletClient(OWNER),
      fhe: kms.client(OWNER.address),
      rfqAddress: RFQ_ADDR,
    });
    const op = createStipendRfqOperator({ publicClient: chain.publicClient(), walletClient: chain.walletClient(OPERATOR), rfqAddress: RFQ_ADDR });

    // Malformed orderRef and uint48 overflow rejected statically as ConfigError BEFORE RPC
    await expect(
      op.openRfq({
        sellers: [SELLER_0.address, SELLER_1.address],
        deadline: chain.now + 600,
        specHash: hashRfqSpec("bad ref"),
        orderRef: "0x1234" as Hex,
      }),
    ).rejects.toBeInstanceOf(ConfigError);
    await expect(
      owner.openRfq({
        sellers: [SELLER_0.address, SELLER_1.address],
        deadline: 2 ** 48,
        specHash: hashRfqSpec("overflow"),
      }),
    ).rejects.toBeInstanceOf(ConfigError);

    const opened = await op.openRfq({
      sellers: [SELLER_0.address, SELLER_1.address, SELLER_2.address],
      deadline: chain.now + 600,
      specHash: hashRfqSpec("BNB market intelligence report"),
      orderRef: orderRefOf("order-1"),
    });
    expect(opened.pricing).toBe("first_price");
    expect(opened.rfqId).toBe(1n);

    // Duplicate orderRef rejected identically for BOTH operator and owner
    for (const caller of [op, owner]) {
      await expect(
        caller.openRfq({
          sellers: [SELLER_0.address, SELLER_1.address],
          deadline: chain.now + 600,
          specHash: hashRfqSpec("duplicate"),
          orderRef: orderRefOf("order-1"),
        }),
      ).rejects.toMatchObject({ code: "rfq_duplicate_order" });
    }

    // Cancel frees orderRef; settling a cancelled RFQ after rebind reports NotOpen (not rfq_stale_binding)
    await op.cancel(opened.rfqId);
    expect(await op.getOrderHolder(orderRefOf("order-1"))).toBe(0n);
    await owner.bindAllowance(16n);
    const cancelledSettleErr = await op.settle(opened.rfqId).catch((e: unknown) => e);
    expect(cancelledSettleErr).toBeInstanceOf(ContractRevertError);
    expect((cancelledSettleErr as ContractRevertError).errorName).toBe("NotOpen");

    // Second price refused for operator while operatorMaySecondPrice is false
    await expect(
      op.openRfq({
        sellers: [SELLER_0.address, SELLER_1.address],
        deadline: chain.now + 600,
        pricing: "second_price",
        specHash: hashRfqSpec("second price attempt"),
      }),
    ).rejects.toBeInstanceOf(ContractRevertError);

    // Operator has zero decryption methods on its interface
    expect("decryptSettledRfq" in op).toBe(false);
    expect("decryptOwnQuote" in op).toBe(false);
    expect("verifyOwnPayout" in op).toBe(false);
  });

  it("wraps preflight readContract reverts and RPC failures as typed StipendError (Review #2)", async () => {
    const kms = new ContextKms();
    const chain = new MockRfqChain(kms);
    const op = createStipendRfqOperator({ publicClient: chain.publicClient(), walletClient: chain.walletClient(OPERATOR), rfqAddress: RFQ_ADDR });
    const s0 = createStipendRfqSeller({ publicClient: chain.publicClient(), walletClient: chain.walletClient(SELLER_0), fhe: kms.client(SELLER_0.address), rfqAddress: RFQ_ADDR });
    const owner = createStipendRfqOwner({
      publicClient: chain.publicClient(),
      walletClient: chain.walletClient(OWNER),
      fhe: kms.client(OWNER.address),
      rfqAddress: RFQ_ADDR,
    });

    for (const fn of [() => op.settle(999n), () => s0.submitQuote(999n, 1_000_000n), () => owner.decryptSettledRfq(999n)]) {
      const err = await fn().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(StipendError);
      expect(err).toBeInstanceOf(ContractRevertError);
      expect((err as ContractRevertError).errorName).toBe("UnknownRfq");
    }

    // Raw RPC transport failure during readContract -> TransactionError (StipendError)
    chain.nextReadError = new Error("fetch failed: ECONNRESET");
    const rpcErr = await getRfqContractState(chain.publicClient(), RFQ_ADDR).catch((e: unknown) => e);
    expect(rpcErr).toBeInstanceOf(TransactionError);
  });

  it("runs complete first-price procurement, quote replacement, silent seller, and strict ACL separation", async () => {
    const kms = new ContextKms();
    const chain = new MockRfqChain(kms);
    const owner = createStipendRfqOwner({
      publicClient: chain.publicClient(),
      walletClient: chain.walletClient(OWNER),
      fhe: kms.client(OWNER.address),
      rfqAddress: RFQ_ADDR,
    });
    const op = createStipendRfqOperator({ publicClient: chain.publicClient(), walletClient: chain.walletClient(OPERATOR), rfqAddress: RFQ_ADDR });
    const s0 = createStipendRfqSeller({ publicClient: chain.publicClient(), walletClient: chain.walletClient(SELLER_0), fhe: kms.client(SELLER_0.address), rfqAddress: RFQ_ADDR });
    const s1 = createStipendRfqSeller({ publicClient: chain.publicClient(), walletClient: chain.walletClient(SELLER_1), fhe: kms.client(SELLER_1.address), rfqAddress: RFQ_ADDR });
    const s2 = createStipendRfqSeller({ publicClient: chain.publicClient(), walletClient: chain.walletClient(SELLER_2), fhe: kms.client(SELLER_2.address), rfqAddress: RFQ_ADDR });

    const bound = await owner.getBoundAllowanceState();
    expect(bound?.escrowAllowedOnAllowlist).toBe(true);

    const opened = await op.openRfq({
      sellers: [SELLER_0.address, SELLER_1.address, SELLER_2.address],
      deadline: chain.now + 300,
      specHash: hashRfqSpec("Q4 DeFi liquidity intelligence"),
      orderRef: orderRefOf("intel-001"),
    });

    const q0a = await s0.submitQuote(opened.rfqId, 3_000_000n);
    expect(q0a.replaced).toBe(false);
    // Reusing exact same handle maps QuoteHandleReused -> rfq_quote_handle_reused (Review #3)
    kms.forceNextHandle = q0a.quoteHandle;
    await expect(s0.submitQuote(opened.rfqId, 2_600_000n)).rejects.toMatchObject({ code: "rfq_quote_handle_reused" });
    // Fresh encryption replaces quote cleanly
    const q0b = await s0.submitQuote(opened.rfqId, 2_600_000n);
    expect(q0b.replaced).toBe(true);

    const q1 = await s1.submitQuote(opened.rfqId, 1_900_000n);
    // Leave seller 2 silent to verify silent-seller payout behavior
    expect(await s1.decryptOwnQuote(opened.rfqId)).toBe(1_900_000n);

    // Premature settle before deadline reverts DeadlineNotReached
    const earlyErr = await op.settle(opened.rfqId).catch((e: unknown) => e);
    expect(earlyErr).toBeInstanceOf(ContractRevertError);
    expect((earlyErr as ContractRevertError).errorName).toBe("DeadlineNotReached");

    // Advance chain time past deadline (independent of wall clock, Review #4)
    chain.now += 400;
    // Late quote rejected with rfq_expired
    await expect(s2.submitQuote(opened.rfqId, 1_000_000n)).rejects.toMatchObject({ code: "rfq_expired" });

    const settled = await op.settle(opened.rfqId);
    expect(settled.quoteCount).toBe(2);
    expect(settled.stipendInvoiceId).toMatch(/^0x[0-9a-f]{64}$/);

    // Repeated settlement refused
    await expect(op.settle(opened.rfqId)).rejects.toBeInstanceOf(ContractRevertError);

    // Owner decrypts escrow funded + winner flags (never sees quotes)
    const ownerRes = await owner.decryptSettledRfq(opened.rfqId);
    expect(ownerRes.escrowFunded).toBe(true);
    expect(ownerRes.escrowReceived).toBe(1_900_000n);
    expect(ownerRes.auctionWinner).toBe(SELLER_1.address);
    await expect(kms.client(OWNER.address).decryptUint64([{ handle: q1.quoteHandle, contractAddress: RFQ_ADDR }])).rejects.toBeInstanceOf(NotEntitledError);
    // Operator has no ACL on quote or escrow receipt
    await expect(kms.client(OPERATOR.address).decryptUint64([{ handle: q1.quoteHandle, contractAddress: RFQ_ADDR }])).rejects.toBeInstanceOf(NotEntitledError);
    await expect(kms.client(OPERATOR.address).decryptUint64([{ handle: settled.receivedHandle, contractAddress: D.token }])).rejects.toBeInstanceOf(NotEntitledError);

    // Seller 1 verifies positive payout -> deliveryAuthorized = true
    const p1 = await s1.verifyOwnPayout(opened.rfqId);
    expect(p1.payout).toBe(1_900_000n);
    expect(p1.deliveryAuthorized).toBe(true);

    // Losing seller verifies 0 payout -> deliveryAuthorized = false
    const p0 = await s0.verifyOwnPayout(opened.rfqId);
    expect(p0.payout).toBe(0n);
    expect(p0.deliveryAuthorized).toBe(false);
    expect(p0.disclosure).toContain("Do not deliver");

    // Silent seller 2 -> quoted: false, deliveryAuthorized: false
    const p2 = await s2.verifyOwnPayout(opened.rfqId);
    expect(p2.quoted).toBe(false);
    expect(p2.deliveryAuthorized).toBe(false);

    // Seller 0 cannot decrypt Seller 1's quote or payout
    await expect(kms.client(SELLER_0.address).decryptUint64([{ handle: p1.payoutHandle, contractAddress: D.token }])).rejects.toBeInstanceOf(NotEntitledError);
  });

  it("handles second-price opt-in, over-cap zero settlement, tripwire lock, and fixed expectedRfqId releaseOrder (R2-M03)", async () => {
    const kms = new ContextKms();
    const chain = new MockRfqChain(kms);
    const owner = createStipendRfqOwner({
      publicClient: chain.publicClient(),
      walletClient: chain.walletClient(OWNER),
      fhe: kms.client(OWNER.address),
      rfqAddress: RFQ_ADDR,
    });
    const op = createStipendRfqOperator({ publicClient: chain.publicClient(), walletClient: chain.walletClient(OPERATOR), rfqAddress: RFQ_ADDR });
    const s0 = createStipendRfqSeller({ publicClient: chain.publicClient(), walletClient: chain.walletClient(SELLER_0), fhe: kms.client(SELLER_0.address), rfqAddress: RFQ_ADDR });
    const s1 = createStipendRfqSeller({ publicClient: chain.publicClient(), walletClient: chain.walletClient(SELLER_1), fhe: kms.client(SELLER_1.address), rfqAddress: RFQ_ADDR });

    await owner.setPolicy({ minQuotes: 2, operatorMaySecondPrice: true });

    const ref = orderRefOf("over-cap-order");
    const rfq1 = await op.openRfq({
      sellers: [SELLER_0.address, SELLER_1.address],
      deadline: chain.now + 100,
      pricing: "second_price",
      specHash: hashRfqSpec("expensive report"),
      orderRef: ref,
    });
    await s0.submitQuote(rfq1.rfqId, 6_500_000n);
    await s1.submitQuote(rfq1.rfqId, 7_000_000n);
    chain.now += 150;
    await op.settle(rfq1.rfqId);

    const dec1 = await owner.decryptSettledRfq(rfq1.rfqId);
    expect(dec1.escrowFunded).toBe(false);
    expect(dec1.escrowReceived).toBe(0n);
    expect(dec1.auctionWinner).toBe(SELLER_0.address);
    expect((await s0.verifyOwnPayout(rfq1.rfqId)).deliveryAuthorized).toBe(false);

    // Owner fixes expectedRfqId = rfq1.rfqId and releases the order
    await owner.releaseOrder(ref, rfq1.rfqId);
    expect(await owner.getOrderHolder(ref)).toBe(0n);

    // Re-open with same orderRef under tripwire lock -> still 0 paid
    const rfq2 = await op.openRfq({
      sellers: [SELLER_0.address, SELLER_1.address],
      deadline: chain.now + 100,
      pricing: "first_price",
      specHash: hashRfqSpec("retry report"),
      orderRef: ref,
    });
    await s0.submitQuote(rfq2.rfqId, 1_500_000n);
    await s1.submitQuote(rfq2.rfqId, 2_000_000n);
    chain.now += 150;
    await op.settle(rfq2.rfqId);
    expect((await owner.decryptSettledRfq(rfq2.rfqId)).escrowReceived).toBe(0n);

    // Stale release with rfq1.rfqId must fail (R2-M03)
    const staleErr = await owner.releaseOrder(ref, rfq1.rfqId).catch((e: unknown) => e);
    expect(staleErr).toBeInstanceOf(ContractRevertError);
    expect((staleErr as ContractRevertError).errorName).toBe("StaleOrderRelease");
  });

  it("handles missing quorum, expired settleBy, revoked seller epoch, role overlap (R2-L01), and price-floor notes (Review #6)", async () => {
    const kms = new ContextKms();
    const chain = new MockRfqChain(kms);
    const owner = createStipendRfqOwner({
      publicClient: chain.publicClient(),
      walletClient: chain.walletClient(OWNER),
      fhe: kms.client(OWNER.address),
      rfqAddress: RFQ_ADDR,
    });
    const op = createStipendRfqOperator({ publicClient: chain.publicClient(), walletClient: chain.walletClient(OPERATOR), rfqAddress: RFQ_ADDR });
    const s0 = createStipendRfqSeller({ publicClient: chain.publicClient(), walletClient: chain.walletClient(SELLER_0), fhe: kms.client(SELLER_0.address), rfqAddress: RFQ_ADDR });
    const s1 = createStipendRfqSeller({ publicClient: chain.publicClient(), walletClient: chain.walletClient(SELLER_1), fhe: kms.client(SELLER_1.address), rfqAddress: RFQ_ADDR });
    const outsiderSeller = createStipendRfqSeller({
      publicClient: chain.publicClient(),
      walletClient: chain.walletClient(OUTSIDER),
      fhe: kms.client(OUTSIDER.address),
      rfqAddress: RFQ_ADDR,
    });

    // Missing quorum -> QuorumNotMet
    const rQuorum = await op.openRfq({
      sellers: [SELLER_0.address, SELLER_1.address],
      deadline: chain.now + 100,
      settleBy: chain.now + 300,
      specHash: hashRfqSpec("quorum test"),
    });
    await s0.submitQuote(rQuorum.rfqId, 1_000_000n);
    chain.now += 150;
    const qErr = await op.settle(rQuorum.rfqId).catch((e: unknown) => e);
    expect(qErr).toBeInstanceOf(ContractRevertError);
    expect((qErr as ContractRevertError).errorName).toBe("QuorumNotMet");

    // Advance past settleBy -> rfq_expired
    chain.now += 200;
    await expect(op.settle(rQuorum.rfqId)).rejects.toMatchObject({ code: "rfq_expired" });

    // Revoked seller blocks settlement (H-01)
    const rRevoke = await op.openRfq({
      sellers: [SELLER_0.address, SELLER_1.address],
      deadline: chain.now + 100,
      specHash: hashRfqSpec("revoke test"),
    });
    await s0.submitQuote(rRevoke.rfqId, 1_000_000n);
    await s1.submitQuote(rRevoke.rfqId, 2_000_000n);
    await owner.setSellers([SELLER_1.address], false);
    chain.now += 150;
    const revErr = await op.settle(rRevoke.rfqId).catch((e: unknown) => e);
    expect(revErr).toBeInstanceOf(ContractRevertError);
    expect((revErr as ContractRevertError).errorName).toBe("SellerNotAuthorized");
    await owner.setSellers([SELLER_1.address], true); // re-approved, still cannot settle rRevoke (epoch changed)
    await expect(op.settle(rRevoke.rfqId)).rejects.toMatchObject({ errorName: "SellerNotAuthorized" });

    // Viewer overlap blocks settlement (R2-L01) until viewer removed
    const rViewer = await owner.openRfq({
      sellers: [SELLER_0.address, SELLER_1.address],
      deadline: chain.now + 100,
      pricing: "second_price",
      specHash: hashRfqSpec("viewer + floor"),
    });
    await expect(outsiderSeller.decryptOwnQuote(rViewer.rfqId)).rejects.toMatchObject({ code: "rfq_unauthorized_seller" });
    await s0.submitQuote(rViewer.rfqId, 1n);
    await s1.submitQuote(rViewer.rfqId, 0n);
    chain.viewers = [SELLER_0.address];
    chain.now += 150;
    await expect(owner.settle(rViewer.rfqId)).rejects.toMatchObject({ errorName: "RoleOverlap" });
    chain.viewers = [];
    await owner.settle(rViewer.rfqId);

    // Price floor (R2-L02 / R3-L02): last quoting seller won with 0 against 1 -> pins p2 = 1
    const decFloor = await owner.decryptSettledRfq(rViewer.rfqId);
    expect(decFloor.atPriceFloor).toBe(true);
    expect(decFloor.floorNote).toContain("p2 = 1 unit");
  });

  it("redacts keyed RPC URLs in recovery, handles reverted receipts, FHE decrypt failures, and RPC write errors (Review #5 & #6)", async () => {
    const kms = new ContextKms();
    const chain = new MockRfqChain(kms);
    const owner = createStipendRfqOwner({
      publicClient: chain.publicClient(),
      walletClient: chain.walletClient(OWNER),
      fhe: kms.client(OWNER.address),
      rfqAddress: RFQ_ADDR,
    });
    const s0 = createStipendRfqSeller({ publicClient: chain.publicClient(), walletClient: chain.walletClient(SELLER_0), fhe: kms.client(SELLER_0.address), rfqAddress: RFQ_ADDR });
    const s1 = createStipendRfqSeller({ publicClient: chain.publicClient(), walletClient: chain.walletClient(SELLER_1), fhe: kms.client(SELLER_1.address), rfqAddress: RFQ_ADDR });

    // RPC write failure -> TransactionError
    chain.nextWriteError = new Error("User rejected the request.");
    await expect(owner.setPolicy({ minQuotes: 2, operatorMaySecondPrice: false })).rejects.toBeInstanceOf(TransactionError);

    // Receipt timeout during openRfq -> TransactionError carries txHash -> recoverRfqTransaction confirms events
    chain.nextReceiptTimeout = true;
    const err = await owner
      .openRfq({
        sellers: [SELLER_0.address, SELLER_1.address],
        deadline: chain.now + 300,
        specHash: hashRfqSpec("timeout recovery"),
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TransactionError);
    const hash = (err as TransactionError).txHash!;
    const recovered = await recoverRfqTransaction(chain.publicClient(), hash, RFQ_ADDR, D.stipend);
    expect(recovered.state).toBe("confirmed");
    if (recovered.state === "confirmed") expect(recovered.events.opened?.rfqId).toBe(1n);

    // Reverted receipt recovery
    const revertedHash = `0x${"cc".repeat(32)}` as Hex;
    chain.receipts.set(revertedHash, { transactionHash: revertedHash, blockNumber: 1n, status: "reverted", logs: [] } as unknown as TransactionReceipt);
    expect((await recoverRfqTransaction(chain.publicClient(), revertedHash, RFQ_ADDR)).state).toBe("reverted");

    // Keyed RPC URL redacted in recoverRfqTransaction reason (Review #5)
    chain.nextReceiptError = new HttpRequestError({
      url: "https://bsc-rpc.example/v2/SUPER_SECRET_API_KEY_12345",
      details: "HTTP 429 from https://bsc-rpc.example/v2/SUPER_SECRET_API_KEY_12345",
    });
    const recErr = await recoverRfqTransaction(chain.publicClient(), `0x${"dd".repeat(32)}`, RFQ_ADDR);
    expect(recErr.state).toBe("unknown");
    if (recErr.state === "unknown") {
      expect(recErr.reason).not.toContain("SUPER_SECRET_API_KEY_12345");
    }

    // Pending and unknown transaction states
    const pendingHash = `0x${"aa".repeat(32)}` as Hex;
    chain.pendingTxs.add(pendingHash);
    expect((await recoverRfqTransaction(chain.publicClient(), pendingHash, RFQ_ADDR)).state).toBe("pending");
    expect((await recoverRfqTransaction(chain.publicClient(), `0x${"bb".repeat(32)}`, RFQ_ADDR)).state).toBe("unknown");

    // Relayer encrypt and decrypt failures
    kms.failNextEncrypt = true;
    await expect(s0.submitQuote(1n, 1_000_000n)).rejects.toBeInstanceOf(DecryptionError);
    await s0.submitQuote(1n, 1_000_000n);
    await s1.submitQuote(1n, 2_000_000n);
    chain.now += 400;
    await owner.settle(1n);
    kms.failNextDecrypt = true;
    await expect(owner.decryptSettledRfq(1n)).rejects.toBeInstanceOf(DecryptionError);

    // Stale binding check symmetric on owner.settle
    const rStale = await owner.openRfq({
      sellers: [SELLER_0.address, SELLER_1.address],
      deadline: chain.now + 300,
      specHash: hashRfqSpec("owner stale settle"),
    });
    await owner.bindAllowance(17n);
    await expect(owner.settle(rStale.rfqId)).rejects.toMatchObject({ code: "rfq_stale_binding" });

    // Input validation boundaries
    await expect(
      owner.openRfq({ sellers: [SELLER_0.address], deadline: chain.now + 300, specHash: hashRfqSpec("too few") }),
    ).rejects.toBeInstanceOf(ConfigError);
    await expect(
      owner.openRfq({
        sellers: [SELLER_0.address, SELLER_1.address],
        deadline: chain.now + 300,
        settleBy: chain.now + 300 + RFQ_MAX_SETTLEMENT_WINDOW + 1,
        specHash: hashRfqSpec("window too wide"),
      }),
    ).rejects.toBeInstanceOf(ConfigError);
    await expect(owner.releaseOrder(zeroHash, 1n)).rejects.toBeInstanceOf(ConfigError);

    const state = await getRfqContractState(chain.publicClient(), RFQ_ADDR);
    expect(state.nextRfqId).toBe(3n);
    const list = await listRfqRecords(chain.publicClient(), RFQ_ADDR);
    expect(list).toHaveLength(2);
    expect(parseRfqReceiptEvents(chain.receipts.get(hash.toLowerCase())!, RFQ_ADDR).opened?.rfqId).toBe(1n);
    expect(await owner.recoverStrayBalance()).toMatchObject({ recoveredHandle: expect.stringMatching(/^0x/) });
  });

  it("assesses lifecycle phases including status=none, quorum, expiry, periodElapsed rollover, revoked seller, and role overlap", () => {
    const base: RfqPublicRecord = {
      rfqId: 1n,
      rfqAddress: RFQ_ADDR,
      status: "open",
      statusCode: RfqStatus.Open,
      pricing: "first_price",
      pricingCode: RfqPricing.FirstPrice,
      deadline: 2_000,
      settleBy: 5_600,
      quoteCount: 2,
      minQuotesAtOpen: 2,
      effectiveQuorum: 2,
      specHash: hashRfqSpec("s"),
      orderRef: zeroHash,
      boundAllowanceId: 1n,
      boundEpoch: 1n,
      bindingCurrent: true,
      sellers: [SELLER_0.address, SELLER_1.address],
      sellerEpochs: [1n, 1n],
      sellerStates: [
        { index: 0, seller: SELLER_0.address, quoted: true, authorized: true, epochAtOpen: 1n, quoteHandle: `0x${"01".repeat(32)}`, winnerHandle: ZERO_HANDLE, payoutHandle: ZERO_HANDLE },
        { index: 1, seller: SELLER_1.address, quoted: true, authorized: true, epochAtOpen: 1n, quoteHandle: `0x${"02".repeat(32)}`, winnerHandle: ZERO_HANDLE, payoutHandle: ZERO_HANDLE },
      ],
      handles: { quotes: [], received: ZERO_HANDLE, isWinner: [], payouts: [] },
    };

    expect(assessRfqLifecycle({ ...base, status: "none", statusCode: RfqStatus.None }, { nowSeconds: 1_500 })).toMatchObject({
      phase: "none",
      canQuote: false,
      canSettle: false,
      canCancel: false,
    });
    expect(assessRfqLifecycle(base, { nowSeconds: 1_500 }).phase).toBe("collecting_quotes");
    expect(assessRfqLifecycle(base, { nowSeconds: 2_500 }).phase).toBe("ready_to_settle");
    expect(assessRfqLifecycle(base, { nowSeconds: 6_000 }).phase).toBe("expired_unsettleable");
    expect(assessRfqLifecycle({ ...base, quoteCount: 1 }, { nowSeconds: 2_500 }).phase).toBe("blocked_quorum");
    expect(assessRfqLifecycle(base, { nowSeconds: 2_500, viewers: [SELLER_0.address] }).phase).toBe("blocked_role_overlap");
    // Period rolled over by nowSeconds unblocks maxPaymentsPerPeriod
    expect(
      assessRfqLifecycle(base, {
        nowSeconds: 2_500,
        allowance: {
          id: 1n,
          owner: OWNER.address,
          agent: RFQ_ADDR,
          periodStart: 1_000,
          expiry: 10_000,
          periodLength: 1_000,
          maxPaymentsPerPeriod: 2,
          paymentsInPeriod: 2,
          paused: false,
          revoked: false,
          allowlistEnabled: false,
          periodElapsed: false,
        },
      }).phase,
    ).toBe("ready_to_settle");
    expect(
      assessRfqLifecycle(
        {
          ...base,
          sellerStates: [{ ...base.sellerStates[0]!, authorized: false }, base.sellerStates[1]!],
        },
        { nowSeconds: 2_500 },
      ).phase,
    ).toBe("blocked_revoked_seller");
    expect(
      assessRfqLifecycle(
        { ...base, pricing: "second_price", pricingCode: RfqPricing.SecondPrice },
        { nowSeconds: 2_500, callerIsOwner: false, operatorMaySecondPrice: false },
      ),
    ).toMatchObject({
      phase: "blocked_pricing_policy",
      canSettle: false,
    });
    expect(
      assessRfqLifecycle(
        { ...base, pricing: "second_price", pricingCode: RfqPricing.SecondPrice },
        { nowSeconds: 2_500, callerIsOwner: true, operatorMaySecondPrice: false },
      ),
    ).toMatchObject({
      phase: "ready_to_settle",
      canSettle: true,
    });
    expect(assessRfqLifecycle({ ...base, status: "settled" }, { nowSeconds: 2_500 }).phase).toBe("settled");
    expect(assessRfqLifecycle({ ...base, status: "cancelled" }, { nowSeconds: 2_500 }).phase).toBe("cancelled");
  });
});

describe("H-01: StipendRFQ runtime bytecode authenticity verification", () => {
  it("verifies valid reference and custom owner-bound deployments while rejecting wrong immutables, chain, empty, and modified bytecode", async () => {
    const refCode = buildExpectedRfqRuntimeBytecode({ stipend: D.stipend, token: D.token, owner: D.rfqOwner! });
    const refRes = verifyRfqRuntimeBytecode(refCode, {
      expectedStipend: D.stipend,
      expectedToken: D.token,
      rfqAddress: D.rfq!,
      chainId: 97,
    });
    expect(refRes.status).toBe("verified");
    expect(refRes.label).toBe("Verified implementation");
    expect(refRes.embeddedOwner).toBe(D.rfqOwner);

    const altOwnerCode = buildExpectedRfqRuntimeBytecode({ stipend: D.stipend, token: D.token, owner: OUTSIDER.address });
    const altRes = verifyRfqRuntimeBytecode(altOwnerCode, {
      expectedStipend: D.stipend,
      expectedToken: D.token,
      expectedOwner: OUTSIDER.address,
      rfqAddress: RFQ_ADDR,
    });
    expect(altRes.status).toBe("verified");
    expect(altRes.embeddedOwner).toBe(OUTSIDER.address);

    expect(
      verifyRfqRuntimeBytecode(altOwnerCode, {
        expectedStipend: D.stipend,
        expectedToken: D.token,
        expectedOwner: OWNER.address,
        rfqAddress: RFQ_ADDR,
      }),
    ).toMatchObject({ status: "invalid_deployment", reason: "wrong_owner" });

    const wrongStipendCode = buildExpectedRfqRuntimeBytecode({ stipend: OUTSIDER.address, token: D.token, owner: OWNER.address });
    expect(
      verifyRfqRuntimeBytecode(wrongStipendCode, { expectedStipend: D.stipend, expectedToken: D.token, rfqAddress: RFQ_ADDR }),
    ).toMatchObject({ status: "invalid_deployment", reason: "wrong_stipend", label: "Invalid deployment" });

    const wrongTokenCode = buildExpectedRfqRuntimeBytecode({ stipend: D.stipend, token: OUTSIDER.address, owner: OWNER.address });
    expect(
      verifyRfqRuntimeBytecode(wrongTokenCode, { expectedStipend: D.stipend, expectedToken: D.token, rfqAddress: RFQ_ADDR }),
    ).toMatchObject({ status: "invalid_deployment", reason: "wrong_token", label: "Invalid deployment" });

    const zeroOwnerCode = buildExpectedRfqRuntimeBytecode({ stipend: D.stipend, token: D.token, owner: zeroAddress });
    expect(
      verifyRfqRuntimeBytecode(zeroOwnerCode, { expectedStipend: D.stipend, expectedToken: D.token, rfqAddress: RFQ_ADDR }),
    ).toMatchObject({ status: "invalid_deployment", reason: "zero_owner_immutable" });

    expect(
      verifyRfqRuntimeBytecode("0x", { expectedStipend: D.stipend, expectedToken: D.token, rfqAddress: RFQ_ADDR }),
    ).toMatchObject({ status: "invalid_deployment", reason: "empty_bytecode" });
    expect(
      verifyRfqRuntimeBytecode(undefined, { expectedStipend: D.stipend, expectedToken: D.token, rfqAddress: RFQ_ADDR }),
    ).toMatchObject({ status: "invalid_deployment", reason: "empty_bytecode" });

    const rawMutated = refCode.slice(0, 4) + (refCode.slice(4, 6) === "60" ? "61" : "60") + refCode.slice(6);
    expect(
      verifyRfqRuntimeBytecode(rawMutated as Hex, { expectedStipend: D.stipend, expectedToken: D.token, rfqAddress: RFQ_ADDR }),
    ).toMatchObject({ status: "unknown_implementation", reason: "bytecode_mismatch", label: "Unknown implementation" });

    expect(
      verifyRfqRuntimeBytecode(`${refCode}a264` as Hex, { expectedStipend: D.stipend, expectedToken: D.token, rfqAddress: RFQ_ADDR }),
    ).toMatchObject({ status: "unknown_implementation", reason: "bytecode_length_mismatch" });
    expect(
      verifyRfqRuntimeBytecode("0x363d3d373d3d3d363d73bebebebebebebebebebebebebebebebebebebebe5af43d82803e903d91602b57fd5bf3", {
        expectedStipend: D.stipend,
        expectedToken: D.token,
        rfqAddress: RFQ_ADDR,
      }),
    ).toMatchObject({ status: "unknown_implementation", reason: "bytecode_length_mismatch" });

    const slot0 = stipendRfqImmutableSlots.owner[0]!;
    const hexPos = 2 + slot0.start * 2 + 24;
    const tamperedSlot = `${refCode.slice(0, hexPos)}${"ff".repeat(20)}${refCode.slice(hexPos + 40)}` as Hex;
    expect(
      verifyRfqRuntimeBytecode(tamperedSlot, { expectedStipend: D.stipend, expectedToken: D.token, rfqAddress: RFQ_ADDR }),
    ).toMatchObject({ status: "unknown_implementation", reason: "invalid_immutable_slot" });

    expect(stipendRfqDeployedBytecode.startsWith("0x")).toBe(true);

    // Creation bytecode (constructor + runtime) MUST NOT pass runtime verification.
    expect(
      verifyRfqRuntimeBytecode(stipendRfqBytecode, { expectedStipend: D.stipend, expectedToken: D.token, rfqAddress: RFQ_ADDR }),
    ).toMatchObject({ status: "unknown_implementation", reason: "bytecode_length_mismatch" });
  });

  it("H-01-R1: rejects poisoned Zama FHEVM ERC-7201 CoprocessorConfig storage slots, invalid constructor invariants, and storage RPC errors", async () => {
    const kms = new ContextKms();
    const chain = new MockRfqChain(kms);
    const pad = (a: Address): Hex => `0x000000000000000000000000${a.slice(2).toLowerCase()}` as Hex;

    // Healthy baseline passes full bytecode + ERC-7201 + invariant check.
    expect(await verifyStipendRfqDeployment(chain.publicClient(), RFQ_ADDR, { deployment: D })).toMatchObject({
      status: "verified",
      reason: "ok",
    });

    // Poisoned CoprocessorAddress (custom-constructor FHE hijacking with 100% valid runtime bytecode!)
    chain.storageOverrides.set(ZAMA_COPROCESSOR_CONFIG_SLOTS.coprocessor.toLowerCase(), pad(OUTSIDER.address));
    expect(await verifyStipendRfqDeployment(chain.publicClient(), RFQ_ADDR, { deployment: D })).toMatchObject({
      status: "invalid_deployment",
      reason: "coprocessor_config_mismatch",
      label: "Invalid deployment",
    });
    chain.storageOverrides.clear();

    // Poisoned ACLAddress
    chain.storageOverrides.set(ZAMA_COPROCESSOR_CONFIG_SLOTS.acl.toLowerCase(), pad(OUTSIDER.address));
    expect(await verifyStipendRfqDeployment(chain.publicClient(), RFQ_ADDR, { deployment: D })).toMatchObject({
      status: "invalid_deployment",
      reason: "coprocessor_config_mismatch",
    });
    chain.storageOverrides.clear();

    // Poisoned KMSVerifierAddress
    chain.storageOverrides.set(ZAMA_COPROCESSOR_CONFIG_SLOTS.kmsVerifier.toLowerCase(), pad(OUTSIDER.address));
    expect(await verifyStipendRfqDeployment(chain.publicClient(), RFQ_ADDR, { deployment: D })).toMatchObject({
      status: "invalid_deployment",
      reason: "coprocessor_config_mismatch",
    });
    chain.storageOverrides.clear();

    // Dirty upper 12 bytes in CoprocessorConfig slot
    chain.storageOverrides.set(
      ZAMA_COPROCESSOR_CONFIG_SLOTS.coprocessor.toLowerCase(),
      `0x000000000000000000000001${ZAMA_BSC_TESTNET_COPROCESSOR_CONFIG.coprocessor.slice(2).toLowerCase()}` as Hex,
    );
    expect(await verifyStipendRfqDeployment(chain.publicClient(), RFQ_ADDR, { deployment: D })).toMatchObject({
      status: "invalid_deployment",
      reason: "coprocessor_config_mismatch",
    });
    chain.storageOverrides.clear();

    // Storage RPC error fails closed as verification_unavailable + blocks sensitive writes!
    chain.nextStorageError = new Error("eth_getStorageAt failed");
    expect(await verifyStipendRfqDeployment(chain.publicClient(), RFQ_ADDR, { deployment: D })).toMatchObject({
      status: "verification_unavailable",
      reason: "rpc_error",
      label: "Verification unavailable",
    });
    const ownerClient = createStipendRfqOwner({
      publicClient: chain.publicClient(),
      walletClient: chain.walletClient(OWNER),
      fhe: kms.client(OWNER.address),
      rfqAddress: RFQ_ADDR,
      deployment: D,
    });
    chain.nextStorageError = new Error("eth_getStorageAt timeout");
    await expect(ownerClient.bindAllowance(1n)).rejects.toMatchObject({
      code: "rfq_unverified_contract",
      retryable: true,
    });

    // Invalid constructor-initialized storage invariants (minQuotes=0, nextRfqId=0, operator==owner, operator==approvedSeller)
    chain.minQuotes = 0;
    expect(await verifyStipendRfqDeployment(chain.publicClient(), RFQ_ADDR, { deployment: D })).toMatchObject({
      status: "invalid_deployment",
      reason: "invalid_storage_invariants",
    });
    chain.minQuotes = 2;

    chain.nextRfqId = 0n;
    expect(await verifyStipendRfqDeployment(chain.publicClient(), RFQ_ADDR, { deployment: D })).toMatchObject({
      status: "invalid_deployment",
      reason: "invalid_storage_invariants",
    });
    chain.nextRfqId = 1n;

    chain.operator = OWNER.address;
    expect(await verifyStipendRfqDeployment(chain.publicClient(), RFQ_ADDR, { deployment: D })).toMatchObject({
      status: "invalid_deployment",
      reason: "invalid_storage_invariants",
    });
    chain.operator = SELLER_0.address;
    expect(await verifyStipendRfqDeployment(chain.publicClient(), RFQ_ADDR, { deployment: D })).toMatchObject({
      status: "invalid_deployment",
      reason: "invalid_storage_invariants",
    });
    chain.operator = OPERATOR.address;
    expect(await verifyStipendRfqDeployment(chain.publicClient(), RFQ_ADDR, { deployment: D })).toMatchObject({
      status: "verified",
    });
  });

  it("rejects ABI-compatible untrusted test double, wrong chain, getter mismatch, and RPC failures across ALL sensitive SDK entry points", async () => {
    const kms = new ContextKms();
    const chain = new MockRfqChain(kms);

    chain.chainId = 56;
    expect(await verifyStipendRfqDeployment(chain.publicClient(), RFQ_ADDR, { deployment: D })).toMatchObject({
      status: "invalid_deployment",
      reason: "wrong_chain",
    });
    chain.chainId = 97;

    chain.nextCodeError = new Error("RPC timeout");
    expect(await verifyStipendRfqDeployment(chain.publicClient(), RFQ_ADDR, { deployment: D })).toMatchObject({
      status: "verification_unavailable",
      reason: "rpc_error",
      label: "Verification unavailable",
    });
    chain.nextCodeError = new Error("RPC timeout");
    await expect(assertVerifiedStipendRfq(chain.publicClient(), RFQ_ADDR, { deployment: D })).rejects.toMatchObject({
      code: "rfq_unverified_contract",
      retryable: true,
    });

    chain.getterOwnerOverride = OUTSIDER.address;
    expect(await verifyStipendRfqDeployment(chain.publicClient(), RFQ_ADDR, { deployment: D })).toMatchObject({
      status: "invalid_deployment",
      reason: "getter_mismatch",
    });
    chain.getterOwnerOverride = undefined;

    // ABI-compatible untrusted local test double: exposes identical StipendRFQ getters, but different bytecode.
    chain.codeOverride = "0x6080604052600080fdfe";
    expect(await verifyStipendRfqDeployment(chain.publicClient(), RFQ_ADDR, { deployment: D })).toMatchObject({
      status: "unknown_implementation",
      label: "Unknown implementation",
    });

    const pc = chain.publicClient();
    const owner = createStipendRfqOwner({
      publicClient: pc,
      walletClient: chain.walletClient(OWNER),
      fhe: kms.client(OWNER.address),
      rfqAddress: RFQ_ADDR,
      deployment: D,
    });
    const operator = createStipendRfqOperator({
      publicClient: pc,
      walletClient: chain.walletClient(OPERATOR),
      rfqAddress: RFQ_ADDR,
      deployment: D,
    });
    const seller = createStipendRfqSeller({
      publicClient: pc,
      walletClient: chain.walletClient(SELLER_0),
      fhe: kms.client(SELLER_0.address),
      rfqAddress: RFQ_ADDR,
      deployment: D,
    });

    const sentBefore = chain.sent.length;
    await expect(owner.bindAllowance(1n)).rejects.toMatchObject({ code: "rfq_unverified_contract" });
    await expect(owner.setSellers([SELLER_0.address, SELLER_1.address], true)).rejects.toMatchObject({ code: "rfq_unverified_contract" });
    await expect(owner.setPolicy({ minQuotes: 2, operatorMaySecondPrice: false })).rejects.toMatchObject({ code: "rfq_unverified_contract" });
    await expect(owner.setOperator(OPERATOR.address)).rejects.toMatchObject({ code: "rfq_unverified_contract" });
    await expect(
      owner.openRfq({ sellers: [SELLER_0.address, SELLER_1.address], deadline: chain.now + 120, specHash: hashRfqSpec("test") }),
    ).rejects.toMatchObject({ code: "rfq_unverified_contract" });
    await expect(owner.settle(1n)).rejects.toMatchObject({ code: "rfq_unverified_contract" });
    await expect(owner.cancel(1n)).rejects.toMatchObject({ code: "rfq_unverified_contract" });
    await expect(owner.decryptSettledRfq(1n)).rejects.toMatchObject({ code: "rfq_unverified_contract" });
    await expect(owner.releaseOrder(orderRefOf("ord-1"), 1n)).rejects.toMatchObject({ code: "rfq_unverified_contract" });
    await expect(owner.recoverStrayBalance()).rejects.toMatchObject({ code: "rfq_unverified_contract" });
    await expect(
      operator.openRfq({ sellers: [SELLER_0.address, SELLER_1.address], deadline: chain.now + 120, specHash: hashRfqSpec("test") }),
    ).rejects.toMatchObject({ code: "rfq_unverified_contract" });
    await expect(operator.settle(1n)).rejects.toMatchObject({ code: "rfq_unverified_contract" });
    await expect(operator.cancel(1n)).rejects.toMatchObject({ code: "rfq_unverified_contract" });
    await expect(seller.submitQuote(1n, 1_000_000n)).rejects.toMatchObject({ code: "rfq_unverified_contract" });
    await expect(seller.decryptOwnQuote(1n)).rejects.toMatchObject({ code: "rfq_unverified_contract" });
    await expect(seller.verifyOwnPayout(1n)).rejects.toMatchObject({ code: "rfq_unverified_contract" });

    // Also verify RPC verification_unavailable specifically blocks sensitive writes with retryable: true.
    chain.codeOverride = undefined;
    chain.nextCodeError = new Error("RPC down");
    await expect(owner.setOperator(OPERATOR.address)).rejects.toMatchObject({ code: "rfq_unverified_contract", retryable: true });
    chain.nextCodeError = new Error("RPC down");
    await expect(seller.submitQuote(1n, 1_000_000n)).rejects.toMatchObject({ code: "rfq_unverified_contract", retryable: true });
    expect(chain.sent.length).toBe(sentBefore);
  });
});

describe("M-03: Allowance rebinding full active-RFQ scan, impact warnings, and pre-sign guards", () => {
  it("scans ALL RFQs beyond 20-item windows, classifies first_bind/rebind_new_id/rebind_same_id, and enforces pre-sign epoch & same-ID guards", async () => {
    const kms = new ContextKms();
    const chain = new MockRfqChain(kms);
    const pc = chain.publicClient();
    const owner = createStipendRfqOwner({
      publicClient: pc,
      walletClient: chain.walletClient(OWNER),
      fhe: kms.client(OWNER.address),
      rfqAddress: RFQ_ADDR,
      deployment: D,
    });

    // 1. First bind (allowanceId === 0n) with 0 RFQs
    chain.allowanceId = 0n;
    chain.bindingEpoch = 0n;
    const emptyScan = await scanActiveRfqsForRebind(pc, RFQ_ADDR);
    expect(emptyScan).toMatchObject({ totalRfqs: 0, scannedCount: 0, scanComplete: true, activeRfqs: [] });
    const firstImpact = assessAllowanceRebindImpact({
      currentAllowanceId: 0n,
      currentBindingEpoch: 0n,
      targetAllowanceId: 15n,
      activeRfqs: emptyScan.activeRfqs,
      scanComplete: emptyScan.scanComplete,
    });
    expect(firstImpact).toMatchObject({
      kind: "first_bind",
      requiresConfirmation: false,
      sameIdBlockedByDefault: false,
      affectedCount: 0,
    });

    // Bind allowance #15 -> bindingEpoch = 1
    await owner.bindAllowance(15n, { expectedBindingEpoch: 0n, rejectSameId: true });
    expect(chain.bindingEpoch).toBe(1n);

    // 2. Open 25 RFQs (exceeding any recent-20 list!); cancel #2..#24 so #1 (oldest!) and #25 (newest!) remain open.
    for (let i = 1; i <= 25; i++) {
      await owner.openRfq({
        sellers: [SELLER_0.address, SELLER_1.address],
        deadline: chain.now + 600,
        specHash: hashRfqSpec(`M-03 scan spec ${i}`),
      });
    }
    for (let i = 2; i <= 24; i++) {
      await owner.cancel(BigInt(i));
    }

    // Full scan MUST discover BOTH #1 (outside recent-20 window!) and #25 across batches!
    const fullScan = await scanActiveRfqsForRebind(pc, RFQ_ADDR, undefined, { batchSize: 10 });
    expect(fullScan.totalRfqs).toBe(25);
    expect(fullScan.scannedCount).toBe(25);
    expect(fullScan.scanComplete).toBe(true);
    expect(fullScan.activeRfqs.map((r) => r.rfqId)).toEqual([1n, 25n]);

    // 3. Rebind to new allowance #20 -> warns about BOTH #1 and #25 + previous allowance staying active!
    const rebindNew = assessAllowanceRebindImpact({
      currentAllowanceId: 15n,
      currentBindingEpoch: 1n,
      targetAllowanceId: 20n,
      activeRfqs: fullScan.activeRfqs,
      scanComplete: fullScan.scanComplete,
    });
    expect(rebindNew).toMatchObject({
      kind: "rebind_new_id",
      affectedCount: 2,
      nextBindingEpoch: 2n,
      sameIdBlockedByDefault: false,
      requiresConfirmation: true,
    });
    expect(rebindNew.consequences.join(" ")).toMatch(/stale/i);
    expect(rebindNew.consequences.join(" ")).toMatch(/cannot settle/i);
    expect(rebindNew.consequences.join(" ")).toMatch(/cancellation and recreation/i);
    expect(rebindNew.consequences.join(" ")).toMatch(/does NOT automatically revoke/i);

    // 4. Same-ID rebind (#15 -> #15): blocked by default in both assessment AND SDK pre-sign guard!
    const rebindSame = assessAllowanceRebindImpact({
      currentAllowanceId: 15n,
      currentBindingEpoch: 1n,
      targetAllowanceId: 15n,
      activeRfqs: fullScan.activeRfqs,
      scanComplete: fullScan.scanComplete,
    });
    expect(rebindSame).toMatchObject({
      kind: "rebind_same_id",
      sameIdBlockedByDefault: true,
      requiresConfirmation: true,
    });
    await expect(owner.bindAllowance(15n, { expectedBindingEpoch: 1n, rejectSameId: true })).rejects.toMatchObject({
      code: "rfq_stale_binding",
    });

    // 5. Stale expectedBindingEpoch guard rejects before signing if epoch shifted!
    await expect(owner.bindAllowance(20n, { expectedBindingEpoch: 99n, rejectSameId: true })).rejects.toMatchObject({
      code: "rfq_stale_binding",
    });

    // 6. Partial RPC failure during full scan MUST report scanComplete: false + failedIds AND still emit incomplete-scan warning even when affectedCount > 0!
    const curState = await getRfqContractState(pc, RFQ_ADDR);
    chain.nextReadError = new Error("RPC 429 on RFQ #1");
    const partialScan = await scanActiveRfqsForRebind(pc, RFQ_ADDR, curState, { batchSize: 10 });
    expect(partialScan.scanComplete).toBe(false);
    expect(partialScan.failedIds.length).toBeGreaterThan(0);
    expect(partialScan.activeRfqs.map((r) => r.rfqId)).toContain(25n);
    const partialImpact = assessAllowanceRebindImpact({
      currentAllowanceId: 15n,
      currentBindingEpoch: 1n,
      targetAllowanceId: 20n,
      activeRfqs: partialScan.activeRfqs,
      scanComplete: partialScan.scanComplete,
    });
    expect(partialImpact.consequences.join(" ")).toMatch(/did not complete/i);
    expect(partialImpact.consequences.join(" ")).toMatch(/cannot settle/i);

    // 7. Intentional confirmed same-ID rebind (`rejectSameId: false`) increments bindingEpoch and makes open RFQs stale!
    const sameIdRebound = await owner.bindAllowance(15n, { expectedBindingEpoch: 1n, rejectSameId: false });
    expect(sameIdRebound.bindingEpoch).toBe(2n);
    const rfq1AfterSame = await getRfqRecord(pc, RFQ_ADDR, 1n);
    expect(rfq1AfterSame.bindingCurrent).toBe(false);
    const life1 = assessRfqLifecycle(rfq1AfterSame, { nowSeconds: chain.now + 700 });
    expect(life1.phase).toBe("blocked_stale_binding");
    expect(life1.canSettle).toBe(false);
    expect(life1.canCancel).toBe(true);

    // 8. Execute confirmed rebind to #20 -> previous RFQs stay stale, and new scan shows 0 active on epoch 3!
    const rebound = await owner.bindAllowance(20n, { expectedBindingEpoch: 2n, rejectSameId: true });
    expect(rebound.bindingEpoch).toBe(3n);
    const postRebindScan = await scanActiveRfqsForRebind(pc, RFQ_ADDR);
    expect(postRebindScan.activeRfqs).toEqual([]);
  });
});
