// The demo merchant behind /api/merchant/*. Server only: the merchant key never leaves this process.
//
// Invoices are STATELESS (signed into the invoice secret, see packages/sdk/src/signed-invoice.ts), so the API is
// correct on serverless platforms with many short-lived instances and no shared database:
// - an observer without the secret gets nothing (the secret is checked before anything else);
// - two different proofs cannot redeem one payment (a proof is txHash + invoiceId + the keccak preimage of invoiceId);
// - ANYONE holding a valid proof (the buyer, or whoever it shares the proof with) can present it again until 10 min
//   after the invoice expired and gets the SAME response again: `deliver` is a pure function of the verified payment
//   (invoice id, tx, block), never of the clock. Every presentation re-verifies the payment on chain; the receipt's
//   decrypted amount is cached (handle -> amount, see `cachedFhe`: this process, then the shared data cache), so a
//   replay does not decrypt again, and the ledger on /merchant finds the amount without a relayer call.
import "server-only";
import { createHmac } from "node:crypto";
import { createPublicClient, createWalletClient, isHex } from "viem";
import type { Hex, PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { bscTestnet, createStipendMerchant, deployment, toBaseUnits } from "@stipend-protocol/sdk";
import type { FheClient, PaymentGate, StipendMerchant, VerifiedPayment } from "@stipend-protocol/sdk";
import { RPC_URL } from "../endpoints";
import { chainTransport, logsTransport } from "../transport";
import { ITEM } from "../leak-lab/rules";
import { PRODUCTS } from "../products";
import type { ProductSlug } from "../products";
import { CacheMiss, cachedForever } from "./persist";

export class MerchantUnavailableError extends Error {}

interface MerchantRuntime {
  merchant: StipendMerchant;
  fhe: FheClient;
  publicClient: PublicClient;
  /** eth_getLogs scans (primary RPC, then the logs fallback). */
  logsClient: PublicClient;
  gates: Map<ProductSlug, PaymentGate>;
  /** Leak Lab's item. Its minimum price is the list price; the seller bot issues invoices at its own quote. */
  labGate: PaymentGate;
}

function merchantKey(): Hex {
  const key = process.env.MERCHANT_PRIVATE_KEY || process.env.SPIKE_MERCHANT_PRIVATE_KEY;
  if (!key || !isHex(key) || key.length !== 66) throw new MerchantUnavailableError("MERCHANT_PRIVATE_KEY is not configured");
  return key;
}

/** MERCHANT_INVOICE_KEY (32+ bytes hex) if set; else derived from the merchant key with HMAC-SHA256 under a fixed
 *  label (a PRF of a 32-byte secret: independent of the signing use of the key). */
function invoiceKey(merchantPrivateKey: Hex): Hex {
  const explicit = process.env.MERCHANT_INVOICE_KEY;
  if (explicit) {
    if (!isHex(explicit) || explicit.length < 66) throw new MerchantUnavailableError("MERCHANT_INVOICE_KEY must be 32+ bytes of hex");
    return explicit;
  }
  return `0x${createHmac("sha256", Buffer.from(merchantPrivateKey.slice(2), "hex")).update("stipend/demo-merchant/invoice-key/v1").digest("hex")}`;
}

const g = globalThis as unknown as { __stipendMerchant?: MerchantRuntime; __stipendAmounts?: Map<string, bigint> };

/** Decrypted receipt amounts of this merchant, by handle (a handle never changes value). Shared by the payment gates
 *  and the ledger. This process's memory, backed by the shared data cache (`recallAmounts`); never logged. */
export const amountCache: Map<string, bigint> = (g.__stipendAmounts ??= new Map());

/** One receipt amount through the shared data cache: stores this process's value when it has one, else reads the
 *  stored one. Undefined when neither knows it. Failures of the cache are a miss, never an error. */
async function syncAmount(handle: string): Promise<bigint | undefined> {
  const h = handle.toLowerCase();
  try {
    const v = await cachedForever(["receipt-amount-v1", h], async () => {
      const known = amountCache.get(h);
      if (known === undefined) throw new CacheMiss();
      return known.toString();
    });
    if (typeof v !== "string" || !/^[0-9]{1,20}$/.test(v)) return undefined;
    const value = BigInt(v);
    amountCache.set(h, value);
    return value;
  } catch {
    return undefined;
  }
}

/** Fills `amountCache` from the shared data cache for these receipt handles (one parallel lookup each). */
export async function recallAmounts(handles: readonly string[]): Promise<void> {
  await Promise.all(handles.filter((h) => !amountCache.has(h.toLowerCase())).map(syncAmount));
}

/** The merchant's FHE client with a decryption cache in front of it. Only successful decryptions are cached, and only
 *  receipts (token context) are shared beyond this process: a cap (Stipend context; the seller bot's refused attempt)
 *  never is. */
function cachedFhe(inner: FheClient, token: string): FheClient {
  const isReceipt = (it: { contractAddress: string }) => it.contractAddress.toLowerCase() === token.toLowerCase();
  return {
    ...inner,
    async decryptUint64(items, options) {
      await recallAmounts(items.filter(isReceipt).map((it) => it.handle));
      const missing = items.filter((it) => !amountCache.has(it.handle.toLowerCase()));
      if (missing.length > 0) {
        const values = await inner.decryptUint64(missing, options);
        missing.forEach((it, i) => amountCache.set(it.handle.toLowerCase(), values[i]!));
        await Promise.all(missing.filter(isReceipt).map((it) => syncAmount(it.handle)));
      }
      return items.map((it) => amountCache.get(it.handle.toLowerCase())!);
    },
  };
}

/** The merchant's FHE client, loaded on first use. The Zama SDK is the heaviest module of this runtime (about a second
 *  of a cold start on the platform), and most requests never decrypt: the catalogue, 402 answers, and a ledger served
 *  from its seed and caches. */
function lazyNodeFhe(options: Parameters<typeof import("@stipend-protocol/sdk/node").createNodeFhe>[0]): FheClient {
  let inner: Promise<FheClient> | undefined;
  const load = () => (inner ??= import("@stipend-protocol/sdk/node").then((m) => m.createNodeFhe(options)));
  return {
    account: options.walletClient.account!.address,
    warmUp: async () => (await load()).warmUp(),
    encryptUint64: async (values, contractAddress) => (await load()).encryptUint64(values, contractAddress),
    decryptUint64: async (items, opts) => (await load()).decryptUint64(items, opts),
    dispose: () => void inner?.then((f) => f.dispose()),
  };
}

export function getMerchant(): MerchantRuntime {
  if (g.__stipendMerchant) return g.__stipendMerchant;
  const key = merchantKey();
  const account = privateKeyToAccount(key);
  // BSC_RPC_URL: optional server-only RPC (may carry an API key; never NEXT_PUBLIC_, never sent to the browser).
  const primary = process.env.BSC_RPC_URL || RPC_URL;
  const transport = chainTransport(primary);
  const publicClient = createPublicClient({ chain: bscTestnet, transport }) as PublicClient;
  const logsClient = createPublicClient({ chain: bscTestnet, transport: logsTransport(primary) }) as PublicClient;
  const walletClient = createWalletClient({ chain: bscTestnet, transport, account });
  const fhe = cachedFhe(lazyNodeFhe({ publicClient, walletClient, rpcUrl: primary }), deployment.token);
  const merchant = createStipendMerchant({
    publicClient,
    fhe,
    signedInvoices: { key: invoiceKey(key), redeliverySeconds: 600 },
    invoiceTtlSeconds: 300,
    // Fits a serverless function: finality is usually a few seconds on chain 97; the agent retries on payment_pending.
    confirmationTimeoutMs: 20_000,
    // Never hold a request open waiting for an unknown transaction: the agent presents its proof only after its
    // receipt, and retries on payment_pending.
    receiptWaitMs: 0,
    decryptTimeoutMs: 30_000,
    pollIntervalMs: 1_000,
  });
  const gates = new Map<ProductSlug, PaymentGate>();
  for (const p of PRODUCTS) {
    gates.set(p.slug, merchant.requirePayment({ price: toBaseUnits(p.price), resource: p.path, description: p.title }));
  }
  const labGate = merchant.requirePayment({ price: ITEM.listPrice, resource: ITEM.path, description: ITEM.title });
  g.__stipendMerchant = { merchant, fhe, publicClient, logsClient, gates, labGate };
  return g.__stipendMerchant;
}

/** The goods: synthetic demo data (no external feed is called). A pure function of the verified payment (invoice
 *  id, tx, block, allowance), so every presentation of one proof returns the same response. Nothing here depends on
 *  the clock or on `confirmations`/`finality`, which change between presentations. */
export function deliver(slug: ProductSlug, payment: VerifiedPayment): unknown {
  const at = new Date(Number(payment.blockTimestamp) * 1000).toISOString();
  const receipt = {
    txHash: payment.txHash,
    invoiceId: payment.invoice.invoiceId,
    allowanceId: payment.allowanceId.toString(),
    blockNumber: payment.blockNumber.toString(),
  };
  if (slug === "quote") {
    // Deterministic "market drift" seeded by the invoice id: -2.00 .. +1.99.
    const seed = Number.parseInt(payment.invoice.invoiceId.slice(2, 10), 16);
    const drift = (seed % 400) / 100 - 2;
    return {
      data: { pair: "BNB/USD", price: (612.4 + drift).toFixed(2), spreadBps: 4, source: "stipend demo feed (synthetic)", at },
      receipt,
    };
  }
  return {
    data: {
      title: "Order-flow report: BNB/USD, 24 h before the payment block (synthetic)",
      sections: ["Liquidity by venue", "Large-trade clustering", "Funding drift"],
      at,
    },
    receipt,
  };
}

/** Leak Lab's delivery: what the seller received (decrypted with its key when it verified the payment), so the lab
 *  can show it next to the public column's visible transfer. Pure function of the verified payment. */
export function deliverLabItem(payment: VerifiedPayment): unknown {
  return {
    item: ITEM.title,
    received: payment.amount.toString(),
    finality: payment.finality,
    receipt: { txHash: payment.txHash, invoiceId: payment.invoice.invoiceId, allowanceId: payment.allowanceId.toString(), blockNumber: payment.blockNumber.toString() },
  };
}
