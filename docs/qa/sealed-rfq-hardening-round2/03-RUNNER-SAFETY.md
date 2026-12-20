# Round 2: live runner safety (R2-H01, R2-M01)

This document covers the live runner `scripts/rfq-live.mjs` and its libraries: `scripts/lib/run-journal.mjs` (new),
`scripts/lib/live-safety.mjs` (changed) and `scripts/lib/permissions.mjs` (new, see `05-PERMISSION-LIFECYCLE.md`).
Round 2 sent **no** transaction: every behaviour below is tested with mocks, a file journal in a temporary
directory, or the real runner process against a fake JSON-RPC server on 127.0.0.1 (`scripts/test/rfq-live-cli.test.mjs`).

## 1. The round 1 failure (R2-H01), reproduced and closed

Round 1 printed the journal path relative to the repository (`scripts/results/journal/<file>`) while the runner
resolved `--journal` against the working directory. A run started from `scripts/` and resumed from `scripts/` with
the printed path therefore opened `scripts/scripts/results/journal/<file>`, which did not exist. The round 1
`fileJournal()` then created an **empty** journal and the resume started a new session: a second deployment,
allowance, funding, RFQs and payments. `--cleanup-only` could report success while cleaning nothing.

Fixed by:

| Rule | Where | Test |
|---|---|---|
| A path typed on the command line is resolved against the directory it is typed in (`--journal`, `--seller-keys`, `--env`, `--results-dir`) | `resolveJournalPath` | `run-journal.test.mjs` "path: a relative --journal is resolved against the working directory" |
| A new run's journal path is always **absolute**, and the console prints that absolute path | `resolveJournalPath`, runner log `NEW run ... Journal (absolute path ...)` | "path: a new run gets an absolute path, whatever the working directory"; CLI "new run from the repository root, resumed from scripts/ with the printed path" and the reverse |
| New run and resume are separate modes: **giving `--journal` means resume**; without it, a new run | `resolveJournalPath` | CLI tests above |
| A resume never creates a file: missing, empty, invalid JSON, truncated, wrong schema or version, malformed entries, legacy (round 1) → refused, exit 66, before any RPC call and before signing | `openJournal`, `parseJournal` | "resume: missing, empty, invalid JSON, truncated ..."; CLI "missing, empty, invalid JSON, truncated, legacy: refused before any RPC call, never signed" and "the round 1 failure ... is MISSING, not a new empty journal; zero RPC calls" |
| `--cleanup-only` needs `--journal` and a valid journal; it never creates one | argument parsing, `openForResume` | CLI "--cleanup-only without a journal is refused (and never creates one)" |
| Results files (committed evidence) hold a repository-relative or redacted journal path, never an absolute local path or the host name; the console shows the absolute path for copy-paste | `repoRel`, `cleanForFile` | CLI "results files hold a repository-relative or redacted journal path"; "review M1: an error carrying local paths and the host name is redacted" |

The fake JSON-RPC server used by the CLI tests answers only `eth_chainId`, the HCU allowlist read, `isOperator` and
`eth_getBalance`, and **refuses every other method, including `eth_getTransactionCount` and
`eth_sendRawTransaction`**. A test that expects "nothing signed" also asserts that no such method was requested.

## 2. Persistence before broadcast

`sendSafely` (`scripts/lib/live-safety.mjs`) keeps the round 1 M-04 behaviour (sign locally, journal the signed
bytes, re-send the same bytes, use a new nonce only when another transaction provably took the old one) and adds:

1. **Atomic writes** (`atomicWrite`): write a temp file in the same directory, `fsync` it, `rename` over the journal,
   `fsync` the directory, then read the file back and compare. A failure at any point throws `PERSIST`, and the
   in-memory entry is rolled back. Tested by injecting failures in `writeSync`, `fsyncSync` and `renameSync`, and a
   read-back that differs: the old journal stays intact and valid.
2. **Exclusive create** (`atomicCreate`, via `link`): a new run never overwrites an existing journal (`EXISTS`).
3. **Rejected broadcasts** (final review L2): when the node refuses fresh bytes outright (insufficient funds,
   execution reverted, intrinsic gas) and no earlier broadcast of them had an unknown fate, the entry is journaled as
   `rejected` with its bytes dropped. Like `superseded`, it binds nothing and never blocks a cleanup; a resume
   re-signs it, but only after looking up its hash: a receipt, a pending transaction or a used nonce is followed
   instead (a relay may have fanned the bytes out). Bytes that may have reached a node are never declared rejected.
4. **Two-step broadcast marker:** the signed entry is written with `broadcastAttempted: false`, then rewritten with
   `broadcastAttempted: true`, and only then are the bytes sent. If either write fails, nothing is broadcast
   ("no broadcast when the journal cannot persist the signed transaction"). A crash between the two writes leaves
   proof that the bytes never left the process (`never-broadcast`).

## 3. Session identity (R2-M01)

### Manifest

A journal is `{schema: "stipend.rfq-live.journal", version: 2, manifest, params, run, entries}`. The manifest holds:

| Field | Immutable | Content |
|---|---|---|
| `runId`, `createdAt` | yes (identity) | random UUID, ISO time |
| `chainId` | yes | 97 |
| `owner`, `operator` | yes | addresses derived from the keys (the keys are never stored) |
| `sellers` | yes, **order matters** | the 3 seller addresses |
| `stipend`, `token`, `faucet` | yes | contract addresses |
| `rfqArtifact` | yes for a resume | `{contract: "StipendRFQ", creationBytecodeKeccak}` of `contracts/out` |
| `config` | yes for a resume | runner version `rfq-live/2`, seller funding, allowance parameters, grant length, policy, quote and settle windows, the 4-RFQ plan with quotes and expected winners |

Addresses are compared case-insensitively. A `--cleanup-only` compares the owner side only (chain, owner, operator,
sellers when seller keys are given, Stipend, token, faucet): it sends only owner transactions to Stipend and the
token, so it does not need the same build or plan. No private key, RPC URL or secret is ever written to the
journal (tested: "a journal file never contains a private key or an RPC URL").

Mutable values that are part of journaled calldata (`params`: allowance expiry, quote deadline, grant end) are
recorded once and **reused** on resume, so a re-signed transaction has the same intent.

### Checks before any write

1. Arguments are parsed; an unknown flag or a flag without its value exits 64 before anything else.
2. On resume or cleanup the journal is resolved to its real path, **locked**, opened and checked against the
   current manifest. A mismatch exits 66 naming the differing fields.
3. The live RPC chain id is read and compared with 97 and with the journal **before any write, including
   `--cleanup-only`**. A new run creates its journal only after this check (and never in `--dry-run`).

Tests: wrong chain, owner, operator, a different seller, a different seller order, token, Stipend, RFQ artifact or
run configuration are each refused, for resume and cleanup (`run-journal.test.mjs` manifest tests, CLI tests with
zero RPC calls where the journal can be rejected offline).

### Intent binding

Every journal entry stores `intent` (the account, chain, target or deployment, function and arguments, value; the
quote is recorded as a plaintext descriptor, the encrypted bytes are not) and `intentHash = sha256(canonical(intent))`.

- A non-superseded entry with the same label but another `intentHash` throws `MISMATCH` **before any read or send**
  ("intent: a journaled entry with the same label but another intent is refused").
- Before re-broadcasting journaled bytes, `verifySigned` parses the raw transaction and checks the recovered signer,
  chain id, `to` and function selector against the intent.
- A receipt is accepted only through `verifyReceipt`: `from` is the journaled account, `to` is the journaled target,
  and a deployment's address equals the journaled RFQ address. A receipt from another account or contract is never
  accepted and leaves the journal unchanged.
- A `superseded` entry (its nonce provably taken by another transaction, so it can never land) binds nothing: the
  operation is re-signed with its current intent (review L3).

## 4. Concurrency

`acquireLock` creates `<journal>.lock` with `O_EXCL` (`wx`) and records pid, host and time. A second runner on the
same journal exits 66 (`LOCKED`) and names the holder and whether that process is still running. **A lock is never
broken automatically**, even when the holder is dead: the message tells the operator to delete the `.lock` file by
hand after checking. A symlink or a second hard link to the journal is refused, so one lock always guards one file.
The lock is released on normal exit and on errors (tested with two real runner processes).

## 5. Error paths

| Situation | Behaviour | Exit |
|---|---|---|
| Usage error | nothing read or written | 64 |
| `JournalError` at start-up (missing, empty, corrupt, legacy, schema, manifest mismatch, locked, exists) | nothing signed; a results file only if this run's journal was open and locked | 66 |
| `JournalError` mid-run (persist failure; journaled bytes or receipt not matching the intent) | no automatic cleanup; the runner prints whether the run's permissions may be live and the `--cleanup-only` command | 66 |
| `TransactionOutcomeUnknown` (a broadcast whose fate is not known) | no automatic cleanup (it could race the unknown transaction's nonce); prints the exact resume command | 1 |
| Any other failure after setup | cleanup runs (assessment first; see `05-PERMISSION-LIFECYCLE.md`), status printed and saved | 1 |
| Some refusal only INCONCLUSIVE | | 2 |
| Cleanup not complete (INCOMPLETE or MANUAL_CLEANUP_REQUIRED) | instructions printed and saved in the journal (`run.cleanup`) | 3 |

## 6. Simulation coverage

| Scenario (brief, Phase 4) | Test |
|---|---|
| New run | CLI "new run from the repository root ..." (journal created after the chain check), dry run tests |
| Interrupted run, valid resume | `run-journal.test.mjs` "interrupted run resumed from the file journal: no duplicate funding, deployment, allowance or RFQ" (each operation signed exactly once) |
| Invalid resume | CLI missing / empty / corrupt / truncated / legacy / foreign; zero RPC calls, never signed |
| Nonce conflict | `live-safety.test.mjs` "nonce too low because ANOTHER transaction used the nonce", "... OUR earlier broadcast was mined" |
| Already known | "already known: waits on the known hash" |
| Replacement underpriced | "replacement underpriced: waits until the other transaction is mined, then rebuilds" |
| RPC lag | "lagging RPC: our lost broadcast was mined ...", "lagging RPC and the taker of the nonce cannot be found"; permissions "a lagging RPC whose head is below the grant block" |
| Receipt timeout | "receipt timeout while still pending", "receipt timeout and the transaction vanished" |
| Missing receipt | permissions "grant receipt temporarily missing", "createAllowance receipt missing" |
| Dropped transaction | "a lost broadcast whose nonce was provably taken ...", permissions "grant dropped" |
| Duplicate logical operation | "intent: a journaled entry with the same label but another intent is refused"; "resume from the journal: a mined operation is not sent again" |
| Partial cleanup | permissions "cleanup interrupted halfway ...: the re-run finishes it" |
| Cleanup-only | CLI "valid cleanup-only", permissions "cleanup-only resumed twice: idempotent" |
| Externally changed permission | permissions "owner externally EXTENDED / REPLACED / revoked", "a foreign grant between ...", "the owner re-grants AFTER the run" |
| Wrong chain | CLI "wrong chain: a new run and a cleanup-only stop before any journal or write" |
| Wrong account | CLI "wrong owner, wrong operator, other seller, other seller order"; "intent: journaled bytes that are not this account"; "a receipt from another account or contract is never accepted" |
| Corrupted journal | "resume: ... invalid JSON, truncated ..." |
| Concurrent runner | CLI "concurrent runners on one journal", "a lock left by a crashed runner is never broken automatically" |
| No signing on invalid input | every CLI refusal test asserts no signing method was requested |

## 7. Residual limits

- The live runner has still never run on chain 97 with the round 2 code. The tests use mocks and a fake RPC.
- `findNonceTx` (used to prove a nonce was taken by another transaction) scans recent blocks; when it cannot find the
  taker, the runner stops with `TransactionOutcomeUnknown` rather than guess. That is safe but can require a manual
  look at the account's history on a block explorer.
- The lock relies on the local filesystem's `O_EXCL`. Two machines sharing one journal over a network filesystem are
  not a supported setup.
- A journal holds signed raw transactions. They contain no key, but anyone holding the file could broadcast a
  not-yet-mined one. Keep the journal local (it is git-ignored under `scripts/results/journal/`).
