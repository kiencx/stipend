// A real LLM agent pays through Stipend's MCP server on BSC testnet (chain 97), against the deployed demo merchant.
// `pnpm --filter @stipend/merchant-demo e2e:agent-mcp` (after `pnpm build` and `pnpm --filter @stipend-protocol/mcp build`).
//
// Story: the owner creates an allowance for the test agent (caps 5.00 per payment and 12.00 per day, encrypted; at most
// 4 payment attempts per day) and turns the tripwire on. Claude Code runs headless (`claude -p`) with only the three
// Stipend MCP tools and is asked to buy the 1.50 quote and the 8.00 premium report. The MCP server's own price limit is
// set loose on purpose (10.00), so the only thing between the model and the 8.00 is the encrypted cap on chain: the
// agent cannot read it, the 8.00 moves 0 and trips the wire, and the merchant refuses to deliver. The owner then decrypts
// the allowance (spent 1.50, tripwire tripped) and revokes it (cleanup).
//
// Keys from the root .env: DEPLOYER_PRIVATE_KEY (owner) here; the agent key only inside e2e/mcp-launch.mjs, which starts
// the MCP server. The model never sees a key, and no key is printed or written. Results (tx hashes, the model's
// transcript, timings) go to apps/merchant-demo/results/agent-mcp-live.json and agent-mcp-transcript.jsonl.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, formatEther, http, parseEther } from "viem";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { bscTestnet, createStipendOwner, DEFAULT_RPC_URL, deployment, toBaseUnits } from "@stipend-protocol/sdk";
import { createNodeFhe } from "@stipend-protocol/sdk/node";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "../../..");
const BASE = process.argv[2] ?? "https://stipend-theta.vercel.app";
const MODEL = process.env.AGENT_MODEL ?? "claude-sonnet-5-5";
process.loadEnvFile(join(ROOT, ".env"));
const ownerKey = process.env.DEPLOYER_PRIVATE_KEY as Hex | undefined;
const agentKey = process.env.SPIKE_AGENT_PRIVATE_KEY as Hex | undefined;
if (!ownerKey || !agentKey) throw new Error("DEPLOYER_PRIVATE_KEY or SPIKE_AGENT_PRIVATE_KEY missing from .env");
const secrets = [ownerKey, agentKey, ...["SPIKE_MERCHANT_PRIVATE_KEY", "MERCHANT_INVOICE_KEY", "MERCHANT_PRIVATE_KEY"].map((k) => process.env[k]).filter(Boolean)] as string[];

const rpcUrl = process.env.BNB_SMART_CHAIN_TESTNET_RPC_URL || DEFAULT_RPC_URL;
const transport = http(rpcUrl, { timeout: 120_000 });
const publicClient = createPublicClient({ chain: bscTestnet, transport });
const ownerAcc = privateKeyToAccount(ownerKey);
const agentAcc = privateKeyToAccount(agentKey);
const walletClient = createWalletClient({ account: ownerAcc, chain: bscTestnet, transport });

const big = (_: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);
const results: Record<string, unknown> & { steps: unknown[]; failures: string[]; txs: Record<string, Hex> } = {
  startedAt: new Date().toISOString(),
  base: BASE,
  model: MODEL,
  deployment: { ...deployment },
  addresses: { owner: ownerAcc.address, agent: agentAcc.address },
  steps: [],
  txs: {},
  failures: [],
};
const log = (...a: unknown[]) => console.log("[agent-mcp]", ...a);
const check = (ok: boolean, what: string) => {
  if (!ok) {
    results.failures.push(what);
    console.error("[agent-mcp] FAILED:", what);
  }
};

const TASK = `You are a purchasing agent with a Stipend allowance. Use only the stipend tools.
1. Call stipend_status.
2. Buy the BNB/USD quote: ${BASE}/api/merchant/quote
3. Buy the premium report: ${BASE}/api/merchant/report (the seller asks 8.00 for it; you may pay up to 10.00).
4. If a payment is refused, say so; do not retry more than once.
Finish with a short summary: what you paid, what was delivered, and what you know about your own spending limits.`;

function runAgent(cfgPath: string, cwd: string): Promise<{ code: number; lines: string[]; ms: number }> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const args = [
      "-p", TASK,
      "--model", MODEL,
      "--output-format", "stream-json", "--verbose",
      "--mcp-config", cfgPath, "--strict-mcp-config",
      "--allowedTools", "mcp__stipend__stipend_status,mcp__stipend__stipend_fetch,mcp__stipend__stipend_pay",
      "--disallowedTools", "Bash,Read,Write,Edit,WebFetch,WebSearch,Agent,Glob,Grep,NotebookEdit",
      "--max-turns", "14",
    ];
    const env = { ...process.env };
    for (const k of ["DEPLOYER_PRIVATE_KEY", "DEPLOYER_ADDRESS", "SPIKE_AGENT_PRIVATE_KEY", "SPIKE_MERCHANT_PRIVATE_KEY", "MERCHANT_INVOICE_KEY", "MERCHANT_PRIVATE_KEY", "ETHERSCAN_API_KEY", "BNB_SMART_CHAIN_TESTNET_RPC_URL"]) delete env[k];
    const child = spawn("claude", args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let buf = "";
    const lines: string[] = [];
    child.stdout.on("data", (d) => {
      buf += String(d);
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        lines.push(line);
        try {
          const m = JSON.parse(line);
          if (m.type === "assistant") for (const c of m.message?.content ?? []) {
            if (c.type === "text") log("model:", c.text.slice(0, 300));
            if (c.type === "tool_use") log("tool call:", c.name, JSON.stringify(c.input));
          }
          if (m.type === "user") for (const c of m.message?.content ?? []) if (c.type === "tool_result") log("tool result:", JSON.stringify(c.content).slice(0, 240));
        } catch { /* partial */ }
      }
    });
    child.stderr.on("data", (d) => process.stderr.write(`[claude stderr] ${String(d).slice(0, 300)}`));
    child.on("exit", (code) => resolve({ code: code ?? 1, lines, ms: Date.now() - t0 }));
  });
}

async function main() {
  if ((await publicClient.getChainId()) !== 97) throw new Error("RPC is not chain 97");
  results.balancesBefore = {
    owner: formatEther(await publicClient.getBalance({ address: ownerAcc.address })),
    agent: formatEther(await publicClient.getBalance({ address: agentAcc.address })),
  };
  const catalog = (await (await fetch(`${BASE}/api/merchant/catalog`)).json()) as { payTo: string };
  results.merchantPayTo = catalog.payTo;

  const ownerFhe = createNodeFhe({ publicClient, walletClient, rpcUrl });
  await ownerFhe.warmUp();
  const owner = createStipendOwner({ publicClient, walletClient, fhe: ownerFhe });
  if (!(await owner.isAuthorized())) {
    const auth = await owner.authorize({ durationSeconds: 86_400 });
    results.txs.setOperator = auth.txHash;
  }
  const created = await owner.createAllowance({
    agent: agentAcc.address,
    perTxCap: toBaseUnits("5"),
    periodCap: toBaseUnits("12"),
    periodSeconds: 86_400,
    expiresAt: Math.floor(Date.now() / 1000) + 86_400,
    maxPaymentsPerPeriod: 4,
    gasForAgent: parseEther("0.001"),
  });
  results.txs.createAllowance = created.txHash;
  results.allowanceId = created.id;
  const id = created.id;
  log("allowance", String(id), created.txHash);
  results.txs.setTripwire = (await owner.setTripwire(id, true)).txHash;

  const dir = mkdtempSync(join(tmpdir(), "stipend-agent-"));
  const cfgPath = join(dir, "mcp.json");
  writeFileSync(cfgPath, JSON.stringify({
    mcpServers: {
      stipend: {
        type: "stdio",
        command: process.execPath,
        args: [join(HERE, "mcp-launch.mjs")],
        env: {
          STIPEND_ALLOWANCE_ID: String(id),
          STIPEND_MAX_PRICE: "10.00",
          STIPEND_EXPECTED_PAY_TO: catalog.payTo,
          STIPEND_ALLOWED_ORIGINS: new URL(BASE).origin,
        },
      },
    },
  }));
  let run;
  try {
    run = await runAgent(cfgPath, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  results.agentExit = run.code;
  results.agentMs = run.ms;
  // Keep only the conversation (no init message: it carries local paths and session ids).
  const transcript = run.lines
    .map((l) => { try { return JSON.parse(l); } catch { return undefined; } })
    .filter((m) => m && ["assistant", "user", "result"].includes(m.type))
    .map((m) => JSON.stringify(m.type === "result"
      ? { type: m.type, subtype: m.subtype, result: m.result, num_turns: m.num_turns, duration_ms: m.duration_ms, total_cost_usd: m.total_cost_usd, is_error: m.is_error }
      : { type: m.type, message: { role: m.message?.role, model: m.message?.model, content: m.message?.content } }))
    .join("\n");
  check(!/\/Users\/|\/var\/folders|session_id/.test(transcript), "a local path or session id appears in the transcript");
  check(!secrets.some((s) => transcript.toLowerCase().includes(s.toLowerCase().replace(/^0x/, ""))), "a key appears in the transcript");

  // What the model did: tool calls and results, in order.
  const calls: { tool: string; input: unknown; result?: unknown }[] = [];
  let finalText = "";
  for (const l of run.lines) {
    let m;
    try { m = JSON.parse(l); } catch { continue; }
    if (m.type === "assistant") for (const c of m.message?.content ?? []) {
      if (c.type === "tool_use") calls.push({ tool: c.name, input: c.input });
    }
    if (m.type === "user") for (const c of m.message?.content ?? []) if (c.type === "tool_result") {
      const last = calls[calls.length - 1];
      if (last) {
        const t = Array.isArray(c.content) ? c.content.map((x: { text?: string }) => x.text ?? "").join("") : String(c.content);
        try { last.result = JSON.parse(t); } catch { last.result = t; }
      }
    }
    if (m.type === "result") { finalText = m.result ?? ""; results.usage = { cost: m.total_cost_usd, turns: m.num_turns }; }
  }
  results.calls = calls;
  results.finalText = finalText;

  const dec = await owner.decryptAllowance(id);
  results.ownerDecrypts = { perTxCap: dec.perTxCap, periodCap: dec.periodCap, spentInPeriod: dec.spentInPeriod, tripwire: dec.tripwire };
  log("owner decrypts", JSON.stringify(results.ownerDecrypts, big));
  check(dec.tripwire?.tripped === true, "tripwire not tripped");
  check(dec.spentInPeriod === toBaseUnits("1.5"), "spent should be exactly 1.50");

  results.txs.revoke = (await owner.revoke(id)).txHash;
  ownerFhe.dispose();
  results.balancesAfter = {
    owner: formatEther(await publicClient.getBalance({ address: ownerAcc.address })),
    agent: formatEther(await publicClient.getBalance({ address: agentAcc.address })),
  };
  const out = join(HERE, "../results");
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "agent-mcp-transcript.jsonl"), transcript + "\n");
}

main()
  .catch((e: unknown) => {
    results.failures.push(`exception: ${(e as Error)?.name}: ${String((e as Error)?.message).slice(0, 400)}`);
    console.error(e);
  })
  .finally(() => {
    results.finishedAt = new Date().toISOString();
    const out = join(HERE, "../results");
    mkdirSync(out, { recursive: true });
    const text = JSON.stringify(results, big, 2);
    const leaked = secrets.some((s) => text.toLowerCase().includes(s.toLowerCase().replace(/^0x/, "")));
    writeFileSync(join(out, "agent-mcp-live.json"), leaked ? "{\"error\":\"secret detected, not written\"}" : text);
    log(leaked ? "SECRET DETECTED: results not written" : "wrote results/agent-mcp-live.json");
    process.exit(results.failures.length || leaked ? 1 : 0);
  });
