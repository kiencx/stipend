// Leak Lab for a visitor WITHOUT a wallet (no injected provider, no transaction): the recorded run is labelled as
// recorded, shows the result and both columns with real transaction links, the step-by-step replay works, and "Ask the
// bot now" repeats the seller bot's reads live (fresh ACL refusal). Also: the landing's one-sentence pitch and its Leak
// Lab call to action, and no horizontal overflow at 390 px. Screenshots: screenshots/s05-leak-lab-recorded-*.png.
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import recorded from "../lib/leak-lab/recorded-run.json" with { type: "json" };

const HERE = dirname(fileURLToPath(import.meta.url));
const SHOTS = join(HERE, "../screenshots");

test("recorded Leak Lab without a wallet", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message.slice(0, 200)));

  await page.goto("/");
  await expect(page.getByTestId("hero-proof")).toContainText("45.00");
  // The home page's own budget box: a typed budget, one below the list price, and a wrong one.
  const heroBudget = page.getByLabel("Give your agent a budget");
  await heroBudget.fill("200");
  await expect(page.getByTestId("hero-proof")).toContainText("180.00");
  await expect(page.getByTestId("hero-proof")).toContainText("4.00");
  await heroBudget.fill("3");
  await expect(page.getByTestId("hero-budget")).toContainText("the agent buys nothing");
  await heroBudget.fill("abc");
  await expect(page.getByTestId("hero-budget")).toContainText("A positive amount");
  await page.getByTestId("cta-leak-lab").click();
  await expect(page).toHaveURL(/\/leak-lab$/);

  // The visitor's own budget: the bot's rule, calculated in the browser.
  const budget = page.getByLabel("Give your agent a budget");
  await expect(page.getByTestId("try-read")).toHaveText("45.00");
  await expect(page.getByTestId("try-sealed")).toHaveText("4.00");
  await budget.fill("200");
  await expect(page.getByTestId("try-read")).toHaveText("180.00");
  await expect(page.getByTestId("try-verdict")).toContainText("176.00 more");
  await budget.fill("4,2");
  await expect(page.getByTestId("try-verdict")).toContainText("gains the seller nothing");
  await budget.fill("3");
  await expect(page.getByTestId("try-verdict")).toContainText("buys nothing");
  await budget.fill("abc");
  await expect(page.getByTestId("try-read")).toHaveText("…");
  await budget.fill("100000");
  await expect(page.getByTestId("try-read")).toHaveText("90,000.00");

  await expect(page.getByTestId("recorded-label")).toContainText("recorded");
  await expect(page.getByTestId("public-paid")).toHaveText("45.00");
  await expect(page.getByTestId("stipend-paid")).toHaveText("4.00");
  await expect(page.getByTestId("quote-public")).toHaveText("45.00");
  await expect(page.getByTestId("quote-stipend")).toHaveText("4.00");
  await expect(page.getByTestId("decrypt-refusal")).toContainText("not authorized to decrypt");
  // Every recorded transaction is linked.
  for (const s of recorded.steps) {
    if ("txHash" in s && s.txHash) await expect(page.locator(`a[href$="${s.txHash}"]`).first()).toBeAttached();
  }

  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: join(SHOTS, "s05-leak-lab-recorded-desktop.png"), fullPage: true });

  // Replay: the page scrolls to the columns, the steps disappear and come back one by one, the two prices at the top
  // reappear when their payments do, then the whole run is shown again.
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.getByTestId("replay").click();
  await expect(page.getByTestId("step-stipend-settle")).toHaveCount(0);
  await expect(page.getByTestId("lab-result-label")).toContainText("Replaying the recorded run");
  await expect(page.getByTestId("public-paid")).toHaveText("…");
  await expect(page.getByTestId("column-public")).toBeInViewport({ timeout: 5_000 });
  await expect(page.getByTestId("step-mint")).toBeVisible();
  await expect(page.getByTestId("public-paid")).toHaveText("45.00", { timeout: 40_000 });
  await expect(page.getByTestId("step-stipend-settle")).toBeVisible({ timeout: 40_000 });
  await expect(page.getByTestId("step-stipend-settle")).toBeInViewport();
  await expect(page.getByTestId("stipend-paid")).toHaveText("4.00");
  await expect(page.getByTestId("lab-result-label")).toContainText("Recorded run ·", { timeout: 10_000 });

  // Ask the bot again, live (server reads chain 97 and tries to decrypt the recorded caps).
  await page.getByTestId("ask-now-button").click();
  await expect(page.getByTestId("ask-now-stipend")).toContainText("refused", { timeout: 60_000 });
  await expect(page.getByTestId("ask-now-stipend")).toContainText("not authorized to decrypt");

  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(400);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: join(SHOTS, "s05-leak-lab-recorded-mobile.png"), fullPage: true });
  await page.goto("/");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({ path: join(SHOTS, "s01-landing-mobile.png"), fullPage: true });
  expect(errors).toEqual([]);
});
