// Leak Lab, live, on chain 97: the injected wallet (DEPLOYER_PRIVATE_KEY from the root .env) funds the throwaway owner
// with one transaction; the page runs both negotiations and sweeps the leftover gas back. Writes the run to
// e2e/results/leak-lab-live.json, and with LEAK_LAB_RECORD=1 also to lib/leak-lab/recorded-run.json (the recording the
// page replays for visitors without a wallet). Screenshots: screenshots/s05-leak-lab-live-*.png.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { formatEther, parseEther } from "viem";
import type { Hex } from "viem";
import { connectWallet, injectWallet } from "./wallet";

const HERE = dirname(fileURLToPath(import.meta.url));
process.loadEnvFile(join(HERE, "../../../.env"));
const KEY = process.env.DEPLOYER_PRIVATE_KEY as Hex;
const RPC = process.env.BNB_SMART_CHAIN_TESTNET_RPC_URL || "https://bsc-testnet-rpc.publicnode.com";
const SHOTS = join(HERE, "../screenshots");

async function shoot(page: Page, name: string) {
  mkdirSync(SHOTS, { recursive: true });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: join(SHOTS, `${name}-desktop.png`), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(SHOTS, `${name}-mobile.png`), fullPage: true });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth);
  await page.setViewportSize({ width: 1440, height: 900 });
  return overflow;
}

test("live Leak Lab run: public allowance overpays, Stipend pays list price", async ({ page }) => {
  const w = await injectWallet(page, KEY, RPC);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message.slice(0, 200)));
  page.on("console", (m) => {
    if (m.type() === "error" && !/402|Payment Required/.test(m.text())) errors.push(m.text().slice(0, 200));
  });
  const before = await w.pub.getBalance({ address: w.address });

  await page.goto("/leak-lab");
  await page.getByRole("tab", { name: /Run it live/ }).click();
  const panel = page.getByTestId("live-panel");
  await connectWallet(panel, page);
  const run = panel.getByTestId("run-live");
  // Live mode before any run: both columns wait; nothing from the recording shows as done.
  const doneInColumns = page.locator('[data-testid^="column-"] [data-status="done"], [data-testid^="line-"][data-status="done"]');
  await expect(page.getByTestId("column-public")).toContainText("waiting");
  await expect(doneInColumns).toHaveCount(0);
  await expect(page.getByTestId("lab-result")).toHaveCount(0);
  await expect(run).toBeEnabled({ timeout: 240_000 }); // FHE warm-up
  const t0 = Date.now();
  await run.click();
  // Right after the click, before the funding transaction confirms: every step is waiting or running, none done.
  await expect(page.getByTestId("line-fund")).toHaveAttribute("data-status", /pending|running/);
  await expect(doneInColumns).toHaveCount(0);
  await expect(page.getByTestId("step-mint")).toHaveAttribute("data-status", "pending");
  await expect(page.getByTestId("line-fund")).toHaveAttribute("data-status", "done", { timeout: 120_000 });

  await expect(page.getByTestId("bot-public")).toBeVisible({ timeout: 240_000 });
  await expect(page.getByTestId("quote-public")).toHaveText("45.00");
  await expect(page.getByTestId("bot-stipend")).toBeVisible();
  await expect(page.getByTestId("decrypt-refusal")).toContainText("Decryption refused");
  await expect(page.getByTestId("decrypt-refusal")).toContainText("not authorized to decrypt");
  await expect(page.getByTestId("quote-stipend")).toHaveText("4.00");

  const result = page.getByTestId("lab-result");
  await expect(result).toBeVisible({ timeout: 300_000 });
  await expect(page.getByTestId("public-paid")).toHaveText("45.00");
  await expect(page.getByTestId("stipend-paid")).toHaveText("4.00");
  await expect(page.getByTestId("step-sweep")).toHaveCount(0); // the sweep is shown as a line, not a column step
  await expect(page.getByTestId("line-sweep")).toHaveAttribute("data-status", "done", { timeout: 120_000 });
  const ms = Date.now() - t0;

  await panel.locator("summary").click();
  const json = JSON.parse((await page.getByTestId("run-json").textContent())!) as { stipend: { bot: { read: { acl: { seller: boolean } } } }; steps: { id: string; txHash?: string }[] };
  expect(json.stipend.bot.read.acl.seller).toBe(false);
  expect(JSON.stringify(json)).not.toMatch(/"secret"/);
  expect(json.steps.filter((s) => s.txHash).length).toBeGreaterThanOrEqual(9);

  const overflow = await shoot(page, "s05-leak-lab-live");
  expect(overflow).toBeLessThanOrEqual(390);

  const after = await w.pub.getBalance({ address: w.address });
  const out = { at: new Date().toISOString(), ms, funder: w.address, spent: formatEther(before - after), walletTxs: w.txs, run: json, pageErrors: errors };
  mkdirSync(join(HERE, "results"), { recursive: true });
  writeFileSync(join(HERE, "results/leak-lab-live.json"), JSON.stringify(out, null, 2));
  if (process.env.LEAK_LAB_RECORD === "1") writeFileSync(join(HERE, "../lib/leak-lab/recorded-run.json"), `${JSON.stringify(json, null, 2)}\n`);
  console.log(JSON.stringify({ ms, spent: out.spent, steps: json.steps }, null, 2));
  expect(before - after).toBeLessThan(parseEther("0.0006"));
  expect(errors).toEqual([]);
});
