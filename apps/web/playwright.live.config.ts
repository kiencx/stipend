import { defineConfig } from "@playwright/test";

// The daily check of the public site (.github/workflows/uptime.yml): real auctions on chain 97, paid with test tokens by the
// demo wallets. No key and no secret here: it presses the same buttons as a visitor. Kept apart from e2e/, which mocks the chain.
export default defineConfig({
  testDir: "e2e-live",
  timeout: 9 * 60_000,
  retries: 1, // a public RPC or Zama's testnet can be slow once; twice in a row is worth an email
  workers: 1,
  reporter: [["list"]],
  use: {
    baseURL: process.env.LIVE_BASE_URL ?? "https://stipend-theta.vercel.app",
    browserName: "chromium",
    headless: true,
    viewport: { width: 390, height: 844 },
    screenshot: "only-on-failure",
    actionTimeout: 60_000,
  },
});
