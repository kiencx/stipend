# Round 2: test report

All runs on 20 Dec 2026, macOS (Darwin 25.3), on the `spike/sealed-rfq` worktree. The fork suites ran on the
contract code of `a7c6195`; the final-review fixes after it change only a unit-test assertion and the runner scripts,
so the unit suite, the scripts tests, `pnpm test`, typecheck and lint were re-run on them (the rows below are from
that re-run; fork rows from `a7c6195`, whose contract and fork-test code is unchanged since). Raw output, sanitized (no local paths, no RPC URL),
is in `artifacts/`.

## Tool versions

| Tool | Version |
|---|---|
| Foundry (`forge`) | 1.10.1 |
| solc | 0.8.27 (optimizer 800 runs, cancun) |
| `@fhevm/solidity` / `@fhevm/forge` | 0.14.9 / 0.14.1 |
| Node | 22.13.0 |
| pnpm | 10.3.0 |
| viem (scripts) | 2.58.13 |
| `@zama-fhe/sdk` (scripts) | 3.9.2 |

## Results

| Suite | Command | Passed | Failed | Skipped | Duration (wall) | Artifact |
|---|---|---|---|---|---|---|
| Solidity unit (13 suites, includes fuzz and invariants) | `cd contracts && FOUNDRY_PROFILE=unit forge test` | **216** | 0 | 0 | 23 s | `forge-unit.txt` |
| Solidity full except the RFQ fork suite (unit + `StipendForkTest` 9 + `SpikePayForkTest` 14) | `cd contracts && forge test --no-match-contract StipendRFQForkTest` | **239** | 0 | 0 | 91 s | `forge-full-except-rfq-fork.txt` |
| RFQ fork suite, run 1 | `cd contracts && forge test --match-contract StipendRFQForkTest -vv` | 12 | 1 (RPC) | 0 | 262 s | `forge-rfq-fork-run1.txt` |
| RFQ fork, rerun of the failed test | `forge test --match-test test_fork_hcuAndGas -vvvv` (also matches `..._tripwire`) | 2 | 0 | 0 | 93 s | `forge-rfq-fork-rerun-test_fork_hcuAndGas-excerpt.txt` |
| RFQ fork suite, run 2 | same as run 1 | **13** | 0 | 0 | 262 s | `forge-rfq-fork-run2.txt` |
| Scripts (`node --test`) | `cd scripts && node --test test/*.test.mjs` | **103** | 0 | 0 | 36 s | `node-scripts-tests.txt` |
| of which `live-safety.test.mjs` (round 1, unchanged) | | 24 | 0 | 0 | | |
| of which `run-journal.test.mjs` (new) | | 22 | 0 | 0 | | |
| of which `permissions.test.mjs` (new) | | 35 | 0 | 0 | | |
| of which `rfq-live-cli.test.mjs` (new, real runner against a fake RPC) | | 22 | 0 | 0 | | |
| Workspace tests | `pnpm test` | SDK **137**, web **78**, MCP **23**, scripts **103** | 0 | 0 | 38 s | `pnpm-test.txt` |
| Typecheck | `pnpm typecheck` | all 6 projects | 0 | | 11 s | `pnpm-typecheck.txt` |
| Lint | `pnpm lint` | pass | 0 | | 7 s | `pnpm-lint.txt` |
| Syntax | `node --check scripts/rfq-live.mjs`, and each `scripts/lib/*.mjs` | pass | 0 | | | |
| Build | `cd contracts && forge build` | pass | | | | |
| Format | `forge fmt --check` on every `.sol` file changed since `0975c51` | pass | | | | |

Counts are per suite and are not added across overlapping runs: the 216 unit tests are inside the 239; the scripts'
103 appear in both the `node --test` run and `pnpm test`.

**Blocked:** none. **Not run:** live chain tests (no transaction allowed this round); `pnpm test:network`,
`e2e:testnet`, `web:e2e` (network or browser end-to-end flows outside this scope).

### The one failure

Run 1 of the RFQ fork suite failed `test_fork_hcuAndGas` with `EvmError: Revert`. The log shows the RPC error
`overlay block source is being pruned; retry with a fresh reader` on a storage read of a chain-97 contract at fork
block 149,515,999 (`forge-rfq-fork-run1.txt`, line 4). The test passed on rerun and in run 2 (13/13). It is an RPC
infrastructure failure, not a code failure. All 38 `BENCH` rows printed in run 1 completed with their assertions.

## Round 1 baseline versus now

| Suite | Round 1 (`0975c51`) | Round 2 | Difference |
|---|---|---|---|
| Solidity unit | 199 | 216 | +17: 11 `test_R2M03_*`, 2 `test_R2L01_*`, 2 `test_R2L02_*`, 2 `test_R2L03_*` |
| Excluding the RFQ fork suite | 222 | 239 | +17 (same) |
| RFQ fork | 13 | 13 | 0 |
| SDK / web / MCP | 137 / 78 / 23 | 137 / 78 / 23 | 0 |
| Scripts | 24 | 103 | +79 (22 + 35 + 22 new; the 24 unchanged) |

## Per-suite unit counts

`Stipend` 42, `StipendSecurity` 23, `StipendTripwire` 17, `StipendACL` 15, `StipendFaucet` 3, `StipendSecurityR1c` 2,
`StipendFuzz` 3, `StipendRFQ` 29, `StipendRFQEconomics` 41, `StipendRFQAuthorization` 25, `StipendRFQAcl` 13,
`StipendRFQScaling` 2, `StipendRFQInvariants` 1.

## Fuzz and invariant runs

| Test | Runs |
|---|---|
| `testFuzz_winnerAndPayouts` | 256 |
| `testFuzz_H01_noRevokedSellerIsEverPaid` | 256 |
| `testFuzz_singlePayment` (Stipend) | 256 |
| `testFuzz_randomSequence`, `testFuzz_randomSequenceTripwire` (Stipend) | 64 each |
| `testFuzz_invariants_randomSequences` (RFQ stateful invariants I1 to I13) | 48 sequences of up to 5 rounds |

## Fork configuration

Read-only fork of chain 97 at the latest block (the `BSC_TESTNET_FORK_BLOCK` pin was not set). The RPC URL was loaded
from the owner's environment file into the process environment only, never printed, and every output line was passed
through a filter that replaces URLs. Real deployed Stipend v3 and cUSDCMock; the real `HCULimit` address with the
`@fhevm/forge` host code. No transaction was broadcast.

## Pre-existing issues

- Four pre-existing `forge fmt` diffs in files outside this work (recorded in round 1) are unchanged.
- `node --test test/` (a directory argument) does not work on Node 22; use `node --test test/*.test.mjs` (the
  scripts package's `test` script already does).
- The public chain-97 RPC occasionally prunes recent overlay state under load (the run 1 failure above).

## Limitations

- No live chain evidence for the round 2 runner or the round 2 bytecode. The runner is validated with mocks, file
  journals in temporary directories and the real runner process against a fake JSON-RPC that refuses every write
  and nonce method.
- The fake RPC does not exercise the Zama relayer or the SDK decryption path (unchanged since round 1).
- The stateful invariant suite does not generate `orderRef` operations; `releaseOrder` is covered by the 11
  targeted `test_R2M03_*` tests.
- Fork gas is not real gas (`08-HCU-GAS-BENCHMARK.md`).
- `submitQuote` first-quote fork gas differed by 24 between run 1 (420,386) and run 2 (420,362) at different fork
  blocks; every other row was identical.
- One CLI test uses the default `scripts/results` directory and deletes exactly the files it created; it may leave
  the empty, git-ignored `scripts/results/journal/` directory.
