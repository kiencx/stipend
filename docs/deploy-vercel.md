# Deploying the web app on Vercel

The app (`apps/web`) is a Next.js 16 App Router project inside a pnpm workspace. It depends on `@stipend-protocol/sdk`
(`packages/sdk`), which must be built first. Nothing here needs a paid plan or an external database: merchant invoices are
stateless (signed into the invoice secret), see `/docs#merchant-storage` on the site.

## Project settings

| Setting | Value |
|---|---|
| Framework preset | Next.js |
| Root directory | `apps/web` |
| Node.js version | 22.x (also pinned by `"engines": { "node": "22.x" }` in `apps/web/package.json`) |
| Install command | `pnpm install --frozen-lockfile` (from `apps/web/vercel.json`; Vercel detects the workspace root and its `pnpm-lock.yaml`) |
| Build command | `pnpm --filter @stipend-protocol/sdk build && pnpm --filter @stipend/web build` (from `apps/web/vercel.json`) |
| Output | default (`.next`) |
| "Include source files outside of the Root Directory" | enabled (the app imports `packages/sdk`) |

`next.config.ts` sets `outputFileTracingRoot` to the monorepo root and adds the `@fhevm/sdk` WASM files to the merchant
and Leak Lab routes' function bundles (`outputFileTracingIncludes` for `/api/merchant/**` and `/api/leak-lab/**`); the Zama
packages are `serverExternalPackages`. These routes run on the Node.js runtime with `maxDuration = 60`.

The build runs the web bundle scanner after Next.js. Production uses strict mode and requires configured secrets for value matching. Preview builds run static checks even when secrets are absent.

For V4 report delivery across serverless instances, configure both `KV_REST_API_URL` and `KV_REST_API_TOKEN` on the server. Without them the demo uses process memory. Cold starts or requests routed to different instances can lose reports and replay protection is local to one instance.

## Environment variables

| Name | Secret | Required | What |
|---|---|---|---|
| `MERCHANT_PRIVATE_KEY` | **yes** | yes | The demo merchant's testnet key (0x + 64 hex). It signs decryption permits for the merchant's receipts and never needs gas. Use a fresh testnet-only key. Its address is where demo payments go. |
| `MERCHANT_INVOICE_KEY` | **yes** | recommended | 32 bytes of hex for the signed invoices' HMAC. Generate with `node -e "console.log('0x'+require('crypto').randomBytes(32).toString('hex'))"`. If unset it is derived from `MERCHANT_PRIVATE_KEY`. Rotating it invalidates outstanding invoices (at most 5 min old) and stops already-paid proofs from being presented again (normally allowed until 10 min after the invoice expires, up to about 15 min after payment). |
| `LEDGER_WINDOW_BLOCKS` | no | no | Blocks the merchant page scans (default 200000, about 25 h). |
| `STIPEND_CROSS_ORIGIN_ISOLATION` | no | no | `off` disables COOP/COEP (encryption then runs single-threaded, about 40% slower). |
| `NEXT_PUBLIC_REPO_URL` | no (public) | no | Repository link shown in the footer. Default `https://github.com/kiencx/stipend`. |
| `NEXT_PUBLIC_SITE_URL` | no (public) | no | Absolute base for link previews (Open Graph, Twitter card). Default `https://stipend-theta.vercel.app`. |
| `NEXT_PUBLIC_BSC_RPC_URL` | no (public) | no | Primary chain-97 RPC for browser and server. Default `https://bsc-testnet-rpc.publicnode.com`. It is added to the CSP automatically. It must allow `eth_getLogs` over 9,000 blocks: payment-history and ledger scans ask it first. |
| `BSC_RPC_URL` | **yes** if it carries an API key | no | Server-only primary RPC for the merchant API, the ledger and the seller bot (overrides the one above on the server; never sent to the browser). Same `eth_getLogs` requirement. |

Reads and transactions fall back to two other public chain-97 RPCs when the primary fails
(`https://data-seed-prebsc-1-s1.bnbchain.org:8545`, then `https://bsc-testnet.drpc.org`; `apps/web/lib/transport.ts`,
viem `fallback`). Both answer CORS requests and are in the CSP; both refuse `eth_getLogs`, so log scans have
another one: `https://bsc-prebsc-dataseed.bnbchain.org`, asked in pieces of 5,000 blocks when the primary refuses a range
(on 25 Dec 2026 some of its nodes answered "pruned history unavailable" for a while).

The one-click live run and the guest auctions need more variables (`STIPEND_LIVE_OPERATOR_KEY`, `STIPEND_GUEST_OWNER_KEY`,
the provider keys and the KV store): see [`v4/GUIDES.md`](v4/GUIDES.md). Without them those two features stay off.

**The Leak Lab adds no environment variable.** Its seller bot is the demo merchant: it uses `MERCHANT_PRIVATE_KEY` only to
sign its own (refused) decryption request and to issue the signed invoice, and never sends a transaction. There is no
server-side signer and no funded server key: the live run's transactions are signed in the visitor's browser by throwaway
keys funded from the visitor's wallet.

Never give a secret a `NEXT_PUBLIC_` prefix: Next.js inlines those into the browser bundle. After a build you can check the
output for every key in a local `.env` with `pnpm --filter @stipend/web scan:keys` (prints names only).

## Rate limiting

**Platform firewall (configured on the production project, 17 Dec 2026).** A Vercel Firewall rate-limit rule: request
path starts with `/api/`, fixed window 60 s, 30 requests per IP, action **deny**. From the 31st request in a window Vercel
answers HTTP **403** without calling the function. It is a project setting, not part of this repository: a fork deployed
elsewhere has no such rule until one is added.

**In-process limits.** Every public API route also has a fixed-window limit per client IP (`apps/web/lib/server/rate-limit.ts`,
`LIMITS`), answering **429** with `Retry-After: 60` and a plain message: `/api/merchant/[product]` (the paid quote and
report) 30 per minute, `/api/merchant/ledger` 30, `/api/merchant/catalog` 30, `/api/leak-lab/seller` 12 and
`/api/leak-lab/item` 40. On serverless this memory belongs to one function instance, so these limits are per instance, not
global: the firewall rule is the real limit.

**Caching.** `/api/merchant/ledger` answers `Cache-Control: public, s-maxage=5, stale-while-revalidate=5` once every
receipt it shows is decrypted (and `no-store` while some are still decrypting); `/api/merchant/catalog` answers
`public, max-age=300, s-maxage=300`. A cold ledger request starts from `apps/web/lib/server/ledger-seed.json` (payments
up to a finalized block, with the amounts of the receipts the page shows; regenerate with `pnpm --filter @stipend/web
seed:ledger`), reads later blocks in fixed 9,000-block chunks of which only the one at the head is scanned live (closed
chunks are kept in Next's data cache, shared by every instance), and finds amounts that any instance already decrypted
(the payment gate stores each receipt it verifies) in the same cache. Only a receipt no instance has decrypted yet needs
the relayer: the request waits at most 1 s for it, the rest of the decryption finishes in the background (Next.js
`after`) and the page picks the amounts up on its next poll. The data cache holds only public log data and the
merchant's own receipt amounts, never a key, an invoice secret or a cap. The `/merchant` page renders the ledger into
its HTML when it is ready within 1.5 s (reusing a complete one built in the last 5 s, so page views do not each read the
chain), and otherwise fetches it from the API as before. The API answers with `Server-Timing: ledger;dur=…`.
That background call has a hard deadline of 45 s (`DECRYPT_DEADLINE_MS`: the relayer request is aborted and the shared
slot freed), so a stuck relayer can neither hold the function to its 60 s limit nor make later requests wait on it. Every
other decryption (payment gates 30 s, seller bot 15 s, browser) is bounded the same way: the SDK's `timeoutMs` is a hard
deadline.

**What one visitor sends.** The merchant page polls the ledger at 3, 4, 6, 10 and 20 s while amounts are missing, then
every 30 s: at most 6 ledger requests in its first minute, 2 per minute after that. A new purchase appears within about
40 s (30 s poll plus at most 10 s of edge cache). One purchase from the demo agent is 2 to 4 requests (the 402, the
paid request and a retry or two while the payment reaches finality); "Ask the bot now" is 2; a live Leak Lab run is 3. A
judge browsing the merchant page, buying twice and running the Leak Lab in the same minute stays well under 30.

**When the limit is hit anyway**, every page says "Too many requests from your network to this demo in the last minute.
Wait a minute and try again." (`apps/web/lib/http.ts`) instead of a raw status. A paid request refused with 403 or 429 does
not lose the payment: the SDK throws `PaymentDeliveryError` with the proof and the status (`packages/sdk/src/agent.ts`), the
demo agent offers "Resume delivery (no new payment)", and `@stipend-protocol/mcp` returns a `resume_tx` with a note to wait.

## Post-deploy smoke checklist

Replace `$URL` with the deployment URL.

1. `curl -s $URL/api/merchant/catalog` returns 200 with `payTo`, two products and `"invoices":"signed (stateless)"`.
2. `curl -si $URL/api/merchant/quote` returns `402 Payment Required` with an `invoice` whose `secret` starts with `0x5e`.
3. `curl -sI $URL/` shows `content-security-policy` with a nonce, `cross-origin-opener-policy: same-origin` and
   `cross-origin-embedder-policy: credentialless`.
4. Open `$URL/merchant`: receipts appear, and their amounts fill in within a few seconds (server decryption works on the
   platform, so the WASM files were traced into the function).
5. Open `$URL/app` with a testnet wallet: the header shows "Encryption ready" after the warm-up; connect; the setup steps
   load (faucet status, operator status).
6. One purchase: create an allowance for a demo agent (forward 0.002 tBNB), open the demo agent, buy the 1.50 quote:
   the log ends with "delivered"; the 8.00 report ends with "refused"; the merchant page lists both.
7. Function logs contain only method, path and status lines (`GET /api/merchant/<product> -> <status>`,
   `POST /api/leak-lab/seller <side> -> <status>`, `GET /api/leak-lab/item -> <status>`, and on errors an error class name):
   no amounts, addresses, keys or invoice secrets. Checked on a local production build (17 Dec 2026: only such lines, no
   64-hex value); **to be confirmed in the Vercel function logs.**
8. Open `$URL/leak-lab` without a wallet: the recorded result (45.00 vs 4.00) and both columns show; "Ask the bot now" answers
   with `refused` and the ACL message within a few seconds (server decryption path works on the platform).
9. `curl -s -X POST $URL/api/leak-lab/seller -H 'content-type: application/json' -d '{"side":"stipend","allowanceId":10}'`
   returns `"acl":{"seller":false,...}` and `"refused":true`.

## First production deployment (17 Dec 2026)

Deployed at https://stipend-theta.vercel.app. Smoke checks 1–4 passed (catalog 200, quote 402 with a `0x5e` secret,
CSP nonce plus COOP/COEP headers, ledger amounts decrypted server-side, so the WASM files are traced). The purchase-flow
and 390 px layout Playwright specs passed against the live URL (`E2E_BASE_URL=https://stipend-theta.vercel.app`,
allowance #8); the run's transactions are in `apps/web/e2e/results/vercel-live.json`.

## Smoke run with real wallets (17 Dec 2026)

Steps 5–9 on https://stipend-theta.vercel.app, in a real Chrome with real extension wallets.

- **Steps 5–7** (MetaMask, with Phantom and Binance Wallet also installed): the picker listed each announced wallet and
  MetaMask connected; the setup steps loaded. Allowance **#9** for a demo agent: the 1.50 quote was **delivered** in 18 s,
  the 8.00 report was **refused** (0 moved), the agent's attempt to decrypt its caps was **refused**, and the owner decrypted
  5.00 / 12.00 / 1.50 / 1.50 (per-payment cap, budget per period, spent this period, spent in total). The merchant page
  listed both payments.
- **Leak Lab live run** in the same browser: allowance **#14**, funding tx `0xa74762…537520` (0.0008 tBNB), about 10
  throwaway-key transactions, leftover gas swept back in `0x9e3c2d…159773`; the result reproduced 45.00 vs 4.00.
- **Step 8**: without a wallet, "Ask the bot now" read the recorded accounts at blocks 148,998,361 and 148,998,362: the
  public allowance still showed 5.00 left and a balance of 55.00; for the Stipend allowance the ACL answered `false` for
  the seller and the decryption attempt was refused.
- **Step 9**: `POST /api/leak-lab/seller` with `{"side":"stipend","allowanceId":10}` returned `"acl":{"seller":false,…}`
  and `"refused":true` in 347 ms.

## v3 production deployment (18 Dec 2026)

Pushed to `main` (Vercel Git integration). Smoke checks 1–3, 8 and 9 passed on https://stipend-theta.vercel.app (Probe Lab
present, footer on v3 `0xBe82…fDeA`, `POST /api/leak-lab/seller` with `{"side":"stipend","allowanceId":5}` refused). The
judge flow including the tripwire (turn on, over-cap trips it, a within-cap purchase is locked, owner decrypts "Tripped",
re-arms, decrypts "Armed"), the 390 px layout and the recorded Leak Lab specs passed against the live URL; transactions
in `apps/web/e2e/results/vercel-live-v3.json`.

## Judging-period check (20 Dec 2026)

**What the live demo depends on, and when it expires.** The public pages hold no long-lived allowance or operator
approval: the owner console and the demo agent use the visitor's wallet and a throwaway agent key; the Leak Lab live run
makes its own throwaway owner and agent (one-day operator approval, fresh faucet claim; the faucet mints, so it never runs
dry); the Probe Lab is a pure simulation; "Ask the bot now" only reads the recorded run's accounts and allowance #5,
which stay readable after its expiry. The only server-side state is the demo merchant's key (`MERCHANT_PRIVATE_KEY`): it
signs decryption permits and needs no gas, no approval and no allowance. The scripted runs (`e2e:testnet`, `e2e:tripwire`,
`e2e:agent-mcp`, the Playwright specs) create a fresh allowance and set the operator on every run. Nothing had to be
renewed and no environment variable changed.

**One real problem, fixed:** the merchant page's pinned "earlier receipts" pointed at v2 payments, which the ledger's
address filter drops. Once the 25 h window emptied (about 20 Dec 2026, 11:00 UTC) the page would have shown no receipts at
all. They are now the v3 ones: the Leak Lab recording (4.00) and the v3 production E2E (1.50 delivered, 8.00 refused).
Checked with a 1,000-block window on a local production build: 0 rows in the window, the 3 earlier receipts below it.

**Live runs against https://stipend-theta.vercel.app** (`E2E_BASE_URL=… pnpm --filter @stipend/web e2e`): the judge flow
with the tripwire passed (allowance #8 of v3, faucet claimed, 1.50 delivered, 8.00 refused, tripped, locked, re-armed;
`apps/web/e2e/results/vercel-live-v3-dec20.json`), and so did the demo-path, 390 px layout, recorded Leak Lab and wallet
specs (10 of 11). The live Leak Lab run completed every step (45.00 paid on the public column, 4.00 through Stipend,
leftover gas swept back) but its last check, the funder's tBNB spent below 0.0006, failed: another process sent three
transactions from the same testnet key during the run. The run's own cost was 0.00045 tBNB (0.0008 sent, 0.00035 swept
back).

**`/merchant` speed (cold starts measured on production, from a client in Asia; the functions run in iad1).** Before:
the first ledger answer came 6.8 s after the request with all 12 amounts still "Decrypting…", and the table settled at
14.3 s (reviewers saw 10 to 45 s). After (seed, shared data cache, ledger rendered into the HTML, Zama SDK loaded only
to decrypt): on the first request to a new deployment the receipts were in the page's HTML, all amounts included, 1.6 s
after the request on a pre-warmed instance and 2.5 s on a fully cold one (platform cold start 0.38 s, function 1.19 s
of which 0.48 s building the ledger); 0.6 to 0.9 s warm. The cold ledger API answers in 0.7 to 0.9 s with no row
pending. The shared cache was checked across deployments: after the live runs above, the first ledger request of the
next deployment showed the new receipts of allowances #8 and #9 (not in the seed) already decrypted. The page logs one
timing line per render (`GET /merchant ledger rendered after … ms (instance up … ms)`), with no amount or address.
