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
import { AUCTIONS_PER_DAY, FRIENDS_BIDDING_SECONDS, FRIENDS_MAX_PRICE } from "@/lib/rfq/live-run-limits";
import { AGENT_RUN, AGENT_STEPS, sinceStart } from "@/lib/rfq/agent-run";
import { assertPaidAsBid, guestVerdict, newGuestSession, parseGuestSession, sessionToStart } from "@/lib/rfq/guest-session";
import { HOSTED_PROVIDERS } from "@/lib/server/demo-providers";
import { createMemoryProviderJournal } from "@/lib/server/provider-journal";
import { SEALED_BID_MAX, SEALED_BID_MIN } from "@/lib/server/provider-prices";
import { GUEST_ABANDONED_MS, GUEST_SELLER_ID, LiveRunStepError, START_ATTEMPTS_PER_RUN, createLiveRunService, createMemoryLiveRunKv } from "@/lib/server/live-run";
import type { GuestSeatTxs, LiveRun, LiveRunOperator, ProviderCallResult } from "@/lib/server/live-run";
import { GUEST_MARKET, GUEST_RIVALS, guestAddress, guestRunConfig, seatGuest } from "@/lib/server/guest-run";
import type { GuestRunDeps, SeatClients } from "@/lib/server/guest-run";
import { ROOM_HOST_MS, ROOM_PRESENT_MS, ROOM_REPLACE_MS } from "@/lib/server/guest-room";
import type { RoomView } from "@/lib/server/guest-room";
import { guestRoomResponse, guestRunAdvanceResponse, guestRunStartResponse, guestRunStatusResponse } from "@/lib/server/guest-run-routes";

const T0 = Date.UTC(2026, 11, 23, 9, 0, 0);
const GUEST: Address = "0x1111111111111111111111111111111111111111";
const OTHER: Address = "0x2222222222222222222222222222222222222222";
const CONTRACT: Address = "0x5555555555555555555555555555555555555555";
const hash = (l: string): Hex => keccak256(toBytes(l));
const deployed = JSON.parse(readFileSync(new URL("../../../contracts/deployments/97-guest.json", import.meta.url), "utf8")) as {
  rfq: string;
  owner: string;
  allowance: { perTxCap: string; periodCap: string; maxPaymentsPerPeriod: number; periodSeconds: number };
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

/** Low enough to reach in a test: production's limits are out of any visitor's reach (live-run-limits.ts). */
const PER_CLIENT = 5;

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
      return { rfqId: 3n, allowanceId: 19n, orderRef: p.orderRef!, pricing: "first_price", deadline: p.deadline, settleBy: p.settleBy!, txHash: hash("open"), blockNumber: 1n };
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
    market: { ...GUEST_MARKET, perClientDailyLimit: PER_CLIENT },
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
    dailyLimit: 30,
    clientSalt: "s".repeat(64),
    startLockRetries: 1,
    buyerHasGas: async () => o.buyerHasGas ?? true,
    hasCode: async (a) => a === CONTRACT,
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
    for (let i = 1; i < START_ATTEMPTS_PER_RUN * PER_CLIENT; i++) {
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
    expect(await (await guestRunStatusResponse(get(), { deps: harness().deps })).json()).toMatchObject({ available: true, perClientDailyLimit: PER_CLIENT });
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

  it("match the deployment record and no visitor can reach a daily limit: more auctions are paid for than fit in a day", () => {
    expect(ADDRESSES.guestRfq.toLowerCase()).toBe(deployed.rfq.toLowerCase());
    expect(ADDRESSES.guestRfqOwner.toLowerCase()).toBe(deployed.owner.toLowerCase());
    expect(GUEST_MARKET.perClientDailyLimit).toBe(AUCTIONS_PER_DAY);
    expect(AUCTIONS_PER_DAY).toBeLessThanOrEqual(deployed.allowance.maxPaymentsPerPeriod);
    expect(AUCTIONS_PER_DAY * GUEST_MARKET.biddingSeconds).toBeGreaterThan(deployed.allowance.periodSeconds); // one at a time
    // A payment is the lowest of at least two bids, so at most a hosted supplier's highest bid.
    expect(AUCTIONS_PER_DAY * Number(SEALED_BID_MAX)).toBeLessThanOrEqual(Number(deployed.allowance.periodCap) * 1e6);
    expect(Number(SEALED_BID_MAX)).toBeLessThan(Number(deployed.allowance.perTxCap) * 1e6);
  });

  it("the page keeps its word: the recorded Claude run, the suppliers' real price range, and no bid to an auction that would not pay it as asked", async () => {
    const page = readFileSync(new URL("../components/procurement/guest-auction.tsx", import.meta.url), "utf8");
    expect(page).toContain(`between ${Number(SEALED_BID_MIN) / 1e6 === 1.2 ? "1.20" : "?"} and ${(Number(SEALED_BID_MAX) / 1e6).toFixed(2)}`);
    const seller = (pricing: RfqPublicRecord["pricing"]) => ({ getRfq: async (rfqId: bigint) => ({ rfqId, pricing }) as unknown as RfqPublicRecord });
    await expect(assertPaidAsBid(seller("first_price"), 9n)).resolves.toBeUndefined();
    await expect(assertPaidAsBid(seller("second_price"), 9n)).rejects.toThrow("your bid was not sent");

    const live = JSON.parse(readFileSync(new URL(`../../../${AGENT_RUN.record}`, import.meta.url), "utf8"));
    const toolNames: Record<string, string> = {
      listProvidersTool: "stipend_rfq_list_providers",
      createRequestTool: "stipend_rfq_create_request",
      requestQuotesTool: "stipend_rfq_request_quotes",
      settleTool: "stipend_rfq_settle",
      receiptTool: "stipend_rfq_receipt",
      retrieveServiceTool: "stipend_rfq_retrieve_service",
    };
    expect(String(live.rfqId)).toBe(AGENT_RUN.rfqId);
    expect(live.model).toEqual(["claude-opus-5-5"]);
    expect(AGENT_STEPS.map((s) => [s.tool, s.at])).toEqual(live.tools.map((t: { k: string; time: string }) => [toolNames[t.k], t.time]));
    const events = live.verification as { event: string; escrowReceived?: string; payout?: string; txs?: { hash: string }[] }[];
    expect(Number(events.find((e) => e.event === "ownerResult")?.escrowReceived)).toBe(Number(AGENT_RUN.paid));
    expect(Number(events.find((e) => e.event === "sellerVerified")?.payout)).toBe(Number(AGENT_RUN.paid));
    const recorded = events.find((e) => e.event === "verified")!.txs!.map((t) => t.hash);
    for (const tx of AGENT_STEPS.flatMap((s) => s.txs)) expect(recorded).toContain(tx);
    expect(sinceStart(AGENT_STEPS.at(-1)!.at)).toBe("2:08");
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

const THIRD: Address = "0x3333333333333333333333333333333333333333";
const FOURTH: Address = "0x4444444444444444444444444444444444444444";

describe("friends auction", () => {
  it("seats only the friends, calls no supplier and publishes no bid", async () => {
    const h = harness();
    const out = await h.svc.start("a", [GUEST, OTHER, THIRD]);
    if (out.kind !== "started") throw new Error(out.kind);
    let r = await h.adv(out.run.id);
    expect(r.phase).toBe("quoting");
    expect(h.calls.prepare).toEqual([GUEST, OTHER, THIRD]);
    expect(h.c.sellers).toEqual([GUEST, OTHER, THIRD]);
    expect(r.guest).toBeUndefined();
    expect(r.deadline! - Math.floor(T0 / 1000)).toBe(FRIENDS_BIDDING_SECONDS);

    r = await h.adv(r.id);
    expect(r.phase).toBe("waiting");
    h.c.quoted.add(OTHER.toLowerCase());
    r = await h.adv(r.id); // bidding still open: the page can already show who has bid
    expect(r.quotes.map((q) => q.status)).toEqual(["pending", "submitted", "pending"]);
    h.c.quoted.add(GUEST.toLowerCase());
    h.pass(FRIENDS_BIDDING_SECONDS + 1);
    for (let i = 0; i < 6 && r.phase !== "done"; i++) r = await h.adv(r.id);
    expect(r).toMatchObject({ phase: "done", outcome: "settled", sealedBids: null, deliveries: [] });
    expect(r.quotes.map((q) => q.status)).toEqual(["submitted", "submitted", "error"]);
    expect(h.calls.provider).toEqual([]);
  });

  it("cancels when fewer than two friends bid", async () => {
    const h = harness();
    const out = await h.svc.start("a", [GUEST, OTHER]);
    if (out.kind !== "started") throw new Error(out.kind);
    let r = await h.adv(out.run.id);
    r = await h.adv(r.id);
    h.c.quoted.add(GUEST.toLowerCase());
    h.pass(FRIENDS_BIDDING_SECONDS + 1);
    for (let i = 0; i < 6 && r.phase !== "cancelled"; i++) r = await h.adv(r.id);
    expect(r).toMatchObject({ phase: "cancelled", outcome: "insufficient_quotes" });
    expect(h.calls.settle).toBe(0);
  });

  it("goes on with the seat that failed, without paying for the others again", async () => {
    let fail = true;
    const h = harness({
      prepare: async (g, _sent, onSent) => {
        if (g === OTHER && fail) throw new Error("rpc");
        await onSent({ approveTx: hash(`approve-${g}`), fundTx: hash(`fund-${g}`) });
      },
    });
    const out = await h.svc.start("a", [GUEST, OTHER, THIRD]);
    if (out.kind !== "started") throw new Error(out.kind);
    expect((await h.adv(out.run.id)).phase).toBe("preparing");
    fail = false;
    expect((await h.adv(out.run.id)).phase).toBe("quoting");
    expect(h.calls.prepare).toEqual([GUEST, OTHER, OTHER, THIRD]);
  });

  it("does not begin another seat late in a step, so the function cannot be killed while sending", async () => {
    const h = harness({ prepare: async () => { h.pass(26); } });
    const out = await h.svc.start("a", [GUEST, OTHER]);
    if (out.kind !== "started") throw new Error(out.kind);
    expect((await h.adv(out.run.id)).phase).toBe("preparing");
    expect(h.calls.prepare).toEqual([GUEST]);
    expect((await h.adv(out.run.id)).phase).toBe("opening");
    expect((await h.adv(out.run.id)).phase).toBe("quoting");
    expect(h.calls.prepare).toEqual([GUEST, OTHER]);
  });

  it("the highest price the page allows fits the allowance", () => {
    const usdc = (s: string) => BigInt(Math.round(Number(s) * 1e6));
    expect(FRIENDS_MAX_PRICE <= usdc(deployed.allowance.perTxCap)).toBe(true);
    expect(FRIENDS_MAX_PRICE * BigInt(AUCTIONS_PER_DAY) <= usdc(deployed.allowance.periodCap)).toBe(true);
  });
});

describe("waiting room", () => {
  let visitors = 0;
  const at = (h: ReturnType<typeof harness>) => {
    let n = 0;
    const home = `198.51.100.${++visitors}`; // the rate limiter is shared by all tests
    return async (body: Record<string, unknown>, ip = home) => {
      const res = await guestRoomResponse(post("/room", body, ip), { deps: h.deps, newRoomId: () => `room${String(++n).padStart(5, "0")}` });
      return { status: res.status, data: (await res.json()) as { room?: RoomView; run?: LiveRun | null; behind?: LiveRun | null; error?: string } };
    };
  };
  const seats = (r: { data: { room?: RoomView } }) => r.data.room!.seats.map((s) => `${s.you ? "you" : "other"}:${s.present}`);

  it("starts by itself when the third person is there, and gives everyone the same run", async () => {
    const h = harness();
    const room = at(h);
    const made = await room({ address: GUEST }, "203.0.113.51");
    const roomId = made.data.room!.id;
    expect(made.data.room).toMatchObject({ host: true, capacity: 3, runId: null });
    expect(JSON.stringify(made.data)).not.toContain(GUEST); // addresses are not shown before they are public on chain
    const second = await room({ address: OTHER, roomId }, "203.0.113.52");
    expect(second.data).toMatchObject({ room: { host: false, runId: null }, run: null });
    expect(seats(second)).toEqual(["other:true", "you:true"]);
    const third = await room({ address: THIRD, roomId, price: "1234567" }, "203.0.113.53"); // a price would be ignored
    expect(third.data.run?.friends?.map((f) => f.seller)).toEqual([GUEST, OTHER, THIRD]);
    const host = await room({ address: GUEST, roomId }, "203.0.113.51");
    expect(host.data.run?.id).toBe(third.data.run!.id);
    expect(await room({ address: FOURTH, roomId }, "203.0.113.54")).toMatchObject({ status: 409, data: { error: "room_started" } });
    expect(h.writes.join()).not.toContain("1234567");
  });

  it("waits for people who are away, and starts when they are back", async () => {
    const h = harness();
    const room = at(h);
    const roomId = (await room({ address: GUEST })).data.room!.id;
    await room({ address: OTHER, roomId });
    h.pass(ROOM_PRESENT_MS / 1000 + 1);
    const third = await room({ address: THIRD, roomId });
    expect(seats(third)).toEqual(["other:false", "other:false", "you:true"]);
    expect(third.data.run).toBeNull();
    await room({ address: OTHER, roomId });
    expect((await room({ address: GUEST, roomId })).data.run?.phase).toBe("preparing");
  });

  it("only the host can start with two", async () => {
    const h = harness();
    const room = at(h);
    const roomId = (await room({ address: GUEST })).data.room!.id;
    expect((await room({ address: GUEST, roomId, start: true })).data.run).toBeNull(); // alone
    expect((await room({ address: OTHER, roomId, start: true })).data.run).toBeNull();
    expect((await room({ address: GUEST, roomId, start: true })).data.run?.friends).toHaveLength(2);
  });

  it("gives an abandoned seat to the next arrival, but never the host's", async () => {
    const h = harness();
    const room = at(h);
    const roomId = (await room({ address: GUEST })).data.room!.id;
    await room({ address: OTHER, roomId });
    h.pass(ROOM_PRESENT_MS / 1000 + 1); // the others are away, so the full room does not start
    await room({ address: THIRD, roomId });
    expect(await room({ address: FOURTH, roomId })).toMatchObject({ status: 409, data: { error: "room_full" } });
    h.pass((ROOM_REPLACE_MS - ROOM_PRESENT_MS) / 1000);
    const fourth = await room({ address: FOURTH, roomId });
    expect(seats(fourth)).toEqual(["other:false", "other:true", "you:true"]);
    expect((await room({ address: GUEST, roomId })).data.run?.friends?.map((f) => f.seller)).toEqual([GUEST, THIRD, FOURTH]);
  });

  it("a dead seat does not block the host from starting with whoever is there", async () => {
    const h = harness();
    const room = at(h);
    const roomId = (await room({ address: GUEST })).data.room!.id;
    await room({ address: OTHER, roomId }); // opened inside a chat app, then again in the browser
    h.pass(ROOM_PRESENT_MS / 1000 + 1);
    await room({ address: THIRD, roomId });
    expect((await room({ address: GUEST, roomId })).data.run).toBeNull();
    expect((await room({ address: GUEST, roomId, start: true })).data.run?.friends?.map((f) => f.seller)).toEqual([GUEST, THIRD]);
    expect(await room({ address: OTHER, roomId })).toMatchObject({ status: 409, data: { error: "room_started" } });
  });

  it("a host who is gone for minutes loses the room to the next person", async () => {
    const h = harness();
    const room = at(h);
    const roomId = (await room({ address: GUEST })).data.room!.id;
    await room({ address: OTHER, roomId });
    h.pass(ROOM_HOST_MS / 1000 + 1);
    expect((await room({ address: OTHER, roomId })).data.room).toMatchObject({ host: true, seats: [{ you: true, present: true }] });
    await room({ address: THIRD, roomId });
    expect((await room({ address: GUEST, roomId })).data.run?.friends?.map((f) => f.seller)).toEqual([OTHER, THIRD, GUEST]);
  });

  it("does not start when the buyer ran out of gas while people waited", async () => {
    const h = harness();
    const room = at(h);
    const roomId = (await room({ address: GUEST })).data.room!.id;
    await room({ address: OTHER, roomId });
    h.deps.buyerHasGas = async () => false;
    expect(await room({ address: THIRD, roomId })).toMatchObject({ status: 503, data: { error: "guest_run_unavailable" } });
    expect(await h.svc.currentRun()).toBeNull();
  });

  it("tells each person whose daily limit is used up", async () => {
    const h = harness();
    const room = at(h);
    const roomId = (await room({ address: GUEST })).data.room!.id;
    await room({ address: OTHER, roomId });
    for (let i = 0; i < PER_CLIENT; i++) await h.deps.kv.incr(`stipend:guest:quota:v1:2026-12-23:${JSON.parse(h.writes.findLast((w) => w.includes('"client"'))!).client}`, 999);
    const friend = await room({ address: THIRD, roomId });
    expect(friend).toMatchObject({ status: 429, data: { message: expect.stringMatching(/^The host of this room/) } });
    expect((await room({ address: GUEST, roomId })).data).toMatchObject({ message: "You have used your guest auctions for today." });
  });

  it("a request still under way when somebody leaves does not seat them again", async () => {
    const h = harness();
    const room = at(h);
    const roomId = (await room({ address: GUEST })).data.room!.id;
    await room({ address: OTHER, roomId, leave: true }); // overtook the first request
    expect((await room({ address: OTHER, roomId })).data).toEqual({ left: true });
    expect(seats(await room({ address: GUEST, roomId }))).toEqual(["you:true"]);
    expect((await room({ address: THIRD, roomId })).status).toBe(200); // the same person, with a new wallet
  });

  it("refuses a contract before anybody's seat is paid, and counts every room that was paid for", async () => {
    const h = harness({ prepare: async (g) => { if (g === THIRD) throw new Error("code appeared later"); } });
    const room = at(h);
    expect((await room({ address: CONTRACT })).status).toBe(400);
    const roomId = (await room({ address: GUEST })).data.room!.id;
    expect((await room({ address: CONTRACT, roomId })).status).toBe(400);
    await room({ address: OTHER, roomId });
    let r = (await room({ address: THIRD, roomId })).data.run!;
    for (let i = 0; i < 5 && r.phase !== "failed"; i++) r = await h.adv(r.id);
    expect(r).toMatchObject({ phase: "failed", error: { code: "prepare_failed" } });
    expect((await h.svc.quota("nobody")).usedToday).toBe(1); // once, although no auction opened
  });

  it("waits behind another visitor's auction, then starts", async () => {
    const h = harness();
    const solo = await h.start(FOURTH, "someone");
    await h.adv(solo.id);
    const room = at(h);
    const roomId = (await room({ address: GUEST })).data.room!.id;
    await room({ address: OTHER, roomId });
    const waiting = await room({ address: THIRD, roomId });
    expect(waiting.data).toMatchObject({ run: null, behind: { id: solo.id }, room: { runId: null } });
    let r = await h.adv(solo.id);
    h.pass(GUEST_MARKET.biddingSeconds + 1);
    for (let i = 0; i < 6 && r.phase !== "done"; i++) r = await h.adv(solo.id);
    for (const address of [GUEST, OTHER]) await room({ address, roomId });
    expect((await room({ address: THIRD, roomId })).data.run?.friends).toHaveLength(3);
  });

  it("starts once although all three ask at the same moment", async () => {
    const h = harness();
    const room = at(h);
    const roomId = (await room({ address: GUEST })).data.room!.id;
    await room({ address: OTHER, roomId });
    const all = await Promise.all([THIRD, GUEST, OTHER].map((address) => room({ address, roomId })));
    expect(new Set(all.map((r) => r.data.run?.id).filter(Boolean)).size).toBe(1);
    expect(h.writes.filter((k) => k.startsWith("stipend:guest:charge"))).toHaveLength(1);
  });

  it("finds its run again when the room could not be saved after the start", async () => {
    const h = harness();
    const room = at(h);
    const roomId = (await room({ address: GUEST })).data.room!.id;
    await room({ address: OTHER, roomId });
    const setIfHolder = h.deps.kv.setIfHolder;
    let lost = false;
    h.deps.kv.setIfHolder = async (l, t, k, v, ttl) => {
      if (!lost && k.includes(":room:") && !v.includes('"runId":null')) return !(lost = true);
      return setIfHolder(l, t, k, v, ttl);
    };
    expect((await room({ address: THIRD, roomId })).data.error).toBe("busy");
    expect((await room({ address: THIRD, roomId })).data).toMatchObject({ run: { id: "guest00001" }, room: { runId: "guest00001" } });
  });

  it("closes with its host, frees a leaver's seat, and refuses bad input", async () => {
    const h = harness();
    const room = at(h);
    const roomId = (await room({ address: GUEST })).data.room!.id;
    await room({ address: OTHER, roomId });
    await room({ address: OTHER, roomId, leave: true });
    expect(seats(await room({ address: GUEST, roomId }))).toEqual(["you:true"]);
    await room({ address: GUEST, roomId, leave: true });
    expect(await room({ address: OTHER, roomId })).toMatchObject({ status: 404, data: { error: "room_not_found" } });
    expect((await room({ address: OTHER, roomId: "nope" })).status).toBe(404);
    expect((await room({ address: OTHER, roomId: 7 })).status).toBe(400);
    expect((await room({ address: GUEST_RIVALS[0]!.sellerAddress })).status).toBe(400);
  });

  it("counts against the host's daily limit, and limits rooms that never start", async () => {
    const h = harness();
    const room = at(h);
    for (let i = 0; i < START_ATTEMPTS_PER_RUN * PER_CLIENT; i++) expect((await room({ address: GUEST }, "203.0.113.60")).status).toBe(200);
    expect(await room({ address: GUEST }, "203.0.113.60")).toMatchObject({ status: 429, data: { error: "quota_exhausted", scope: "starts" } });
    for (let i = 0; i < PER_CLIENT; i++) {
      const roomId = (await room({ address: GUEST }, "203.0.113.61")).data.room!.id;
      await room({ address: OTHER, roomId }, "203.0.113.62");
      let r = (await room({ address: GUEST, roomId, start: true }, "203.0.113.61")).data.run!;
      h.c.holder = 0n;
      for (let k = 0; k < 9 && r.phase !== "cancelled"; k++) {
        r = await h.adv(r.id);
        if (r.phase === "waiting") h.pass(FRIENDS_BIDDING_SECONDS + 1);
      }
      expect(r.phase).toBe("cancelled");
      h.c.quoted.clear();
    }
    expect(await room({ address: GUEST }, "203.0.113.61")).toMatchObject({ status: 429, data: { error: "quota_exhausted", scope: "client" } });
    expect((await room({ address: OTHER }, "203.0.113.62")).status).toBe(200); // the friend's own limit is untouched
  });
});
