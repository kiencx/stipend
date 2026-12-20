# Round 2: root causes and fixes

Baseline `0975c51` (end of round 1). Commits are listed in `FINAL-HANDOFF.md`.

## R2-H01 (High): journal resume path mismatch and silent empty journal

**Root cause.** Two path conventions in one tool: the runner printed the journal path relative to the repository,
but resolved `--journal` against the working directory; and `fileJournal()` treated "file not found" as "new
journal", so a wrong path silently started a new session (new deployment, allowance, funding, RFQs, payments) and a
`--cleanup-only` cleaned nothing while reporting success. No persistence guarantee existed either: a crash during a
plain `writeFileSync` could truncate the journal.

**Fix** (`scripts/lib/run-journal.mjs`, `scripts/rfq-live.mjs`; details in `03-RUNNER-SAFETY.md`):
- one rule for every path argument (resolved against the directory it is typed in); new runs get an absolute path,
  printed in full; results files keep only repository-relative or redacted paths;
- explicit modes: `--journal` means resume (or cleanup); a resume or cleanup never creates a journal; missing, empty,
  corrupt, truncated, wrong-schema and legacy journals fail closed before any RPC call (exit 66);
- atomic writes (temp file, fsync, rename, directory fsync, read-back), exclusive create, a two-step
  `broadcastAttempted` marker persisted before the bytes leave; no broadcast if persistence fails;
- an exclusive lock per journal, never broken automatically; symlinks and hard links refused;
- the round 1 M-04 behaviour is kept (same signed bytes on retry; new nonce only with proof).

**Tests.** `run-journal.test.mjs` (22), `rfq-live-cli.test.mjs` (22, the real runner against a fake RPC), including
the exact round 1 reproduction ("a path relative to another directory is MISSING, not a new empty journal; zero RPC
calls").

## R2-M01 (Medium): journal session identity not validated

**Root cause.** Entries were keyed by label only. Nothing tied a journal to a chain, accounts, contracts, build or
plan, and nothing tied an entry to its payload, so a resume with other keys, sellers or code could reuse receipts
of another session or another operation.

**Fix.**
- Versioned journal (`schema`, `version: 2`) with an immutable manifest: run id, creation time, chain, owner,
  operator, ordered sellers, Stipend, token, faucet, RFQ creation-bytecode keccak, full run configuration and plan.
  No keys or RPC URL.
- Manifest checked before resume and cleanup (cleanup checks only the owner side); chain id read from the RPC before
  any write, including `--cleanup-only`; legacy journals refused with recovery instructions, never discarded.
- Each entry bound to its intent (`intentHash`); a different intent under the same label is refused before any read
  or send; journaled bytes verified (signer, chain, target, selector) before re-broadcast; receipts verified
  (`from`, `to`, deployment address) before acceptance.
- Mutable calldata values (expiry, deadline, grant end) journaled once and reused.

**Tests.** Every brief case: wrong chain, owner, operator, seller, seller order, token, Stipend, RFQ artifact, run
configuration, same label with another intent, valid resume, valid cleanup, legacy journal.

## R2-M02 (Medium): cleanup may miss or revoke an unrelated permission

**Root cause.** (A) Cleanup was one sequential procedure: an exception on the allowance receipt aborted it before
the token operator step. (B) Ownership of the token operator grant was inferred from the journal alone; the token
exposes only `isOperator(holder, spender) → bool`, so an owner's later extension or replacement looked the same as
the run's grant.

**Fix** (`scripts/lib/permissions.mjs`; details in `05-PERMISSION-LIFECYCLE.md`):
- prior state journaled before the grant (`absentAtBlock`, read with a block-pinned `isOperator`);
- a grant counts as the run's only with a successful receipt from the owner to the token carrying the run's own
  `OperatorSet(owner, Stipend, until)` event; the `OperatorSet` history since `absentAtBlock` and the live state are
  read at one head; any foreign event that makes the state not provably the run's → `MANUAL_CLEANUP_REQUIRED`,
  nothing revoked;
- the allowance identified by exactly one `AllowanceCreated` event naming the owner and the run's RFQ, checked live;
- the two steps independent; no new owner transaction while another owner transaction of the run is unresolved;
  a step may follow only its own journaled revoke; re-assessment and live verification after each revoke;
  idempotent; never reports COMPLETE when something is left; pre-existing grants never touched.

**Tests.** `permissions.test.mjs` (35), covering all 16 brief cases plus review additions.

## R2-M03 (Medium): stale `releaseOrder` could free the wrong RFQ's reference

**Root cause.** `releaseOrder(bytes32 orderRef)` identified the order by reference only. After a release, a requote
and a new settlement, a delayed or repeated release decided for the **old** RFQ freed the **new** RFQ's reference,
re-opening a paid order to a second purchase.

**Fix** (`contracts/src/StipendRFQ.sol`): `releaseOrder(bytes32 orderRef, uint256 expectedRfqId)`, owner only.
Requires the reference to be held, the holder to equal `expectedRfqId`, the holder to record that reference, and the
holder to be `Settled`. New error `StaleOrderRelease(orderRef, heldBy, expectedRfqId)`. A second release reverts
`OrderNotHeld`. The event `OrderReleased(orderRef, rfqId)` is unchanged. The contract does not and cannot verify that
the encrypted payment was 0: the owner decrypts `received` first (NatSpec and docs say so). No plaintext payment
outcome was added.

**Tests.** 11 `test_R2M03_*` in `StipendRFQEconomics.t.sol`: correct release; wrong id; open; cancelled;
nonexistent; by operator; by seller; double release; release → requote → settle → stale release; release after
reassignment; duplicate while held; same `specHash` for different orders; invoice uniqueness and no double payout.
Fuzz and invariant suites re-run (pass).

**ABI consumers.** None in this repository call `releaseOrder` (the runner does not; the V4 plan is updated). The
change is breaking for any future client. A client must pass the id of the RFQ whose `received` the owner decrypted
as 0, fixed at decision time; it must **not** re-read `rfqOfOrder(orderRef)` when sending or retrying the release
(a holder read at send time always matches and would reintroduce the stale-release bug).

## R2-L01 (Low): viewer overlap checked only for quoting sellers at settle

**Root cause.** `_validateSettle` reused the quoting-seller loop for the viewer check; `openRfq` checks all invited
sellers. A silent seller made a viewer after open received `received` through Stipend's viewer grant.

**Decision: change behaviour** (not only docs). Settle now checks the operator and every invited seller. No ACL
grant added, no FHE added. Liveness: only the owner can add viewers, so no seller can trigger the refusal; the owner
clears it with `removeViewer` (or cancels after `settleBy`). Reproduced first (the new test failed on the old code).
Details: `06-ACL-AND-PRIVACY.md` section 4.

## R2-L02 (Low): privacy claims ignored the price floor and role overlap

**Root cause.** Documentation written before the phase 3 price floor (`max(price, 1)`) kept absolute statements
("exact rival quote", "owner learns an exact quote") and did not separate quote, ranked price, floored price,
`received` and payout.

**Fix.** Tests for quotes 0, 1, 2 and larger under first and second price (k = 2 and 3). Every listed document and
the NatSpec corrected; the absolute claims removed or qualified (`06-ACL-AND-PRIVACY.md` section 3 lists each).

## R2-L03 (Low): `received` does not always prove seller payment

**Root cause.** Docs equated "escrow funded" with "seller paid", which holds only for a token that moves exactly the
requested amount.

**Fix.** Three states documented (winner, escrow funded, seller paid); the delivery rule is the seller's own payout;
the owner UI must not treat `received > 0` as proof of payment; supported-token assumption, encrypted-zero and
reverting transfers, owner-only residue recovery, payment before delivery and no guaranteed fulfilment documented;
invariants split into "always" and "with a supported token". Tests:
`test_R2L03_ownerViewIsNotProofThatTheSellerWasPaid`, `test_R2L03_revertingForward_noWinnerNoFundingNoPayment`. No
withdrawal path added.
