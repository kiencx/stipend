// Mobile layout check (no transactions): at 390 px wide no screen may scroll horizontally, including wallet-connected
// states (owner console with allowance cards and their tabs, the demo agent with allowances and receipts). Uses the
// owner key and the SDK end-to-end agent key from the root .env; the agent key is put in this test browser's sessionStorage
// exactly where the page keeps its demo key.
import { join } from "node:path";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import type { Hex } from "viem";
import { connectWallet, injectWallet } from "./wallet";

const HERE = dirname(fileURLToPath(import.meta.url));
process.loadEnvFile(join(HERE, "../../../.env"));
const OWNER_KEY = process.env.DEPLOYER_PRIVATE_KEY as Hex;
const AGENT_KEY = process.env.SPIKE_AGENT_PRIVATE_KEY as Hex;
const RPC = process.env.BNB_SMART_CHAIN_TESTNET_RPC_URL || "https://bsc-testnet-rpc.publicnode.com";

test.use({ viewport: { width: 390, height: 844 } });

async function noOverflow(page: Page, label: string) {
  await page.waitForTimeout(500);
  const r = await page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const offenders: string[] = [];
    for (const el of Array.from(document.querySelectorAll("body *"))) {
      const b = el.getBoundingClientRect();
      if (b.width > 0 && b.right > width + 1) {
        // Content inside a horizontal scroll (or clip) container does not widen the page.
        let clipped = false;
        for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
          const ox = getComputedStyle(p).overflowX;
          if (ox !== "visible") {
            clipped = true;
            break;
          }
        }
        if (clipped) continue;
        // Report only the outermost offender of each branch.
        const parent = el.parentElement?.getBoundingClientRect();
        if (parent && parent.right > width + 1) continue;
        offenders.push(`${el.tagName.toLowerCase()}.${String(el.className).slice(0, 80)} right=${Math.round(b.right)} "${(el.textContent ?? "").trim().slice(0, 40)}"`);
      }
    }
    return { scrollWidth: document.documentElement.scrollWidth, width, offenders: offenders.slice(0, 8) };
  });
  expect.soft(r.scrollWidth, `${label}: ${r.offenders.join(" | ")}`).toBeLessThanOrEqual(r.width);
}

test("no horizontal overflow at 390 px", async ({ page }) => {
  await injectWallet(page, OWNER_KEY, RPC);
  await page.addInitScript((k) => sessionStorage.setItem("stipend.demoAgentKey.v1", k), AGENT_KEY);

  for (const path of ["/", "/docs"]) {
    await page.goto(path);
    await noOverflow(page, path);
  }
  await page.goto("/merchant");
  await expect(page.getByTestId("ledger-row").or(page.getByTestId("earlier-row")).first()).toBeVisible({ timeout: 120_000 });
  await noOverflow(page, "/merchant");
  await page.getByRole("button", { name: "Request a sample 402" }).click();
  await expect(page.getByText("HTTP 402")).toBeVisible();
  await noOverflow(page, "/merchant with sample 402");

  await page.goto("/app");
  await noOverflow(page, "/app disconnected");
  await connectWallet(page.getByRole("main"), page);
  await expect(page.getByTestId("wallet-address")).toBeVisible();
  const card = page.getByTestId("allowance-3");
  await expect(card).toBeVisible({ timeout: 60_000 });
  await noOverflow(page, "/app connected");
  await card.getByRole("tab", { name: "payments" }).click();
  await expect(card.getByTestId("receipt").first()).toBeVisible({ timeout: 120_000 });
  await noOverflow(page, "/app payments tab");
  await card.getByRole("tab", { name: "settings" }).click();
  await noOverflow(page, "/app settings tab");

  await page.goto("/app/agent");
  await expect(page.getByRole("radio").first()).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId("agent-receipt").or(page.getByRole("button", { name: "Decrypt my receipts" }))).toBeVisible({ timeout: 60_000 });
  await noOverflow(page, "/app/agent connected");
});
