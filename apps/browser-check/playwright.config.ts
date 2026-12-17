import { defineConfig } from "@playwright/test";

// `pnpm check` builds the page and serves the production bundle (vite preview). STIPEND_BROWSER_DEV=1 uses the Vite
// dev server instead. Network: BSC testnet RPC, Zama relayer, Sepolia RPC (key verification).
const dev = process.env.STIPEND_BROWSER_DEV === "1";
const port = dev ? 4317 : 4318;

export default defineConfig({
  testDir: "e2e",
  timeout: 420_000,
  reporter: [["list"]],
  use: { baseURL: `http://localhost:${port}`, headless: true, browserName: "chromium" },
  webServer: {
    command: dev ? "vite --port 4317" : "vite build && vite preview --port 4318",
    url: `http://localhost:${port}`,
    reuseExistingServer: false,
    timeout: 180_000,
  },
});
