import { defineConfig } from "@playwright/test";

// E2E against the local PRODUCTION build (next build + next start) on chain 97. Spends a little tBNB from the owner key
// in the root .env (see e2e/app.spec.ts). E2E_BASE_URL reuses an already running server instead.
const port = 3100;
const external = process.env.E2E_BASE_URL;

export default defineConfig({
  testDir: "e2e",
  timeout: 15 * 60_000,
  expect: { timeout: 30_000 },
  reporter: [["list"]],
  workers: 1,
  use: {
    baseURL: external ?? `http://localhost:${port}`,
    headless: true,
    browserName: "chromium",
    viewport: { width: 1440, height: 900 },
    trace: "retain-on-failure",
    actionTimeout: 60_000,
  },
  ...(external
    ? {}
    : {
        webServer: {
          command: `pnpm exec next build && pnpm exec next start --port ${port}`,
          url: `http://localhost:${port}`,
          reuseExistingServer: false,
          timeout: 300_000,
        },
      }),
});
