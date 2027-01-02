import { expect, test } from "@playwright/test";

const MINUTE = 60_000;

test("/try: a visitor bids, wins and decrypts a payout above 0", async ({ page }) => {
  await page.goto("/try");
  // The rivals never bid below 1.20, so 1.00 wins. A payout of 0 would mean the demo buyer ran out of tokens or limit,
  // which is encrypted and cannot be checked any other way.
  await page.getByTestId("guest-bid-form").getByRole("textbox").fill("1.00");
  await page.getByTestId("guest-start").click();
  // Longer than one auction: another visitor may be ahead in the queue.
  await expect(page.getByTestId("guest-result").or(page.getByTestId("guest-stopped"))).toBeVisible({ timeout: 7 * MINUTE });
  await expect(page.getByTestId("guest-result")).toHaveAttribute("data-verdict", "won");
  await expect(page.getByTestId("guest-result")).toContainText("1.00");
  // The same key opens its own bid and is refused the rivals' bids and the buyer's limit.
  await page.getByTestId("try-read-start").click();
  const box = page.getByTestId("try-read");
  await expect(box.locator('[data-outcome="refused"]')).toHaveCount(3, { timeout: 2 * MINUTE });
  await expect(box.locator('[data-outcome="opened"]')).toContainText("1.00", { timeout: 2 * MINUTE });
});

test("/procurement: the live auction pays the lowest price and the report is delivered", async ({ page }) => {
  await page.goto("/procurement");
  const panel = page.getByTestId("live-run-panel");
  const start = panel.getByRole("button", { name: /^Run (a|another) live/ });
  await expect(start).toBeEnabled({ timeout: 4 * MINUTE }); // a visitor's run may be in progress
  await start.click();
  await expect(page).toHaveURL(/\?run=/);
  const run = new URL(page.url()).searchParams.get("run")!;
  // The page shows the previous run until the new one starts, so wait for this run's own record.
  await expect
    .poll(async () => ((await (await page.request.get(`/api/procurement/live-run/${run}`)).json().catch(() => null)) as { run?: { phase: string } } | null)?.run?.phase, {
      timeout: 7 * MINUTE,
      intervals: [10_000],
    })
    .toMatch(/^(done|failed|cancelled)$/);
  await expect(panel).toContainText("The lowest price was paid");
  await expect(panel).toContainText("Signed report delivered");
});
