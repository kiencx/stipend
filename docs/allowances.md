# Encrypted spending allowances (Stipend V3)

The sealed-bid auctions in the [README](../README.md) pay through Stipend's allowance contract (V3). It also works on its
own: an owner gives an agent encrypted limits per payment and per period, and the agent pays merchants over HTTP 402.

*Your agent's wallet is its negotiating hand. Don't show it.*

An owner gives an AI agent a budget: a cap per payment and a budget per period. Both caps and the running spend are stored
**encrypted on-chain**, and the Stipend contract enforces them on ciphertexts. The agent pays for APIs and data through an
x402-style HTTP 402 flow without any seller, or the agent itself, being able to read how much it is allowed to spend. Funds
stay in the owner's wallet until an approved payment moves them to a merchant.

**See it first:** the [Leak Lab](https://stipend-theta.vercel.app/leak-lab) runs the same purchase twice on BSC testnet. A
seller bot reads an agent's public ERC-20 allowance (50.00) and quotes 45.00 for a 4.00 item; it cannot read the same budget
held as a Stipend allowance, its decryption attempt is refused by the ACL, and it quotes 4.00. No wallet needed to watch the
recorded run (every transaction linked); with one you can run it live.

![Leak Lab: the same purchase with a public allowance (45.00 paid) and a Stipend allowance (4.00 paid)](img/leak-lab.png)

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
| ![Demo agent log](img/demo-agent.png) | ![Owner console with decrypted caps and spending](img/owner-console.png) |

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
[`docs/architecture.md`](architecture.md).

## Use it from an AI agent

[`packages/mcp`](../packages/mcp/README.md) (`@stipend-protocol/mcp`) is a stdio MCP server with `stipend_fetch(url)`,
`stipend_pay(invoice)` and `stipend_status()`. It pays HTTP 402 invoices from the allowance with a hard client-side price limit
and a required list of merchants, and never returns the key or an invoice secret. It is a standard stdio MCP server;
configuration for Claude Code and Claude Desktop is in [`packages/mcp/README.md`](../packages/mcp/README.md). A scripted MCP
client bought from the deployed demo merchant with it: [`docs/leak-lab-mcp.md`](leak-lab-mcp.md).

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
tripwire tripped. The model never held a key. Script and records: [`apps/merchant-demo/e2e/agent-mcp.ts`](../apps/merchant-demo/e2e/agent-mcp.ts),
[`docs/leak-lab-mcp.md`](leak-lab-mcp.md#live-run-with-a-real-model-19-dec-2026-stipend-v3).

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
Threat model: [`docs/threat-model.md`](threat-model.md). Findings of the internal security reviews, each with its fix
and test: [`docs/security-review.md`](security-review.md).
