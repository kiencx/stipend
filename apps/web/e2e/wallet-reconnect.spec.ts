// Reconnect behaviour with several wallets (no transactions). Starts from the storage an earlier version of the app left
// behind (wagmi's generic "injected" connection) with two wallets that have both authorized the site:
//   - nothing auto-connects without a remembered choice (no silent pick of the first wallet to announce itself);
//   - after choosing MetaMask, a reload reconnects MetaMask ONLY (one connection), and the address button shows it;
//   - "Disconnect and choose another" disconnects every connection and opens the picker; "Disconnect" disconnects all and nothing
//     reconnects on the next load.
// Plus a wallet without EIP-6963 (only window.ethereum): offered as "Browser wallet", reconnected after a reload.
import { join } from "node:path";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import type { Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { injectWallet } from "./wallet";

const HERE = dirname(fileURLToPath(import.meta.url));
process.loadEnvFile(join(HERE, "../../../.env"));
const RPC = process.env.BNB_SMART_CHAIN_TESTNET_RPC_URL || "https://bsc-testnet-rpc.publicnode.com";

const connectionIds = (page: Page) =>
  page.evaluate(() => {
    const raw = localStorage.getItem("wagmi.store");
    if (!raw) return [] as string[];
    const st = JSON.parse(raw) as { state: { connections: { value: [string, { connector: { id: string } }][] } } };
    return st.state.connections.value.map((v) => v[1].connector.id);
  });

test("several authorized wallets: only the chosen one connects, switch and disconnect cover all", async ({ page }) => {
  const kB = generatePrivateKey() as Hex;
  const kM = generatePrivateKey() as Hex;
  const BIN = { name: "Binance Wallet", rdns: "com.binance.wallet", key: kB };
  const MM = { name: "MetaMask", rdns: "io.metamask", key: kM };
  const w = await injectWallet(page, kM, RPC, [BIN, MM]);
  const mm = privateKeyToAccount(kM).address;
  const bin = privateKeyToAccount(kB).address;
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e).slice(0, 200)));

  await page.goto("/app");
  // Earlier visits: both wallets authorized the site; the old app stored a generic "injected" connection.
  await page.evaluate(async (acct) => {
    const provs: { provider: { request(a: { method: string }): Promise<unknown> } }[] = [];
    window.addEventListener("eip6963:announceProvider", (e) => provs.push((e as CustomEvent).detail));
    window.dispatchEvent(new Event("eip6963:requestProvider"));
    for (const p of provs) await p.provider.request({ method: "eth_requestAccounts" });
    localStorage.clear();
    localStorage.setItem("wagmi.recentConnectorId", '"injected"');
    localStorage.setItem("wagmi.injected.connected", "true");
    localStorage.setItem(
      "wagmi.store",
      JSON.stringify({ state: { connections: { __type: "Map", value: [["olduid", { accounts: [acct], chainId: 97, connector: { id: "injected", name: "Injected", type: "injected", uid: "olduid" } }]] }, chainId: 97, current: "olduid" }, version: 2 }),
    );
  }, mm);
  await page.reload();

  const header = page.getByRole("banner");
  const main = page.getByRole("main");
  // No remembered choice: nothing connects by itself.
  await expect(main.getByRole("button", { name: "Connect wallet" })).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(1500);
  await expect(header.getByTestId("wallet-address")).toHaveCount(0);
  expect(await connectionIds(page)).toEqual([]);

  // Choose MetaMask.
  await main.getByRole("button", { name: "Connect wallet" }).click();
  await page.getByTestId("wallet-picker").getByRole("menuitem", { name: /MetaMask/ }).click();
  await expect(header.getByTestId("wallet-address")).toContainText(mm.slice(0, 6));
  await expect(header.getByTestId("wallet-icon")).toBeVisible();

  // Reload: MetaMask only, although Binance Wallet is authorized too.
  await page.reload();
  await expect(header.getByTestId("wallet-address")).toContainText(mm.slice(0, 6), { timeout: 30_000 });
  await page.waitForTimeout(1000);
  expect(await connectionIds(page)).toEqual(["io.metamask"]);
  await header.getByTestId("wallet-address").click();
  await expect(page.getByTestId("wallet-name")).toHaveText("via MetaMask");

  // "Disconnect and choose another": everything disconnects and the picker opens right away.
  await page.getByRole("menuitem", { name: "Disconnect and choose another" }).click();
  await expect(page.getByTestId("wallet-picker")).toBeVisible();
  await expect(page.getByTestId("wallet-picker")).toContainText("Disconnected. Choose the wallet to connect");
  await expect(header.getByTestId("wallet-address")).toHaveCount(0);
  await page.getByTestId("wallet-picker").getByRole("menuitem", { name: /Binance Wallet/ }).click();
  await expect(header.getByTestId("wallet-address")).toContainText(bin.slice(0, 6));
  expect(await connectionIds(page)).toEqual(["com.binance.wallet"]);

  // Disconnect: nothing left, and nothing reconnects after a reload.
  await header.getByTestId("wallet-address").click();
  await page.getByRole("menuitem", { name: "Disconnect", exact: true }).click();
  await expect(header.getByTestId("wallet-address")).toHaveCount(0);
  expect(await connectionIds(page)).toEqual([]);
  await page.reload();
  await expect(main.getByRole("button", { name: "Connect wallet" })).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(1500);
  await expect(header.getByTestId("wallet-address")).toHaveCount(0);

  // No transaction or signature was requested from either wallet.
  const sent = [...w.usedBy.values()].flat().filter((m) => /sendTransaction|signTypedData|personal_sign/.test(m));
  expect(sent).toEqual([]);
  expect(errors).toEqual([]);
});

test("a wallet without EIP-6963 is offered as Browser wallet and reconnected after a reload", async ({ page }) => {
  // Suppress the harness's EIP-6963 announcements: only window.ethereum remains.
  await page.addInitScript(() => {
    const orig = window.dispatchEvent.bind(window);
    window.dispatchEvent = ((e: Event) => (e.type === "eip6963:announceProvider" ? true : orig(e))) as typeof window.dispatchEvent;
  });
  const k = generatePrivateKey() as Hex;
  await injectWallet(page, k, RPC);
  await page.goto("/app");
  const main = page.getByRole("main");
  const header = page.getByRole("banner");
  await main.getByRole("button", { name: "Connect wallet" }).click();
  await expect(page.getByTestId("wallet-picker").getByRole("menuitem")).toHaveText([/Browser wallet/]);
  await page.getByTestId("wallet-picker").getByRole("menuitem", { name: /Browser wallet/ }).click();
  await expect(header.getByTestId("wallet-address")).toBeVisible();
  await page.reload();
  await expect(header.getByTestId("wallet-address")).toBeVisible({ timeout: 30_000 });
  await header.getByTestId("wallet-address").click();
  await expect(page.getByTestId("wallet-name")).toHaveText("via browser wallet");
  await page.getByRole("menuitem", { name: "Disconnect", exact: true }).click();
  await page.reload();
  await expect(main.getByRole("button", { name: "Connect wallet" })).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(1500);
  await expect(header.getByTestId("wallet-address")).toHaveCount(0);
});
