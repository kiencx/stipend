# Round 2: HCU, depth and gas

Method as in round 1 (`docs/qa/sealed-rfq-hardening/HCU-GAS-BENCHMARK.md`): the RFQ fork suite on a read-only fork
of chain 97, real `HCULimit` address running the `@fhevm/forge` host code, real Stipend v3 and cUSDCMock. Each
`BENCH|label|tx HCU|depth|gas` row is one transaction. The fork's `vm.lastCallGas()` is **not** real chain gas (it
runs FHE in cleartext, excludes intrinsic and calldata gas, and storage is warm within a test); use it only to compare
rows. No live gas was measured in round 2 (no transaction was sent).

Command (RPC loaded from the environment, never printed; output in `artifacts/forge-rfq-fork-run1.txt` and `-run2.txt`):

```sh
cd contracts && forge test --match-contract StipendRFQForkTest -vv
```

## What round 2 changed on chain-facing code

- `releaseOrder(orderRef, expectedRfqId)`: two plaintext comparisons; no FHE.
- `_validateSettle` (R2-L01): the viewer check loops over every invited seller instead of quoting sellers only;
  plaintext address comparisons, no FHE. Expected: HCU and depth unchanged, `settle` gas slightly higher.

## Result: HCU and depth unchanged, gas +135 to +142 on `settle`

| Case | Round 1 HCU / depth / fork gas | Round 2 HCU / depth / fork gas | Change |
|---|---|---|---|
| `openRfq`, 3 sellers | 0 / 0 / 309,207 | 0 / 0 / 309,207 | 0 |
| `openRfq`, 2 sellers | 0 / 0 / 278,108 | 0 / 0 / 278,108 | 0 |
| `submitQuote`, first / replacement | 0 / 0 / 420,386 / 399,957 | 0 / 0 / 420,386 / 399,957 | 0 |
| settle 2, first price, paid | 3,468,162 / 1,565,000 / 1,854,026 | 3,468,162 / 1,565,000 / 1,854,168 | gas +142 |
| settle 2, second price, paid | 3,467,162 / 1,565,000 / 1,854,189 | 3,467,162 / 1,565,000 / 1,854,331 | gas +142 |
| settle 3, first price, paid (any winner) | 4,700,196 / 1,988,000 / 2,444,641 | 4,700,196 / 1,988,000 / 2,444,776 | gas +135 |
| settle 3, second price, paid (any winner) | 5,136,196 / 2,205,000 / 2,484,762 | 5,136,196 / 2,205,000 / 2,484,897 | gas +135 |
| settle 3, refused (cap or owner balance), first / second | 4,700,196 / 5,136,196, same depth | identical | gas +135 |
| settle 3, second price, tripwire on (paid, trips, already locked) | 5,161,196 / 2,230,000 / 2,569,247 | 5,161,196 / 2,230,000 / 2,569,382 | gas +135 |
| settle 3, second price, tripwire on + rollover | 5,443,196 / 2,230,000 / 2,656,719 | 5,443,196 / 2,230,000 / 2,656,854 | gas +135 |
| settle 3, second price, 3 viewers | 5,136,196 / 2,205,000 / 2,689,759 | 5,136,196 / 2,205,000 / 2,689,894 | gas +135 |
| settle 3, second price, fresh escrow and sellers | 5,136,324 / 2,205,000 / 2,593,742 | 5,136,324 / 2,205,000 / 2,593,877 | gas +135 |
| **Worst case**: fresh escrow, 3 viewers, tripwire, rollover, fresh sellers, second price, paid | **5,443,324 / 2,230,000 / 3,123,546** | **5,443,324 / 2,230,000 / 3,123,681** | **gas +135** |
| Same allowance next period, trips | 5,443,292 / 2,230,000 / 3,096,301 | 5,443,292 / 2,230,000 / 3,096,436 | gas +135 |

Limits: 20,000,000 HCU and 5,000,000 depth per transaction. Worst case: **27.2% HCU, 44.6% depth**, unchanged.
All 38 `BENCH` rows assert both limits inside the test.

The gas increase comes from the restructured check: a separate loop over `r.sellers` (storage reads, warm here) for
the viewer check instead of reusing the quoting-seller loop. In these benchmarks every invited seller quotes, so the
number of address comparisons is the same: about 135 gas for 3 sellers, 142 for 2. With silent sellers and
viewers it grows by at most 3 sellers × 3 viewers address comparisons plus one cold storage read per silent seller.
`openRfq` and `submitQuote` are unchanged, as expected.

HCU is still independent of who wins and of whether the payment is refused (identical rows across winners and
refusals). Gas is **not** a privacy guarantee: it differs with public conditions (viewers, tripwire, rollover,
first-time recipients).

## Real gas

Unchanged from round 1: the 19 Dec 2026 live run (pre-hardening bytecode) is the only real-gas evidence. Round 1
estimates for the hardened bytecode (`openRfq` about 330k, `submitQuote` about 360k, `settle` about 2.38M to
2.45M before viewers) remain valid within about 150 gas. The live validation (`10-LIVE-VALIDATION-RUNBOOK.md`) should
record real gas per call.

## Run note

The first full run of the RFQ fork suite had one failure, `test_fork_hcuAndGas`, caused by the RPC: the trace shows
`overlay block source is being pruned; retry with a fresh reader` on a storage read. A rerun passed it, and a second
full run of the suite passed 13/13 (`07-TEST-REPORT.md`). The BENCH rows above (run 1, `artifacts/bench-round2.txt`) come from
the `test_fork_bench*` tests, which passed in both runs. Run 2, at a later fork block, gave identical HCU, depth and
gas on every row except `submitQuote`, first quote: 420,362 gas instead of 420,386 (state-dependent, -24).
