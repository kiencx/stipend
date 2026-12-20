# Round 2: independent reviews

Every review was done by a **fresh** agent (Claude Opus, launched as a general-purpose agent with model "opus"),
separate from the implementing agent. Each reviewer got the commit range, the file list and the owner's brief, not
the implementer's conclusions, and worked read-only (no repository change, no network write, no signature; probes in
a scratch directory). Fable models were not used. Re-reviews were done by the same reviewer agent on the fix commits.

## Phase 1: live runner (R2-H01, R2-M01, R2-M02)

- Reviewer: fresh Claude Opus agent (review 1). Range `0975c51..4f92d9e`, then re-review `4f92d9e..a119d8e`.
- Ran: `node --test test/*.test.mjs` (86/86, then 96/96), `node --check`, three own probes against a local fake RPC
  (stale lock, symlinked journal, superseded entry).
- **First verdict: FAIL**, one Medium:
  - **M1**: an absolute local path and the host name could reach a results file (`.partial`) through a `LOCKED` or
    `PERSIST` error message. Reproduced by the reviewer's probe.
  - Lows: L1 a symlinked or hard-linked journal split the lock and the file; L2 the journal was read before the lock;
    L3 a superseded entry could block a resume forever; L4 a reverted revoke was retried forever; L5 an owner re-grant
    after the run's revoke gave a false MANUAL; L6 a window between the "no grant" check and the grant; L7 event scan
    and operator read at different heads.
- Fixes (`a119d8e`): lock before read; no results file for a start-up journal error; `cleanForFile` redaction of
  paths, realpaths, home and temp prefixes and the host name; sanitized permission read errors; `realpath` and
  link refusal; superseded entries bind nothing; reverted revoke → MANUAL; events after the run's mined revoke ignored;
  `absentAtBlock` with a block-pinned read; one head for events and the live read, refused below the grant block.
  New CLI and unit tests for each.
- **Re-review: PASS.** New items N1 (Low: report consistency after following a revoke), N2 (Low: spurious MANUAL from
  scanning the `absentAtBlock` block itself), N3 to N6 (Info). Fixed in `55018e7`: N1 (re-assess after a revoke),
  N2 (scan from `absentAtBlock + 1`), N4 (stale header comment), N5 (hint about a leftover `.tmp-*` file). N3 (short
  host names, rare path prefixes) and N6 (intent hashes of a pre-release journal) accepted as Info: no live round 2
  journal exists.

## Phase 2: `releaseOrder` (R2-M03)

- Reviewer: fresh Claude Opus agent (review 2). Range `a119d8e..f6b3a54`.
- Ran: `FOUNDRY_PROFILE=unit forge test` (210/210).
- **Verdict: PASS**, one Low and Infos:
  - Low: `ECONOMIC-DESIGN.md` still showed `releaseOrder(orderRef)`. Fixed in phase 3 (`9734e3b`).
  - Info 1: `OrderReleased` is a public hint that the owner saw a refusal. Documented in phase 3
    (`06-ACL-AND-PRIVACY.md` §6).
  - Info 3: two tests had weak assertions. Tightened in `55018e7`.
  - Info 4: the invariant suite does not generate `orderRef` operations. Recorded as a limitation (`07-TEST-REPORT.md`).

## Phase 3: privacy and economics (R2-L01, R2-L02, R2-L03)

- Reviewer: fresh Claude Opus agent (review 3). Range `55018e7..9734e3b`, then re-review `9734e3b..77a5e5f`.
- Ran: `FOUNDRY_PROFILE=unit forge test` (216/216). Copied `contracts/` to a scratch directory with the `55018e7`
  version of `StipendRFQ.sol`: `test_R2L01_silentSellerMadeViewerAfterOpen_blocksSettle` fails there ("next call did
  not revert as expected"), so the test proves the fix. Cleaned up; `git status` clean.
- **First verdict: PASS**, six Lows (documentation) and Infos:
  1. `sealed-rfq-spike.md` still said the operator gets "no on-chain signal" (ignores `OrderReleased`);
  2. same in `ECONOMIC-DESIGN.md` §4;
  3. escrow accounting stated without the supported-token condition (spike doc §5, `ECONOMIC-DESIGN.md` §5, round 1
     `FINAL-HANDOFF.md` item 9);
  4. "a paid winner always receives > 0" (spike doc, `SECURITY-MODEL.md` row 12);
  5. R2-L01 liveness impact only in code comments;
  6. links to this folder before it existed (closed by phase 6);
  7. Info: contract NatSpec "Publicly visible" did not mention k = 1 or `OrderReleased`.
- Fixes in `77a5e5f`; **re-review: PASS**, two cosmetic nits (a duplicated mention, two long lines) fixed in
  `a7c6195`.

## Phase 5: final review of `0975c51..ff5a151`

- Reviewer: fresh Claude Opus agent (review 4), not involved in any earlier phase. Range `0975c51..ff5a151` (every
  code change and all reports). Read the complete diff, contract, tests, runner, journal, permission lifecycle and
  documentation; answered the brief's 11 questions; ran its own probe of the runner's cleanup in a scratch directory.
- Ran: `FOUNDRY_PROFILE=unit forge test` (216/216, per-suite counts match `07-TEST-REPORT.md`); `node --test
  test/*.test.mjs` (98/98). Fork and `pnpm` results checked against `artifacts/` (not re-run: they need the RPC
  secret). `git status` clean afterwards.
- **Verdict: PASS.** No Critical, High or Medium. Answers: all seven findings fixed; no regression of the ten
  original findings; no new fund-loss, double-payout, unintended ACL grant, stale authorization, stuck-funds or
  griefing path; no duplicate transaction or wrongful revoke; no privacy overclaim in NatSpec or round 2 docs; no
  test passing falsely; ready for live testnet validation once its verdict is recorded.
- Lows and their fixes (commit after `ff5a151`, see `FINAL-HANDOFF.md`):
  1. **V4 guidance for `releaseOrder` could reintroduce R2-M03**: "read `rfqOfOrder` first and pass that id" makes
     a delayed release always match. Fixed in `V4-INTEGRATION-PLAN.md`, `ECONOMIC-DESIGN.md`,
     `02-ROOT-CAUSES-AND-FIXES.md` and `06-ACL-AND-PRIVACY.md`: the id is the one whose `received` the owner
     decrypted, fixed at decision time, never re-read when sending or retrying.
  2. **A broadcast refused outright (e.g. insufficient funds) blocked the cleanup forever** (the entry stayed
     "broadcast, fate unknown"). Reproduced by the reviewer's probe. Fixed in `scripts/lib/live-safety.mjs`: fresh
     bytes refused with a fatal error, with no earlier unknown-fate broadcast, are journaled `rejected` without
     their raw bytes; `rejected` entries bind nothing, never block a cleanup, and are re-signed on resume
     (`permissions.mjs`, `run-journal.mjs`, `rfq-live.mjs`). Three new tests (two in `run-journal.test.mjs`, one in
     `permissions.test.mjs`); the second checks that bytes which may have reached a node are never declared rejected.
  3. **Exit 66 was documented as "nothing was signed"**, wrong for a journal error mid-run. Fixed: the runner now
     says whether the run's permissions may be live and prints the `--cleanup-only` command; header, runbook and
     `03-RUNNER-SAFETY.md` corrected.
  4. **Reports showed final verdicts before the review.** Recorded now (this section, `00`, `01`, `FINAL-HANDOFF.md`).
- Infos addressed: wrong artifact name in `08`; "+133" corrected to "+135"; `test_R2L03_revertingForward...` now
  asserts the RFQ stays open; the reverted-revoke path (INCOMPLETE first, then MANUAL) and the `eth_getLogs` range
  requirement documented in the runbook and `05`; the escrow invariant qualified for a token that moves more than
  asked. Not changed (accepted): a transient `readHcu` failure after a transaction mines aborts the run and triggers
  cleanup (safe, costs resumability); the CLI tests skip, visibly, when `contracts/out` is missing.
- After the fixes (`10245cc`): unit 216/216, scripts 101/101, `pnpm test` (137/78/23/101), typecheck and lint pass.
- **Re-review of `ff5a151..10245cc` (same reviewer): PASS.** It re-ran unit 216/216 and scripts 101/101 and
  confirmed with its own probe that the `rejected` status never drops or re-signs bytes that may have reached a
  node (fresh path and resume path, three cases). Three new Info items, all fixed in the next commit:
  1. a `rejected` entry was voided without looking up its hash (a relay that fans bytes out to several backends
     could defeat the void): now `sendSafely` and `resolveEntry` check the hash (receipt, pending, nonce) first and
     follow any hit;
  2. the "permissions may be live" warning also printed for start-up refusals of a resume whose journal has
     entries: reworded to "this run's journal already records transactions";
  3. no unit test for the resume-path rejection: added, with a fan-out case for `sendSafely` and for the cleanup.
- Final state: scripts 103/103, unit 216/216, `pnpm test` (137/78/23/103), typecheck and lint pass. The last
  increment is test-covered Info hardening of the runner; it was not sent for a further review round.

## Verdict

Final independent review: **PASS** (no Critical, High or Medium open). The brief's Definition of Done holds; the
status is **READY FOR LIVE TESTNET VALIDATION**.
