/**
 * /try with friends, with a mocked API (no chain writes, no quota used): the waiting room and the auction in it, on
 * desktop and phone. The server side is covered by test/guest-run.test.ts. GUEST_SHOTS=<dir> also saves screenshots.
 */
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

const KEY = `0x${"11".repeat(32)}`; // throwaway test key, never funded
const ME = "0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A";
const ROOM = "room-abc_123";
const h = (c: string) => `0x${c.repeat(64)}`;
const KEYS_MS = 60_000;
const now = () => Math.floor(Date.now() / 1000);
type Seat = { you: boolean; present: boolean };
const you: Seat = { you: true, present: true };
const other = (present = true): Seat => ({ you: false, present });
const room = (seats: Seat[], o: object = {}) => ({ id: ROOM, capacity: 3, seats, host: seats[0]!.you, runId: null, ...o });

function run(patch: Record<string, unknown> = {}, submitted = [true, true, true]) {
  const sellers = [`0x${"2".repeat(40)}`, ME, `0x${"3".repeat(40)}`].map((seller, i) => ({ providerId: `guest-${i + 1}`, providerName: `Seller ${i + 1}`, seller }));
  return {
    version: 1, id: "friendrun01", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), phase: "done", outcome: "settled", cancelReason: null, chainId: 97,
    rfqAddress: "0x337c2C18108630f3bd5cDA90cDdD7884DD61242C", specText: "x", specHash: h("1"), orderRef: h("2"), pricing: "first_price", rfqId: "30", deadline: now() - 30, settleBy: now() + 3000,
    sellers, txs: { open: h("b"), settle: h("c"), cancel: null }, pendingTx: null, txAttempts: { open: 1, settle: 1, cancel: 0 },
    quotes: sellers.map((s, i) => ({ ...s, status: submitted[i] ? "submitted" : "pending", txHash: null, httpStatus: null, error: null, attempts: 0 })),
    onChainQuoteCount: 3, deliveries: [], report: null, chainTime: now(), error: null, steps: 5, sealedBids: null,
    friends: sellers.map((s) => ({ seller: s.seller, approveTx: h("d"), fundTx: h("e"), prepareAttempts: 1, seated: true })), ...patch,
  };
}

type Answer = { code?: number; body: object };
/** `rooms` answers the n-th room request; the last one repeats. */
async function open(page: Page, o: { url?: string; rooms?: Answer[]; run?: object; session?: object }) {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  let n = 0;
  /** The page of an invited friend makes its own wallet: put it in the seat the fixtures call ME. */
  const seated = (body: object) => JSON.parse(JSON.stringify(body).replaceAll(ME, String(calls[0]?.body.address ?? ME))) as object;
  await page.route("**/api/procurement/guest-run**", async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname.replace("/api/procurement/guest-run", "");
    if (req.method() === "POST") calls.push({ path, body: req.postDataJSON() as Record<string, unknown> });
    if (path === "/room") {
      const a = o.rooms![Math.min(n++, o.rooms!.length - 1)]!;
      return route.fulfill({ status: a.code ?? 200, json: seated({ run: null, behind: null, serverTime: now(), ...a.body }) });
    }
    if (path === "/advance") return route.fulfill({ json: seated({ busy: false, run: o.run, serverTime: now() }) });
    return route.fulfill({ json: { available: true, quota: { usedToday: 1, dailyLimit: 30, yourRemaining: 5, resetsAt: "2026-12-26T00:00:00.000Z" }, run: null, serverTime: now() } });
  });
  if (o.session) {
    const s = { key: KEY, price: "1290000", roomId: ROOM, runId: null, quoteTx: null, quoteHandle: null, payout: null, ...o.session };
    await page.addInitScript((v) => sessionStorage.setItem("stipend.guestSeller.v1", v), JSON.stringify(s));
  }
  await page.goto(o.url ?? "/try");
  return calls;
}
const inAuction = { runId: "friendrun01", quoteTx: h("a"), quoteHandle: h("f") };

for (const [name, viewport] of [["desktop", { width: 1440, height: 900 }], ["phone", { width: 390, height: 844 }]] as const) {
  test.describe(name, () => {
    test.use({ viewport });
    test.setTimeout(90_000); // each test loads the real encryption keys
    test.afterEach(async ({ page }, info) => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      if (process.env.GUEST_SHOTS) await page.screenshot({ path: `${process.env.GUEST_SHOTS}/room-${name}-${info.title.replace(/\W+/g, "-").slice(0, 40)}.png`, fullPage: true });
    });

    test("the host opens a room, shares its link and may start with two", async ({ page }) => {
      const calls = await open(page, { url: "/try?friends", rooms: [{ body: { room: room([you]) } }, { body: { room: room([you]) } }, { body: { room: room([you, other()]) } }], run: run() });
      await expect(page.getByTestId("room-form")).toContainText("rooms take prices up to 2.00"); // a rule of the page, not of the buyer
      await page.getByLabel(/Your price/).fill("2.01");
      await expect(page.getByTestId("room-submit")).toBeDisabled(); // above what the buyer's limits can always pay
      await page.getByLabel(/Your price/).fill("1.234567");
      await page.getByTestId("room-submit").click();
      const lobby = page.getByTestId("room-lobby");
      await expect(lobby.getByLabel("Invite link")).toHaveValue(new RegExp(`/try\\?room=${ROOM}$`), { timeout: KEYS_MS });
      await expect(page).toHaveURL(new RegExp(`room=${ROOM}`));
      await expect(page.getByTestId("room-start")).toHaveCount(0); // alone
      await expect(lobby.getByText(/Trying this alone\?/)).toBeVisible();
      await expect(lobby.getByText("Seat 2: here, with a price")).toBeVisible({ timeout: 10_000 });
      await page.getByTestId("room-start").click();
      await expect.poll(() => calls.at(-1)!.body.start).toBe(true);
      expect(Object.keys(calls[0]!.body)).toEqual(["address"]);
      expect(new Set(calls.map((c) => c.body.address)).size).toBe(1);
      expect(JSON.stringify(calls)).not.toMatch(/1[.,]?234567/); // the price never leaves the browser
    });

    test("an invited friend takes a seat and lands in the auction", async ({ page }) => {
      const open_ = run({ phase: "waiting", outcome: null, deadline: now() + 5, txs: { open: h("b"), settle: null, cancel: null } }, [true, false, false]);
      const calls = await open(page, { url: `/try?room=${ROOM}`, rooms: [{ body: { room: room([other(), you, other(false)]) } }, { body: { room: room([other(), you, other()], { runId: "friendrun01" }), run: open_ } }], run: open_ });
      await expect(page.getByRole("heading", { name: "You are invited to bid" })).toBeVisible();
      await page.getByTestId("room-submit").click();
      await expect(page.getByText("Seat 3: away")).toBeVisible({ timeout: KEYS_MS });
      await expect(page.getByTestId("room-start")).toHaveCount(0); // only the host's
      await expect(page.getByTestId("guest-auction")).toBeVisible({ timeout: 15_000 });
      await expect(page.getByText("1 of 2 rivals have bid, also encrypted")).toBeVisible();
      expect(calls[0]).toMatchObject({ path: "/room", body: { roomId: ROOM } });
      expect(JSON.parse((await page.evaluate(() => sessionStorage.getItem("stipend.guestSeller.v1")))!)).toMatchObject({ roomId: ROOM, runId: "friendrun01" });
    });

    test("a reload in the room keeps the seat", async ({ page }) => {
      const calls = await open(page, { url: `/try?room=${ROOM}`, session: {}, rooms: [{ body: { room: room([other(), you]) } }] });
      await expect(page.getByTestId("room-lobby")).toBeVisible({ timeout: KEYS_MS });
      expect(calls[0]!.body).toEqual({ address: ME, roomId: ROOM });
      await page.getByRole("button", { name: "Leave" }).click();
      await expect(page.getByRole("heading", { name: "You are invited to bid" })).toBeVisible(); // may come back with another price
      await expect(page).toHaveURL(new RegExp(`room=${ROOM}`));
      await expect.poll(() => calls.some((c) => c.body.leave === true)).toBe(true);
      expect(await page.evaluate(() => sessionStorage.getItem("stipend.guestSeller.v1"))).toBeNull();
    });

    test("a full or closed room says so and offers a new one", async ({ page }) => {
      await open(page, { url: `/try?room=${ROOM}`, rooms: [{ code: 409, body: { error: "room_full", message: "All three seats in this room are taken." } }] });
      await page.getByTestId("room-submit").click();
      await expect(page.getByText("All three seats in this room are taken.")).toBeVisible({ timeout: KEYS_MS });
      await page.getByRole("button", { name: "Open my own room" }).click();
      await expect(page.getByRole("heading", { name: "Bid against your friends" })).toBeVisible();
      await expect(page).toHaveURL(/\/try\?friends$/);
      await page.getByRole("button", { name: "Bid against the demo suppliers" }).click();
      await expect(page.getByTestId("guest-bid-form")).toBeVisible();
      await expect(page).toHaveURL(/\/try$/);
    });

    test("a dead seat does not keep the host from starting", async ({ page }) => {
      const calls = await open(page, { url: `/try?room=${ROOM}`, session: {}, rooms: [{ body: { room: room([you, other(false), other()]) } }] });
      await expect(page.getByText("Seat 2: away")).toBeVisible({ timeout: KEYS_MS });
      await page.getByTestId("room-start").click();
      await expect.poll(() => calls.at(-1)!.body.start).toBe(true);
    });

    test("waits behind another auction, and its host keeps that one moving", async ({ page }) => {
      const ahead = { ...run({ phase: "waiting", deadline: now() + 60 }), id: "otherrun001" };
      const calls = await open(page, { url: `/try?room=${ROOM}`, session: {}, rooms: [{ body: { room: room([you, other(), other()]), behind: ahead } }], run: ahead });
      await expect(page.getByText(/Another auction is running/)).toBeVisible({ timeout: KEYS_MS });
      await expect.poll(() => calls.some((c) => c.path === "/advance" && c.body.runId === "otherrun001"), { timeout: 15_000 }).toBe(true);
      await expect(page.getByTestId("guest-auction")).toHaveCount(0);
    });

    test("won", async ({ page }) => {
      await open(page, { session: { ...inAuction, payout: "1290000" }, run: run() });
      const result = page.getByTestId("guest-result");
      await expect(result).toHaveAttribute("data-verdict", "won");
      await expect(result).toContainText("1.29");
      await expect(page.getByTestId("role-view").getByRole("tab")).toHaveText(["Buyer", "Winner (you)", "Losing seller", "Outsider"]);
    });

    test("lost: no other price is shown, because nobody has it", async ({ page }) => {
      await open(page, { session: { ...inAuction, payout: "0" }, run: run() });
      const result = page.getByTestId("guest-result");
      await expect(result).toHaveAttribute("data-verdict", "lost");
      await expect(result).toContainText("The chain does not tell you who, or at what price");
      await expect(result.getByRole("table")).toHaveCount(0);
      await page.getByTestId("guest-again").click();
      await expect(page.getByTestId("room-form")).toBeVisible();
    });
  });
}
