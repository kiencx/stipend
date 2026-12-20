# Permission lifecycle and cleanup (R2-M02, R3-M02, R3-M03)

`scripts/rfq-live.mjs` uses `scripts/lib/permissions.mjs` to assess and revoke run permissions. The fake-chain
coverage is in `scripts/test/permissions.test.mjs`, with CLI cleanup coverage in `scripts/test/rfq-live-cli.test.mjs`.

## The two permissions a run can leave behind

Both are granted by the **owner** (the deployer key):

1. **Token operator:** `cUSDCMock.setOperator(Stipend v3, until)`, which lets Stipend move the owner's cUSDCMock. The
   run makes it only if none existed when it started, with `until = now + 1 day`. A pre-existing grant is used as is
   and **never revoked**.
2. **The run's allowance:** `Stipend.createAllowance` with agent = the run's freshly deployed RFQ contract.

## What round 1 got wrong

- Problem A: `cleanupOnly()` processed the createAllowance receipt first; a missing, reverted or event-less receipt
  stopped the cleanup and the token operator was never looked at.
- Problem B: a journaled grant was taken as proof that the live grant was the run's. If the owner extended or
  replaced the grant after the run, the cleanup would revoke the owner's newer grant.

## States

### Token operator (`assessTokenOperator`)

Before signing a grant, the run journals `run.tokenOperator = {initial, absentAtBlock, until}`: it reads the block
number, then `isOperator(owner, Stipend)` **at that block**. If the grant already exists the state is `preexisting`.

| State | Evidence | Action |
|---|---|---|
| `not-granted` | no grant journaled; or its entry never broadcast, was superseded, or was dropped (its nonce provably taken by another transaction) | none |
| `preexisting` | the grant existed before the run | none, ever |
| `grant-failed` | the grant's receipt reverted | none |
| `unknown` (blocked) | the grant is pending or its fate is unknown | nothing sent; INCOMPLETE |
| `unknown` (manual) | the mined grant or revoke receipt fails to prove its expected token, owner, Stipend operator, expiry, or event order, or a grant is journaled without the run record | MANUAL |
| `unknown` (blocked) | history or live state is unavailable, or the operator is active after a mined revoke without a later grant explaining it | nothing sent. INCOMPLETE |
| `externally-modified` | another `OperatorSet(owner, Stipend)` between the run's "no grant" check and its grant; or between its grant and its mined revoke; or after its grant with the grant still active | MANUAL, nothing revoked |
| `revoked-externally` | another `OperatorSet` after the run's grant, and the grant is now inactive | none |
| `expired` | no foreign event, the grant is inactive | none |
| `revoke-pending` | the run's own revoke is journaled and unresolved | observe through reads only. INCOMPLETE |
| `revoke-failed` | the run's revoke reverted | MANUAL |
| `revoked-by-run` | the owner sent the token a successful `OperatorSet(owner, Stipend, 0)` after its grant, with no intervening foreign change. The operator is inactive or the latest later event proves a new grant | done |
| `granted-by-run` | the run's grant mined, no foreign event since `absentAtBlock`, still active | **revoke** |

The event history (`OperatorSet` topic `0x921a218a…fa12`, holder and operator indexed) and the live
`isOperator` are read at **one head block** at or above the grant and any mined revoke. Logs are scanned in chunks
of 5,000 blocks, up to 400 chunks. A longer gap, a stale head, or an RPC failure blocks the token step. The
ERC-7984 `isOperator` returns a boolean, so the history establishes whose grant is active. A verified newer grant
after the run's revoke stays in place, including when it appears during the first verification.

### Allowance (`assessAllowance`)

| State | Evidence | Action |
|---|---|---|
| `not-created` / `create-failed` | createAllowance never broadcast, superseded, dropped, or reverted | none |
| `unknown` (blocked) | `createAllowance` is unresolved, the live state is unavailable, or the allowance still reads as active after a mined revoke | nothing sent. INCOMPLETE |
| `unknown` (manual) | the create receipt or live owner and agent fail to identify the run's allowance, or the revoke receipt fails to establish the expected sender and target | MANUAL |
| `revoked-externally` | live allowance already revoked, not by the run | none |
| `revoke-pending` | the run's own revoke is journaled and unresolved | observe through reads only. INCOMPLETE |
| `revoke-failed` | the run's revoke reverted | MANUAL |
| `revoked-by-run` | the run's owner-to-Stipend revoke mined, and the live allowance for the expected owner and agent is revoked | done |
| `created-by-run` | the run's allowance, live, not revoked | **revoke** |

## Cleanup (`runCleanup`)

1. The two steps are assessed and executed **independently**: an error in one is recorded and the other still runs.
2. Before each step the runner checks the fate of the run's journaled owner transactions, then reads the permission
   again before a send. An unresolved owner transaction blocks new owner sends. Pending and unknown revokes are
   observed with reads only, so they are never automatically replayed or replaced. Transactions from the operator
   and seller accounts have separate nonces.
3. The runner rechecks receipts and live state after sending a revoke and on later cleanup runs. An active allowance
   after its mined revoke or an unexplained active operator blocks completion.
4. Status: `MANUAL_CLEANUP_REQUIRED` if any step needs the owner; else `CLEANUP_INCOMPLETE` if any step is blocked;
   else `PERMISSIONS_KEPT` with `--keep-permissions`; else `CLEANUP_COMPLETE`. Instructions per step are printed and
   journaled (`run.cleanup`). The runner exits 3 unless the status is COMPLETE (or KEPT on request).
5. **Idempotent.** A re-run derives everything again and sends only what is still missing; a completed cleanup sends
   nothing ("cleanup-only resumed twice").
6. `--keep-permissions` assesses and reports, and sends nothing.
7. When a revoke reverts, the send reports INCOMPLETE and the next run reports MANUAL from its receipt. A rejected
   broadcast may still reach another RPC backend. Inspect its hash and owner nonce on an independent RPC or explorer.
   If the hash stays absent, resolve the recorded nonce manually before retrying cleanup. A receipt or proof of a
   different mined owner transaction at that nonce lets cleanup assess the permission again.

## Brief test list → tests

| Case (brief) | Test in `permissions.test.mjs` |
|---|---|
| Existing token operator grant | "existing (pre-existing) token operator grant: never revoked" |
| Temporary grant created by this run | "temporary grant created by this run + allowance: both revoked, verified, COMPLETE" |
| Grant transaction reverted | "grant transaction reverted: nothing to revoke for it; the allowance is still cleaned" |
| Grant receipt temporarily missing | "grant receipt temporarily missing (still pending): nothing sent at all (nonce safety), INCOMPLETE; later COMPLETE" |
| Grant journaled but never broadcast | "grant journaled but never broadcast: not granted, nothing revoked for it" |
| createAllowance reverted | "createAllowance reverted: no allowance to revoke; the token operator is still revoked" |
| createAllowance receipt missing | "createAllowance receipt missing (may still land): the token step is assessed and reported but NOT sent" |
| Missing AllowanceCreated event | "missing AllowanceCreated event: MANUAL for the allowance, the token operator is still revoked" |
| Allowance already revoked | "allowance already revoked (by the owner): nothing sent for it" |
| Owner externally extended permission | "owner externally EXTENDED the grant after the run: left alone, MANUAL_CLEANUP_REQUIRED" |
| Owner externally replaced permission | "owner externally REPLACED the grant (revoke then a new grant, same block as ours): left alone, MANUAL" |
| Cleanup interrupted halfway | "cleanup interrupted halfway (allowance revoked, crash before the token revoke): the re-run finishes it" |
| Cleanup-only resumed twice | "cleanup-only resumed twice: idempotent, the second run sends nothing and is COMPLETE" |
| Unknown transaction outcome | "unknown outcome of a revoke: the other revoke is not sent, INCOMPLETE"; "grant broadcast with an unknown fate and its nonce used, taker not found" |
| Cleanup RPC failure | "cleanup RPC failures: no revoke without evidence, never COMPLETE" |
| Verify no unauthorized revoke | "assessTokenOperator never proposes a revoke without the run's own grant ..."; "an AllowanceCreated event for another agent is not the run's"; "a foreign grant between the run's check and its grant"; "the owner re-grants AFTER the run's revoke" |

Additional coverage includes rejected revokes visible in a mempool, lagging RPC heads, receipt and transaction
hash mismatches, a missing or invalid zero `OperatorSet`, active permissions after mined revokes, a newer owner
grant during verification, same-block event ordering, and `--keep-permissions`.

## Limits

- The token's API exposes no expiry and no grant identity: "the grant is the run's" is established from the event
  history since `absentAtBlock`. If that history cannot be read (RPC limits, a gap longer than 2,000,000 blocks),
  the cleanup is INCOMPLETE and the owner decides.
- The cleanup cannot restore a grant that someone else made between the run's check and its own grant (the run's
  grant overwrote it). It reports MANUAL and says so.
- Revoking the allowance removes the RFQ contract's ability to pay. It does not revoke past ACL grants, which are
  permanent (`06-ACL-AND-PRIVACY.md`).
