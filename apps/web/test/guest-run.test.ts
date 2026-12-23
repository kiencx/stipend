/**
 * Guest auctions: a visitor's throwaway wallet as the third seller. The server never has the visitor's price, never calls
 * the guest as a provider, seats one visitor at a time and stays inside the guest allowance. Fakes only; no network.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { isAddress, keccak256, toBytes, zeroHash } from "viem";
import type { Address, Hex } from "viem";
import { ContractRevertError } from "@stipend-protocol/sdk";
import type { RfqPublicRecord } from "@stipend-protocol/sdk";

vi.mock("server-only", () => ({}));

import { ADDRESSES } from "@/lib/config";
import { GUEST_PER_CLIENT_DAILY_LIMIT, GUEST_RUN_DAILY_LIMIT } from "@/lib/rfq/live-run-limits";
import { guestVerdict, newGuestSession, parseGuestSession, sessionToStart } from "@/lib/rfq/guest-session";
import { HOSTED_PROVIDERS } from "@/lib/server/demo-providers";
import { createMemoryProviderJournal } from "@/lib/server/provider-journal";
import { SEALED_BID_MAX, SEALED_BID_MIN } from "@/lib/server/provider-prices";
import { GUEST_ABANDONED_MS, GUEST_SELLER_ID, LiveRunStepError, START_ATTEMPTS_PER_RUN, createLiveRunService, createMemoryLiveRunKv } from "@/lib/server/live-run";
import type { GuestSeatTxs, LiveRun, LiveRunOperator, ProviderCallResult } from "@/lib/server/live-run";
import { GUEST_MARKET, GUEST_RIVALS, guestAddress, guestRunConfig, seatGuest } from "@/lib/server/guest-run";
import type { GuestRunDeps, SeatClients } from "@/lib/server/guest-run";
import { guestRunAdvanceResponse, guestRunStartResponse, guestRunStatusResponse } from "@/lib/server/guest-run-routes";

const T0 = Date.UTC(2026, 11, 23, 9, 0, 0);
const GUEST: Address = "0x1111111111111111111111111111111111111111";
const OTHER: Address = "0x2222222222222222222222222222222222222222";
const hash = (l: string): Hex => keccak256(toBytes(l));
const deployed = JSON.parse(readFileSync(new URL("../../../contracts/deployments/97-guest.json", import.meta.url), "utf8")) as {
  rfq: string;
  owner: string;
  allowance: { perTxCap: string; periodCap: string; maxPaymentsPerPeriod: number };
};

interface Options {
  prepare?: NonNullable<GuestRunDeps["prepareGuest"]>;
  /** Runs before an open is sent; throw to refuse it. */
  beforeOpen?: (attempt: number) => void;
  quote?: (id: string) => ProviderCallResult | null;
  buyerHasGas?: boolean;
  /** Which provider wins; null = none of them (the guest, or nobody). */
  winner?: string | null;
}

function harness(o: Options = {}) {
  const c = { now: T0, holder: 0n, nonce: 1, status: "none" as RfqPublicRecord["status"], deadline: 0, settleBy: 0, specHash: zeroHash as Hex, sellers: [] as Address[], quoted: new Set<string>() };
  const calls = { prepare: [] as Address[], provider: [] as string[], open: 0, settle: 0 };
  const writes: string[] = [];
  const base = createMemoryLiveRunKv(() => c.now);
  const operator: LiveRunOperator = {
    address: ADDRESSES.guestRfqOwner,
    getOrderHolder: async () => c.holder,
    getRfq: async () =>
      ({
        rfqId: 3n,
        status: c.status,
        deadline: c.deadline,
        settleBy: c.settleBy,
        quoteCount: c.quoted.size,
        effectiveQuorum: 2,
        specHash: c.specHash,
        sellers: c.sellers,
        sellerStates: c.sellers.map((seller, index) => ({ index, seller, quoted: c.quoted.has(seller.toLowerCase()) })),
      }) as unknown as RfqPublicRecord,
    async openRfq(p, hooks) {
      calls.open += 1;
      o.beforeOpen?.(calls.open);
      Object.assign(c, { holder: 3n, status: "open", deadline: p.deadline, settleBy: p.settleBy, specHash: p.specHash, sellers: [...p.sellers], nonce: c.nonce + 1 });
      hooks?.onSubmitted?.(hash("open"));
      return { rfqId: 3n, allowanceId: 18n, orderRef: p.orderRef!, pricing: "first_price", deadline: p.deadline, settleBy: p.settleBy!, txHash: hash("open"), blockNumber: 1n };
    },
    async settle(rfqId, hooks) {
      calls.settle += 1;
      c.status = "settled";
      hooks?.onSubmitted?.(hash("settle"));
      return { rfqId, quoteCount: c.quoted.size, receivedHandle: zeroHash, stipendInvoiceId: undefined, txHash: hash("settle"), blockNumber: 2n };
    },
    async cancel(_id, hooks) {
      c.status = "cancelled";
      hooks?.onSubmitted?.(hash("cancel"));
      return { txHash: hash("cancel"), blockNumber: 2n };
    },
  };
  let n = 0;
  const deps: GuestRunDeps = {
    market: GUEST_MARKET,
    kv: {
      ...base,
      async setIfHolder(l, t, k, v, ttl) {
        writes.push(k, v);
        return base.setIfHolder(l, t, k, v, ttl);
      },
    },
    operator: () => operator,
    chain: { blockTimestamp: async () => Math.floor(c.now / 1000), pendingNonce: async () => c.nonce, receiptStatus: async () => "success" },
    async callProvider(id, path) {
      calls.provider.push(`${id}${path}`);
      const seller = HOSTED_PROVIDERS.find((p) => p.id === id)!.sellerAddress;
      if (path === "/quote") {
        const special = o.quote?.(id);
        if (special) return special;
        c.quoted.add(seller.toLowerCase());
        return { status: 200, body: { submitted: true, txHash: hash(`q-${id}`) } };
      }
      return id === o.winner
        ? { status: 200, body: { delivered: true, verifiedPositivePayout: true, report: { title: "t", summary: "s", findings: [] } } }
        : { status: 402, body: { delivered: false, reason: "zero_payout" } };
    },
    findDelivery: async () => null,
    bidPrices: () => new Map(HOSTED_PROVIDERS.map((p, i) => [p.id, 1_300_000n + BigInt(i) * 10_000n])),
    bidKeyFingerprint: () => "fp",
    now: () => c.now,
    newRunId: () => `guest${String(++n).padStart(5, "0")}`,
    dailyLimit: GUEST_RUN_DAILY_LIMIT,
    clientSalt: "s".repeat(64),
    startLockRetries: 1,
    buyerHasGas: async () => o.buyerHasGas ?? true,
    prepareGuest: async (g, sent, onSent) => {
      calls.prepare.push(g);
      return o.prepare ? o.prepare(g, sent, onSent) : onSent({ approveTx: hash("approve"), fundTx: hash("fund") });
    },
  };
  const svc = createLiveRunService(deps);
  const adv = async (id: string) => (await svc.advance(id)).run!;
  const start = async (g: Address = GUEST, client = "a"): Promise<LiveRun> => {
    const out = await svc.start(client, g);
    if (out.kind !== "started") throw new Error(out.kind);
    return out.run;
  };
  return { c, calls, writes, deps, svc, adv, start, pass: (s: number) => (c.now += s * 1000) };
}

const post = (path: string, body: unknown, ip = "203.0.113.9") =>
  new Request(`https://x.test/api/procurement/guest-run${path}`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": ip }, body: JSON.stringify(body) });

describe("guest auction", () => {
  it("seats the guest first, opens at once and never calls it as a provider", async () => {
    const h = harness({ winner: "alphaflow-research" });
    const run = await h.start();
    expect(run.phase).toBe("preparing");
    expect(run.rfqAddress).toBe(ADDRESSES.guestRfq);
    let r = await h.adv(run.id); // prepare + open in one step
    expect(r.phase).toBe("quoting");
    expect(h.calls.prepare).toEqual([GUEST]);
    expect(r.guest).toMatchObject({ approveTx: hash("approve"), fundTx: hash("fund") });
    expect(h.c.sellers).toEqual([GUEST, ...GUEST_RIVALS.map((p) => p.sellerAddress)]); // first seat wins ties
    expect(r.deadline! - Math.floor(T0 / 1000)).toBe(GUEST_MARKET.biddingSeconds);

    r = await h.adv(run.id);
    expect(r.phase).toBe("waiting");
    h.c.quoted.add(GUEST.toLowerCase()); // the browser's own transaction
    h.pass(GUEST_MARKET.biddingSeconds + 1);
    for (let i = 0; i < 6 && r.phase !== "done"; i++) r = await h.adv(run.id);
    expect(r.phase).toBe("done");
    expect(r.quotes.find((q) => q.providerId === GUEST_SELLER_ID)?.status).toBe("submitted");
    expect(r.deliveries.map((d) => d.providerId)).toEqual(GUEST_RIVALS.map((p) => p.id));
    expect(h.calls.provider.some((x) => x.startsWith(GUEST_SELLER_ID))).toBe(false);
    // Only the rivals' bids are published; without the guest's bid the server cannot name the lowest.
    expect(r.sealedBids?.bids.map((b) => b.providerId)).toEqual(GUEST_RIVALS.map((p) => p.id));
    expect(r.sealedBids?.lowestBidder).toBeNull();
  });

  it("settles between the rivals when the guest never bids", async () => {
    const h = harness({ winner: "meridian-onchain" });
    const run = await h.start();
    let r = await h.adv(run.id);
    r = await h.adv(run.id);
    h.pass(GUEST_MARKET.biddingSeconds + 1);
    for (let i = 0; i < 6 && r.phase !== "done"; i++) r = await h.adv(run.id);
    expect(r.phase).toBe("done");
    expect(r.quotes[0]).toMatchObject({ providerId: GUEST_SELLER_ID, status: "error", error: "no_quote_on_chain" });
  });

  it("retries a failed preparation, then gives up with a truthful code", async () => {
    let fail = true;
    const h = harness({ prepare: async () => { if (fail) throw new Error("rpc"); } });
    const run = await h.start();
    expect((await h.adv(run.id)).phase).toBe("preparing");
    fail = false;
    expect((await h.adv(run.id)).phase).toBe("quoting");

    const broke = harness({ prepare: async () => { throw new LiveRunStepError("buyer_out_of_gas"); } });
    const b = await broke.start();
    for (let i = 0; i < 3; i++) await broke.adv(b.id);
    const end = await broke.adv(b.id);
    expect(end).toMatchObject({ phase: "failed", error: { code: "buyer_out_of_gas" } });
    expect(broke.calls.open).toBe(0);
  });

  it("counts an attempt and stores each hash before it can be lost, and hands them to the retry", async () => {
    const seen: GuestSeatTxs[] = [];
    let stored: string | undefined;
    const h = harness({
      prepare: async (_g, sent, onSent) => {
        seen.push(sent);
        stored ??= h.writes.at(-1);
        if (seen.length > 1) return;
        await onSent({ approveTx: hash("approve"), fundTx: null });
        throw new Error("receipt timeout");
      },
    });
    const run = await h.start();
    expect((await h.adv(run.id)).phase).toBe("preparing");
    expect(JSON.parse(stored!)).toMatchObject({ guest: { prepareAttempts: 1 } });
    expect((await h.adv(run.id)).phase).toBe("quoting");
    expect(seen).toEqual([{ approveTx: null, fundTx: null }, { approveTx: hash("approve"), fundTx: null }]);
  });

  it("retries an open refused by an RPC node that has not seen the approval, but not for ever", async () => {
    const lag = () => new ContractRevertError("refused", { errorName: "SellerNotApproved" });
    const h = harness({ beforeOpen: (n) => { if (n === 1) throw lag(); } });
    const run = await h.start();
    expect((await h.adv(run.id)).phase).toBe("opening");
    expect((await h.adv(run.id)).phase).toBe("quoting");

    const stuck = harness({ beforeOpen: () => { throw lag(); } });
    const s = await stuck.start();
    let r = await stuck.adv(s.id);
    for (let i = 0; i < 10 && r.phase !== "failed"; i++) r = await stuck.adv(s.id);
    expect(r.phase).toBe("failed");
  });

  it("one visitor at a time; a visitor who left before the RFQ opened does not block the next", async () => {
    const h = harness();
    const run = await h.start();
    expect(await h.svc.start("b", OTHER)).toMatchObject({ kind: "active", run: { id: run.id } });
    h.pass(GUEST_ABANDONED_MS / 1000 + 1);
    const next = await h.svc.start("b", OTHER);
    expect(next).toMatchObject({ kind: "started", run: { guest: { seller: OTHER } } });
    expect(await h.svc.loadRun(run.id)).toMatchObject({ phase: "failed", error: { code: "guest_left" } });
    expect((await h.adv(run.id)).phase).toBe("failed");
    expect(h.calls.open).toBe(0);
  });

  it("does not close an abandoned-looking run whose step is still working", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const h = harness({ prepare: async () => { await gate; } });
    const run = await h.start();
    h.pass(GUEST_ABANDONED_MS / 1000 + 1);
    const step = h.svc.advance(run.id);
    await new Promise((r) => setTimeout(r, 5));
    expect(await h.svc.start("b", OTHER)).toMatchObject({ kind: "active" });
    release();
    expect((await step).run?.phase).toBe("quoting");
  });

  it("asks a busy supplier again without using up its attempts", async () => {
    let busy = 4;
    const h = harness({ quote: (id) => (id === "alphaflow-research" && busy-- > 0 ? { status: 409, body: { error: "provider_busy" } } : null) });
    const run = await h.start();
    let r = await h.adv(run.id);
    for (let i = 0; i < 4; i++) {
      r = await h.adv(run.id);
      expect(r.phase).toBe("quoting");
    }
    r = await h.adv(run.id);
    expect(r.phase).toBe("waiting");
    expect(r.quotes.slice(1).every((q) => q.status === "submitted")).toBe(true);
  });
});

describe("seating the guest", () => {
  function clients(o: { approved?: boolean; guestWei?: bigint; code?: Hex; buyerWei?: bigint; receipt?: "success" | "reverted" | "timeout" }) {
    const sends: { what: string; nonce: number }[] = [];
    const waited: Hex[] = [];
    const c = {
      address: ADDRESSES.guestRfqOwner,
      publicClient: {
        readContract: async () => o.approved ?? false,
        getCode: async () => o.code,
        getBalance: async ({ address }: { address: Address }) => (address === GUEST ? (o.guestWei ?? 0n) : (o.buyerWei ?? 10n ** 18n)),
        getTransactionCount: async () => 7,
        getGasPrice: async () => 1n,
        waitForTransactionReceipt: async ({ hash: x }: { hash: Hex }) => {
          waited.push(x);
          if (o.receipt === "timeout") throw new Error("timeout");
          return { status: o.receipt ?? "success" };
        },
      },
      walletClient: {
        writeContract: async (p: { nonce: number }) => (sends.push({ what: "approve", nonce: p.nonce }), hash("approve")),
        sendTransaction: async (p: { nonce: number }) => (sends.push({ what: "fund", nonce: p.nonce }), hash("fund")),
      },
    } as unknown as SeatClients;
    return { c, sends, waited };
  }
  const none: GuestSeatTxs = { approveTx: null, fundTx: null };

  it("sends both once with consecutive nonces; a retry waits for them instead of sending again", async () => {
    const saved: GuestSeatTxs[] = [];
    const first = clients({ receipt: "timeout" });
    await expect(seatGuest(first.c, GUEST, none, async (t) => void saved.push(t))).rejects.toThrow("timeout");
    expect(first.sends).toEqual([{ what: "approve", nonce: 7 }, { what: "fund", nonce: 8 }]);
    expect(saved).toEqual([{ approveTx: hash("approve"), fundTx: null }, { approveTx: hash("approve"), fundTx: hash("fund") }]);

    const retry = clients({});
    await seatGuest(retry.c, GUEST, saved[1]!, async () => { throw new Error("must not send"); });
    expect(retry.sends).toEqual([]);
    expect(retry.waited).toEqual([hash("approve"), hash("fund")]);
  });

  it("does nothing for a seated guest, and refuses when the buyer is short of gas or a transaction reverted", async () => {
    const seated = clients({ approved: true, guestWei: 10n ** 15n });
    await seatGuest(seated.c, GUEST, none, async () => {});
    expect([...seated.sends, ...seated.waited]).toEqual([]);
    const poor = clients({ buyerWei: 1n });
    await expect(seatGuest(poor.c, GUEST, none, async () => {})).rejects.toMatchObject({ code: "buyer_out_of_gas" });
    expect(poor.sends).toEqual([]);
    const contract = clients({ code: "0x60" });
    await expect(seatGuest(contract.c, GUEST, none, async () => {})).rejects.toMatchObject({ code: "prepare_failed" });
    expect(contract.sends).toEqual([]);
    await expect(seatGuest(clients({ receipt: "reverted" }).c, GUEST, none, async () => {})).rejects.toMatchObject({ code: "prepare_reverted" });
  });
});

describe("one seller wallet, two RFQ contracts", () => {
  it("shares one lease (one nonce sequence) but keeps separate journals", async () => {
    const j = createMemoryProviderJournal();
    const seller = HOSTED_PROVIDERS[0]!.sellerAddress;
    const a = await j.acquire(97, ADDRESSES.rfq, seller);
    await a!.store.save("main");
    expect(await j.acquire(97, ADDRESSES.guestRfq, seller)).toBeNull();
    await a!.release();
    const b = await j.acquire(97, ADDRESSES.guestRfq, seller);
    expect(b!.store.snapshot).toBeNull();
    await b!.release();
  });
});

describe("guest routes", () => {
  it("accepts only an address, ignores anything else and stores no price", async () => {
    const h = harness();
    const res = await guestRunStartResponse(post("", { address: GUEST, price: "1230000", key: "0xdead" }), { deps: h.deps });
    expect(res.status).toBe(201);
    const text = (await res.text()) + h.writes.join();
    expect(text).not.toContain("1230000");
    expect(text).not.toContain("0xdead");
  });

  it("refuses addresses that already have a role", async () => {
    const h = harness();
    for (const address of [undefined, "0x12", "0x0000000000000000000000000000000000000000", ADDRESSES.guestRfq, ADDRESSES.guestRfqOwner, HOSTED_PROVIDERS[2]!.sellerAddress.toLowerCase()]) {
      expect((await guestRunStartResponse(post("", { address }, "203.0.113.10"), { deps: h.deps })).status).toBe(400);
    }
    expect(guestAddress(GUEST)).toBe(GUEST);
    // A wrong checksum is normalised: viem's encoder would refuse it after the run had started.
    expect(isAddress(guestAddress(`0x${"aB".repeat(20)}`)!)).toBe(true);
  });

  it("resumes the same guest, tells another one to wait, and enforces the per-visitor quota", async () => {
    const h = harness();
    const ip = "203.0.113.11";
    const first = await (await guestRunStartResponse(post("", { address: GUEST }, ip), { deps: h.deps })).json();
    const again = await guestRunStartResponse(post("", { address: GUEST }, ip), { deps: h.deps });
    expect(again.status).toBe(200);
    const other = await guestRunStartResponse(post("", { address: OTHER }, ip), { deps: h.deps });
    expect(other.status).toBe(409);
    expect(await other.json()).toMatchObject({ error: "seat_taken", run: { id: first.run.id } });
    // Leaving before the auction opens costs no quota, but the seat cannot be held that way all day.
    for (let i = 1; i < START_ATTEMPTS_PER_RUN * GUEST_PER_CLIENT_DAILY_LIMIT; i++) {
      h.pass(GUEST_ABANDONED_MS / 1000 + 1);
      expect((await guestRunStartResponse(post("", { address: GUEST }, ip), { deps: h.deps })).status).toBe(201);
    }
    h.pass(GUEST_ABANDONED_MS / 1000 + 1);
    const over = await guestRunStartResponse(post("", { address: OTHER }, ip), { deps: h.deps });
    expect(over.status).toBe(429);
    expect(await over.json()).toMatchObject({ error: "quota_exhausted", scope: "starts" });
  });

  it("reports the guest limits, and pauses when the demo buyer is out of gas", async () => {
    const get = () => new Request("https://x.test/api/procurement/guest-run", { headers: { "x-forwarded-for": "203.0.113.12" } });
    expect(await (await guestRunStatusResponse(get(), { deps: harness().deps })).json()).toMatchObject({ available: true, perClientDailyLimit: GUEST_PER_CLIENT_DAILY_LIMIT });
    const dry = harness({ buyerHasGas: false });
    expect(await (await guestRunStatusResponse(get(), { deps: dry.deps })).json()).toMatchObject({ available: false, reason: "buyer_out_of_gas" });
    expect((await guestRunStartResponse(post("", { address: GUEST }, "203.0.113.13"), { deps: dry.deps })).status).toBe(503);
  });

  it("is off without the demo buyer's key", async () => {
    vi.stubEnv("STIPEND_GUEST_OWNER_KEY", "");
    expect(guestRunConfig({ providersReady: () => true })).toEqual({ available: false, reason: "operator_not_configured" });
    expect((await guestRunStartResponse(post("", { address: GUEST }, "203.0.113.14"))).status).toBe(503);
    expect((await guestRunAdvanceResponse(post("/advance", { runId: "guest00001" }, "203.0.113.14"))).status).toBe(503);
    vi.unstubAllEnvs();
  });
});

describe("guest market constants", () => {
  it("every configured address has a valid checksum (viem refuses to call a contract otherwise)", () => {
    for (const [name, address] of Object.entries(ADDRESSES)) expect(isAddress(address, { strict: true }), name).toBe(true);
  });

  it("match the deployment record and stay inside the allowance even across a period boundary", () => {
    expect(ADDRESSES.guestRfq.toLowerCase()).toBe(deployed.rfq.toLowerCase());
    expect(ADDRESSES.guestRfqOwner.toLowerCase()).toBe(deployed.owner.toLowerCase());
    expect(2 * GUEST_RUN_DAILY_LIMIT).toBeLessThanOrEqual(deployed.allowance.maxPaymentsPerPeriod);
    // A payment is the lowest of at least two bids, so at most a hosted supplier's highest bid.
    expect(2 * GUEST_RUN_DAILY_LIMIT * Number(SEALED_BID_MAX)).toBeLessThanOrEqual(Number(deployed.allowance.periodCap) * 1e6);
    expect(Number(SEALED_BID_MAX)).toBeLessThan(Number(deployed.allowance.perTxCap) * 1e6);
  });

  it("the price range the page tells visitors is the suppliers' real one", () => {
    const page = readFileSync(new URL("../components/procurement/guest-auction.tsx", import.meta.url), "utf8");
    expect(page).toContain(`between ${Number(SEALED_BID_MIN) / 1e6 === 1.2 ? "1.20" : "?"} and ${(Number(SEALED_BID_MAX) / 1e6).toFixed(2)}`);
  });
});

describe("guest session (browser)", () => {
  it("round-trips, and treats malformed storage as no session", () => {
    const s = newGuestSession(1_400_000n);
    expect(parseGuestSession(JSON.stringify(s))).toEqual(s);
    expect(newGuestSession(1n).key).not.toBe(s.key);
    for (const bad of [null, "", "{", "{}", JSON.stringify({ ...s, key: "0x1" }), JSON.stringify({ ...s, price: "-1" })]) expect(parseGuestSession(bad)).toBeNull();
    expect(parseGuestSession(JSON.stringify({ ...s, runId: "../x", quoteTx: 5 }))).toMatchObject({ runId: null, quoteTx: null });
  });

  it("starts again with the same wallet when the first answer was lost, and with a new one after an auction", () => {
    const lost = newGuestSession(1_400_000n);
    expect(sessionToStart(lost, 1_500_000n)).toEqual({ ...lost, price: "1500000" });
    expect(sessionToStart({ ...lost, runId: "guest00001" }, 1n).key).not.toBe(lost.key);
    expect(sessionToStart(null, 1n).runId).toBeNull();
  });

  it("explains a zero payout only by a strictly lower rival bid (the guest wins ties)", () => {
    const base = { quoted: true, price: 1_400_000n, payout: 0n, rivalPaid: false };
    expect(guestVerdict({ ...base, payout: 1_400_000n, rivals: [1_400_000n] })).toBe("won");
    expect(guestVerdict({ ...base, rivals: [1_390_000n, 1_800_000n] })).toBe("lost");
    expect(guestVerdict({ ...base, rivals: [1_400_000n, 1_800_000n] })).toBe("unpaid");
    // Rivals' bids withheld: a paid rival still means outbid; otherwise the page must not claim that nobody was paid.
    expect(guestVerdict({ ...base, rivals: [], rivalPaid: true })).toBe("lost");
    expect(guestVerdict({ ...base, rivals: [] })).toBe("unexplained");
    expect(guestVerdict({ ...base, quoted: false, rivals: [1n] })).toBe("no_bid");
  });
});
