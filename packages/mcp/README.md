# @stipend-protocol/mcp

## Run from npm

Use Node.js 22.12+ and dedicated testnet wallets only. Configure the environment below for either RFQ or HTTP 402 mode before starting. Run `npx --yes @stipend-protocol/mcp@0.1.0` as a stdio server. Missing configuration stops startup. Never paste keys into chat. Hosted demo providers require separate authorization. Commands using pnpm and repository paths below are for source checkouts.

An MCP server (stdio) that lets an AI agent pay for HTTP 402 resources from its **encrypted Stipend allowance** on BNB
Smart Chain testnet (chain 97). Built on `@stipend-protocol/sdk`'s agent API and the official MCP TypeScript SDK v2
(`@modelcontextprotocol/server` 2.5.0).

The allowance's caps are encrypted on chain: the agent cannot read them, a payment over a cap moves 0, and the merchant
then refuses to deliver. This server adds client-side guardrails on top.

## Tools

| Tool | What it does |
|---|---|
| `stipend_fetch(url, method?, headers?, body?, max_price?, resume_tx?)` | Requests the URL. On a `402` with a Stipend invoice it checks the invoice (price at most the limit, merchant allowed, invoice well formed), encrypts the price, calls `Stipend.pay` and retries with the payment proof. Returns the status, the body and the payment (`txHash`, price, `payTo`, invoice id). `resume_tx` presents an earlier payment of this session again (after a delivery error) to the resource it was paid for, without paying twice. |
| `stipend_pay(invoice, resource_url?, max_price?)` | Pays an invoice obtained elsewhere (the `invoice` object of a 402 body, or the whole body), then decrypts the agent's own receipt to report whether the contract accepted it (the amount) or refused it (0). With `resource_url` it presents the payment there and returns the delivery. |
| `stipend_status()` | The agent's address and gas balance, the allowance's public state (active / paused / revoked / expired, payments used this period, expiry, allowlist), the guardrails, and the payments of this session. Never the caps: the agent cannot decrypt them. |

## Guardrails

- **Hard price limit** `STIPEND_MAX_PRICE`, required. A tool argument `max_price` can only lower it, never raise it. An
  invoice above the limit is refused before anything is encrypted or sent.
- **Merchants** `STIPEND_EXPECTED_PAY_TO`, required. An invoice whose `payTo` is not listed is refused (a site cannot
  relay another merchant's invoice to the agent).
- **Origins** `STIPEND_ALLOWED_ORIGINS`, optional but recommended. When set, `stipend_fetch` and `resource_url` only send
  requests to these origins. When unset, any public `http`/`https` URL can be called, but local and private hosts are
  refused (`localhost`, loopback, RFC 1918, link-local such as `169.254.169.254`, CGNAT, IPv6 ULA/link-local, by IP literal
  or name, also with a trailing dot such as `localhost.`): list an origin explicitly to reach one, e.g. a merchant on `http://localhost:3000`. A public hostname that
  resolves to a private address is not detected (no DNS lookup); set the allowlist to rule that out. Reason for blocking
  by default: the server runs next to the user's other local services, and a prompt-injected model should not be able to
  make it call them.
- **Redirects are not followed.** A `3xx` answer is returned to the model with its `location` (marked `followed: false`);
  the model must call the new URL itself, which goes through the same checks. A request that carries a payment proof
  refuses redirects in the SDK as well (`redirect: "error"`), so a proof never reaches a second origin.
- **Proofs are bound to the resource they paid for.** A payment made by `stipend_fetch` (or by `stipend_pay` with
  `resource_url`) can be presented again with `resume_tx` only to the same origin and path. A `stipend_pay` without
  `resource_url` is bound on its first presentation, and that presentation requires `STIPEND_ALLOWED_ORIGINS`; without
  it, such a payment can only be presented through `resource_url`.
- **Rate limits.** An answer of `429`, or `403` from a firewall in front of the site, comes with a note to wait about a
  minute. If it answers the request that carries a payment, the payment is kept: the result has `paid: true` and a
  `resume_tx` to present it again later without paying twice.
- **No secrets in output.** The agent key is never returned or logged. Invoice secrets (the preimage that proves a
  payment) are removed from every tool result, structurally (any `secret` field, payment headers) and by value (every key
  or secret the process has seen is replaced with `[redacted]` in the final text), including from merchant responses
  that echo them. Payment proofs stay in the server's memory, keyed by transaction hash, for `resume_tx`.
- The contract enforces the rest on chain: the encrypted per-payment cap and budget per period, the public maximum number
  of payments per period, the merchant allowlist when enabled, pause, revoke and expiry.

Payments are real testnet transactions. The agent needs a little tBNB for gas (about 0.0001 per payment).

## Configuration

| Variable | Required | What |
|---|---|---|
| `STIPEND_AGENT_PRIVATE_KEY` | yes | The agent's testnet key (0x + 64 hex), the `agent` of the allowance. Keep it out of shared config files. |
| `STIPEND_ALLOWANCE_ID` | yes | The allowance it pays from. |
| `STIPEND_MAX_PRICE` | yes | Highest price per payment, in tokens, e.g. `2.00`. |
| `STIPEND_EXPECTED_PAY_TO` | yes | Comma-separated merchant addresses it may pay. |
| `STIPEND_ALLOWED_ORIGINS` | no (recommended) | Comma-separated origins the tools may call. Unset: any public URL; local and private hosts refused. |
| `STIPEND_RPC_URL` | no | Chain-97 RPC. Default `https://bsc-testnet-rpc.publicnode.com`. |

Create the allowance in the web app's owner console (or with `@stipend-protocol/sdk`'s `createStipendOwner`) for the agent's
address, and forward it a little tBNB.

## Connecting an MCP client

The server speaks MCP over stdio, so any stdio MCP client can run it: start `node packages/mcp/dist/index.js` with the
environment variables above. Two common hosts are shown below.

### Claude Code

```sh
pnpm install && pnpm build && pnpm --filter @stipend-protocol/mcp build

claude mcp add stipend \
  --env STIPEND_AGENT_PRIVATE_KEY=0x... \
  --env STIPEND_ALLOWANCE_ID=1 \
  --env STIPEND_MAX_PRICE=2.00 \
  --env STIPEND_EXPECTED_PAY_TO=0x21789dc925Fb23f42998aBA55848F1a9B8b064f3 \
  --env STIPEND_ALLOWED_ORIGINS=https://stipend-theta.vercel.app \
  -- node /absolute/path/to/stipend/packages/mcp/dist/index.js
```

Then ask, for example: "Use stipend_fetch to buy https://stipend-theta.vercel.app/api/merchant/quote and tell me the
price you paid and the transaction."

### Claude Desktop

`claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "stipend": {
      "command": "node",
      "args": ["/absolute/path/to/stipend/packages/mcp/dist/index.js"],
      "env": {
        "STIPEND_AGENT_PRIVATE_KEY": "0x...",
        "STIPEND_ALLOWANCE_ID": "1",
        "STIPEND_MAX_PRICE": "2.00",
        "STIPEND_EXPECTED_PAY_TO": "0x21789dc925Fb23f42998aBA55848F1a9B8b064f3",
        "STIPEND_ALLOWED_ORIGINS": "https://stipend-theta.vercel.app"
      }
    }
  }
}
```

`0x21789dc9…64f3` is the `payTo` of the public demo merchant (`/api/merchant/catalog`).

## Tests

```sh
pnpm --filter @stipend-protocol/mcp test     # unit tests with a mocked agent, the three tools through an in-memory MCP client, and the
                                    # redirect / proof-binding guardrails with the real SDK agent against local HTTP servers
pnpm --filter @stipend-protocol/mcp build && node packages/mcp/scripts/live-run.mjs   # live, chain 97: a scripted MCP client buys
                                                                             # the demo merchant's quote (spends gas)
```

The live run's record is in [`docs/leak-lab-mcp.md`](../../docs/leak-lab-mcp.md) and `packages/mcp/results/live-run.json`.

## Stipend V4 — Confidential AI Procurement (Sealed RFQ)

When `STIPEND_RFQ_ADDRESS` and a pre-configured provider list are set, `@stipend-protocol/mcp` exposes seven narrowly scoped procurement tools (either standalone via `STIPEND_OPERATOR_PRIVATE_KEY` or alongside the three V3 tools):

| Tool | What it does |
|---|---|
| `stipend_rfq_list_providers()` | Lists pre-configured procurement providers, their specialties, on-chain owner approval status, and public RFQ policy. |
| `stipend_rfq_create_request(order_id, service_description, provider_ids?, quote_window_seconds?, settle_window_seconds?, pricing?, confirm_second_price?)` | Opens a sealed RFQ for 2–3 approved providers using deterministic `order_id -> orderRef` idempotency and optional persistent journal recovery. Defaults to `first_price`; `second_price` requires `confirm_second_price=true` AND owner on-chain opt-in (`operatorMaySecondPrice`). |
| `stipend_rfq_status(rfq_id)` | Returns public lifecycle status, quote count vs quorum, deadlines, seller authorization flags, and public allowance metadata (never caps, quotes, or payouts). |
| `stipend_rfq_request_quotes(rfq_id, service_description?)` | Requests encrypted quotes from invited pre-configured provider endpoints (`redirect: "error"`), re-reads on-chain RFQ state to verify submission, and strips any forbidden plaintext price fields. |
| `stipend_rfq_settle(rfq_id)` | Settles an open RFQ via FHE after the deadline once quorum is met. Idempotent across retries; a confirmed settlement does NOT prove positive payment. |
| `stipend_rfq_receipt(rfq_id)` | Returns verifiable contract addresses, confirmed transaction hashes, explorer URLs, and encrypted handles. |
| `stipend_rfq_retrieve_service(rfq_id)` | Requests delivery from quoting providers after settlement. Each provider independently decrypts its own payout and delivers only if `payout > 0`. Delivered supplier text is wrapped in `trustBoundary: "untrusted_supplier_data"` with prompt-injection signal detection. |

### V4 Environment Variables

| Variable | Required for RFQ | What |
|---|---|---|
| `STIPEND_RFQ_ADDRESS` | yes | Deployed `StipendRFQ` address on chain 97. |
| `STIPEND_OPERATOR_PRIVATE_KEY` | standalone yes; combined optional | Dedicated RFQ operator private key (never the owner or a seller key). Falls back to `STIPEND_AGENT_PRIVATE_KEY` when unset. |
| `STIPEND_RFQ_PROVIDERS_JSON` / `STIPEND_RFQ_PROVIDERS_FILE` | one required | JSON array of pre-configured providers (`id`, `name`, `specialty`, `serviceTitle`, `sellerAddress`, `endpointUrl`, `demoLocalProvider`). The AI model cannot supply arbitrary provider URLs. |
| `STIPEND_RFQ_JOURNAL_PATH` | no | Local JSON file (mode `0600`) for safe retry/resume across interrupted sessions. Stores public metadata and tx hashes only; fails closed on corrupt JSON or mismatched `rfqAddress`. |
| `STIPEND_EXPLORER_URL` | no | Explorer base URL (default `https://testnet.bscscan.com`). |

### Trust Boundary & Demo Providers

- **Operator-only key:** The MCP server refuses to execute RFQ writes if configured with the contract owner's key or a configured seller's key. The operator has zero FHE ACL grants on quotes, winner flags, spending caps, escrow receipts, or payouts.
- **Untrusted supplier content:** All delivered reports are isolated as passive data (`trustBoundary: "untrusted_supplier_data"`) and never treated as tool instructions.
- **Local demo providers (`providers.ts`):** `createDemoProvider` and `startDemoProviderServer` implement three locally controlled demo providers (AlphaFlow Research, Meridian Onchain Desk, Keystone Liquidity Labs) for end-to-end testing and demonstration. They are not independent commercial vendors.
## Compatibility notes for 0.1.0

The project uses TypeScript strict mode with `skipLibCheck: true`. Checking dependency declarations with TypeScript 5.9.3 reports errors in @zama-fhe/sdk 3.9.2, including a missing `operation` property even with its optional ethers and TanStack peers installed. This affects declaration checking. The Stipend client and MCP server run as ES modules.
