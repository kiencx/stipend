# Sealed RFQ: HCU, depth and gas benchmark (finding L-03)

All numbers are measured after hardening phases 1 to 4, on branch `spike/sealed-rfq`. The baseline column is
`d832ec1`, re-measured with the same harness on 20 Dec 2026. Reproduce with:

```sh
cd contracts
BNB_SMART_CHAIN_TESTNET_RPC_URL=... forge test --match-test test_fork_bench -vv   # prints BENCH|label|HCU|depth|gas
FOUNDRY_PROFILE=unit forge test --match-contract StipendRFQScalingTest -vv      # prints RANK|k|mode|HCU|depth
```

## What is measured, and the limits

| Quantity | Source | Limit on chain 97 |
|---|---|---|
| **Transaction HCU** | `lastHCU().transaction` from `@fhevm/forge` on a fork of chain 97. The real `HCULimit` address runs the forge host code with the real deployed Stipend v3 and cUSDCMock. In the spike, this metering matched the live `HCULimit` meter exactly (`docs/fhevm-spike.md`, A4). | 20,000,000 per transaction |
| **Depth** (`maxHandle`) | The heaviest chain of dependent FHE operations in the transaction | 5,000,000 per transaction |
| **Block-level HCU** | The sum over the FHE transactions of a block. The live meter (packed `HCULimit` slot, see `scripts/rfq-live.mjs`) reports the block total, which is an upper bound for one transaction. | `getGlobalHCUCapPerBlock()` = 281,474,976,710,655 (uint48 max): no block cap in practice |
| **Gas** | `vm.lastCallGas()` on the fork. It runs the FHE operations in cleartext inside the host contracts, excludes the intrinsic and calldata gas, and runs within one test, so it is not isolated: storage and accounts touched earlier are warm. It is **not a bound on real gas in either direction**: before hardening, live `settle` cost about 150,000 less than the fork and `submitQuote` about 61,000 less, while `openRfq` (no FHE) cost 20,296 more. Use the fork only for differences between rows. Real gas comes from the live receipts of the 19 Dec 2026 run (`scripts/results/rfq-live.json`, pre-hardening bytecode). | Block gas limit only |

The limits were read live from `HCULimit` `0x7bDfa66E82659de3e47C6bc69E97B82f7142441E` at block 149,486,331, read
only:
- `getMaxHCUPerTx()` = 20,000,000;
- `getMaxHCUDepthPerTx()` = 5,000,000;
- `getGlobalHCUCapPerBlock()` = uint48 max;
- `isAllowlistActivated()` = false.

The packed storage slot gives the same values. The documented limits are therefore current.

Every benchmark row asserts both limits.

## Before and after (the baseline's four reference rows)

| Settlement | Baseline HCU / depth | After HCU / depth | Change |
|---|---|---|---|
| 3 sellers, first price | 4,551,196 / 1,839,000 | 4,700,196 / 1,988,000 | +149,000 / +149,000 |
| 3 sellers, second price | 4,987,196 / 2,056,000 | 5,136,196 / 2,205,000 | +149,000 / +149,000 |
| 3 sellers, second price, tripwire on | 5,012,196 / 2,081,000 | 5,161,196 / 2,230,000 | +149,000 / +149,000 |
| 3 sellers, second price, period rollover | 5,149,196 / 2,056,000 | 5,298,196 / 2,205,000 | +149,000 / +149,000 |
| 2 sellers, second / first price | 3,318,162 / 3,319,162, depth 1,565,000 | 3,467,162 / 3,468,162, depth 1,565,000 | +149,000 / 0 |
| 3 sellers, second price, fresh escrow and sellers | 4,987,324 / 2,056,000 | 5,136,324 / 2,205,000 | +149,000 / +149,000 |

The only FHE change in `settle` is the price floor, `FHE.max(price, 1)`, a scalar 64-bit max (phase 3, zero-price
policy and L-01). It costs 149,000 HCU and sits on the critical path for k = 3. For k = 2 the forwards dominate the
depth, so the depth does not change. Phases 1, 2 and 4 add no FHE operation: authorization, binding, handle-reuse
and quorum checks are plaintext.

Gas, fork harness (cleartext host, without intrinsic gas):

| Call | Baseline | After | Change |
|---|---|---|---|
| `openRfq`, 3 sellers | 189,252 | 309,207 | +119,955 (binding, `settleBy`, seller epochs, quorum and `orderRef` storage) |
| `openRfq`, 2 sellers | n/a | 278,108 | |
| `submitQuote`, first quote | 384,304 | 420,386 | +36,082 (seller epoch and binding checks, handle-reuse record) |
| `submitQuote`, replacement | n/a | 399,957 | |
| `settle` 3, second price | 2,437,744 | 2,484,762 | +47,018 |
| `settle` 3, first price | 2,397,749 | 2,444,641 | +46,892 |
| `settle` 2, second price | 1,813,178 | 1,854,189 | +41,011 |

Real gas (live receipts of the 19 Dec 2026 run in `scripts/results/rfq-live.json`, pre-hardening bytecode):
- `openRfq` 209,548;
- `submitQuote` 320,701 to 325,499;
- `settle` 2,337,611 (D, first price) to 2,398,267 (A, second price, first receipt of a fresh escrow).

Adding the fork deltas, which come from the RFQ contract's own plaintext logic and so should carry over, gives an
**estimate** for the hardened bytecode:
- `openRfq` about 330,000;
- `submitQuote` about 360,000;
- `settle` about 2.38M to 2.45M, before viewers, which add gas.

These are estimates until the owner's live validation run.

## Full matrix (after hardening)

All `settle` rows are one transaction each, measured on the fork. "Used" means the escrow and sellers already hold
balances from an earlier settlement.

| Case | Tx HCU | Depth | Gas (fork) |
|---|---|---|---|
| `openRfq`, 2 or 3 sellers; `submitQuote`, first or replacement | 0 | 0 | see above |
| settle 2, first price, paid, winner 0 or 1 | 3,468,162 | 1,565,000 | 1,854,026 |
| settle 2, second price, paid, winner 0 or 1 | 3,467,162 | 1,565,000 | 1,854,189 |
| settle 2, first price, refused (cap) | 3,468,162 | 1,565,000 | 1,854,026 |
| settle 3, first price, paid, winner 0, 1 or 2 | 4,700,196 | 1,988,000 | 2,444,641 |
| settle 3, second price, paid, winner 0, 1 or 2 | 5,136,196 | 2,205,000 | 2,484,762 |
| settle 3, first / second price, equal quotes | 4,700,196 / 5,136,196 | 1,988,000 / 2,205,000 | 2,444,641 / 2,484,762 |
| settle 3, first price, winning quote 0 (floor) | 4,700,196 | 1,988,000 | 2,444,641 |
| settle 3, first / second price, refused (cap) | 4,700,196 / 5,136,196 | 1,988,000 / 2,205,000 | 2,444,641 / 2,484,762 |
| settle 3, first / second price, refused (owner balance short) | 4,700,196 / 5,136,196 | 1,988,000 / 2,205,000 | 2,444,641 / 2,484,762 |
| settle 3, second price, tripwire off (reference) | 5,136,196 | 2,205,000 | 2,484,762 |
| settle 3, first / second price, tripwire on, paid | 4,725,196 / 5,161,196 | 2,013,000 / 2,230,000 | 2,529,126 / 2,569,247 |
| settle 3, second price, tripwire on, trips (cap) | 5,161,196 | 2,230,000 | 2,569,247 |
| settle 3, first / second price, tripwire already locked | 4,725,196 / 5,161,196 | 2,013,000 / 2,230,000 | 2,529,126 / 2,569,247 |
| settle 3, first / second price, period rollover | 4,862,196 / 5,298,196 | 1,988,000 / 2,205,000 | 2,513,579 / 2,553,700 |
| settle 3, second price, tripwire on + period rollover | 5,443,196 | 2,230,000 | 2,656,719 |
| settle 3, second price, fresh escrow, fresh sellers | 5,136,324 | 2,205,000 | 2,593,742 |
| settle 3, second price, used escrow, used sellers | 5,136,196 | 2,205,000 | 2,484,762 |
| settle 3, first / second price, used escrow, fresh sellers | 4,700,292 / 5,136,292 | 1,988,000 / 2,205,000 | 2,526,376 / 2,566,497 |
| settle 3, second price, 3 Stipend viewers (the maximum) | 5,136,196 | 2,205,000 | 2,689,759 |
| **Worst case**: a newly deployed RFQ (fresh escrow), 3 viewers, tripwire on, rollover, fresh sellers, second price, paid | **5,443,324** | **2,230,000** | **3,123,546** |
| Same allowance, next period: viewers, tripwire, rollover, fresh sellers (used escrow), the settlement trips the tripwire | 5,443,292 | 2,230,000 | 3,096,301 |

Each row also checks, outside the measured call, the outcome its label claims:
- the owner's decrypted receipt (0 for every refusal; the paid price otherwise, with 1 unit for a winning quote of 0);
- the sum of the decrypted payouts, which must equal that receipt.

All rows come from one run of the committed harness (20 Dec 2026).

Findings:
- **HCU does not depend on the secret.** For a given configuration, the following all give identical HCU and depth:
  - the winner's position;
  - equal quotes;
  - a winning quote of 0;
  - paid, refused by a cap, or refused because the owner's balance is short;
  - the tripwire tripping, or already locked.

  They also give identical gas on this harness. Only public facts change the cost:
  - the number of quoting sellers and the pricing mode;
  - whether the tripwire is on;
  - a period rollover;
  - a seller's or the escrow's first receipt: +32 HCU each, one trivial encryption in the token;
  - the number of viewers.
- **Gas is not constant.** The figures below are rows of the matrix, compared with the reference row (3 sellers,
  second price, used escrow and sellers, no viewer, tripwire off: 2,484,762). These are differences on the fork
  harness: see the method table about real gas.

  | Factor | Gas added (fork) |
  |---|---|
  | 3 viewers, from Stipend's per-viewer ACL grants | +205,000 |
  | Fresh escrow and sellers | +109,000 |
  | Fresh sellers only | +82,000 |
  | Tripwire on | +84,000 |
  | Rollover | +69,000 |
  | All of them (the worst case) | +638,784, for 3,123,546 in total |

- **Worst case margin.** The first settlement of a newly deployed RFQ with every cost factor uses:
  - 5,443,324 HCU, 27.2% of the per-transaction limit;
  - 2,230,000 of depth, 44.6% of the depth limit.
- **Block level.** In the 19 Dec 2026 live run, the block meter of each settlement read exactly its own
  transaction's HCU:
  - settle A: 5,012,228. A was the first receipt of a freshly deployed escrow, hence +32 over B and C.
  - B and C: 5,012,196 each.
  - D: 4,576,196.

  Settle A's block held two other transactions (one a validator system transaction); neither made an FHE call. There is therefore no live evidence of a block
  total above one transaction. With no block cap, several settlements in one block are not limited by HCU, only by
  the per-transaction limits.

## Scaling to 4 or 5 sellers (assessment only; production stays at 3)

`unit/StipendRFQScaling.t.sol` measures the ranking alone:
- k = 2 and 3 repeat `_rank` plus the price floor operation for operation;
- k = 4 and 5 use the straightforward generalization: one `le` per pair, one-hot flags with AND and NOT, a `min`
  chain for first price, and a running (lowest, second lowest) pair for second price.

`test_scaling_generalizationIsCorrect` checks k = 4 and 5, both modes, against a cleartext reference, over 8 vectors
(permutations, ties and zeros).

| k | Ranking HCU, first / second price | Ranking depth, first / second price |
|---|---|---|
| 2 | 517,002 / 516,002 | 368,000 / 367,000 |
| 3 | 1,108,004 / 1,544,004 | 587,000 / 804,000 |
| 4 | 2,118,012 / 2,992,012 | 806,000 / 1,024,000 |
| 5 | 3,108,020 / 4,419,020 | 1,025,000 / 1,243,000 |

HCU model: `settle(k) = F + ranking(k) + k x T`. Two parameters are fitted on the four measured k = 2 and 3
settlements (used escrow and sellers):

| Parameter | Value | What it corresponds to |
|---|---|---|
| F | 1,669,096 HCU | `Stipend.pay` measured alone on the fork: 1,669,064 in steady state and 1,669,096 on a first payment. F matches the latter; the 32 difference is not attributed. |
| T | 641,032 HCU per quoting seller | One `select` plus the token's `confidentialTransfer` |

With two parameters fitted, the four points give two independent checks, and both hold to the unit.

Worst-case overhead per k: +307,000 for tripwire plus rollover (measured at k = 3), plus 32 x (k + 1) for a fresh
escrow and fresh sellers.

Depth model: the price path is critical at k = 3. The first and second price depths differ by exactly the
ranking-depth difference (217,000), and the price floor added its 149,000 to the depth. So:
- depth(k) = ranking depth(k) + the depth after the ranking;
- the depth after the ranking is 1,426,000 in the worst case at k = 3 (2,230,000 - 804,000);
- that part grows with k, because each forward is a dependent operation on the escrow's balance (the token's
  checked decrease, run in sequence). From k = 2 (depth 1,565,000 in both modes) it grows by **at least about
  204,000 per seller**.

The depth projections below are therefore estimates, with that per-seller growth included.

| k | Projected settle HCU, first / second price | Worst case, second price | Estimated depth, worst case, second price |
|---|---|---|---|
| 3 (measured) | 4,700,196 / 5,136,196 | 5,443,324 (27%) | 2,230,000 (45%) |
| 4 | 6,351,236 / 7,225,236 | 7,532,396 (38%) | about 2,654,000 or more (53%) |
| 5 | 7,982,276 / 9,293,276 | 9,600,468 (48%) | about 3,077,000 or more (62%) |

Assessment:
- **Within the limits.** Four or five sellers are projected within the per-transaction and depth limits:
  - HCU below 50% of the per-transaction limit;
  - depth around 53% and 62%, as an estimate that could be higher.
- **What changes is the architecture.**
  - The hand-written k <= 3 network must become a general one (O(k²) comparisons). A sorting network would lower
    the second-price cost and depth.
  - `MAX_SELLERS`, the arrays and the fuzz, invariant and ACL suites need extending.
  - The real contract must be measured on the fork, depth in particular.
- **Privacy.** The same price floor at k = 4 or 5 would expose the floored second-lowest quote to the paid
  winner under second price and the floored winning quote to the funded owner under first price. The amount
  and tie-order caveats carry over with the same tie rule. [Price-floor cases](../sealed-rfq-hardening-round2/06-ACL-AND-PRIVACY.md#2-price-floor-and-winner-inference-r2-l02-r3-l02)
- **Cost.** Gas grows by about 600,000 to 630,000 per extra seller on the fork (the forward and the ranking), plus
  the viewer grants.
- **Decision.** Not done in this hardening: the production seller count stays at 3 until a general ranking is
  implemented and measured.
