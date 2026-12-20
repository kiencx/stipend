# Sealed RFQ: security model

> **Round 2 sync (20 Dec 2026).** Viewer overlap, privacy and payment claims were corrected in place (findings
> R2-L01, R2-L02, R2-L03). The full round 2 record is in `docs/qa/sealed-rfq-hardening-round2/`
> (`06-ACL-AND-PRIVACY.md`).

Scope: `contracts/src/StipendRFQ.sol` (branch `spike/sealed-rfq`, after hardening), composed with Stipend v3,
which is deployed and unchanged, and the cUSDCMock token. The per-handle ACL is in `ACL-MATRIX.md`. The economic rules
(pricing, quorum, zero price, duplicates, escrow) are in `ECONOMIC-DESIGN.md`.

## Roles and trust

| Role | Can do | Trusted for | Enforced separation |
|---|---|---|---|
| Owner | Deploys the contract and owns the Stipend allowance. Binds the allowance, approves and revokes sellers, sets the operator and the policy. Can open, settle and cancel. | Everything about its own money | It can never be the operator or an approved seller. |
| Operator (the AI agent's key, the MCP server) | Open, settle and cancel RFQs within the owner's policy | Liveness only. Its compromise is bounded by the policy and Stipend's caps. | It is never the owner and never an approved seller. Open and settle refuse while it is a current Stipend viewer. |
| Seller | Quotes in the RFQs it is invited to while its approval epoch is unchanged | Delivery off chain. It is accountable to the owner, who vetted it. | A revoked seller can never quote in, or be paid by, an RFQ opened before the revoke. Any invited seller (quoting or silent) that is a current viewer blocks open and settle (since round 2; before, settle checked only quoting sellers). A former viewer is not detectable. |
| Stipend v3 | Caps, spending, tripwire, receipts | Immutable code | n/a |
| Token (cUSDCMock, upgradeable proxy) | Balances, transfers | Correct transfers. It can see the amounts it holds handles for. | n/a |
| Zama (coprocessors, KMS, relayer) | FHE, ACL and decryption | Confidentiality and correctness | n/a |

## Invariants (and where they are tested)

| # | Invariant | Enforcement | Tests |
|---|---|---|---|
| 1 | Exactly one winner among the sellers that quoted | One-hot ranking network; ties go to the lowest index | `testFuzz_winnerAndPayouts`, invariant suite |
| 2 | A tie goes to the lowest index among the sellers that quoted | `le` for earlier indices, strict `lt` (via `not le`) for later ones | `test_tiesGoToTheLowerIndex` |
| 3 | Total **requested** forwards equal `received`; with a supported token (moves exactly what is asked, or reverts) total forwarded equals `received` and the escrow balance is the same before and after. A faulty token that forwards less leaves a residue in escrow (owner-recoverable only) and never moves more out than in | `select(w_i, received, 0)` with one-hot `w` | `_assertOutcome` ("escrow keeps nothing"), fuzz, invariants |
| 4 | The same RFQ never settles twice | `status = Settled` before any external call; `nonReentrant`; unique invoice id per RFQ | `test_rules_settle`, reentrancy test |
| 5 | No unauthorized allowance migration | Each RFQ stores the allowance id and the binding epoch at open; any `bindAllowance` invalidates it | `test_H02_*` |
| 6 | A revoked seller is never paid | Approval epoch, checked at `submitQuote` and `settle` | `test_H01_*`, `testFuzz_H01_noRevokedSellerIsEverPaid` |
| 7 | The operator gets no decryption right from the RFQ | The RFQ never grants it anything; it can never be a seller; open and settle refuse while it is a current Stipend viewer; a former viewer keeps the caps until they are rotated (residual risk 1) | `StipendRFQAcl.t.sol`, `test_H01_viewerOverlap_operator` |
| 8 | A seller cannot decrypt another seller's quote or payout | Quotes are granted only to their seller; payouts only to their recipient | `test_matrix_quotes`, `test_matrix_payouts` |
| 9 | No accidental permanent ACL grant | The RFQ makes exactly 4 kinds of persistent grant: `allowThis(q)`, `allow(q, seller)`, `allowThis(w)`, `allow(w, owner)`. Everything else is transient. | ACL matrix tests |
| 10 | Stipend v3 caps still apply | The RFQ pays only through `Stipend.pay` as the allowance's agent | cap, tripwire and payment-limit tests |
| 11 | Tripwire behaviour is unchanged | Same | `test_tripwire_*`, fork `test_fork_tripwire` |
| 12 | A refused payment never authorizes delivery | Delivery rule: deliver only when your own decrypted payout is > 0. With the minimum price of 1 unit (phase 3) and a supported token, payout > 0 happens exactly when you are the paid winner (a faulty token can leave the funded winner with 0). The owner's flag and `received` > 0 prove the escrow was funded, not that the seller was paid (R2-L03). | `test_inference_zeroPayoutCauses_*`, zero-price tests |
| 13 | No regression in Stipend | `Stipend.sol` is untouched; its suites run unchanged | Full unit and fork suites |

All 13 are also checked together by the stateful suite `unit/StipendRFQInvariants.t.sol`, invariants I1 to I13 in
the order of this table. It runs 48 random sequences of up to 5 rounds; each round opens, quotes, replaces, revokes
or re-approves a seller, rebinds, cancels, settles, settles twice and rolls the period over. A cleartext reference
model of Stipend checks every settlement attempt, the ones that pay and the ones that revert. Three hand-made
mutants are each killed: ties to the wrong index, a dropped seller-epoch check, and forwarding to every seller.

Round 2 (R2-L01) liveness note: `settle` refuses while the operator or any invited seller is a current viewer. Only
the owner adds viewers (`addViewer` is owner-only), so no seller can cause this refusal; the owner clears it with
`removeViewer`, and if `settleBy` passes first the RFQ can only be cancelled.

## What each party learns

See `docs/sealed-rfq-spike.md`, "Who learns what", for the table. In summary:
- **Public:** the RFQ metadata, who quoted, one Stipend payment and k forwards per settlement. With k = 1, the winner.
- **Paid winner:** its own quote and, with a supported token, the ranked price floored at 1 unit. In second price
  with k ≥ 2, the ranked price is p2. With k = 2, p2 belongs to the single known rival. With k = 3, the amount
  alone does not identify that rival. First price and the k = 1 fallback use the winner's own quote.
- **Owner and current viewers:** what reached the escrow. With a supported token, a positive `received` is the
  ranked price floored at 1 unit. The owner also gets winner flags, which determine who won even if no payment
  reached escrow. The seller confirms payment with its own payout.
- **Inference at the floor in second price (k ≥ 2):** an amount of 1 alone allows p2 = 0 or p2 = 1. The paid winner
  knows p2 = 1 if its own quote was 1. The paid winner and the owner also know p2 = 1 and the winning quote was 0
  if the last quoting seller in public seller order won, because it beat every higher-priority rival strictly.
  If the winner quoted 0 and another quoting seller comes later, both p2 values remain possible. A viewer lacks
  the winner flags and has the amount-only ambiguity. For first price and k = 1, a receipt of 1 still leaves the
  winning quote at 0 or 1. [Price-floor cases and tests](../sealed-rfq-hardening-round2/06-ACL-AND-PRIVACY.md#2-price-floor-and-winner-inference-r2-l02-r3-l02)
- **Operator / MCP:** no ACL grant from the RFQ, and none from Stipend while it is not a viewer (a former viewer keeps
  its old grants). It sees the public metadata like anyone, including `OrderReleased`, an owner hint that a
  settlement was refused. Off chain, the delivery tells it whether the purchase was paid or refused.
  An agent that consumes the service can therefore probe the caps through RFQs, at the rate of one comparison per
  RFQ, bounded by `maxPaymentsPerPeriod` and the tripwire. This is the same channel as with plain Stipend.

No claim of zero leakage is made.

## Residual risks

1. **A former Stipend viewer** keeps the caps it was granted. The RFQ cannot detect this, because Stipend keeps no
   viewer history on chain. Mitigation: after removing a viewer that will act as a seller or the operator, rotate the
   caps with `updateCaps` (tested).
2. **Collusion across addresses** (one person behind an operator and a seller) cannot be detected on chain.
   Mitigation: the owner's vetting of sellers.
3. **Second price with k ≥ 2 reveals max(p2, 1 unit).** The 1-unit floor can still reveal p2 exactly when combined
   with the winner's own quote or public tie order, as described above. First price is the operator default.
   Second price is an owner opt-in.
4. **Payment before delivery.** The escrow forwards in the same transaction. There is no on-chain recourse if the
   seller does not deliver.
5. **The token is trusted.** An upgrade, or observers on the token, would see `received`, the payouts and the escrow
   balance. They would never see the quotes or the flags.
6. **Transient grants.** A transient holder can make persistent grants. Stipend (immutable) never re-grants `price`.
   The token sees `approved` and each `out_i`, whose values it holds anyway.
7. **The HCU allowlist** on chain 97 is off today. If it is turned on, the RFQ contract must be admitted.
8. **Not audited.** The tests use the cleartext FHEVM stack, and the fork tests run the real Stipend and token
   bytecode against it. The hardened bytecode has **not** been run live on chain 97.
9. **Operator latitude within the policy.** A compromised operator can do two things the policy does not stop:
   - Open RFQs with a very short quote window: there is no minimum time between `openRfq` and the deadline.
   - Choose the order of the seller array, and that order is the tie priority (ties go to the lowest index).

   The damage is bounded by the owner's quorum, Stipend's caps and the vetting of sellers. A `MIN_QUOTE_WINDOW` (or an
   owner policy for it) and a canonical seller order are candidates for V4.
