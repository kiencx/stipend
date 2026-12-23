# The web app (`apps/web`)

Date: 17 Dec 2026. Contract: Stipend v2 `0xCB6695B2083ac9A6be7Deac0e5F04c3be2987A30` on chain 97 (unchanged). Packages pinned:
Next.js 16.5.3 (App Router, Turbopack), React 19.3.1, Tailwind CSS 4.3.5, wagmi 3.7.12 (`@wagmi/core` 3.6.10), viem 2.58.13,
`@tanstack/react-query` 5.108.7, Playwright 1.66.0, Vitest 5.1.2, ESLint 9.39.5 + `eslint-config-next` 16.5.3, TypeScript 5.9.3.
`@zama-fhe/sdk` 3.9.2 through `@stipend-protocol/sdk`.

## Commands

```sh
pnpm install
pnpm web:build                      # SDK + next build (production)
pnpm web:start                      # http://localhost:3000 (merchant key from the root .env)
pnpm test                           # SDK, web and MCP unit tests, no network
pnpm lint                           # ESLint (web)
pnpm typecheck
pnpm web:e2e                        # Playwright against next build + next start on :3100, chain 97, spends a little tBNB
                                    # (includes e2e/layout.spec.ts: 390 px overflow check, no transactions)
pnpm --filter @stipend/web scan:keys   # scan .next for every key in the root .env (prints names only)
```

## Screens

| Id | Route | What it does |
|---|---|---|
| S-01 | `/` | Problem (public allowance = price ceiling; all-or-nothing operators), how it works in 4 steps, the pay() logic, the full who-can-decrypt table with its limits (probing, public metadata, trust), contracts with BscScan links, CTA. |
| S-02 | `/app` | Connect (injected wallet, switch/add chain 97). Guided setup: (1) faucet with cooldown and tBNB check, encrypted balance with "Decrypt balance"; (2) operator authorization with 1/3/7-day expiry, current expiry shown (from this browser or the last ~5 h of `OperatorSet` logs), renew, remove; (3) create allowance: demo-agent key generator, caps, period, expiry, max payments, gas for agent, validation and warnings. Allowance cards: public fields, sealed caps/spending with "Decrypt caps and spending" (owner, Stipend context), stale detection when handles change; Payments tab (events from the creation block, per-receipt decryption, token context); Settings: update caps, pause/resume, viewers (max 3), merchant allowlist (demo merchant one-click), revoke with optional operator removal. "Shared with me": allowances that list the connected wallet as a viewer (found by reading `getViewers` for the newest 4,000 allowance ids, 400 per eth_call, so at most 10 calls plus 2 for the matches; a failed read shows an error and keeps the last list), read-only cards with owner, agent, status, expiry and "Decrypt caps and spending" (the viewer's own permit, Stipend context; re-reads only that allowance; a handle not on the viewer's access list shows "not shared" with a note). A wallet that owns no allowance but views some sees this section first, with the setup steps folded; the layout is chosen once both lists are read and does not switch while the page is open. |
| S-03 | `/app/agent` | Throwaway agent key (sessionStorage only). Gas balance, "Send 0.002 tBNB from my wallet", allowance picker, two products (1.50 in cap, 8.00 over cap), the agent's own max-price guard, a step log per purchase (402 → encrypt → tx → merchant verify → delivered/refused) with timings and BscScan links, resume after a broadcast-but-unconfirmed payment, "Try to decrypt my caps" (refused by the ACL), "Decrypt my receipts". |
| S-04 | `/merchant` | The demo merchant's ledger: the 12 newest payments to it in the last ~25 h (public events) with the amount decrypted ON THE SERVER with the merchant key (the ciphertext handle is shown beside it), paid/refused status, revenue over the decrypted rows, catalogue, and a sample 402 with the secret masked. The server decrypts at most 6 new receipts per request and returns the rest as "Decrypting…"; the page polls every 3 s until all are filled. The banner says plainly that the page is public: anyone sees the amount and outcome of every payment to the demo merchant, including the visitor's own, by allowance id, which narrows that allowance's caps. The who-decrypts table has a footnote that a merchant can disclose its own receipts, and the agent page repeats this next to the Buy buttons. |
| S-06 | `/docs` | Confidentiality model and decryption contexts, who-decrypts table, threat model and limits (from contracts/README.md, plus demo-specific limits), architecture diagram and the 402 flow, SDK snippets (owner, agent, merchant route handler), the invoice design, contracts and endpoints, run locally, costs and mainnet readiness. |

Leak Lab (S-05): see [`leak-lab-mcp.md`](leak-lab-mcp.md).

Screenshots: the E2E run writes them to `apps/web/screenshots/` (`*-desktop.png` at 1440 px, `*-mobile.png` at 390 px; not committed, the crops used in `allowances.md` are in `docs/img/`).

## Merchant API and the storage decision

`/api/merchant/quote` (1.50) and `/api/merchant/report` (8.00) are Next.js route handlers that call the SDK gate (`gate.handle`).
`/api/merchant/catalog` is public; `/api/merchant/ledger` serves S-04. The merchant key is read from `MERCHANT_PRIVATE_KEY`
(server only, `import "server-only"`; locally `next.config.ts` copies just the three merchant variables from the root `.env`).

**Decision: stateless signed invoices** (new SDK option `signedInvoices: { key }`, `packages/sdk/src/signed-invoice.ts`). Vercel runs
many short-lived instances and the SDK's in-memory and file stores are per process, so a store would not enforce single use without an external KV/SQL
service. Instead the 32-byte invoice secret encodes `0x5e | price u64 | expiresAt u32 | bound allowance u32 | 5-byte nonce` followed by
an 80-bit HMAC-SHA256 tag over those bytes plus chain id, Stipend, token, payTo and the resource path. `invoiceId = keccak256(secret)` as
before, so the agent and the contract are unchanged.

- An observer without the secret gets a fresh 402 and nothing else (checked before any chain read).
- Two different proofs cannot redeem one payment: a proof is `(txHash, invoiceId, secret)` and the secret is the keccak preimage of the
  on-chain invoice id.
- A forged invoice (lower price, other product, other merchant) fails the tag check before any chain read.
- The chain enforces one payment per `(allowance, merchant, invoiceId)`.
- **Anyone holding a valid proof** (the buyer, or whoever it shares the proof with) can present it again until 10 min after the
  invoice expired and receives the identical response: `deliver` (`apps/web/lib/server/merchant.ts`) is a pure function of the
  verified payment (invoice id, tx, block number and the block's timestamp, the new `VerifiedPayment.blockTimestamp`), never of the
  clock or of `confirmations`. Each presentation re-verifies the payment on chain; the decrypted receipt amount is cached in the
  server process (handle -> amount, shared with the ledger), so a replay does not decrypt again. The gate never waits for an unknown
  transaction (`receiptWaitMs: 0`): the agent presents its proof after its receipt and retries on `payment_pending`.
- Trade-off: right for data/API goods; goods that must be delivered once need a shared store with an atomic compare-and-set (the SDK's
  `InvoiceStore` interface; the in-memory and file stores remain for single-process servers). `verifyPayment` (which trusts its caller)
  throws in stateless mode.
- The HMAC key is `MERCHANT_INVOICE_KEY`, or HMAC-SHA256(merchant key, fixed label) when unset.

## Mobile layout

`apps/web/e2e/layout.spec.ts` (no transactions) opens every screen at 390 px, including wallet-connected states (console with
allowance cards, the Payments and Settings tabs, the demo agent with allowances and receipts, the merchant page with a sample 402),
and requires `document.documentElement.scrollWidth <= 390`, listing the offending elements otherwise. Causes found and fixed: grid
items sizing to their min-content (code blocks, wide tables) and `sr-only` spans (absolutely positioned) inside table scrollers
escaping to the page (`app/globals.css`: `.grid > * { min-width: 0 }`, scrollers are `position: relative`), the hero's rotated
backdrop (clipped), and the agent's unbroken address. It passes.

## Time estimates

Every step shows its elapsed time and, while waiting or running, a typical duration measured on chain 97 (`apps/web/lib/timings.ts`):
encrypt 4–10 s, transaction 3–6 s, merchant verification 4–8 s, decryption 4–6 s, wallet prompts "waits for your wallet". The FHE
banner says the first key download can take up to a minute.

## CSP, COOP/COEP

Per-request nonce CSP from `proxy.ts` (`lib/csp.ts`), so pages render dynamically:

```
default-src 'self'; script-src 'self' 'nonce-…' 'strict-dynamic' 'wasm-unsafe-eval'; worker-src 'self' blob:;
connect-src 'self' data: https://bsc-testnet-rpc.publicnode.com https://relayer.testnet.zama.org
  https://zama-mpc-testnet-public-efd88e2b.s3.eu-west-1.amazonaws.com https://ethereum-sepolia-rpc.publicnode.com;
style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; object-src 'none'; base-uri 'self';
form-action 'self'; frame-ancestors 'none'
```

The Sepolia RPC is there because the Zama SDK's `bscTestnet` preset verifies the FHE public key against Zama's
`KMSGeneration` contract on Ethereum Sepolia before first use; the app's banner calls this step "verifying Zama's public
key" (see [`architecture.md`](architecture.md#why-the-browser-talks-to-ethereum-sepolia)).

Measured while building the app: the SDK spawns its encryption worker and TFHE threads from `blob:` URLs and probes `fetch("data:…")` to decode its
embedded WASM (without `data:` it logs a CSP violation and falls back to a slower decoder). No `unsafe-eval` is needed in production.
`style-src 'unsafe-inline'` remains (React style attributes and Next's font CSS).

COOP `same-origin` + COEP `credentialless` are ON (`STIPEND_CROSS_ORIGIN_ISOLATION=off` disables them). Spike in a Next production build:
encrypt one value 6.2 s isolated (both `credentialless` and `require-corp`) vs 10.6 s without; `crossOriginIsolated` true. `credentialless`
was chosen over `require-corp` because it does not block cross-origin no-cors subresources and Safari (no support) simply stays
single-threaded. wagmi with an injected EIP-1193 provider works under these headers (E2E), and so does a real MetaMask extension: on 17 Dec
2026 a real Chrome profile (MetaMask, with Phantom, Binance Wallet and OKX Wallet also installed) connected, signed transactions
and decryption permits, and decrypted on the deployed site (see [`deploy-vercel.md`](deploy-vercel.md), smoke steps 5–7).
Extension wallets inject their provider with a content script, which COOP/COEP do not affect, and open approvals in
extension windows, not page popups. Wallets that use `window.open` popups, such as the Coinbase Smart Wallet, would break
under COOP `same-origin`; the app only offers injected wallets.

## SDK changes (internal review notes, and what the web app needed)

All in `packages/sdk`; tests in `test/g3-hardening.test.ts` (28 new tests; 121 unit tests in total at the time of this record, 129 at commit `c11b30b`, plus the 7 read-only network tests,
all passing).

| Change | Where |
|---|---|
| `finalized` mode also requires `minConfirmations` (default 3) blocks on top of the payment block; some RPCs answer `finalized` at or past their own head (seen on publicnode today: finalized 1 block AHEAD of `eth_blockNumber`) | `src/merchant.ts:46`, `:216`, `:313` |
| `finalized` is re-probed: after a failed query the depth rule (15) applies for `finalizedReprobeMs` (default 60 s), then `finalized` is asked again (was: permanently off after one failure) | `src/merchant.ts:51`, `:225`, `:309-319` |
| `FileInvoiceStore` drops a torn LAST journal line and rewrites the file; a bad line elsewhere refuses to load | `src/node.ts:39-55` |
| A payment broadcast whose receipt wait failed throws `TransactionError` with a non-enumerable `proof`; `fetchWithPay(url, init, { resume: err.proof })` delivers without paying again | `src/agent.ts:175`, `src/errors.ts:143` |
| `expectedPayTo` (agent option and per call; a per-call list is checked in addition, it cannot widen the agent's) | `src/agent.ts:42`, `:151-152`, `src/invoice.ts:151`, `:166` |
| Stateless signed invoices (`signedInvoices: { key, redeliverySeconds }`), one verification core shared with stored invoices; `verifyPayment` refuses in this mode | `src/signed-invoice.ts`, `src/merchant.ts:53-61`, `:209`, `:346`, `:431`, `:446-475` |
| `VerifiedPayment.blockTimestamp` (the payment block's time, from the block already fetched for the canonical check), so merchants can build a delivery that is identical at every presentation | `src/merchant.ts:90`, `:423` |
| Progress events for UIs: `encrypting`, `submitted` (tx hash), `presenting` (from a new `onSubmitted` hook in `sendContract`) | `src/agent.ts:63-73`, `:155`, `:170`, `:249`, `src/tx.ts:81`, `:109` |

## E2E run (`pnpm web:e2e`)

`apps/web/e2e/app.spec.ts`: headless Chromium, production build (`next build && next start`), the SDK browser check's injected-provider harness
(`e2e/wallet.ts`, signing in Node with `DEPLOYER_PRIVATE_KEY` read from `.env` at runtime). The demo agent key is generated by the page;
the test reads it back from sessionStorage only to sweep the agent's leftover gas to the owner at the end (also on failure).

Final run 08:26 UTC, after fixes from an internal review (`apps/web/e2e/results/g3-e2e-live.json`), passed in 1.6 min, allowance **#7**. The spec
now records each purchase's tx hash at its own step; the payment index of each was checked on chain (in-cap = index 1, over-cap = 2).

| Step | Result | ms |
|---|---|---|
| landing, docs render | ok | 1,441 / 1,544 |
| connect | ok | 94 |
| faucet | cooldown shown (deployer claimed earlier today) | 825 |
| authorize (renew, 3 days) | [0xe911a00f…](https://testnet.bscscan.com/tx/0xe911a00fa443aaf28e49e558c4c54f7861fe75ca4ea1fb9ee779852f158cb476) | 49 (to the wallet prompt) |
| create allowance (5 / 12 per day, 10 payments, 2 days, 0.0005 tBNB to the agent) | [0x215f04dd…](https://testnet.bscscan.com/tx/0x215f04dd0475ee62d48e82707fbe6618c847c5c0513935ede377bda3099a19fe) | 22,202 (incl. FHE warm-up) |
| agent buys quote 1.50: delivered (payment index 1) | pay [0xb1906abf…](https://testnet.bscscan.com/tx/0xb1906abf8a9abb230d37174830c6e9c285833bb164d121e13082f02ef07f44ff) | 16,521 |
| agent buys report 8.00: refused, receipt 0 (payment index 2) | pay [0xc8e113a6…](https://testnet.bscscan.com/tx/0xc8e113a6f7311e7f8afe09b32385aa187e0700193e1455f7e5b924eb32693607) | 14,579 |
| agent tries to decrypt its caps | refused (`not_entitled`) | 4,904 |
| agent decrypts its receipts | 1.50 and 0 | 5,403 |
| owner decrypts caps and spending | 5.00 / 12.00 / 1.50 / 1.50, 2 of 10 payments | 4,870 |
| owner decrypts receipts (Payments tab) | 1.50, 0 refused | 4,487 |
| merchant view shows both receipts of #7 | 1.50 paid, 0 refused | 6,930 (the gate had already cached both amounts) |
| sweep agent gas back | [0x4940537a…](https://testnet.bscscan.com/tx/0x4940537a76f13a7ae56a97f99f9a72f68607328dfc768b5e828932c0f3df4b7f) | |

Previous run 4 (allowance #6, 07:37 UTC), with the hashes now correctly attributed (checked on chain): quote 1.50 delivered
[0xdd8ecd59…](https://testnet.bscscan.com/tx/0xdd8ecd5911b66c3d8d224aefb8e04149dcc97969b55a3bab3989a89da9619a18) (index 1), report 8.00
refused [0x08fcb02e…](https://testnet.bscscan.com/tx/0x08fcb02e4848f07b32d93969363d6889d2da0d3859413b230bfbcfd0268ce254) (index 2). The
first version of this file had them swapped: the spec collected the log's links newest first.

Wallet prompts for the owner in the whole flow: 2 transactions (authorize, create) + 2 permit signatures (Stipend context for caps,
token context for receipts). A judge with a fresh wallet adds the faucet transaction: 3 transactions in total.
Console errors: only the browser's log line for the expected 402 responses; no CSP violation.

Earlier runs: run 1 failed in the test (a disabled "Claim" button rendered while the faucet status loaded; the UI now shows "Checking the
faucet…" instead) and sent nothing. Run 2 (allowance #4) passed the whole agent flow, then exposed a real bug: the owner decrypted the
handles of a cached row while a refetch brought newer ones; decryption now reads the current handles from chain first. Its throwaway
agent `0x577eAfA57fa78733328273CAB5ACf3258115226F` kept 0.00028 tBNB (the sweep was added after). Runs 3 (#5), 4 (#6) and 5 (#7) passed.

## Judge-facing fixes after the real-browser review (17 Dec 2026)

A run in a real Chrome with MetaMask, Phantom, Binance Wallet and OKX Wallet installed found discoverability and wording
problems; each fix has a Playwright check against the local production build:

- Leak Lab: "Replay step by step" scrolls to the columns and keeps the newest step on screen (instant under
  `prefers-reduced-motion`); the two prices at the top reappear when their payments do. Before and right after "Run it
  live" every step shows as waiting, never as done from the recording (`e2e/leak-lab-recorded.spec.ts`,
  `e2e/leak-lab-live.spec.ts`).
- Demo agent opened in a new tab while the wallet owns allowances: the page explains that their demo agent keys stayed in
  the other tab's session storage and offers a fresh demo agent with the owner console's create form opened and filled in
  (`/app?create=demo-agent`). Step 3 of the console folds behind "Create another allowance" once allowances exist
  (`e2e/demo-paths.spec.ts`).
- The FHE keys load once per tab and survive navigation through the site's links (`e2e/demo-paths.spec.ts`); a full reload
  loads them again.
- Times are UTC everywhere, labelled. Disabled primary buttons use a solid muted surface with dark text (8.7:1); comments
  on the striped code panels are 8:1. "Switch wallet" is now "Disconnect and choose another" (same behaviour: every
  connection is closed and the picker opens at once); while a wallet's approval window is open the picker says so. Wallet
  icons: any `data:image/…` URI a wallet announces is shown; without one, a neutral wallet glyph (no third-party logos are
  bundled). Only wallets that announce themselves through EIP-6963 are listed.
- The merchant page answers with its rows after the chain scan and fills in the amounts as the server's decryption
  completes in the background; when the ledger window holds few payments, three pinned earlier receipts are shown,
  decrypted the same way. (Since 19 Dec 2026 a cold ledger request starts from a committed seed and a shared cache, see
  `docs/deploy-vercel.md`, "Caching"; the pinned receipts are the v3 ones.)

Run against the local production build: `app.spec.ts` (allowance #16; in-cap purchase
[0x224989f1…](https://testnet.bscscan.com/tx/0x224989f16cb9bcf63b2b54dd1859ec5782a03dcc301873869d0fc925ca267999) delivered,
over-cap [0x3ccd22fc…](https://testnet.bscscan.com/tx/0x3ccd22fc72ef65fa4dbec53debb8426837db2d81e6acd26912fe26372a685afb)
refused; `e2e/results/app-e2e-live.json`) and `leak-lab-live.spec.ts` (allowance #19, 71 s, 0.00027 tBNB;
`e2e/results/leak-lab-live.json`).

## Deployment

Live at https://stipend-theta.vercel.app (Vercel, auto-deployed from `main`). Project settings, environment variables, rate
limits and the post-deploy smoke checklist with its recorded results: [`deploy-vercel.md`](deploy-vercel.md). The WASM file
tracing for the server routes is exercised on Vercel: the merchant page's amounts are decrypted there with the merchant key,
and the Leak Lab's seller bot runs its (refused) decryption attempt there.

## Appendix: tBNB used

| | |
|---|---|
| Owner/deployer before the web app's E2E runs | 0.09279083098 |
| Owner/deployer after them (5 E2E runs) | 0.09130777106 |
| **Spent** | **0.00148** (of which 0.00028 stranded on run 2's agent), budget 0.02 |
