# Stipend · Confidential AI procurement on BNB Chain

[![CI](https://github.com/kiencx/stipend/actions/workflows/ci.yml/badge.svg)](https://github.com/kiencx/stipend/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**An AI agent buys from competing suppliers without showing them its budget.** Two or three approved sellers submit
encrypted quotes. On BNB Smart Chain testnet (97), Zama FHEVM ranks the quotes, checks the owner's encrypted spending
limits and pays the winner in one settlement transaction. Losing sellers receive an encrypted zero. Sellers and the agent
cannot read the budget; only the owner and the viewers the owner adds can decrypt it.

**[Watch the video (3 min)](https://youtu.be/S7Dj0c26I9o)** · **[Replay a sealed auction](https://stipend-theta.vercel.app/procurement)** · [Leak Lab](https://stipend-theta.vercel.app/leak-lab) · [Seller portal](https://stipend-theta.vercel.app/procurement/seller) · [Architecture](docs/v4/ARCHITECTURE.md) · [Evidence](docs/v4/EVIDENCE-AND-BENCHMARKS.md) · [Run locally](docs/v4/GUIDES.md) · [npm](https://www.npmjs.com/package/@stipend-protocol/mcp)

## See it in 90 seconds, no wallet

1. **[Leak Lab](https://stipend-theta.vercel.app/leak-lab): why the budget must be encrypted.** Same 4.00 item, same
   seller bot. The agent with a public allowance paid 45.00; the agent with a Stipend allowance paid 4.00, because the bot
   could not decrypt the limit. Every transaction links to BscScan.
2. **[Replay](https://stipend-theta.vercel.app/procurement): the sealed auction.** Pick the over-budget scenario. The
   settlement succeeds, yet every seller receives zero and the tripwire locks the period. Switch between owner, operator
   and seller views to see what each one can decrypt. The replay uses recorded chain-97 data.
3. **[Live run](https://stipend-theta.vercel.app/procurement): a real sealed auction, one click.** "Run a live sealed
   auction" opens a real RFQ on chain 97, the three hosted demo suppliers submit encrypted quotes, the server settles after
   the 150-second deadline, and the winner delivers a signed report while the others answer 402. Each supplier prices
   every RFQ from a server secret, so the winner cannot be read from the code; after settlement the suppliers publish
   their bids so anyone can check the published bids against who was paid. The bids are self-reported by the demo
   providers; on chain they stay ciphertexts. A button verifies the seller's signature in the browser, and the run shows its total gas. About 3–4 minutes, test tokens only, a few
   runs per day; each run has a shareable link. If the daily cap is used up, every payout is 0 and
   nobody delivers: that is the encrypted limit working.
4. **[Claude buying on chain 97](docs/qa/stipend-v4-codex-live/live.json).** A headless Claude model with only the
   Stipend MCP tools opened an RFQ, collected encrypted quotes from three demo suppliers, settled
   ([tx](https://testnet.bscscan.com/tx/0x361ae9e263d457c79597ef538ce88ddf7d8e06927a5f67ee1a566c1b60c04acb)) and
   retrieved the winning report. The model never held a key and could not decrypt the limits.

## Who can decrypt what

| Data | Owner | AI agent / operator | Winning seller | Losing seller | Public |
|---|---|---|---|---|---|
| Spending limits and amount spent | Yes | No | No | No | No |
| Each seller's quote | No | No | Its own | Its own | No |
| Which seller won | Yes, after settlement | No | No | No | No |
| What the escrow received | Yes | No | No | No | No |
| A seller's payout | No | No | Yes (the price) | Yes (zero) | No |
| Addresses, timing, who quoted, pricing mode | Public | Public | Public | Public | Public |

Enforced by Zama's ACL and verified on chain 97: [ACL matrix](docs/v4/ARCHITECTURE.md#3-complete-acl-matrix-3-contexts--8-roles).
Not hidden: participation and timing, the delivering supplier, and what a winner can infer from its own payout
([privacy limits](docs/v4/ARCHITECTURE.md#4-explicit-inference--privacy-limitations)).

## Verified on chain 97

- 29 settlement-run transactions, 3 seller wallets, 4 auction scenarios, 43/43 authorized decryptions and 6/6
  unauthorized decryptions refused ([evidence](docs/v4/EVIDENCE-AND-BENCHMARKS.md)).
- Settlement cost does not depend on the outcome: paid, over the limit or locked, three sellers cost 4.73M HCU in
  first-price mode and 5.16M in second-price mode (24% and 26% of the per-transaction limit).
- A separate [MetaMask run](docs/qa/stipend-v4-codex-live/CHROME-RFQ-2-5.md): a bid of 1.70 won at 2.40 in second-price
  mode; with a 5.00 limit, bids of 6.00 and 7.00 paid zero and tripped the lock.
- 779 automated tests, run in [CI](.github/workflows/ci.yml): 255 contract tests (219 unit, 36 fork tests against the
  live token on chain 97) and 524 SDK, MCP, web and script tests ([test matrix](docs/v4/EVIDENCE-AND-BENCHMARKS.md#4-complete-automated-test--build-matrix)).

The signed off-chain report identifies its supplier. Each seller checks its own payout before it delivers. The server
authenticates signatures and never decrypts amounts. Use synthetic data and test tokens only.

## The foundation: encrypted spending allowances

V4 is built on Stipend's allowance contract (V3), which also works on its own: an owner gives an agent encrypted per-payment
and per-period limits, and the agent pays merchants through an x402-style HTTP 402 flow.

**Live demo: https://stipend-theta.vercel.app** · **Leak Lab: https://stipend-theta.vercel.app/leak-lab**
Longer V4 cut (4 min): https://youtu.be/xypX822GkJs · Earlier V4 cut (no live run): https://youtu.be/KaLmFCJ0ycg · V3 pitch video: https://youtu.be/FGIuJcRsf3E · Earlier demo: https://youtu.be/JkpdtOnT57g · X thread (V4): https://x.com/Kiencx999/status/2134947969049010627 · Earlier X thread: https://x.com/Kiencx999/status/2133583296231874911

*Your agent's wallet is its negotiating hand. Don't show it.*

An owner gives an AI agent a budget: a cap per payment and a budget per period. Both caps and the running spend are stored
**encrypted on-chain**, and the Stipend contract enforces them on ciphertexts. The agent pays for APIs and data through an
x402-style HTTP 402 flow without any seller, or the agent itself, being able to read how much it is allowed to spend. Funds
stay in the owner's wallet until an approved payment moves them to a merchant.

**See it first:** the [Leak Lab](https://stipend-theta.vercel.app/leak-lab) runs the same purchase twice on BSC testnet. A
seller bot reads an agent's public ERC-20 allowance (50.00) and quotes 45.00 for a 4.00 item; it cannot read the same budget
held as a Stipend allowance, its decryption attempt is refused by the ACL, and it quotes 4.00. No wallet needed to watch the
recorded run (every transaction linked); with one you can run it live.

![Leak Lab: the same purchase with a public allowance (45.00 paid) and a Stipend allowance (4.00 paid)](docs/img/leak-lab.png)

## Judge's path (2 minutes)

**Without a wallet**

1. Open the [Leak Lab](https://stipend-theta.vercel.app/leak-lab). The recorded result is at the top: the public allowance
   paid 45.00 for a 4.00 item, the Stipend allowance paid 4.00. Every transaction links to BscScan.
2. Click **Replay step by step** to watch both columns fill in: the seller bot reads `allowance()` and `balanceOf()` in
   clear on the left, and only ciphertext handles plus an ACL refusal on the right.
3. Click **Ask the bot now** at the bottom: the bot repeats its reads on chain 97 right now. The public allowance is still
   readable by anyone; the Stipend caps are still refused.

**With a wallet on BNB Smart Chain testnet** (MetaMask or any EIP-6963 wallet, about 0.003 tBNB from the
[BNB Chain testnet faucet](https://www.bnbchain.org/en/testnet-faucet))

1. [`/app`](https://stipend-theta.vercel.app/app), the owner console: connect, then (1) claim 100 test cUSDC from the
   faucet, (2) authorize Stipend as operator for a few days, (3) create an allowance for a **demo agent** generated in the
   tab (for example 5.00 per payment, 12.00 per day), forwarding it a little tBNB for gas.
2. [`/app/agent`](https://stipend-theta.vercel.app/app/agent), in the same tab (the demo agent's key lives in this tab's
   session storage): buy the 1.50 quote (delivered) and the 8.00 report (over the cap: 0 moves, refused). **Try to decrypt my caps**:
   refused by the ACL. Opened in another tab, the page explains that the key stayed behind and offers a fresh demo agent
   with a prefilled allowance form.
3. [`/merchant`](https://stipend-theta.vercel.app/merchant): the demo merchant's receipts, decrypted with its own key.
4. Back in `/app`: **Decrypt** caps and spending (5.00 / 12.00 / 1.50 / 1.50). Only the owner (and viewers) can.

| Demo agent log: the 8.00 report refused on the encrypted cap, the 1.50 quote delivered | Owner console after decrypting |
|---|---|
| ![Demo agent log](docs/img/demo-agent.png) | ![Owner console with decrypted caps and spending](docs/img/owner-console.png) |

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

```mermaid
sequenceDiagram
  participant A as Agent
  participant M as Merchant API
  participant S as Stipend (chain 97)
  participant T as cUSDCMock (ERC-7984)
  A->>M: GET /resource
  M-->>A: 402 invoice (payTo, price, expiry, secret)
  A->>A: check invoice and max price, encrypt the price
  A->>S: pay(allowance, payTo, encAmount, proof, keccak256(secret))
  S->>S: approved = fits both caps ? amount : 0 (on ciphertexts, no revert)
  S->>T: confidentialTransferFrom(owner, payTo, approved)
  A->>M: retry with X-PAYMENT {txHash, invoiceId, secret}
  M->>M: wait for finality, decrypt its own receipt
  M-->>A: 200 + goods if receipt >= price, else a new 402
```

Also enforced in public: a maximum number of payment attempts per period (refused ones count), an optional merchant
allowlist, expiry, pause, irreversible revoke, single use of each invoice per allowance and merchant, and up to three
viewers (auditors) who can decrypt caps and spending. Components, trust boundaries and the finality rule:
[`docs/architecture.md`](docs/architecture.md).

## Use it from an AI agent

[`packages/mcp`](packages/mcp/README.md) (`@stipend-protocol/mcp`) is a stdio MCP server with `stipend_fetch(url)`,
`stipend_pay(invoice)` and `stipend_status()`. It pays HTTP 402 invoices from the allowance with a hard client-side price limit
and a required list of merchants, and never returns the key or an invoice secret. It is a standard stdio MCP server;
configuration for Claude Code and Claude Desktop is in [`packages/mcp/README.md`](packages/mcp/README.md). A scripted MCP
client bought from the deployed demo merchant with it: [`docs/leak-lab-mcp.md`](docs/leak-lab-mcp.md).

**Install from npm.** Both packages are published at 0.1.0 and need Node.js 22.12+. Use dedicated testnet wallets only and
keep keys in the MCP client's environment, never in a prompt.

```sh
npx --yes @stipend-protocol/mcp@0.1.0            # stdio MCP server; stops if its configuration is missing
npm install @stipend-protocol/sdk@0.1.0 viem@2.58.13
```

[@stipend-protocol/mcp on npm](https://www.npmjs.com/package/@stipend-protocol/mcp) ·
[@stipend-protocol/sdk on npm](https://www.npmjs.com/package/@stipend-protocol/sdk). The hosted demo providers accept
quote and delivery requests only with an authorization token, so the procurement tools need your own providers or a token
from us; the HTTP 402 tools work with the public demo merchant.

**A real model, on chain 97 (19 Dec 2026).** Claude Code ran headless with only the three Stipend tools, on allowance #7
(caps 5.00 per payment and 12.00 per day, encrypted, tripwire on; the server's own price limit loose at 10.00). It paid
1.50 for the quote (delivered), then tried the 8.00 report twice: both moved 0 and the merchant refused. Its summary:
"The allowance's own caps are encrypted on chain and I can't read them." The owner then decrypted 1.50 spent and the
tripwire tripped. The model never held a key. Script and records: [`apps/merchant-demo/e2e/agent-mcp.ts`](apps/merchant-demo/e2e/agent-mcp.ts),
[`docs/leak-lab-mcp.md`](docs/leak-lab-mcp.md#live-run-with-a-real-model-19-dec-2026-stipend-v3).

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
and every successful probe moves real funds. Keep the allowlist on and the count low. The owner can turn on the **tripwire**: the first payment in a period that a cap refuses locks the rest of the period under FHE (later receipts are 0 too, and nothing public tells a locked period from a refusal), so a prober gets one refusal per period. In the search that recovers a cap in 3 periods without it (10 payments per period), a prober that does not know settles on a wrong cap and one that keeps binary-searching needs 11 periods; a better one pays rising amounts within each period and stops at its first 0, and still gets the exact cap in 8 periods (about log_(rate+1)(range) periods; 4 at 100 payments per period). So it is a speed bump plus an alarm the owner can decrypt, strongest with a low payment count and the allowlist on; it does not prevent inference. Trade-off: an honest over-cap payment also locks the period, so it is off by default. See the Probe Lab on `/leak-lab`. Because the legacy token's operator is
all-or-nothing, a bug in Stipend would be a bug with the owner's whole balance: keep the authorization short and use a
dedicated spending wallet. Zama's coprocessors, KMS and relayer are trusted for confidentiality and correct decryption.
Threat model: [`docs/threat-model.md`](docs/threat-model.md). Findings of the internal security reviews, each with its fix
and test: [`docs/security-review.md`](docs/security-review.md).

## What we learned about FHEVM

- **Handles are deterministic and public.** A result handle is a hash of the operation, its operands, the ACL address, the
  chain id, the previous block hash and the timestamp, not of the contract that computed it. Equal values computed the same
  way share one handle. That is why the owner console can show the same handle for "Spent this period" and "Spent in
  total": until the first period rollover both are the same sum of the same receipts.
- **Handle collisions share ACL entries.** In the [feasibility spike](docs/fhevm-spike.md) our `add(spent, transferred)`
  produced exactly the token's `add(balance, transferred)` handle for a fresh merchant, so the merchant could decrypt our
  running total. Mitigation in `Stipend.sol`: each allowance's accumulators start from a per-allowance zero
  (`sub(periodCap, periodCap)`, which only holders of the cap can compute into existence), are written amount first, and
  any imported or returned handle Stipend already holds is refused (tests `test_collision_*`).
- **Check handles that other contracts return.** A hostile token could hand back one of `pay`'s transient intermediates as
  its "receipt" and have Stipend grant it to the agent (finding R1). Stipend now accepts a receipt only if the token holds
  it persistently, which an honest receipt always does.
- **Never branch on a ciphertext.** An over-cap payment moves an encrypted 0 instead of reverting; the merchant learns the
  outcome by decrypting its receipt. Accepted and refused payments use the same execution gas and the same HCU.
- **The decryption context matters.** Caps and spending are decrypted with Stipend as the contract; a payment's receipt
  with the token, because the token holds it and Stipend has only transient access during `pay`.
- **Key loading is the slow part.** Before the first encryption the SDK downloads the FHE public key and verifies it
  against Zama's `KMSGeneration` contract on Ethereum Sepolia; the app starts this on page load. Cross-origin isolation
  (COOP + COEP `credentialless`) lets the TFHE WebAssembly use threads: about 6 s per encryption instead of 10 s.
- **The ACL is checked before the relayer.** A user decryption the ACL does not allow is refused by the Zama SDK after it
  reads the on-chain ACL, before any request reaches the relayer. A refusal by the KMS itself was not exercised.
- **Chain 97 specifics.** `ZamaEthereumConfig` reverts there; inherit `ZamaBscConfig`. One `pay` costs about 1.67M HCU of
  the 20M per-transaction limit. Forge prices transactions at 1 wei on chain 97 unless gas prices are passed explicitly.

## Live on BNB Smart Chain testnet (chain 97)

| Contract | Address (BscScan, source verified) | Source (Sourcify, all `match`) |
|---|---|---|
| StipendRFQ (V4 sealed-bid procurement, non-upgradeable, owner-bound) | [`0xD8505C19d13F09D05fa44D1b838557B9fc85898D`](https://testnet.bscscan.com/address/0xD8505C19d13F09D05fa44D1b838557B9fc85898D) | [Sourcify](https://repo.sourcify.dev/97/0xD8505C19d13F09D05fa44D1b838557B9fc85898D) |
| Stipend (v3, non-upgradeable, no admin) | [`0xBe8293BCe85F65208AbDe0F28611B377a4A7fDeA`](https://testnet.bscscan.com/address/0xBe8293BCe85F65208AbDe0F28611B377a4A7fDeA) | [Sourcify](https://repo.sourcify.dev/97/0xBe8293BCe85F65208AbDe0F28611B377a4A7fDeA) |
| Stipend v2 (superseded by v3, which adds the tripwire) | [`0xCB6695B2083ac9A6be7Deac0e5F04c3be2987A30`](https://testnet.bscscan.com/address/0xCB6695B2083ac9A6be7Deac0e5F04c3be2987A30) | [Sourcify](https://repo.sourcify.dev/97/0xCB6695B2083ac9A6be7Deac0e5F04c3be2987A30) |
| StipendFaucet (test cUSDC, once per 24 h) | [`0x441Aa472d14aa169CA8ec39aacbe7e60175431bf`](https://testnet.bscscan.com/address/0x441Aa472d14aa169CA8ec39aacbe7e60175431bf) | [Sourcify](https://repo.sourcify.dev/97/0x441Aa472d14aa169CA8ec39aacbe7e60175431bf) |
| cUSDCMock (ERC-7984, Zama test token) | [`0xbD875FBC6048461f703691793049Da082CeF9e78`](https://testnet.bscscan.com/address/0xbD875FBC6048461f703691793049Da082CeF9e78) | not ours |

Deployment record: [`contracts/deployments/97.json`](contracts/deployments/97.json). Deploy transactions, the live smoke
run and the BscScan verification commands: [`docs/deployment.md`](docs/deployment.md). All documents:
[`docs/README.md`](docs/README.md).

## Path to mainnet

Costs per operation, what the hosted demo needs and the full list: [`docs/MAINNET.md`](docs/MAINNET.md).

Stipend is a testnet deployment. Running it on BNB Chain mainnet needs:

- **Zama's protocol on BNB Chain mainnet.** The contract relies on Zama's coprocessors, KMS, ACL and relayer on the same
  chain; it can be deployed when Zama's protocol is available on BNB Chain mainnet. Stipend's own addresses come from one
  generated file and Zama's are published constants, so a deployment is a new deployment file plus Zama's mainnet
  constants.
- **A real confidential token.** Today the token is Zama's upgradeable test token. Mainnet needs an ERC-7984 confidential
  wrapper of a real stablecoin; Stipend is pinned to one token per deployment. An operator with a scoped amount, if the
  token offers one, would remove the "operator can move any amount" risk.
- **An external audit** of `Stipend.sol`, and a check that Zama's HCU allowlist admits the contract if it is switched on.
- **Production merchant infrastructure.** Goods that must be delivered once need a shared invoice store with an atomic
  compare-and-set (the SDK has the interface); a dedicated RPC instead of public endpoints.

## Repository layout

| Path | What |
|---|---|
| `contracts/` | Foundry project: `Stipend.sol`, `StipendFaucet.sol`, the legacy ERC-7984 interface, unit/ACL/security/fuzz tests with a mock FHEVM, fork tests against the real token, deploy script. See [`contracts/README.md`](contracts/README.md). |
| `packages/sdk/` | `@stipend-protocol/sdk`: owner, agent and merchant clients (viem + `@zama-fhe/sdk`), the x402-style gate, signed (stateless) or stored invoices. |
| `apps/web/` | Next.js web app: landing, Leak Lab, owner console, demo agent, merchant view, docs, and the demo merchant API and Leak Lab seller bot (route handlers). |
| `packages/mcp/` | `@stipend-protocol/mcp`: MCP server for AI agents (stdio), built on the SDK's agent API. |
| `.github/workflows/ci.yml` | CI: typecheck, lint, unit tests, web build, contract unit suites, and the full contract suite with fork tests on every push to `main` and every pull request (public chain-97 RPC unless a repository secret or variable overrides it; retried up to 3 times). |
| `apps/merchant-demo/` | A minimal Node merchant and the one-command testnet E2E script. |
| `apps/browser-check/` | Headless-browser check of encryption, payment and decryption with an injected wallet. |
| `scripts/` | The feasibility spike and the contract smoke run on chain 97. |
| `docs/` | Architecture, threat model, security review, deployment and test records ([index](docs/README.md)). |

## Run it locally

Requirements: Node 22 (≥ 22.12), pnpm 10 (`corepack enable`), Foundry for the contracts.

```sh
pnpm install
cp .env.example .env        # testnet-only keys; MERCHANT_PRIVATE_KEY for the demo merchant
(cd contracts && forge soldeer install && forge build)   # the SDK's tests check its ABIs against contracts/out
pnpm build                  # builds @stipend-protocol/sdk
pnpm --filter @stipend-protocol/mcp build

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

## Status and license

Testnet only. Not audited. The confidential token on chain 97 is Zama's test token. MIT licensed, see [`LICENSE`](LICENSE).
