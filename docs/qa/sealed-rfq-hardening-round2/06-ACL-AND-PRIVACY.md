# Round 2: ACL, privacy and payment semantics (R2-L01, R2-L02, R2-L03)

This document states what the code does after round 2. The round 1 documents (`docs/qa/sealed-rfq-hardening/`
`ACL-MATRIX.md`, `SECURITY-MODEL.md`, `ECONOMIC-DESIGN.md`, `FINAL-HANDOFF.md`, `V4-INTEGRATION-PLAN.md`) and
`docs/sealed-rfq-spike.md` were corrected in place and carry a "Round 2 sync" banner. `REVIEW-FINDINGS.md` and
`INDEPENDENT-REVIEW.md` of round 1 are history and unchanged; where they disagree with this document, this document
wins (for example, round 1 `REVIEW-FINDINGS.md` line 30 on the price floor is superseded by section 2 below).

## 1. Vocabulary

| Term | Meaning in this contract |
|---|---|
| **Original quote** | the seller's encrypted `q_i` |
| **Ranked price** | p1 (first price) or p2 (second price), computed under FHE; never granted to anyone |
| **Floored settlement price** | `price = FHE.max(ranked, MIN_PRICE)`, `MIN_PRICE = 1` base unit (0.000001 cUSDC); a fresh handle, Stipend gets transient access only |
| **Approved amount** | what Stipend's encrypted caps, period, tripwire and the owner's balance let through: `price` or 0 |
| **Escrow received** | `received`: the token's receipt of the Stipend payment into the RFQ contract |
| **Actual seller payout** | the token's receipt of `confidentialTransfer(seller, select(isWinner_i, received, 0))` |
| **Persistent ACL** | `FHE.allow`: permanent; removing a viewer or revoking an allowance does not undo it |
| **Transient ACL** | `FHE.allowTransient`: until the end of the transaction |
| **Public metadata** | events, calldata, storage readable by anyone |
| **Inference** | what a party deduces from values it can decrypt plus public data |
| **Historical viewer permissions** | grants a former Stipend viewer received while it was a viewer |
| **Off-chain side channels** | delivery or non-delivery of the service, timing, communication |

## 2. Price floor and winner inference (R2-L02, R3-L02)

`settle` requests `max(ranked, 1)` into escrow. With a supported token, a positive `received` and the
winner's payout both equal that floored price. The amount alone identifies the ranked price above 1 unit.
An amount of exactly 1 unit leaves two possibilities, 0 and 1.

For second price with k ≥ 2, ties go to the earliest quoting seller in the public seller list. Every rival
quotes at least as much as the winner, and each earlier rival quotes strictly more. At the 1-unit floor:

| What the observer knows | What follows |
|---|---|
| Paid winner knows its own quote was 1 | p2 = 1. A rival at p2 tied the winner and must come later in the list. |
| Paid winner or funded owner sees that the winner came last among the sellers that quoted | p2 = 1 and the winning quote was 0. Every rival quoted strictly more than the winner. The owner uses the flags, `received` and public seller order. |
| Paid winner quoted 0 and another quoting seller comes later | Both p2 = 0 and p2 = 1 are possible. For example, with seller 0 winning, bids (0, 0) and (0, 1) give the same payout and owner receipt. |
| Funded owner sees that another quoting seller comes after the winner | Both p2 values are possible from the receipt, flags and order. An ordinary viewer lacks the flags, so its receipt and the public order also leave both possibilities open. |

With k = 2, knowing the winner identifies the sole rival from the public list of submitters. With k = 3
the amount alone generally leaves the rival at p2 unidentified. A winning quote of 1 identifies that rival
when exactly one quoting seller comes later. First price and the k = 1 fallback instead floor the winning
or sole quote. The seller already knows its own quote, and the owner's receipt of exactly 1 still allows
either original value. For k = 1 under either enum value, there is no p2 and the public knows the sole
submitter won.

`StipendRFQEconomics.t.sol` covers the shared amount for quotes 0 and 1, exact prices above 1, the winning
quote of 1, the last quoting seller winning, and the single-quote fallback (`test_R2L02_*`, `test_R3L02_*`).
A completed settlement with `received == 0` funded nothing. A payment-limit error reverts settlement and
leaves no new receipt.

## 3. Who learns what

| Party | Can decrypt (ACL) | Learns by inference or public data | Does not learn |
|---|---|---|---|
| Winning seller, paid, second price, k ≥ 2 | its quote, its payout | it won and learns the floored p2 with a supported token. Its own quote and public tie order can pin down p2 at the floor (section 2). | rivals' other exact quotes in general |
| Winning seller, paid, first price or k = 1 | its quote, its payout | it won. Earlier rivals quoted strictly more and later rivals quoted at least as much. | payout gives no additional rivals' quote values |
| Seller with payout 0 | its quote, its payout | it was unpaid. It can sometimes establish it won from its own quote and public tie priority, for example if it bid 0 and was the first quoting seller. | payout alone gives neither the winner nor the cause of nonpayment |
| Owner | winner flags, `received`, Stipend caps, spending, tripwire | who won and the funded amount. In second price with k ≥ 2, a receipt at the floor and the last quoting seller winning identify p2 = 1 and p1 = 0. Winner flags imply ranking inequalities even when the escrow was unfunded. | whether the seller actually received the money (section 5); exact quotes beyond what those observations imply |
| Stipend viewer, **current** at settlement | `received`, caps, spending, tripwire (granted by Stipend) | the floored ranked price when funded, with amount-only ambiguity at the floor | who won (k >= 2), other quotes |
| Stipend viewer, **former** | everything granted before removal (permanent), including the current caps until the owner rotates them | as above, for the past | receipts and rotated caps after removal |
| Operator (AI agent key), MCP | nothing from the RFQ; nothing from Stipend unless it is (or was) a viewer | all public metadata, including `OrderReleased`; off chain, whether the service arrived (paid vs refused); can probe caps over repeated RFQs | quotes, winner (k >= 2), amounts (on chain) |
| Public | nothing | sellers, deadlines, pricing mode, `specHash`, who quoted and when, one `Payment` and one transfer per quoting seller per settlement, `OrderReleased(orderRef, rfqId)`; **k = 1: the winner** | quotes, winner (k >= 2), amounts |
| Token contract (and its upgrader) | `received`, payouts, balances | amounts and recipients if it is upgraded to reveal them | quotes, flags |

**Current reading of the earlier privacy claims**

| Round 1 claim | Now |
|---|---|
| "The operator learns nothing on chain" | It gets no ACL grant from the RFQ. It sees public metadata like anyone, including `OrderReleased`, an owner hint of a refusal; a former viewer keeps old grants |
| "The winner learns the rival's exact quote" (k = 2, second price) | Exact above the floor. At the floor, the winner's own quote or tie position may make it exact (section 2). |
| "The owner learns the paid price, which is a quote" | The receipt gives the floored ranked price when funded. In second price, the winner flags and order can also resolve the floor (section 2). |
| "`received > 0` exactly when paid" | `received > 0` means **escrow funded**; only the seller's own payout > 0 proves payment |
| "Gas is the same in the measured cases" | True only of those fork cases. Gas is not a privacy guarantee: it varies with public conditions (viewers, tripwire, first-time recipients, period rollover). HCU is outcome-independent (tested) |
| "Removing a viewer revokes" (implied) | Removal revokes nothing already granted; grants are permanent |
| "Open and settle refuse while a quoting seller is a current viewer" | Settle now checks **every invited seller** (section 4) |

## 4. Role overlap at settlement (R2-L01)

Before round 2, `_validateSettle` checked the operator and only the sellers **that quoted** against
`stipend.getViewers(allowanceId)`. `openRfq` checks all invited sellers. A seller invited but silent, made a viewer
by the owner after open, was therefore granted `received` (the paid price) at settlement by Stipend's viewer grant.

**Change** (`contracts/src/StipendRFQ.sol`, `_validateSettle`): the viewer check now covers the operator and every
invited seller (`r.sellers[i]`, quoting or silent). Seller authorization (`_checkSeller`) is still checked for
quoting sellers only.

- Reproduced first: `test_R2L01_silentSellerMadeViewerAfterOpen_blocksSettle` failed on the old code ("next call did
  not revert as expected"), passes after the fix (also confirmed independently by the Phase 3 reviewer).
- **No new ACL grant.** No FHE operation added: HCU and depth are unchanged (`08-HCU-GAS-BENCHMARK.md`).
- **Liveness.** `Stipend.addViewer` is owner-only, so no seller (silent or not) can cause the refusal. Only the owner
  can create the overlap, and the owner clears it with `removeViewer`. If `settleBy` passes first, the RFQ can only
  be cancelled (no payment happened). There is no seller-induced denial of service.
- **Former viewers** are not detectable on chain (Stipend has no viewer history), so a former viewer may be invited
  or be the operator; it keeps only its old grants (`test_R2L01_formerViewerSeller_keepsOldGrantsOnly`).
- Error ordering changed: when a quoting seller is unauthorized and the operator is a viewer, `settle` now reverts
  `SellerNotAuthorized` instead of `RoleOverlap`. Both refuse; no test depends on the order.

## 5. Escrow funded is not seller paid (R2-L03)

Three distinct facts:

1. **Auction winner:** the winner flag (owner, RFQ context). A ranking result, not a payment.
2. **Escrow funded:** `received > 0` (owner, current viewers).
3. **Seller paid:** the seller's own decrypted payout > 0 (only that seller, the RFQ and the token can decrypt it).

**Supported token assumption:** `confidentialTransfer` moves exactly the requested amount whenever the sender's
balance covers it, or reverts. The escrow always holds what it forwards (it was just paid `received`), so with
cUSDCMock (an ERC-7984 token, which moves the amount when the balance covers it) the forward moves exactly
`received`. Under it, 2 ⇒ 3 for the winner and the escrow ends each
settlement with the balance it started with.

**Faulty token behaviour, tested:**

| Case | Outcome | Test |
|---|---|---|
| Forward returns an encrypted 0 (moves nothing) | flag true, `received` = 5e6, winner payout 0, 5e6 left in escrow; the operator cannot recover it; the owner can (`recoverStrayBalance`, to the owner only) | `test_R2L03_ownerViewIsNotProofThatTheSellerWasPaid`, `test_escrow_forwardMovingZero_staysRecoverable` |
| Forward reverts | the whole `settle` reverts: no payment, no winner flags, no receipts; the RFQ stays open | `test_R2L03_revertingForward_noWinnerNoFundingNoPayment` |

Rules:

- A seller delivers only when **its own** decrypted payout is > 0.
- The owner (and any owner UI) must present `received > 0` as "escrow funded", never as proof that the seller was
  paid, outside the supported-token assumption. Delivery is owed by the seller that confirmed its payout.
- Payment happens before delivery, in the same transaction as the ranking. Off-chain fulfilment is not guaranteed.
- A residue left by a faulty token is recoverable only by the owner, only to the owner (no arbitrary withdrawal).

## 6. `releaseOrder` and `OrderReleased` (R2-M03 docs)

- New signature: `releaseOrder(bytes32 orderRef, uint256 expectedRfqId)`, owner only. It frees the reference only if
  `rfqOfOrder[orderRef] == expectedRfqId`, the RFQ records that reference, and it is `Settled`. A stale id reverts
  `StaleOrderRelease(orderRef, heldBy, expectedRfqId)`; a second release reverts `OrderNotHeld`.
- `expectedRfqId` must be the id of the RFQ whose `received` the owner decrypted as 0, fixed when the decision is
  made. A client must never re-read it from `rfqOfOrder(orderRef)` when sending or retrying the release: the current
  holder always passes the check, which would bring the stale-release bug back.
- The contract **does not verify that the settlement was refused**: the amount is encrypted and no plaintext outcome
  is published. The owner must decrypt `received` for that RFQ first.
- `OrderReleased(orderRef, rfqId)` is public. Because an owner normally releases only refused orders, the event is a
  **public hint** that the owner considered that settlement refused. This is a known, documented channel, not a
  new plaintext outcome; an owner who wants to avoid it can use a new `orderRef` instead of releasing.

## 7. Invariants, restated

| Invariant | Holds |
|---|---|
| Requested forwards sum to `received` (one-hot flags) | always |
| Actual payouts sum to `received`; escrow balance unchanged across a settlement | with a supported token |
| Escrow never pays out more than it received for an RFQ | the requested forwards: always; actual movement: unless a faulty token moves more than it is asked (not a supported token) |
| Residue | only from unsolicited deposits or a faulty token; owner-only recovery |
| No persistent grant of a quote, p1, p2 or the price to anyone | always (tested, `StipendRFQAcl.t.sol`) |
| No current viewer among operator and invited sellers at open and at settle | always (R2-L01) |
