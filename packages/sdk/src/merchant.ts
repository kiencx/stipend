import { TransactionReceiptNotFoundError, isAddressEqual, parseEventLogs } from "viem";
import type { Address, Hex, PublicClient, TransactionReceipt } from "viem";
import { deployment as defaultDeployment } from "./chain.js";
import type { StipendDeployment } from "./chain.js";
import { ConfigError, StipendError, VerificationError } from "./errors.js";
import type { DecryptOptions, FheClient } from "./fhe.js";
import { stipendAbi } from "./generated/abis.js";
import {
  ALLOWANCE_HEADER,
  PAYMENT_HEADER,
  STIPEND_SCHEME,
  decodePaymentHeader,
  invoiceIdOf,
  newInvoiceSecret,
  secretMatches,
} from "./invoice.js";
import { createSignedInvoiceCodec } from "./signed-invoice.js";
import type { SignedInvoiceContext } from "./signed-invoice.js";
import type { Invoice, IssuedInvoice, PaymentProof, PaymentRequiredBody } from "./invoice.js";
import { MemoryInvoiceStore } from "./store.js";
import type { InvoiceRecord, InvoiceStore } from "./store.js";

export interface StipendMerchantOptions {
  readonly publicClient: PublicClient;
  /** FHE client bound to the merchant's account: it decrypts receipts. The merchant never sends a transaction. */
  readonly fhe: FheClient;
  /** Address payments must go to. Default: the FHE client's account. Must be able to decrypt receipts, so it must be
   *  that account. */
  readonly payTo?: Address;
  readonly deployment?: StipendDeployment;
  /** Default: in memory. Use `FileInvoiceStore` from `@stipend-protocol/sdk/node` to survive restarts. */
  readonly store?: InvoiceStore;
  /** Invoice lifetime in seconds. Default 300. */
  readonly invoiceTtlSeconds?: number;
  /**
   * When a payment counts as final. Default `"finalized"`: the payment block must be at or below the RPC's
   * `finalized` block (BSC fast finality; it lags the head by a few blocks on chain 97). If the RPC does not support
   * the `finalized` tag, or with `{ confirmations }`, the payment block must have that many blocks on top of it
   * (itself included). In both cases the receipt is fetched again afterwards and must still be in the same canonical
   * block.
   */
  readonly finality?: "finalized" | { readonly confirmations: number };
  /** In `"finalized"` mode, the payment block must ALSO have at least this many blocks on top of it (itself
   *  included). Some RPCs answer `finalized` with a block at or even past their own head (load-balanced backends);
   *  the floor keeps a minimum depth whatever they answer. Default 3. */
  readonly minConfirmations?: number;
  /** Confirmations used when the RPC has no `finalized` tag. Default 15. */
  readonly fallbackConfirmations?: number;
  /** When a `finalized` query fails, the confirmation rule is used and `finalized` is asked again after this long, in
   *  ms (an RPC behind a load balancer can fail once and work afterwards). Default 60 000. */
  readonly finalizedReprobeMs?: number;
  /**
   * Stateless invoices for serverless or multi-instance deployments: no invoice store at all. Each invoice secret
   * carries its price, expiry and allowance binding under an HMAC with `key` (see `signed-invoice.ts`). Verification
   * re-checks the payment on chain at every presentation. Single delivery is NOT enforced: ANYONE holding a valid
   * proof (the buyer, or whoever the buyer shares it with) can present it again until `redeliverySeconds` after the
   * invoice expired (default 600) and is answered again. Make the delivered response a pure function of the
   * `VerifiedPayment` (invoice, txHash, block) so a re-presentation returns the same goods, and use a shared store for
   * goods that must be delivered once. `verifyPayment` is unavailable in this mode (use `verifyProof` or a gate).
   */
  readonly signedInvoices?: { readonly key: Hex | Uint8Array; readonly redeliverySeconds?: number };
  /** How long to wait for finality, in ms. Default 30 000. */
  readonly confirmationTimeoutMs?: number;
  /** How long to wait for an unknown transaction to appear, in ms. Default 5 000 (the agent presents its proof only
   *  after its receipt, so a longer wait only helps someone holding a connection open). */
  readonly receiptWaitMs?: number;
  /** Settled or open records are pruned this long after their invoice expired, in seconds. Default 600. */
  readonly retentionSeconds?: number;
  /** Decryption retry budget, in ms. Default 60 000. */
  readonly decryptTimeoutMs?: number;
  /** Poll interval while waiting, in ms. Default 1 500. */
  readonly pollIntervalMs?: number;
}

export interface CreateInvoiceOptions {
  /** Bind the invoice to this allowance (the request named it). */
  readonly allowanceId?: bigint | string;
  readonly resource?: string;
  readonly description?: string;
  readonly ttlSeconds?: number;
}

export interface VerifiedPayment {
  /** Terms of the paid invoice (no secret). */
  readonly invoice: Invoice;
  readonly allowanceId: bigint;
  readonly txHash: Hex;
  readonly blockNumber: bigint;
  /** Timestamp of the payment block (unix seconds). Stable across presentations, unlike `confirmations`. */
  readonly blockTimestamp: bigint;
  readonly confirmations: bigint;
  /** How finality was established. */
  readonly finality: "finalized" | "confirmations";
  /** Decrypted amount received. The merchant's own data: show it if you want, the SDK never logs or stores it. */
  readonly amount: bigint;
}

export interface VerifyOptions {
  /** Wait for the receipt and finality instead of failing with a retryable error. Default true. */
  readonly wait?: boolean;
  /** The resource being bought; must match the invoice's. */
  readonly resource?: string;
  /** The minimum price for that resource; the invoice's price must be at least this. */
  readonly minPrice?: bigint;
  readonly decrypt?: DecryptOptions;
}

/** Framework-agnostic request: a WHATWG `Request` works, and so does `{ url, headers }` from Node's `http`. */
export interface GateRequest {
  readonly url: string;
  readonly headers: Headers | Record<string, string | readonly string[] | undefined>;
}

export type GateResult =
  | { readonly paid: true; readonly payment: VerifiedPayment }
  | {
      readonly paid: false;
      readonly status: number;
      readonly headers: Record<string, string>;
      readonly body: PaymentRequiredBody | { readonly error: string; readonly message: string };
    };

export interface PaymentGate {
  /** Decide: paid (deliver) or the 402/400 response to send. */
  check(request: GateRequest): Promise<GateResult>;
  /** WHATWG `Request` -> `Response` (Next.js route handlers, Hono, Bun, Deno, workers). Calls `handler` only when
   *  paid. */
  handle(request: Request, handler: (payment: VerifiedPayment) => Response | Promise<Response>): Promise<Response>;
  /** Node `http`: writes the 402/400 response and returns undefined, or returns the payment for the caller to answer. */
  node(req: NodeLikeRequest, res: NodeLikeResponse): Promise<VerifiedPayment | undefined>;
}

/** The parts of `http.IncomingMessage` the gate reads. */
export interface NodeLikeRequest {
  readonly url?: string | undefined;
  readonly headers: Record<string, string | string[] | undefined>;
}
/** The parts of `http.ServerResponse` the gate writes. */
export interface NodeLikeResponse {
  statusCode: number;
  setHeader(name: string, value: string): unknown;
  end(body?: string): unknown;
}

export interface StipendMerchant {
  readonly payTo: Address;
  readonly deployment: StipendDeployment;
  /** True with `signedInvoices`: no invoice store is used (`store` stays empty). */
  readonly stateless: boolean;
  readonly store: InvoiceStore;
  /** Issues and stores a single-use invoice. `price` in token base units. The returned invoice carries the secret:
   *  send it ONLY to the requester. */
  createInvoice(price: bigint, options?: CreateInvoiceOptions): Promise<IssuedInvoice>;
  /** Verifies a presented proof: checks the secret first (no store access without it), then the payment. With
   *  `signedInvoices`, `options.resource` must be the resource the invoice was issued for. */
  verifyProof(proof: PaymentProof, options?: VerifyOptions): Promise<VerifiedPayment>;
  /**
   * Verifies a payment for an invoice and settles it. TRUSTS ITS CALLER: `{ txHash, invoiceId }` are public once the
   * payment is broadcast, so only call this for a presenter you authenticated (use {@link verifyProof} for HTTP).
   * Throws {@link VerificationError}.
   */
  verifyPayment(txHash: Hex, invoiceId: Hex, options?: VerifyOptions): Promise<VerifiedPayment>;
  /** Deletes records whose invoice expired more than `retentionSeconds` ago. Also runs at most once a minute from
   *  `createInvoice`. */
  prune(): Promise<number>;
  /** A payment gate for one priced resource. */
  requirePayment(options: { price: bigint; resource?: string; description?: string }): PaymentGate;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MAX_UINT64 = 0xffff_ffff_ffff_ffffn;
const MAX_UINT32 = 0xffff_ffffn;

/** Store hooks of one verification (stored mode). Stateless verification has none. */
interface Settlement {
  /** Claims the invoice for this payment; false when someone else holds or settled it. */
  claim(allowanceId: bigint, txHash: Hex): Promise<boolean>;
  reopen(): Promise<unknown>;
  settle(state: "paid" | "refused"): Promise<unknown>;
}

function headerOf(h: GateRequest["headers"], name: string): string | undefined {
  if (typeof (h as Headers).get === "function") return (h as Headers).get(name) ?? undefined;
  const rec = h as Record<string, string | readonly string[] | undefined>;
  const v = rec[name] ?? rec[name.toLowerCase()] ?? Object.entries(rec).find(([k]) => k.toLowerCase() === name)?.[1];
  return Array.isArray(v) ? v[0] : (v as string | undefined);
}

function pathOf(url: string): string {
  try {
    return new URL(url, "http://localhost").pathname;
  } catch {
    return url;
  }
}

type PaymentEvent = {
  args: { id: bigint; merchant: Address; invoiceId: Hex; transferred: Hex; paymentIndex: number };
  address: Address;
};

export function createStipendMerchant(options: StipendMerchantOptions): StipendMerchant {
  const d = options.deployment ?? defaultDeployment;
  const { publicClient, fhe } = options;
  const payTo = options.payTo ?? fhe.account;
  if (!isAddressEqual(payTo, fhe.account)) {
    throw new ConfigError("payTo must be the FHE client's account: only the recipient can decrypt the receipt");
  }
  if (options.signedInvoices && options.store) throw new ConfigError("signedInvoices and store are exclusive");
  const store = options.store ?? new MemoryInvoiceStore();
  const codec = options.signedInvoices ? createSignedInvoiceCodec(options.signedInvoices.key) : undefined;
  const redelivery = options.signedInvoices?.redeliverySeconds ?? 600;
  const ttl = options.invoiceTtlSeconds ?? 300;
  const finality = options.finality ?? "finalized";
  const fallbackConf = BigInt(options.fallbackConfirmations ?? 15);
  const floorConf = BigInt(options.minConfirmations ?? 3);
  const reprobeMs = options.finalizedReprobeMs ?? 60_000;
  const finalityWaitMs = options.confirmationTimeoutMs ?? 30_000;
  const receiptWaitMs = options.receiptWaitMs ?? 5_000;
  const retention = options.retentionSeconds ?? 600;
  const poll = options.pollIntervalMs ?? 1_500;
  if (floorConf < 1n) throw new ConfigError("minConfirmations must be at least 1");
  let chainChecked = false;
  /** `finalized` is not queried before this time (ms); Infinity when the merchant uses a fixed depth. */
  let finalizedOffUntil = finality === "finalized" ? 0 : Number.POSITIVE_INFINITY;
  let lastPrune = 0;

  const prune = () => store.prune(Math.floor(Date.now() / 1000), retention);
  const contextFor = (resource: string | undefined): SignedInvoiceContext => ({
    chainId: d.chainId,
    stipend: d.stipend,
    token: d.token,
    payTo,
    resource: resource ?? "",
  });

  async function createInvoice(price: bigint, o: CreateInvoiceOptions = {}): Promise<IssuedInvoice> {
    if (price <= 0n || price > MAX_UINT64) throw new ConfigError("price must be in (0, 2^64)");
    const allowanceId = o.allowanceId === undefined ? undefined : BigInt(o.allowanceId);
    if (allowanceId !== undefined && allowanceId <= 0n) throw new ConfigError("allowanceId must be positive");
    const expiresAt = Math.floor(Date.now() / 1000) + (o.ttlSeconds ?? ttl);
    let secret: Hex;
    let invoiceId: Hex;
    if (codec) {
      secret = await codec.issue({ price, expiresAt, allowanceId }, contextFor(o.resource));
      invoiceId = invoiceIdOf(secret);
    } else {
      if (Date.now() - lastPrune > 60_000) {
        lastPrune = Date.now();
        await prune();
      }
      ({ secret, invoiceId } = newInvoiceSecret());
    }
    const terms: Invoice = {
      scheme: STIPEND_SCHEME,
      chainId: d.chainId,
      stipend: d.stipend,
      token: d.token,
      payTo,
      invoiceId,
      price: price.toString(),
      expiresAt,
      ...(allowanceId !== undefined ? { allowanceId: allowanceId.toString() } : {}),
      ...(o.resource !== undefined ? { resource: o.resource } : {}),
      ...(o.description !== undefined ? { description: o.description } : {}),
    };
    if (!codec) {
      const now = Date.now();
      await store.put({
        invoice: terms,
        state: "open",
        ...(terms.allowanceId ? { allowanceId: terms.allowanceId } : {}),
        createdAt: now,
        updatedAt: now,
      });
    }
    return { ...terms, secret };
  }

  async function receiptOf(txHash: Hex, waitMs: number): Promise<TransactionReceipt> {
    const deadline = Date.now() + waitMs;
    for (;;) {
      try {
        return await publicClient.getTransactionReceipt({ hash: txHash });
      } catch (e) {
        if (!(e instanceof TransactionReceiptNotFoundError) && (e as Error)?.name !== "TransactionReceiptNotFoundError") throw e;
        if (Date.now() + poll > deadline) {
          throw new VerificationError("payment_not_found", "transaction not found or not mined yet", { cause: e });
        }
        await sleep(poll);
      }
    }
  }

  /** Waits until `blockNumber` is final. Returns the confirmations at that point and how finality was decided. */
  /**
   * Waits until `blockNumber` is final. Returns the confirmations at that point and how finality was decided.
   * - `finalized` mode: the block must be at or below the RPC's `finalized` block AND have `minConfirmations`.
   * - When `finalized` cannot be read (unsupported tag, transient error), the depth rule (`fallbackConfirmations`)
   *   applies until `finalizedReprobeMs` has passed; then `finalized` is asked again.
   * - `{ confirmations }` mode: the depth rule only.
   */
  async function waitFinal(blockNumber: bigint, wait: boolean): Promise<{ confirmations: bigint; mode: "finalized" | "confirmations" }> {
    const deadline = Date.now() + (wait ? finalityWaitMs : 0);
    const depth = typeof finality === "object" ? BigInt(finality.confirmations) : fallbackConf;
    for (;;) {
      const head = await publicClient.getBlockNumber({ cacheTime: 0 });
      const confirmations = head >= blockNumber ? head - blockNumber + 1n : 0n;
      let depthRule = Date.now() < finalizedOffUntil;
      if (!depthRule) {
        try {
          const f = await publicClient.getBlock({ blockTag: "finalized" });
          if (f.number !== null && f.number >= blockNumber && confirmations >= floorConf) return { confirmations, mode: "finalized" };
        } catch {
          finalizedOffUntil = Date.now() + reprobeMs;
          depthRule = true;
        }
      }
      if (depthRule && confirmations >= depth) return { confirmations, mode: "confirmations" };
      if (Date.now() + poll > deadline) throw new VerificationError("payment_unconfirmed", "payment is not final yet");
      await sleep(poll);
    }
  }

  /** The Payment event of `receipt` that pays this invoice, or the reason none does. */
  function matchEvent(receipt: TransactionReceipt, bound: string | undefined, id: Hex): PaymentEvent {
    const payments = parseEventLogs({ abi: stipendAbi, eventName: "Payment", logs: receipt.logs }) as unknown as PaymentEvent[];
    const fromStipend = payments.filter((l) => isAddressEqual(l.address, d.stipend));
    if (fromStipend.length === 0) {
      if (payments.length > 0) throw new VerificationError("wrong_contract", "Payment event comes from another contract");
      throw new VerificationError("no_payment_event", "transaction has no Stipend Payment event");
    }
    const forInvoice = fromStipend.filter((l) => l.args.invoiceId.toLowerCase() === id);
    if (forInvoice.length === 0) throw new VerificationError("wrong_invoice", "payment is for another invoice");
    const toUs = forInvoice.filter((l) => isAddressEqual(l.args.merchant, payTo));
    if (toUs.length === 0) throw new VerificationError("wrong_merchant", "payment went to another merchant");
    const ev = bound === undefined ? toUs[0] : toUs.find((l) => l.args.id.toString() === bound);
    if (!ev) throw new VerificationError("wrong_allowance", "payment comes from another allowance than the invoice's");
    if (bound === undefined && toUs.length > 1) {
      throw new VerificationError("wrong_allowance", "several allowances paid this invoice in one transaction");
    }
    return ev;
  }

  /** The verification shared by stored and stateless invoices. `bound` is the allowance the invoice was issued for. */
  async function verifyAgainst(
    txHash: Hex,
    id: Hex,
    invoice: Invoice,
    bound: string | undefined,
    o: VerifyOptions,
    settlement: Settlement | undefined,
  ): Promise<VerifiedPayment> {
    const wait = o.wait ?? true;
    if (o.resource !== undefined && invoice.resource !== o.resource) {
      throw new VerificationError("resource_mismatch", "invoice was issued for another resource");
    }
    if (o.minPrice !== undefined && BigInt(invoice.price) < o.minPrice) {
      throw new VerificationError("resource_mismatch", "invoice price is below this resource's price");
    }

    if (!chainChecked) {
      const chainId = await publicClient.getChainId();
      if (chainId !== invoice.chainId || chainId !== d.chainId) throw new VerificationError("wrong_chain", "RPC is on another chain");
      chainChecked = true;
    }

    // Cheap rejections first, on the receipt as first seen.
    const first = await receiptOf(txHash, wait ? receiptWaitMs : 0);
    if (first.status !== "success") throw new VerificationError("payment_reverted", "payment transaction reverted");
    matchEvent(first, bound, id);

    // Finality, then re-read inclusion: the receipt must still exist, in the same block, and that block must be the
    // canonical one at its height. Everything below uses the re-read receipt.
    const fin = await waitFinal(first.blockNumber, wait);
    let receipt: TransactionReceipt;
    try {
      receipt = await publicClient.getTransactionReceipt({ hash: txHash });
    } catch (e) {
      throw new VerificationError("payment_reorged", "payment disappeared while waiting for finality", { cause: e });
    }
    if (receipt.blockHash !== first.blockHash || receipt.status !== "success") {
      throw new VerificationError("payment_reorged", "payment moved to another block while waiting for finality");
    }
    const block = await publicClient.getBlock({ blockNumber: receipt.blockNumber });
    if (block.hash !== receipt.blockHash) throw new VerificationError("payment_reorged", "payment block is not canonical");
    const ev = matchEvent(receipt, bound, id);
    if (block.timestamp > BigInt(invoice.expiresAt)) throw new VerificationError("paid_after_expiry", "payment mined after the invoice expired");

    // Claim (stored invoices): from here on only this request can settle the invoice.
    const allowanceId = ev.args.id;
    if (settlement && !(await settlement.claim(allowanceId, txHash))) {
      throw new VerificationError("invoice_used", "invoice already settled or being verified");
    }

    let amount: bigint;
    try {
      [amount] = (await fhe.decryptUint64(
        [{ handle: ev.args.transferred, contractAddress: d.token }],
        { timeoutMs: options.decryptTimeoutMs ?? 60_000, ...o.decrypt },
      )) as [bigint];
    } catch (e) {
      await settlement?.reopen();
      if (e instanceof StipendError && e.code === "not_entitled") {
        throw new VerificationError("wrong_merchant", "this merchant cannot decrypt the receipt", { cause: e });
      }
      throw new VerificationError("decryption_failed", "could not decrypt the receipt yet", { cause: e });
    }
    if (amount === 0n) {
      await settlement?.settle("refused");
      throw new VerificationError("payment_refused", "payment moved 0 (refused by a cap or the owner's balance)");
    }
    if (amount < BigInt(invoice.price)) {
      await settlement?.settle("refused");
      throw new VerificationError("underpaid", "payment is less than the price");
    }
    await settlement?.settle("paid");
    return {
      invoice,
      allowanceId,
      txHash,
      blockNumber: receipt.blockNumber,
      blockTimestamp: block.timestamp,
      confirmations: fin.confirmations,
      finality: fin.mode,
      amount,
    };
  }

  async function verifyPayment(txHash: Hex, invoiceId: Hex, o: VerifyOptions = {}): Promise<VerifiedPayment> {
    if (codec) throw new ConfigError("a merchant with signedInvoices verifies proofs only: use verifyProof or a gate");
    const id = invoiceId.toLowerCase() as Hex;
    const rec = await store.get(id);
    if (!rec) throw new VerificationError("invoice_not_found", "unknown invoice");
    if (rec.state === "paid" || rec.state === "refused") throw new VerificationError("invoice_used", "invoice already settled");
    if (rec.state === "verifying") throw new VerificationError("invoice_busy", "invoice is being verified by another request");
    return verifyAgainst(txHash, id, rec.invoice, rec.allowanceId, o, {
      claim: async (allowanceId, tx) =>
        (await store.transition(id, ["open"], "verifying", { paidByAllowanceId: allowanceId.toString(), txHash: tx })) !== undefined,
      reopen: () => store.transition(id, ["verifying"], "open", { paidByAllowanceId: undefined, txHash: undefined }),
      settle: (state) => store.transition(id, ["verifying"], state),
    });
  }

  /** Terms of a signed invoice presented with a valid secret, or undefined when the tag does not verify. */
  async function openSigned(proof: PaymentProof, resource: string | undefined): Promise<Invoice | undefined> {
    const t = await codec!.open(proof.secret, contextFor(resource));
    if (!t) return undefined;
    return {
      scheme: STIPEND_SCHEME,
      chainId: d.chainId,
      stipend: d.stipend,
      token: d.token,
      payTo,
      invoiceId: proof.invoiceId.toLowerCase() as Hex,
      price: t.price.toString(),
      expiresAt: t.expiresAt,
      ...(t.allowanceId !== undefined ? { allowanceId: t.allowanceId.toString() } : {}),
      ...(resource !== undefined ? { resource } : {}),
    };
  }

  async function verifyProof(proof: PaymentProof, o: VerifyOptions = {}): Promise<VerifiedPayment> {
    if (!secretMatches(proof)) throw new VerificationError("invalid_payment_proof", "the proof does not hold the invoice secret");
    if (!codec) return verifyPayment(proof.txHash, proof.invoiceId, o);
    const invoice = await openSigned(proof, o.resource);
    if (!invoice) throw new VerificationError("invalid_payment_proof", "the invoice was not issued by this merchant for this resource");
    if (Math.floor(Date.now() / 1000) > invoice.expiresAt + redelivery) {
      throw new VerificationError("invoice_expired", "invoice expired; its payment can no longer be presented");
    }
    return verifyAgainst(proof.txHash, invoice.invoiceId, invoice, invoice.allowanceId, o, undefined);
  }

  function requirePayment(g: { price: bigint; resource?: string; description?: string }): PaymentGate {
    if (g.price <= 0n || g.price > MAX_UINT64) throw new ConfigError("price must be in (0, 2^64)");

    async function newInvoiceFor(req: GateRequest): Promise<IssuedInvoice> {
      const declared = headerOf(req.headers, ALLOWANCE_HEADER);
      let allowanceId = declared && /^[1-9][0-9]{0,30}$/.test(declared) ? BigInt(declared) : undefined;
      // A signed invoice binds at most a uint32 allowance id; a larger one is issued unbound.
      if (codec && allowanceId !== undefined && allowanceId > MAX_UINT32) allowanceId = undefined;
      return createInvoice(g.price, {
        resource: g.resource ?? pathOf(req.url),
        ...(g.description !== undefined ? { description: g.description } : {}),
        ...(allowanceId !== undefined ? { allowanceId } : {}),
      });
    }

    async function check(req: GateRequest): Promise<GateResult> {
      const resource = g.resource ?? pathOf(req.url);
      const raw = headerOf(req.headers, PAYMENT_HEADER);
      if (raw === undefined) {
        const invoice = await newInvoiceFor(req);
        return { paid: false, status: 402, headers: {}, body: { error: "payment_required", invoice } };
      }
      const proof = decodePaymentHeader(raw);
      if (!proof) {
        return {
          paid: false,
          status: 400,
          headers: {},
          body: { error: "bad_payment_header", message: "X-PAYMENT must be JSON {txHash, invoiceId, secret}" },
        };
      }
      // Without the secret: a plain fresh invoice, decided before any store access, so it reveals nothing about
      // whether that invoice exists, its price or its state, and changes nothing.
      if (!secretMatches(proof)) {
        const invoice = await newInvoiceFor(req);
        return { paid: false, status: 402, headers: {}, body: { error: "payment_required", reason: "invalid_payment_proof", invoice } };
      }
      try {
        const payment = await verifyProof(proof, { resource, minPrice: g.price });
        return { paid: true, payment };
      } catch (e) {
        if (!(e instanceof VerificationError)) throw e;
        if (e.retryable) {
          const terms = codec ? await openSigned(proof, resource) : (await store.get(proof.invoiceId))?.invoice;
          if (terms) {
            return {
              paid: false,
              status: 402,
              headers: { "retry-after": "3" },
              // The presenter holds the secret, so echoing the terms back reveals nothing new.
              body: { error: "payment_pending", reason: e.code, message: e.message, invoice: { ...terms, secret: proof.secret } },
            };
          }
        }
        const invoice = await newInvoiceFor(req);
        return { paid: false, status: 402, headers: {}, body: { error: "payment_required", reason: e.code, message: e.message, invoice } };
      }
    }

    return {
      check,
      async handle(request, handler) {
        const r = await check({ url: request.url, headers: request.headers });
        if (r.paid) return handler(r.payment);
        return new Response(JSON.stringify(r.body), {
          status: r.status,
          headers: { "content-type": "application/json", "cache-control": "no-store", ...r.headers },
        });
      },
      async node(req, res) {
        const r = await check({ url: req.url ?? "/", headers: req.headers });
        if (r.paid) return r.payment;
        res.statusCode = r.status;
        res.setHeader("content-type", "application/json");
        res.setHeader("cache-control", "no-store");
        for (const [k, v] of Object.entries(r.headers)) res.setHeader(k, v);
        res.end(JSON.stringify(r.body));
        return undefined;
      },
    };
  }

  return { payTo, deployment: d, stateless: codec !== undefined, store, createInvoice, verifyProof, verifyPayment, prune, requirePayment };
}

export type { InvoiceRecord };
