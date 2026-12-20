# Sealed RFQ recovery and privacy review, round 3

Baseline `spike/sealed-rfq` at `0519b8e`. Planning by Astra 6.3, implementation by Sol 6.2.

## Scope

Keep the deployed contracts, pricing, spending rules and transaction plan unchanged. Use fake transactions and local tests. No live wallet, deployment or publication is part of this change.

| Finding | Code and expected behavior | Regression cases |
|---|---|---|
| R3-M01 | In `scripts/lib/live-safety.mjs` and `scripts/rfq-live.mjs`, reconcile rejected hashes before retry. Preserve the operation and only advance its nonce after confirming a different mined transaction consumed the old one. | Receipt, pending hash, pending nonce gap, lagging node, same hash mined, unknown taker, proven foreign taker, read failure |
| R3-M02 | In `scripts/lib/permissions.mjs`, verify the revoke event and current operator state, even when resuming a mined cleanup. Preserve an owner's later grant. | Active after revoke, missing or mismatched event, stale history, later regrant |
| R3-M03 | Separate observation from sending. Pending and uncertain revokes must never trigger a new write. Verify current ownership before a permitted retry. | RPC timeout, previously signed revoke, newer owner grant, unresolved owner nonce |
| R3-L01 | In `scripts/lib/run-journal.mjs` and the CLI, check status-specific journal data, intent and available signed transaction identity. Keep valid encrypted submissions resumable. | Broken JSON, valid JSON with inconsistent fields, hash or intent mismatch, journal opened from both working directories |
| R3-L02 | Clarify what a second-price payout of one base unit reveals in the product and QA docs. Extend `StipendRFQEconomics.t.sol` for own-bid and tie-order inference. | Winning quote of one, last eligible seller winning, indistinguishable payouts with different second prices |

## Acceptance

Run focused regressions, independent review and corrections, then repeat the affected tests. Check JavaScript syntax, the full offline runner suite, Foundry unit tests, workspace typecheck and lint. Record any exclusions and distinguish readiness for manual testing from a successful chain 97 run.
