#!/usr/bin/env node
// Starts the Stipend MCP server with the smoke runs' test agent key, read here from the root .env, so the key is never
// written into an MCP config file or passed through the MCP host's environment. Every other STIPEND_* variable comes
// from the host's config. Used by e2e/agent-mcp.ts.
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "../../..");
process.loadEnvFile(join(root, ".env"));
const env = { ...process.env };
// loadEnvFile writes into process.env; copy only the agent key into the child's environment, then drop the rest.
env.STIPEND_AGENT_PRIVATE_KEY = process.env.SPIKE_AGENT_PRIVATE_KEY;
for (const k of ["DEPLOYER_PRIVATE_KEY", "DEPLOYER_ADDRESS", "SPIKE_AGENT_PRIVATE_KEY", "SPIKE_MERCHANT_PRIVATE_KEY", "MERCHANT_INVOICE_KEY", "MERCHANT_PRIVATE_KEY", "ETHERSCAN_API_KEY", "BNB_SMART_CHAIN_TESTNET_RPC_URL"]) delete env[k];
if (!env.STIPEND_AGENT_PRIVATE_KEY) {
  console.error("SPIKE_AGENT_PRIVATE_KEY missing from .env");
  process.exit(1);
}
const child = spawn(process.execPath, [join(root, "packages/mcp/dist/index.js")], { env, stdio: "inherit" });
child.on("exit", (code) => process.exit(code ?? 1));
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => child.kill(s));
