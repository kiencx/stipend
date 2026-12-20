# Sealed RFQ: plan for integration into Stipend V4

> **Round 2 sync (20 Dec 2026).** `releaseOrder`, the owner's payment view and the delivery rule were corrected in
> place (R2-M03, R2-L03). See `docs/qa/sealed-rfq-hardening-round2/`.

This is a plan only. Nothing here is implemented in the spike. It assumes the hardened contract on
`spike/sealed-rfq` (`contracts/src/StipendRFQ.sol`) passes a live validation on chain 97 first (see
`FINAL-HANDOFF.md`, owner actions). Stipend v3 stays deployed and unchanged: the RFQ contract is the agent of one
Stipend allowance and the escrow of its settlements.

## 0. Preconditions

1. **Live validation.** One hardened run of `scripts/rfq-live.mjs` on chain 97, with the new bytecode, M-02 refusal
   verdicts and the M-04 journal. Archive the result next to the 19 Dec 2026 run; do not overwrite that run.
2. **Decide the production defaults.** The recommended defaults:
   - first price;
   - quorum 2;
   - `operatorMaySecondPrice = false`;
   - at most 3 sellers;
   - `settleBy` = deadline + 1 hour for demos, up to 7 days in general.
3. **Verify the contract on BscScan** (the spike instance is unverified), and record the address in
   `contracts/deployments/97.json` under a new `rfq` key. The existing keys stay as they are.

## 1. AI agent MCP tools

The operator key belongs to the MCP server; the owner's key never does.

| Tool | Contract call | Guard rails in the tool |
|---|---|---|
| `rfq_open` | `openRfq(sellers, deadline, settleBy, FirstPrice, specHash, orderRef)` | Pricing is `FirstPrice` unless the user explicitly asks for second price. `orderRef = keccak(order id)` by default, so a retried prompt cannot buy twice. Sellers come only from the owner's approved list. |
| `rfq_status` | `getRfq`, `getRfqBinding`, `getRfqPolicy`, `isSellerAuthorized` | Read only. Shows the quote count, who quoted (public), the deadline and `settleBy`, and whether it can settle. |
| `rfq_settle` | `settle(rfqId)` | Only after the deadline and while the quorum is met. It reports the public outcome (settled, `Payment` event) and states that the amount is encrypted. |
| `rfq_cancel` | `cancel(rfqId)` | It explains that a cancel frees the `orderRef`. |

Rules for every tool:
- **Transactions.** Every transaction goes through the `sendSafely` pattern (journal plus no nonce rebuild without proof).
- **Encrypted values.** The tools never ask for or show decrypted quotes or amounts: the operator has no ACL on them (`ACL-MATRIX.md`), and the tools must say so instead of guessing.
- **Prompt injection.** The owner's policy (`setPolicy`) and Stipend's caps bound what an injected prompt can do. The tool descriptions should state those limits.

## 2. Buyer (owner) dashboard

The dashboard runs on the existing web app (`apps/web`), with a new route `/rfq`.

- **Setup.** Bind the allowance, approve and revoke sellers, and set the policy:
  - The UI shows the seller epoch: "revoking cancels this seller's open quotes for good".
  - Role checks run in the browser before a transaction: the operator is not a seller, and neither the operator nor
    any invited seller is a current viewer (the contract enforces the same at open and at settle). The UI also warns
    that a former viewer keeps its old grants and cannot be detected.
- **Live list of RFQs.** One row per RFQ:
  - status, pricing, deadline and `settleBy`, quote count;
  - who quoted (public);
  - a binding badge (current or replaced).
- **Owner-only decryption** (section 6): `received`, the winner flags, and Stipend's spending and tripwire.
- **Recovery.**
  - `releaseOrder(orderRef, expectedRfqId)` after a refused settlement. `expectedRfqId` is the id of the RFQ
    whose `received` the owner decrypted as 0, **fixed when that decision is made** and stored with it. Never re-read
    it from `rfqOfOrder(orderRef)` when sending or retrying the release: a holder read at send time always matches,
    so a delayed release would free a newer RFQ's reference again (the R2-M03 bug). The contract refuses a stale id
    (`StaleOrderRelease`). Decrypt `received` first: the contract
    does not check that the payment was refused. Emitting `OrderReleased` is a public hint of a refusal.
  - `recoverStrayBalance` when the escrow balance handle is non-zero between settlements.

## 3. Seller quote submission UI

- A seller page (wallet-connected) lists the RFQs where the seller is invited and still authorized
  (`isSellerAuthorized`).
- The quote is encrypted in the browser with `@zama-fhe/sdk` for (RFQ contract, seller). The UI explains that a
  replacement needs a fresh encryption: the same handle is refused (M-03).
- Before the deadline the seller can replace its quote. After the deadline the UI shows "waiting for settlement".
- The UI never shows other sellers' quotes (the seller has no ACL on them). It also does not claim that losing is
  the only cause of a 0 payout: see section 7.

## 4. Encrypted quote comparison (what to show)

The comparison is visual only; no value is decrypted for display unless the viewer holds the ACL.

- An animation of the one-hot ranking network for k = 2 or 3:
  - comparisons `le(q_i, q_j)`, then the AND/NOT flags, then `select` for the payouts;
  - each node labelled with its FHE operation and its HCU cost (from `HCU-GAS-BENCHMARK.md`).
- The panel should say what is public (who quoted, when, and the pricing mode) and what is not (quotes, the winner
  for k >= 2, amounts).
- For k = 1, the panel should say that the public learns the winner.

## 5. Settlement visualization

- One `settle` transaction, in order:
  1. Rank under FHE.
  2. Apply the price floor.
  3. One `Stipend.pay` into the escrow, checked against the caps, the period and the tripwire.
  4. One `confidentialTransfer` per quoting seller.
- Link the BscScan transaction and its events: `Payment` (allowance to escrow), `ConfidentialTransfer` (per seller),
  `RfqSettled`.
- Show the HCU of the settlement against the 20M per-transaction and 5M depth limits (fork measurements).

## 6. Owner-only decryption

- The owner decrypts:
  - `received` (token context);
  - the winner flags (RFQ context);
  - `spentInPeriod`, `lifetimeSpent` and the tripwire state (Stipend context).
- Use the user-decryption flow already used for Stipend in `apps/web` (keypair plus EIP-712 permit, `MemoryStorage`
  or session storage).
- Note in the UI that a current Stipend viewer also sees `received` and the caps (`ACL-MATRIX.md`, viewer row).
- Show three separate states, never merged: **auction winner** (the flag), **escrow funded** (`received` > 0) and
  **seller paid** (confirmed only by the seller's own payout > 0). The owner UI must not present `received` > 0 as
  proof that the seller was paid: a faulty token can forward less, leaving an owner-recoverable residue
  (`recoverStrayBalance`). Payment happens before delivery and fulfilment is not guaranteed.
- Show a `received` of 1 unit as the floored ranked price. The amount alone permits an original value of 0 or 1.
  In second price with at least two quotes, the winner flags and public seller order identify p2 = 1 when the
  last quoting seller won. [Price-floor cases](../sealed-rfq-hardening-round2/06-ACL-AND-PRIVACY.md#2-price-floor-and-winner-inference-r2-l02-r3-l02)

## 7. Seller payment confirmation

- **Delivery rule (`SECURITY-MODEL.md`):** a seller delivers only when its decrypted payout is greater than 0. A
  winner flag is not a payment. A 0 payout has several causes and none of them authorizes delivery:
  - the seller lost;
  - a cap refused the payment;
  - the owner's balance was short;
  - the tripwire was locked.
- The seller's page decrypts its payout (token context) after the settlement, and shows "paid X, deliver" or "not
  paid, do not deliver".
- Off-chain delivery itself is out of scope. The page says that settlement does not guarantee delivery.

## 8. On-chain evidence

The project page links the following:
- the RFQ contract;
- the allowance;
- a settlement transaction;
- the ACL reads (`persistAllowed`) that prove the operator has no access;
- the refusal verdicts from the hardened live run (PASS only on `NotEntitledError`, plus the ACL).

It also links the test report (`TEST-REPORT.md`) and the benchmark (`HCU-GAS-BENCHMARK.md`).

## 9. Demo workflow (5 minutes)

1. **Setup.** The owner creates an allowance (agent = RFQ) with the tripwire on, binds it and approves 3 sellers.
2. **Open.** The agent (MCP) opens a first-price RFQ "translate 2,000 words" with an `orderRef`.
3. **Quote.** Three sellers quote from their pages; the public view shows only "3 quotes".
4. **Settle.** The agent settles after the deadline.
   - The winner sees "paid 1.90, deliver".
   - The losers see "not paid".
   - The owner sees the winner flag and that the escrow was funded (`received`); "paid" is the seller's own
     confirmation.
5. **Refusal.** A second RFQ where every quote is above the cap:
   - everyone gets 0;
   - the tripwire locks the period;
   - nothing public distinguishes this outcome from a loss.
6. **Duplicate.** A replay of the agent's prompt is refused (`DuplicateOrder`).

## 10. Hackathon presentation

- **Story:** "An AI agent buys services with a budget it cannot read, from sellers who cannot see each other's prices."
- **Zama-specific points:**
  - encrypted order statistics (the second-price option);
  - one-hot settlement without a plaintext branch;
  - ACL design (`ACL-MATRIX.md`);
  - HCU budget (26-27% of the per-transaction limit at 3 sellers, worst case).
- **Honest limits** (`SECURITY-MODEL.md`, residual risks):
  - inference channels (k = 1, k = 2 under second price);
  - viewer overlap;
  - off-chain delivery trust;
  - 3 sellers at most until a 4 to 5 seller ranking is measured on the real contract.

## Engineering estimate (V4)

| Item | Estimate |
|---|---|
| Live validation + BscScan verification | 0.5 day |
| MCP tools (4) + tests | 1.5 days |
| Owner dashboard `/rfq` | 2 days |
| Seller page | 1.5 days |
| Visualization + evidence page | 1 day |
| Demo script + rehearsal | 0.5 day |
