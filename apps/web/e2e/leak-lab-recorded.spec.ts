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
  await expect(page.getByTestId("hero-sentence")).toContainText("price up to it");
  await page.getByTestId("cta-leak-lab").click();
  await expect(page).toHaveURL(/\/leak-lab$/);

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

  // Replay: steps disappear, then come back one by one, then the whole run is shown again.
  await page.getByTestId("replay").click();
  await expect(page.getByTestId("step-stipend-settle")).toHaveCount(0);
  await expect(page.getByTestId("step-mint")).toBeVisible();
  await expect(page.getByTestId("step-stipend-settle")).toBeVisible({ timeout: 40_000 });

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
