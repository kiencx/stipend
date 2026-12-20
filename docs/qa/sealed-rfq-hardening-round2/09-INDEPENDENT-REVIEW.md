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

## Phase 5: final review of `0975c51..final HEAD`

Pending at the time of writing this section; the result is recorded below and in `FINAL-HANDOFF.md`.
