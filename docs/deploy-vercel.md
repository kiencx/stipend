# Deploying the web app on Vercel

The app (`apps/web`) is a Next.js 16 App Router project inside a pnpm workspace. It depends on `@stipend/sdk`
(`packages/sdk`), which must be built first. Nothing here needs a paid plan or an external database: merchant invoices are
stateless (signed into the invoice secret), see `/docs#merchant-storage` on the site.

## Project settings

| Setting | Value |
|---|---|
| Framework preset | Next.js |
| Root directory | `apps/web` |
| Node.js version | 22.x (also pinned by `"engines": { "node": "22.x" }` in `apps/web/package.json`) |
| Install command | `pnpm install --frozen-lockfile` (from `apps/web/vercel.json`; Vercel detects the workspace root and its `pnpm-lock.yaml`) |
| Build command | `pnpm --filter @stipend/sdk build && pnpm --filter @stipend/web build` (from `apps/web/vercel.json`) |
| Output | default (`.next`) |
| "Include source files outside of the Root Directory" | enabled (the app imports `packages/sdk`) |

`next.config.ts` sets `outputFileTracingRoot` to the monorepo root and adds the `@fhevm/sdk` WASM files to the merchant
and Leak Lab routes' function bundles (`outputFileTracingIncludes` for `/api/merchant/**` and `/api/leak-lab/**`); the Zama
packages are `serverExternalPackages`. These routes run on the Node.js runtime with `maxDuration = 60`.

## Environment variables

| Name | Secret | Required | What |
|---|---|---|---|
| `MERCHANT_PRIVATE_KEY` | **yes** | yes | The demo merchant's testnet key (0x + 64 hex). It signs decryption permits for the merchant's receipts and never needs gas. Use a fresh testnet-only key. Its address is where demo payments go. |
| `MERCHANT_INVOICE_KEY` | **yes** | recommended | 32 bytes of hex for the signed invoices' HMAC. Generate with `node -e "console.log('0x'+require('crypto').randomBytes(32).toString('hex'))"`. If unset it is derived from `MERCHANT_PRIVATE_KEY`. Rotating it invalidates outstanding invoices (at most 5 min old) and stops already-paid proofs from being presented again (normally allowed until 10 min after the invoice expires, up to about 15 min after payment). |
| `LEDGER_WINDOW_BLOCKS` | no | no | Blocks the merchant page scans (default 200000, about 25 h). |
| `STIPEND_CROSS_ORIGIN_ISOLATION` | no | no | `off` disables COOP/COEP (encryption then runs single-threaded, about 40% slower). |
| `NEXT_PUBLIC_REPO_URL` | no (public) | recommended | Repository link shown in the footer. |
| `NEXT_PUBLIC_BSC_RPC_URL` | no (public) | no | Chain-97 RPC for browser and server. Default `https://bsc-testnet-rpc.publicnode.com`. It is added to the CSP automatically. It must allow `eth_getLogs` over 9,000 blocks. |

**G4 adds no environment variable.** The Leak Lab's seller bot is the demo merchant: it uses `MERCHANT_PRIVATE_KEY` only to
sign its own (refused) decryption request and to issue the signed invoice, and never sends a transaction. There is no
server-side signer and no funded server key: the live run's transactions are signed in the visitor's browser by throwaway
keys funded from the visitor's wallet.

Never give a secret a `NEXT_PUBLIC_` prefix: Next.js inlines those into the browser bundle. After a build you can check the
output for every key in a local `.env` with `pnpm --filter @stipend/web scan:keys` (prints names only).

## Rate limiting (suggested)

`/api/merchant/*` does chain reads and, for new receipts, a relayer decryption. Decrypted amounts are cached per server
instance, and requests without a valid invoice secret are answered without touching the chain, but a public deployment should
still cap the request rate. `/api/leak-lab/seller` does a few chain reads and one (refused) decryption attempt per call, and
`/api/leak-lab/item` verifies a payment like the merchant routes. Both have an in-process limit (12 and 40 requests per
minute per IP and instance, `lib/server/rate-limit.ts`), which on serverless is per instance only. In the Vercel dashboard,
Firewall → Rules → add **Rate limit** rules:

- If: Request path starts with `/api/merchant/`. Then: rate limit, fixed window 60 s, 30 requests, keyed by IP; action Deny (429).
- If: Request path starts with `/api/leak-lab/`. Then: rate limit, fixed window 60 s, 20 requests, keyed by IP; action Deny (429).

One purchase uses 2–6 requests (402, payment, a few `payment_pending` retries), and the merchant page polls the ledger every
3 s while receipts are still being decrypted, so 30 per minute per IP leaves room for a demo.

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
7. Function logs show only `GET /api/merchant/<product> -> <status>`, `POST /api/leak-lab/seller <side> -> <status>` and
   `GET /api/leak-lab/item -> <status>` lines: no amounts, keys or invoice secrets.
8. Open `$URL/leak-lab` without a wallet: the recorded result (45.00 vs 4.00) and both columns show; "Ask the bot now" answers
   with `refused` and the ACL message within a few seconds (server decryption path works on the platform).
9. `curl -s -X POST $URL/api/leak-lab/seller -H 'content-type: application/json' -d '{"side":"stipend","allowanceId":10}'`
   returns `"acl":{"seller":false,...}` and `"refused":true`.

## First production deployment (17 Dec 2026)

Deployed at https://stipend-theta.vercel.app. Smoke checks 1–4 passed (catalog 200, quote 402 with a `0x5e` secret,
CSP nonce plus COOP/COEP headers, ledger amounts decrypted server-side, so the WASM files are traced). The purchase-flow
and 390 px layout Playwright specs passed against the live URL (`E2E_BASE_URL=https://stipend-theta.vercel.app`,
allowance #8); the run's transactions are in `apps/web/e2e/results/vercel-live.json`.
