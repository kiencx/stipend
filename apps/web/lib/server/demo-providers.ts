/**
 * The three demo procurement providers (AlphaFlow, Meridian, Keystone) as serverless route handlers.
 *
 * Same provider logic as the local servers (`@stipend-protocol/mcp/providers`): each provider holds its own seller wallet and
 * FHE client, encrypts its own quote, submits it, and on /deliver releases its report only after decrypting its OWN
 * payout and finding it > 0. What changes for serverless:
 * - The quote journal lives in KV under a per-seller lease (see provider-journal.ts) instead of a local file, and a
 *   fresh provider instance is built for each lease, so idempotency and fail-closed recovery hold across instances.
 * - On a verified delivery the provider also files the report into the buyer's delivery archive (signed with its
 *   seller key and stored as `provider_fhe_verified`), so the owner can read it in the web app later.
 *
 * Run one backend per seller wallet: the hosted journal (KV) and a local provider's file journal do not see each other,
 * so the local `@stipend-protocol/mcp` providers must not run with the same seller keys against the same RFQ contract.
 *
 * Honesty: these are demo providers operated by the Stipend team on chain 97 test wallets, not third-party vendors.
 * Seller keys come only from server environment variables; they are never logged or returned.
 */
import "server-only";
import { randomBytes } from "node:crypto";
import { createPublicClient, createWalletClient, fallback, getAddress, http, isAddressEqual, isHex, zeroHash } from "viem";
import type { Address, Hex, PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { bscTestnet, createStipendRfqSeller, recoverRfqTransaction } from "@stipend-protocol/sdk";
import type { FheClient, StipendRfqSeller } from "@stipend-protocol/sdk";
import { DEFAULT_DEMO_PROVIDER_PROFILES, createDemoProvider } from "@stipend-protocol/mcp/providers";
import type { DemoProviderInstance, ProviderJournalStore } from "@stipend-protocol/mcp/providers";
import { ADDRESSES, CHAIN_ID } from "../config";
import { RPC_URL } from "../endpoints";
import { buildFulfillTypedData, canonicalizeDeliveryReport } from "../rfq/delivery-protocol";
import { idempotentSends } from "../transport";
import { RPC_FALLBACK_URLS } from "../endpoints";
import { fulfillDeliveryRequest } from "./delivery-service";
import { ProviderPriceConfigError, priceKeyFingerprint, providerPriceKey, sealedBidPrices } from "./provider-prices";
import type { SealedBidRfq } from "./provider-prices";

export interface HostedProviderConfig {
  readonly id: string;
  readonly sellerAddress: Address;
  /** Environment variables tried in order for this seller's key (names only; the derived address must match). */
  readonly keyEnv: readonly string[];
}

export const HOSTED_PROVIDERS: readonly HostedProviderConfig[] = [
  {
    id: "alphaflow-research",
    sellerAddress: "0x21789dc925Fb23f42998aBA55848F1a9B8b064f3",
    // Same test wallet as the demo merchant, so the merchant's key may serve it. The web app never sends transactions
    // from the merchant wallet (it only verifies and decrypts); a transaction sent from it elsewhere (e.g. the seller
    // portal) while a quote attempt is unresolved keeps that attempt fail-closed (quote_tx_unknown) for that RFQ.
    keyEnv: ["STIPEND_PROVIDER_ALPHAFLOW_KEY", "MERCHANT_PRIVATE_KEY"],
  },
  {
    id: "meridian-onchain",
    sellerAddress: "0x6bEfDc670E25466205104d1a6397370C9241e090",
    keyEnv: ["STIPEND_PROVIDER_MERIDIAN_KEY"],
  },
  {
    id: "keystone-liquidity",
    sellerAddress: "0x033026ffDb6C488eDe7afdF85A9b761b74D08115",
    keyEnv: ["STIPEND_PROVIDER_KEYSTONE_KEY"],
  },
];

export class ProviderConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderConfigError";
  }
}

/**
 * The hosted providers' secret bids for one RFQ (token base units), computed jointly so they are pairwise distinct and
 * stable per RFQ. Prices are no longer constants in the code: see provider-prices.ts (range, secret, why). `authToken` is
 * the fallback source of the price key when STIPEND_PROVIDER_PRICE_SECRET is unset. Never log or return these before the
 * RFQ is settled. Throws ProviderConfigError when no price key can be built.
 */
export function hostedBidPrices(rfq: SealedBidRfq, authToken: string | null | undefined): Map<string, bigint> {
  let key: Buffer;
  try {
    key = providerPriceKey(authToken);
  } catch (e) {
    if (e instanceof ProviderPriceConfigError) throw new ProviderConfigError(e.message);
    throw e;
  }
  return sealedBidPrices(
    key,
    rfq,
    HOSTED_PROVIDERS.map((p) => p.id),
  );
}

/** Fingerprint of the current price key (non-secret), or null when no price key can be built. */
export function hostedBidKeyFingerprint(authToken: string | null | undefined): string | null {
  try {
    return priceKeyFingerprint(providerPriceKey(authToken));
  } catch {
    return null;
  }
}

/** This provider's secret bid for one RFQ (on the main RFQ contract unless another one is given). */
export function hostedBidPrice(
  providerId: string,
  rfqId: string,
  authToken: string | null | undefined,
  rfqAddress: Address = ADDRESSES.rfq,
): bigint {
  const price = hostedBidPrices({ chainId: CHAIN_ID, rfqAddress, rfqId }, authToken).get(providerId);
  if (price === undefined) throw new ProviderConfigError(`Unknown provider ${providerId}.`);
  return price;
}

export function hostedProviderConfig(id: string): HostedProviderConfig | undefined {
  return HOSTED_PROVIDERS.find((p) => p.id === id);
}

export function hostedProfile(id: string) {
  const base = DEFAULT_DEMO_PROVIDER_PROFILES.find((p) => p.id === id);
  const cfg = hostedProviderConfig(id);
  if (!base || !cfg) return undefined;
  return {
    ...base,
    name: base.name.replace("(Local Demo Provider)", "(Hosted Demo Provider)"),
    sellerAddress: cfg.sellerAddress,
    demoLocalProvider: true as const,
  };
}

/** Bearer token the MCP presents to the providers. Unset = the provider routes refuse every request. */
export function providerAuthToken(): string | null {
  const t = process.env.STIPEND_PROVIDER_AUTH_TOKEN?.trim();
  return t && t.length >= 32 ? t : null;
}

function sellerKey(cfg: HostedProviderConfig): Hex {
  for (const name of cfg.keyEnv) {
    const raw = process.env[name]?.trim();
    if (!raw) continue;
    const key = (raw.startsWith("0x") ? raw : `0x${raw}`) as Hex;
    if (!isHex(key) || key.length !== 66) continue;
    let address: Address;
    try {
      address = privateKeyToAccount(key).address;
    } catch {
      continue;
    }
    if (isAddressEqual(address, cfg.sellerAddress)) return key;
  }
  throw new ProviderConfigError(`Provider ${cfg.id} is not configured on this deployment.`);
}

/** True when this provider's seller key is configured and derives to its seller address (the key is not returned). */
export function hostedProviderReady(cfg: HostedProviderConfig): boolean {
  try {
    sellerKey(cfg);
    return true;
  } catch {
    return false;
  }
}

function lazyNodeFhe(options: Parameters<typeof import("@stipend-protocol/sdk/node").createNodeFhe>[0]): FheClient {
  let inner: Promise<FheClient> | undefined;
  // A failed load is forgotten, so one transient import or WASM error does not poison this warm instance.
  const load = () =>
    (inner ??= import("@stipend-protocol/sdk/node")
      .then((m) => m.createNodeFhe(options))
      .catch((e: unknown) => {
        inner = undefined;
        throw e;
      }));
  return {
    account: options.walletClient.account!.address,
    warmUp: async () => (await load()).warmUp(),
    encryptUint64: async (values, contractAddress) => (await load()).encryptUint64(values, contractAddress),
    decryptUint64: async (items, opts) => (await load()).decryptUint64(items, opts),
    dispose: () => void inner?.then((f) => f.dispose()),
  };
}

/**
 * Short per-call RPC timeouts for the providers: a 60 s function cannot afford the app's default 30 s x 3 retries per
 * call. A slow call fails fast (before broadcast this rolls back cleanly; after, the receipt is recovered next time).
 */
export function providerTransport(primary: string) {
  const urls = [primary, ...RPC_FALLBACK_URLS.filter((u) => u !== primary)];
  return fallback(
    urls.map((u) => idempotentSends(http(u, { retryCount: 0, timeout: 8_000 }))),
    { rank: false, retryCount: 0 },
  );
}

/** Upper bound on filing the buyer's archive copy, so it can never use up the delivery's time budget. */
export const ARCHIVE_DEADLINE_MS = 10_000;

interface SellerRuntime {
  readonly seller: StipendRfqSeller;
  readonly publicClient: PublicClient;
  pendingNonce(): Promise<number>;
  signFulfillment(typed: ReturnType<typeof buildFulfillTypedData>): Promise<Hex>;
}

const g = globalThis as unknown as { __stipendProviderSellers?: Map<string, SellerRuntime> };

/** One seller client (wallet + FHE) per provider and RFQ contract per warm instance. The FHE client caches its keypair. */
function sellerRuntime(cfg: HostedProviderConfig, rfqAddress: Address): SellerRuntime {
  const cache = (g.__stipendProviderSellers ??= new Map());
  const cacheKey = `${cfg.id}:${rfqAddress.toLowerCase()}`;
  const hit = cache.get(cacheKey);
  if (hit) return hit;
  const account = privateKeyToAccount(sellerKey(cfg));
  const primary = process.env.BSC_RPC_URL || RPC_URL;
  const transport = providerTransport(primary);
  const publicClient = createPublicClient({ chain: bscTestnet, transport }) as PublicClient;
  const walletClient = createWalletClient({ chain: bscTestnet, transport, account });
  const fhe = lazyNodeFhe({ publicClient, walletClient, rpcUrl: primary });
  const seller = createStipendRfqSeller({
    publicClient,
    walletClient,
    fhe,
    rfqAddress,
    // Leaves room inside the 60 s function limit; a slower receipt is recorded as unknown and recovered next time.
    receiptTimeoutMs: 20_000,
  });
  const runtime: SellerRuntime = {
    seller,
    publicClient,
    pendingNonce: () => publicClient.getTransactionCount({ address: account.address, blockTag: "pending" }),
    signFulfillment: (typed) =>
      walletClient.signTypedData({
        account,
        domain: typed.domain,
        types: typed.types,
        primaryType: typed.primaryType,
        message: typed.message,
      }),
  };
  cache.set(cacheKey, runtime);
  return runtime;
}

export interface ArchiveOutcome {
  stored: boolean;
  storageBackend?: "memory" | "kv_rest";
  error?: string;
}

export interface HostedProviderDeps {
  /** Test seam: replaces the chain-backed seller runtime. */
  readonly runtime?: SellerRuntime;
  /** Test seam: replaces the delivery archive call. */
  readonly archive?: typeof fulfillDeliveryRequest;
  readonly nowSeconds?: () => number;
  /** Test seam: overrides ARCHIVE_DEADLINE_MS. */
  readonly archiveDeadlineMs?: number;
  /** Fallback source of the price key (the route's effective provider token); defaults to STIPEND_PROVIDER_AUTH_TOKEN. */
  readonly authToken?: string | null;
  /** The RFQ contract to serve; defaults to the main one. Set only in-process (the public routes serve the main one). */
  readonly rfqAddress?: Address;
}

/**
 * Builds a provider instance for one request. Quotes pass the leased journal store; deliveries never write the journal
 * and pass a read-only store. `archiveOutcome` is filled when a verified delivery is filed for the buyer.
 */
export function buildHostedProvider(
  cfg: HostedProviderConfig,
  journalStore: ProviderJournalStore,
  archiveOutcome: ArchiveOutcome,
  deps: HostedProviderDeps = {},
): DemoProviderInstance {
  const rfqAddress = deps.rfqAddress ?? ADDRESSES.rfq;
  const runtime = deps.runtime ?? sellerRuntime(cfg, rfqAddress);
  const profile = hostedProfile(cfg.id)!;
  const archive = deps.archive ?? fulfillDeliveryRequest;
  const now = deps.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  return createDemoProvider({
    profile: { id: profile.id, name: profile.name, specialty: profile.specialty, serviceTitle: profile.serviceTitle },
    seller: runtime.seller,
    // Secret per-RFQ price (deterministic, so a retried or recovered quote submits the same amount). The provider only
    // operates on CHAIN_ID / rfqAddress (createDemoProvider refuses any other), so the price is keyed on those.
    quoteAmount: (req) => hostedBidPrice(cfg.id, req.rfqId, deps.authToken !== undefined ? deps.authToken : providerAuthToken(), rfqAddress),
    journalStore,
    pendingNonce: () => runtime.pendingNonce(),
    recoverTx: (txHash) => recoverRfqTransaction(runtime.publicClient, txHash, rfqAddress, ADDRESSES.stipend),
    onDelivered: async (event) => {
      // Never fails the delivery itself: the agent already gets the report in this response.
      try {
        const canonical = canonicalizeDeliveryReport({
          title: event.report.title,
          summary: event.report.summary,
          findings: event.report.findings,
        });
        const issuedAt = now();
        const expiresAt = issuedAt + 120;
        const nonce = `0x${randomBytes(32).toString("hex")}` as Hex;
        const typed = buildFulfillTypedData({
          chainId: event.chainId,
          rfqAddress: event.rfqAddress,
          message: {
            rfqId: BigInt(event.rfqId),
            specHash: event.specHash,
            seller: getAddress(event.sellerAddress),
            payoutHandle: event.payoutHandle,
            settlementTxHash: zeroHash,
            reportHash: canonical.reportHash,
            nonce,
            issuedAt: BigInt(issuedAt),
            expiresAt: BigInt(expiresAt),
          },
        });
        const signature = await runtime.signFulfillment(typed);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<"timeout">((resolve) => {
          timer = setTimeout(() => resolve("timeout"), deps.archiveDeadlineMs ?? ARCHIVE_DEADLINE_MS);
        });
        const filing = archive(
          {
            chainId: event.chainId,
            rfqAddress: event.rfqAddress,
            rfqId: event.rfqId,
            specHash: event.specHash,
            seller: getAddress(event.sellerAddress),
            payoutHandle: event.payoutHandle,
            report: { title: event.report.title, summary: event.report.summary, findings: event.report.findings },
            reportHash: canonical.reportHash,
            nonce,
            issuedAt,
            expiresAt,
            signature,
          },
          { providerVerified: true },
        );
        filing.catch(() => undefined);
        const res = await Promise.race([filing, deadline]).finally(() => clearTimeout(timer));
        if (res === "timeout") {
          archiveOutcome.stored = false;
          archiveOutcome.error = "archive_timeout";
          return;
        }
        const body = res.body as { ok?: boolean; storageBackend?: "memory" | "kv_rest"; error?: string };
        archiveOutcome.stored = res.status === 200 && body.ok === true;
        if (body.storageBackend) archiveOutcome.storageBackend = body.storageBackend;
        if (!archiveOutcome.stored) archiveOutcome.error = typeof body.error === "string" ? body.error : `status_${res.status}`;
      } catch {
        archiveOutcome.stored = false;
        archiveOutcome.error = "archive_failed";
      }
    },
  });
}

/** A journal store for /deliver, which never writes the journal. */
export const READ_ONLY_JOURNAL: ProviderJournalStore = {
  snapshot: null,
  async save() {
    throw new Error("deliver never writes the quote journal");
  },
};

