# HackQuest submission text

The [live page](https://www.hackquest.io/projects/Stipend) leads with the V4 sealed auctions and was last updated on
23 Dec 2026. The long description below is the earlier V3 text; links, contracts and test counts are current.

## Project name

Stipend

## Tagline (one line)

Encrypted spending allowances for AI agents: caps that sellers cannot read and the agent cannot decrypt, enforced on BNB Chain with Zama FHEVM.

Short variant (at most 100 characters):

Encrypted spending caps for AI agents: sellers can't read them, the agent can't decrypt them.

## Short description (about 50 words)

Stipend lets an owner give an AI agent a budget whose caps are encrypted on chain. The contract checks each payment
against the caps on ciphertexts and moves the amount or 0, so sellers cannot read the agent's ceiling and price up to
it. Live on BNB Smart Chain testnet with Zama FHEVM.

## Full description

### The problem

AI agents are starting to pay for APIs, data and services on their own. Today an owner has two ways to give an agent a
budget, and both break:

- **A public ERC-20 allowance is a price ceiling.** Anyone can read `allowance()` and `balanceOf()`. A seller that sees an
  agent may spend 50 quotes just under 50. Our Leak Lab shows it on testnet: a scripted seller bot that quotes 90% of
  any ceiling it can read charged 45.00 for an item listed at 4.00, because the agent pays any quote within its budget.
- **Confidential tokens hide amounts, but their operators are all-or-nothing.** On the ERC-7984 confidential token on BSC
  testnet (Zama's cUSDCMock), an operator may move any amount until its expiry. Giving that to an agent means one leaked
  key or one prompt injection can drain the wallet: there is no per-payment cap, budget per period, merchant list or
  rate limit.

With a public limit this use case does not work: the limit itself is what the seller exploits. It needs a limit that
is enforced on chain but readable only by the owner.

### The solution

Stipend is a policy contract between the owner's wallet and the agent. The owner makes Stipend an operator of its
confidential token for a few days (funds stay in the owner's wallet; Stipend holds none) and creates an allowance with
two encrypted caps: a maximum per payment and a budget per period. The agent pays through Stipend; the contract compares
the encrypted price with both caps on ciphertexts and transfers either the amount or 0. It never branches or reverts on
an encrypted value, so to an outsider a refused payment looks exactly like an accepted one.

Same 4.00 item, same seller bot, same 50.00 budget: the public allowance paid 45.00, the Stipend allowance paid 4.00.

### How it works

1. **Authorize, briefly.** `cUSDCMock.setOperator(stipend, until)`, for a few days.
2. **Set encrypted caps.** The owner's browser encrypts the per-payment cap and the period budget under one input proof;
   one `createAllowance` transaction stores them. Agent, period length, expiry and the maximum number of payments per
   period are public.
3. **The agent pays.** A merchant answers a request with an HTTP 402 invoice (x402-style). The agent encrypts the price
   and calls `pay()`. On ciphertexts: `approved = (amount <= perPaymentCap && amount <= remainingBudget) ? amount : 0`,
   then `confidentialTransferFrom(owner, merchant, approved)`, then the spent totals are updated with what actually moved.
4. **Each side decrypts its part.** The merchant decrypts its receipt and delivers if it received the price. The owner
   decrypts caps and spending whenever it wants.

Also enforced in public: a maximum number of payment attempts per period (refused attempts count), an optional merchant
allowlist, expiry, pause, irreversible revoke, single use of each invoice, and up to three viewers (auditors).

Viewers have their own read-only view: a wallet the owner adds as a viewer connects to the web app, sees the allowances
shared with it under "Shared with me", and decrypts the caps and spending totals with its own signature. It sends no
transaction and has no way to change, pause or spend from the allowance.

### What is encrypted, and who can decrypt it

| Data | Owner | Agent | Merchant | Viewer | Outsider |
|---|---|---|---|---|---|
| Per-payment cap, period budget | Yes | No (ACL-enforced); can only infer them by paying | No | Yes | No |
| Spent in period, lifetime spent | Yes | No ACL access, but it can sum its own receipts | No | Yes, from when added | No |
| One payment's amount | Yes | Yes, its own | Yes, what it received | Yes, while a viewer | No |
| Whether a payment succeeded | Yes | Yes | Yes | Yes | No (what the protocol enforces; anyone who can decrypt a value can publish it, and the demo merchant publishes its receipts on purpose) |
| Addresses, timing, payment count, invoice ids | Public | Public | Public | Public | Public |

Decryption is Zama user decryption: the user and the decryption context (the contract) must both hold persistent access
to the handle in Zama's ACL. Stipend never grants the agent access to a cap. In the Leak Lab, the seller bot's own
decryption attempt is refused by the Zama SDK's check of the on-chain ACL before any request reaches the relayer.

### Tech stack

- **Contracts:** Solidity 0.8.27, Foundry, Zama `@fhevm/solidity` 0.14.9 (`ZamaBscConfig`), the ERC-7984 confidential
  test token deployed on BSC testnet (cUSDCMock). `Stipend.sol` is non-upgradeable, has no admin and holds no funds.
- **SDK (`@stipend-protocol/sdk`):** TypeScript, viem, `@zama-fhe/sdk` 3.9.2. Owner, agent and merchant clients, an x402-style HTTP
  402 gate with signed stateless invoices, finality and reorg checks before delivery.
- **Web app:** Next.js 16, React 19, wagmi (EIP-6963 wallet discovery), Tailwind CSS 4, deployed on Vercel. Landing, Leak
  Lab, owner console, demo agent, merchant view, docs; the demo merchant API and the Leak Lab seller bot are route
  handlers.
- **MCP server (`@stipend-protocol/mcp`):** the MCP TypeScript SDK v2 (`@modelcontextprotocol/server` 2.5.0), stdio, tools
  `stipend_fetch`, `stipend_pay`, `stipend_status`, with a hard price limit, a required merchant list, no redirects
  followed and no key or invoice secret in any tool result.
- **Network:** BNB Smart Chain testnet (chain 97) with the Zama Protocol (coprocessors, KMS, ACL, relayer).

### What was built during the hackathon

Everything in the repository, starting from an empty repository on 17 Dec 2026:

- a feasibility spike on chain 97 that checked seven assumptions about the confidential token and FHEVM (and found the
  handle-collision issue described below);
- `Stipend.sol` and a testnet faucet, deployed and verified on Sourcify;
- `@stipend-protocol/sdk` with an end-to-end run on testnet;
- the web app with the Leak Lab, the owner console, a read-only view for viewers (auditors), an in-browser demo agent
  and a demo merchant;
- `@stipend-protocol/mcp`;
- internal security reviews (each finding with its fix or mitigation and a test, in `docs/security-review.md`), CI, and the
  documentation.

### Challenges, and what we learned about FHEVM

- **Handles are deterministic and public.** A result handle is a hash of the operation, its operands, the chain and the
  block, not of the contract that computed it. In the spike, our `add(spent, transferred)` produced exactly the token's
  `add(balance, transferred)` handle for a fresh merchant, so the merchant could have decrypted our running total. Each
  allowance now starts its accumulators from a per-allowance zero that only holders of the cap can compute, and Stipend
  refuses imported or returned handles it already holds.
- **Check handles that other contracts return.** A hostile token could return one of `pay()`'s intermediate values as its
  "receipt" and have Stipend grant it to the agent. Stipend accepts a receipt only if the token holds it persistently;
  the contract was redeployed (v2) with that fix and the first version retired.
- **Never branch on a ciphertext.** An over-cap payment moves an encrypted 0 instead of reverting; accepted and refused
  payments use the same execution gas and the same HCU.
- **The decryption context matters.** Caps and spending decrypt with Stipend as the context; a payment receipt with the
  token, because the token holds it.
- **Key loading is the slow part.** Before the first encryption the SDK downloads the FHE public key and verifies it
  against Zama's contract on Ethereum Sepolia. Cross-origin isolation lets the TFHE WebAssembly use threads: about 6 s
  per encryption instead of 10 s.
- **Chain 97 specifics.** `ZamaEthereumConfig` reverts there (use `ZamaBscConfig`); one `pay()` costs about 1.67M HCU of
  the 20M per-transaction limit; Forge prices transactions at 1 wei on chain 97 unless gas prices are passed explicitly.

### Limitations

- Addresses, timing, the number of payments, invoice ids and which allowance paid which merchant are public. Stipend
  hides amounts and limits, not the payment graph.
- The agent, or a merchant raising its quotes, can infer the caps by paying: each receipt is the amount or 0, so a binary
  search takes about log2(range) attempts. The per-period payment limit bounds the rate, not the total, and every
  successful probe moves funds. The opt-in tripwire slows this down: the first refusal in a period locks the rest of
  the period under FHE, so a prober gets one refusal per period. A binary search then takes 11 periods instead of 3;
  a better prober pays rising amounts and stops at its first 0, and needs 8 (about log_(rate+1)(range) periods). The
  owner can decrypt the tripped flag as an alarm. A speed bump, best with a low payment limit and the allowlist on;
  it does not prevent probing.
- On this test token an operator can move any amount until its expiry. A bug in Stipend would be a bug with the owner's
  whole balance: keep the authorization short and use a dedicated spending wallet.
- Zama's coprocessors, KMS and relayer are trusted for confidentiality and correct decryption.
- In second-price mode the winner is paid the second-lowest quote. If that second price is above the owner's encrypted cap, the payment is refused and every seller receives zero, even when the lowest quote alone would have fitted. First-price mode (used by the one-click live run) pays the winner's own quote. In the live run each demo supplier prices every RFQ from a server secret (1.20–1.87 cUSDCMock, distinct per RFQ) and publishes its bid only after settlement, so anyone can check the published bids against who was paid. The bids are self-reported by the demo providers; on chain they stay ciphertexts.
- Testnet only, test tokens only, not audited.

### What's next

- Deploy on BNB Chain mainnet when Zama's protocol is available there, with an ERC-7984 wrapper of a real stablecoin.
- An external audit of `Stipend.sol`.
- A scoped operator (a maximum amount instead of all-or-nothing), if the token offers one.
- Production merchant infrastructure: a shared invoice store with atomic compare-and-set for goods delivered once, and a
  dedicated RPC.
- Agent integrations on top of `@stipend-protocol/mcp`.

## Track

Zama

## Links

| | |
|---|---|
| Repository | https://github.com/kiencx/stipend |
| Live demo | https://stipend-theta.vercel.app |
| Bid in a live auction (no wallet needed) | https://stipend-theta.vercel.app/try |
| Leak Lab (no wallet needed) | https://stipend-theta.vercel.app/leak-lab |
| Video (V4, 2:41, with a live no-wallet auction) | https://youtu.be/qk5MR1Tw-SA |
| Earlier V4 video (2:49, with one-click live run) | https://youtu.be/S7Dj0c26I9o |
| Longer V4 cut (3:56) | https://youtu.be/xypX822GkJs |
| Earlier V4 cut | https://youtu.be/KaLmFCJ0ycg |
| MCP server on npm | https://www.npmjs.com/package/@stipend-protocol/mcp |
| SDK on npm | https://www.npmjs.com/package/@stipend-protocol/sdk |
| Pitch video (v3) | https://youtu.be/FGIuJcRsf3E |
| Earlier demo video | https://youtu.be/JkpdtOnT57g |
| X thread (V4) | https://x.com/Kiencx999/status/2134947969049010627 |
| Earlier X thread (V3) | https://x.com/Kiencx999/status/2133583296231874911 |

## Contracts on BNB Smart Chain testnet (chain 97)

| Contract | Address | BscScan | Source |
|---|---|---|---|
| StipendRFQ (V4 sealed-bid procurement, owner-bound) | `0xD8505C19d13F09D05fa44D1b838557B9fc85898D` | https://testnet.bscscan.com/address/0xD8505C19d13F09D05fa44D1b838557B9fc85898D | https://repo.sourcify.dev/97/0xD8505C19d13F09D05fa44D1b838557B9fc85898D |
| StipendRFQ (guest market for /try) | `0x337c2C18108630f3bd5cDA90cDdD7884DD61242C` | https://testnet.bscscan.com/address/0x337c2C18108630f3bd5cDA90cDdD7884DD61242C | https://repo.sourcify.dev/97/0x337c2C18108630f3bd5cDA90cDdD7884DD61242C |
| Stipend (v3, non-upgradeable, no admin) | `0xBe8293BCe85F65208AbDe0F28611B377a4A7fDeA` | https://testnet.bscscan.com/address/0xBe8293BCe85F65208AbDe0F28611B377a4A7fDeA | https://repo.sourcify.dev/97/0xBe8293BCe85F65208AbDe0F28611B377a4A7fDeA |
| Stipend v2 (superseded by v3) | `0xCB6695B2083ac9A6be7Deac0e5F04c3be2987A30` | https://testnet.bscscan.com/address/0xCB6695B2083ac9A6be7Deac0e5F04c3be2987A30 | https://repo.sourcify.dev/97/0xCB6695B2083ac9A6be7Deac0e5F04c3be2987A30 |
| StipendFaucet (test cUSDC, once per 24 h) | `0x441Aa472d14aa169CA8ec39aacbe7e60175431bf` | https://testnet.bscscan.com/address/0x441Aa472d14aa169CA8ec39aacbe7e60175431bf | https://repo.sourcify.dev/97/0x441Aa472d14aa169CA8ec39aacbe7e60175431bf |
| cUSDCMock (ERC-7984, Zama's test token, not ours) | `0xbD875FBC6048461f703691793049Da082CeF9e78` | https://testnet.bscscan.com/address/0xbD875FBC6048461f703691793049Da082CeF9e78 | |

Source code is verified on Sourcify for every contract we deployed (Sourcify status `match`; a partial match because the build embeds no metadata
hash). The verification commands are in `docs/deployment.md`.

## Testing and CI evidence

- **CI** (GitHub Actions, https://github.com/kiencx/stipend/actions): typecheck, lint, unit tests, web build, contract
  unit suites, and the full contract suite with fork tests against chain 97, on every push to `main`. Green on the latest
  commit of `main` (see the Actions page).
- **Contracts:** 255 tests in the full suite (219 unit, ACL, security, tripwire, RFQ and fuzz tests with a mock FHEVM,
  plus 36 fork tests against the real cUSDCMock bytecode and Stipend V3 on chain 97).
- **TypeScript and scripts:** 546 tests (SDK 151, web app 218, MCP server 52, live-run scripts 125). 801 in all.
- **On testnet:** a contract smoke run, an SDK end-to-end run, a headless-browser run, Playwright runs of the web app and
  the Leak Lab, and a scripted MCP client run, each with its transactions listed in `docs/` (`deployment.md`,
  `sdk-e2e.md`, `web-app.md`, `leak-lab-mcp.md`).
- **Security:** internal security reviews of the contract, SDK, MCP server and web app; each finding is listed with its
  fix or mitigation and a test in `docs/security-review.md`. Not an external audit.

## Team

Kiencx (solo): contracts, SDK, web app, MCP server, documentation and video.
GitHub: https://github.com/kiencx · X: https://x.com/Kiencx999
