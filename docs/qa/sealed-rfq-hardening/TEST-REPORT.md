# Sealed RFQ hardening: test report

The tests were run on 20 Dec 2026, on branch `spike/sealed-rfq` from baseline `d832ec1`, in the worktree
`stipend-rfq-spike`. The setup was Foundry 1.10.1, Node 22.13, pnpm workspace, `@fhevm/solidity` 0.14.9 and
`@fhevm/forge` 0.14.1. The fork tests used chain 97, pinned to a recent block. Every result below comes from a run.
Nothing is reported as passing without having been run.

## Summary

| Check | Command | Result |
|---|---|---|
| Solidity build | `cd contracts && forge build` | OK (lint notes only, see below) |
| Format, files this work touched | `forge fmt --check src/StipendRFQ.sol test/unit/StipendRFQ*.sol test/fork/StipendRFQFork.t.sol test/mocks/MockConfidentialToken.sol` | Clean |
| Format, whole tree | `forge fmt --check` | 4 files differ: `src/interfaces/IERC7984Legacy.sol`, `test/fork/SpikePayFork.t.sol`, `test/spike/SpikePay.sol`, `test/spike/HandleProbe.sol`. They already differed at `d832ec1` and are untouched by this work (left as is, out of scope). |
| Unit tests, all (Stipend v3 and RFQ) | `FOUNDRY_PROFILE=unit forge test` | **199 passed, 0 failed** (13 suites) |
| Fork tests, Stipend v3 and spike | `forge test --no-match-contract StipendRFQForkTest` (unit plus fork) | **222 passed, 0 failed**: 199 unit, `SpikePayForkTest` 14, `StipendForkTest` 9 |
| Fork tests, RFQ | `forge test --match-contract StipendRFQForkTest` | **13 passed**: 7 spike tests in one run, plus the 6 `test_fork_bench_*` tests (one run each; `positions` passed on a retry after a pruned-state RPC error in setUp) |
| TypeScript typecheck | `pnpm typecheck` | OK (merchant-demo, mcp, browser-check, web) |
| Lint | `pnpm lint` | OK |
| Workspace tests | `pnpm test` | OK: `packages/sdk` 137, `apps/web` 78, `packages/mcp` 23, `scripts` 24 (live-runner safety) |
| Live runner syntax | `node --check scripts/rfq-live.mjs` | OK |
| Live runner dry run (read-only, chain 97) | `node rfq-live.mjs --env <.env> --seller-keys <scratch path> --dry-run` | Exit 0. Nothing broadcast, no key file written. The log contained no key and no RPC URL, checked by a grep for every secret value without printing any. |
| Live run of the hardened bytecode | not run | Out of scope: no new transaction was authorized. Owner action, see `FINAL-HANDOFF.md`. |

The fork suites call a public RPC that prunes old state. A run that fails in setUp, or with "being pruned", is
retried at a fresh pinned block. These were RPC failures, never assertion failures. Each failed attempt is visible in
the logs.

## Unit tests by suite (199)

| Suite | Tests | Notes |
|---|---|---|
| `Stipend.t.sol` | 42 | Stipend v3, unchanged |
| `StipendACL.t.sol` | 15 | unchanged |
| `StipendSecurity.t.sol` | 23 | unchanged |
| `StipendSecurityR1c.t.sol` | 2 | unchanged |
| `StipendTripwire.t.sol` | 17 | unchanged |
| `StipendFuzz.t.sol` | 3 | unchanged (random sequences, 64 and 256 runs) |
| `StipendFaucet.t.sol` | 3 | unchanged |
| `StipendRFQ.t.sol` | 29 | Spike suite. Changes: `test_rules_open` (operator or owner as a seller now reverts), `test_rules_openNeedsABoundAllowance` (renamed: open, not settle, needs a binding), the fuzz expects the 1-unit price floor. The helper `_assertOutcome` is stricter (L-02). |
| `StipendRFQAuthorization.t.sol` | 23 | H-01 (11 + a 256-run fuzz), H-02 (11) |
| `StipendRFQAcl.t.sol` | 13 | M-01 matrix (8), inferences (3), L-01, M-03 |
| `StipendRFQEconomics.t.sol` | 26 | Pricing, quorum, zero price, orders, escrow (L-04), reentrancy |
| `StipendRFQInvariants.t.sol` | 1 (48 runs) | The 13 invariants over random sequences (see below) |
| `StipendRFQScaling.t.sol` | 2 | Ranking cost for k = 2 to 5, and correctness for k = 4 and 5 |

Baseline at `d832ec1`: 134 unit tests (105 Stipend plus 29 RFQ), and 7 RFQ fork tests. All passed.

## Invariant suite (phase 6)

`testFuzz_invariants_randomSequences` runs 48 seeds. Each seed drives up to 5 rounds:
- open 1 to 3 RFQs (by the operator or the owner);
- quote and replace;
- disrupt, at random:
  - revoke or re-approve a seller (sometimes both);
  - rebind to a new allowance;
  - cancel;
- settle every RFQ, and try a double settlement;
- roll the period over (sometimes).

The tripwire is on or off, chosen by the seed. A cleartext reference model predicts, for every settlement attempt:
- whether it must revert: no quote, a revoked or re-approved quoter, a rebind, past `settleBy`, the payment limit,
  or an expired allowance;
- otherwise, the winner, the price (with the floor), and what Stipend pays given the caps, the period spending and
  the tripwire.

After every settlement attempt, the suite checks I1 to I13 (`SECURITY-MODEL.md`):
- the winners, the tie rule, the decrypted payouts and their sum;
- that the escrow is empty;
- the ACL of every handle for the operator, the owner, Stipend, the token and the other sellers;
- the Stipend payment count, and Stipend's lifetime spending against the model;
- the tripwire lock;
- that a failed settlement changes nothing.

Mutation check (each mutant applied by hand to `StipendRFQ.sol`, then reverted):

| Mutant | Result |
|---|---|
| Ties go to the higher index (`le` replaced by `lt` in the 3-seller network) | Killed: I2 |
| The seller-epoch check is dropped (a re-approved seller counts again) | Killed: "settled although a rule forbids it" |
| Every seller is forwarded `received` (no `select`) | Killed: I3/I12 |
| L-02 helper check: the forward to seller 2 is dropped | 21 failures in the RFQ unit suites |

## Live-runner tests (M-02, M-04): 24 node tests

`scripts/test/live-safety.test.mjs` runs against a fake chain (no network). It covers:
- the happy path;
- a lost response with the bytes accepted;
- nonce too low, either because our transaction was mined or because a foreign one took the nonce;
- replacement underpriced;
- already known;
- a receipt timeout, while pending or after a drop;
- the RPC down for every broadcast;
- the lagging-RPC duplicate scenario found in the phase 4 review;
- a taker that cannot be found;
- a lost broadcast that is provably superseded;
- failed reads while deciding, and on resume;
- flaky receipt reads;
- resume when the transaction was mined, unknown, or superseded;
- dry run and fatal errors;
- `classifySendError`;
- refusal verdicts: PASS, FAIL on another account, handle or contract, INCONCLUSIVE on missing fields, timeouts,
  rate limits, relayer and SDK errors, or a missing value;
- agreement with the on-chain ACL;
- sanitizing (keys with and without `0x`, RPC credentials, paths and queries).

`findNonceTx`, the on-chain proof used before a rebuild, was checked read-only on chain 97: it found the owner's
nonce 128 in block 149,424,002, 62,491 blocks back, in 33 reads.

## Lint notes (`forge lint src/StipendRFQ.sol`)

| Note | Assessment |
|---|---|
| `block-timestamp` (5) | Deadlines and windows measured in hours or days. Validator drift of seconds is irrelevant. |
| `require-revert-in-loop` (8) | Input validation over at most 3 sellers. Reverting the whole call is intended. |
| `missing-zero-check` (2) | `operator = 0` is allowed on purpose: it disables the operator. |
| `reentrancy-events` (3), `non-reentrant-not-first` (2) | `settle` and `recoverStrayBalance` are `nonReentrant`. The status is set before any external call. `submitQuote` calls only the FHE host and Stipend views. |
| `calls-loop` (1) | The forward to at most 3 sellers. A reverting forward reverts the settlement (tested, atomic). |
| `unsafe-typecast` (1) | `uint8(idx.length)` with `idx.length <= 3` |
| `uninitialized-local` (1) | A counter that starts at 0 by design |

## Not run

- **A live run of the hardened bytecode.** No broadcast was authorized.
- **Real (non-cleartext) FHE.** The fork runs the FHE operations in cleartext on the host contracts at the real
  addresses. The spike showed that its HCU accounting matches the real `HCULimit` meter, but decryption through
  the KMS and relayer was only exercised in the 19 Dec 2026 live run.
