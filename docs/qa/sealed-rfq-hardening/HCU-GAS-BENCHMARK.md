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
| **Gas** | `vm.lastCallGas()` on the fork. It runs the cleartext host code, and it excludes the 21,000 intrinsic gas and calldata. Real gas is from the live receipts of the 19 Dec 2026 run (pre-hardening bytecode). | Block gas limit only |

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
| `submitQuote`, first quote | 384,304 | 420,398 | +36,094 (seller epoch and binding checks, handle-reuse record) |
| `submitQuote`, replacement | n/a | 399,957 | |
| `settle` 3, second price | 2,437,744 | 2,484,762 | +47,018 |
| `settle` 3, first price | 2,397,749 | 2,444,641 | +46,892 |
| `settle` 2, second price | 1,813,178 | 1,854,189 | +41,011 |

Real gas (live receipts, pre-hardening bytecode): `openRfq` 209,548; `submitQuote` 320,689 to 325,511; `settle`
2,337,611 to 2,449,069. Adding the fork deltas, which come from the RFQ contract's own logic and so carry over,
gives an **estimate** for the hardened bytecode:
- `openRfq` about 330,000;
- `submitQuote` about 360,000;
- `settle` about 2.39M to 2.50M.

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
| settle 3, second price, fresh escrow, fresh sellers | 5,136,324 | 2,205,000 | 2,593,738 |
| settle 3, second price, used escrow, used sellers | 5,136,196 | 2,205,000 | 2,484,758 |
| settle 3, first / second price, used escrow, fresh sellers | 4,700,292 / 5,136,292 | 1,988,000 / 2,205,000 | 2,526,372 / 2,566,493 |
| settle 3, second price, 3 Stipend viewers (the maximum) | 5,136,196 | 2,205,000 | 2,689,759 |
| **Worst case**: 3 viewers, tripwire on, rollover, fresh sellers, second price, paid | **5,443,292** | **2,230,000** | **3,096,301** |
| Worst case, the settlement trips the tripwire | 5,443,292 | 2,230,000 | 3,096,301 |

Findings:
- **HCU does not depend on the secret.** Winner position, equal quotes, a quote of 0, paid, refused by a cap,
  refused for balance and tripwire tripping or locked all give identical HCU and depth for a given configuration.
  They also give identical gas on this harness. Only public facts change the cost: the number of quoting sellers,
  the pricing mode, whether the tripwire is on, a period rollover, a seller's or the escrow's first receipt (+32 HCU
  each, one trivial encryption in the token), and the number of viewers.
- **Gas is not constant.** The figures below are rows of the matrix, compared with the reference row (3 sellers,
  second price, used escrow and sellers, no viewer, tripwire off: 2,484,762).

  | Factor | Gas added (fork) |
  |---|---|
  | 3 viewers, from Stipend's per-viewer ACL grants | +205,000 |
  | Fresh sellers | +82,000 |
  | Tripwire on | +84,000 |
  | Rollover | +69,000 |
  | All four combined (the worst case) | +611,539, for 3,096,301 in total |

  Real gas on chain will be higher by the intrinsic and calldata gas (about +20,000 to +25,000, judging from the
  live run).
- **Worst case margin.** 5,443,292 HCU is 27.2% of the per-transaction limit; 2,230,000 of depth is 44.6% of the
  depth limit.
- **Block level.** The live run metered 5,012,228 HCU in settle A's block against 5,012,196 for the transaction
  (another 32-HCU FHE transaction shared the block). Blocks B, C and D metered exactly the transaction. With no block
  cap, several settlements per block are not limited by HCU.

## Scaling to 4 or 5 sellers (assessment only; production stays at 3)

`unit/StipendRFQScaling.t.sol` measures the ranking alone:
- k = 2 and 3 repeat `_rank` plus the price floor operation for operation;
- k = 4 and 5 use the straightforward generalization: one `le` per pair, one-hot flags with AND and NOT, a `min`
  chain for first price, and a running (lowest, second lowest) pair for second price.

`test_scaling_generalizationIsCorrect` checks the result against a cleartext reference.

| k | Ranking HCU, first / second price | Ranking depth, first / second price |
|---|---|---|
| 2 | 517,002 / 516,002 | 368,000 / 367,000 |
| 3 | 1,108,004 / 1,544,004 | 587,000 / 804,000 |
| 4 | 2,118,012 / 2,992,012 | 806,000 / 1,024,000 |
| 5 | 3,108,020 / 4,419,020 | 1,025,000 / 1,243,000 |

Model: `settle(k) = pay + ranking(k) + k x forward`.
- `pay` = 1,669,096 HCU, equal to `Stipend.pay` measured alone on the fork.
- `forward` = 641,032 HCU per quoting seller: one `select` plus the token's `confidentialTransfer`.
- The model reproduces all four measured k = 2 and 3 settlements to the unit.

| k | Projected settle HCU, first / second price | With the worst-case overhead (+307,096) | Projected depth (second price, worst case) |
|---|---|---|---|
| 3 (measured) | 4,700,196 / 5,136,196 | 5,443,292 (27%) | 2,230,000 (45%) |
| 4 | 6,351,236 / 7,225,236 | 7,532,332 (38%) | about 2,450,000 (49%) |
| 5 | 7,982,276 / 9,293,276 | 9,600,372 (48%) | about 2,670,000 (53%) |

Depth projection: measured(k = 3) - ranking depth(3) + ranking depth(k). This is approximate, because at k = 2 the
forwards, not the ranking, set the depth.

Assessment:
- **Within the limits.** Four or five sellers fit the per-transaction and depth limits with room to spare (below
  50% and 55%).
- **What changes is the architecture.**
  - The hand-written k <= 3 network must become a general one (O(k²) comparisons). A sorting network would lower
    the second-price cost.
  - `MAX_SELLERS`, the arrays and the fuzz, invariant and ACL suites need extending.
  - The real contract must be benchmarked on the fork.
- **Privacy.** Second price at k = 4 or 5 still reveals the second-lowest quote to the winner, and first price
  reveals the winner's quote to the owner.
- **Cost.** Gas grows by about 600,000 per extra seller on the fork (the forward and the ranking), plus the viewer
  grants.
- **Decision.** Not done in this hardening: the production seller count stays at 3 until a general ranking is
  implemented and measured.
