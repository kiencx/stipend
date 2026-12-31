# Stipend V4 — Developer, Buyer, Seller & MCP Integration Guides

## 1. Developer Setup Guide

### Prerequisites
- Node.js `>= 22.12` (verified on `v22.13.0`)
- `pnpm 10` (`corepack enable`)
- Foundry (`forge` / `cast`, Solc `0.8.27`)

### Build & Run Locally (Zero Blockchain Cost)
```sh
git clone https://github.com/kiencx/stipend.git
cd stipend
pnpm install

# Build contracts and verify SDK ABI/bytecode generation matches contracts/out
(cd contracts && forge soldeer install && forge build)
pnpm --filter @stipend-protocol/sdk gen:check
pnpm build
pnpm --filter @stipend-protocol/mcp build

# Run all offline automated suites (769 tests, zero network/RPC needed)
(cd contracts && FOUNDRY_PROFILE=unit forge test --offline)
node --test scripts/test/*.test.mjs
pnpm test
pnpm typecheck
pnpm lint

# Production web build & local server
pnpm --filter @stipend/web build
pnpm --filter @stipend/web scan:keys
pnpm --filter @stipend/web start
# Open http://localhost:3000/procurement and http://localhost:3000/procurement/seller
```

### Read-Only Fork & Browser E2E Verification (Zero Transactions)
```sh
# Read-only fork tests against live BSC Testnet cUSDCMock + Stipend V3 (13 tests)
(cd contracts && BNB_SMART_CHAIN_TESTNET_RPC_URL=https://bsc-testnet-rpc.publicnode.com forge test --match-contract StipendRFQForkTest)

# Read-only V4 Playwright desktop + 390px mobile E2E (zero .env, zero txs)
# (with `pnpm --filter @stipend/web start --port 3107` running locally)
E2E_BASE_URL=http://127.0.0.1:3107 pnpm --filter @stipend/web exec playwright test e2e/v4-procurement.spec.ts
```

---

## 2. Buyer & Owner Usage Guide (`/procurement`)

### Option A: Recorded auctions, no wallet (default)
1. Visit `/procurement`. The page opens in **No wallet** mode, so anyone can explore real BSC Testnet settlements of Dec 20, 2026.
2. Scroll to **Inside the Sealed Auction (`#sealed-auction`)**:
   - Step through Stages `1`–`7` (or click **Play walkthrough**).
   - Switch between **Scenario D** (first-price paid `1.90`), **Scenario A** (opt-in second-price paid `2.75`), **Scenario B** (over-cap refusal), and **Scenario C** (tripwire-locked refusal).
   - Switch viewer roles (**Observer**, **AI buyer**, **Owner**, **Seller 0/1/2**, or **Test Audit**, which shows the published test prices) to see what Zama's access list lets each one read.
   - On a phone, the contract's steps, the owner's side and the results table are folded behind a button.

### Option A2: Live Run, One Click, No Wallet
1. On `/procurement`, press **Run a live sealed auction**. The server acts as the buyer's AI operator on the reference
   `StipendRFQ` (`0xD850…898D`): it opens a first-price RFQ with the three hosted demo suppliers (deadline 150 s,
   `settleBy` = deadline + 1 h, `orderRef = orderRefOf("live-<runId>")`), the suppliers encrypt and submit their own quotes,
   the server settles once the on-chain deadline passes (or cancels if fewer than 2 quotes landed), and then asks each
   supplier for the report. Only the supplier whose own decrypted payout is positive delivers (HTTP 200, signed and filed
   in the delivery archive); the others answer HTTP 402 `zero_payout`. If the owner's encrypted limit is used up, every
   payout is 0 and the run ends `done` with outcome `no_payout`.
   Prices: each supplier's bid is a secret per RFQ, derived with HMAC-SHA256 from a server secret over (chainId,
   rfqAddress, rfqId, supplier) and mapped to 1.20–1.87 cUSDCMock in 0.01 steps, pairwise distinct (range chosen so that
   1,000 payments per period × 1.87 = 1,870.00 stays within the allowance's 2,000.00 period cap, however the period, which starts at
   the allowance's creation time, lines up with UTC days). A retried
   quote submits the same amount. Each run stores a non-secret fingerprint of the price key; if the key changed before
   the reveal, no bids are published (`bidsWithheld`) rather than wrong ones.
   Once the settle transaction is confirmed, the run record publishes the bids of the suppliers whose quote is on chain
   and the lowest bidder (`sealedBids`; never before settlement, never for a cancelled run), and the page checks that
   the supplier that delivered is the lowest bidder. It also shows the run's total gas (settled or cancelled runs) and has a **Verify signature**
   button that rebuilds the EIP-712 `FulfillDelivery` message in the browser and recovers the seller.
   Honesty note: the demo suppliers run inside this same deployment, so the team operating it could know the prices; that
   is why they publish their bids after settlement, so anyone can check the published bids against who was paid. The
   bids are self-reported by the demo providers; on chain they stay ciphertexts. What the run demonstrates is what the chain
   reveals: quotes, the winner and the budget appear only as ciphertext handles; each supplier can decrypt only its own
   payout; the page, as the buyer, learns who delivered. Runs before this change (RFQs #5–#9) used fixed prices
   3.10 / 2.40 / 2.75.
2. The page polls `POST /api/procurement/live-run/advance` every ~4 s; each call performs at most one step under a 65 s
   KV lease, records every transaction hash before anything can retry it, and reconciles from chain (orderRef holder, RFQ
   status, receipt, operator nonce) instead of sending again. Supplier calls in one step are capped at 40 s (unfinished
   ones are retried; the providers' journals make that idempotent), and who quoted is finally taken from the chain's
   per-seller `quoted` flags. A settle that cannot complete (refused by the allowance, e.g. its payment-count limit, window expired, out of attempts)
   cancels the RFQ; the run records why (`cancelReason`) and the page explains that reason. Run records are public:
   anyone with the link sees which supplier delivered and that the others' payout was 0. `GET /api/procurement/live-run/<runId>` returns a run as
   public JSON; the page link is `/procurement?run=<runId>`.
3. Limits: one active run at a time (a second start returns the active run). No visitor meets a daily limit: the 6 runs per day
   and 2 per client were removed on 31 Dec 2026 for the judging. `STIPEND_LIVE_RUN_DAILY_LIMIT` can set one again (unset in
   production). Runs are still counted per UTC day and per client, keyed by a salted hash of the client's IPv4 address or IPv6 /64
   (the raw IP is never stored); the counters stop at 1,000, more than fit in a day. Runs are kept 120 days.
4. Server environment (never `NEXT_PUBLIC_*`): `STIPEND_LIVE_OPERATOR_KEY` (0x-prefixed 32-byte key of the RFQ's on-chain
   operator wallet; the SDK refuses to send unless it matches), `STIPEND_PROVIDER_AUTH_TOKEN` and all three provider seller
   keys, each deriving to its supplier's address (as for the hosted providers; with any one missing the feature stays off,
   so no RFQ is opened that a supplier cannot quote), `KV_REST_API_URL` + `KV_REST_API_TOKEN` (required in production), optional
   `STIPEND_LIVE_RUN_DAILY_LIMIT`, optional `STIPEND_PROVIDER_PRICE_SECRET` (≥32 characters; key of the secret prices,
   default derived from `STIPEND_PROVIDER_AUTH_TOKEN`; a shorter value turns the feature off rather than using a default). With any of these missing in production the API answers 503 `live_run_unavailable` and
   the page shows only the replay. The operator wallet pays about 0.00034 tBNB per run;
   below 0.001 tBNB the page says that live runs are paused. The allowance (#22: 5.00 per payment, 2,000.00 and 1,000 payments per
   day, tripwire on) replaced #17 (15.00 and 8 payments) on 31 Dec 2026: `scripts/live-allowance-setup.mjs`, record in
   `contracts/deployments/97-live.json`. A larger payment count gives a probing seller more tries at an encrypted cap, so a real
   buyer should keep it near its real number of purchases; here the three suppliers are ours.

### Guest auctions: a visitor bids as the third supplier (`/try`)
1. The visitor types a price. Their browser makes a throwaway wallet (kept in `sessionStorage`), and
   `POST /api/procurement/guest-run` receives only its address. The server, as the buyer, approves the wallet as a seller,
   sends it 0.00012 tBNB for gas and opens an RFQ against AlphaFlow and Meridian with 90 seconds of bidding. The browser
   encrypts and submits the bid, and decrypts its own payout after settlement.
2. It runs on a second `StipendRFQ` (`0x337c2C18108630f3bd5cDA90cDdD7884DD61242C`, same contract code, different owner) because only an RFQ
   contract's owner may approve sellers, and every visitor is a new seller. Its owner is a dedicated demo buyer
   (`0x2b3C0dFe036eeCDBCD36A6f3ebD010de340484F2`), which acts as operator too, with its own allowance #23 (2.00 per payment, 2,000.00
   and 1,000 payments per day, no tripwire; it replaced #19, with 120.00 and 60 payments, on 31 Dec 2026). The main RFQ contract, its operator and its allowance are not involved.
3. What the server can read: it plays the buyer and runs both rivals, so it knows the rivals' bids, and the visitor's price
   if the visitor wins (that is what the buyer paid). A losing price stays readable by the visitor alone. After settlement
   the run record publishes the rivals' bids and who was paid.
   The result then offers the same auction as each role (buyer, winner, losing seller, a fresh outsider wallet). The page
   asks Zama's ACL contract `persistAllowed` for every ciphertext and wallet, so what each role can open is not hard-coded.
   It holds no other wallet's key: the amounts come from the visitor's own price and payout and the published bids
   (`apps/web/lib/rfq/role-view.ts`). The buyer's encrypted limits per payment and per day (`Stipend.getEncryptedState`) are
   listed too: only the buyer can open them.
4. Limits: one auction at a time, and no daily limit (30 in total and 5 per client until 31 Dec 2026). A visitor who leaves before the RFQ opens is
   dropped after 90 seconds. The page shows guest bidding as paused when the demo buyer holds under 0.0011 tBNB.
5. Server environment: `STIPEND_GUEST_OWNER_KEY` (key of the demo buyer) plus the live run's provider and KV variables.
   Setup: `pnpm build && node scripts/guest-market-setup.mjs` prints what is missing on chain; `--execute` sends it. Top up tBNB
   and cUSDCMock (`--execute --add-cusdc=600`) together: with no token balance left, every payout is 0.
   `.github/workflows/uptime.yml` checks daily that guest bidding is open and the demo buyer has gas for 90 auctions, and that both demo
   buyers still let Stipend move their cUSDCMock. Its second job then runs one real auction on `/try` and one on `/procurement` in a
   phone-sized browser (`pnpm --filter @stipend/web e2e:live`) until 31 January 2027. Any later `setOperator` replaces the expiry: authorizing for 3 days from /app with the `/procurement` buyer cuts a longer approval short.

#### Friends: two or three visitors bid only against each other
1. `/try?friends` opens the form (also linked under the bid form and after a result against the suppliers). The host types a price and opens a room;
   `/try?room=<id>` is the invitation (72 random bits). Each person types a price in
   their own browser. `POST /api/procurement/guest-run/room` receives an address and the room id, never a price.
2. The auction opens by itself once three people are present, or with two when the host asks. Present means that the page
   asked again in the last 25 seconds, and a page asks for the first time only when its encryption keys are loaded. So nobody's bidding time
   (100 seconds) runs out while someone still looks for the link. When the host starts, whoever is away loses their seat. In a
   full room, a seat silent for 45 seconds goes to the next arrival; a host silent for 5 minutes loses the room to the next person in it.
3. All sellers are visitors: no hosted supplier bids or delivers, and the run record holds no bid (`outcome: settled`). The server
   learns the winning price, because it plays the buyer. A losing price stays readable by its author alone.
4. The page accepts prices up to 2.00, so 1,000 payments still fit the allowance. Only the allowance can enforce this, because bids are
   encrypted: if everybody in a room bids more, by calling the contract directly, the payment is refused and everyone gets 0.
   The allowance has no tripwire, so that such a refusal does not lock later auctions. Otherwise a payout of 0 means that
   somebody bid lower, or the same from an earlier seat.
5. A room holds no place in the market. It starts through the same one-at-a-time state machine, quota (the host's network) and
   gas rules as above (`apps/web/lib/server/guest-room.ts`). It is still a demo with a scripted buyer and at most three sellers.

### Option B: Your own wallet and contract on BSC Testnet (chain 97)
1. Switch to **Use my own wallet** and connect an EIP-6963 wallet on BSC Testnet (chain 97) with a small amount of tBNB for gas and test `cUSDCMock` from `/app`'s faucet.
2. **Deploy your dedicated `StipendRFQ`:** Because `StipendRFQ.owner` is immutable, click **Deploy your own StipendRFQ** (the reference contract `0xD850…898D` is read-only for other wallets).
3. **Authorize & Bind:**
   - Authorize `Stipend` V3 as your `cUSDCMock` operator (short expiry recommended on a dedicated spending wallet).
   - Create a Stipend V3 allowance with `agent = your StipendRFQ address` (enable **Tripwire** for probing protection), then click **Bind allowance** on `StipendRFQ`.
   - Optionally set a dedicated **AI Operator** wallet (`setOperator`) — never use your owner key or any seller's key as operator.
   - Approve 2–3 **seller addresses** (`setSellers`) and review **Policy** (`minQuotes`, `operatorMaySecondPrice` — keep second-price OFF unless explicitly desired).
4. **Open & Settle an RFQ:**
   - Select 2–3 approved suppliers in **tie-priority order** (index `0` wins ties before `1` before `2`), enter a service description and deadlines, keep **First-price (default)**, and submit `openRfq`.
   - Wait for suppliers to submit locally encrypted quotes before `deadline`, then call **Settle via FHE** before `settleBy`.
5. **Owner Private Reveal & Recovery:**
   - Click **Decrypt owner result** to explicitly sign KMS user decryption for `isWinner[0..2]` (`StipendRFQ` context) and `escrowReceived` (`cUSDCMock` context).
   - Remember **R2-L03**: a `true` winner flag means lowest bid, **not** proof of payment; verify `escrowReceived > 0`.
   - If `escrowReceived == 0`, you can call **Release order** (`releaseOrder(orderRef, expectedRfqId)`) to free `orderRef` for a retry. If the browser refreshes mid-tx, pending transactions are restored per `(chainId, account, rfqAddress)`.

---

## 3. Seller Portal Usage Guide (`/procurement/seller`)

1. Open `/procurement/seller`. You can immediately inspect **Verified Seller Evidence** (real Dec 20 quote/settle transactions and `NotEntitledError` ACL refusals) without a wallet.
2. In **Live Seller Workspace**, connect an approved supplier wallet on chain 97 and select the buyer's `StipendRFQ` address.
3. Verify your status badge shows **Approved** and check your `sellerEpoch` matches each invited RFQ's snapshot.
4. For an open invited RFQ (before `deadline`):
   - Inspect the full `specHash` (copyable) and deadline countdown.
   - Enter your quote in `cUSDCMock`, encrypt locally in the browser under Zama FHE, and submit `submitQuote` (replacing a quote before deadline overwrites your encrypted handle).
5. After settlement:
   - Click **Verify own payout** to decrypt **only** your own `payoutHandle` (`cUSDCMock` context).
   - If `payout > 0`, the portal shows **Payment verified** and unlocks recording service delivery.
   - If `payout == 0`, the portal shows **Zero payout · do not deliver** and blocks delivery. You cannot tell on chain whether you were outbid, lost an index tie, exceeded caps, hit a locked tripwire, or hit an owner balance shortfall.
6. Switching wallets or navigating between Buyer and Seller views drops cached FHE clients and permits symmetrically so private state never leaks across accounts.

---

## 4. MCP Integration Guide (`@stipend-protocol/mcp`)

### Seven V4 Procurement Tools
When `STIPEND_RFQ_ADDRESS` and a pre-configured provider list are provided, `@stipend-protocol/mcp` exposes:

| Tool | Purpose | Key Safety Guardrail |
|---|---|---|
| `stipend_rfq_list_providers` | Lists pre-approved providers, approval status, and public RFQ policy | Read-only; never exposes caps or private keys |
| `stipend_rfq_create_request` | Opens an RFQ with deterministic `order_id -> orderRef` idempotency | Defaults to `first_price`; `second_price` requires `confirm_second_price=true` AND owner on-chain opt-in |
| `stipend_rfq_status` | Reads public lifecycle state, quote count vs quorum, deadlines, seller epochs | Public metadata only; zero encrypted values |
| `stipend_rfq_request_quotes` | Calls pre-configured provider `/quote` endpoints (`redirect: "error"`) | Strips forbidden plaintext price fields; verifies on-chain `quoteHandle` match before journaling |
| `stipend_rfq_settle` | Calls `StipendRFQ.settle(rfqId)` after deadline once quorum is met | Idempotent across retries; explicitly returns `paymentOutcomeKnownToAgent: false` |
| `stipend_rfq_receipt` | Returns verified contract addresses, tx hashes, explorer links, and handles | Tags every handle with exact `aclAuthorized` scope (owner CANNOT decrypt seller `payoutHandle`s) |
| `stipend_rfq_retrieve_service` | Requests delivery from quoting providers after settlement | Provider self-verifies `payout > 0`; output wrapped in `trustBoundary: "untrusted_supplier_data"` with prompt-injection signals; marks `operatorVerifiedPayout: false` |

### Example Claude Code / MCP Configuration (Standalone Operator Mode)
```sh
claude mcp add stipend-rfq \
  --env STIPEND_RFQ_ADDRESS=0x<your-deployed-StipendRFQ> \
  --env STIPEND_OPERATOR_PRIVATE_KEY=0x<dedicated-operator-key> \
  --env STIPEND_RFQ_PROVIDERS_FILE=/path/to/providers.json \
  --env STIPEND_RFQ_JOURNAL_PATH=/path/to/rfq-journal.json \
  -- node packages/mcp/dist/index.js
```

### Trust Boundary Rules
- **Operator-only signing:** `@stipend-protocol/mcp` refuses RFQ writes if the configured key matches `StipendRFQ.owner` or any configured seller address.
- **Fail-closed journal:** `STIPEND_RFQ_JOURNAL_PATH` (mode `0600`) stores public metadata and tx hashes only, keyed by `orderRef` hex, and fails closed on corrupt JSON or mismatched `rfqAddress`.
- **Local demo harness (`packages/mcp/scripts/local-ai-mcp-server.mjs`):** Boots three local HTTP demo providers (`AlphaFlow Research`, `Meridian Onchain Desk`, `Keystone Liquidity Labs`, `demoLocalProvider: true`) + a faithful local simulated FHE chain for zero-cost headless LLM testing (`STIPEND_DEMO_SCENARIO=first_price_paid|over_cap_and_tripwire|prompt_injection`).

---

## 5. V3 to V4 Migration Notes

- **Zero breaking changes to V3:** `contracts/src/Stipend.sol` (`0xBe8293BCe85F65208AbDe0F28611B377a4A7fDeA`) is **not modified and not redeployed**. All existing V3 allowances, Leak Lab, Owner Console, Demo Agent, Merchant Ledger, SDK methods, and 3 V3 MCP tools continue to work identically.
- **Additive contract layer:** `StipendRFQ.sol` acts as the `agent` of a standard V3 Stipend allowance and acts as the `merchant` receiving `Stipend.pay()` escrow before forwarding encrypted payouts to sellers.
- **Additive SDK exports:** `@stipend-protocol/sdk` exports `createStipendRfqOwner`, `createStipendRfqOperator`, `createStipendRfqSeller`, `deployStipendRfq`, `assessRfqLifecycle`, `orderRefOf`, `hashRfqSpec`, and `stipendRfqAbi` alongside all existing V3 exports.
- **Additive MCP mode:** Existing V3 MCP deployments that do not set `STIPEND_RFQ_ADDRESS` expose only the original 3 V3 tools unchanged.

---

## 6. Known Limitations

1. **Testnet only & unaudited:** Deployed only on BSC Testnet (chain 97) with `cUSDCMock`; not externally audited.
2. **2–3 seller cap per RFQ:** Fixed by design to guarantee safe HCU (`<= 5.44M / 20M`) and FHE depth (`<= 2.23M / 5M`) margins.
3. **Owner-bound deployment:** Each buyer deploys their own `StipendRFQ` instance; arbitrary browser wallets cannot transact against the reference deployment `0xD850…898D`.
4. **Legacy ERC-7984 operator scope:** `cUSDCMock` operator permission is balance-wide until expiry; use a dedicated spending wallet and short authorization window.
5. **Inference & metadata channels:** Public addresses, timing, quote participation, earliest-index tie priority, second-price winning-seller inference of the second-lowest bid, off-chain delivery observation, and EVM gas variance are not hidden by FHE (see `ARCHITECTURE.md` §4).
6. **Demo providers are not independent vendors:** The three bundled HTTP providers in `packages/mcp/src/providers.ts` are demonstration services; the hosted copies on the site are run by the Stipend team.
7. **Live chain-97 AI execution status:** On-chain `StipendRFQ` + `Stipend` V3 settlement was validated live on chain 97 (Dec 20, 29 txs), and real headless `claude-opus-5-5` MCP execution was validated end-to-end against the local simulated FHE chain + 3 real local HTTP providers. A live chain-97 run followed the same day: headless `claude-opus-5-5` opened RFQ #5, collected three quotes and settled it ([record](../qa/stipend-v4-codex-live/live.json), [settlement](https://testnet.bscscan.com/tx/0x361ae9e263d457c79597ef538ce88ddf7d8e06927a5f67ee1a566c1b60c04acb)).
