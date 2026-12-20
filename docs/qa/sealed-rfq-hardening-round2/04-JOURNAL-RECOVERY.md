# Round 2: journal recovery

How to recover a live run from its journal, and what the runner refuses. Implementation:
`scripts/lib/run-journal.mjs`; tests: `scripts/test/run-journal.test.mjs`, `scripts/test/rfq-live-cli.test.mjs`.

## Where the journal is

- A new run writes `<results-dir>/journal/rfq-live-<timestamp>.json`; `<results-dir>` defaults to
  `scripts/results`. The directory is git-ignored: the journal holds signed transactions and stays local.
- The runner prints the journal's **absolute** path when the run starts (`NEW run <runId>. Journal (absolute path;
  resume with --journal and exactly this path): ...`) and again on `TransactionOutcomeUnknown` (`resume: --journal ...`).
- Results files (`scripts/results/rfq-live-<timestamp>.json` or `.partial.json`) record the journal path relative to
  the repository, never the absolute path.

## Entry lifecycle

Each logical operation (a label such as `deploy StipendRFQ` or `seller 1: submitQuote A`) has at most one entry:

| Status | Meaning | On resume |
|---|---|---|
| `signed`, `broadcastAttempted: false` | signed and persisted, the bytes never left the process | the same bytes are checked (`verifySigned`) and broadcast |
| `signed`, `broadcastAttempted: true` | the bytes may have reached the network | receipt looked up; if absent, the **same bytes** are re-broadcast; a new nonce only if another transaction provably took this one |
| `mined` / `reverted` | receipt verified (`from`, `to`, deployment address) | never sent again |
| `superseded` | its nonce was provably taken by another transaction, so it can never land | re-signed with the current intent |
| `rejected` | a backend refused the transaction, but another backend may have received it | preserve intent and reconcile the original hash and nonce before retrying |

**Round 3 recovery rules.** The table describes ordinary run operations. A cleanup revoke that may already have
left the process must be observed without sending it again. Use `--cleanup-only` to reassess it. If no receipt or
nonce evidence emerges, check the permission and transaction history manually before deciding how to proceed.

For an ordinary rejected operation, the runner can reuse its exact signed bytes when the nonce is still free.
An old journal may lack these bytes. In that case, wait for a receipt or a confirmed different transaction at the
same nonce. A missing RPC result alone cannot authorize another signature. Never copy signed bytes into a report.

Every entry carries `intent` and `intentHash`. A resume whose current intent differs from the journaled one for the
same label stops with `MISMATCH` before any read or send (unless the entry is `superseded`).

## Decision table

| Situation | What to do | What the runner does |
|---|---|---|
| The run stopped with `TransactionOutcomeUnknown` | Look up the printed hash on a block explorer. Wait until it is mined or clearly gone. Then re-run with `--journal <the printed path>` | Resumes: follows mined entries, re-sends the same bytes for unresolved ones, never rebuilds without proof |
| The process crashed or was killed | Check that no runner is still running. Delete `<journal>.lock` by hand only then. Re-run with `--journal` | Lock refused until removed; resume as above |
| `LOCKED` | Another runner holds the journal, or one crashed. The message says the pid, host and whether it is running | Never breaks the lock |
| `MISSING` | Wrong path. Use the absolute path the runner printed (or a path valid from the directory you type in) | Never creates a journal on resume |
| `EMPTY`, `CORRUPT` (invalid or truncated JSON), `SCHEMA` | Do not edit the file to "fix" it. Inspect it with `--inspect-journal` if it parses; otherwise check the owner's, operator's and sellers' transactions on a block explorer and clean up by hand (see `10-LIVE-VALIDATION-RUNBOOK.md`, manual cleanup) | Refuses before any RPC call (exit 66) |
| `LEGACY` (round 1 journal, no schema or manifest) | Follow the printed recovery: `--inspect-journal`, check each hash, revoke by hand what that run granted, start a new run without `--journal` | Refuses resume and cleanup; leaves the file untouched |
| `MISMATCH` (manifest) | Use the same `.env` keys, `--seller-keys` file and `contracts/out` build as that run. A run whose build or plan changed cannot be resumed; it can still be cleaned up (`--cleanup-only` checks only the owner side) | Refuses, naming the differing fields |
| `EXISTS` | A new run never overwrites a journal: run again (a new timestamp) | |
| `PERSIST` | Disk full, read-only directory, or a failed read-back. Fix the disk, then resume with `--journal` | Nothing was broadcast for the entry that failed to persist |
| A `.tmp-*` file next to the journal | A crash during the atomic write. If the journal opens, the temp file can be deleted. If the runner reports a second hard link, compare the two files, keep the journal, delete the temp | |

## Resume versus cleanup

- `--journal <file>`: resume the run. Refused if the journal already contains `cleanup:` revocation entries (a run
  whose permissions were already revoked cannot continue).
- `--journal <file> --cleanup-only`: only assess and revoke what that run granted (see `05-PERMISSION-LIFECYCLE.md`).
  Seller keys are optional. Idempotent: re-running sends only what is still missing.
- `--journal <file> --dry-run`: read-only check of the journal against the current configuration and chain. No lock,
  nothing signed.
- `--inspect-journal <file>`: read-only listing of entries (labels, status, hashes, nonces; no signed bytes). No keys,
  no network.

## Not automated

- Choosing to abandon a journal. The runner never discards a journal and starts over: start a new run explicitly
  without `--journal` after cleaning up the old one.
- Editing a journal. Not supported; any edit that breaks the schema or intent hashes is refused.
