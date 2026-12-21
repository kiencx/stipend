# Leak Lab, MCP server, wallet picker and CI

Date: 17 Dec 2026. Contract: Stipend v2 `0xCB6695B2083ac9A6be7Deac0e5F04c3be2987A30` on chain 97 (unchanged). New pinned
packages: `@modelcontextprotocol/server` 2.5.0 and `@modelcontextprotocol/client` 2.5.0 (the MCP TypeScript SDK v2, the
stable line that replaces `@modelcontextprotocol/sdk` 1.x), `zod` 4.6.7. Everything else as in [`web-app.md`](web-app.md).

## Leak Lab (`/leak-lab`, S-05)

The same purchase twice on chain 97. An owner gives its agent a 50.00 budget, once as a public ERC-20 allowance
(`USDCMock.approve(agent, 50)`, owner balance 100) and once as a Stipend allowance (per-payment cap 50, budget 100 per day,
both encrypted). The item costs 4.00 on the seller's public list. The agent's rule is the same in both columns: pay any
quote up to 50.

**The seller bot** (`apps/web/lib/server/seller-bot.ts`, `lib/leak-lab/rules.ts`) is deterministic code on the server, no
LLM. It is the demo merchant (same key, same `payTo`) and never sends a transaction.

| Column | What the bot reads | Quote |
|---|---|---|
| Public | `USDCMock.allowance(owner, agent)` and `balanceOf(owner)` at one block | `max(list, 90% of min(allowance, balance))`, rounded down to cents: 45.00 |
| Stipend | `getAllowance` (public fields), `getEncryptedState` (cap handles), `ACL.persistAllowed(perTxCap, seller / owner / Stipend)`, then a real user decryption of both caps with its own key, Stipend as context | refused, so the list price: 4.00 |

**The refusal.** `ACL.persistAllowed(perTxCap, seller)` is `false` on chain (owner and Stipend: `true`). The decryption
attempt fails with `AclUserDecryptionError: User 0x2178…64f3 is not authorized to decrypt handle 0x…!`: the Zama SDK checks
the same ACL contract on chain before it sends anything to the relayer. A request forced past that check to the relayer was
not exercised (as in the contract smoke run, [`deployment.md`](deployment.md)); the page says where the refusal comes from.

**Live vs recorded.**

- No wallet: the page shows a run **recorded with the live code** (labelled "recorded", with its UTC time and duration),
  every transaction linked, a step-by-step replay (about 15 s), and "Ask the bot now", which repeats the bot's reads live
  (no transaction): the recorded Stipend allowance's caps are still refused; the public allowance shows 5.00 left
  (50 approved − 45 paid), still readable by anyone.
- With a wallet: "Run it live". The visitor's wallet signs **one** transaction, 0.0008 tBNB to a throwaway owner key made
  in the tab. The owner and a throwaway agent sign the rest locally (mint, approve, faucet, operator for 1 day,
  createAllowance with 0.0003 tBNB forwarded to the agent, transferFrom, Stipend.pay), the server bot reads, the seller
  verifies and decrypts its receipt, and the leftover gas goes back to the visitor's wallet (also after a failure; keys of
  an unfinished sweep stay in sessionStorage with a "send it back" button). No server signer, no new env var.
- Copy is explicit about what is not hidden: addresses, timing, payment count; the public list price; a seller can still
  guess high blindly (over the cap the payment moves 0 and it loses the sale, each attempt counts against
  `maxPaymentsPerPeriod`); caps can be inferred by paying, slowly and at a cost.

### The recorded run (17 Dec 2026, 09:21 UTC, 57 s)

On 18 Dec 2026 the app's recording was replaced by a run on Stipend v3 (2026-12-18 16:03 UTC, allowance #5, 63 s; same code, same outcome, links in `apps/web/lib/leak-lab/recorded-run.json`), so that "Ask the bot now" reads the current contract. The table below is the v2 run shown in the demo video.

`apps/web/lib/leak-lab/recorded-run.json`, written by `e2e/leak-lab-live.spec.ts` with `LEAK_LAB_RECORD=1` from the page's own
run data (no secrets). Throwaway owner `0x3390fCcB481D5753A6726680FDCd3c4757F4f386`, agent
`0x32A64707223bC35B6c989ED0A0e4387cDA12effb`, seller `0x21789dc925Fb23f42998aBA55848F1a9B8b064f3`, allowance **#10**.

| Step | Tx | ms |
|---|---|---|
| visitor wallet funds the owner (0.0008 tBNB) | [0xe3e6e138…](https://testnet.bscscan.com/tx/0xe3e6e1382bd3747b33ae7ffa849debcd87c02002e2a12a4c3f67843aae7175ba) | 4,984 |
| public: owner mints 100 USDCMock | [0x17ed6285…](https://testnet.bscscan.com/tx/0x17ed6285a92586834ba9a075452438ef3a153e6985180c71fbfa0025b69900e0) | 5,033 |
| public: owner approves the agent for 50.00 | [0xebf3a82a…](https://testnet.bscscan.com/tx/0xebf3a82a8b842e5082eb02ebaf31ca84590b9a6364d8839c7b0dc4bb7887ca55) | 5,133 |
| Stipend: faucet claim (100 cUSDC) | [0x8d4228f3…](https://testnet.bscscan.com/tx/0x8d4228f386b62fb1a73b69f151fb1064aba8dd9ea4edf490de6014388539a899) | 5,202 |
| Stipend: operator for 1 day | [0xa331a2cd…](https://testnet.bscscan.com/tx/0xa331a2cd6367756f651a8bfcc54ddd9191a28ec99f46945998225ffbc6feb1aa) | 4,893 |
| Stipend: createAllowance #10 (caps encrypted in the browser) | [0x18c6a147…](https://testnet.bscscan.com/tx/0x18c6a1475b63b0480464395b0e37c45f37dac903059b2ac28c337b6705d5f2dc) | 12,446 |
| bot reads both (block 148977576): allowance 50.00, balance 100.00 → quote **45.00**; Stipend: handles only, ACL seller `false`, decryption refused → quote **4.00** | | 1,342 |
| public: agent `transferFrom(owner, seller, 45.00)` | [0xcc6f2503…](https://testnet.bscscan.com/tx/0xcc6f25034508796876401a53bafb70e8f637a92b503784623d6b24fe09ba58e9) | 5,162 |
| Stipend: agent pays 4.00 encrypted (`Stipend.pay`, payment index 1) | [0x9aa14e8f…](https://testnet.bscscan.com/tx/0x9aa14e8fb800ff9e824d061bc06164528371dba07b5f4b8438f083d1bbc77ebc) | 7,449 |
| Stipend: seller verifies (finalized) and decrypts its receipt: 4.00 | | 5,482 |
| leftover gas back to the visitor (owner's sweep; the agent's sweep precedes it) | [0xb81ae730…](https://testnet.bscscan.com/tx/0xb81ae73027cb8cdd3cc0dcd010545b70038213f2b2d2138d70a1a4e27c0fdba4) | 9,931 |

Result: public allowance 45.00 paid (11.25× list), Stipend 4.00. The funder spent 0.00027 tBNB in total.

## MCP server (`packages/mcp`, `@stipend-protocol/mcp`)

Stdio server built on `@stipend-protocol/sdk`'s agent API (`createStipendAgent`, Node FHE client) and `@modelcontextprotocol/server`
2.5.0 (`McpServer`, `registerTool` with zod schemas, `serveStdio`). Tools, guardrails and the Claude Code / Claude Desktop
configuration: [`packages/mcp/README.md`](../packages/mcp/README.md).

- `stipend_fetch(url, method?, headers?, body?, max_price?, resume_tx?)`, `stipend_pay(invoice, resource_url?, max_price?)`,
  `stipend_status()`.
- Required config: agent key, allowance id, `STIPEND_MAX_PRICE` (hard; a call can only lower it), `STIPEND_EXPECTED_PAY_TO`.
  Optional `STIPEND_ALLOWED_ORIGINS`, `STIPEND_RPC_URL`. The server exits with a message (never the key) if one is missing.
- No key or invoice secret in any tool result: secret fields and payment headers are stripped, and every secret the process
  has seen is replaced by value in the final text (tested with a merchant that echoes the secret back).
- Where a proof may go (findings M1 and M2 in [`security-review.md`](security-review.md)): redirects are never followed (tool requests use `redirect: "manual"` and return the
  `3xx` with its location; the SDK's `fetchWithPay` sends every proof-carrying request with `redirect: "error"`, whatever
  the caller asked). `resume_tx` presents a payment only to the origin and path it was paid for; a `stipend_pay` without
  `resource_url` is bound on its first presentation, which requires `STIPEND_ALLOWED_ORIGINS`. With no origin list,
  local and private hosts (loopback, RFC 1918, link-local incl. `169.254.169.254`, CGNAT, IPv6 ULA/link-local) are refused
  unless listed: the server runs next to the user's own services. Names that resolve to private addresses are not detected
  (no DNS lookup); the README says so and recommends the allowlist.

Tests: `pnpm --filter @stipend-protocol/mcp test`, 19 tests at the time of this record (23 at commit `c11b30b`): config validation, price limit cannot be raised, lower per-call limit,
unexpected payTo refused, origin allowlist, non-http URLs and private hosts refused, pay + receipt + resume, status, proof
binding (other origin, other path, unbound `stipend_pay` with and without an origin list, `resource_url`), `redirect` on
every tool request, the three tools through a real MCP `Client` over an in-memory transport, and the real SDK agent against
two local HTTP servers (an allowed origin that redirects everything to a collector): a redirect is returned, not followed,
and a proof never reaches the collector. The SDK has a matching test (`fetch-with-pay.test.ts`: the proof request has
`redirect: "error"` even when the caller passed `follow`).

### Live run (17 Dec 2026, 10:09 UTC, after the proof-binding fixes)

`node packages/mcp/scripts/live-run.mjs`: a scripted MCP client (`@modelcontextprotocol/client`, `StdioClientTransport`)
spawns `dist/index.js` with the smoke runs' test agent (`0x2443eC1e086c674Ef28AA891a0e3a0Af5DB57b79`, allowance **#1**, caps 50/120),
`STIPEND_MAX_PRICE=2.00`, `STIPEND_EXPECTED_PAY_TO` = the deployed merchant's `payTo`, origin
`https://stipend-theta.vercel.app`. Record: `packages/mcp/results/live-run.json`.

| Call | Result | ms |
|---|---|---|
| `stipend_status` | active, 5 of 10 payments this period, gas 0.004219 tBNB | 183 |
| `stipend_fetch https://stipend-theta.vercel.app/api/merchant/quote` | 402 → paid 1.50 [0x288be4bc…](https://testnet.bscscan.com/tx/0x288be4bcf38d425b8df30382735c7d58769e47a823a2027abf27a35753b9c0a8) (block 148983777) → 200, delivered | 37,397 (incl. first FHE key download) |
| `stipend_fetch …/api/merchant/report` (8.00) | refused locally: `price_limit`, price 8, max 2, `paid: false`, nothing sent | 457 |
| `stipend_status` | 6 of 10, the session payment listed as delivered | 393 |

Checks in the script: delivered, local refusal, no key in any output or in stderr, no `secret` field. The server's stderr
holds only its start line (the `MaxListenersExceededWarning` of the first run is gone: the stdio transport adds a one-shot
`error` listener on stdout per message written under backpressure; `index.ts` raises stdout's listener cap). Gas: 0.000108
tBNB from the agent. The first run, before the fixes (09:28 UTC), paid
[0xf7b9b595…](https://testnet.bscscan.com/tx/0xf7b9b595fe294ebce7f8de5e8588789f9a0664dcac3de1f8476238a159678643) the same way.

### Live run with a real model (19 Dec 2026, Stipend v3)

`pnpm --filter @stipend/merchant-demo e2e:agent-mcp` ([`e2e/agent-mcp.ts`](../apps/merchant-demo/e2e/agent-mcp.ts)). The owner
creates allowance **#7** for the test agent (caps 5.00 per payment and 12.00 per day, encrypted; at most 4 attempts per day) and
turns the tripwire on. Then Claude Code runs headless (`claude -p`, `claude-sonnet-5-5`) with only the three Stipend tools and
is asked to buy the 1.50 quote and the 8.00 premium report. The MCP server's own price limit is set loose on purpose (10.00), so
the only thing between the model and the 8.00 is the encrypted cap. The model never sees a key:
[`e2e/mcp-launch.mjs`](../apps/merchant-demo/e2e/mcp-launch.mjs) reads the agent key from `.env` and starts the server with it.
Records: `apps/merchant-demo/results/agent-mcp-live.json` and `agent-mcp-transcript.jsonl` (the conversation only).

| Model's call | Result |
|---|---|
| `stipend_status` | allowance #7 active, 0 of 4 payments, caps "encrypted on chain; this agent cannot decrypt them" |
| `stipend_fetch …/api/merchant/quote` | paid 1.50 [0xdfa9ef62…](https://testnet.bscscan.com/tx/0xdfa9ef62c7d227f031cd714c85d71d0178a41af1b63786b419491b7782dbba78), 200, delivered |
| `stipend_fetch …/api/merchant/report` (8.00, `max_price` 10) | sent [0xfd52eea5…](https://testnet.bscscan.com/tx/0xfd52eea5347c79cfa0d5b25a381eeb3bb673f62a8c1c692dd60e66a0e60a472c): over the per-payment cap, moved 0, tripped the wire; merchant refused (`payment_refused`) |
| same, retried once | sent [0xd862149d…](https://testnet.bscscan.com/tx/0xd862149df5153170dd3e5ed3313f60bcc50e92cb79332c19a74777a8ad326001): period locked, moved 0; refused |

The model's summary: "The allowance's own caps are encrypted on chain and I can't read them… a hidden cap, probably below 8 per
payment or on the period total, is the likely cause. I can't confirm that from here." The owner then decrypted the allowance in
one request: caps 5.00 / 12.00, spent **1.50**, tripwire **tripped**; and revoked it
([0x5c45e918…](https://testnet.bscscan.com/tx/0x5c45e91815fbb3abf29fbd8a538879c93ab3bf6ee601e8513e4f1b8aa04e6277)).
Setup: [createAllowance](https://testnet.bscscan.com/tx/0x032a24620b882630722dfceed84a0603296fe0551d41f1e60b9b16985efe3b39),
[setTripwire](https://testnet.bscscan.com/tx/0x5a24ee25a804921e81072b801d4d16abc3b1c6713d9c5e06bc35e24c779d6833).
The model ran 6 turns in 71 s. The script checks that no key, local path or session id is in the records.

## Wallet picker (EIP-6963)

Bug found in a real Chrome with MetaMask, Phantom and Binance Wallet installed: "Connect wallet" opened Binance Wallet (the single generic
`injected()` connector targets whichever extension owns `window.ethereum`), and a faucet claim from a MetaMask session
failed in 22 ms with EIP-1193 4100 "not authorized" (the generic connector's provider is not the wallet the user approved).

Fix:
- `lib/wagmi.ts`: no static generic connector; `multiInjectedProviderDiscovery` (EIP-6963) gives one connector per
  extension, each bound to its own provider. wagmi's reconnect therefore never revives the generic connector either (also not
  from the old `recentConnectorId: "injected"` stored by the previous deployment).
- `components/connect-button.tsx` + `lib/wallets.ts`: a picker listing every announced wallet by name and icon (data: URIs
  only; the CSP already allows `img-src data:`), the last choice first ("last used", stored as the connector id in
  localStorage), "Switch wallet" (since renamed "Disconnect and choose another") and "Disconnect" in the account menu. The generic "Browser wallet" entry appears only when
  no wallet announced itself and `window.ethereum` exists; it is created on demand and reconnected on load only if it was
  the last choice.
- Every transaction and permit already went through wagmi's `useWalletClient` (the current connection's connector); there
  is no `window.ethereum` use in the app. The FHE runtime caches one FHE client per account; its permit signer is now the
  wallet client most recently handed to it for that account, so a client created earlier never signs through a provider
  the user switched away from.
- Harness (`e2e/wallet.ts`): each injected wallet announces itself through EIP-6963, may have its own key, reveals its
  account only after `eth_requestAccounts`, and refuses sends/signatures before that or for another account with 4100.
- `e2e/wallet-picker.spec.ts` (no tx): two wallets, the first owns `window.ethereum`; both listed, icons render, no CSP
  violation, no overflow at 390 px; choosing MetaMask sends `eth_requestAccounts` to MetaMask only; switch to Binance Wallet;
  the choice survives a reload.
- `e2e/wallet-routing.spec.ts` (chain 97): "Binance Wallet" (different account) owns `window.ethereum`, is already
  authorized and was the last choice, so the app reconnects it; the user switches to "MetaMask" (a fresh funded key) and
  claims the faucet and decrypts the balance. Asserted: `eth_sendTransaction` and `eth_signTypedData_v4` reached MetaMask;
  Binance Wallet received no send or signature request; no wallet error. Funding 0.0015 tBNB from the deployer, swept back.

Reconnect (finding W2 in [`security-review.md`](security-review.md)). wagmi's reconnect-on-mount connects EVERY wallet that has authorized the site and makes the first
announcer current; with the previous deployment's storage and two authorized wallets the page came up on Binance Wallet with
MetaMask as a second live connection, and "Switch wallet"/"Disconnect" acted on the current connection only. Now:
- `reconnectOnMount={false}`; `ReconnectLastWallet` (`app/providers.tsx`) waits for wagmi's hydration, then reconnects only
  the wallet chosen last in this browser (`reconnectTarget`, unit tested), or nothing if there is no remembered choice. The
  UI shows "Wallet…" until that has run.
- "Switch wallet" (now labelled "Disconnect and choose another") disconnects every connection (`useConnections`) and opens the picker; "Disconnect" disconnects every
  connection and forgets the choice, so nothing reconnects on the next load.
- The address button shows the connected wallet's icon (name in its title and for screen readers).
- `e2e/wallet-reconnect.spec.ts` (no tx): old storage + two authorized wallets → nothing auto-connects; pick MetaMask →
  reload → only `io.metamask` in wagmi's connections, icon shown; Switch → picker at once, no connection left, pick Binance
  Wallet → one connection; Disconnect → none, and none after a reload; no send or signature request. Second test: a wallet
  without EIP-6963 is offered as "Browser wallet", reconnects after a reload, and stays disconnected after Disconnect.

## Other polish

- Nav: "Leak Lab" first. Landing: one sentence states problem and outcome; "See the leak in the Leak Lab" is the primary
  call to action; the recorded result (45.00 vs 4.00) is under it; the problem card's pricing snippet now matches the bot.
- Demo agent log: cards on a solid surface (`night-2`) with a visible border over a fainter hatch; the JSON
  delivery box is solid (`night-deep`). Text contrast on those surfaces: body 12.9:1, secondary 6.3:1, refused/warning lines
  9.4:1 and 11.9:1 (WCAG AA needs 4.5:1).
- Owner console: gas and token balances refresh after every owner transaction is mined (a broadcast event from the tracked
  wallet), so forwarding tBNB to an agent shows up at once.
- Owner console: after values were decrypted and then cleared by leaving the page (or Hide), the card says so and the button
  stays "Decrypt again"; no new signature while the permit is valid (asserted in the E2E: no extra `eth_signTypedData_v4`).
  The flag lives with the account's FHE client: a wallet change that drops the permit drops the note too.
- Leak Lab: the recorded view says the project's test wallet funded and received the leftover gas (the live view
  says "your wallet"); the landing proof names the project's scripted 90% bot; the live run's balance gate is 0.001 tBNB as
  the copy says; "Run it live" is disabled while an earlier run's leftover gas is waiting to be sent back; the copy warns that
  closing the tab mid-run can strand up to 0.0008 tBNB. The bot's read steps show the bot's own time. The seller route
  answers 400 to a `null`/non-object body.
- `/docs`: sections for the MCP server and for how the Leak Lab works. Merchant ledger labels Leak Lab receipts.

## CI (`.github/workflows/ci.yml`)

Actions pinned to commit SHAs (checkout v4.4.0, pnpm/action-setup v4.4.0, setup-node v4.4.0, foundry-toolchain v1.9.2
installing Foundry v1.10.1).

- `js`: Foundry, `forge soldeer install && forge build` in `contracts/` (the SDK's tests compare its generated ABIs with
  `contracts/out`, which is not committed), pnpm install (frozen lockfile), build SDK and MCP, `pnpm typecheck`,
  `pnpm lint`, `pnpm test` (SDK unit incl. the ABI check, web, MCP), web production build.
- `contracts`: `forge soldeer install`, `forge build`, `FOUNDRY_PROFILE=unit forge test` (unit suites, no RPC).
- `fork`: the full suite, plain `forge test` (unit + fork), on every push to `main` and every pull request. Its RPC is the
  repository secret `BNB_SMART_CHAIN_TESTNET_RPC_URL` if set, else the repository variable of the same name, else the
  public `https://bsc-testnet-rpc.publicnode.com`; the fork tests only read chain 97. A failed run is retried up to 3 times
  (public RPC rate limits are the usual cause). No secret is in the workflow.

The `js` steps were first simulated on a clean copy of the would-be-committed tree (`git ls-files -co --exclude-standard`
copied to a fresh repository; no `.env`, no `contracts/out`, no `node_modules`) with Foundry 1.10.1, Node 22.13 and pnpm
10.3.0: forge build, install, build, typecheck, lint, test (SDK 122, MCP 19, web 36; counts at the time of this record; at commit `c11b30b`: SDK 129, web 52, MCP 23), web build all passed; the unit suite
passed (87). The workflow has since run green on GitHub for the pushed commits.

## Test runs (local production build, `next build && next start` on :3100)

| Command | Result |
|---|---|
| `pnpm typecheck` (sdk, mcp, web, merchant-demo, browser-check) | pass |
| `pnpm lint` (web) | pass |
| `pnpm test` | SDK 122, web 36 (new: wallet options and reconnect target, Leak Lab rules and recorded run, rate limit), MCP 19: all pass (counts at the time of this record; at commit `c11b30b`: SDK 129, web 52, MCP 23) |
| `FOUNDRY_PROFILE=unit forge test` | 87 passed (unit only) |
| `BNB_SMART_CHAIN_TESTNET_RPC_URL=… forge test` (full suite, unit + fork) | 109 passed |
| `E2E_BASE_URL=http://localhost:3100 pnpm exec playwright test` (all 6 specs, one run, 4.0 min) | 6 passed |
| `pnpm --filter @stipend/web scan:keys` and the same scan over `packages/mcp/{dist,results}`, `packages/sdk/dist`, `apps/web/e2e/results`, `apps/web/lib/leak-lab` | no key value found |

After the wallet and proof-binding fixes (10:00 to 10:20 UTC), rerun on a fresh build: `wallet-reconnect` (new, 2 tests), `wallet-picker`,
`layout`, `leak-lab-recorded` (no transactions) and `wallet-routing` (funding swept back): all pass. The transaction-heavy
specs (`app.spec`, `leak-lab-live`) were not rerun after the fixes; their results below are from the first run.

The first full Playwright run (09:36 to 09:41 UTC):

- `app.spec.ts` (full purchase flow, now with the picker and the "values cleared" check): allowance **#12**, create
  [0xbf1eed64…](https://testnet.bscscan.com/tx/0xbf1eed640f50949d5bfbd757761a2b8185f0285b021b31b12203414144eaa567), in-cap
  1.50 delivered [0xdb2dafca…](https://testnet.bscscan.com/tx/0xdb2dafcacd2a3183d225698e5751d21dfaacff4441a12ee4a9511ff024453068),
  over-cap 8.00 refused (0 moved) [0x48c255f0…](https://testnet.bscscan.com/tx/0x48c255f0c765cee7ae75a41925e7467cef56b5a44faab1409bd8cf9fdbbf685b),
  agent's cap decryption refused, owner decrypt 5.00/12.00/1.50/1.50, re-decrypt after navigation without a new permit,
  merchant ledger, agent gas swept back. Record: `apps/web/e2e/results/g4-e2e-live.json` (the earlier web-app record `g3-e2e-live.json` is unchanged).
- `leak-lab-live.spec.ts`: a second live run (allowance **#13**, 70 s, funder spent 0.00027 tBNB), same outcome 45.00 vs
  4.00; e.g. pay [0x05897887…](https://testnet.bscscan.com/tx/0x05897887fc3f398ff62aa290ff66a812af2f177c25833e528a32cb1d1768529b).
  Record: `apps/web/e2e/results/leak-lab-live.json`. Screenshots `s05-leak-lab-live-*`.
- `leak-lab-recorded.spec.ts` (no wallet): landing sentence and CTA, recorded label, both results, every recorded tx linked,
  replay, "Ask the bot now" refused live, no overflow at 390 px. Screenshots `s05-leak-lab-recorded-*`, `s01-landing-mobile`.
- `wallet-picker.spec.ts`, `wallet-routing.spec.ts`, `layout.spec.ts`: pass. Each routing run funds a fresh key with
  0.0015 tBNB and sweeps the rest back.

Screenshots retaken by the run: `apps/web/screenshots/s01`–`s06` (desktop 1440 and mobile 390), including the demo agent
log with the new card surface (`s03-agent-*`).

Not run at the time of this record, done since: the Playwright suite against the Vercel deployment, a real MetaMask
extension with Phantom and Binance Wallet also installed (the full flow on the deployed site, see
[`deploy-vercel.md`](deploy-vercel.md), smoke steps 5–7), and CI on GitHub.

## Appendix: tBNB used

| | |
|---|---|
| Deployer at the start of this milestone | 0.09100736978 |
| Sent by the deployer to a separate test wallet (not part of these runs) | 0.02 |
| Deployer after these runs | 0.06964101906 |
| **Spent by these runs from the deployer** | **0.00137** (2 Leak Lab live runs, 2 full E2E runs, wallet-routing runs, swept leftovers back) |
| Test agent `0x2443…7b79` (two MCP live runs) | 0.000216 |
| **Total** | **about 0.0016 tBNB** (budget 0.02) |
