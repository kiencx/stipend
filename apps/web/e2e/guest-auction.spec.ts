/**
 * /try with a mocked API (no chain writes, no quota used): every state a visitor can land in, on desktop and phone.
 * Real rounds on chain 97 are recorded in docs/v4/EVIDENCE-AND-BENCHMARKS.md. GUEST_SHOTS=<dir> also saves screenshots.
 */
import { existsSync } from "node:fs";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { decodeFunctionData, encodeFunctionResult, multicall3Abi, parseAbi } from "viem";
import type { Hex } from "viem";

/** A bid waits for 4.6 MB of encryption keys from Zama: 5 to 15 s alone, more with several browsers at once. */
const KEYS_MS = 60_000;
const KEY = `0x${"11".repeat(32)}`; // throwaway test key, never funded
const GUEST = "0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A";
const h = (c: string) => `0x${c.repeat(64)}`;
const ALPHA = { providerId: "alphaflow-research", providerName: "AlphaFlow Research (Hosted Demo Provider)", seller: "0x21789dc925Fb23f42998aBA55848F1a9B8b064f3" };
const MERIDIAN = { providerId: "meridian-onchain", providerName: "Meridian Onchain Desk (Hosted Demo Provider)", seller: "0x6bEfDc670E25466205104d1a6397370C9241e090" };
const YOU = { providerId: "guest", providerName: "You (guest seller)", seller: GUEST };
const now = () => Math.floor(Date.now() / 1000);
const quota = { usedToday: 1, dailyLimit: 10, yourRemaining: 3, resetsAt: "2026-12-24T00:00:00.000Z" };

function run(patch: Record<string, unknown> = {}, o: { guestQuoted?: boolean; winner?: string } = {}) {
  const q = (s: typeof YOU, ok: boolean) => ({ ...s, status: ok ? "submitted" : "error", txHash: ok ? h("a") : null, httpStatus: 200, error: null, attempts: 1 });
  return {
    version: 1, id: "testrun0001", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), phase: "done", outcome: "delivered", cancelReason: null,
    chainId: 97, rfqAddress: "0x337c2C18108630f3bd5cDA90cDdD7884DD61242C", specText: "x", specHash: h("1"), orderRef: h("2"), pricing: "first_price", rfqId: "9",
    deadline: now() - 30, settleBy: now() + 3000, sellers: [YOU, ALPHA, MERIDIAN], txs: { open: h("b"), settle: h("c"), cancel: null }, pendingTx: null,
    txAttempts: { open: 1, settle: 1, cancel: 0 }, quotes: [q(YOU, o.guestQuoted ?? true), q(ALPHA, true), q(MERIDIAN, true)], onChainQuoteCount: 3,
    deliveries: [ALPHA, MERIDIAN].map((p) => ({ ...p, status: p.providerId === o.winner ? "delivered" : "zero_payout", httpStatus: 200, reason: null, attempts: 1 })),
    report: null, chainTime: now(), error: null, steps: 6, guest: { seller: GUEST, approveTx: h("d"), fundTx: h("e"), prepareAttempts: 1 },
    sealedBids: { bids: [{ ...ALPHA, price: "1510000", quoted: true }, { ...MERIDIAN, price: "1330000", quoted: true }], lowestBidder: null, revealedAt: "" },
    ...patch,
  };
}

const BUYER = "0x2b3C0dFe036eeCDBCD36A6f3ebD010de340484F2";
const rfqAbi = parseAbi([
  "function getRfq(uint256) view returns (uint8 status, uint8 pricing, uint48 deadline, uint8 quoteCount, bytes32 specHash, address[] sellers)",
  "function getEncryptedRfq(uint256) view returns (bytes32[] quotes, bytes32 received, bytes32[] isWinner, bytes32[] payouts)",
  "function getRfqBinding(uint256) view returns (uint256 boundAllowanceId, uint64 boundEpoch, uint48 settleBy, uint64[] sellerEpochs)",
  "function getEncryptedState(uint256) view returns (bytes32 perTxCap, bytes32 periodCap, bytes32 spentInPeriod, bytes32 lifetimeSpent)",
  "function persistAllowed(bytes32 handle, address account) view returns (bool)",
]);
/** StipendRFQ (guest) and Stipend: each may use the numbers it stores. */
const CONTRACTS: string[] = ["0x337c2C18108630f3bd5cDA90cDdD7884DD61242C", "0xBe8293BCe85F65208AbDe0F28611B377a4A7fDeA"];
const SELLERS = [GUEST, ALPHA.seller, MERIDIAN.seller] as Hex[];
/** Auction #32 (lib/rfq/past-auction.ts). */
const PAST_SELLERS = ["0x6c2f888D0c6E8191D0EecA1f96bFD9d50dE5D401", ALPHA.seller, MERIDIAN.seller] as Hex[];
const LIMITS = ["b", "c"];
/** A well-formed euint64 handle of chain 97: Zama's library rejects any other before it asks for permission. */
const ct = (c: string) => `0x${c.repeat(42)}ff${"61".padStart(16, "0")}0500` as Hex;
const HANDLES = { quotes: ["1", "2", "3"], received: "4", isWinner: ["5", "6", "7"], payouts: ["8", "9", "a"] };
const RPCS = /bsc-testnet-rpc\.publicnode\.com|data-seed-prebsc|bsc-testnet\.drpc\.org/;
/**
 * Answers the page's chain reads for auction #9 with the grants StipendRFQ makes. `down()` true: every RPC refuses.
 * `passZama`: the library's own reads (contract versions, key contexts) go to the real chain 97.
 */
async function mockChain(page: Page, down: () => boolean = () => false, sellers = SELLERS, passZama = false) {
  const isOurs = (data: Hex) => {
    try {
      return Boolean(decodeFunctionData({ abi: [...rfqAbi, ...multicall3Abi], data }));
    } catch {
      return false;
    }
  };
  const answer = (data: Hex): Hex => {
    let call;
    try {
      call = decodeFunctionData({ abi: [...rfqAbi, ...multicall3Abi], data });
    } catch {
      return "0x"; // the encryption library's own warm-up reads: not part of these tests
    }
    const { functionName, args } = call;
    if (functionName === "aggregate3") {
      const results = args[0].map((c) => ({ success: true, returnData: answer(c.callData) }));
      return encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result: results });
    }
    if (functionName === "getRfq") return encodeFunctionResult({ abi: rfqAbi, functionName, result: [2, 1, 1, 3, h("1") as Hex, sellers] });
    if (functionName === "getEncryptedRfq") {
      const all = (x: string[]) => x.map((c) => ct(c));
      return encodeFunctionResult({ abi: rfqAbi, functionName, result: [all(HANDLES.quotes), ct(HANDLES.received), all(HANDLES.isWinner), all(HANDLES.payouts)] });
    }
    if (functionName === "getRfqBinding") return encodeFunctionResult({ abi: rfqAbi, functionName, result: [19n, 1n, 1, [1n, 1n, 1n]] });
    if (functionName === "getEncryptedState") return encodeFunctionResult({ abi: rfqAbi, functionName, result: [ct(LIMITS[0]!), ct(LIMITS[1]!), ct("d"), ct("e")] });
    if (functionName !== "persistAllowed") throw new Error(`unexpected call ${functionName}`);
    const [handle, account] = args;
    const who = sellers.findIndex((s) => s.toLowerCase() === account.toLowerCase());
    const mine = who >= 0 && [HANDLES.quotes[who], HANDLES.payouts[who]].some((c) => ct(c!) === handle);
    const buyers = account === BUYER && [...LIMITS, HANDLES.received, ...HANDLES.isWinner].some((c) => ct(c) === handle);
    return encodeFunctionResult({ abi: rfqAbi, functionName, result: mine || buyers || CONTRACTS.includes(account) });
  };
  await page.route(RPCS, async (route) => {
    if (down()) return route.fulfill({ status: 400, headers: { "access-control-allow-origin": "*" }, json: { error: "down" } });
    const body = route.request().postDataJSON() as { id: number; method: string; params: [{ data: Hex }] } | { id: number; method: string; params: [{ data: Hex }] }[];
    if (passZama && !Array.isArray(body) && !(body.method === "eth_call" && isOurs(body.params[0].data))) return route.continue();
    const one = (b: { id: number; method: string; params: [{ data: Hex }] }) => ({ jsonrpc: "2.0", id: b.id, result: b.method === "eth_call" ? answer(b.params[0].data) : "0x61" });
    return route.fulfill({ headers: { "access-control-allow-origin": "*" }, json: Array.isArray(body) ? body.map(one) : one(body) });
  });
}
const readableRows = (page: Page) => page.locator('[data-testid^="role-row-"][data-readable="true"]').evaluateAll((els) => els.map((e) => e.getAttribute("data-testid")!.slice(9)));

type Start = { code: number; body: object; delayMs?: number };

/** `start` as a function answers the n-th start request; null drops the connection. */
async function open(page: Page, o: { status?: object; run?: object; start?: Start | ((n: number) => Start | null); session?: object; calls?: string[] }) {
  let starts = 0;
  await page.route("**/api/procurement/guest-run**", async (route) => {
    const req = route.request();
    o.calls?.push(`${req.method()} ${new URL(req.url()).pathname} ${req.postData() ?? ""}`);
    if (req.url().endsWith("/advance")) return route.fulfill({ json: { busy: false, run: o.run, serverTime: now() } });
    const start = req.method() === "POST" && typeof o.start === "function" ? o.start(++starts) : (o.start as Start | undefined);
    if (start === null) return route.abort();
    if (start?.delayMs) await new Promise((r) => setTimeout(r, start.delayMs));
    if (req.method() === "POST") return route.fulfill({ status: start?.code ?? 201, json: start?.body ?? { started: true, run: o.run, serverTime: now() } });
    return route.fulfill({ json: { available: true, quota, run: null, serverTime: now(), ...o.status } });
  });
  if (o.session) {
    const s = { key: KEY, price: "1290000", runId: "testrun0001", quoteTx: h("a"), quoteHandle: h("f"), payout: null, ...o.session };
    await page.addInitScript((v) => sessionStorage.setItem("stipend.guestSeller.v1", v), JSON.stringify(s));
  }
  await page.goto("/try");
}

for (const [name, viewport] of [["desktop", { width: 1440, height: 900 }], ["phone", { width: 390, height: 844 }]] as const) {
  test.describe(name, () => {
    test.use({ viewport });
    test.setTimeout(60_000);
    test.afterEach(async ({ page }, info) => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      if (process.env.GUEST_SHOTS) await page.screenshot({ path: `${process.env.GUEST_SHOTS}/${name}-${info.title.replace(/\W+/g, "-").slice(0, 40)}.png`, fullPage: true });
    });

    test("form: checks the price and sends only an address", async ({ page }) => {
      const calls: string[] = [];
      await open(page, { calls, run: run({ phase: "preparing", rfqId: null, deadline: null, txs: { open: null, settle: null, cancel: null }, sealedBids: null }, {}) });
      const start = page.getByTestId("guest-start");
      await page.getByLabel(/Your price/).fill("1,000");
      await expect(start).toBeDisabled();
      await page.getByLabel(/Your price/).fill("1,234567"); // a decimal comma: some phone keypads have no dot key
      await start.click();
      await expect(page.getByTestId("guest-auction")).toBeVisible({ timeout: KEYS_MS });
      const post = calls.find((c) => c.startsWith("POST /api/procurement/guest-run {"))!;
      expect(Object.keys(JSON.parse(post.slice(post.indexOf("{"))))).toEqual(["address"]);
      expect(calls.join()).not.toMatch(/1[.,]?234567/);
    });

    test("form: leads to a room, but not while a bid is under way", async ({ page }) => {
      await open(page, { run: run({ phase: "preparing", rfqId: null, deadline: null, txs: { open: null, settle: null, cancel: null }, sealedBids: null }, {}) });
      const room = page.getByTestId("guest-open-room");
      await room.click();
      await expect(page.getByTestId("room-form")).toBeVisible();
      await expect(page).toHaveURL(/\/try\?friends$/);
      await page.getByRole("button", { name: "Bid against the demo suppliers" }).click();
      await expect(room).toBeVisible();
      await page.getByTestId("guest-start").click();
      await expect(room).toHaveCount(0);
    });

    test("before a bid: a finished auction by role, without calling it the visitor's", async ({ page }) => {
      await mockChain(page, () => false, PAST_SELLERS);
      await open(page, {});
      const past = page.getByTestId("past-auction");
      await expect(past.getByTestId("role-count")).toHaveText("Can decrypt 4 of 10");
      await expect(past.getByTestId("role-row-received")).toContainText("1.25");
      await expect(past).not.toContainText(/1\.37|1\.52/); // the buyer never learns a losing price
      await expect(past.getByRole("tab")).toHaveText(["Buyer", "Winner", "Losing seller", "Outsider"]);
      await past.getByRole("tab", { name: "Losing seller" }).click();
      expect(await readableRows(page)).toEqual(["bid-1", "payout-1"]);
      await expect(past.getByTestId("role-row-bid-1")).toContainText("1.52");
    });

    test("bidding open", async ({ page }) => {
      await open(page, { session: {}, run: run({ phase: "waiting", outcome: null, deadline: now() + 70, txs: { open: h("b"), settle: null, cancel: null }, sealedBids: null }) });
      await expect(page.getByText(/Bidding closes in/)).toBeVisible();
      await expect(page.getByText("Your bid is on chain, encrypted")).toBeVisible();
      await expect(page.getByTestId("past-auction").getByRole("heading")).toHaveText(["While you wait: a finished auction", "The buyer's spending limits", "Bids", "Payouts", "Settlement"]);
    });

    test("won", async ({ page }) => {
      await open(page, { session: { payout: "1290000" }, run: run() });
      await expect(page.getByTestId("guest-result")).toHaveAttribute("data-verdict", "won");
      await expect(page.getByTestId("past-auction")).toHaveCount(0); // the visitor's own auction takes its place
      await expect(page.getByTestId("guest-result")).not.toContainText("the same price");
    });

    test("won on equal bids", async ({ page }) => {
      await open(page, { session: { payout: "1330000", price: "1330000" }, run: run() });
      await expect(page.getByTestId("guest-result")).toHaveAttribute("data-verdict", "won");
      await expect(page.getByTestId("guest-result")).toContainText("bid the same price: equal bids go to the earlier seat");
    });

    test("lost", async ({ page }) => {
      await open(page, { session: { payout: "0", price: "1700000" }, run: run({}, { winner: "meridian-onchain" }) });
      await expect(page.getByTestId("guest-result")).toHaveAttribute("data-verdict", "lost");
      await page.getByTestId("guest-friends").click();
      await expect(page.getByRole("heading", { name: "Bid against your friends" })).toBeVisible();
      await page.reload();
      await expect(page.getByTestId("room-form")).toBeVisible();
      await page.getByRole("button", { name: "Bid against the demo suppliers" }).click();
      await page.getByTestId("guest-again").click();
      await expect(page.getByTestId("guest-bid-form")).toBeVisible();
    });

    test("the settled auction as each role: won", async ({ page }) => {
      await mockChain(page);
      await open(page, { session: { payout: "1290000" }, run: run() });
      const view = page.getByTestId("role-view");
      await expect(page.getByTestId("role-count")).toHaveText("Can decrypt 4 of 10");
      expect(await readableRows(page)).toEqual(["limit-payment", "limit-period", "received", "winner"]); // the buyer: never a bid
      await expect(view.getByTestId("role-row-limit-payment")).toContainText("not published here");
      await expect(view.getByTestId("role-row-received")).toContainText("1.29");
      await expect(view.getByTestId("role-row-winner")).toContainText("You");
      await view.getByRole("tab", { name: "Winner (you)" }).click();
      expect(await readableRows(page)).toEqual(["bid-0", "payout-0"]);
      await page.keyboard.press("ArrowRight");
      await expect(view.getByRole("tab", { name: "Losing seller" })).toBeFocused();
      expect(await readableRows(page)).toEqual(["bid-1", "payout-1"]);
      await expect(view.getByTestId("role-row-payout-1")).toContainText("0.00");
      await view.getByRole("tab", { name: "Outsider" }).click();
      expect(await readableRows(page)).toEqual([]);
      await expect(view).not.toContainText(/1\.29|1\.51|1\.33/);
    });

    test("the settled auction as each role: lost", async ({ page }) => {
      await mockChain(page);
      await open(page, { session: { payout: "0", price: "1700000" }, run: run({}, { winner: "meridian-onchain" }) });
      const view = page.getByTestId("role-view");
      await expect(view.getByTestId("role-row-winner")).toContainText("Meridian");
      await expect(view.getByTestId("role-row-received")).toContainText("1.33");
      await expect(view).not.toContainText("1.70"); // the buyer never learns the visitor's losing price
      await view.getByRole("tab", { name: "Losing seller (you)" }).click();
      expect(await readableRows(page)).toEqual(["bid-0", "payout-0"]);
      await expect(view).not.toContainText(/1\.33|1\.51/);
    });

    test("trying to read the others' numbers: refused by the access list, and a failure is never called a refusal", async ({ page }) => {
      let down = true;
      await mockChain(page, () => down, SELLERS, true);
      await open(page, { session: { payout: "0", price: "1700000" }, run: run({}, { winner: "meridian-onchain" }) });
      const box = page.getByTestId("try-read");
      await box.getByTestId("try-read-start").click();
      await expect(box).toContainText("could not be read from the chain", { timeout: KEYS_MS });
      await expect(box).not.toContainText("Refused");
      down = false;
      await box.getByRole("button", { name: "Try again" }).click();
      for (const key of ["bid-1", "bid-2", "limit"]) await expect(box.getByTestId(`try-read-${key}`)).toHaveAttribute("data-outcome", "refused", { timeout: 20_000 });
      // The visitor's own (made up) bid passes the access list, so whatever happens to it next is not a refusal.
      await expect(box.getByTestId("try-read-bid-0")).not.toHaveAttribute("data-outcome", "refused");
      await expect(box.getByTestId("try-read-bid-2")).toContainText("Meridian");
      await expect(box.getByTestId("try-read-verdict")).toContainText("published them after the auction");
      await expect(box).not.toContainText(/1\.33|1\.51/);
    });

    test("the roles say so when the chain cannot be read, and recover", async ({ page }) => {
      let down = true;
      await mockChain(page, () => down);
      await open(page, { session: { payout: "1290000" }, run: run() });
      const view = page.getByTestId("role-view");
      await expect(view.getByText(/could not be read from the chain/)).toBeVisible();
      await expect(view.getByTestId("role-count")).toHaveCount(0);
      down = false;
      await view.getByRole("button", { name: "Try again" }).click();
      await expect(page.getByTestId("role-count")).toHaveText("Can decrypt 4 of 10");
    });

    test("a slow decryption is explained, with what the published bids already imply", async ({ page }) => {
      await page.clock.install();
      await page.route(RPCS, () => {}); // never answers, like a stalled decryption service
      await open(page, { session: { price: "1450000" }, run: run({ outcome: "delivery_incomplete" }) });
      const step = page.getByRole("listitem").filter({ hasText: "Decrypting your own payout" });
      await expect(step).toContainText("(in progress)"); // the run itself is over, this step is not
      await expect(page.getByTestId("guest-expected")).toHaveCount(0);
      await page.clock.fastForward(21_000);
      await expect(step).toContainText("longer than usual");
      await expect(page.getByTestId("guest-expected")).toContainText("It looks like you were outbid");
      await expect(page.getByTestId("guest-expected")).toContainText("1.33");
      await expect(page.getByTestId("guest-result")).toHaveCount(0); // no verdict without the payout
    });

    test("a decryption that keeps failing ends in a retry button, and an equal bid counts as lowest", async ({ page }) => {
      await page.clock.install();
      await mockChain(page, () => true);
      await open(page, { session: { price: "1330000" }, run: run() });
      await expect(page.getByText("Decrypting your own payout")).toBeVisible();
      const retry = page.getByTestId("guest-auction").getByRole("button", { name: "Try again" });
      await expect(async () => {
        await page.clock.fastForward(16 * 60_000);
        await expect(retry).toBeVisible({ timeout: 300 });
      }).toPass({ timeout: 40_000 });
      await expect(page.getByTestId("guest-expected")).toContainText("It looks like you won");
    });

    test("missed the deadline", async ({ page }) => {
      await open(page, { session: { quoteTx: null, quoteHandle: null }, run: run({}, { guestQuoted: false, winner: "meridian-onchain" }) });
      await expect(page.getByTestId("guest-result")).toHaveAttribute("data-verdict", "no_bid");
    });

    test("cancelled", async ({ page }) => {
      await open(page, { session: {}, run: run({ phase: "cancelled", cancelReason: "insufficient_quotes", sealedBids: null }) });
      await expect(page.getByTestId("guest-stopped")).toContainText("Nothing was paid");
    });

    const seated = () => run({ phase: "preparing", rfqId: null, deadline: null, txs: { open: null, settle: null, cancel: null }, sealedBids: null });
    const seatRequests = (calls: string[]) => calls.filter((c) => c.startsWith("POST /api/procurement/guest-run {"));

    test("asks for a seat only once the encryption keys are loaded", async ({ page }) => {
      const calls: string[] = [];
      let release = () => {};
      const held = new Promise<void>((r) => (release = r));
      await page.route("**/v2/keyurl", async (route) => {
        await held;
        await route.continue();
      });
      await open(page, { calls, run: seated() });
      const start = page.getByTestId("guest-start");
      await start.click();
      await expect(page.getByText(/Your auction opens when they are ready/)).toBeVisible();
      await expect(start).toHaveText("Preparing encryption…");
      await page.getByRole("button", { name: "Cancel" }).click();
      await expect(start).toBeEnabled();
      expect(await page.evaluate(() => sessionStorage.getItem("stipend.guestSeller.v1"))).toBeNull();
      await start.click();
      await page.waitForTimeout(1_500);
      expect(seatRequests(calls)).toEqual([]);
      release();
      await expect(page.getByTestId("guest-auction")).toBeVisible({ timeout: KEYS_MS });
      expect(seatRequests(calls)).toHaveLength(1);
    });

    test("keys that cannot be loaded start nothing, and trying again carries on", async ({ page }) => {
      const calls: string[] = [];
      let down = true;
      await page.route("**/v2/keyurl", (route) => (down ? route.abort() : route.continue()));
      await open(page, { calls, run: seated() });
      await page.getByTestId("guest-start").click();
      const failed = page.getByText(/The encryption keys could not be loaded, so no auction was started/);
      await expect(failed).toBeVisible();
      expect(seatRequests(calls)).toEqual([]);
      down = false;
      await failed.getByRole("button", { name: "Try again" }).click();
      await expect(page.getByTestId("guest-auction")).toBeVisible({ timeout: KEYS_MS });
      expect(seatRequests(calls)).toHaveLength(1);
    });

    test("queued behind another visitor", async ({ page }) => {
      const other = run({ phase: "waiting", deadline: now() + 60, sealedBids: null, txs: { open: h("b"), settle: null, cancel: null } });
      await open(page, { run: other, start: { code: 409, body: { error: "seat_taken", run: other, serverTime: now() } } });
      await page.getByTestId("guest-start").click();
      await expect(page.getByText(/Another visitor is bidding right now/)).toBeVisible();
      await page.getByRole("button", { name: "Leave the queue" }).click();
      await expect(page.getByTestId("guest-start")).toBeEnabled();
    });

    test("a reload before the answer arrived resumes with the same wallet", async ({ page }) => {
      const calls: string[] = [];
      await open(page, { calls, session: { runId: null, quoteTx: null, quoteHandle: null }, run: run({ phase: "preparing", rfqId: null, deadline: null, txs: { open: null, settle: null, cancel: null }, sealedBids: null }) });
      await expect(page.getByTestId("guest-auction")).toBeVisible({ timeout: KEYS_MS });
      expect(calls.find((c) => c.startsWith("POST /api/procurement/guest-run {"))).toContain(GUEST);
    });

    test("keeps its place when a request fails, and never drives an absent visitor's run", async ({ page }) => {
      const calls: string[] = [];
      const other = run({ id: "otherrun001", phase: "preparing", rfqId: null, deadline: null, sealedBids: null, txs: { open: null, settle: null, cancel: null } });
      const mine = run({ phase: "preparing", rfqId: null, deadline: null, txs: { open: null, settle: null, cancel: null }, sealedBids: null });
      const answers: (Start | null)[] = [{ code: 409, body: { error: "seat_taken", run: other } }, null, { code: 409, body: { error: "busy" } }, { code: 503, body: { error: "storage_unavailable" } }];
      await open(page, { calls, run: mine, start: (n) => (n <= 4 ? answers[n - 1]! : { code: 201, body: { started: true, run: mine } }) });
      await page.getByTestId("guest-start").click();
      await expect(page.getByText(/Another visitor is bidding right now/)).toBeVisible();
      await expect(page.getByTestId("guest-auction")).toBeVisible({ timeout: KEYS_MS });
      expect(calls.filter((c) => c.includes("otherrun001"))).toEqual([]);
      expect(new Set(calls.filter((c) => c.startsWith("POST /api/procurement/guest-run {"))).size).toBe(1); // one wallet throughout
    });

    for (const late of ["seat_taken", "seated"] as const) {
      test(`leaving the queue ignores a late answer: ${late}`, async ({ page }) => {
        const calls: string[] = [];
        const empty = { rfqId: null, deadline: null, sealedBids: null, txs: { open: null, settle: null, cancel: null } };
        const other = run({ id: "otherrun001", phase: "preparing", ...empty });
        const taken = { code: 409, body: { error: "seat_taken", run: other } };
        const second = late === "seated" ? { code: 201, body: { started: true, run: run({ phase: "preparing", ...empty }) } } : taken;
        // /advance would answer that the run ahead is over: a page still watching it would now ask in a loop.
        await open(page, { calls, run: { ...other, phase: "done" }, start: (n) => (n === 1 ? taken : { ...second, delayMs: 1_200 }) });
        const second$ = page.waitForRequest((r) => r.method() === "POST" && r.url().endsWith("/guest-run") && calls.filter((c) => c.includes("address")).length >= 1);
        await page.getByTestId("guest-start").click();
        await second$;
        await page.getByRole("button", { name: "Leave the queue" }).click();
        await page.waitForTimeout(300);
        const before = calls.length;
        await page.waitForTimeout(4_500);
        await expect(page.getByTestId("guest-start")).toBeEnabled();
        await expect(page.getByTestId("guest-auction")).toHaveCount(0);
        expect(await page.evaluate(() => sessionStorage.getItem("stipend.guestSeller.v1"))).toBeNull();
        expect(calls.length - before).toBeLessThanOrEqual(1);
        expect(calls.filter((c) => c.includes("/advance"))).toEqual([]);
      });
    }

    test("queued while the previous auction settles", async ({ page }) => {
      const other = run({ phase: "waiting", deadline: now() - 40, sealedBids: null, txs: { open: h("b"), settle: null, cancel: null } });
      await open(page, { run: other, start: { code: 409, body: { error: "seat_taken", run: other, serverTime: now() } } });
      await page.getByTestId("guest-start").click();
      await expect(page.getByText(/previous auction is being settled/)).toBeVisible();
    });

    test("quota used up", async ({ page }) => {
      await open(page, { status: { quota: { ...quota, yourRemaining: 0 } } });
      await expect(page.getByText(/used your guest auctions for today/)).toBeVisible();
      await expect(page.getByTestId("guest-start")).toBeDisabled();
    });

    test("paused", async ({ page }) => {
      await open(page, { status: { available: false, quota: null } });
      await expect(page.getByText(/Guest bidding is paused/)).toBeVisible();
    });
  });
}

for (const engine of ["chromium", "webkit", "firefox"] as const) {
  test(`${engine}: typing replaces the pre-filled price, a second click keeps the caret`, async ({ playwright, baseURL }) => {
    test.skip(!existsSync(playwright[engine].executablePath()), `${engine} is not installed`);
    const browser = await playwright[engine].launch();
    try {
      const page = await browser.newPage({ baseURL });
      await open(page, {});
      const price = page.getByLabel(/Your price/);
      await expect(page.getByTestId("guest-start")).toBeEnabled(); // hydrated
      await price.click();
      await page.keyboard.type("1.20");
      await expect(price).toHaveValue("1.20");
      await price.click();
      await page.keyboard.press("End");
      await page.keyboard.type("5");
      await expect(price).toHaveValue("1.205");
      await page.getByRole("heading", { level: 1 }).click();
      await price.focus(); // as the Tab key does
      await page.keyboard.type("1.31");
      await expect(price).toHaveValue("1.31");
    } finally {
      await browser.close();
    }
  });
}

test.describe("touch device", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  test("the price field is at least 16 px, so iOS Safari does not zoom in on it", async ({ page }) => {
    await open(page, {});
    const field = page.getByLabel(/Your price/);
    await expect(field).toBeVisible();
    expect(await field.evaluate((e) => parseFloat(getComputedStyle(e).fontSize))).toBeGreaterThanOrEqual(16);
  });
});
