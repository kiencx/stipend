# Stipend: 3-minute video script

Length **2:59** (178.8 s), 1920×1080, 30 fps. Two renders of the same cut, plus the captions as a file:

- **captioned**: burned-in captions (the "Captions" lines below, word for word), the scene label and a speed badge in
  the band at the bottom, silent audio track;
- **voice-over**: the same band with the scene label and the speed badges but no caption text, for recording the
  "VO" lines over it;
- the captions also as an `.srt` file.

Timestamps are those of the cut.

Apart from four title cards (title, MCP server, mainnet readiness, close), everything on screen is the live site,
https://stipend-theta.vercel.app, on BNB Smart Chain testnet (chain 97), driven by a Playwright script with the
repository's injected test wallet (`apps/web/e2e/wallet.ts`). Waiting for blocks and FHE encryption is sped up (4× or
2×); in the captioned cut a badge in the caption band says so whenever it is. The pointer, the yellow highlight rings
and the page zoom are added by the recording script. Other than that and the cuts between scenes, nothing is edited.

## Scenes

| # | Time | Scene | On screen |
|---|---|---|---|
| 1 | 0:00–0:06 | Hook | Title card: "Your agent's wallet is its negotiating hand. Don't show it." |
| 2 | 0:06–0:14 | The product in one line | Landing page, the hero sentence highlighted |
| 3 | 0:14–0:21 | Leak Lab result | `/leak-lab`: 45.00 vs 4.00, both figures highlighted |
| 4 | 0:21–0:36 | Leak Lab replay | "Replay step by step": both columns fill in, real time |
| 5 | 0:36–0:44 | The ACL refusal | The seller bot's Stipend box: handles, `ACL: seller may decrypt? false`, "Decryption refused" |
| 6 | 0:44–0:53 | Live check | "Ask the bot now": public allowance still readable, Stipend caps still refused |
| 7 | 0:53–1:05 | How it works | Landing, "A policy contract between your wallet and your agent", the `pay()` code highlighted |
| 8 | 1:05–1:25 | Live demo: owner | `/app`: connect, operator authorized until 20 Dec, new allowance 5.00 / 12.00 for a demo agent, encrypt and create (4×) |
| 9 | 1:25–1:32 | Allowance created | "Allowance #20 created", then the demo agent page |
| 10 | 1:32–1:41 | Agent buys 1.50 | `/app/agent`: 402, encrypt, `Stipend.pay`, verify (4×) → DELIVERED |
| 11 | 1:41–1:52 | Agent buys 8.00 | Over the cap (4×) → REFUSED, "The contract moved 0" highlighted |
| 12 | 1:52–2:00 | Agent tries its caps | "Try to decrypt my caps" → refused by the ACL check |
| 13 | 2:00–2:13 | Owner decrypts | `/app`: permit (2×), then 5.00 / 12.00 / 1.50 / 1.50 |
| 14 | 2:13–2:21 | Merchant | `/merchant`: allowance #20, 0.00 refused and 1.50 paid |
| 15 | 2:21–2:30 | MCP server | Card: the MCP server's guardrails and the scripted MCP client's recorded run |
| 16 | 2:30–2:41 | Confidentiality and limits | Landing, "Who can decrypt what" table: caps row, then the public row |
| 17 | 2:41–2:54 | Mainnet readiness | Card: tests, CI, no proxy/admin, Sourcify; what mainnet still needs |
| 18 | 2:54–2:59 | Close | Card: live demo, Leak Lab, repository |

## Voice-over and captions

Each scene's voice-over is at most 160 words per minute; 414 words in all.

**1 · 0:00 Hook**
- VO (17 words, 6.5 s, 157 wpm): "If your agent's spending limit is public, every seller can read it and charge up to it."
- Captions:
  - 0:00.0 · If an AI agent's spending limit is public, every seller can read it and charge up to it.

**2 · 0:06 The product in one line**
- VO (19 words, 7.3 s, 157 wpm): "Stipend keeps that limit encrypted on chain, and enforces it there, with Zama's FHEVM on BNB Smart Chain testnet."
- Captions:
  - 0:06.5 · Stipend keeps an agent's spending limits encrypted on chain and enforces them there (Zama FHEVM on BNB Smart Chain testnet).

**3 · 0:14 Leak Lab result**
- VO (19 words, 7.6 s, 149 wpm): "Same 4.00 item, bought twice by an agent that pays any quote within budget. Public allowance: 45. Stipend: 4."
- Captions:
  - 0:13.8 · Leak Lab: a 4.00 item, bought twice. The agent pays any quote up to 50.00.
  - 0:18.2 · Public allowance: paid 45.00. Stipend: paid 4.00.

**4 · 0:21 Leak Lab replay**
- VO (36 words, 14.6 s, 148 wpm): "This run was recorded on testnet and is replayed step by step. Left: a scripted seller bot reads the allowance and quotes 90% of it. Right: it sees only ciphertext, so it quotes the list price."
- Captions:
  - 0:21.4 · Recorded on BSC testnet on 17 Dec, replayed step by step. Every tx links to BscScan.
  - 0:26.4 · Left: a scripted seller bot reads the public allowance and quotes 90% of it: 45.00.
  - 0:31.4 · Right: the same bot sees only ciphertext handles, so it quotes the list price.

**5 · 0:36 The ACL refusal**
- VO (18 words, 7.6 s, 143 wpm): "It even tries to decrypt the caps itself. The Zama SDK checks the on-chain access list and refuses."
- Captions:
  - 0:36.0 · The bot also tries to decrypt the caps itself.
  - 0:38.8 · Refused: the Zama SDK checks the on-chain ACL before the relayer is ever called.

**6 · 0:44 Live check**
- VO (21 words, 9.7 s, 130 wpm): "Ask the bot again, live, right now: the public allowance is still readable by anyone. The Stipend caps are still refused."
- Captions:
  - 0:43.6 · "Ask the bot now" repeats its reads live: no wallet, no transaction.
  - 0:48.2 · The public allowance is still readable by anyone. The Stipend caps are still refused.

**7 · 0:53 How it works**
- VO (28 words, 11.7 s, 144 wpm): "Funds stay in the owner's wallet. The browser encrypts two caps. On each payment the contract compares the encrypted price with both and moves the amount, or zero."
- Captions:
  - 0:53.3 · The owner authorizes Stipend for a few days. Funds stay in its wallet.
  - 0:57.4 · The browser encrypts two caps: per payment and per period.
  - 1:00.9 · pay() compares the encrypted price with both caps and moves it, or 0.

**8 · 1:05 Live demo: owner** (waits at 4×)
- VO (45 words, 19.9 s, 136 wpm): "Now live on testnet. The owner connects and keeps the operator grant short, because on this test token an operator can move any amount. Then an allowance for a demo agent: five per payment, twelve per day, both encrypted in the browser, in one transaction."
- Captions:
  - 1:05.0 · Live demo on BSC testnet, with the project's test wallet.
  - 1:08.4 · Stipend is authorized until 20 Dec. Keep it short: on this test token an operator can move any amount.
  - 1:14.4 · New allowance for a demo agent made in this tab: 5.00 per payment, 12.00 per day, test cUSDC.
  - 1:20.5 · The browser encrypts both caps under one proof; then one transaction.

**9 · 1:25 Allowance created**
- VO (17 words, 6.9 s, 149 wpm): "Allowance 20 is on chain. The demo agent runs in this tab, with its own throwaway key."
- Captions:
  - 1:24.9 · Allowance #20 is on chain. Its caps are ciphertext.
  - 1:28.2 · The demo agent has its own key. It never sees the caps.

**10 · 1:32 Agent buys 1.50** (waits at 4×)
- VO (20 words, 9.2 s, 130 wpm): "It buys a 1.50 quote: a 402 invoice, encrypt the price, pay through Stipend. It fits, so the merchant delivers."
- Captions:
  - 1:31.7 · The agent buys a 1.50 quote: 402 invoice, encrypt, Stipend.pay, verify.
  - 1:36.1 · 1.50 fits both caps: the merchant decrypts its receipt and delivers.

**11 · 1:41 Agent buys 8.00** (waits at 4×)
- VO (29 words, 11.1 s, 156 wpm): "Now an 8.00 report, over the cap. The contract moves zero, with no revert: from outside it looks like a normal payment. The merchant decrypts zero and doesn't deliver."
- Captions:
  - 1:40.9 · Now an 8.00 report, above the 5.00 cap the agent cannot see.
  - 1:44.5 · The contract moved 0. No revert: outsiders see a normal payment.
  - 1:48.3 · The merchant decrypted 0 from its receipt and did not deliver.

**12 · 1:52 Agent tries its caps**
- VO (22 words, 8.4 s, 157 wpm): "Can the agent read its caps? No: the access check refuses. It can only infer them by paying, ten tries a day."
- Captions:
  - 1:52.1 · Can the agent read its own caps? It asks to decrypt them.
  - 1:55.6 · Refused by the ACL check. It can only infer them by paying: at most 10 tries a day.

**13 · 2:00 Owner decrypts** (waits at 2×)
- VO (20 words, 12.4 s, 97 wpm): "The owner signs a permit and decrypts: five, twelve, and 1.50 spent. Only the owner, and viewers it adds, can."
- Captions:
  - 2:00.5 · Back in the owner console, the owner signs a decryption permit…
  - 2:06.6 · …and reads 5.00 per payment, 12.00 per day, 1.50 spent. Only the owner and viewers it adds can.

**14 · 2:13 Merchant**
- VO (19 words, 8.6 s, 132 wpm): "The merchant decrypts only what it received. This demo publishes its ledger on purpose; on chain, it's all ciphertext."
- Captions:
  - 2:12.8 · The demo merchant decrypts what it received: 0.00 (refused) and 1.50 (paid).
  - 2:17.3 · The demo publishes this ledger on purpose. On chain it is ciphertext.

**15 · 2:21 MCP server**
- VO (23 words, 9.0 s, 153 wpm): "For agents: an MCP server with a hard price limit and a merchant list. A scripted client paid 1.50; 8.00 was refused locally."
- Captions:
  - 2:21.5 · For real agents: an MCP server with a hard price limit and a merchant list.
  - 2:26.0 · A scripted MCP client paid 1.50; its 2.00 limit refused the 8.00 report.

**16 · 2:30 Confidentiality and limits**
- VO (28 words, 10.8 s, 156 wpm): "What's encrypted, and who can decrypt it. The honest limit: addresses, timing and counts stay public, and caps can be inferred by paying, slowly and at a cost."
- Captions:
  - 2:30.5 · The owner and its viewers can decrypt caps and spending. The agent cannot decrypt its caps.
  - 2:35.9 · Public: addresses, timing, payment counts. Caps can still be inferred by paying, slowly.

**17 · 2:41 Mainnet readiness**
- VO (23 words, 12.6 s, 110 wpm): "313 automated tests and CI on every push. No proxy, no admin. Not audited: mainnet needs an audit and Zama on BNB mainnet."
- Captions:
  - 2:41.2 · 109 contract tests incl. chain-97 fork tests, 204 SDK/web/MCP tests, CI on every push.
  - 2:46.5 · No proxy, no admin, source on Sourcify. Not audited. Mainnet needs an audit and Zama on BNB mainnet.

**18 · 2:54 Close**
- VO (10 words, 5.0 s, 120 wpm): "Stipend. Try the Leak Lab at stipend-theta.vercel.app. No wallet needed."
- Captions:
  - 2:53.8 · Try it: stipend-theta.vercel.app. The Leak Lab needs no wallet.

## Sources of the claims on screen

| Claim on screen | Source |
|---|---|
| 45.00 vs 4.00, scripted 90% bot, the agent pays any quote up to 50 | Recorded run of 17 Dec 2026, 09:21 UTC, allowance #10, [`docs/leak-lab-mcp.md`](../docs/leak-lab-mcp.md) (every tx listed) |
| The refusal comes from the Zama SDK's on-chain ACL check, before the relayer | [`docs/leak-lab-mcp.md`](../docs/leak-lab-mcp.md) "The refusal", [`docs/threat-model.md`](../docs/threat-model.md) "Zama infrastructure" |
| "Ask the bot now" is a live read with no transaction | Leak Lab page; in the recording the bot read block 149,011,240 |
| `approved = amount <= both caps ? amount : 0`, no branch, no revert on it | [`contracts/README.md`](../contracts/README.md), `contracts/src/Stipend.sol` |
| On this test token an operator can move any amount | [`docs/threat-model.md`](../docs/threat-model.md) "Operator power" |
| Live demo transactions | Recorded 17 Dec 2026, 13:31–13:34 UTC, see below |
| The agent cannot decrypt its caps; it can infer them by paying | [`docs/threat-model.md`](../docs/threat-model.md), `contracts/test/unit/StipendACL.t.sol` |
| Scripted MCP client: 1.50 paid, 8.00 refused locally (max 2.00) | [`docs/leak-lab-mcp.md`](../docs/leak-lab-mcp.md) "Live run", tx [0x288be4bc…](https://testnet.bscscan.com/tx/0x288be4bcf38d425b8df30382735c7d58769e47a823a2027abf27a35753b9c0a8) |
| 109 contract tests (87 unit + fork), 204 SDK/web/MCP tests (129 + 52 + 23), CI green; 313 in all | GitHub Actions run of commit `c11b30b` (jobs `js`, `contracts`, `fork`) |
| No proxy, no admin; Sourcify | [`contracts/README.md`](../contracts/README.md), [`docs/deployment.md`](../docs/deployment.md) (Sourcify `match`, partial: no metadata hash) |
| Security findings each with a fix or mitigation and a test | [`docs/security-review.md`](../docs/security-review.md) (R3 is accepted and mitigated) |
| What mainnet still needs | README "Path to mainnet" |

**Live demo transactions** (owner = the project's test wallet `0x358aC784…aB5B`, allowance **#20**, demo agent
`0x5e4e4423…01D6`):

| Step | Transaction |
|---|---|
| `createAllowance` (5.00 / 12.00 per day, encrypted; 0.002 tBNB forwarded to the agent) | [0xd2b98de7…](https://testnet.bscscan.com/tx/0xd2b98de78f5a30758010ee8a7c3eaa67863dda70044b86f3e89a6e170ad9697b) |
| Agent pays 1.50 (delivered) | [0x0eec5abe…](https://testnet.bscscan.com/tx/0x0eec5abeac0db65ea680dc4344aa9ff21ceabc6f15d70a616eea953c18e3827d) |
| Agent pays 8.00 (over the cap: 0 moved, refused) | [0xf5f98a80…](https://testnet.bscscan.com/tx/0xf5f98a8014acfec56f202b8b5f59af8463e5ca94bb819cf3cafc0778ac8bed72) |
| Agent's leftover gas back to the owner (after recording) | [0x8f26ff00…](https://testnet.bscscan.com/tx/0x8f26ff0038fd4dc5905acba1876a56e7ca5dddea86a981804e67b082990732f1) |

The operator grant shown (until 20 Dec 2026, 12:47 UTC) was made earlier the same day; the recording did not renew it.
The agent page at 1:52 shows the site's wording at the time of recording ("It asks the Zama relayer to decrypt…"); the
site now says that the SDK checks the on-chain ACL first, which is where the refusal comes from.

## Accuracy notes

- The agent cannot decrypt its caps; it can still infer them by paying, and the video says so.
- Addresses, timing, payment counts and invoice ids are public; Stipend hides amounts and limits, not who paid whom.
- A seller can still quote high blindly; over the cap the payment moves 0, it loses the sale and the attempt counts.
- The refusal shown is the Zama SDK's check of the on-chain ACL, before any request reaches the relayer.
- The payment flow is x402-style (HTTP 402), not x402-compatible. The token is Zama's test token (cUSDCMock). Stipend is
  not audited.
- Funds stay in the owner's wallet, and on this test token the operator grant is all-or-nothing: the video says both.
- Only outsiders cannot tell a refused payment from an accepted one; owner, agent, merchant and viewers can, and the
  demo merchant publishes its receipts.
- The seller bot is a scripted 90% rule, not an AI; the 45.00 depends on the agent accepting any quote within budget.
- The purchases are made by the web app's scripted in-browser demo agent; the MCP run is a scripted MCP client.
- No date is given for Zama on BNB Chain mainnet.

## Alternative footage

A second, unused clip shows the Leak Lab's **Run it live with your wallet** mode end to end (allowance #21, 62 s,
result "Live run, just now": 45.00 vs 4.00, leftover gas swept back). It can replace scenes 4–6 if a fresh run is
preferred to the recorded replay; at 4× it takes about 16 s.
