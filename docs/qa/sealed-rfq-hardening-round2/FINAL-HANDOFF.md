# Sealed RFQ hardening, round 2: final handoff

**Status: READY FOR LIVE TESTNET VALIDATION.**

- No Critical or High finding remains; every Medium is fixed; the final independent review returned PASS.
- Not "ready for V4 integration": the round 2 runner and bytecode have not run on chain 97. A live validation
  (`10-LIVE-VALIDATION-RUNBOOK.md`) is the remaining gate.

## Baselines and state

| Item | Value |
|---|---|
| Round 1 baseline (pre-hardening) | `d832ec1` |
| Round 2 baseline (end of round 1) | `0975c51` |
| Branch | `spike/sealed-rfq` (local only: not pushed, not merged) |
| Final HEAD | recorded in the last commit's message and by `git log -1` (this file is part of that commit) |
| `git status` at handoff | clean |

## Executive summary

See `00-EXECUTIVE-SUMMARY.md`. One High, three Medium and three Low findings from the Codex review of round 1 are
fixed. No transaction was sent; Stipend v3 is untouched; nothing was pushed, merged or deployed.

## Changed files (`0975c51..HEAD`)

| File | Change |
|---|---|
| `contracts/src/StipendRFQ.sol` | `releaseOrder(orderRef, expectedRfqId)` and `StaleOrderRelease` (R2-M03); settle viewer check over every invited seller (R2-L01); NatSpec (R2-L02, R2-L03) |
| `contracts/test/unit/StipendRFQEconomics.t.sol` | 11 `test_R2M03_*`, 2 `test_R2L02_*`, 2 `test_R2L03_*`; existing `releaseOrder` calls updated |
| `contracts/test/unit/StipendRFQAuthorization.t.sol` | 2 `test_R2L01_*` |
| `scripts/rfq-live.mjs` | modes, path rules, manifest, lock, intent-bound sends, receipt and bytes verification, permission lifecycle, redaction, exit codes |
| `scripts/lib/run-journal.mjs` (new) | versioned journal, atomic and exclusive writes, lock, manifest checks, inspection |
| `scripts/lib/live-safety.mjs` | `sendSafely` with intent binding, two-step broadcast marker, verification hooks; file journal moved out |
| `scripts/lib/permissions.mjs` (new) | permission assessment and cleanup |
| `scripts/test/run-journal.test.mjs`, `permissions.test.mjs`, `rfq-live-cli.test.mjs` (new) | 22 + 35 + 22 tests |
| `docs/sealed-rfq-spike.md`, `docs/qa/sealed-rfq-hardening/{ACL-MATRIX,SECURITY-MODEL,ECONOMIC-DESIGN,FINAL-HANDOFF,V4-INTEGRATION-PLAN}.md` | privacy and payment claims corrected, round 2 banners |
| `docs/qa/sealed-rfq-hardening-round2/` (new) | this report set and sanitized `artifacts/` |

Not changed: Stipend v3 (`contracts/src/Stipend.sol`), its deployment, archived live evidence
(`scripts/results/*.json`), round 1 `REVIEW-FINDINGS.md`, `INDEPENDENT-REVIEW.md`, `TEST-REPORT.md`,
`HCU-GAS-BENCHMARK.md`.

## Commits (`0975c51..HEAD`, oldest first)

| Commit | Subject |
|---|---|
| `4f92d9e` | phase 1: live runner journal, manifest and permission lifecycle (R2-H01, R2-M01, R2-M02) |
| `a119d8e` | phase 1: review fixes |
| `f6b3a54` | phase 2: `releaseOrder` bound to the RFQ holding the reference (R2-M03) |
| `55018e7` | phases 1-2: re-review follow-ups |
| `83ccb3d` | phase 3: viewer check for every invited seller at settle (R2-L01), floor and payment-state tests (R2-L02, R2-L03) |
| `9734e3b` | phase 3: sync privacy and payment claims in docs |
| `77a5e5f` | phase 3: review fixes |
| `a7c6195` | phase 3: re-review nits |
| `ff5a151` | phases 4 and 6: reports, test evidence and live validation runbook |
| `10245cc` | phase 5: final review fixes (rejected broadcasts, mid-run journal errors, `releaseOrder` guidance) |
| last | phase 5: re-review Info fixes and final status (the commit containing this file; see `git log -1`) |

## Findings

| ID | Severity | Status | Fix | Tests |
|---|---|---|---|---|
| R2-H01 | High | Fixed | journal path, modes, fail-closed, atomic, lock (`03-RUNNER-SAFETY.md`) | 22 + 22 |
| R2-M01 | Medium | Fixed | manifest, chain check, intent binding (`03-RUNNER-SAFETY.md` §3) | in the same files |
| R2-M02 | Medium | Fixed | `permissions.mjs` (`05-PERMISSION-LIFECYCLE.md`) | 35 |
| R2-M03 | Medium | Fixed | `releaseOrder(orderRef, expectedRfqId)` | 11 |
| R2-L01 | Low | Fixed (behaviour change) | settle checks every invited seller | 2 |
| R2-L02 | Low | Fixed (docs, tests) | price floor documented | 2 |
| R2-L03 | Low | Fixed (docs, tests) | three payment states | 2 |
| H-01, H-02, M-02, M-03, L-01, L-02, L-03 | | PASS, no regression | | existing suites pass |
| M-01, M-04 | | PARTIAL → completed | by R2-L01..L03 and R2-H01/M01 | |
| L-04 | | PASS with documented trade-off | | |

Full tables: `01-REVIEW-FINDINGS.md`.

## Test commands and results

| Command | Result |
|---|---|
| `cd contracts && FOUNDRY_PROFILE=unit forge test` | 216 passed, 0 failed, 0 skipped |
| `cd contracts && forge test --no-match-contract StipendRFQForkTest` (RPC in env) | 239 passed, 0 failed, 0 skipped |
| `cd contracts && forge test --match-contract StipendRFQForkTest -vv` (RPC in env) | run 1: 12 passed, 1 failed (RPC pruning error; passed on rerun); run 2: 13 passed |
| `cd scripts && node --test test/*.test.mjs` | 103 passed, 0 failed, 0 skipped |
| `pnpm test` | SDK 137, web 78, MCP 23, scripts 103: all pass |
| `pnpm typecheck`, `pnpm lint` | pass |
| `node --check scripts/rfq-live.mjs` and `scripts/lib/*.mjs`; `forge build`; `forge fmt --check` (changed files) | pass |

Not run: live chain tests (not allowed this round). Details: `07-TEST-REPORT.md`.

## HCU, depth and gas

| | Round 1 | Round 2 |
|---|---|---|
| Worst-case transaction HCU | 5,443,324 / 20,000,000 | 5,443,324 (unchanged) |
| Worst-case depth | 2,230,000 / 5,000,000 | 2,230,000 (unchanged) |
| Worst-case fork gas | 3,123,546 | 3,123,681 (+135) |

Fork gas is not real gas. `08-HCU-GAS-BENCHMARK.md`.

## Independent review

| Review | Reviewer | Verdict |
|---|---|---|
| Phase 1 (runner) | fresh Claude Opus agent | FAIL (1 Medium) → fixed → PASS |
| Phase 2 (`releaseOrder`) | fresh Claude Opus agent | PASS (1 Low, fixed) |
| Phase 3 (privacy, economics) | fresh Claude Opus agent | PASS (6 doc Lows, fixed) → re-review PASS |
| Phase 5 final, `0975c51..ff5a151` | fresh Claude Opus agent | **PASS** (4 Lows, fixed in `10245cc`) → re-review **PASS** (3 Infos, fixed) |

Details: `09-INDEPENDENT-REVIEW.md`.

## Risks and limitations

1. **No live evidence** for the round 2 runner or bytecode. All runner behaviour is tested with mocks and a fake RPC.
2. **`OrderReleased` is a public hint** that the owner considered a settlement refused (`06-ACL-AND-PRIVACY.md` §6).
3. **Inference channels remain by design.** A single quote reveals the winner. In second price with k ≥ 2,
   the amount identifies p2 above the floor. At the floor the winner's own quote or the last seller winning
   can identify p2 (see `06-ACL-AND-PRIVACY.md` §2). Current viewers see `received`, former viewers keep old
   grants, and delivery gives the operator an off-chain signal about payment.
4. **`received > 0` is not proof of payment** outside the supported-token assumption; the delivery rule relies on
   the seller's own payout.
5. **Breaking ABI change** for `releaseOrder` (no consumer in this repository yet).
6. **Token operator ownership** is inferred from the `OperatorSet` history; if it cannot be read (RPC limits), the
   cleanup is INCOMPLETE and the owner decides.
7. **Invariant suite** does not generate `orderRef` operations (targeted tests cover them).
8. **At most 3 sellers**, as in round 1.

## Reproduction (for Codex or another reviewer)

```sh
git checkout spike/sealed-rfq            # at the final HEAD
pnpm install
cd contracts && forge build && FOUNDRY_PROFILE=unit forge test
BNB_SMART_CHAIN_TESTNET_RPC_URL=<read-only chain-97 RPC> forge test --no-match-contract StipendRFQForkTest
BNB_SMART_CHAIN_TESTNET_RPC_URL=<read-only chain-97 RPC> forge test --match-contract StipendRFQForkTest -vv
cd ../scripts && node --test test/*.test.mjs
cd .. && pnpm typecheck && pnpm lint && pnpm test
# R2-H01 reproduction of the round 1 failure, now refused with zero RPC calls:
cd scripts && node --test --test-name-pattern "round 1 failure" test/rfq-live-cli.test.mjs
```

## Owner actions

1. Read this folder, starting with `00-EXECUTIVE-SUMMARY.md` and `06-ACL-AND-PRIVACY.md`.
2. Decide whether to authorize **one live validation on chain 97** (tBNB only), following
   `10-LIVE-VALIDATION-RUNBOOK.md`: dry run first, then the run, then the post-run checks.
3. Accept or reject the documented trade-offs: `OrderReleased` as a public hint; the R2-L01 settle-time refusal
   when the owner adds an invited seller as a viewer.
4. After a successful live run, decide on merging and pushing `spike/sealed-rfq`. This work did neither.
5. This round does not claim readiness for V4 integration: that needs the live validation and the V4 plan's steps
   (`docs/qa/sealed-rfq-hardening/V4-INTEGRATION-PLAN.md`).

## Links

[00](00-EXECUTIVE-SUMMARY.md) · [01](01-REVIEW-FINDINGS.md) · [02](02-ROOT-CAUSES-AND-FIXES.md) ·
[03](03-RUNNER-SAFETY.md) · [04](04-JOURNAL-RECOVERY.md) · [05](05-PERMISSION-LIFECYCLE.md) ·
[06](06-ACL-AND-PRIVACY.md) · [07](07-TEST-REPORT.md) · [08](08-HCU-GAS-BENCHMARK.md) ·
[09](09-INDEPENDENT-REVIEW.md) · [10](10-LIVE-VALIDATION-RUNBOOK.md) · [artifacts](artifacts/) ·
[round 1](../sealed-rfq-hardening/FINAL-HANDOFF.md)
