// V4 Confidential AI Procurement & V3 regression browser E2E checks.
// Strictly read-only: reads no .env, uses no private keys, and sends zero blockchain transactions.
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";

async function assertNoHorizontalOverflow(page: Page, label: string) {
  await page.waitForTimeout(300);
  const result = await page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    const offenders: string[] = [];
    for (const el of Array.from(document.querySelectorAll("body *"))) {
      const b = el.getBoundingClientRect();
      if (b.width > 0 && b.right > width + 1) {
        let clipped = false;
        for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
          const ox = getComputedStyle(p).overflowX;
          if (ox !== "visible") {
            clipped = true;
            break;
          }
        }
        if (clipped) continue;
        const parent = el.parentElement?.getBoundingClientRect();
        if (parent && parent.right > width + 1) continue;
        offenders.push(
          `${el.tagName.toLowerCase()}.${String(el.className).slice(0, 60)} right=${Math.round(b.right)} "${(el.textContent ?? "").trim().slice(0, 32)}"`,
        );
      }
    }
    return {
      scrollWidth: document.documentElement.scrollWidth,
      width,
      offenders: offenders.slice(0, 8),
    };
  });
  expect(
    result.scrollWidth,
    `${label}: horizontal overflow (${result.scrollWidth} > ${result.width}): ${result.offenders.join(" | ")}`,
  ).toBeLessThanOrEqual(result.width);
}

test.describe("Stipend V4 Confidential AI Procurement & V3 Regression (zero-tx)", () => {
  test("desktop: V4 landing callout, Sealed Auction ACL privacy boundaries, and Seller Evidence", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    // 1. Landing page preserves V3 CTA and exposes V4 procurement CTA.
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("cta-leak-lab")).toBeVisible();
    await expect(page.getByTestId("cta-procurement")).toBeVisible();
    await expect(page.getByRole("banner").getByRole("link", { name: "Procurement" }).first()).toBeVisible();

    // Without a wallet the public pages do not ask for one; a page that needs a wallet still does.
    for (const path of ["/", "/try", "/procurement", "/leak-lab"]) {
      await page.goto(path, { waitUntil: "domcontentloaded" });
      await expect(page.getByRole("banner").getByRole("link", { name: "Leak Lab" }).first()).toBeVisible();
      await page.waitForTimeout(500); // wallet discovery runs after mount
      await expect(page.getByRole("banner").getByText(/MetaMask/)).toHaveCount(0);
    }
    await page.goto("/app", { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("main").getByText(/Install MetaMask/).first()).toBeVisible();
    await page.goto("/", { waitUntil: "domcontentloaded" });

    // 2. Navigate to /procurement -> Recorded auctions & Inside the Sealed Auction.
    await page.getByTestId("cta-procurement").click();
    await expect(page).toHaveURL(/\/procurement/);
    await expect(page.getByRole("link", { name: /Seller/i }).first()).toBeVisible();
    const viz = page.locator("#sealed-auction");
    await expect(viz).toBeVisible();
    await expect(viz.getByText("Inside the Sealed Auction")).toBeVisible();

    // Default perspective MUST be Public Observer ("Observer" tab) with ZERO plaintext quotes or outcome leaks.
    const roleTabs = viz.getByRole("tablist", { name: "Viewer perspective" });
    const publicTab = roleTabs.getByRole("tab", { name: "Observer", exact: true });
    await expect(publicTab).toHaveAttribute("aria-selected", "true");

    // Step to Stage 7 (Authorized Reveal & Delivery) while still in Public Observer role.
    const stageTabs = viz.getByRole("tablist", { name: "Auction lifecycle stages" });
    await stageTabs.getByRole("tab").last().click();

    const vizTextPublic = await viz.innerText();
    for (const forbidden of [
      "1.90",
      "2.60",
      "2.20",
      "2.40",
      "2.75",
      "3.10",
      "7.00",
      "6.50",
      "8.00",
      "3.00",
      "3.50",
      "2.90",
      "over cap",
      "tripwire locked",
    ]) {
      expect(vizTextPublic.toLowerCase(), `Public Observer must never reveal "${forbidden}"`).not.toContain(forbidden.toLowerCase());
    }

    // Switch to Owner perspective: sees authorized winner + escrow funded (1.90), NEVER raw losing quotes (2.60 / 2.20).
    const ownerTab = roleTabs.getByRole("tab", { name: "Owner", exact: true });
    await ownerTab.click();
    await expect(ownerTab).toHaveAttribute("aria-selected", "true");
    const vizTextOwner = await viz.innerText();
    expect(vizTextOwner).toContain("1.90");
    for (const forbiddenLosingQuote of ["2.60", "2.20"]) {
      expect(vizTextOwner, `Owner must not see raw losing quote ${forbiddenLosingQuote}`).not.toContain(forbiddenLosingQuote);
    }

    // Switch to Seller 1 (losing seller in Scenario D): sees own quote (2.60) and zero payout (0.00), NOT Seller 0's 1.90 or Seller 2's 2.20.
    const seller1Tab = roleTabs.getByRole("tab", { name: "Seller 1", exact: true });
    await seller1Tab.click();
    await expect(seller1Tab).toHaveAttribute("aria-selected", "true");
    const vizTextSeller1 = await viz.innerText();
    expect(vizTextSeller1).toContain("0.00");
    expect(vizTextSeller1).not.toContain("1.90");
    expect(vizTextSeller1).not.toContain("2.20");

    // Switch to Test Audit (Disclosed Testnet Audit Replay): must display explicit audit disclosure banner.
    const auditTab = roleTabs.getByRole("tab", { name: "Test Audit", exact: true });
    await auditTab.click();
    await expect(auditTab).toHaveAttribute("aria-selected", "true");
    await expect(viz.getByText(/Disclosed Testnet Audit Replay/i)).toBeVisible();

    // Switch Buyer Dashboard to the own-wallet mode (disconnected wallet prompt, zero crash).
    await page.getByRole("button", { name: /Use my own wallet/i }).click();
    await expect(page.getByText(/Connect/i).first()).toBeVisible();

    // 3. Seller Portal & Verified Seller Evidence.
    await page.goto("/procurement/seller", { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("heading", { name: /Encrypt your bid locally/i })).toBeVisible();
    await page.getByRole("button", { name: "Verified Seller Evidence (No wallet)" }).click();
    await expect(page.getByText(/ACL DENIED/i).first()).toBeVisible();
    const sellerBody = await page.getByRole("main").innerText();
    expect(sellerBody.toLowerCase()).not.toContain("over cap");
    expect(sellerBody.toLowerCase()).not.toContain("tripwire locked");

    // 4. V3 regression routes & updated V4 docs section render cleanly without uncaught errors.
    for (const route of ["/leak-lab", "/app", "/docs", "/merchant"]) {
      await page.goto(route, { waitUntil: "domcontentloaded" });
      await expect(page.getByRole("main")).toBeVisible();
    }
    await page.goto("/docs#v4-procurement", { waitUntil: "domcontentloaded" });
    await expect(page.locator("#v4-procurement")).toBeVisible();

    expect(pageErrors, `Uncaught page errors: ${pageErrors.join(" | ")}`).toEqual([]);
  });

  test("mobile 390px: zero horizontal overflow across V4 and V3 routes", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    const routes = [
      "/",
      "/procurement",
      "/procurement/seller",
      "/leak-lab",
      "/app",
      "/docs",
      "/merchant",
    ];
    for (const route of routes) {
      await page.goto(route, { waitUntil: "domcontentloaded" });
      await expect(page.getByRole("main")).toBeVisible();
      await assertNoHorizontalOverflow(page, `390px ${route}`);
    }

    // The parts folded on a phone open, and still fit the screen.
    await page.goto("/procurement", { waitUntil: "domcontentloaded" });
    await expect(page.getByText("Compare the prices")).toBeHidden();
    await page.getByRole("button", { name: "Show what the contract does" }).click();
    await expect(page.getByText("Compare the prices")).toBeVisible();
    await expect(page.getByRole("table")).toBeHidden();
    await page.getByRole("button", { name: "Show all four results" }).click();
    await expect(page.getByRole("table")).toBeVisible();
    await assertNoHorizontalOverflow(page, "390px /procurement unfolded");

    // Also verify mobile /procurement own-wallet mode & /procurement/seller Verified Evidence mode.
    await page.goto("/procurement", { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: /Use my own wallet/i }).click();
    await assertNoHorizontalOverflow(page, "390px /procurement live");

    await page.goto("/procurement/seller", { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: /Verified Seller Evidence/i }).click();
    await assertNoHorizontalOverflow(page, "390px /procurement/seller evidence");

    expect(pageErrors, `Uncaught mobile page errors: ${pageErrors.join(" | ")}`).toEqual([]);
  });
});
