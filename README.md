# Stipend · Sealed bids for AI agents on BNB Chain

[![CI](https://github.com/kiencx/stipend/actions/workflows/ci.yml/badge.svg)](https://github.com/kiencx/stipend/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**An AI agent buys from competing suppliers without showing them its budget.** Two or three approved suppliers submit
encrypted bids. On BNB Smart Chain testnet (97), the contract finds the lowest bid with Zama FHE, checks it against the
owner's encrypted spending limits and pays, in one transaction and without decrypting anything. Losing suppliers receive
an encrypted zero.

**[Bid in a live auction](https://stipend-theta.vercel.app/try)** · **[Watch the video (2:50)](https://youtu.be/754OhzNF5e8)** · [Watch a live purchase](https://stipend-theta.vercel.app/procurement) · [Architecture](docs/v4/ARCHITECTURE.md) · [Evidence](docs/v4/EVIDENCE-AND-BENCHMARKS.md) · [All documents](docs/README.md)

## The five judging criteria

| Criterion | What to look at |
|---|---|
| Use case | A seller bot scripted to quote 90% of any budget it can read charged 45.00 for a 4.00 item in the [Leak Lab](https://stipend-theta.vercel.app/leak-lab). [Claude bought a report](https://stipend-theta.vercel.app/#claude) without seeing a price |
| Confidentiality design | [Who can decrypt what](#who-can-decrypt-what), 43/43 permitted decryptions matched and 6/6 forbidden ones refused by the on-chain access list ([evidence](docs/v4/EVIDENCE-AND-BENCHMARKS.md)), [threat model](docs/threat-model.md) |
| Functionality | Bidding, payment and delivery run on chain 97: [transactions and contracts](#verified-on-chain-97) |
| User experience | [Place a real encrypted bid](https://stipend-theta.vercel.app/try) in about 2 minutes, without a wallet. People outside the team did it on a laptop and two phones |
| Mainnet readiness | 848 automated tests, verified source, [costs and the path to mainnet](docs/MAINNET.md). Not audited yet |

## Try it, no wallet needed

1. **[Take a supplier's seat](https://stipend-theta.vercel.app/try)** (2 minutes). Type a price. Your browser makes a
   throwaway wallet, encrypts the price and bids against two demo suppliers in a real auction on chain 97. After
   settlement you decrypt your own payout. The server plays the buyer, so it learns your price only if you win; if you
   lose, only you can decrypt it. Then press "Try to read them": your key opens your own bid, and Zama's library refuses it
   the rivals' bids and the buyer's limit. You can also read the same auction as the buyer, the winner, a losing seller or an outsider,
   with each wallet's permissions read live from Zama's access contract. To bid against rivals we do not run,
   [open a room](https://stipend-theta.vercel.app/try?friends) for a friend, or for yourself in a second window.
2. **[Watch a live purchase](https://stipend-theta.vercel.app/procurement)** (3 minutes). One click opens a real auction
   between three demo suppliers, with a server script as the buying agent
   ([how Claude did it](https://stipend-theta.vercel.app/#claude)). The winner delivers a signed report; the others
   refuse, because their own payout decrypts to zero. Bid prices are drawn per auction from a server secret and published
   by the suppliers afterwards, so you can check them against who was paid.
3. **[Leak Lab](https://stipend-theta.vercel.app/leak-lab)** (1 minute). Why the budget must be hidden: a seller bot
   scripted to quote 90% of any allowance it can read charged 45.00 for a 4.00 item, and 4.00 when the allowance was encrypted.

Live auctions run one at a time, with no daily limit. A scheduled job runs one of each every day until 31 January 2027
([workflow](.github/workflows/uptime.yml)), so many auctions on these two pages are our own. If the demo wallets run out of test gas, the
[recorded auction](https://stipend-theta.vercel.app/procurement#sealed-auction) still works.

**Tried by people outside the team** (24–25 December 2026). Three acquaintances we invited each ran one full auction on
their own device, following a short written guide:

| Auction | Device | Result | Settlement |
|---|---|---|---|
| #15 | Windows laptop | Lost. We leave the price out: the chain holds only ciphertext and our server never received it | [`0x4b4c754e…`](https://testnet.bscscan.com/tx/0x4b4c754ecdac1e02a08a93d2eecff27a474b10911ddaaf01f127006969a32eeb) |
| #18 | iPhone SE | Won, paid 1.22 cUSDCMock | [`0x25d5dfe6…`](https://testnet.bscscan.com/tx/0x25d5dfe66f7ebf365cdd73aff8affc3ca70c5af8e640b9e14110abd746b4e82b) |
| #19 | Samsung Galaxy A71 | Won, paid 1.21 cUSDCMock | [`0x1654fe61…`](https://testnet.bscscan.com/tx/0x1654fe6140ab94807a8e22d1c31b73a879efb47cf394544f028e7fd9ad9f2447) |

**Three people, no demo supplier.** In auction #26 (25 December 2026) two acquaintances, on an iPhone and a Samsung phone, and
one of us on a Mac bid only against each other. The Samsung was paid the price it had typed; the other two decrypted 0.00
([settlement](https://testnet.bscscan.com/tx/0x9f3d080785abc02203f92d448dcb49e59397f332d6cac4ffa17fdba3d235d114)). We leave the
prices out: the chain holds only ciphertext, and our server, as the buyer, could read only the winning one.

During the first run (#15) Zama's testnet decryption stalled and our page looked frozen for over five minutes. The page now
explains the wait and keeps retrying ([`2cabac8`](https://github.com/kiencx/stipend/commit/2cabac8)). The chain proves the
auctions; who ran them is our own statement.

## Who can decrypt what

| Data | Owner | AI agent / operator | Winning seller | Losing seller | Public |
|---|---|---|---|---|---|
| Spending limits and amount spent | Yes | No | No | No | No |
| Each seller's bid | Only the winning price, as what it paid | No | Its own | Its own | No |
| Which seller won | Yes, after settlement | Not on chain, but it sees who delivers | That it won | That it was paid 0 | No |
| A seller's payout | The total paid | No | Yes (the price) | Yes (zero) | No |
| Addresses, timing, who was invited and who bid | Public | Public | Public | Public | Public |

For first-price auctions, the default. Viewers the owner adds can also decrypt the limits, the spending and the total paid.
Enforced by Zama's ACL and checked on chain 97: [ACL matrix](docs/v4/ARCHITECTURE.md#3-complete-acl-matrix-3-contexts--8-roles).
Not hidden: participation and timing, which supplier delivers, and what a seller can infer from its own payout
([privacy limits](docs/v4/ARCHITECTURE.md#4-explicit-inference--privacy-limitations)).

## How it works

1. The owner encrypts a cap per payment and a budget per period into a Stipend allowance whose agent is the auction
   contract, `StipendRFQ`.
2. The AI agent (the operator) opens a request for quotes to two or three sellers the owner approved.
3. Each seller encrypts its price for that contract and submits it before the deadline.
4. `settle` ranks the bids, pays the lowest through the allowance and forwards the money, all on ciphertexts. If the price
   is over a limit it pays zero instead of reverting, so the settlement itself does not show which case it was; who
   delivers afterwards can. An optional tripwire then locks the rest of the period.
5. Each seller decrypts its own payout and delivers only if it was paid.

The allowance also works without auctions, for agents that pay fixed prices over HTTP 402:
[encrypted spending allowances](docs/allowances.md).

## Verified on chain 97

- 29 settlement-run transactions, 4 auction scenarios, 43/43 authorized decryptions matched and 6/6 unauthorized ones
  refused by the on-chain access list ([evidence](docs/v4/EVIDENCE-AND-BENCHMARKS.md)).
- The FHE cost of settling does not depend on the outcome: paid, over the limit or locked, three sellers cost 4.73M HCU in
  first-price mode and 5.16M in second-price mode (24% and 26% of the per-transaction limit).
- Two guest auctions from a browser without a wallet: a bid of 1.29 won and decrypted 1.29; a bid of 1.85 lost and
  decrypted 0 ([transactions](docs/v4/EVIDENCE-AND-BENCHMARKS.md#guest-auctions-a-visitor-bids-from-the-browser-23-dec-2026)).
- A headless Claude model with only the Stipend MCP tools bought a report by itself
  ([record](docs/qa/stipend-v4-codex-live/live.json),
  [settlement](https://testnet.bscscan.com/tx/0x361ae9e263d457c79597ef538ce88ddf7d8e06927a5f67ee1a566c1b60c04acb)). It never
  held a key and could not decrypt the limits.
- 848 automated tests in [CI](.github/workflows/ci.yml), including 36 fork tests against the live token
  ([test matrix](docs/v4/EVIDENCE-AND-BENCHMARKS.md#4-complete-automated-test--build-matrix)).

| Contract (source verified) | Address |
|---|---|
| StipendRFQ, sealed auctions | [`0xD8505C19d13F09D05fa44D1b838557B9fc85898D`](https://testnet.bscscan.com/address/0xD8505C19d13F09D05fa44D1b838557B9fc85898D) · [Sourcify](https://repo.sourcify.dev/97/0xD8505C19d13F09D05fa44D1b838557B9fc85898D) |
| StipendRFQ, guest market (same contract code, demo buyer as owner) | [`0x337c2C18108630f3bd5cDA90cDdD7884DD61242C`](https://testnet.bscscan.com/address/0x337c2C18108630f3bd5cDA90cDdD7884DD61242C) · [Sourcify](https://repo.sourcify.dev/97/0x337c2C18108630f3bd5cDA90cDdD7884DD61242C) |
| Stipend, encrypted allowances (no admin, not upgradeable) | [`0xBe8293BCe85F65208AbDe0F28611B377a4A7fDeA`](https://testnet.bscscan.com/address/0xBe8293BCe85F65208AbDe0F28611B377a4A7fDeA) · [Sourcify](https://repo.sourcify.dev/97/0xBe8293BCe85F65208AbDe0F28611B377a4A7fDeA) |
| cUSDCMock, Zama's ERC-7984 test token | [`0xbD875FBC6048461f703691793049Da082CeF9e78`](https://testnet.bscscan.com/address/0xbD875FBC6048461f703691793049Da082CeF9e78) |

Faucet, earlier versions and deploy transactions: [`docs/deployment.md`](docs/deployment.md).

## Use it

Both packages are on npm and need Node.js 22.12+. Use dedicated testnet wallets, and keep keys in the environment, never in
a prompt.

```sh
npx --yes @stipend-protocol/mcp@0.1.0            # MCP server for Claude and other agents (stdio)
npm install @stipend-protocol/sdk@0.1.0 viem@2.58.13
```

[MCP server and configuration](packages/mcp/README.md) · [Buyer, seller and operator guides](docs/v4/GUIDES.md) ·
[Seller portal](https://stipend-theta.vercel.app/procurement/seller). The hosted demo suppliers take quote requests only
with a token, so for your own auctions bring your own suppliers.

## Limits and path to mainnet

Testnet only, not audited; use synthetic data and test tokens. An auction has at most three sellers. Each buyer deploys its
own `StipendRFQ`. The demo suppliers are run by this project. A mainnet launch needs Zama's protocol on BNB Chain mainnet,
a real confidential stablecoin, an external audit and independent sellers: [cost and path to mainnet](docs/MAINNET.md),
[threat model](docs/threat-model.md), [security reviews](docs/security-review.md),
[what we learned about FHEVM](docs/fhevm-lessons.md).

## Run it locally

`contracts/` (Foundry), `packages/sdk`, `packages/mcp`, `apps/web` (Next.js), `scripts/` (live runs) and `docs/`. You need Node
22.12+, pnpm 10 (`corepack enable`) and Foundry.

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

## More

[X thread](https://x.com/Kiencx999/status/2134947969049010627) · [Longer video (4 min)](https://youtu.be/xypX822GkJs) ·
[Pitch for the allowance version](https://youtu.be/FGIuJcRsf3E) · MIT licensed, see [`LICENSE`](LICENSE).
