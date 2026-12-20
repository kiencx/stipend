# Sealed RFQ: payment and economic design (hardening phase 3)

> **Round 2 sync (20 Dec 2026).** Claims about the price floor, `received` and `releaseOrder` were corrected in place
> (findings R2-L02, R2-L03, R2-M03). The full round 2 record is in `docs/qa/sealed-rfq-hardening-round2/`.

Contract: `contracts/src/StipendRFQ.sol`. Tests: `contracts/test/unit/StipendRFQEconomics.t.sol`. The spike-era suites
run under a permissive policy set in `StipendRFQTestBase.sol`; this suite resets the defaults.

## 1. Pricing: first price by default, second price as an advanced opt-in

| | First price (default) | Second price (advanced) |
|---|---|---|
| Price when funded and paid | max(p1, 1), the floored winning bid | max(p2, 1), the floored second-lowest bid for k ≥ 2. With k = 1, max(p1, 1). |
| Rival quote information from payout | the payout is based on the seller's own bid | with k ≥ 2, the floored p2. The winner's bid and tie priority can identify p2 even at the floor (§3). |
| Funded receipt visible to the owner and current viewers | the floored winning bid | the floored p2 for k ≥ 2, or the floored sole quote for k = 1. The owner also knows the winner (§3). |
| Cap refusal when max(p1, 1) <= cap < max(p2, 1), k ≥ 2 | payment can proceed if the other conditions are met | refused. With the tripwire on, this locks the period. |
| HCU per settlement, 3 sellers (fork, see `HCU-GAS-BENCHMARK.md`) | lower | about +0.44M |
| Incentive | Sellers shade their bids (usual first-price auction) | Truthful bidding is dominant |

Decision:
- **Numeric enum values are unchanged** (`SecondPrice = 0`, `FirstPrice = 1`). Clients must pass `FirstPrice`
  explicitly; documentation and the planned MCP tool and SDK use it by default.
- **The operator (the AI agent) may only open first-price RFQs** unless the owner sets
  `setPolicy(minQuotes, operatorMaySecondPrice = true)`. The owner can always open and settle second-price RFQs;
  without the opt-in the operator can neither open nor settle one (see §2, last points).
  - Rationale: an operator that passes `0` by mistake is refused instead of silently getting Vickrey.
  - A prompt-injected agent cannot pick the mode that reveals more and refuses more often.
- Second price is kept, to show encrypted order statistics (`p2 = max(min(q0,q1), min(max(q0,q1),q2))` under FHE).

## 2. Quorum

- Owner policy `minQuotes`: 2 by default, range 1..3. Value 1 enables single-seller fallback, which reveals who won
  to everyone, because only that seller has a payout.
- Only the owner can change it. An RFQ records the quorum in force when it opens. `settle` requires
  `max(quorum at open, quorum now)`:
  - if the owner tightens the quorum, the new value applies to RFQs already open;
  - if the owner relaxes it, the RFQs opened before keep the old value. The operator can never lower it.
- `openRfq` refuses fewer invited sellers than the quorum (`QuorumUnreachable`).
- The quorum counts **submissions**. A replaced quote counts once. A silent seller does not count.
- Liveness: when the number of invited sellers equals the quorum, any one silent seller blocks the settlement. Invite
  more sellers than the quorum when possible.
- The pricing permission is also checked at settlement, on the caller and not on who opened the RFQ. Under the
  default policy (`operatorMaySecondPrice = false`) the operator cannot settle **any** second-price RFQ, including one
  the owner opened: the owner settles (or cancels) it. If the owner withdraws `operatorMaySecondPrice`, the operator
  can no longer settle the second-price RFQs it opened before, for the same reason.
- A cover bid cannot be detected under any design: a colluding seller can submit a high or a zero quote just to
  reach the quorum.

| Case | Result | Test |
|---|---|---|
| Zero quotes | `NoQuotes` | `test_quorum_zeroQuotes` |
| One quote, default policy | `QuorumNotMet(id, 1, 2)`, nothing paid | `test_quorum_oneQuoteRefusedByDefault_silentSellersDoNotCount` |
| One quote, owner set 1 before opening | settles at the sole quote floored at 1 unit under either mode | `test_quorum_singleSellerFallbackIsAnOwnerOptIn`, `test_R3L02_priceFloor_secondPrice_singleQuoteUsesSoleQuote` |
| Two or three quotes | settles | `test_quorum_twoAndThreeQuotesSettle` |
| Silent seller | no payout handle, does not count | `test_quorum_oneQuoteRefusedByDefault_*`, `test_twoOfThreeQuoted_*` |
| Replaced quote | counts once | same, and `test_M03_quoteHandleCannotBeReused` |
| Expired RFQ (`settleBy`) | `SettlementExpired`; only cancel remains | `test_quorum_expiredRfqCannotSettle`, `test_H02_settleBy` |

## 3. Zero-price policy

Problem in the spike: an encrypted quote of 0 could win. The winner was then "paid" 0. Its payout, `received`, and a
refusal all looked the same, so a winner flag with `received == 0` was ambiguous.

Policy: **every settlement pays `max(price, MIN_PRICE)` with `MIN_PRICE = 1` base unit** (0.000001 cUSDC). It is one
scalar `FHE.max` on the price, with no branch on an encrypted value.

Consequences:
- A paid winner is always paid at least 1 unit, so **`received == 0` means the payment was refused** (never "paid 0").
  `received > 0` means **the escrow was funded**. With a supported token (it moves exactly the requested amount or
  reverts) the winner's payout then equals `received`; a faulty token can forward less, even an encrypted 0, leaving
  a residue only the owner can recover (§5, R2-L03). So **only the seller's own payout > 0 proves that seller was
  paid**. A payout of 0 means "lost, refused, or not forwarded", and it never authorizes delivery.
- The floored amount alone identifies the ranked price above 1 unit and allows 0 or 1 at the floor. In second
  price with k ≥ 2, a paid winner that bid 1 knows p2 = 1. If the last quoting seller in the public seller order
  won, each rival bid strictly more, so at the floor the paid winner and the funded owner know p2 = 1 and p1 = 0.
  The owner identifies the winner using the flags. When the winner bid 0 and another submitter comes later,
  both p2 values can produce the same winner and amount. For first price or k = 1, a receipt of 1 still leaves
  the winning or sole quote at 0 or 1. [Price-floor cases and tests](../sealed-rfq-hardening-round2/06-ACL-AND-PRIVACY.md#2-price-floor-and-winner-inference-r2-l02-r3-l02)
- A seller that quotes 0 is making a binding offer at 1 unit.
- With a per-payment cap of 0 (the owner blocks payments), even 1 unit is refused (`test_zeroPrice_capZeroRefusesEvenOneUnit`).
- The price stays encrypted. HCU and depth are the same for a zero and a non-zero price, paid or refused
  (`test_zeroPrice_hcuIndependentOfTheValue`). The outcome inference above applies to parties that can decrypt
  the payout or receipt.
- Side effect: for k = 1 the price handed to Stipend is now a fresh handle, not the stored quote (resolves L-01; tested).
- Cost: one scalar max, measured in `HCU-GAS-BENCHMARK.md`.

**Delivery rule** (for sellers, owner, MCP and UI): a seller delivers **only when its own decrypted payout is > 0**.
The owner's view (the winner flag and `received` > 0) proves the auction result and that the escrow was funded, not
that the seller was paid; the owner expects delivery from the seller that confirmed its payout. The winner flag alone
never means "paid".

## 4. Duplicate business orders

`openRfq(..., orderRef)` takes an optional `bytes32` idempotency key, for example a hash of the client's order id.
`specHash` stays non-unique, because the same service can be bought many times.

| Situation | Behaviour |
|---|---|
| Accidental duplicate (same `orderRef` while its RFQ is open or settled) | `DuplicateOrder(orderRef, rfqId)` |
| Intentional repeat purchase | Distinct `orderRef`, or `0` (no key) |
| Cancelled RFQ | The cancel frees the key; re-quote with the same key |
| Re-quote after a revoked seller, a re-bind or an expired `settleBy` | Cancel, which frees the key, then re-open |
| Failed settlement (Stipend reverted: paused, payment limit, ...) | The RFQ stays open and keeps the key. Retry the settle, or cancel. |
| Settlement refused by a cap (paid 0) | The key stays held. **Only the owner** can `releaseOrder(orderRef, expectedRfqId)`, only for a settled RFQ, and only naming the RFQ that holds the key now, so a stale release can never free a newer RFQ's key (`StaleOrderRelease`, R2-M03). The id passed is the one whose `received` the owner decrypted, fixed at decision time, never re-read from `rfqOfOrder` when sending or retrying. The contract does not check that the payment was refused: the owner decrypts `received` first. The owner can decrypt `received`; on chain the operator cannot tell paid from refused, except that `OrderReleased` is a public hint that the owner saw a refusal. An open RFQ frees its key only through `cancel`. |

Scope and limits of `orderRef`:
- It protects an **honest client against accidental duplicates**, for example a retried MCP call or a double click.
- It does **not** bind a compromised operator, which can always choose another key or 0 and buy again. Against that
  operator the bounds are Stipend's caps, `maxPaymentsPerPeriod` and the tripwire.
- The MCP tool should always pass an `orderRef`. The contract does not force it, so the owner keeps the zero-key path
  for repeat purchases.

## 5. Escrow safety

| Check | Status | Test |
|---|---|---|
| `Stipend.pay` called once per settlement | yes | `test_escrow_onePaymentSumOfForwardsAndNoDoubleSettle` (`expectCall` count 1) |
| Same RFQ cannot settle twice | `status = Settled` before any external call. Unique invoice id per RFQ. `nonReentrant`. | same test, `test_rules_settle` |
| Reentrancy | Every value-moving entry point is `onlyOwner` or `onlyOwnerOrOperator`, and `nonReentrant` (one shared lock). The token is never the owner or operator. ERC-7984 `confidentialTransfer` calls no receiver hook. | Role layer: `test_escrow_reentryFromTheTokenIsRefused`. Lock layer: `test_escrow_reentryThroughTheOperatorHitsTheLock` (an operator contract called back by the token gets `Reentrancy()`, and the lock is released afterwards). |
| Sum of requested forwards = `received` (sum of actual payouts = `received` with a supported token; a faulty token leaves an owner-recoverable residue, round 2) | one-hot flags | the test above, the fuzz, the invariant suite (phase 6) |
| Escrow balance before = after | yes, with a supported token (round 2: not with a token that under-forwards) | `_assertOutcome` ("escrow keeps nothing") |
| Pre-funded escrow | untouched by settlements | `test_escrow_aPrefundedEscrowStillForwardsOnlyWhatThisRfqReceived`, `test_escrow_strayDepositRecoveredByTheOwnerOnly` |
| Token returning an encrypted 0 on a forward | The seller gets 0. The money stays in escrow (never more out than in) and the owner can recover it. The owner still sees the flag and `received` > 0: not a proof of payment. | `test_escrow_forwardMovingZero_staysRecoverable`, `test_R2L03_ownerViewIsNotProofThatTheSellerWasPaid` |
| Failed external transfer (revert) | The whole settlement reverts: no Stipend payment, invoice unused, RFQ open | `test_escrow_forwardRevert_isAtomic` |
| Unexpected direct deposits (L-04) | `recoverStrayBalance()`: owner only, recipient fixed to the owner, moves the whole escrow balance | `test_escrow_strayDepositRecoveredByTheOwnerOnly` |

Why the L-04 recovery does not weaken the escrow invariants:
- A settlement is atomic: it pays in and forwards out in one transaction, and the forwards sum to `received`.
- So between transactions nothing in the escrow belongs to any RFQ. Only unsolicited deposits, or a faulty token's
  leftovers, can be there.
- A faulty token's leftover was owed to a winner whose payout came out as 0. By the delivery rule that winner did not
  deliver, and the money came from the owner, so returning it to the owner is correct.
- After the escrow's first settlement its balance handle exists. A recovery with nothing stray then moves an
  encrypted 0. `NothingToRecover` fires only before any activity.
- The recipient is fixed to the owner, not chosen by the caller. A stranger's mistaken deposit is returned off chain
  by the owner if it wants to.
- No operator path and no arbitrary withdrawal exist.

**Delivery is not guaranteed by the settlement.** The escrow forwards in the same transaction, before any delivery.
Recourse for non-delivery is off chain: the owner's vetting of sellers, revocation, reputation. Holding the payment
until the owner confirms delivery is a V4 option (`V4-INTEGRATION-PLAN.md`).
