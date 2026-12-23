// End-to-end run of the web app on BNB Smart Chain testnet, with a judge's flow:
//   landing -> connect -> faucet (or cooldown) -> authorize -> create allowance for a demo agent generated in the page
//   -> agent buys in-cap (delivered) and over-cap (refused) -> agent's cap decryption refused -> owner decrypts caps,
//   spending and receipts -> merchant view shows the receipt -> tripwire: the owner turns it on, an over-cap purchase
//   trips it, a within-cap purchase is then locked (moves 0), the owner decrypts "Tripped", re-arms, decrypts "Armed".
// Spends a little tBNB from DEPLOYER_PRIVATE_KEY (root .env); the demo agent's leftover gas is swept back at the end.
// Screenshots (desktop 1440 wide, mobile 390 wide) go to apps/web/screenshots/, results to e2e/results/.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { formatEther, parseEther } from "viem";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { connectWallet, injectWallet } from "./wallet";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "../../..");
process.loadEnvFile(join(ROOT, ".env"));
const OWNER_KEY = process.env.DEPLOYER_PRIVATE_KEY as Hex | undefined;
const RPC = process.env.BNB_SMART_CHAIN_TESTNET_RPC_URL || "https://bsc-testnet-rpc.publicnode.com";
const SHOTS = join(HERE, "../screenshots");
const AGENT_GAS = "0.0005";

async function shoot(page: Page, name: string) {
  mkdirSync(SHOTS, { recursive: true });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.waitForTimeout(200);
  await page.screenshot({ path: join(SHOTS, `${name}-desktop.png`), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(400);
  await page.screenshot({ path: join(SHOTS, `${name}-mobile.png`), fullPage: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.waitForTimeout(200);
}

test("a judge's full flow on chain 97", async ({ page }) => {
  expect(OWNER_KEY, "DEPLOYER_PRIVATE_KEY missing from .env").toBeTruthy();
  const w = await injectWallet(page, OWNER_KEY!, RPC);
  const steps: { step: string; ms: number; note?: string }[] = [];
  const t = async <T,>(step: string, fn: () => Promise<T>, note?: (v: T) => string) => {
    const t0 = Date.now();
    const v = await fn();
    steps.push({ step, ms: Date.now() - t0, ...(note ? { note: note(v) } : {}) });
    return v;
  };
  const consoleErrors: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "error") consoleErrors.push(m.text().slice(0, 300));
  });
  page.on("pageerror", (e) => consoleErrors.push(`pageerror: ${e.message.slice(0, 300)}`));
  const ownerBefore = await w.pub.getBalance({ address: w.address });

  // Landing and docs (static content).
  await t("landing renders", async () => {
    await page.goto("/");
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Sealed bids for AI agents");
    await expect(page.getByRole("table", { name: /who can decrypt what/i })).toBeVisible();
    await shoot(page, "s01-landing");
  });
  await t("docs render", async () => {
    await page.goto("/docs");
    await expect(page.getByRole("heading", { name: "Threat model and limits" })).toBeVisible();
    await shoot(page, "s06-docs");
  });

  // Owner console: connect.
  await page.goto("/app");
  await shoot(page, "s02-console-disconnected");
  await t("connect wallet", async () => {
    await connectWallet(page.getByRole("main"), page);
    await expect(page.getByTestId("wallet-address")).toBeVisible();
  });

  // 1. Faucet, or its cooldown.
  const faucet = await t("faucet (or cooldown shown)", async () => {
    const claim = page.getByRole("button", { name: "Claim test funds" });
    const cooldown = page.getByTestId("faucet-cooldown");
    await expect(claim.or(cooldown)).toBeVisible();
    if (await cooldown.isVisible()) return "cooldown";
    await claim.click();
    await expect(cooldown).toBeVisible({ timeout: 120_000 });
    return "claimed";
  }, (v) => v);

  // 2. Authorize (renews if already authorized: exercises the step either way).
  await t("authorize Stipend as operator (3 days)", async () => {
    await page.getByRole("button", { name: /^(Authorize Stipend|Renew authorization)$/ }).click();
    await expect(page.getByTestId("operator-status")).toContainText("Authorized until", { timeout: 120_000 });
  });

  // 3. Create an allowance for a demo agent generated in the page.
  const allowanceId = await t("create allowance (encrypt caps + tx)", async () => {
    // An owner who already has allowances sees step 3 folded: open it.
    const another = page.getByTestId("create-another");
    await expect(another.or(page.locator("#agent"))).toBeVisible({ timeout: 60_000 });
    if (await another.isVisible()) await another.click();
    await page.getByRole("button", { name: /Generate a demo agent key|Use this tab's demo agent/ }).click();
    await expect(page.locator("#agent")).toHaveValue(/^0x[0-9a-fA-F]{40}$/);
    await page.locator("#gas").fill(AGENT_GAS);
    const submit = page.getByRole("button", { name: "Encrypt caps and create allowance" });
    await expect(submit).toBeEnabled({ timeout: 240_000 }); // FHE warm-up
    await submit.click();
    const done = page.getByText(/Allowance #\d+ created\./);
    await expect(done).toBeVisible({ timeout: 180_000 });
    return Number((await done.textContent())!.match(/#(\d+)/)![1]);
  }, (id) => `allowance ${id}`);
  await shoot(page, "s02-console-created");

  // The demo agent's key (test only: read from the page's sessionStorage) so its leftover gas is swept back even if a
  // later step fails.
  const agentKey = (await page.evaluate(() => sessionStorage.getItem("stipend.demoAgentKey.v1"))) as Hex;
  const agent = privateKeyToAccount(agentKey);
  let sweepTx: Hex | undefined;
  const agentTxs: { inCap?: string; overCap?: string; trips?: string; locked?: string } = {};
  // The tx hash shown in a purchase's own log entry (newest entry first).
  const txOf = async (entry: ReturnType<Page["getByTestId"]>) =>
    (await entry.locator('a[href*="/tx/"]').first().getAttribute("href"))!.split("/tx/")[1]!;
  const sweep = async () => {
    const left = await w.pub.getBalance({ address: agent.address });
    const fee = 21_000n * 120_000_000n;
    if (left <= fee) return;
    const { createWalletClient, http } = await import("viem");
    const { bscTestnet } = await import("viem/chains");
    const aw = createWalletClient({ account: agent, chain: bscTestnet, transport: http(RPC) });
    sweepTx = await aw.sendTransaction({ to: w.address, value: left - fee, gas: 21_000n, gasPrice: 120_000_000n });
    await w.pub.waitForTransactionReceipt({ hash: sweepTx });
  };
  try {
  // Demo agent.
  await page.getByRole("link", { name: "Open the demo agent →" }).click();
  await expect(page).toHaveURL(/\/app\/agent$/);
  await expect(page.getByRole("radio", { name: new RegExp(`#${allowanceId}`) })).toBeChecked({ timeout: 60_000 });
  await expect(page.getByTestId("agent-gas")).not.toHaveText(/^(…|0 tBNB)$/, { timeout: 60_000 });

  const purchases = page.getByTestId("purchase");
  await t("agent: in-cap purchase delivered", async () => {
    const buy = page.getByRole("button", { name: "Buy quote for 1.50" });
    await expect(buy).toBeEnabled({ timeout: 240_000 });
    await buy.click();
    await expect(purchases.first()).toHaveAttribute("data-outcome", "delivered", { timeout: 240_000 });
    await expect(purchases.first()).toContainText("BNB/USD");
    agentTxs.inCap = await txOf(purchases.first());
  });
  await t("agent: over-cap purchase refused (contract moved 0)", async () => {
    await page.getByRole("button", { name: "Buy report for 8.00" }).click();
    await expect(purchases.first()).toHaveAttribute("data-outcome", "refused", { timeout: 240_000 });
    await expect(purchases.first()).toContainText("The contract moved 0");
    agentTxs.overCap = await txOf(purchases.first());
  });
  await t("agent: decrypting its own caps is refused", async () => {
    await page.getByRole("button", { name: "Try to decrypt my caps" }).click();
    await expect(page.getByTestId("caps-denied")).toBeVisible({ timeout: 120_000 });
  });
  await t("agent: decrypts its own receipts (1.50 and 0)", async () => {
    await page.getByRole("button", { name: "Decrypt my receipts" }).click();
    await expect(page.getByTestId("agent-receipt").filter({ hasText: "1.50" })).toBeVisible({ timeout: 120_000 });
    await expect(page.getByTestId("agent-receipt").filter({ hasText: "refused" })).toBeVisible();
  });
  await shoot(page, "s03-agent");

  // Owner decrypts.
  await page.getByRole("navigation", { name: "With your wallet" }).getByRole("link", { name: "Owner console" }).click();
  const card = page.getByTestId(`allowance-${allowanceId}`);
  await expect(card).toBeVisible({ timeout: 60_000 });
  await t("owner: decrypt caps and spending", async () => {
    await card.getByRole("button", { name: "Decrypt caps and spending" }).click();
    await expect(card.getByTestId("value-perTxCap")).toContainText("5.00", { timeout: 120_000 });
    await expect(card.getByTestId("value-periodCap")).toContainText("12.00");
    await expect(card.getByTestId("value-spentInPeriod")).toContainText("1.50");
    await expect(card.getByTestId("value-lifetimeSpent")).toContainText("1.50");
    await expect(card.getByTestId("payments-used")).toHaveText("2 of 10");
    // Equal values computed the same way share a handle: the card says so instead of looking like a bug.
    await expect(card.getByTestId("same-handle-note")).toBeVisible();
  });
  await card.scrollIntoViewIfNeeded();
  await shoot(page, "s02-console-decrypted");
  await t("owner: hidden values are explained; decrypting again needs no new permit", async () => {
    await card.getByRole("button", { name: "Hide", exact: true }).click();
    await expect(card.getByTestId("decrypt-cleared-note")).toBeVisible();
    const signsBefore = w.log.filter((l) => l.method === "eth_signTypedData_v4").length;
    await card.getByRole("button", { name: "Decrypt again" }).click();
    await expect(card.getByTestId("value-perTxCap")).toContainText("5.00", { timeout: 120_000 });
    expect(w.log.filter((l) => l.method === "eth_signTypedData_v4").length).toBe(signsBefore);
  });
  await t("owner: leaving the page drops the values and the permit; decrypting asks for a new one", async () => {
    const nav = page.getByRole("navigation", { name: "With your wallet" });
    await nav.getByRole("link", { name: "Demo agent" }).click();
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Watch an agent pay");
    await nav.getByRole("link", { name: "Owner console" }).click();
    const decrypt = card.getByRole("button", { name: "Decrypt caps and spending" });
    await expect(decrypt).toBeVisible({ timeout: 60_000 });
    await expect(card.getByTestId("value-perTxCap")).not.toContainText("5.00");
    await expect(card.getByTestId("decrypt-cleared-note")).toHaveCount(0);
    const signsBefore = w.log.filter((l) => l.method === "eth_signTypedData_v4").length;
    await decrypt.click();
    await expect(card.getByTestId("value-perTxCap")).toContainText("5.00", { timeout: 120_000 });
    expect(w.log.filter((l) => l.method === "eth_signTypedData_v4").length).toBe(signsBefore + 1);
  });
  await t("owner: payment history, receipts decrypted", async () => {
    // Switching tabs does not move the page.
    await card.getByRole("tab", { name: "payments" }).scrollIntoViewIfNeeded();
    const tabTop = async () => (await card.getByRole("tab", { name: "payments" }).boundingBox())!.y;
    const before = await tabTop();
    await card.getByRole("tab", { name: "payments" }).click();
    await page.waitForTimeout(300);
    expect(Math.abs((await tabTop()) - before)).toBeLessThanOrEqual(8); // was a jump of hundreds of pixels
    await card.getByRole("button", { name: /Decrypt receipts/ }).click();
    await expect(card.getByTestId("receipt").filter({ hasText: "1.50" })).toBeVisible({ timeout: 120_000 });
    await expect(card.getByTestId("receipt").filter({ hasText: "refused" })).toBeVisible();
  });
  await shoot(page, "s02-console-payments");

  // Merchant view.
  await t("merchant view shows the receipt", async () => {
    await page.getByRole("navigation", { name: "With your wallet" }).getByRole("link", { name: "Merchant" }).click();
    const rows = page.getByTestId("ledger-row");
    await expect(rows.first()).toBeVisible({ timeout: 120_000 });
    const ours = rows.filter({ hasText: `#${allowanceId}` });
    await expect(ours.filter({ hasText: "1.50" })).toBeVisible({ timeout: 120_000 });
    await expect(ours.filter({ hasText: "Refused" })).toBeVisible({ timeout: 120_000 });
  });
  await shoot(page, "s04-merchant");

  // Tripwire.
  const nav = page.getByRole("navigation", { name: "With your wallet" });
  const tripBox = card.getByTestId("tripwire-settings");
  await t("owner: turn the tripwire on", async () => {
    await nav.getByRole("link", { name: "Owner console" }).click();
    await expect(card).toBeVisible({ timeout: 60_000 });
    await card.getByRole("tab", { name: "settings" }).click();
    await tripBox.getByRole("button", { name: "Turn on" }).click();
    await expect(tripBox.getByText("Tripwire on")).toBeVisible({ timeout: 120_000 });
  });
  await t("agent: an over-cap purchase trips it, then a within-cap purchase is locked (moves 0)", async () => {
    await nav.getByRole("link", { name: "Demo agent" }).click();
    await expect(page.getByRole("radio", { name: new RegExp(`#${allowanceId}`) })).toBeChecked({ timeout: 60_000 });
    await page.getByRole("button", { name: "Buy report for 8.00" }).click();
    await expect(purchases.first()).toHaveAttribute("data-outcome", "refused", { timeout: 240_000 });
    agentTxs.trips = await txOf(purchases.first());
    const buy = page.getByRole("button", { name: "Buy quote for 1.50" });
    await expect(buy).toBeEnabled({ timeout: 120_000 });
    await buy.click();
    await expect(purchases.first()).toHaveAttribute("data-outcome", "refused", { timeout: 240_000 });
    await expect(purchases.first()).toContainText("The contract moved 0");
    agentTxs.locked = await txOf(purchases.first());
  });
  await t("owner: decrypts the tripwire as tripped; spending unchanged", async () => {
    await nav.getByRole("link", { name: "Owner console" }).click();
    await expect(card).toBeVisible({ timeout: 60_000 });
    await expect(card.getByTestId("tripwire-public")).toContainText("On");
    await card.getByRole("button", { name: /^Decrypt (again|caps)/ }).click();
    await expect(card.getByTestId("value-tripwire")).toContainText("Tripped", { timeout: 120_000 });
    await expect(card.getByTestId("tripwire-tripped-note")).toBeVisible();
    await expect(card.getByTestId("value-spentInPeriod")).toContainText("1.50");
    await expect(card.getByTestId("payments-used")).toHaveText("4 of 10");
  });
  await card.scrollIntoViewIfNeeded();
  await shoot(page, "s02-console-tripwire");
  await t("owner: re-arms it and decrypts it as armed", async () => {
    await card.getByRole("tab", { name: "settings" }).click();
    const rearm = tripBox.getByRole("button", { name: "Re-arm for this period" });
    await rearm.click();
    await expect(rearm).toHaveAttribute("aria-busy", "true");
    await expect(rearm).not.toHaveAttribute("aria-busy", "true", { timeout: 120_000 });
    await expect(tripBox.getByRole("alert")).toHaveCount(0);
    await card.getByRole("tab", { name: "overview" }).click();
    await card.getByRole("button", { name: /^Decrypt (again|caps)/ }).click();
    await expect(card.getByTestId("value-tripwire")).toContainText("Armed", { timeout: 120_000 });
  });

  } finally {
    await sweep();
  }
  const ownerAfter = await w.pub.getBalance({ address: w.address });

  const out = {
    at: new Date().toISOString(),
    owner: w.address,
    allowanceId,
    agent: agent.address,
    faucet,
    steps,
    ownerTxs: w.txs,
    agentTxs,
    sweepTx,
    tbnb: { ownerBefore: formatEther(ownerBefore), ownerAfter: formatEther(ownerAfter), spent: formatEther(ownerBefore - ownerAfter), forwardedToAgent: AGENT_GAS },
    walletMethods: w.log.reduce<Record<string, number>>((a, l) => ((a[l.method] = (a[l.method] ?? 0) + 1), a), {}),
    walletErrors: w.log.filter((l) => l.error),
    consoleErrors: consoleErrors.slice(0, 40),
  };
  mkdirSync(join(HERE, "results"), { recursive: true });
  writeFileSync(join(HERE, `results/${process.env.E2E_RESULT_NAME ?? "g3-e2e-live"}.json`), JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
  expect(ownerBefore - ownerAfter).toBeLessThan(parseEther("0.005"));
});
