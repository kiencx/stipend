# Sealed RFQ: payment and economic design (hardening phase 3)

Contract: `contracts/src/StipendRFQ.sol`. Tests: `contracts/test/unit/StipendRFQEconomics.t.sol`. The spike-era suites
run under a permissive policy set in `StipendRFQTestBase.sol`; this suite resets the defaults.

## 1. Pricing: first price by default, second price as an advanced opt-in

| | First price (default) | Second price (advanced) |
|---|---|---|
| Winner is paid | its own quote, p1 | the second-lowest quote, p2 |
| Other quotes revealed to the winner | none | p2. With k = 2, that is the rival's exact quote, and the rival is public. |
| Revealed to the owner and current viewers | the winner's quote | a losing quote |
| Refusal when p1 <= cap < p2 | no (it pays p1) | yes. With the tripwire on, this locks the period. |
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
| One quote, owner set 1 before opening | settles, sole seller paid its quote | `test_quorum_singleSellerFallbackIsAnOwnerOptIn` |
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
- A paid winner always receives at least 1 unit. So **`received > 0` exactly when someone was paid**, and a seller's
  payout is > 0 exactly when it is the paid winner. A payout of 0 means "lost or refused", and it never authorizes
  delivery.
- A seller that quotes 0 is making a binding offer at 1 unit.
- With a per-payment cap of 0 (the owner blocks payments), even 1 unit is refused (`test_zeroPrice_capZeroRefusesEvenOneUnit`).
- No new leak:
  - HCU and depth are the same for a zero and a non-zero price, paid or refused (`test_zeroPrice_hcuIndependentOfTheValue`);
  - the price stays encrypted;
  - the winner learns nothing it did not know (its own quote).
- Side effect: for k = 1 the price handed to Stipend is now a fresh handle, not the stored quote (resolves L-01; tested).
- Cost: one scalar max, measured in `HCU-GAS-BENCHMARK.md`.

**Delivery rule** (for sellers, owner, MCP and UI): deliver, and expect delivery, **only when the decrypted payout (or
`received`) is > 0**. The winner flag alone never means "paid".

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
| Settlement refused by a cap (paid 0) | The key stays held. **Only the owner** can `releaseOrder(orderRef)`, and only for a settled RFQ. The owner can decrypt `received`; the operator cannot tell paid from refused. An open RFQ frees its key only through `cancel`. |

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
| Sum of forwards = `received` | one-hot flags | the test above, the fuzz, the invariant suite (phase 6) |
| Escrow balance before = after | yes | `_assertOutcome` ("escrow keeps nothing") |
| Pre-funded escrow | untouched by settlements | `test_escrow_aPrefundedEscrowStillForwardsOnlyWhatThisRfqReceived`, `test_escrow_strayDepositRecoveredByTheOwnerOnly` |
| Token returning an encrypted 0 on a forward | The seller gets 0. The money stays in escrow (never more out than in) and the owner can recover it. | `test_escrow_forwardMovingZero_staysRecoverable` |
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
