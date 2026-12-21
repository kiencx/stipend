/**
 * Hosted demo providers on serverless: KV journal lease semantics, route auth / busy / fail-closed behaviour,
 * quote idempotency across fresh instances, and the verified delivery filed into the buyer archive.
 */
import { describe, expect, it, vi } from "vitest";
import { createWalletClient, custom, keccak256, toBytes, verifyTypedData, zeroHash } from "viem";
import type { Address, Hex, PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { RfqPricing, RfqStatus, bscTestnet, deployment, hashRfqSpec } from "@stipend-protocol/sdk";
import type { RfqPublicRecord, StipendRfqSeller } from "@stipend-protocol/sdk";

vi.mock("server-only", () => ({}));

import { ADDRESSES } from "@/lib/config";
import { HOSTED_PROVIDERS, hostedBidPrice, hostedProfile } from "@/lib/server/demo-providers";
import type { HostedProviderDeps } from "@/lib/server/demo-providers";
import { createKvProviderJournal, createMemoryProviderJournal } from "@/lib/server/provider-journal";
import { providerPostResponse, providerProfileResponse } from "@/lib/server/provider-routes";
import { buildFulfillTypedData } from "@/lib/rfq/delivery-protocol";

const TOKEN = "t".repeat(40);
const SELLER = privateKeyToAccount(`0x${"66".repeat(32)}`);
const OTHER: Address = "0x6bEfDc670E25466205104d1a6397370C9241e090";
const SPEC = hashRfqSpec("Hosted provider test spec");
const PAYOUT_HANDLE: Hex = keccak256(toBytes("payout-hosted"));

/** A tiny Redis subset over the KV REST protocol: SET [NX] [PX], GET, and the two EVAL scripts the journal uses. */
function fakeKv() {
  const data = new Map<string, string>();
  const calls: unknown[][] = [];
  const impl: typeof fetch = async (_url, init) => {
    const cmd = JSON.parse(String(init?.body)) as (string | number)[];
    calls.push(cmd);
    let result: unknown = null;
    const op = String(cmd[0]).toUpperCase();
    if (op === "SET") {
      const [, k, v, ...rest] = cmd as string[];
      if (rest.includes("NX") && data.has(k!)) result = null;
      else {
        data.set(k!, v!);
        result = "OK";
      }
    } else if (op === "GET") {
      result = data.get(String(cmd[1])) ?? null;
    } else if (op === "EVAL") {
      const script = String(cmd[1]);
      const numKeys = Number(cmd[2]);
      const ks = cmd.slice(3, 3 + numKeys).map(String);
      const args = cmd.slice(3 + numKeys).map(String);
      const holder = data.get(ks[0]!) === args[0];
      if (script.includes("'SET'")) {
        if (holder) data.set(ks[1]!, args[1]!);
        result = holder ? 1 : 0;
      } else {
        if (holder) data.delete(ks[0]!);
        result = holder ? 1 : 0;
      }
    }
    return new Response(JSON.stringify({ result }), { status: 200 });
  };
  return { data, calls, impl };
}

function record(status: "open" | "settled", quoted: boolean, quoteHandle: Hex): RfqPublicRecord {
  return {
    rfqId: 1n,
    rfqAddress: ADDRESSES.rfq,
    status,
    statusCode: status === "open" ? RfqStatus.Open : RfqStatus.Settled,
    pricing: "first_price",
    pricingCode: RfqPricing.FirstPrice,
    deadline: 1_900_000_000,
    settleBy: 1_900_003_600,
    quoteCount: quoted ? 1 : 0,
    minQuotesAtOpen: 2,
    effectiveQuorum: 2,
    specHash: SPEC,
    orderRef: zeroHash,
    boundAllowanceId: 1n,
    boundEpoch: 1n,
    bindingCurrent: true,
    sellers: [SELLER.address, OTHER],
    sellerEpochs: [1n, 1n],
    sellerStates: [
      {
        index: 0,
        seller: SELLER.address,
        quoted,
        authorized: true,
        epochAtOpen: 1n,
        quoteHandle,
        winnerHandle: zeroHash,
        payoutHandle: status === "settled" ? PAYOUT_HANDLE : zeroHash,
      },
      {
        index: 1,
        seller: OTHER,
        quoted: false,
        authorized: true,
        epochAtOpen: 1n,
        quoteHandle: zeroHash,
        winnerHandle: zeroHash,
        payoutHandle: zeroHash,
      },
    ],
    handles: { quotes: [quoteHandle, zeroHash], received: zeroHash, isWinner: [zeroHash, zeroHash], payouts: [zeroHash, zeroHash] },
  };
}

function fakeRuntime(opts: { status?: "open" | "settled"; payout?: bigint; submitDelayMs?: number } = {}) {
  const chain = { quoted: false, quoteHandle: zeroHash as Hex, submits: 0, amounts: [] as bigint[] };
  const wallet = createWalletClient({ account: SELLER, chain: bscTestnet, transport: custom({ request: async () => null }) });
  const seller: StipendRfqSeller = {
    address: SELLER.address,
    rfqAddress: ADDRESSES.rfq,
    deployment: { ...deployment, chainId: 97 },
    getState: async () => {
      throw new Error("unused");
    },
    getRfq: async () => record(opts.status ?? "open", chain.quoted, chain.quoteHandle),
    listInvitedRfqs: async () => [],
    submitQuote: async (rfqId, amount, hooks) => {
      chain.submits++;
      chain.amounts.push(amount);
      if (opts.submitDelayMs) await new Promise((r) => setTimeout(r, opts.submitDelayMs));
      const txHash = keccak256(toBytes(`tx-${chain.submits}`));
      hooks?.onSubmitted?.(txHash);
      chain.quoted = true;
      chain.quoteHandle = keccak256(toBytes(`handle-${chain.submits}`));
      return { rfqId, seller: SELLER.address, replaced: false, quoteHandle: chain.quoteHandle, txHash, blockNumber: 155_000_000n };
    },
    decryptOwnQuote: async () => 0n,
    verifyOwnPayout: async (rfqId) => ({
      rfqId,
      seller: SELLER.address,
      quoted: true,
      payoutHandle: PAYOUT_HANDLE,
      payout: opts.payout ?? 3_100_000n,
      deliveryAuthorized: (opts.payout ?? 3_100_000n) > 0n,
      atPriceFloor: false,
      disclosure: "exact",
    }),
  } as StipendRfqSeller;
  const runtime: NonNullable<HostedProviderDeps["runtime"]> = {
    seller,
    publicClient: {} as PublicClient,
    pendingNonce: async () => chain.submits,
    signFulfillment: (typed) =>
      wallet.signTypedData({ account: SELLER, domain: typed.domain, types: typed.types, primaryType: typed.primaryType, message: typed.message }),
  };
  return { chain, runtime };
}

function post(body: unknown, token: string | null = TOKEN): Request {
  return new Request("https://stipend.test/api/providers/alphaflow-research/quote", {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
}

const QUOTE_BODY = { rfqId: "1", rfqAddress: ADDRESSES.rfq, specHash: SPEC, chainId: 97 };

describe("KV provider journal", () => {
  it("leases per seller, writes only while holding the lease, and releases only its own lease", async () => {
    const kv = fakeKv();
    const journal = createKvProviderJournal("https://kv.test/", "kv-token", kv.impl);
    const a = await journal.acquire(97, ADDRESSES.rfq, SELLER.address);
    expect(a).not.toBeNull();
    expect(a!.store.snapshot).toBeNull();
    expect(await journal.acquire(97, ADDRESSES.rfq, SELLER.address)).toBeNull();
    // A different seller is independent.
    const other = await journal.acquire(97, ADDRESSES.rfq, OTHER);
    expect(other).not.toBeNull();
    await other!.release();

    await a!.store.save('{"v":1}');
    // Lease taken over (e.g. after expiry): the old holder can no longer write, and its release leaves the new lease.
    const leaseKey = [...kv.data.keys()].find((k) => k.includes(":lease:") && k.includes(SELLER.address.toLowerCase()))!;
    kv.data.set(leaseKey, "someone-else");
    await expect(a!.store.save('{"v":2}')).rejects.toThrow(/lease was lost/);
    await a!.release();
    expect(kv.data.get(leaseKey)).toBe("someone-else");
    kv.data.delete(leaseKey);

    const b = await journal.acquire(97, ADDRESSES.rfq, SELLER.address);
    expect(b!.store.snapshot).toBe('{"v":1}');
    await b!.release();
    expect([...kv.data.keys()].some((k) => k.includes(":lease:"))).toBe(false);
    // The lease carries a TTL longer than the route's maxDuration.
    const setCall = kv.calls.find((c) => c[0] === "SET")!;
    expect(setCall).toContain("NX");
    expect(Number(setCall[setCall.indexOf("PX") + 1])).toBeGreaterThan(60_000);
  });

  it("surfaces storage outages as unavailable, never as an empty journal", async () => {
    const down: typeof fetch = async () => new Response("err", { status: 500 });
    const journal = createKvProviderJournal("https://kv.test", "kv-token", down);
    await expect(journal.acquire(97, ADDRESSES.rfq, SELLER.address)).rejects.toThrow(/storage error/);
  });
});

describe("Hosted provider routes", () => {
  it("serves public profiles and 404s unknown providers", async () => {
    const res = providerProfileResponse("meridian-onchain");
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.sellerAddress).toBe(HOSTED_PROVIDERS[1]!.sellerAddress);
    expect(String(body.name)).toContain("Hosted Demo Provider");
    expect(JSON.stringify(body)).not.toMatch(/price|2400000/i);
    expect(providerProfileResponse("nope").status).toBe(404);
    expect(hostedProfile("__proto__")).toBeUndefined();
  });

  it("refuses everything without a configured token, and refuses a missing or wrong bearer", async () => {
    const { runtime } = fakeRuntime();
    const journal = createMemoryProviderJournal();
    expect((await providerPostResponse("alphaflow-research", "/quote", post(QUOTE_BODY), { runtime, journal, authToken: null })).status).toBe(503);
    expect((await providerPostResponse("alphaflow-research", "/quote", post(QUOTE_BODY, null), { runtime, journal, authToken: TOKEN })).status).toBe(401);
    expect(
      (await providerPostResponse("alphaflow-research", "/quote", post(QUOTE_BODY, "x".repeat(40)), { runtime, journal, authToken: TOKEN })).status,
    ).toBe(401);
    expect((await providerPostResponse("unknown", "/quote", post(QUOTE_BODY), { runtime, journal, authToken: TOKEN })).status).toBe(404);
  });

  it("quotes once across fresh instances, answers 409 provider_busy while another quote holds the lease, and never leaks the price", async () => {
    const { chain, runtime } = fakeRuntime({ submitDelayMs: 30 });
    const kv = fakeKv();
    const journal = createKvProviderJournal("https://kv.test", "kv-token", kv.impl);
    const deps = { runtime, journal, authToken: TOKEN };
    // The secret per-RFQ price (its key derived from the provider token here), in the 1.20–1.87 range.
    const price = hostedBidPrice("alphaflow-research", "1", TOKEN);

    const [r1, r2] = await Promise.all([
      providerPostResponse("alphaflow-research", "/quote", post(QUOTE_BODY), deps),
      providerPostResponse("alphaflow-research", "/quote", post(QUOTE_BODY), deps),
    ]);
    const statuses = [r1.status, r2.status].sort();
    expect(statuses).toEqual([200, 409]);
    const busy = [r1, r2].find((r) => r.status === 409)!;
    const ok = [r1, r2].find((r) => r.status === 200)!;
    expect(await ok.clone().text()).not.toContain(price.toString());
    expect(((await busy.json()) as { error: string }).error).toBe("provider_busy");
    expect(chain.submits).toBe(1);
    expect(chain.amounts).toEqual([price]);
    expect(price >= 1_200_000n && price <= 1_870_000n).toBe(true);

    // A retry on a new instance replays from the journal without a second transaction.
    const again = await providerPostResponse("alphaflow-research", "/quote", post(QUOTE_BODY), deps);
    expect(again.status).toBe(200);
    const body = (await again.json()) as { idempotentReplay: boolean };
    expect(body.idempotentReplay).toBe(true);
    expect(chain.submits).toBe(1);
    const stored = [...kv.data.entries()].find(([k]) => k.includes(":journal:"))![1];
    expect(stored).not.toContain(price.toString());
    expect(stored).toContain('"status": "confirmed"');
    expect([...kv.data.keys()].some((k) => k.includes(":lease:"))).toBe(false);
  });

  it("fails closed when the journal is unreachable, without signing", async () => {
    const { chain, runtime } = fakeRuntime();
    const down: typeof fetch = async () => {
      throw new Error("network down");
    };
    const journal = createKvProviderJournal("https://kv.test", "kv-token", down);
    const res = await providerPostResponse("alphaflow-research", "/quote", post(QUOTE_BODY), { runtime, journal, authToken: TOKEN });
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe("journal_unavailable");
    expect(chain.submits).toBe(0);
  });

  it("delivers after a verified positive payout and files a seller-signed, provider-verified record for the buyer", async () => {
    const { runtime } = fakeRuntime({ status: "settled", payout: 3_100_000n });
    const archived: Array<{ body: Record<string, unknown>; deps: unknown }> = [];
    const archive: NonNullable<HostedProviderDeps["archive"]> = async (body, deps) => {
      archived.push({ body: body as Record<string, unknown>, deps });
      return { status: 200, body: { ok: true, idempotentReplay: false, storageBackend: "kv_rest", status: "service_delivered", delivery: {} as never } };
    };
    const res = await providerPostResponse("alphaflow-research", "/deliver", post(QUOTE_BODY), {
      runtime,
      archive,
      authToken: TOKEN,
      nowSeconds: () => 1_800_000_000,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { delivered: boolean; buyerArchive: { stored: boolean; storageBackend: string } };
    expect(body.delivered).toBe(true);
    expect(body.buyerArchive).toEqual({ stored: true, storageBackend: "kv_rest" });
    expect(archived).toHaveLength(1);
    expect(archived[0]!.deps).toEqual({ providerVerified: true });
    const p = archived[0]!.body as {
      rfqId: string;
      specHash: Hex;
      seller: Address;
      payoutHandle: Hex;
      reportHash: Hex;
      nonce: Hex;
      issuedAt: number;
      expiresAt: number;
      signature: Hex;
    };
    expect(p.payoutHandle).toBe(PAYOUT_HANDLE);
    const typed = buildFulfillTypedData({
      chainId: 97,
      rfqAddress: ADDRESSES.rfq,
      message: {
        rfqId: BigInt(p.rfqId),
        specHash: p.specHash,
        seller: p.seller,
        payoutHandle: p.payoutHandle,
        settlementTxHash: zeroHash,
        reportHash: p.reportHash,
        nonce: p.nonce,
        issuedAt: BigInt(p.issuedAt),
        expiresAt: BigInt(p.expiresAt),
      },
    });
    expect(await verifyTypedData({ address: SELLER.address, ...typed, signature: p.signature })).toBe(true);
    expect(JSON.stringify(archived[0]!.body)).not.toContain("3100000");
  });

  it("refuses delivery on a zero payout and files nothing", async () => {
    const { runtime } = fakeRuntime({ status: "settled", payout: 0n });
    const archive = vi.fn();
    const res = await providerPostResponse("alphaflow-research", "/deliver", post(QUOTE_BODY), { runtime, archive, authToken: TOKEN });
    expect(res.status).toBe(402);
    expect(((await res.json()) as { reason: string }).reason).toBe("zero_payout");
    expect(archive).not.toHaveBeenCalled();
  });

  it("still delivers to the agent when filing the archive copy fails", async () => {
    const { runtime } = fakeRuntime({ status: "settled", payout: 1n });
    const archive: NonNullable<HostedProviderDeps["archive"]> = async () => ({
      status: 503,
      body: { ok: false, error: "storage_unavailable", message: "down" },
    });
    const res = await providerPostResponse("alphaflow-research", "/deliver", post(QUOTE_BODY), { runtime, archive, authToken: TOKEN });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { buyerArchive: unknown }).buyerArchive).toEqual({ stored: false, error: "storage_unavailable" });
  });

  it("answers the agent even when filing the archive copy hangs past its deadline", async () => {
    const { runtime } = fakeRuntime({ status: "settled", payout: 1n });
    const archive: NonNullable<HostedProviderDeps["archive"]> = () => new Promise(() => undefined);
    const started = Date.now();
    const res = await providerPostResponse("alphaflow-research", "/deliver", post(QUOTE_BODY), {
      runtime,
      archive,
      authToken: TOKEN,
      archiveDeadlineMs: 50,
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { buyerArchive: unknown }).buyerArchive).toEqual({ stored: false, error: "archive_timeout" });
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
