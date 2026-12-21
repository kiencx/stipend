# Cost, operations and the path to mainnet

Stipend runs on BNB Smart Chain testnet (97). This page states what one purchase costs, what the hosted demo needs to stay
up, and what must change before real money. Figures come from live chain-97 receipts and fork measurements; links point
to the records.

## What one purchase costs

| Operation | Gas used | HCU | % of 20M HCU limit | Source |
|---|---:|---:|---:|---|
| `createAllowance` (two encrypted limits, one proof) | 623,024 | 162,000 | 0.8% | [deployment.md](deployment.md) |
| `pay`, single merchant (paid or refused, same cost) | 900,093 | 1,669,064 | 8.3% | [deployment.md](deployment.md) |
| `pay` with a period rollover | | 1,831,064 | 9.2% | fork test `test_fork_hcuAndGas` |
| RFQ `settle`, 3 sellers, first-price | 2,382,528 | 4,725,196 | 23.6% | [evidence](v4/EVIDENCE-AND-BENCHMARKS.md) |
| RFQ `settle`, 3 sellers, second-price | 2,417,909 | 5,161,196 | 25.8% | [evidence](v4/EVIDENCE-AND-BENCHMARKS.md) |
| RFQ `settle`, worst case (3 viewers, rollover, fresh accounts) | 3,123,681 (fork) | 5,443,324 | 27.2% | [evidence](v4/EVIDENCE-AND-BENCHMARKS.md) |
| `submitQuote` (per seller, encrypted input only) | 420,386 (fork) | 0 | 0% | [evidence](v4/EVIDENCE-AND-BENCHMARKS.md) |

**In BNB.** Gas cost is `gasUsed × gas price`. At an illustrative 0.1 gwei, a three-seller auction (open, three quotes,
settle: about 3.9M gas) costs about 0.0004 BNB. This assumption is ours: check the current BNB Chain gas price before
quoting it.

**Zama fees.** HCU measures FHE work. How Zama will charge for it on BNB Chain mainnet is not published at the time of
writing, so the per-purchase FHE fee is an open number, not zero.

**Limits.** An RFQ takes 2 or 3 sellers (`RFQ_MAX_SELLERS = 3`). The worst case uses 27% of the per-transaction HCU
limit and 45% of the FHE depth limit. More sellers were not measured; raising the count is a contract change and a new
deployment.

## What the hosted demo needs

| Part | Today | To keep it up |
|---|---|---|
| Web app and demo merchant | Vercel, route handlers | Nothing on a schedule. |
| Delivered reports (V4) | Shared Upstash KV when `KV_REST_API_URL` and `KV_REST_API_TOKEN` are set, otherwise process memory | Keep the KV variables set; without them a report can disappear between requests. |
| Chain access | Public BSC testnet RPC endpoints | A dedicated RPC for anything beyond a demo. |
| Merchant wallet | Signs invoices and decrypts its own receipts; sends no transactions | No tBNB needed. |
| Test token faucet | `StipendFaucet` mints the underlying test token on each claim | Cannot run dry. |
| CI fork tests | Pinned to block 149570000 | Move the pin if the public RPC stops serving that block. |

## Before real money

1. **Zama's protocol on BNB Chain mainnet.** Stipend needs Zama's coprocessors, KMS, ACL and relayer on the same chain.
   Its own addresses come from one generated file, so a mainnet deployment is a new deployment file plus Zama's mainnet
   constants.
2. **A real confidential stablecoin.** Today the token is Zama's upgradeable test token. Stipend is pinned to one token
   per deployment.
3. **Scope the operator risk.** An ERC-7984 operator may move any amount until it expires, so a bug in Stipend would be a
   bug with the owner's whole balance. Until the token offers an amount-scoped operator, the mitigation is a dedicated
   spending wallet funded with only the budget, and a short authorization. A Stipend-held vault would cap the exposure at
   the vault balance, but it makes Stipend custodial and needs its own review; it is on the roadmap, not in this release.
4. **An external audit** of `Stipend.sol` and `StipendRFQ.sol`, focused on handle reuse and ACL grants (the classes of
   bug the internal reviews found, see [security-review.md](security-review.md)), and a check that Zama's HCU allowlist
   admits both contracts.
5. **Production sellers.** Independent sellers running their own wallets and FHE clients, with a shared delivery store
   and a dedicated RPC.

## Stopping it

Every allowance has an expiry. The owner can pause an allowance, revoke it irreversibly, or end the token authorization
with `setOperator(stipend, 0)`. The RFQ owner or its operator can cancel an RFQ before settlement. None of these needs anyone
outside the owner's side.
