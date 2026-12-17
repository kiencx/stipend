#!/usr/bin/env node
// stipend-mcp: stdio MCP server. Configuration from the environment (see README). Logs go to stderr and never contain
// the key, invoice secrets or decrypted amounts.
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createPublicClient, createWalletClient, http } from "viem";
import type { PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { bscTestnet, createStipendAgent } from "@stipend/sdk";
import { createNodeFhe } from "@stipend/sdk/node";
import { ConfigurationError, loadConfig } from "./config.js";
import { buildServer } from "./server.js";
import { createTools } from "./tools.js";

function main(): void {
  let config;
  try {
    config = loadConfig();
  } catch (e) {
    if (e instanceof ConfigurationError) {
      process.stderr.write(`stipend-mcp: ${e.message}\n`);
      process.exit(2);
    }
    throw e;
  }
  const account = privateKeyToAccount(config.agentKey);
  const transport = http(config.rpcUrl, { timeout: 30_000, retryCount: 2 });
  const publicClient = createPublicClient({ chain: bscTestnet, transport }) as PublicClient;
  const walletClient = createWalletClient({ chain: bscTestnet, transport, account });
  const fhe = createNodeFhe({ publicClient, walletClient, rpcUrl: config.rpcUrl });
  void fhe.warmUp().catch(() => {});
  const sdkAgent = createStipendAgent({
    publicClient,
    walletClient,
    fhe,
    allowanceId: config.allowanceId,
    maxPrice: config.maxPrice,
    expectedPayTo: config.expectedPayTo,
  });
  const agent = { ...sdkAgent, gasBalance: () => publicClient.getBalance({ address: account.address }) };
  // One tool state (payments, proofs) for the process, shared by the server instance(s) of the stdio connection.
  const tools = createTools(agent, config);
  process.stderr.write(`stipend-mcp: agent ${account.address}, allowance #${config.allowanceId}, chain 97\n`);
  // The MCP stdio transport adds a one-shot "error" listener to stdout for every message written while the pipe is
  // full, and removes it on "drain". A burst of messages (progress, results) can briefly hold more than Node's default
  // 10 and print a MaxListenersExceededWarning, which is not a leak.
  process.stdout.setMaxListeners(64);
  serveStdio(() => buildServer(agent, config, tools), {
    onerror: (e) => process.stderr.write(`stipend-mcp: ${e.name}\n`),
  });
  const stop = () => {
    fhe.dispose();
    process.exit(0);
  };
  process.stdin.on("close", stop);
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main();
