// Live run of the MCP server against the deployed demo merchant, driven by a scripted MCP client (no human, no LLM):
//   1. stipend_status
//   2. stipend_fetch <merchant>/api/merchant/quote        -> 402, pays 1.50 on chain 97, delivered
//   3. stipend_fetch <merchant>/api/merchant/report        -> 402 for 8.00, above STIPEND_MAX_PRICE: refused, nothing paid
//   4. stipend_status                                       -> the session's payment
// The agent key is read from the root .env (SPIKE_AGENT_PRIVATE_KEY, the smoke runs' test agent) and passed only in the
// server's environment. Output: results/live-run.json (tool outputs, which the server already redacts). The script
// checks that no key or invoice secret appears in any output, and prints nothing secret.
// Usage: pnpm --filter @stipend-protocol/mcp build && node scripts/live-run.mjs [baseUrl] [allowanceId]
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const here = dirname(fileURLToPath(import.meta.url));
const env = parseEnv(readFileSync(join(here, "../../../.env"), "utf8"));
const base = process.argv[2] ?? "https://stipend-theta.vercel.app";
const allowanceId = process.argv[3] ?? "1";
const key = env.SPIKE_AGENT_PRIVATE_KEY;
if (!key) throw new Error("SPIKE_AGENT_PRIVATE_KEY missing from .env");

const catalog = await (await fetch(`${base}/api/merchant/catalog`)).json();
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [join(here, "../dist/index.js")],
  env: {
    PATH: process.env.PATH ?? "",
    STIPEND_AGENT_PRIVATE_KEY: key,
    STIPEND_ALLOWANCE_ID: allowanceId,
    STIPEND_MAX_PRICE: "2.00",
    STIPEND_EXPECTED_PAY_TO: catalog.payTo,
    STIPEND_ALLOWED_ORIGINS: new URL(base).origin,
    STIPEND_RPC_URL: env.BNB_SMART_CHAIN_TESTNET_RPC_URL || "https://bsc-testnet-rpc.publicnode.com",
  },
  stderr: "pipe",
});
const stderr = [];
transport.stderr?.on("data", (d) => stderr.push(String(d)));
const client = new Client({ name: "stipend-live-run", version: "0.1.0" });
await client.connect(transport);

const steps = [];
async function call(name, args) {
  const t0 = Date.now();
  const r = await client.callTool({ name, arguments: args });
  const text = r.content.map((c) => c.text ?? "").join("\n");
  const step = { tool: name, args, ms: Date.now() - t0, isError: !!r.isError, output: JSON.parse(text) };
  steps.push(step);
  console.log(`${name} ${JSON.stringify(args)} -> ${r.isError ? "error" : "ok"} in ${step.ms} ms`);
  return step;
}

const tools = (await client.listTools()).tools.map((t) => t.name);
const s0 = await call("stipend_status", {});
const quote = await call("stipend_fetch", { url: `${base}/api/merchant/quote` });
const report = await call("stipend_fetch", { url: `${base}/api/merchant/report` });
const s1 = await call("stipend_status", {});
await client.close();

const all = JSON.stringify({ steps, stderr });
const leaks = [key.slice(2).toLowerCase()].filter((v) => all.toLowerCase().includes(v));
const secretField = /"secret"\s*:/.test(all);
const out = {
  at: new Date().toISOString(),
  base,
  allowanceId,
  serverTools: tools,
  checks: {
    quoteDelivered: !quote.isError && quote.output.status === 200,
    quoteTx: quote.output.payment?.txHash ?? null,
    reportRefusedLocally: report.isError && report.output.error === "price_limit" && report.output.paid === false,
    noKeyInOutput: leaks.length === 0,
    noSecretField: !secretField,
  },
  steps,
  stderr: stderr.join("").split("\n").filter(Boolean),
};
mkdirSync(join(here, "../results"), { recursive: true });
writeFileSync(join(here, "../results/live-run.json"), `${JSON.stringify(out, null, 2)}\n`);
console.log(JSON.stringify(out.checks, null, 2));
if (!Object.values(out.checks).every(Boolean)) process.exit(1);
void s0;
void s1;
