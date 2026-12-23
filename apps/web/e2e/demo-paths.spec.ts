// Judge paths that need a wallet but no transaction (the owner key from the root .env only signs nothing here):
//   - the demo agent page in a NEW tab, while the connected wallet already owns allowances whose demo agent keys lived in
//     another tab: it explains why, and "New demo agent and allowance" opens the owner console with the create form open
//     and filled in for a fresh demo agent of this tab;
//   - the owner console folds step 3 once allowances exist ("Create another allowance" opens it);
//   - the FHE keys load once per tab: moving between pages through the site's links keeps them (no second warm-up);
//   - the merchant page answers quickly with its rows and fills the amounts in as the server decrypts them.
import { join } from "node:path";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { connectWallet, injectWallet } from "./wallet";

const HERE = dirname(fileURLToPath(import.meta.url));
process.loadEnvFile(join(HERE, "../../../.env"));
const OWNER_KEY = process.env.DEPLOYER_PRIVATE_KEY as Hex;
const RPC = process.env.BNB_SMART_CHAIN_TESTNET_RPC_URL || "https://bsc-testnet-rpc.publicnode.com";

test("demo agent in a new tab: explains where the keys are and offers a fresh agent", async ({ page }) => {
  const w = await injectWallet(page, OWNER_KEY, RPC);
  await page.goto("/app/agent");
  await connectWallet(page.getByRole("banner"), page);
  const card = page.getByTestId("agent-key-elsewhere");
  await expect(card).toBeVisible({ timeout: 60_000 });
  await expect(card).toContainText(/allowances? #\d+/);
  await expect(card).toContainText("session storage");

  await card.getByTestId("fresh-agent").click();
  await expect(page).toHaveURL(/\/app\?create=demo-agent/);
  const key = (await page.evaluate(() => sessionStorage.getItem("stipend.demoAgentKey.v1"))) as Hex;
  expect(key).toMatch(/^0x[0-9a-f]{64}$/);
  const agent = privateKeyToAccount(key).address;
  const main = page.getByRole("main");
  await expect(main.locator("#agent")).toHaveValue(agent, { timeout: 60_000 });
  await expect(main.locator("#gas")).toHaveValue("0.002");
  await expect(main.locator("#create")).toBeInViewport();
  await expect(main.getByTestId("create-folded")).toHaveCount(0);

  // Without the parameter, step 3 is folded for an owner who already has allowances.
  await page.goto("/app");
  await expect(main.getByTestId("create-folded")).toBeVisible({ timeout: 60_000 });
  await expect(main.locator("#agent")).toHaveCount(0);
  await main.getByTestId("create-another").click();
  await expect(main.locator("#agent")).toBeVisible();
  // The same tab now has a demo agent: the agent page shows its workspace.
  await page.getByRole("navigation", { name: "With your wallet" }).getByRole("link", { name: "Demo agent" }).click();
  await expect(main.getByTestId("agent-address")).toContainText(agent);
  expect(w.txs).toEqual([]);
  expect(w.log.filter((l) => /sendTransaction|sign/i.test(l.method))).toEqual([]);
});

test("the FHE keys load once per tab and survive navigation between pages", async ({ page }) => {
  await page.goto("/app/agent");
  const pill = page.getByRole("banner").getByRole("status");
  await expect(pill).toContainText("Encryption ready", { timeout: 240_000 });
  const ready = await pill.textContent();
  await page.evaluate(() => ((window as unknown as { __sameDocument: boolean }).__sameDocument = true));
  const main = page.getByRole("navigation", { name: "Main", exact: true });
  const wallet = page.getByRole("navigation", { name: "With your wallet" });
  const footer = page.getByRole("contentinfo");
  const steps = [
    [wallet, wallet, "Owner console"],
    [wallet, wallet, "Merchant"],
    [main, main, "Leak Lab"],
    [main, main, "Docs"],
    [footer, wallet, "Owner console"],
    [wallet, wallet, "Demo agent"],
  ] as const;
  for (const [from, shownIn, name] of steps) {
    await from.getByRole("link", { name }).click();
    await expect(shownIn.getByRole("link", { name })).toHaveAttribute("aria-current", "page");
    await expect(pill).toHaveText(ready!); // the same warm-up, not a new one
    await expect(page.getByText("Preparing encryption keys")).toHaveCount(0);
  }
  expect(await page.evaluate(() => (window as unknown as { __sameDocument?: boolean }).__sameDocument)).toBe(true);
});

test("merchant page: rows first, amounts as the server decrypts them", async ({ page }) => {
  const t0 = Date.now();
  await page.goto("/merchant");
  const rows = page.getByTestId("ledger-row").or(page.getByTestId("earlier-row"));
  await expect(rows.first()).toBeVisible({ timeout: 30_000 });
  const firstRowsMs = Date.now() - t0;
  await expect(page.getByText("Decrypting…")).toHaveCount(0, { timeout: 90_000 });
  await expect(page.getByTestId("revenue")).not.toHaveText("…");
  await expect(page.locator("th", { hasText: "Time (UTC)" }).first()).toBeVisible();
  console.log(JSON.stringify({ firstRowsMs, allAmountsMs: Date.now() - t0 }));
});
