import { isAddressEqual, parseEventLogs } from "viem";
import type { Address, Hex, PublicClient, WalletClient } from "viem";
import { deployment as defaultDeployment } from "./chain.js";
import type { StipendContext, StipendDeployment } from "./chain.js";
import {
  ConfigError,
  ContractRevertError,
  MerchantProtocolError,
  PaymentDeliveryError,
  PaymentRejectedError,
  TransactionError,
} from "./errors.js";
import type { DecryptOptions, FheClient } from "./fhe.js";
import { stipendAbi } from "./generated/abis.js";
import {
  ALLOWANCE_HEADER,
  PAYMENT_HEADER,
  assertPayable,
  encodePaymentHeader,
  invoicePrice,
  parseInvoice,
  withoutSecret,
} from "./invoice.js";
import type { Invoice, IssuedInvoice, PaymentProof } from "./invoice.js";
import { decryptAllowanceWith, getAllowance } from "./reader.js";
import type { AllowanceInfo, DecryptedAllowance } from "./reader.js";
import { accountOf, sendContract } from "./tx.js";
import type { Writer } from "./tx.js";

export interface StipendAgentOptions extends StipendContext {
  readonly publicClient: PublicClient;
  /** The agent's wallet (with account). It pays gas for `pay`. */
  readonly walletClient: WalletClient;
  /** FHE client bound to the agent's account. */
  readonly fhe: FheClient;
  /** The allowance this agent pays from. */
  readonly allowanceId: bigint;
  /** Default client-side price guard for {@link StipendAgent.pay} and {@link StipendAgent.fetchWithPay}. */
  readonly maxPrice?: bigint;
  /** Merchants this agent may pay (`payTo`). Strongly recommended when the agent fetches URLs it was told about: without
   *  it, a site can relay another merchant's invoice and make the agent pay that merchant. */
  readonly expectedPayTo?: Address | readonly Address[];
  /** `fetch` implementation. Default: global fetch. */
  readonly fetch?: typeof fetch;
}

export interface PaymentResult {
  readonly txHash: Hex;
  readonly blockNumber: bigint;
  readonly invoiceId: Hex;
  readonly payTo: Address;
  /** Assembled proof to present to the merchant. Contains the invoice secret: do not log it. Non-enumerable. */
  readonly proof: PaymentProof;
  /** Encrypted receipt. The agent can decrypt it with {@link StipendAgent.decryptReceipt}: 0 means refused. */
  readonly transferred: Hex;
  readonly paymentIndex: number;
  /** Milliseconds spent encrypting and in the transaction (submit to receipt). */
  readonly timings: { readonly encryptMs: number; readonly txMs: number };
}

/** Progress of {@link StipendAgent.pay}: encryption started, transaction broadcast (not yet mined). */
export type PayEvent =
  | { readonly type: "encrypting" }
  | { readonly type: "submitted"; readonly txHash: Hex; readonly encryptMs: number };

/** Progress of {@link StipendAgent.fetchWithPay}. Carries the invoice terms (the agent's own quote, WITHOUT the
 *  secret), never a decrypted value. Order: payment_required, encrypting, submitted, paid, then presenting (one per
 *  paid request), pending (merchant not ready yet), done. */
export type FetchWithPayEvent =
  | { readonly type: "payment_required"; readonly invoice: Invoice; readonly status: number }
  | PayEvent
  | { readonly type: "paid"; readonly payment: PaymentResult }
  | { readonly type: "presenting"; readonly attempt: number }
  | { readonly type: "pending"; readonly attempt: number; readonly reason?: string }
  | { readonly type: "done"; readonly status: number };

export interface PayOptions {
  /** Price guard for this call; can only tighten the agent's. */
  readonly maxPrice?: bigint;
  /** Merchants allowed for this call, checked in addition to the agent's `expectedPayTo`. */
  readonly expectedPayTo?: Address | readonly Address[];
  readonly onEvent?: (e: PayEvent) => void;
}

export interface FetchWithPayOptions {
  /** Client-side price guard (base units). Required here or in the agent options; when both are set the lower one
   *  applies (a per-call value can only tighten the agent's guard). */
  readonly maxPrice?: bigint;
  /** Merchants allowed for this call, checked in addition to the agent's `expectedPayTo`. */
  readonly expectedPayTo?: Address | readonly Address[];
  /** Resume a paid request whose delivery failed (`PaymentDeliveryError.proof`, or `PaymentRejectedError.proof` after
   *  `payment_pending` ran out): presents the proof without paying again. */
  readonly resume?: PaymentProof;
  /** How many times to re-send the proof while the merchant answers "payment_pending". Default 10. */
  readonly pendingRetries?: number;
  /** Delay between "payment_pending" retries when the merchant sends no Retry-After, in ms. Default 3 000. */
  readonly pendingDelayMs?: number;
  readonly onEvent?: (e: FetchWithPayEvent) => void;
}

export interface StipendAgent {
  readonly address: Address;
  readonly allowanceId: bigint;
  readonly deployment: StipendDeployment;
  /** Pays an invoice: checks it, encrypts the price, calls `Stipend.pay`. A refused payment still succeeds on chain
   *  (it moves 0); only decrypting the receipt tells. */
  pay(invoice: IssuedInvoice | unknown, options?: PayOptions): Promise<PaymentResult>;
  /** `fetch` with the x402-style loop: on 402, check the invoice against `maxPrice`, pay, retry with the proof. */
  fetchWithPay(input: string | URL, init?: RequestInit, options?: FetchWithPayOptions): Promise<Response>;
  /** Decrypts one of this agent's receipts (token context). */
  decryptReceipt(transferred: Hex, options?: DecryptOptions): Promise<bigint>;
  getAllowance(): Promise<AllowanceInfo>;
  /** Tries to decrypt the caps. The agent is NOT on their ACL, so this throws `NotEntitledError`; kept so demos and
   *  tests can show it. */
  decryptAllowance(options?: DecryptOptions): Promise<DecryptedAllowance>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** True when `responseUrl` has the origin of `requested`. An empty response URL (a synthetic Response, e.g. from a
 *  custom fetch) or a request URL that cannot be resolved is not treated as a mismatch; `Response.redirected` still is. */
function sameOrigin(responseUrl: string, requested: string | URL): boolean {
  if (!responseUrl) return true;
  let want: string;
  try {
    const base = (globalThis as { location?: { href?: string } }).location?.href;
    want = new URL(String(requested), base).origin;
  } catch {
    return true;
  }
  try {
    return new URL(responseUrl).origin === want;
  } catch {
    return false;
  }
}

/** The tighter of two optional guards. */
function tighter(a: bigint | undefined, b: bigint | undefined): bigint | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return a < b ? a : b;
}

/** Removes `invoice.secret` from a merchant response body before it is exposed on an error. */
function redact(body: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!body || typeof body.invoice !== "object" || body.invoice === null) return body;
  return { ...body, invoice: withoutSecret(body.invoice as Invoice) };
}

export function createStipendAgent(options: StipendAgentOptions): StipendAgent {
  const d = options.deployment ?? defaultDeployment;
  const { publicClient, walletClient, fhe, allowanceId } = options;
  const address = accountOf(walletClient).address;
  if (!isAddressEqual(address, fhe.account)) throw new ConfigError("fhe client is bound to another account");
  if (allowanceId <= 0n) throw new ConfigError("allowanceId must be positive");
  const doFetch = options.fetch ?? ((...a: Parameters<typeof fetch>) => globalThis.fetch(...a));
  const w: Writer = {
    publicClient,
    walletClient,
    ...(options.gasPrice !== undefined ? { gasPrice: options.gasPrice } : {}),
    ...(options.receiptTimeoutMs !== undefined ? { receiptTimeoutMs: options.receiptTimeoutMs } : {}),
  };

  async function pay(raw: IssuedInvoice | unknown, opts: PayOptions = {}): Promise<PaymentResult> {
    const invoice = parseInvoice(raw);
    const maxPrice = tighter(opts.maxPrice, options.maxPrice);
    const base = { deployment: d, allowanceId, ...(maxPrice !== undefined ? { maxPrice } : {}) };
    assertPayable(invoice, { ...base, ...(options.expectedPayTo !== undefined ? { expectedPayTo: options.expectedPayTo } : {}) });
    if (opts.expectedPayTo !== undefined) assertPayable(invoice, { ...base, expectedPayTo: opts.expectedPayTo });
    const emit = opts.onEvent ?? (() => {});
    const proofOf = (txHash: Hex): PaymentProof => ({ txHash, invoiceId: invoice.invoiceId, secret: invoice.secret });
    emit({ type: "encrypting" });
    const t0 = performance.now();
    const { handles, inputProof } = await fhe.encryptUint64([invoicePrice(invoice)], d.stipend);
    const t1 = performance.now();
    let r: Awaited<ReturnType<typeof sendContract>>;
    try {
      r = await sendContract(
        w,
        {
          address: d.stipend,
          abi: stipendAbi,
          functionName: "pay",
          args: [allowanceId, invoice.payTo, handles[0], inputProof, invoice.invoiceId],
        },
        "pay",
        { onSubmitted: (txHash) => emit({ type: "submitted", txHash, encryptMs: Math.round(t1 - t0) }) },
      );
    } catch (e) {
      // Broadcast, but the receipt could not be read: the payment may still be mined. Keep the proof on the error
      // (non-enumerable) so the caller can resume instead of paying twice.
      if (e instanceof TransactionError && e.txHash) Object.defineProperty(e, "proof", { value: proofOf(e.txHash), enumerable: false });
      throw e;
    }
    const t2 = performance.now();
    const ev = parseEventLogs({ abi: stipendAbi, eventName: "Payment", logs: r.receipt.logs }).find(
      (l) => isAddressEqual(l.address, d.stipend) && l.args.invoiceId.toLowerCase() === invoice.invoiceId,
    );
    if (!ev) throw new ContractRevertError("pay: no Payment event in the receipt", { txHash: r.hash });
    const result = {
      txHash: r.hash,
      blockNumber: r.receipt.blockNumber,
      invoiceId: invoice.invoiceId,
      payTo: invoice.payTo,
      transferred: ev.args.transferred,
      paymentIndex: Number(ev.args.paymentIndex),
      timings: { encryptMs: Math.round(t1 - t0), txMs: Math.round(t2 - t1) },
    } as PaymentResult;
    Object.defineProperty(result, "proof", { value: proofOf(r.hash), enumerable: false });
    return result;
  }

  async function readJson(res: Response): Promise<Record<string, unknown> | undefined> {
    try {
      const v = (await res.json()) as unknown;
      return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  }

  function withHeaders(init: RequestInit | undefined, extra: Record<string, string>): RequestInit {
    const h = new Headers(init?.headers);
    for (const [k, v] of Object.entries(extra)) h.set(k, v);
    return { ...init, headers: h };
  }

  async function fetchWithPay(input: string | URL, init?: RequestInit, opts: FetchWithPayOptions = {}): Promise<Response> {
    const maxPrice = tighter(opts.maxPrice, options.maxPrice);
    if (maxPrice === undefined) throw new ConfigError("fetchWithPay needs a maxPrice (client-side price guard)");
    const emit = opts.onEvent ?? (() => {});

    let proof: PaymentProof;
    if (opts.resume) {
      proof = opts.resume;
    } else {
      const first = await doFetch(input, withHeaders(init, { [ALLOWANCE_HEADER]: allowanceId.toString() }));
      if (first.status !== 402) {
        emit({ type: "done", status: first.status });
        return first;
      }
      // The unpaid request may follow redirects (the caller's choice), but a 402 that comes back from somewhere else
      // than the URL asked for is not paid: the payment would buy a resource at an origin the caller never named.
      if (first.redirected || !sameOrigin(first.url, input)) {
        throw new MerchantProtocolError("402 came from a redirect: not paying an invoice from a URL other than the one requested");
      }
      const body = await readJson(first);
      if (!body?.invoice) throw new MerchantProtocolError("402 without an invoice");
      const invoice = parseInvoice(body.invoice);
      emit({ type: "payment_required", invoice: withoutSecret(invoice), status: first.status });

      // Price guard and invoice checks happen in pay(), before anything is encrypted or sent.
      const payment = await pay(invoice, {
        maxPrice,
        ...(opts.expectedPayTo !== undefined ? { expectedPayTo: opts.expectedPayTo } : {}),
        onEvent: emit,
      });
      emit({ type: "paid", payment });
      proof = payment.proof;
    }
    // A request that carries the proof never follows a redirect: the proof (with the invoice secret) must reach the
    // URL it was paid for and nothing else, whatever the caller's `redirect` option.
    const paidInit: RequestInit = {
      ...withHeaders(init, {
        [ALLOWANCE_HEADER]: allowanceId.toString(),
        [PAYMENT_HEADER]: encodePaymentHeader(proof),
      }),
      redirect: "error",
    };

    // From here the payment is made: never lose its proof.
    const retries = opts.pendingRetries ?? 10;
    for (let attempt = 0; ; attempt++) {
      let res: Response;
      let b: Record<string, unknown> | undefined;
      emit({ type: "presenting", attempt });
      try {
        res = await doFetch(input, paidInit);
      } catch (e) {
        throw new PaymentDeliveryError(proof.txHash, proof, e);
      }
      // Rate limited (429) or refused by a firewall in front of the merchant (403): the payment is made and the proof
      // never reached the merchant's check. Keep it resumable instead of returning a response that would lose it.
      if (res.status === 429 || res.status === 403) {
        throw new PaymentDeliveryError(proof.txHash, proof, new Error(`the paid request was refused with HTTP ${res.status} (rate limit or firewall)`), {
          status: res.status,
        });
      }
      try {
        if (res.status !== 402) {
          emit({ type: "done", status: res.status });
          return res;
        }
        b = await readJson(res);
      } catch (e) {
        throw new PaymentDeliveryError(proof.txHash, proof, e);
      }
      const reason = typeof b?.reason === "string" ? b.reason : undefined;
      const pending = b?.error === "payment_pending";
      if (pending && attempt < retries) {
        emit({ type: "pending", attempt: attempt + 1, ...(reason ? { reason } : {}) });
        const ra = Number(res.headers.get("retry-after"));
        await sleep(Number.isFinite(ra) && ra > 0 ? Math.min(ra, 30) * 1000 : (opts.pendingDelayMs ?? 3000));
        continue;
      }
      throw new PaymentRejectedError({
        status: res.status,
        ...(reason ? { reason } : {}),
        txHash: proof.txHash,
        body: redact(b),
        ...(pending ? { proof } : {}),
      });
    }
  }

  return {
    address,
    allowanceId,
    deployment: d,
    pay,
    fetchWithPay,
    async decryptReceipt(transferred, o) {
      const [v] = await fhe.decryptUint64([{ handle: transferred, contractAddress: d.token }], o);
      return v!;
    },
    getAllowance: () => getAllowance(publicClient, d, allowanceId),
    decryptAllowance: (o) => decryptAllowanceWith(fhe, publicClient, d, allowanceId, o),
  };
}

