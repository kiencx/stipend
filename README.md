# Stipend

**Encrypted spending allowances for AI agents**, on BNB Smart Chain testnet (chain 97) with the Zama Protocol (FHEVM).

*Your agent's wallet is its negotiating hand. Don't show it.*

An owner gives an AI agent a budget: a cap per payment and a budget per period. Both caps and the running spend are stored
**encrypted on-chain**, and the Stipend contract enforces them on ciphertexts. The agent pays for APIs and data through an
x402-style HTTP 402 flow without any seller, or the agent itself, being able to read how much it is allowed to spend. Funds
stay in the owner's wallet until an approved payment moves them to a merchant.

**See it first:** the [Leak Lab](https://stipend-theta.vercel.app/leak-lab) runs the same purchase twice on BSC testnet. A
seller bot reads an agent's public ERC-20 allowance (50.00) and quotes 45.00 for a 4.00 item; it cannot read the same budget
held as a Stipend allowance, its decryption attempt is refused by the ACL, and it quotes 4.00. No wallet needed to watch the
recorded run (every transaction linked); with one you can run it live.

## The problem

- **A public allowance is a price ceiling.** With an ERC-20 `approve(agent, 500 USDC)`, every seller can read the allowance
  and the balance, and quote just under it. Spend per supplier is visible to competitors.
- **Confidential tokens hide amounts, but operators are all-or-nothing.** On the ERC-7984 confidential token deployed on
  BSC testnet (cUSDCMock), an operator may move *any* amount until its expiry. Handing that to an agent means one leaked key
  or one prompt injection can drain the wallet. There is no per-payment cap, budget per period, merchant list or rate limit.

## How it works

1. **Authorize, briefly.** The owner makes Stipend an operator of their cUSDCMock for a few days (`setOperator(stipend,
   until)`). Stipend is non-custodial: it holds no funds.
2. **Set encrypted caps.** The owner's browser encrypts a per-payment cap and a budget per period under one input proof;
   one transaction creates the allowance (agent, period length, expiry, max payments per period are public).
3. **The agent pays.** On a `402` invoice the agent encrypts the price and calls `pay()`. The contract computes, on
   ciphertexts, `approved = (amount <= perTxCap && amount <= room) ? amount : 0` and moves `approved` from the owner to the
   merchant. It never branches or reverts on an encrypted value: an accepted and a refused payment look the same on chain.
4. **Each side decrypts its part.** The merchant decrypts what it received and delivers (or not). The owner decrypts caps
   and spending at any time. The agent cannot decrypt its caps.

Also enforced in public: a maximum number of payment attempts per period (refused ones count), an optional merchant
allowlist, expiry, pause, irreversible revoke, single use of each invoice per allowance and merchant, and up to three
viewers (auditors) who can decrypt caps and spending.

## Use it from an AI agent

[`packages/mcp`](packages/mcp/README.md) (`@stipend/mcp`) is a stdio MCP server with `stipend_fetch(url)`,
`stipend_pay(invoice)` and `stipend_status()`. It pays HTTP 402 invoices from the allowance with a hard client-side price limit
and a required list of merchants, and never returns the key or an invoice secret. Claude Code and Claude Desktop
configuration: [`packages/mcp/README.md`](packages/mcp/README.md). A scripted MCP client bought from the deployed demo
merchant with it: [`docs/g4.md`](docs/g4.md).

## Who can decrypt what

| Data | Owner | Agent | Merchant | Viewer | Outsider |
|---|---|---|---|---|---|
| Per-payment cap, period budget | Yes | **No** (ACL-enforced); can only infer by paying | No | Yes | No |
| Spent in period, lifetime spent | Yes | No ACL access, but it can sum its own receipts | No | Yes, from when added | No |
| One payment's amount | Yes | Yes, its own | Yes, what it received | Yes, while a viewer | No |
| Whether a payment succeeded | Yes | Yes | Yes | Yes | No* |
| Addresses, timing, payment count, invoice ids | Public | Public | Public | Public | Public |

\* What the protocol enforces. Anyone who can decrypt a value can publish it; the demo merchant of the web app publishes its
receipts on purpose.

**Limits, stated plainly.** The agent (or a merchant raising its quotes) can still *infer* a cap by paying: each receipt is
the amount or 0, so a binary search needs about log2(range) attempts. `maxPaymentsPerPeriod` bounds the rate, not the total,
and every successful probe moves real funds. Keep the allowlist on and the count low. Because the legacy token's operator is
all-or-nothing, a bug in Stipend would be a bug with the owner's whole balance: keep the authorization short and use a
dedicated spending wallet. Zama's coprocessors, KMS and relayer are trusted for confidentiality and correct decryption. The
full table, threat model and design decisions are in [`contracts/README.md`](contracts/README.md).

## Live on BNB Smart Chain testnet (chain 97)

| Contract | Address |
|---|---|
| Stipend (v2, non-upgradeable, no admin) | [`0xCB6695B2083ac9A6be7Deac0e5F04c3be2987A30`](https://testnet.bscscan.com/address/0xCB6695B2083ac9A6be7Deac0e5F04c3be2987A30) |
| StipendFaucet (test cUSDC, once per 24 h) | [`0x441Aa472d14aa169CA8ec39aacbe7e60175431bf`](https://testnet.bscscan.com/address/0x441Aa472d14aa169CA8ec39aacbe7e60175431bf) |
| cUSDCMock (ERC-7984, Zama test token) | [`0xbD875FBC6048461f703691793049Da082CeF9e78`](https://testnet.bscscan.com/address/0xbD875FBC6048461f703691793049Da082CeF9e78) |

Deployment record: [`contracts/deployments/97.json`](contracts/deployments/97.json). Sample transactions and timings:
[`docs/g1-deploy.md`](docs/g1-deploy.md), [`docs/g2-e2e.md`](docs/g2-e2e.md), [`docs/g3-web.md`](docs/g3-web.md),
[`docs/g4.md`](docs/g4.md).

## Repository layout

| Path | What |
|---|---|
| `contracts/` | Foundry project: `Stipend.sol`, `StipendFaucet.sol`, the legacy ERC-7984 interface, unit/ACL/security/fuzz tests with a mock FHEVM, fork tests against the real token, deploy script. See [`contracts/README.md`](contracts/README.md). |
| `packages/sdk/` | `@stipend/sdk`: owner, agent and merchant clients (viem + `@zama-fhe/sdk`), the x402-style gate, signed (stateless) or stored invoices. |
| `apps/web/` | Next.js web app: landing, Leak Lab, owner console, demo agent, merchant view, docs, and the demo merchant API and Leak Lab seller bot (route handlers). |
| `packages/mcp/` | `@stipend/mcp`: MCP server for AI agents (stdio), built on the SDK's agent API. |
| `.github/workflows/ci.yml` | CI: typecheck, lint, unit tests, web build, contract unit suites; the full contract suite (with fork tests) when the RPC secret is set. |
| `apps/merchant-demo/` | A minimal Node merchant and the one-command testnet E2E script. |
| `apps/browser-check/` | Headless-browser check of encryption, payment and decryption with an injected wallet. |
| `scripts/` | Spike and smoke scripts used while bringing the contracts up. |
| `docs/` | Spike results, deployment log, SDK E2E results, web app notes, Vercel deployment guide. |

## Run it locally

Requirements: Node 22 (≥ 22.12), pnpm 10 (`corepack enable`), Foundry for the contracts.

```sh
pnpm install
cp .env.example .env        # testnet-only keys; MERCHANT_PRIVATE_KEY for the demo merchant
(cd contracts && forge soldeer install && forge build)   # the SDK's tests check its ABIs against contracts/out
pnpm build                  # builds @stipend/sdk
pnpm --filter @stipend/mcp build

pnpm test                   # SDK, web and MCP unit tests (no network)
pnpm typecheck && pnpm lint

pnpm web:build && pnpm web:start           # web app on http://localhost:3000
pnpm web:e2e                               # Playwright on chain 97, incl. the live Leak Lab (spends a little tBNB)
pnpm e2e:testnet                           # SDK end-to-end run on chain 97 (spends a little tBNB)
pnpm test:network                          # read-only checks against chain 97 and the Zama relayer

cd contracts
FOUNDRY_PROFILE=unit forge test            # unit suites, no RPC
BNB_SMART_CHAIN_TESTNET_RPC_URL=https://bsc-testnet-rpc.publicnode.com forge test   # full suite incl. fork tests
```

Deploying the web app: [`docs/deploy-vercel.md`](docs/deploy-vercel.md).

## Status

Testnet only. Not audited. The confidential token on chain 97 is Zama's test token; a mainnet deployment needs Zama's
protocol on BNB Chain mainnet.
