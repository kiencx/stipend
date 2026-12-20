# Sealed RFQ hardening: final handoff

> **Round 2 sync (20 Dec 2026).** This is the round 1 record. A second round (R2-H01, R2-M01 to R2-M03, R2-L01 to
> R2-L03) changed the live runner, `releaseOrder`, the settle-time viewer check and several privacy claims; the
> statements corrected below are marked "(round 2)". Current status:
> `docs/qa/sealed-rfq-hardening-round2/FINAL-HANDOFF.md`.

**Status: READY FOR TESTNET VALIDATION.**
- No Critical or High finding remains.
- Every local and fork check passes.
- Every phase review passed after its fixes, and the final independent review of `d832ec1..764a715` returned PASS with
  no Critical, High or Medium finding. Its Low and Info items are fixed in the last commit (see
  `INDEPENDENT-REVIEW.md`).
- The label is not "ready for V4 integration" because the hardened bytecode has not been run on chain 97 yet. No new
  transaction was authorized for this work. A live run is the remaining gate.

| | |
|---|---|
| Baseline commit | `d832ec1` (spike commits `9fbbecc..d832ec1`) |
| Branch | `spike/sealed-rfq`, worktree `stipend-rfq-spike`. Not pushed, not merged. |
| Stipend v3 | `contracts/src/Stipend.sol` and the deployment at `0xBe8293BCe85F65208AbDe0F28611B377a4A7fDeA` are untouched |

## Changed files (`git diff --stat d832ec1..HEAD`)

- **Contract:** `contracts/src/StipendRFQ.sol`.
- **Tests:**
  - `contracts/test/unit/`:
    - `StipendRFQTestBase.sol` (new, shared helpers);
    - `StipendRFQ.t.sol` (helpers moved; 3 intentional changes);
    - `StipendRFQAuthorization.t.sol`, `StipendRFQAcl.t.sol`, `StipendRFQEconomics.t.sol`,
      `StipendRFQInvariants.t.sol`, `StipendRFQScaling.t.sol` (all new).
  - `contracts/test/fork/StipendRFQFork.t.sol`: new `openRfq` signature, benchmark matrix.
  - `contracts/test/mocks/MockConfidentialToken.sol`: opt-in forward hook.
- **Live runner:**
  - `scripts/rfq-live.mjs`;
  - `scripts/lib/live-safety.mjs` (new);
  - `scripts/test/live-safety.test.mjs` (new);
  - `scripts/package.json` (a `test` script; no dependency change);
  - `.gitignore` (`scripts/results/journal/`).
- **Docs:** `docs/sealed-rfq-spike.md`, and `docs/qa/sealed-rfq-hardening/*.md` (9 files).
- **Unchanged:** the archived live result `scripts/results/rfq-live.json`. No dependency changed.

## Architecture decisions

1. **Seller approval epochs** (H-01).
   - A revoke is final for every RFQ opened before it, even after re-approval.
   - A revoked seller that quoted blocks settlement, so the result and price cannot silently change; the RFQ is
     cancelled and quoted again.
   - O(1) per approval change.
2. **Separated roles** (H-01).
   - The owner, the operator and the sellers are distinct addresses.
   - Open and settle refuse while the operator or a quoting seller is a current Stipend viewer. (Round 2: settle now
     checks every invited seller, quoting or silent; R2-L01.)
3. **Per-RFQ allowance binding plus a binding epoch, and `settleBy`** (H-02).
   - Any rebind, including A to B to A, invalidates open RFQs.
   - The caps, tripwire and period in force at settlement apply.
   - No budget is reserved at open.
4. **Quote-handle reuse is refused** (M-03). A replacement needs a fresh encryption.
5. **First price is the product default** (phase 3).
   - The operator may use second price only with the owner's opt-in (`setPolicy`), checked at open and at settle.
   - The enum ABI is unchanged.
6. **Quorum** of 2 by default, owner-only; the stricter of the quorum at open and the quorum now applies.
7. **Price floor of 1 unit:** `FHE.max(price, 1)`.
   - `received == 0` in a completed settlement means no escrow funding. The seller confirms payment from its
     own payout. The amount alone allows a ranked quote of 0 or 1 at the floor (R2-L02, R2-L03).
   - It also makes the k = 1 price a fresh handle (L-01).
   - It costs 149,000 HCU.
8. **Optional `orderRef` idempotency key.**
   - Cancel frees it; `releaseOrder` frees it after a refused settlement. (Round 2: the signature is now
     `releaseOrder(orderRef, expectedRfqId)` and refuses a stale release; R2-M03.)
   - `specHash` stays non-unique.
9. **Owner-only `recoverStrayBalance`** (L-04). It is safe because the escrow holds nothing between settlements.
   (Round 2: with a supported token; an under-forwarding token leaves a residue that only this function recovers,
   to the owner.)
10. **Live runner** (M-02, M-04).
    - Refusal verdicts are PASS, FAIL or INCONCLUSIVE.
    - Transactions are signed locally, journaled before broadcast, and never rebuilt without proof.
    - Results go to timestamped files, errors are sanitized, and the run cleans up only the permissions it granted.

## Findings

| | |
|---|---|
| Confirmed and fixed | H-01, H-02, M-01, M-02, M-03, M-04, L-01, L-02, L-03 |
| Fixed with a documented trade-off | L-04: the owner recovers stray tokens, including any residue a faulty token leaves after a forward |
| Rejected | none; each finding was reproduced or confirmed in the baseline code (`REVIEW-FINDINGS.md`) |

## Remaining limitations

These are also listed in `SECURITY-MODEL.md`, residual risks.

1. **Inference is inherent to the outcome.**
   - k = 1: the public learns the winner.
   - k = 2 under second price: the paid winner knows the rival's identity and the floored rival quote.
   - The owner learns the floored ranked price when the escrow is funded. At the floor, the owner can identify
     p2 under second price when the last quoting seller won. The paid winner can also identify p2 if it quoted 1.
     [Price-floor cases](../sealed-rfq-hardening-round2/06-ACL-AND-PRIVACY.md#2-price-floor-and-winner-inference-r2-l02-r3-l02)
   - Current viewers see `received`.
2. **A former Stipend viewer keeps the handles it was granted** until the owner rotates the caps. Former viewers are
   not detectable on chain.
3. **Delivery is off chain.** Settlement pays before delivery. The rule is to deliver only when one's own decrypted
   payout is greater than 0.
4. **`orderRef` protects against accidental duplicates only,** not against a compromised operator that chooses new
   references. Stipend's caps bound what such an operator can spend.
5. **At most 3 sellers.** 4 or 5 are projected within the limits (HCU at most 48%, depth an estimated 62% or more) but
   need a general ranking network and a new benchmark.
6. **Fork evidence only.** Fork gas is not real gas. Real-chain gas for the hardened bytecode is an estimate (`openRfq`
   about 330k, `submitQuote` about 360k, `settle` about 2.38M to 2.45M, before viewers).
7. **The live runner's M-04 logic is tested by simulation and read-only chain checks,** not yet by a live run.
8. **Lint and format.** Four pre-existing `forge fmt` diffs in files outside this work were left untouched.
9. **Operator latitude.** There is no minimum quote window, and the seller order sets the tie priority. Both are
   bounded by the quorum, the caps and seller vetting (`SECURITY-MODEL.md`, residual risk 9).

## Exact commands and results

```sh
export PATH=$HOME/.foundry/bin:$PATH
cd contracts
forge build                                                    # OK
FOUNDRY_PROFILE=unit forge test                                # 199 passed, 0 failed
BNB_SMART_CHAIN_TESTNET_RPC_URL=... BSC_TESTNET_FORK_BLOCK=<recent> \
  forge test --no-match-contract StipendRFQForkTest            # 222 passed (199 unit + 14 SpikePay + 9 StipendFork)
BNB_SMART_CHAIN_TESTNET_RPC_URL=... forge test --match-contract StipendRFQForkTest -vv   # 13 passed (7 + 6 bench)
cd .. && pnpm typecheck && pnpm lint && pnpm test              # OK; sdk 137, web 78, mcp 23, scripts 24
node --check scripts/rfq-live.mjs                              # OK
cd scripts && node rfq-live.mjs --seller-keys <outside repo> --dry-run   # exit 0, read-only
```

Details and per-suite counts: `TEST-REPORT.md`.

## HCU and gas, before and after

Details: `HCU-GAS-BENCHMARK.md`.

| Settlement (fork) | Before (`d832ec1`) | After |
|---|---|---|
| 3 sellers, first price | 4,551,196 HCU / 1,839,000 depth | 4,700,196 / 1,988,000 |
| 3 sellers, second price | 4,987,196 / 2,056,000 | 5,136,196 / 2,205,000 |
| tripwire on | 5,012,196 / 2,081,000 | 5,161,196 / 2,230,000 |
| period rollover | 5,149,196 / 2,056,000 | 5,298,196 / 2,205,000 |
| worst case (new RFQ, 3 viewers, tripwire, rollover, fresh sellers) | not measured | 5,443,324 / 2,230,000 (27% / 45%) |

The limits were re-read live: 20M HCU per transaction, 5M depth, no block cap.

Gas on the fork harness: `openRfq` +119,955; `submitQuote` +36,082; `settle` +41,000 to +47,000.

## Independent reviews

| Phase | Verdict after the fixes |
|---|---|
| 1 | PASS |
| 2 | PASS (first review FAIL, documentation) |
| 3 | PASS |
| 4 | PASS (first review FAIL, one Medium: a duplicate transaction behind a lagging RPC) |
| 5 | PASS (first review FAIL, depth projection and gas claims) |
| Final review of the whole diff (new reviewer) | **PASS**; 4 Lows (stale docs and natspec) and 5 Infos, all addressed |

## Remaining steps toward Stipend V4

See `V4-INTEGRATION-PLAN.md`:
1. Live validation.
2. BscScan verification.
3. MCP tools: open, status, settle, cancel; first price and `orderRef` by default.
4. The owner dashboard `/rfq`.
5. The seller page, with the delivery rule.
6. Visualization and an evidence page.
7. The demo script.
8. Later: the general ranking for 4 or 5 sellers.

## What the owner must do

1. **Authorize and run one live validation on chain 97.** It spends a little tBNB: deployment, about 30 transactions,
   and seller funding.
   - Command: `cd scripts && node rfq-live.mjs --seller-keys <file outside the repo>`. Run `--dry-run` first.
   - Expected result: exit 0, every refusal PASS, results in a new `scripts/results/rfq-live-<timestamp>.json`.
   - Exit 2 means INCONCLUSIVE: re-run. On `TransactionOutcomeUnknown`, inspect the hash, then re-run with
     `--journal <file>`.
   - The run grants the cUSDCMock operator to Stipend only if it is missing. At the time of writing it already
     existed and will be left alone. It revokes its own allowance at the end unless `--keep-permissions` is given.
2. **Review and decide the production defaults:** first price, quorum 2, the operator without second price, at most 3
   sellers, a `settleBy` window.
3. **Decide on the 4 pre-existing `forge fmt` diffs** (outside this work).
4. **Merge and push** `spike/sealed-rfq` when satisfied. This work does neither.
