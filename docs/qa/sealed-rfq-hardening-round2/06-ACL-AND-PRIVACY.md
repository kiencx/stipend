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

## 2. Price floor (R2-L02)

`settle` pays `max(ranked, 1)`. Consequences, all tested (`StipendRFQEconomics.t.sol`, `test_R2L02_*`):

- First price, winning quote 0 → paid 1; quote 1 → paid 1; quote 2 → paid 2; quote 3e6 → paid 3e6.
- Second price, k = 2 and k = 3: a rival (second-lowest) quote of 0 or of 1 both give a payout of 1; 2 → 2; larger →
  that value.
- So **a payout or `received` of exactly 1 unit does not determine the original quote** (0 or 1). Above 1 unit the
  value equals the ranked price.
- `received == 0` always means "refused" (cap, period, payment limit, tripwire, owner balance), never "paid 0".

## 3. Who learns what

| Party | Can decrypt (ACL) | Learns by inference or public data | Does not learn |
|---|---|---|---|
| Winning seller, second price | its quote, its payout = max(p2, 1) | it won; p2 **exactly only when the payout is > 1 unit**; with k = 2 that is the single rival's quote and the rival is public; with k = 3 one rival's quote, not which | the third quote; at the floor, p2 = 0 vs 1 |
| Winning seller, first price | its quote, its payout | it won; every other quote is at least its own | any other quote |
| Seller with payout 0 | its quote, its payout | "not paid" (lost, refused, short balance, tripwire, or a faulty token's 0 forward), causes not distinguishable | whether it won |
| Owner | winner flags, `received`, Stipend caps, spending, tripwire | who won; the **floored ranked price** when paid (exact original quote only above 1 unit); nothing about quotes when refused | p1 under second price; the third quote (k = 3); whether the seller actually received the money (section 5) |
| Stipend viewer, **current** at settlement | `received`, caps, spending, tripwire (granted by Stipend) | the floored ranked price per settlement | who won (k >= 2), other quotes |
| Stipend viewer, **former** | everything granted before removal (permanent), including the current caps until the owner rotates them | as above, for the past | receipts and rotated caps after removal |
| Operator (AI agent key), MCP | nothing from the RFQ; nothing from Stipend unless it is (or was) a viewer | all public metadata, including `OrderReleased`; off chain, whether the service arrived (paid vs refused); can probe caps over repeated RFQs | quotes, winner (k >= 2), amounts (on chain) |
| Public | nothing | sellers, deadlines, pricing mode, `specHash`, who quoted and when, one `Payment` and one transfer per quoting seller per settlement, `OrderReleased(orderRef, rfqId)`; **k = 1: the winner** | quotes, winner (k >= 2), amounts |
| Token contract (and its upgrader) | `received`, payouts, balances | amounts and recipients if it is upgraded to reveal them | quotes, flags |

**Claims removed or qualified in round 2:**

| Round 1 claim | Now |
|---|---|
| "The operator learns nothing on chain" | It gets no ACL grant from the RFQ. It sees public metadata like anyone, including `OrderReleased`, an owner hint of a refusal; a former viewer keeps old grants |
| "The winner learns the rival's exact quote" (k = 2, second price) | Exact only above the 1-unit floor |
| "The owner learns the paid price, which is a quote" | The floored ranked price; exact original quote only above 1 unit; nothing when refused |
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
