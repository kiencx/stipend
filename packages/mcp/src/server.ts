// The MCP server: three tools over a Stipend agent. Transport-agnostic (index.ts serves it over stdio; tests use an
// in-memory pair).
import { McpServer } from "@modelcontextprotocol/server";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { McpConfig } from "./config.js";
import { safeJson } from "./redact.js";
import { createTools } from "./tools.js";
import type { AgentPort, ToolOutput, Tools } from "./tools.js";

export { createTools } from "./tools.js";
export type { AgentPort, SessionPayment, ToolOutput, Tools } from "./tools.js";
export { loadConfig, ConfigurationError } from "./config.js";
export type { McpConfig } from "./config.js";

export const SERVER_INFO = { name: "stipend", version: "0.1.0" } as const;

const INSTRUCTIONS = `Pay for HTTP 402 (x402-style) resources from an encrypted Stipend allowance on BNB Smart Chain testnet.
Use stipend_fetch for URLs that may answer 402: it pays the invoice and retries. Every payment is limited by a hard maximum
price and a list of allowed merchants set by the operator; a tool argument can only lower the price limit. The allowance's
caps are encrypted: nobody, including this agent, can read them; a payment over a cap moves 0 and the merchant refuses to
deliver. Payments are real testnet transactions and cannot be undone.`;

function result(out: ToolOutput, tools: Tools): CallToolResult {
  return { content: [{ type: "text", text: safeJson(out.data, tools.secrets) }], ...(out.ok ? {} : { isError: true }) };
}

export function buildServer(agent: AgentPort, config: McpConfig, tools: Tools = createTools(agent, config)): McpServer {
  const server = new McpServer(SERVER_INFO, { capabilities: { tools: {} }, instructions: INSTRUCTIONS });

  server.registerTool(
    "stipend_fetch",
    {
      title: "Fetch a URL, paying its 402 invoice from the Stipend allowance",
      description:
        "Requests a URL. If the server answers HTTP 402 with a Stipend invoice, checks it (price <= max price, merchant allowed), pays it " +
        "from the allowance on chain and retries with the payment proof; returns the response body and the payment's transaction hash. " +
        "Use resume_tx to present an earlier payment again (after a delivery error) without paying twice.",
      inputSchema: z.object({
        url: z.string().describe("Absolute http(s) URL"),
        method: z.string().optional().describe("HTTP method, default GET"),
        headers: z.record(z.string(), z.string()).optional().describe("Extra request headers (payment headers are set by the tool)"),
        body: z.string().optional().describe("Request body for POST/PUT/PATCH"),
        max_price: z.string().optional().describe("Lower price limit for this call, in tokens (e.g. 1.50). Cannot exceed the configured limit."),
        resume_tx: z.string().optional().describe("Transaction hash of a payment made in this session, to present it again"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (args) => result(await tools.fetchTool(args), tools),
  );

  server.registerTool(
    "stipend_pay",
    {
      title: "Pay a Stipend invoice",
      description:
        "Pays an x402-style Stipend invoice (the `invoice` object of a 402 response) from the allowance, within the configured limits, and " +
        "decrypts the agent's own receipt to tell whether the contract accepted it. If resource_url is given, presents the payment there and " +
        "returns the delivery.",
      inputSchema: z.object({
        invoice: z.union([z.record(z.string(), z.unknown()), z.string()]).describe("The invoice object (or its JSON)"),
        resource_url: z.string().optional().describe("URL to present the payment to after paying"),
        max_price: z.string().optional().describe("Lower price limit for this call, in tokens. Cannot exceed the configured limit."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async (args) => result(await tools.payTool(args), tools),
  );

  server.registerTool(
    "stipend_status",
    {
      title: "Allowance status",
      description:
        "The agent's address and gas balance, the allowance's public state (active/paused/revoked/expired, payments used this period, " +
        "expiry), the guardrails, and the payments made in this session. The caps themselves are encrypted and not readable by the agent.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async () => result(await tools.statusTool(), tools),
  );

  return server;
}
