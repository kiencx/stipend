# Live validation runbook (chain 97, BSC Testnet)

For the owner. Round 2 sent no transaction: this runbook is for the **first** live run of the hardened bytecode
with the round 2 runner. It spends a small amount of tBNB (testnet) and the owner's test cUSDCMock. It does not touch
Stipend v3's deployment or any production setting. Runner: `scripts/rfq-live.mjs`; background:
`03-RUNNER-SAFETY.md`, `04-JOURNAL-RECOVERY.md`, `05-PERMISSION-LIFECYCLE.md`.

## 1. Preflight

1. Work in the `spike/sealed-rfq` checkout. `git status` clean; note `git rev-parse HEAD`.
2. Tools: Node >= 22.12, pnpm 10, Foundry 1.10.x. `pnpm install` done.
3. Build the contracts once: `cd contracts && forge build`. The journal records the keccak of the StipendRFQ creation
   bytecode from `contracts/out`; **do not rebuild between a run and its resume** (a different build is refused).
4. Checks (no network writes):
   ```sh
   cd contracts && FOUNDRY_PROFILE=unit forge test        # expect 219 passed
   cd ../scripts && node --test test/*.test.mjs
   node --check rfq-live.mjs
   ```
5. The `.env` file (default `<repo>/.env`, or `--env <file>`) must define `DEPLOYER_PRIVATE_KEY` (owner),
   `SPIKE_AGENT_PRIVATE_KEY` (operator), `SPIKE_MERCHANT_PRIVATE_KEY` (seller 0) and
   `BNB_SMART_CHAIN_TESTNET_RPC_URL`. The runner never prints or writes them.
6. The seller keys file (`--seller-keys`, two extra seller keys) must be **outside the repository**. Reuse the file
   of the 19 Dec 2026 run if it exists (same sellers); otherwise the runner generates it (mode 600) on the first real
   run. Back it up: a resume needs the same file.
7. The HCU allowlist on chain 97 must be off (the runner checks `isAllowlistActivated` and stops if it is on).
8. The RPC must serve `eth_getLogs` over ranges of 5,000 blocks (the cleanup reads the token's `OperatorSet` history in
   such chunks). An RPC with a lower cap makes the token step `CLEANUP_INCOMPLETE` (safe, but then the owner decides
   by hand). The dry run does not exercise this.

## 2. Balances and cost

Gas price on chain 97 has been 0.1 gwei. Estimates from the fork gas and the 19 Dec 2026 receipts (fork gas is not
real gas; see `08-HCU-GAS-BENCHMARK.md`):

| Account | Transactions | Estimated gas | Estimated tBNB at 0.1 gwei | Recommended balance |
|---|---|---|---|---|
| Owner | deploy, faucet claim (if due), token operator grant (if missing), createAllowance, setTripwire, bindAllowance, setSellers, setPolicy, seller funding (0 to 3), cleanup revokes (1 or 2) | about 5M | about 0.0005, plus 0.0015 per funded seller | **0.01** |
| Operator | 4 `openRfq`, 4 `settle` | about 11M | about 0.0011 | **0.003** |
| Each seller | 4 `submitQuote` | about 1.7M | about 0.00017 | 0.0008 (below that the owner funds 0.0015) |

The owner also needs **at least 5.00 cUSDCMock** (the runner decrypts the balance and stops below that; the faucet
claim adds 100 when due). The run pays 4.65 cUSDCMock in total (2.75 + 1.90) to two sellers.

## 3. Dry run (read-only)

```sh
cd scripts
node rfq-live.mjs --env <path to .env> --seller-keys <file outside the repo> --dry-run
```

Expect: chain 97, the HCU allowlist off, balances printed, `wouldFundSellers`, `wouldGrantTokenOperator`, the
transaction list and `journalWouldBe` (an absolute path). Nothing is signed; no journal or seller key file is
created; exit 0.

## 4. Live run

```sh
cd scripts
node rfq-live.mjs --env <path to .env> --seller-keys <file outside the repo>
```

- At start the runner prints `NEW run <runId>. Journal (absolute path; resume with --journal and exactly this path): <path>`.
  **Copy that path.** The journal is `scripts/results/journal/rfq-live-<timestamp>.json` (git-ignored, local only).
- Results: `scripts/results/rfq-live-<timestamp>.json` (a new file; the archived `scripts/results/rfq-live.json`
  of the 19 Dec 2026 run is never overwritten). On a failure, `...-<timestamp>.partial.json`.
- Do not run two runners on the same journal (the second is refused with `LOCKED`).

### Expected transactions

| Step | Count |
|---|---|
| Seller funding | 0 to 3 (only sellers below 0.0008 tBNB) |
| Deploy StipendRFQ | 1 |
| Faucet claim | 0 or 1 (if not claimed in the last 24 h) |
| Token operator grant `setOperator(Stipend, now + 1 day)` | 0 if Stipend is already the owner's operator (left alone, never revoked), else 1 |
| createAllowance (agent = the new RFQ; per payment 5.00, period 20.00, 10 payments per period, expiry 2 days), setTripwire, bindAllowance, setSellers, setPolicy | 5 |
| openRfq A, D, B, C | 4 |
| submitQuote (3 sellers × 4 RFQs) | 12 |
| settle | 4 |
| Cleanup: revoke the allowance; revoke the token operator only if this run granted it and it is still provably the run's | 1 or 2 |
| **Total** | **27 to 33** |

### Expected payments and values

| RFQ | Pricing | Quotes (seller 0 / 1 / 2) | Expected |
|---|---|---|---|
| A | second | 3.10 / 2.40 / 2.75 | seller 1 wins, paid **2.75** (p2) |
| D | first | 1.90 / 2.60 / 2.20 | seller 0 wins, paid **1.90** |
| B | second | 7.00 / 6.50 / 8.00 | over the 5.00 cap: everyone gets 0, the **tripwire trips** |
| C | second | 3.00 / 3.50 / 2.90 | within caps, but the period is locked: everyone gets 0 |

Decrypted checks: each seller's payouts and its own quotes; the owner's escrow receipts (2.75, 1.90, 0, 0), winner
flags, `spentInPeriod` = `lifetimeSpent` = 4.65, tripwire state.

### Expected ACL refusals

Each must be **PASS**: the SDK's `NotEntitledError` for that account, handle and contract, **and**
`persistAllowed == false` on chain:

1. operator on a quote; 2. operator on the escrow receipt; 3. owner on a quote; 4. seller 0 on seller 1's quote;
5. seller 0 on the winner's payout; 6. seller 0 on the escrow receipt.

A timeout, RPC, relayer or SDK error is **INCONCLUSIVE** (exit 2), never PASS.

## 5. Exit codes

| Exit | Meaning | Next step |
|---|---|---|
| 0 | every check and refusal PASS, cleanup COMPLETE (or kept on request) | post-run verification (section 8) |
| 1 | a check failed, or `TransactionOutcomeUnknown` | read the message; for an unknown outcome see section 6 |
| 2 | some refusal INCONCLUSIVE | re-run the decryption later; not a pass |
| 3 | cleanup INCOMPLETE or MANUAL_CLEANUP_REQUIRED | section 7 |
| 64 | usage error | nothing was done |
| 66 | journal error | at start-up (missing, empty, corrupt, legacy, foreign, locked, exists): nothing was signed, see `04-JOURNAL-RECOVERY.md`. **Mid-run** (a write that did not persist, journaled bytes or a receipt that do not match the intent): no automatic cleanup was attempted and the runner prints "permissions granted by this run may be live"; fix the cause (disk), then run `--journal <path> --cleanup-only` |

## 6. Safe resume

Only after a stop with an unknown outcome, a crash or a lost connection:

1. Look up the last printed transaction hash and its nonce on a block explorer or independent RPC. For an
   interrupted cleanup, follow section 7.
2. Make sure no runner process is still running. If a `<journal>.lock` remains from a crashed process, delete it by
   hand.
3. Resume with the **same** `.env`, seller keys file and build:
   ```sh
   cd scripts
   node rfq-live.mjs --env <path to .env> --seller-keys <same file> --journal <absolute journal path> --dry-run   # read-only check
   node rfq-live.mjs --env <path to .env> --seller-keys <same file> --journal <absolute journal path>
   ```
Resume uses the journal for the same session and reuses verified mined receipts. Use the cleanup-only command in
section 7 to check an interrupted revoke.

## 7. Cleanup only

```sh
cd scripts
node rfq-live.mjs --env <path to .env> --journal <absolute journal path> --cleanup-only
```

Checks the chain and the owner side of the manifest, then revokes only what that run granted and can still prove
is its own. Idempotent: run it again until `CLEANUP_COMPLETE`. `--keep-permissions` on a run leaves both
permissions in place (status `PERMISSIONS_KEPT`); run `--cleanup-only` later.

When a revoke reverts, the send reports `CLEANUP_INCOMPLETE`. The next `--cleanup-only` reads the reverted receipt
and reports `MANUAL_CLEANUP_REQUIRED` if the permission still needs attention. Pending and unknown revokes are
observed through reads. Cleanup uses a fresh permission assessment before a new send and never automatically
replays or replaces an unresolved revoke.

A rejected revoke may have reached another backend. Check its hash and recorded owner nonce on an independent RPC
or explorer. Wait for the receipt if the transaction is pending. If the hash stays absent and the nonce remains
unresolved, resolve that nonce manually before rerunning cleanup. A different mined owner transaction at that
nonce lets the runner reassess the permission. A mined revoke with an unavailable or unexplained live state
calls for a new cleanup-only read after the RPC recovers.

A valid mined token revoke can coexist with a newer owner grant. Cleanup leaves the newer grant in place when
`OperatorSet` history explains the current active operator.

### Manual cleanup is needed when

The runner reports `MANUAL_CLEANUP_REQUIRED` with a reason. It happens when:
- the token operator grant changed after the run's grant (extended, replaced, or another `OperatorSet` between the
  run's check and its grant, or between its grant and its revoke): the current grant is not provably the run's;
- a revoke reverted, or its mined receipt does not prove the expected revoke;
- the createAllowance receipt has no single `AllowanceCreated` event naming the owner and the run's RFQ, or the live
  allowance's owner or agent differs;
- the journal is legacy, corrupt or empty (no automatic cleanup at all).

Before a manual send, resolve any outstanding owner transaction and verify the permission on a block explorer.
Use `Stipend.revoke(<allowance id>)` for the verified run allowance. Use `cUSDCMock.setOperator(Stipend v3, 0)`
only after checking the grant's event history and deciding the current grant is unwanted.

## 8. Post-run verification

1. Results file: `failures` empty, `inconclusive` empty, every refusal `PASS`, `permissions.status` =
   `CLEANUP_COMPLETE`.
2. On a block explorer: the deployed RFQ (address in the results file), 4 `RfqSettled`, 4 Stipend `Payment` events
   to the RFQ (amounts encrypted: paid and refused look alike), 3 confidential transfers per settlement.
3. Confirm `Stipend.getAllowance(<id>).revoked == true`. Check `cUSDCMock.isOperator(owner, Stipend)` and use
   `OperatorSet` history to account for an active grant. A grant can remain active if it predated the run or if the
   owner set it after the run's verified revoke.
4. Balances after (in the results file) are consistent with section 2.
5. Commit nothing from `scripts/results/journal/`. Commit the new results file only after reading it (it contains no
   keys, no RPC URL and no absolute local path).

## 9. Success criteria

Exit 0; 2 paid RFQs with the expected winners and amounts; 2 refused RFQs with every payout 0 and the tripwire
tripped; 6 refusals PASS; cleanup COMPLETE; no duplicate deployment, allowance, RFQ or payment (one entry per
label in the journal, `--inspect-journal` to list); transaction count within 27 to 33. Record the run's real gas
per call next to the fork estimates.
