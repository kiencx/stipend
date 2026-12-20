# Sealed RFQ hardening, round 2: executive summary

**Status: READY FOR LIVE TESTNET VALIDATION.** (Not ready for V4 integration: the live validation has not run.)

Round 2 addresses the seven findings of the Codex review of round 1 (`0975c51`): one High, three Medium, three Low.
No transaction was sent and no production setting changed: Stipend v3 stays deployed and untouched.

| ID | Severity | What was wrong | What changed |
|---|---|---|---|
| R2-H01 | High | A resume with the printed journal path could open a missing file, silently start a new empty journal and repeat the whole run (deploy, allowance, funding, RFQs, payments) | Absolute printed path, one path rule, a resume never creates a journal, fail-closed parsing, atomic and exclusive writes, persisted before broadcast, one lock per journal |
| R2-M01 | Medium | A journal was not tied to a chain, accounts, contracts, build or plan | Versioned manifest checked before resume and cleanup; chain checked before any write; each entry bound to its intent; signed bytes and receipts verified |
| R2-M02 | Medium | Cleanup could stop before the token operator step, or revoke the owner's newer grant | Two independent steps derived from receipts, `OperatorSet` history and live reads; MANUAL when ownership is not provable; nonce-safe; idempotent |
| R2-M03 | Medium | A stale `releaseOrder` could free a newer RFQ's order reference | `releaseOrder(orderRef, expectedRfqId)` with `StaleOrderRelease` |
| R2-L01 | Low | Settle checked viewer overlap only for quoting sellers | Settle checks the operator and every invited seller (no new ACL, no HCU change) |
| R2-L02 | Low | Privacy claims ignored the 1-unit price floor | Docs corrected; floor tests for first and second price |
| R2-L03 | Low | `received > 0` was treated as "seller paid" | Three states (winner, escrow funded, seller paid); delivery on the seller's own payout only |

**Tests:** Solidity unit 216/216 (199 in round 1), full Solidity except the RFQ fork suite 239/239, RFQ fork 13/13
(after one RPC pruning failure, rerun), scripts 103/103 (24 in round 1), SDK 137, web 78, MCP 23, typecheck and lint
pass. Details: `07-TEST-REPORT.md`.

**HCU and depth:** unchanged. Worst case 5,443,324 / 20,000,000 HCU (27.2%), depth 2,230,000 / 5,000,000 (44.6%).
Fork gas of `settle` +135 to +142 (worst case 3,123,681, was 3,123,546). `08-HCU-GAS-BENCHMARK.md`.

**Reviews:** one fresh Claude Opus reviewer per phase plus a final reviewer. Phase 1: FAIL (one Medium), fixed, PASS.
Phase 2: PASS. Phase 3: PASS (documentation Lows fixed). Final review of `0975c51..ff5a151`: PASS (four Lows fixed in
`10245cc`, re-review PASS; its three Info items fixed after). `09-INDEPENDENT-REVIEW.md`.

**Remaining gate:** a live validation on chain 97 with the round 2 runner and bytecode
(`10-LIVE-VALIDATION-RUNBOOK.md`). Nothing in this round has run on chain.
