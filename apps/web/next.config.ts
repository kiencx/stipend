import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import type { NextConfig } from "next";
import { BASE_SECURITY_HEADERS, isolationHeaders } from "./lib/csp";

const here = dirname(fileURLToPath(import.meta.url));

// Local runs: take the demo merchant's variables (and only those) from the monorepo's gitignored root .env, without
// overriding variables that are already set. Server code reads them at runtime; none has the NEXT_PUBLIC_ prefix, so
// none can be inlined into the browser bundle. On Vercel, set them in the project's environment instead.
const LOCAL_SERVER_VARS = [
  "MERCHANT_PRIVATE_KEY",
  "SPIKE_MERCHANT_PRIVATE_KEY",
  "MERCHANT_INVOICE_KEY",
  "STIPEND_PROVIDER_ALPHAFLOW_KEY",
  "STIPEND_PROVIDER_MERIDIAN_KEY",
  "STIPEND_PROVIDER_KEYSTONE_KEY",
  "STIPEND_PROVIDER_AUTH_TOKEN",
  "STIPEND_PROVIDER_PRICE_SECRET",
  "STIPEND_LIVE_OPERATOR_KEY",
  "STIPEND_GUEST_OWNER_KEY",
];
const rootEnv = join(here, "../../.env");
if (existsSync(rootEnv) && process.env.VERCEL !== "1") {
  const parsed = parseEnv(readFileSync(rootEnv, "utf8"));
  for (const k of LOCAL_SERVER_VARS) if (parsed[k] && !process.env[k]) process.env[k] = parsed[k];
}

const securityHeaders = Object.entries({ ...BASE_SECURITY_HEADERS, ...isolationHeaders() }).map(([key, value]) => ({ key, value }));

const nextConfig: NextConfig = {
  // The Node relayer of the Zama SDK resolves its WASM next to its own files and uses worker threads: keep it out of
  // the server bundle. The file tracer includes these packages as they are (see outputFileTracingIncludes).
  serverExternalPackages: ["@zama-fhe/sdk", "@fhevm/sdk"],
  outputFileTracingRoot: join(here, "../.."),
  outputFileTracingIncludes: {
    "/api/merchant/**": ["../../node_modules/.pnpm/@fhevm+sdk@*/node_modules/@fhevm/sdk/**/*.wasm"],
    "/api/leak-lab/**": ["../../node_modules/.pnpm/@fhevm+sdk@*/node_modules/@fhevm/sdk/**/*.wasm"],
    "/api/providers/**": ["../../node_modules/.pnpm/@fhevm+sdk@*/node_modules/@fhevm/sdk/**/*.wasm"],
    // The live run calls the hosted providers in-process (they encrypt quotes and decrypt payouts).
    "/api/procurement/live-run/**": ["../../node_modules/.pnpm/@fhevm+sdk@*/node_modules/@fhevm/sdk/**/*.wasm"],
    "/api/procurement/guest-run/**": ["../../node_modules/.pnpm/@fhevm+sdk@*/node_modules/@fhevm/sdk/**/*.wasm"],
    // The page renders the ledger on the server, which may decrypt a new receipt.
    "/merchant": ["../../node_modules/.pnpm/@fhevm+sdk@*/node_modules/@fhevm/sdk/**/*.wasm"],
  },
  poweredByHeader: false,
  reactStrictMode: true,
  async headers() {
    return [{ source: "/(.*)", headers: securityHeaders }];
  },
};

export default nextConfig;
