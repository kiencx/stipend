# HackQuest submission text

What the [live page](https://www.hackquest.io/projects/Stipend) says, last updated on 29 Dec 2026, followed by the links,
contracts and test evidence behind it. Technical detail: [README](../README.md), [encrypted allowances](../docs/allowances.md),
[lessons about FHEVM](../docs/fhevm-lessons.md).

## Project name

Stipend

## One-line introduction

AI agents buy through sealed bids without showing sellers their budget. Zama FHE picks and pays the lowest bid on BSC testnet.

## Description

### If a seller can read an AI agent's budget, it can price right up to it

We tested this with our own seller bot, scripted to quote 90% of any budget it can read. When the agent's spending limit was public, the bot charged 45.00 for a 4.00 item. When the limit was encrypted, it charged 4.00. [See it in Leak Lab](https://stipend-theta.vercel.app/leak-lab).

Stipend keeps the budget secret while the agent shops. The owner sets encrypted spending limits, and suppliers send encrypted bids. One transaction finds the lowest bid, checks it against the limits and pays, without decrypting anything. If that bid is over a limit, every seller receives an encrypted zero.

### Try it in 3 minutes, no wallet

- **[Bid in a live auction](https://stipend-theta.vercel.app/try).** Take the third supplier's seat and type a price. You bid on chain against two demo suppliers, then decrypt your own payout: your price, or zero.
- **[Watch a live purchase](https://stipend-theta.vercel.app/procurement).** One click. Three demo suppliers bid, and the winner delivers a signed report.
- **[Replay recorded auctions](https://stipend-theta.vercel.app/procurement#sealed-auction).** Always open, even when the day's live auctions are used up.

In the live auctions, a script on our server plays the agent and we run the demo suppliers. [Claude also made a purchase by itself](https://github.com/kiencx/stipend/blob/main/docs/qa/stipend-v4-codex-live/live.json) through our MCP server. It never held a key and could not decrypt the limits.

### Who can decrypt what

- **Spending limits:** the owner and any viewer the owner adds. Not the agent, not the sellers.
- **Each bid:** the seller who sent it. The owner sees only who won and the price paid.
- **Each payout:** the seller who receives it, as the price or zero.
- **Public:** addresses, timing, who was invited and who bid.

### Evidence for each judging criterion

- **Use case:** sealed-bid buying for AI agents. A public budget would defeat the purpose.
- **Confidentiality design:** all 43 permitted decryptions worked, and the on-chain access list refused all 6 forbidden ones. [Full access table](https://github.com/kiencx/stipend/blob/main/docs/v4/ARCHITECTURE.md#3-complete-acl-matrix-3-contexts--8-roles)
- **Functionality:** auctions, payment and delivery run on BSC testnet. [Transactions and costs](https://github.com/kiencx/stipend/blob/main/docs/v4/EVIDENCE-AND-BENCHMARKS.md)
- **User experience:** a visitor can place a real encrypted bid without a wallet.
- **Mainnet readiness:** 844 automated tests, verified source code, a [threat model](https://github.com/kiencx/stipend/blob/main/docs/threat-model.md) and a [path to mainnet](https://github.com/kiencx/stipend/blob/main/docs/MAINNET.md).

### Limits

This is an unaudited testnet prototype that uses test tokens. An auction has at most three sellers. Whoever sees the delivery knows who won, and repeated purchases can reveal something about the limits. Confidentiality relies on Zama's network.

[X thread](https://x.com/Kiencx999/status/2134947969049010627) · [MCP server](https://www.npmjs.com/package/@stipend-protocol/mcp) · [SDK](https://www.npmjs.com/package/@stipend-protocol/sdk)

## Progress during the hackathon

### Encrypted spending limits

Starting from an empty repository on 17 Dec 2026, we built and deployed the spending-limit contract, the owner console, Leak Lab, the SDK and the MCP server.

### Sealed auctions

We added the auction contract, the seller portal, signed delivery and a purchase made by Claude. We then opened live auctions where anyone can bid without a wallet. [Evidence](https://github.com/kiencx/stipend/blob/main/docs/v4/EVIDENCE-AND-BENCHMARKS.md)

## Track

Zama

## Links

| | |
|---|---|
| Repository | https://github.com/kiencx/stipend |
| Live demo | https://stipend-theta.vercel.app |
| Bid in a live auction (no wallet needed) | https://stipend-theta.vercel.app/try |
| Leak Lab (no wallet needed) | https://stipend-theta.vercel.app/leak-lab |
| Video (2:50, a live no-wallet auction read as each role) | https://youtu.be/754OhzNF5e8 |
| Same demo, earlier cut (2:21, synthetic voice) | https://youtu.be/jG6-1u_jFx8 |
| Previous V4 video (2:13) | https://youtu.be/lVx6HLWi9KI |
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
- **TypeScript and scripts:** 589 tests (SDK 151, web app 261, MCP server 52, live-run scripts 125). 844 in all.
- **On testnet:** a contract smoke run, an SDK end-to-end run, a headless-browser run, Playwright runs of the web app and
  the Leak Lab, and a scripted MCP client run, each with its transactions listed in `docs/` (`deployment.md`,
  `sdk-e2e.md`, `web-app.md`, `leak-lab-mcp.md`).
- **Security:** internal security reviews of the contract, SDK, MCP server and web app; each finding is listed with its
  fix or mitigation and a test in `docs/security-review.md`. Not an external audit.

## Team

Kiencx (solo): contracts, SDK, web app, MCP server, documentation and video.
GitHub: https://github.com/kiencx · X: https://x.com/Kiencx999
