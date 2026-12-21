#!/usr/bin/env node
// stipend-mcp: stdio MCP server. Configuration from the environment (see README). Logs go to stderr and never contain
// any private key, invoice secret, plaintext quote, or decrypted amount.
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { createPublicClient, createWalletClient, http, isHex } from "viem";
import type { Hex, PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { assertVerifiedStipendRfq, bscTestnet, createStipendAgent, createStipendRfqOperator } from "@stipend-protocol/sdk";
import { createNodeFhe } from "@stipend-protocol/sdk/node";
import { ConfigurationError, loadConfig, loadOptionalRfqConfig, loadRfqStandaloneConfig } from "./config.js";
import { SecretRegistry } from "./redact.js";
import { createRfqOperatorPort, createRfqTools } from "./rfq-tools.js";
import type { RfqTools } from "./rfq-tools.js";
import { buildRfqServer, buildServer } from "./server.js";
import { createTools } from "./tools.js";

async function main(): Promise<void> {
  const rfqStandalone = !process.env.STIPEND_ALLOWANCE_ID?.trim() && Boolean(process.env.STIPEND_RFQ_ADDRESS?.trim());

  if (rfqStandalone) {
    let standalone;
    try {
      standalone = loadRfqStandaloneConfig();
    } catch (e) {
      if (e instanceof ConfigurationError) {
        process.stderr.write(`stipend-mcp: ${e.message}\n`);
        process.exit(2);
      }
      throw e;
    }
    const account = privateKeyToAccount(standalone.operatorKey);
    const transport = http(standalone.rpcUrl, { timeout: 30_000, retryCount: 2 });
    const publicClient = createPublicClient({ chain: bscTestnet, transport }) as PublicClient;
    const walletClient = createWalletClient({ chain: bscTestnet, transport, account });
    try {
      await assertVerifiedStipendRfq(publicClient, standalone.rfq.rfqAddress);
    } catch (e) {
      process.stderr.write(`stipend-mcp: refused unverified StipendRFQ contract (${(e as Error).message})\n`);
      process.exit(2);
    }
    const sdkOp = createStipendRfqOperator({ publicClient, walletClient, rfqAddress: standalone.rfq.rfqAddress });
    const secrets = new SecretRegistry();
    secrets.add(standalone.operatorKey);
    const rfqTools = createRfqTools(createRfqOperatorPort(sdkOp, publicClient), standalone.rfq, secrets);
    process.stderr.write(`stipend-mcp (rfq): operator ${account.address}, rfq ${standalone.rfq.rfqAddress}, chain 97\n`);
    process.stdout.setMaxListeners(64);
    serveStdio(() => buildRfqServer(rfqTools), {
      onerror: (e) => process.stderr.write(`stipend-mcp: ${e.name}\n`),
    });
    const stop = () => process.exit(0);
    process.stdin.on("close", stop);
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    return;
  }

  let config;
  let rfqConfig;
  try {
    config = loadConfig();
    rfqConfig = loadOptionalRfqConfig();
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

  let rfqTools: RfqTools | undefined;
  if (rfqConfig) {
    const rawOpKey = process.env.STIPEND_OPERATOR_PRIVATE_KEY?.trim();
    let rfqWallet = walletClient;
    if (rawOpKey) {
      if (!isHex(rawOpKey) || rawOpKey.length !== 66) {
        process.stderr.write("stipend-mcp: STIPEND_OPERATOR_PRIVATE_KEY must be 0x followed by 64 hex characters\n");
        process.exit(2);
      }
      tools.secrets.add(rawOpKey);
      rfqWallet = createWalletClient({ chain: bscTestnet, transport, account: privateKeyToAccount(rawOpKey as Hex) });
    }
    try {
      await assertVerifiedStipendRfq(publicClient, rfqConfig.rfqAddress);
    } catch (e) {
      process.stderr.write(`stipend-mcp: refused unverified StipendRFQ contract (${(e as Error).message})\n`);
      process.exit(2);
    }
    const sdkOp = createStipendRfqOperator({ publicClient, walletClient: rfqWallet, rfqAddress: rfqConfig.rfqAddress });
    rfqTools = createRfqTools(createRfqOperatorPort(sdkOp, publicClient), rfqConfig, tools.secrets);
  }

  process.stderr.write(
    `stipend-mcp: agent ${account.address}, allowance #${config.allowanceId}${rfqConfig ? `, rfq ${rfqConfig.rfqAddress}` : ""}, chain 97\n`,
  );
  // The MCP stdio transport adds a one-shot "error" listener to stdout for every message written while the pipe is
  // full, and removes it on "drain". A burst of messages (progress, results) can briefly hold more than Node's default
  // 10 and print a MaxListenersExceededWarning, which is not a leak.
  process.stdout.setMaxListeners(64);
  serveStdio(() => buildServer(agent, config, tools, rfqTools), {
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

void main();
