# Spike: sealed RFQ with escrow settlement (Stipend V4 candidate)

Branch `spike/sealed-rfq`. Contract `contracts/src/StipendRFQ.sol`, tests `contracts/test/unit/StipendRFQ*.t.sol` and
`contracts/test/fork/StipendRFQFork.t.sol`, live run `scripts/rfq-live.mjs` (results in `scripts/results/rfq-live.json`).
`Stipend.sol` and the deployed v3 (`0xBe8293BCe85F65208AbDe0F28611B377a4A7fDeA`) are used as they are.

**Hardening (20 Dec 2026, from `d832ec1`).** The ten review findings (H-01, H-02, M-01 to M-04, L-01 to L-04) are
fixed. The record is in `docs/qa/sealed-rfq-hardening/`: `REVIEW-FINDINGS.md`, `SECURITY-MODEL.md`, `ACL-MATRIX.md`,
`ECONOMIC-DESIGN.md`, `TEST-REPORT.md`, `HCU-GAS-BENCHMARK.md`, `INDEPENDENT-REVIEW.md`, `V4-INTEGRATION-PLAN.md`
and `FINAL-HANDOFF.md`. The hardened bytecode has **not** been run live yet: the live section below records the
19 Dec 2026 run of the pre-hardening bytecode.

**Hardening round 2 (20 Dec 2026, from `0975c51`).** Seven further findings (R2-H01, R2-M01 to R2-M03, R2-L01 to
R2-L03) are handled in `docs/qa/sealed-rfq-hardening-round2/` (start with `FINAL-HANDOFF.md`): the live runner's
journal, manifest and permission cleanup; `releaseOrder(orderRef, expectedRfqId)`; viewer overlap for every invited
seller at settlement; and the privacy and payment claims below, corrected to match the code (price floor, role
overlap, escrow funded vs seller paid). The status is in that folder's `FINAL-HANDOFF.md`.

**Spike result (19 Dec 2026, pre-hardening): GO.** Every acceptance criterion passed on chain 97 (details below). No blocker: the empty-proof hand-off
to Stipend, the ACL across the three contracts, and confidential transfers out of the escrow all work, and a settlement
uses about 25% of the per-transaction HCU limit and about 42% of the depth limit.

## Design as built

1. **Setup (owner).**
   - Deploy `StipendRFQ(stipend, operator)`; `owner = msg.sender`. The operator can never be the owner or an
     approved seller.
   - Create a Stipend allowance with `agent = the RFQ contract`, then call `bindAllowance(id)`. It checks that the
     allowance is the owner's, names the RFQ contract as agent, and is neither revoked nor expired. Every bind
     increments `bindingEpoch`.
   - The tripwire is optional.
   - `setSellers(list, true)` keeps a registry of approved sellers. Each approval change bumps that seller's
     `sellerEpoch`.
   - `setPolicy(minQuotes, operatorMaySecondPrice)` sets the policy. The defaults are 2 and false.
2. **Open (owner or operator).** `openRfq(sellers[2..3], deadline, settleBy, pricing, specHash, orderRef)`.
   - Only approved sellers, no duplicates.
   - `pricing` is `FirstPrice` (the product default) or `SecondPrice` (advanced). The operator may use
     `SecondPrice` only if the owner opted in. The numeric enum values are unchanged from the spike.
   - The RFQ records the bound allowance, the binding epoch, each seller's epoch and the quorum.
   - `settleBy` is at most 7 days after the deadline, and no later than the allowance's expiry.
   - `orderRef` is an optional idempotency key.
   - Everything about an RFQ is public. Details in `docs/qa/sealed-rfq-hardening/ECONOMIC-DESIGN.md` and
     `SECURITY-MODEL.md`.
3. **Quote (seller).** `submitQuote(rfqId, externalEuint64, proof)` before the deadline, encrypted for the RFQ
   contract with the seller as the user. A seller can replace its quote before the deadline. **An empty proof is
   refused**, so the input verifier binds every quote to (this RFQ contract, this seller). Copying another seller's
   ciphertext and proof reverts with `InvalidSigner` (tested). The RFQ contract keeps the quote (`allowThis`) and grants
   it only to its seller.
4. **Settle (owner or operator, one transaction after the deadline, no decryption).**
   - Ranking over the k sellers that quoted (k is public), with ties going to the lower index:
     `w0 = q0<=q1 & q0<=q2`, `w1 = !(q0<=q1) & q1<=q2`, `w2 = !(q0<=q2 | q1<=q2)`. Exactly one flag is true for
     any values (fuzzed). `p1 = min(min(q0,q1),q2)`, `p2 = max(min(q0,q1), min(max(q0,q1),q2))`. For k = 2:
     `w0 = q0<=q1`, `p1 = min`, `p2 = max`. For k = 1 (only if the owner set quorum 1) there is no second price:
     the only seller is paid its own quote.
   - Before paying, `settle` checks the quorum, `settleBy`, the binding epoch, the authorization of every seller that
     quoted, and the absence of viewer overlap.
   - The price is then clamped: `price = max(price, 1 unit)`. This is the zero-price policy: a paid price is always
     at least 1 unit, so `received == 0` means refused. With a supported token the winner's payout equals `received`
     (a faulty token can forward less: see "Delivery rule").
   - `price = p2` (second price) or `p1` (first price). There is **no separate cap rule in the RFQ**. The RFQ
     contract cannot read the caps, and Stipend already applies `price <= perTxCap && price <= room ? price : 0`,
     with the tripwire on top. So with second pricing the effective rule is `pay = max(p2, 1) <= caps ? max(p2, 1) : 0`, and it is
     applied where the caps live.
   - **One** `Stipend.pay(id, merchant = RFQ contract, FHE.toExternal(price), "", invoiceId)`. Before the call,
     `FHE.allowTransient(price, stipend)`. Stipend's `fromExternal` with an empty proof accepts the handle because
     the caller (the RFQ contract) is allowed on it, and `_requireNotHeld` passes because Stipend never holds a quote or
     a ranking result persistently. `price` is always a fresh handle, `max(p, 1)`. Before the price floor, for k = 1
     it was the stored quote handle itself, which Stipend held only transiently (L-01). This uses
     one payment slot and one invoice id (`keccak256(rfq, rfqId)`).
   - For every seller that quoted: `out_i = select(isWinner_i, received, 0)`, then `allowTransient(out_i, token)`,
     then `token.confidentialTransfer(seller_i, out_i)` (selector `0x5bebed7e`, present on the deployed cUSDCMock
     implementation).
5. **Accounting.** The payouts are based on `received`, the receipt that Stipend returns. It is the token's own
   handle for what was credited to the escrow, and Stipend's `_checkTransferred` has already validated it. The flags
   are one-hot, so the requested forwards add up to exactly `received`: the escrow cannot pay out more than it got
   for this RFQ. With a supported token (it moves exactly the requested amount or reverts) the payouts add up to
   `received` too; a token that moves less leaves a residue in escrow that only the owner can recover (round 2,
   R2-L03). If a cap, the tripwire or the owner's balance refused the payment, `received` is 0 and every payout is 0.
   Tests: with the supported mock token the escrow balance ends at 0 after every settlement (unit, fork, fuzz), and a
   balance already sitting in the
   escrow is left untouched (`test_escrow_aPrefundedEscrowStillForwardsOnlyWhatThisRfqReceived`). A balance-delta
   check (`newBal - oldBal`) gives the same value with an honest token. It was not used because it costs one more FHE
   subtraction and adds no safety beyond Stipend's checks.
6. **Delivery.** Each seller decrypts its own payout, with the **token** as the decryption context. The winner sees
   a non-zero amount and delivers the order described by `specHash` (the spec itself is kept off chain). The owner
   decrypts the winner flags with the **RFQ contract** as the context, so it knows which seller should deliver.

## Who learns what

This section was rewritten in the security hardening (finding M-01). The earlier table mixed ACL permissions with
inference, and said "nothing" in places where a party can in fact learn something.

The full ACL matrix is in `docs/qa/sealed-rfq-hardening/ACL-MATRIX.md` and is tested cell by cell in
`StipendRFQAcl.t.sol`. The threat model is in `docs/qa/sealed-rfq-hardening/SECURITY-MODEL.md`.

The tables below separate six channels:
- **ACL**: persistent ACL, i.e. what a party can user-decrypt;
- **Transient**: transient ACL, which gives no decryption;
- **Public**: public chain data;
- **Outcome**: inference from the outcome;
- **Overlap**: one address holding two roles;
- **Off-chain**: the off-chain delivery.

**The design does not give zero information leakage and is not "fully private".** Quotes and the ranking stay
encrypted, and so do the identity of the winner (for k >= 2) and the amount. But each settlement reveals the bounded
facts listed below to the parties listed.

In second price with k ≥ 2, the floored amount alone identifies p2 above 1 unit and allows p2 = 0 or 1
at the floor. A paid winner that bid 1 knows p2 = 1 because no rival quoted less than the winner. Ties go to
the earliest quoting seller in the public seller list. If the last quoting seller won, every rival bid
strictly more. At the floor this pins down p2 = 1 and the winning quote = 0 for both the paid winner and the
owner, who can decrypt the flags. When the winner bid 0 and another quoting seller comes later, both p2
values are possible. These cases assume a supported token. See the worked cases in
[`06-ACL-AND-PRIVACY.md`](qa/sealed-rfq-hardening-round2/06-ACL-AND-PRIVACY.md#2-price-floor-and-winner-inference-r2-l02-r3-l02).

| Party | ACL (can decrypt) | Learns by inference or from public data | Does not learn |
|---|---|---|---|
| Winning seller, paid, **second price**, k ≥ 2 | Its own quote and payout | It won, the funded price fit within the caps, and its payout is the floored p2 with a supported token. At the floor, its quote and public tie order can identify p2 as described above. With k = 2, p2 belongs to the single known rival. With k = 3, the other rival quoted at least p2 and identifying the seller at p2 may require more information. | The caps and, in general, the exact highest quote when k = 3 |
| Winning seller, paid, first price | Its own quote and payout (= its own quote floored at 1 unit) | It won and the funded price fit within the caps. Rivals earlier in the list quoted strictly more, and later rivals quoted at least as much. | Additional quote values from the payout itself |
| Seller whose payout is 0 | Its own quote and payout (0) | It was unpaid. It might have lost, or escrow funding or forwarding might have failed. A seller that bid 0 and came first among the sellers that quoted knows it won. With a supported token, that seller can infer the escrow was unfunded. | The cause of nonpayment from the payout alone |
| The only seller that quoted (k = 1) | Its quote and payout | It won. Either pricing mode uses its own quote floored at 1 unit, with no p2. With a supported token, payout 0 means the escrow was unfunded. | |
| Owner | Every winner flag, `received`, and Stipend's caps, spending and tripwire | Who won (the flags) and what reached the escrow (`received`). With a supported token, a funded receipt gives the floored ranked price. At the floor, first price and k = 1 leave the original quote at 0 or 1. In second price with k ≥ 2, the flags and public order can identify p2 = 1 and p1 = 0 as described above. The flags imply the same ranking inequalities when `received` is 0. | Whether the seller was paid (a faulty token can forward 0, R2-L03) and exact quote values beyond what the receipt and flags imply |
| Stipend viewer, current at settlement | `received` (Stipend grants receipts to viewers), and the caps, spending, lifetime and tripwire (Stipend grants them) | What each RFQ paid into escrow: the ranked price, floored at 1 unit (the winner's quote under first price, a losing one under second price, the sole seller's for k = 1; a value of 1 unit may stand for a quote of 0 or 1). And the caps. Since round 2 no invited seller and not the operator can be a current viewer at open or at settlement. | Who won for k >= 2 (no flags); the other quotes |
| Stipend viewer, removed (former viewer) | Every handle granted before its removal (historical grants are permanent: removing a viewer revokes nothing), **including the current caps, until the owner rotates them** (tested) | As above, for the past. A former viewer is not detectable on chain, so it may be invited as a seller or be the operator (tested, `test_R2L01_formerViewerSeller_keepsOldGrantsOnly`) | Receipts and state created after the removal; rotated caps |
| Operator (the AI agent's key) and the MCP layer | No ACL entry from the RFQ on any quote, flag, receipt or payout, and none from Stipend while it is not a viewer (refused at open and settle if it is a current viewer; a **former** viewer keeps what it was granted) | All the public metadata (below), like anyone: who quoted, `quoteCount`, one `Payment` and the forwards per settlement, `OrderReleased`. Under role separation, nothing on chain tells it paid from refused, except `OrderReleased` (below). **But** if the agent consumes the delivery off chain (the service arrives or not), it learns paid or refused, and can probe the caps through repeated RFQs, as with plain Stipend. An owner `releaseOrder` after a settlement is also a public hint that the owner considered that settlement refused. | Quotes, winner for k ≥ 2, amount (on chain) |
| Public | Nothing | Seller list, deadline, `settleBy`, pricing mode, `specHash`, the bound allowance, who quoted and when, replaced quotes, one Stipend `Payment` (allowance to escrow) and one `ConfidentialTransfer` per quoting seller per settlement, `OrderReleased(orderRef, rfqId)` when the owner frees an order (a hint that the owner saw a refusal). **k = 1: the winner's identity.** HCU is the same whoever wins and whether refused (tested). Gas is **not** a privacy guarantee: it varies with public conditions (viewers, tripwire, first-time recipients, rollover) and was compared across outcomes only on the fork harness. | Quotes, winner for k >= 2, amounts, refusal (except through the hints above) |
| RFQ contract (code) | Quotes, flags, `received`, payouts | It never grants a quote or the ranking to anyone, and never decrypts | |
| Stipend (contract) | Its own state, and transient access to `price` during `pay` | Since hardening phase 3 the price is a fresh `max(p, 1)` for every k, so Stipend never touches a quote handle (L-01, fixed; tested). Transient access lasts until the end of the transaction, never persistent | |
| Token (contract), and its owner through an upgrade or "observers" | `received`, payouts, balances | Amounts and who was paid, if it is upgraded or adds observers (none today) | Quotes, flags |

### Role overlap: assumptions and what is enforced

The operator, MCP and seller rows above hold only if the roles are held by different, non-colluding parties.

Enforced on chain since the hardening:
- the operator is never the owner and never an approved seller;
- the owner is never approved as a seller;
- a seller revoked from an RFQ cannot quote in it or be paid by it;
- `openRfq` and `settle` refuse when the operator, or any invited seller (quoting or silent), is a **current**
  Stipend viewer of the allowance. (Before round 2, `settle` checked only the sellers that quoted: a silent seller
  made a viewer after open would have been granted `received`; R2-L01.)

Liveness (R2-L01): only the owner adds Stipend viewers (`addViewer` is owner-only), so no seller can make `settle`
refuse. If the owner adds an invited seller or the operator as a viewer, `settle` reverts `RoleOverlap` until the owner
calls `removeViewer`; if `settleBy` passes first, the RFQ can only be cancelled.

Not enforceable on chain:
- a **former** viewer keeps the caps it was granted until the owner rotates them;
- one person can control two addresses, for example an operator and a seller. Seller approval is the owner's vetting.

### Delivery rule

A winner flag is the result of the ranking, **not** a payment, and `received` is what reached the **escrow**, not
the seller (R2-L03). Three facts are distinct:
1. **auction winner**: the owner's decrypted flag;
2. **escrow funded**: the owner's decrypted `received` > 0;
3. **seller paid**: the seller's own decrypted payout > 0.

With a supported token (one that moves exactly the requested amount or reverts) 2 implies 3 for the winner. A token
that moves less (or an encrypted 0) leaves the money in escrow (owner-recoverable) and the seller unpaid. So:
- the seller delivers only when **its own** decrypted payout is > 0;
- the owner treats `received` > 0 as "escrow funded", not as proof that the seller was paid; delivery is owed by the
  seller that confirmed its payout.

The settlement does not guarantee delivery off chain.

### Live ACL evidence (19 Dec 2026, pre-hardening bytecode, kept as recorded)

These checks ran on chain after the live run:
- No quote was held by the owner, the operator, another seller or Stipend.
- `received` was held by the owner but not by the operator.
- Each winner flag was held by the owner and by no seller.
- A loser did not hold the winner's payout.

Through `@zama-fhe/sdk` with the real ACL, user decryption was refused with `NotEntitledError` for:
- the operator, on a quote and on `received`;
- the owner, on a quote;
- seller 0, on seller 1's quote, on the winner's payout and on `received`.

The script's refusal check was too lax at the time (M-02): any exception counted as a refusal. The archived errors are
`NotEntitledError` naming the expected account and handle, so this evidence stands. Since hardening phase 4 a refusal
PASSES only on a `NotEntitledError` that names the expected account, handle and contract **and** an on-chain
`persistAllowed(handle, account) == false`; a timeout, RPC, relayer or SDK error is INCONCLUSIVE (exit code 2), a
successful decryption FAILS (`scripts/lib/live-safety.mjs`, tests in `scripts/test/live-safety.test.mjs`).

## Live run, chain 97 (19 Dec 2026)

Final run (the bytecode of this branch's last contract commit): RFQ contract
`0x66c03CE1967d4F919acE735757a189d5645f3Eb2` (not verified on BscScan), Stipend v3 allowance **11** (per-payment cap
5.00, period cap 20.00, 10 payments per period, **tripwire on**). Owner = deployer, operator = SPIKE_AGENT,
sellers = SPIKE_MERCHANT plus two throwaway keys (funded with 0.0015 tBNB each; their keys were never written to the
repository). Full log: `scripts/results/rfq-live.json`.

| RFQ | Pricing | Quotes (seller 0 / 1 / 2) | Expected | Decrypted by the sellers | Settle tx |
|---|---|---|---|---|---|
| A | second | 3.10 / 2.40 / 2.75 | seller 1 paid 2.75 | 0 / 2.75 / 0 | `0x9e0b7e3ebb8943d09a7fbe0c2b8d5aaa5e9b718579fc364cbb933e21c2e518bf` |
| D | first | 1.90 / 2.60 / 2.20 | seller 0 paid 1.90 | 1.90 / 0 / 0 | `0x7b6fc333fb688799e5a2f146f72d6f75fa54f693f58a61c2cd0109e4f058795a` |
| B | second | 7.00 / 6.50 / 8.00 | all over the cap, everyone gets 0, the tripwire trips | 0 / 0 / 0 | `0xf4815ca56718feaadaeb29c8a95ff0d69c8d0c24862e2d5b9d78e94296c3309c` |
| C | second | 3.00 / 3.50 / 2.90 | within the caps but the period is locked, everyone gets 0 | 0 / 0 / 0 | `0x7e3f862acc2dcbe62c94c2c8955813d9032fa83e2fb6f824de44bd747a7641a7` |

The owner decrypted: escrow receipts 2.75 / 1.90 / 0 / 0. Winner flags: exactly the expected seller for each RFQ,
including B and C, where the flag is set but the payout is 0. Through Stipend's existing views: `spentInPeriod` =
`lifetimeSpent` = 4.65, tripwire `armed = false`. `paymentsInPeriod = 4`, one per RFQ. Each settlement emitted
exactly one Stipend `Payment`, whose merchant is the escrow, and three forwards out of the escrow. Each seller also
decrypted its own quotes (positive control).

Other transactions: deploy `0x0637c7e29561ab685b209031236f1405499a68ff64b877fec928b5e18560f6e4`,
createAllowance `0x943556d1b9bacaedbeb697586d5b2c8d78a4c091dd8a1fdb423018fc78dd8bcd`, setTripwire
`0x27de026fc9b4785b486669ace9f9ffdca8315c580590016795cf33577127b3dc`, bindAllowance
`0x1a6c31376c52d53fb5f2b7d50cbe786ed19092450d662114c8db0566bdc4b880`, setSellers
`0x11fd6866b7b6e499575e1a456be2d1754b36f41ab4e2d9625129a3ec6068ff8e`. All 4 `openRfq` and 12 `submitQuote` hashes are in
`scripts/results/rfq-live.json`. Cost of the run: 0.00036 tBNB from the owner, 0.0010 tBNB from the operator and
0.00013 tBNB per seller.

An earlier identical run (RFQ contract `0xD70Bd2FEeADd8F7B70EFB22EA8dDf46C36A757e7`, allowance 10) used the bytecode
from before `openRfq` started refusing the owner and the operator as sellers. It also passed every check, with the
same values and costs. Its settle transactions: A `0xd614c5d7e4ce5fd2844ad0326e94b6468a47dcc885b0181462458be7c3c694a3`,
D `0x57ff0316491a85a5e9e063f2ce52e9289ab0f7bf84022398c4df80da3207a436`, B
`0x679508d16fae029a5f9e84e1544b44eb3977ca57344d71223b332c3ce2babaea`, C
`0xb67ded2bf4dbd43b6665a051884bcc877a6f6f5cde5d3a299d059b4e9ff31019`.

## HCU and gas

Full matrix, method and before/after: `docs/qa/sealed-rfq-hardening/HCU-GAS-BENCHMARK.md` (finding L-03). The limits,
re-read live from `HCULimit` on 20 Dec 2026, are 20,000,000 HCU per transaction and 5,000,000 HCU of depth, with no
effective block cap (uint48 max). "Fork" means the real `HCULimit` accounting on a fork of chain 97
(`test_fork_bench_*`, `test_fork_hcuAndGas`). "Live" means the `HCULimit` block meter of the 19 Dec 2026 run (the
pre-hardening bytecode); it is an upper bound for the transaction.

| Call (after hardening, fork) | HCU per tx | HCU depth | Gas (fork harness; live, pre-hardening) |
|---|---|---|---|
| `openRfq` (3 sellers) | 0 | 0 | 309,207; live 209,548 before hardening |
| `submitQuote` | 0 | 0 | 420,386; live 320,701 to 325,499 before hardening |
| `settle`, 3 sellers, first price | 4,700,196 (baseline 4,551,196) | 1,988,000 | 2,444,641; live 2,337,611 (D, tripwire on) |
| `settle`, 3 sellers, second price | 5,136,196 (baseline 4,987,196) | 2,205,000 | 2,484,762 |
| `settle`, 3 sellers, second price, tripwire on | 5,161,196 (baseline 5,012,196, live B and C) | 2,230,000 | 2,569,247; live 2,372,866 |
| `settle`, 3 sellers, second price, period rollover | 5,298,196 (baseline 5,149,196) | 2,205,000 | 2,553,700 |
| `settle`, 2 sellers, second / first price | 3,467,162 / 3,468,162 | 1,565,000 | 1,854,189 / 1,854,026 |
| `settle`, worst case (new RFQ, 3 viewers, tripwire, rollover, fresh sellers, second price) | 5,443,324 | 2,230,000 | 3,123,546 |

The +149,000 HCU against the baseline is the price floor (`FHE.max(price, 1)`, phase 3); the other hardening checks
are plaintext. The worst case is 27% of the per-transaction limit and 45% of the depth. HCU is identical whatever the
winner, the quotes and whether the payment is refused; gas is not constant (viewers +205,000, tripwire +84,000, fresh
sellers +82,000, rollover +69,000 on the fork harness, which is not a bound on real gas). Four or five sellers are
projected at 7.5M and 9.6M HCU and an estimated 2.65M and 3.08M of depth (worst case, second price), within the
limits, but need a general ranking network; production stays at 3 sellers. A
settlement costs about 0.00024 tBNB at 0.1 gwei.

## Tests

Counts and commands: `docs/qa/sealed-rfq-hardening/TEST-REPORT.md`.

- `test/unit/StipendRFQ.t.sol`: 29 tests from the spike, including a 256-run fuzz over quotes, cap and pricing mode:
  - winner positions, ties, 2 sellers, 2 of 3 quoting, a single quote, replaced quotes;
  - a budget below every quote (per-payment cap and period cap), a cap between p1 and p2, the owner short of funds;
  - the tripwire, the payment limit, pause, an allowlist with only the escrow, a pre-funded escrow;
  - the ACL, viewers, HCU independent of the outcome, and every public rule.

  Three tests changed for intentional behaviour changes (`REVIEW-FINDINGS.md`).
- Hardening suites:
  - `StipendRFQAuthorization.t.sol`: 23 tests (H-01, H-02);
  - `StipendRFQAcl.t.sol`: 13 tests (M-01 matrix and inferences, M-03, L-01);
  - `StipendRFQEconomics.t.sol`: 26 tests (pricing, quorum, zero price, orders, escrow, L-04);
  - `StipendRFQInvariants.t.sol`: the 13 invariants over random sequences;
  - `StipendRFQScaling.t.sol`: the 4 and 5 seller ranking benchmark.
- `test/fork/StipendRFQFork.t.sol`: 13 tests against the **deployed** Stipend v3 bytecode and storage, the real
  cUSDCMock and the deployed faucet:
  - the 7 spike tests;
  - 6 benchmark-matrix tests, each row checking its outcome and the HCU limits.
- `scripts/test/live-safety.test.mjs`: 24 node tests for the live runner (M-02 verdicts, M-04 transaction safety).
- The existing Stipend suites are unchanged and pass. `MockConfidentialToken` gains
  `confidentialTransfer(address,euint64)` and an opt-in forward hook for the escrow tests.

## Sabotage: lowball bots

A zero bid wins unless an earlier quoting seller also bids 0. A bid of 1 can lose to a zero bid or an
earlier bid of 1. An approved seller can use a low bid to win orders and then withhold delivery.

- **First price:** when its bid of 0 or 1 wins and the escrow is funded, the seller receives 1 unit.
- **Second price:** with multiple quotes and a funded settlement, the seller receives the floored runner-up
  price before delivery. The amount can reach the per-payment cap. The owner can identify the winner after
  settlement from the winner flags.

**Mitigation built in:** only sellers in the owner's registry can be invited (`approvedSeller`, which only the owner
can change; the operator can only pick from it). Anonymous bots cannot enter. An approved seller that lowballs and
does not deliver is identified by the owner (the winner flags), is accountable off chain, and is removed with
`setSellers([s], false)`. The registry also stops a compromised operator from inviting sybil sellers it controls,
which would otherwise let it drain the allowance (within the caps) or learn the caps.
**Not built (options for V4):** payment held in escrow until the owner confirms delivery (a second transaction,
public timing); an encrypted floor below which a quote counts as absent; seller bonds.

## Risks and open points

1. **Second pricing with k ≥ 2 reveals max(p2, 1 unit)** to the funded owner and, with a supported token,
   the paid winner. At the floor, the winner's own quote or public tie order can identify p2 (see "Who learns
   what"). First pricing uses the winner's own quote and gives sellers the usual incentive to shade bids.
2. **Second pricing refuses when max(p1, 1) <= cap < max(p2, 1)**, where first pricing can pay if the other
   payment conditions hold. With the tripwire on, that refusal locks the rest of the period for **every**
   payment of the allowance. So the RFQ must have its own dedicated allowance (as designed), and the owner
   should size the per-payment cap above the expected p2.
3. **Cap probing by sellers** stays possible. A seller that bids 0 and comes first among the sellers that quoted
   knows it won. With a supported token, its payout tells it whether the escrow was funded, which can give a
   comparison against the caps when the other payment conditions are satisfied. This is the same issue as merchant
   probing in Stipend; it is limited by how often the operator opens RFQs, by `maxPaymentsPerPeriod` and by the
   tripwire. The operator gets no on-chain signal except `OrderReleased`, which the owner emits when freeing an order
   after a refusal; it also learns paid or refused from the delivery itself (see "Who learns what"), so it can probe
   too if it consumes the service.
4. **Payment before delivery.** The escrow forwards in the same transaction. Recourse for a non-delivery is off chain
   (see Sabotage).
5. **Metadata.** Who was invited and who quoted is public, so anyone can say "one of these 2 or 3 won". With k = 1
   the public knows exactly who won.
6. **Token trust.** The token can see `received` and the payouts (token handles) if it is upgraded or gets
   observers. It cannot see quotes.
7. **HCU allowlist.** It is off today (checked by the live script). If Zama turns it on, the RFQ contract must be
   admitted as well as Stipend.
8. **One allowance per RFQ contract.** The owner can call `bindAllowance` again (for example after a revoke).
   `settle` can run only once per RFQ (its status becomes `Settled`), and its invoice id `keccak256(rfq, rfqId)` is
   unique.
9. Not audited. The live RFQ contract is not verified on BscScan. Seller count is capped at 3; going higher needs a
   general sorting network and new HCU measurements.

## Estimate to productionize (engineer-days)

| Work | Days |
|---|---|
| Contract hardening (decide on a floor and hold-back, security review fixes, deploy and verify, deployment record) | 3 to 4 |
| SDK: `rfq` module (open, quote, settle, status, per-role decryption helpers, ABI generation, unit tests) | 2 |
| MCP `stipend_rfq` tool (open, status, settle with the operator key; never returns quotes; tests) | 1.5 to 2 |
| "Procurement Lab" web page (owner setup, seller quote UI, settlement, per-role views, the inference table live) | 3 to 4 |
| Docs (README, threat model, architecture, demo script) | 1 |
| Live end-to-end and review round | 1.5 to 2 |
| **Total** | **12 to 15** |

## Reproduce

```sh
cd contracts && forge soldeer install && forge build
FOUNDRY_PROFILE=unit forge test                                                           # 199 tests, no RPC
BNB_SMART_CHAIN_TESTNET_RPC_URL=... forge test --match-contract StipendRFQForkTest -vv   # prints HCU and gas (BENCH| rows)
cd ../scripts && pnpm test                                 # live-runner safety tests (no network)
node rfq-live.mjs --seller-keys /path/outside/the/repo/seller-keys.json --dry-run   # read-only preflight
node rfq-live.mjs --seller-keys /path/outside/the/repo/seller-keys.json   # spends a little tBNB
```

The live runner (hardening phase 4) signs each transaction locally and journals its hash before broadcasting it
(`scripts/results/journal/`, git-ignored). A retry re-sends the same signed bytes. A new nonce is used only when
another transaction took the old one: either no broadcast of our bytes was lost (each got a definite answer), or the
transaction found on chain at that account and nonce is not ours; a lagging RPC read is never taken as "not ours".
Without that proof, or when a receipt does not arrive, the run stops (`TransactionOutcomeUnknown`) instead of
re-sending: re-run with `--journal <file>` to resume without a duplicate deployment, funding, allowance or
`openRfq`. A journal whose run already ran its cleanup cannot be resumed; an incomplete cleanup is finished with
`--journal <file> --cleanup-only`, which revokes only what that run granted. Results go
to a new `scripts/results/rfq-live-<timestamp>.json` (the archived `rfq-live.json` is never overwritten), with
sanitized errors and no keys or RPC URL. A token operator grant that existed before the run is used and left alone;
one the run makes, and the run's allowance, are revoked at the end (`--keep-permissions` keeps them).
