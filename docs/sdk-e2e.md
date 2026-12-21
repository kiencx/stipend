# SDK, x402-style merchant, testnet E2E and browser check (chain 97)

Date: 17 Dec 2026. Contract: Stipend v2 `0xCB6695B2083ac9A6be7Deac0e5F04c3be2987A30`, token cUSDCMock `0xbD875FBC6048461f703691793049Da082CeF9e78` (`contracts/deployments/97.json`). Packages: `@zama-fhe/sdk` 3.9.2 (`@fhevm/sdk` 0.13.9), viem 2.58.13, `@wagmi/core` 3.6.10.

## Commands

```sh
pnpm install
pnpm test               # unit tests, no network (mocked chain and FHE)
pnpm typecheck
pnpm test:network       # read-only checks on chain 97 + relayer/KMS + Sepolia, no gas
pnpm e2e:testnet        # the full story below, spends gas; exit 1 on any mismatch
pnpm browser:check      # headless Chromium (Playwright) on chain 97; one small paid step
pnpm merchant:demo      # the demo merchant on http://127.0.0.1:8402/api/data
pnpm --filter @stipend-protocol/sdk gen        # regenerate ABIs/addresses from contracts/out + deployments/97.json
pnpm --filter @stipend-protocol/sdk gen:check  # fail if the generated files are stale
```

Keys come from the gitignored root `.env` (owner `DEPLOYER_PRIVATE_KEY`, agent `SPIKE_AGENT_PRIVATE_KEY`, merchant `SPIKE_MERCHANT_PRIVATE_KEY`); nothing prints or writes them.

## Hardening after an internal review (findings S1 and S2)

Finding ids refer to [`security-review.md`](security-review.md).

**S1: a payment proof is bound to the requester.** `{ txHash, invoiceId }` are public once the buyer's `pay` is broadcast (`invoiceId` is an indexed topic). Each invoice now has a 32-byte random `secret`, and `invoiceId = keccak256(secret)`. The secret is returned only in the 402 body, never goes on chain and is not stored by the merchant. `X-PAYMENT` is `{ txHash, invoiceId, secret }`.
- The gate checks `keccak256(secret) == invoiceId` before any store access (`merchant.ts`, `check()`). Without a valid secret it answers a plain fresh 402 (`reason: invalid_payment_proof`) that is the same whether the invoice exists or not, echoes nothing stored, and changes no state. A header without a secret is malformed (400).
- So an observer cannot redeem the buyer's payment, cannot probe an invoice's price/resource/state, and cannot burn an invoice with a zero payment from its own allowance.
- A claim records the paying allowance in `paidByAllowanceId`; a reopen (decryption not ready) clears it. The issue-time binding (`allowanceId`, from `X-Stipend-Allowance`) is never rewritten.
- The agent never surfaces the secret: events carry the invoice without it, `PaymentResult.proof` and the errors' `proof` are non-enumerable, rejection bodies are redacted.
- Alternative considered: an EIP-191 signature by the allowance's agent. Rejected: it needs an on-chain read of the agent per request, does not cover unbound invoices, and costs the agent a signature per purchase; the secret is a pure hash check and also hides invoice existence.

**S2: reorg protection.** After the cheap checks, the merchant waits until the payment block is at or below the RPC's `finalized` block (chain 97: 1–4 blocks behind the head, checked today on publicnode and bnbchain.org). If the RPC has no `finalized` tag it falls back to 15 confirmations (`fallbackConfirmations`), or a fixed depth with `finality: { confirmations }`. Then it re-fetches the receipt: it must still exist, succeed and have the same `blockHash`, and that block must be the canonical one at its height. The event is re-parsed from the re-fetched receipt. Otherwise the error is `payment_reorged` (retryable).

**Other changes from the review:** unknown transactions are waited for 5 s at most (`receiptWaitMs`); records are pruned 10 min after their invoice expires (an unknown invoice is never delivered, so pruning is safe for single use); `FileInvoiceStore` appends one JSON line per change and compacts on load and when the journal grows past 4× the live records; a failed paid retry throws `PaymentDeliveryError` with the tx hash and a resumable proof (`fetchWithPay(url, init, { resume: err.proof })`); a per-call `maxPrice` can only tighten the agent-level one; invoices with less than 60 s left are refused by the agent; RPC/wallet failures are `TransactionError`, not `ContractRevertError`; `revoke({ removeOperator: true })` throws `OperatorRemovalError` with the mined revoke's hash if the operator removal fails; `gen:check` runs before the unit tests.

**Privacy of the price.** `requirePayment({ price })` quotes the same price to every requester, so that price is effectively public. A private per-requester quote (prices negotiated per customer stay out of other customers' sight) holds only when the merchant calls `createInvoice(price)` per requester.

**For serverless hosting (Vercel).** The in-memory and file stores are single-process. Serverless functions need a shared store whose `transition` is atomic across instances (for example a compare-and-set in Redis/KV or a conditional SQL update); otherwise single use does not hold.

## The E2E run (`pnpm e2e:testnet`)

Latest run, after these fixes: `apps/merchant-demo/results/g2-e2e-live.json` (06:14:18 to 06:15:45 UTC). All checks passed, exit 0.

Allowance **id 3** on v2: per-payment cap 5, period cap 12 per day, 10 payments per day, expiry 2 days, no gas forwarded. Merchant server: local Node `http`, two products, `/api/data` at 1.5 and `/api/premium` at 8 (over the per-payment cap). Invoice store: `FileInvoiceStore`. Finality: `finalized`.

| Step | Result | Time |
|---|---|---|
| Warm up 3 FHE clients in parallel | ok | 6.6 s |
| `owner.getTestFunds()` | skipped: faucet cooldown (`TooSoon`) | 0.3 s |
| `owner.authorize({ durationSeconds: 2 days })` | [0x98541b3d…](https://testnet.bscscan.com/tx/0x98541b3d523a3ff2e1a3e5746dd25175482a89405539a16a704125bbf95b2699) | 4.9 s |
| `owner.createAllowance` (2 caps, 1 proof) | [0x6ba236e7…](https://testnet.bscscan.com/tx/0x6ba236e75784141ff37f36f658aeec319b6aef77aa07a5d747845dada79468a0), id 3 | 10.0 s (encrypt + tx) |
| `agent.fetchWithPay(/api/data, maxPrice 10)` | 402, then `pay` [0x1ee96c22…](https://testnet.bscscan.com/tx/0x1ee96c22e65a75fa6e3fdff6bd0dbb5408e1e599df945de851642fbe51f4d7e7), retry, **200 + data** | 14.6 s total: encrypt 5.1 s, tx 4.9 s, merchant verify (finalized + re-check + decrypt) 4.6 s |
| Observer replays the public `{ txHash, invoiceId }` | 400 (no secret), no data | – |
| Buyer replays its full proof | 402 `invoice_used`, fresh invoice | – |
| **S1 race, live:** buyer pays [0x138e5301…](https://testnet.bscscan.com/tx/0x138e5301beea77f2e924eea7b77b338539ce60e95b700bdb4affe3aa055b3ad4); before the buyer retries, an observer presents that tx and invoice id with a made-up secret | observer: 402 `invalid_payment_proof`, no data, stored invoice not echoed; invoice still `open`; buyer then gets **200 + data** | – |
| `fetchWithPay(/api/premium, maxPrice 2)` | `PriceLimitError`, agent nonce unchanged (no tx) | – |
| `fetchWithPay(/api/premium, maxPrice 10)` (8 > cap 5) | `pay` [0x45bf403c…](https://testnet.bscscan.com/tx/0x45bf403c15d9b93d413c1f6d0a71e972ebb1fa0ea3a2008f451173b5a802c727) mined; merchant decrypts **0**, answers 402 `payment_refused` → `PaymentRejectedError` | 14.6 s |
| Agent decrypts its two `fetchWithPay` receipts (token context) | 1.5 and 0 | 6.2 s |
| `owner.decryptAllowance(3)` (Stipend context) | perTx 5, period 12, spentInPeriod 3, lifetimeSpent 3; `paymentsInPeriod` 3 (the refused attempt counts) | 6.4 s |
| `owner.listPayments` + `decryptPayments` | 3 events, receipts 1.5, 1.5, 0 | 0.3 s + 4.3 s |
| `agent.decryptAllowance()` | refused: `NotEntitledError` | – |

First run, before these fixes (allowance id 2, 05:44 UTC): setOperator [0x6a5ab66e…](https://testnet.bscscan.com/tx/0x6a5ab66ea5f16f5948839bc69389a29b9356afb4cc8c5d3e1f120b03704e1fec), createAllowance [0xfcfd04fd…](https://testnet.bscscan.com/tx/0xfcfd04fddd32f5520b17ea61482d4df1664f08b705ff2856af80b018c32a1c2a), pay 1.5 [0x2ad72531…](https://testnet.bscscan.com/tx/0x2ad725315722fd2e9d39a56ffa58b9622763d80c8d3256773b028d8a3e119ec4), pay 8 over cap [0xb4f24c45…](https://testnet.bscscan.com/tx/0xb4f24c457861760973d1bf769f3d4a876b9ec820f631d54bbea66631ab70fcf5). The accepted and the refused `pay` used identical gas (900,105 each). The internal review redeemed `0x2ad72531…` with only its public data against that version (finding S1); the race step above is the regression for it.

## Browser check (`pnpm browser:check`)

**Result: works, no workaround needed.** Encryption, a Stipend payment and user decryption all ran in headless Chromium 160 against chain 97, with `@zama-fhe/sdk` through `@stipend-protocol/sdk/web` (`web()` relayer) and `@wagmi/core` (`injected()` connector, `getWalletClient`).

Setup: `apps/browser-check`, a plain Vite 8 page. The Playwright test injects a minimal EIP-1193 provider as `window.ethereum`; every request goes to the Node test process (`page.exposeFunction`), which signs with the agent's throwaway key read from `.env` at runtime. The key never enters the page or the bundle. Wallet methods used: `wallet_requestPermissions`, `eth_requestAccounts`, `eth_chainId`, `eth_signTypedData_v4` (the decryption permit, once), `eth_sendTransaction` (the payment). No browser extension.

| Step (ms) | Production bundle, no COOP/COEP | Production bundle, COOP/COEP | Vite dev server |
|---|---|---|---|
| wagmi connect | 14 | 12 | 11 |
| `warmUp()` (FHE key + Sepolia key check + transport key pair) | 6,412 | 5,982 | 4,827 |
| encrypt 1 value after warm-up | 9,765 | 6,846 | 9,703 |
| user-decrypt the smoke run's receipt (25, token context, permit signed by the wallet) | 4,800 | 4,715 | 4,213 |
| `agent.pay` (encrypt + `Stipend.pay` through `eth_sendTransaction`) | 12,561 (encrypt 7,368, tx 5,190) | not run | not run |
| agent decrypts the new receipt (= price) | 3,766 | not run | not run |

Paid step: allowance 1 (from the contract smoke run), 0.01 cUSDCMock to the smoke run's merchant, [0x351de222…](https://testnet.bscscan.com/tx/0x351de2224c0aad25760e46a653aa608b5e09a246b7e1fd577d00dcb37cbfc5d8) (900,093 gas). Raw results: `apps/browser-check/results/browser-check{,-coi,-dev}.json`.

Rerun after these fixes (production bundle, 06:17 UTC, `results/browser-check.json`): all steps passed; pay [0xf839df30…](https://testnet.bscscan.com/tx/0xf839df308f632c0a565ce61dede9f13d9c6b3297d9268e87a524174faee22200). Encrypt 10.4 s, decrypt 5.0 s, pay 13.5 s, receipt 3.9 s, but **`warmUp()` took 74 s** (6.4 s in the first run) with no failed request: the FHE key download was slow. Warm-up time is network-bound and variable; the UI must start it on page load and show a "preparing encryption" state.

Findings:
- **Bundler.** Vite 8 builds it with no plugin and no config beyond defaults. The TFHE and KMS WASM are embedded as base64 chunks (~1.7 MB each, ~1.3 MB gzipped; two TFHE versions are bundled) and the encrypt worker is emitted as its own 4.9 MB chunk. The build warns that `node:url` (in `@fhevm/sdk`'s `wasmBaseUrl.js`) and `node:worker_threads` (in `ox`) are externalized; harmless here. The dev server works too (its pre-bundling did not break the worker).
- **COOP/COEP: not required.** Without cross-origin isolation the SDK runs TFHE single-threaded and logs one console warning ("This browser does not support threads…"). With `Cross-Origin-Opener-Policy: same-origin` + `Cross-Origin-Embedder-Policy: require-corp`, threads are available and encryption went from ~9.7 s to ~6.8 s. All cross-origin requests still worked under COEP (they are CORS `fetch`es). For the web app on Vercel the headers are optional: a speed-up, not a requirement. Note that COEP `require-corp` would block cross-origin images/iframes without CORP headers on those pages.
- **CORS: no proxy needed.** The page reached directly, with no failed request: the chain-97 RPC (`bsc-testnet-rpc.publicnode.com`), the relayer (`relayer.testnet.zama.org`, 200 and 202 for the async jobs), Zama's key bucket (`zama-mpc-testnet-public-…s3.eu-west-1.amazonaws.com`) and Sepolia. The SDK supports a relayer proxy (`relayerUrl` option of `createWebFhe`) if a key or rate limits ever require one; the shared testnet relayer needs no key.
- **Sepolia RPC: required in the browser.** The `bscTestnet` preset verifies the FHE key against `KMSGeneration` on Sepolia; the page made 12 requests to `ethereum-sepolia-rpc.publicnode.com` (the preset default; `sepoliaRpcUrl` overrides it). An app must allow it in its CSP `connect-src` together with the relayer, the S3 bucket and the chain-97 RPC.
- **Storage.** `createWebFhe` defaults to in-memory storage (the Zama SDK default in browsers is IndexedDB). Permits, transport keys and decrypted values are therefore not persisted; a page reload means one new permit signature.

## Latency (Node, measured today)

| | Time |
|---|---|
| First encryption in a fresh process, no warm-up | 8.7 s, 9.3 s |
| `warmUp()` then first encryption | 5.0–13.8 s, then 4.7–5.1 s (one browser run: 74 s warm-up) |
| Later encryptions | ~3.4 s |
| Merchant verification after the receipt (finalized + re-check + decrypt) | 4.6 s |
| User decryption | 3.7–4.4 s |

The cold first encryption was 29 s in the feasibility spike; today it was ~9 s. `warmUp()` takes the key download off the critical path (the first encryption then costs ~5 s instead of ~9 s), so call it on page load or server start.

## Other checks

- `pnpm test` (93 unit tests at the time of this record, 129 at commit `c11b30b`; no network; runs `gen:check` first).
- `pnpm test:network` (7 tests, read-only): the contract smoke run's real payments of allowance 1 verified through `merchant.verifyPayment` (with `finalized` finality): the in-cap one decrypts to 25 and settles; a replay is `invoice_used`; the over-cap one is `payment_refused`; a higher price is `underpaid`; the agent posing as merchant gets `wrong_merchant`; another invoice id gets `wrong_invoice`; the agent decrypts its own receipt (25) and gets `NotEntitledError` on the caps.
- `scripts/g1-smoke.mjs --target anvil` still runs from the workspace (anvil fork of chain 97, v2 addresses): all checks passed. The committed `scripts/results/g1-smoke-anvil.json` was left unchanged.
- Contracts: `FOUNDRY_PROFILE=unit forge test`: 87 passed, including the new `test/unit/StipendSecurityR1c.t.sol`. The comment-only change to `Stipend.sol` leaves the bytecode identical to the deployed v2 (compared with immutables masked); no redeploy.

## Appendix: tBNB used

| Wallet | Before | Now | Spent |
|---|---|---|---|
| Owner/deployer | 0.0929462809 | 0.09279083098 | 0.0001554 (2 × setOperator, 2 × createAllowance) |
| Agent | 0.0050828280 | 0.00432673836 | 0.0007561 (7 × `pay`: 2 browser checks, 2 + 3 in the two E2E runs) |
| **Total** | | | **0.000912** (budget 0.02) |

Every SDK transaction is sent with a legacy gas price of 0.12 gwei (`DEFAULT_GAS_PRICE`).
