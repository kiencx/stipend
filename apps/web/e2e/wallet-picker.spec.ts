// Wallet picker (EIP-6963), no transactions: two wallets announce themselves and the first one owns window.ethereum,
// as with several extensions installed. The picker must list both by name, connect the chosen one (requests reach THAT
// provider), remember it, and let the user switch to the other. Also checked: no CSP violation for the data: icons and
// no horizontal overflow at 390 px with the picker open.
import { join } from "node:path";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import type { Hex } from "viem";
import { generatePrivateKey } from "viem/accounts";
import { injectWallet } from "./wallet";

const HERE = dirname(fileURLToPath(import.meta.url));
process.loadEnvFile(join(HERE, "../../../.env"));
const RPC = process.env.BNB_SMART_CHAIN_TESTNET_RPC_URL || "https://bsc-testnet-rpc.publicnode.com";

const BINANCE = { name: "Binance Wallet", rdns: "com.binance.wallet" };
const METAMASK = { name: "MetaMask", rdns: "io.metamask" };

test("picker lists every announced wallet and connects the chosen one", async ({ page }) => {
  // A fresh key: this test only connects (no transaction, no signature).
  const w = await injectWallet(page, generatePrivateKey() as Hex, RPC, [BINANCE, METAMASK]);
  const csp: string[] = [];
  page.on("console", (m) => {
    if (/content security policy/i.test(m.text())) csp.push(m.text().slice(0, 200));
  });

  await page.goto("/app");
  const main = page.getByRole("main");
  await main.getByRole("button", { name: "Connect wallet" }).click();
  const picker = page.getByTestId("wallet-picker");
  await expect(picker).toBeVisible();
  await expect(picker.getByRole("menuitem")).toHaveCount(2);
  await expect(picker.getByRole("menuitem", { name: "Binance Wallet" })).toBeVisible();
  await expect(picker.getByRole("menuitem", { name: "MetaMask" })).toBeVisible();
  await expect(picker.getByRole("menuitem", { name: "Browser wallet" })).toHaveCount(0);
  // Icons are the wallets' data: URIs and actually render.
  const loaded = await picker.locator("img").evaluateAll((imgs) => imgs.map((i) => (i as HTMLImageElement).complete && (i as HTMLImageElement).naturalWidth > 0));
  expect(loaded).toEqual([true, true]);

  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.setViewportSize({ width: 1440, height: 900 });

  await picker.getByRole("menuitem", { name: "MetaMask" }).click();
  await expect(page.getByTestId("wallet-address").first()).toBeVisible();
  expect(w.usedBy.get(METAMASK.rdns) ?? []).toContain("eth_requestAccounts");
  expect(w.usedBy.get(BINANCE.rdns) ?? []).not.toContain("eth_requestAccounts");
  await page.getByTestId("wallet-address").first().click();
  await expect(page.getByTestId("wallet-name")).toHaveText("via MetaMask");

  // "Disconnect and choose another": the picker reopens, MetaMask first as the last used one; choose Binance Wallet.
  await page.getByRole("menuitem", { name: "Disconnect and choose another" }).click();
  const again = page.getByTestId("wallet-picker");
  await expect(again).toBeVisible();
  await expect(again.getByRole("menuitem").first()).toContainText("MetaMask");
  await expect(again.getByRole("menuitem").first()).toContainText("last used");
  await again.getByRole("menuitem", { name: /Binance Wallet/ }).click();
  await expect(page.getByTestId("wallet-address").first()).toBeVisible();
  expect(w.usedBy.get(BINANCE.rdns) ?? []).toContain("eth_requestAccounts");
  await page.getByTestId("wallet-address").first().click();
  await expect(page.getByTestId("wallet-name")).toHaveText("via Binance Wallet");

  // The choice survives a reload (wagmi reconnects the same wallet).
  await page.reload();
  await expect(page.getByTestId("wallet-address").first()).toBeVisible();
  await page.getByTestId("wallet-address").first().click();
  await expect(page.getByTestId("wallet-name")).toHaveText("via Binance Wallet");

  expect(csp, csp.join("\n")).toEqual([]);
});
