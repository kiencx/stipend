# Round 2: review findings

Source: the Codex review of round 1 (`0975c51`), restated in the owner's round 2 brief. Seven new findings; three of
the original ten re-checked as PARTIAL or with a trade-off. Reviews: `09-INDEPENDENT-REVIEW.md`.

## Round 2 findings

| ID | Severity | Verified | Root cause | Fix | Regression test | Reviewer verdict | Final status |
|---|---|---|---|---|---|---|---|
| R2-H01 | High | Yes. Reproduced by the CLI test "the round 1 failure": a path relative to another directory resolved to a missing file; round 1 then created an empty journal | Two path conventions (printed relative to the repo, resolved against cwd) and "missing file = new journal" | Absolute printed path, one resolution rule, resume never creates a journal, fail-closed parsing, atomic writes, exclusive create, broadcast marker, lock | `run-journal.test.mjs` (22), `rfq-live-cli.test.mjs` (22) | Phase 1: FAIL (1 Medium, results-file path leak), fixed, re-review PASS; final review PASS (Lows L2, L3 on the runner fixed, re-review PASS) | **Fixed** |
| R2-M01 | Medium | Yes, by reading: entries keyed by label only, no manifest | No session identity, no payload binding | Versioned journal with immutable manifest, chain check before any write, intent hash per entry, verified signed bytes and receipts, legacy refusal with recovery | manifest, intent and CLI mismatch tests (all brief cases) | Phase 1 PASS (after fixes); final PASS | **Fixed** |
| R2-M02 | Medium | Yes, by reading: sequential cleanup; ownership inferred from the journal | One procedure for two permissions; token API exposes only a boolean | `permissions.mjs`: receipts + `OperatorSet` history + live reads at one head, independent steps, nonce safety, MANUAL when not provable, re-verification, idempotent | `permissions.test.mjs` (35; all 16 brief cases) | Phase 1 PASS (after fixes N1, N2); final PASS | **Fixed** |
| R2-M03 | Medium | Yes: `test_R2M03_staleReleaseAfterRequoteAndSettle` shows the stale release scenario | `releaseOrder` keyed by reference only | `releaseOrder(orderRef, expectedRfqId)` + `StaleOrderRelease`; no claim that the contract verifies refusal | 11 `test_R2M03_*`; fuzz and invariants re-run | Phase 2 PASS (1 Low docs, fixed in phase 3); final PASS | **Fixed** |
| R2-L01 | Low | Yes: `test_R2L01_silentSellerMadeViewerAfterOpen_blocksSettle` failed on the old code | Settle reused the quoting-seller loop for the viewer check | Settle checks the operator and every invited seller; docs on current vs former viewers, liveness | `test_R2L01_*` (2) | Phase 3 PASS (after 6 doc Lows, fixed); final PASS | **Fixed** (behaviour change) |
| R2-L02 | Low | Yes: floor tests show payout 1 for quotes 0 and 1 | Docs predated the price floor; vocabulary not separated | Docs and NatSpec corrected; absolute claims removed (`06-ACL-AND-PRIVACY.md` §3) | `test_R2L02_*` (2, first and second price, k = 2 and 3) | Phase 3 PASS; final PASS | **Fixed** (docs + tests) |
| R2-L03 | Low | Yes: existing MoveZero test, now asserted from the owner's view | "Escrow funded" equated with "seller paid" | Three states; delivery rule on own payout; supported-token assumption; invariants split | `test_R2L03_*` (2) | Phase 3 PASS; final PASS | **Fixed** (docs + tests) |

No Critical or High remains open. Every Medium is fixed.

## Original ten findings: regression check

| ID | Round 1 fix | Codex verdict | Round 2 check | Status |
|---|---|---|---|---|
| H-01 | Per-seller approval epochs, checked at quote and settle; operator never a seller | PASS | `_checkSeller` still runs for every quoting seller at settle (R2-L01 only added the viewer loop); `test_H01_*`, `testFuzz_H01*`, invariants pass | PASS, no regression |
| H-02 | Per-RFQ allowance binding and epoch, `settleBy` | PASS | Untouched; tests pass | PASS |
| M-01 | Who-learns-what table extended | PARTIAL | Completed in round 2: price floor, `received` vs payout, former viewers, `OrderReleased`, gas not a guarantee, settle-time viewer check (`06-ACL-AND-PRIVACY.md`) | PASS (completed) |
| M-02 | Refusal verdicts PASS / FAIL / INCONCLUSIVE | PASS | `classifyRefusal` unchanged; `live-safety.test.mjs` refusal tests pass | PASS |
| M-03 | Quote-handle reuse refused | PASS | Untouched; tests pass | PASS |
| M-04 | Sign locally, journal before broadcast, same bytes on retry | PARTIAL | Completed by R2-H01 and R2-M01: persistence guaranteed before broadcast, resume cannot silently start a new session, entries bound to intent, receipts verified; the original 24 tests pass unchanged | PASS (completed) |
| L-01 | Price floor makes the k = 1 price fresh | PASS | Untouched; tests pass | PASS |
| L-02 | `_assertOutcome` cross-checks quoting sellers | PASS | Untouched | PASS |
| L-03 | Full fork benchmark matrix | PASS | Re-run: HCU and depth identical, gas +135 to +142 on settle (`08-HCU-GAS-BENCHMARK.md`) | PASS |
| L-04 | Owner-only `recoverStrayBalance` | PASS with trade-off | Trade-off now documented precisely: residue only from unsolicited deposits or a faulty token, owner-only recovery, `received > 0` is not proof of payment (R2-L03) | PASS with documented trade-off |

## Superseded statements in round 1 history

Round 1 `REVIEW-FINDINGS.md` (line 30, the price-floor discussion) and `INDEPENDENT-REVIEW.md` were left unchanged as
history. Their statements that a payout or `received` above 0 means "paid", and that the winner or owner learns an
exact quote, are superseded by `06-ACL-AND-PRIVACY.md`.
