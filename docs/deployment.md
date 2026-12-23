# Deployment, live smoke run and source verification (chain 97)

Date: 17 Dec 2026 (v3: 18 Dec 2026). Network: BNB Smart Chain testnet (chain 97). Contracts: `contracts/src/Stipend.sol`, `contracts/src/StipendFaucet.sol` (see `contracts/README.md`).

Three Stipend deployments were made. **v3 is current**: v2 plus the opt-in tripwire against cap probing (finding R3 in [`security-review.md`](security-review.md); see [Tripwire live run on v3](#tripwire-live-run-on-v3)). v2 has no known vulnerability; its allowances stay on chain, but the app and the SDK use v3 only. v1 was superseded after an internal security review (finding R1 in [`security-review.md`](security-review.md): `_checkTransferred` accepted `pay`'s transient intermediates, such as `room`). The deployer's operator grant to v1 has been revoked, and v1 must not be used.

## Addresses

| Contract | Address | Deploy tx | Block | Gas | Source |
|---|---|---|---|---|---|
| **Stipend v3** (token pinned to cUSDCMock; tripwire) | [`0xBe8293BCe85F65208AbDe0F28611B377a4A7fDeA`](https://testnet.bscscan.com/address/0xBe8293BCe85F65208AbDe0F28611B377a4A7fDeA) | [0x69a68ad4…](https://testnet.bscscan.com/tx/0x69a68ad419adc965fca748a07a07f11eb3689aec5c874094f18fd4868057e141) | 149,220,180 | 2,683,402 | Sourcify `match` |
| Stipend v2, superseded by v3 (no known vulnerability) | [`0xCB6695B2083ac9A6be7Deac0e5F04c3be2987A30`](https://testnet.bscscan.com/address/0xCB6695B2083ac9A6be7Deac0e5F04c3be2987A30) | [0x5b06807b…](https://testnet.bscscan.com/tx/0x5b06807b25646f237a1714ddb3cf597a5e93689e7b1c30a7bf1d966644a2a11e) | 148,943,697 | 2,488,942 | Sourcify `match` |
| StipendRFQ, sealed auctions | [`0xD8505C19d13F09D05fa44D1b838557B9fc85898D`](https://testnet.bscscan.com/address/0xD8505C19d13F09D05fa44D1b838557B9fc85898D) | [0x8d178b87…](https://testnet.bscscan.com/tx/0x8d178b879e67577d7536fac50b33c0005da8c24f8fe340931a2734432f3e3ef2) | 149,531,984 | | Sourcify `match` |
| StipendRFQ, guest market (same contract code, different owner; [`97-guest.json`](../contracts/deployments/97-guest.json)) | [`0x337c2C18108630f3bd5cDA90cDdD7884DD61242C`](https://testnet.bscscan.com/address/0x337c2C18108630f3bd5cDA90cDdD7884DD61242C) | [0xa72756d3…](https://testnet.bscscan.com/tx/0xa72756d37825f0d7f7d94913f0db03911efc8b25d156ee7b9bba30bf3f3ad8cc) | 150,093,811 | | Sourcify `match` (23 Dec 2026) |
| StipendFaucet (unchanged; 100 cUSDCMock per claim, once per 24 h) | [`0x441Aa472d14aa169CA8ec39aacbe7e60175431bf`](https://testnet.bscscan.com/address/0x441Aa472d14aa169CA8ec39aacbe7e60175431bf) | [0x939b3ff6…](https://testnet.bscscan.com/tx/0x939b3ff63fb62b24d40272e48e5088da3b20ec5ab8de1dc883f04e6d36cadecd) | 148,939,304 | 334,668 | Sourcify `match` |
| Stipend v1, **superseded** | `0x144A9c48864eEac5154465cD836a74f3959D1881` | [0x85bed948…](https://testnet.bscscan.com/tx/0x85bed94865da5f875330acc514a010229b7d805a5bf13eaf2ac71c5972a7f00b) | 148,939,299 | 2,478,370 | not verified |
| cUSDCMock (token, not ours) | `0xbD875FBC6048461f703691793049Da082CeF9e78` | | | | |

`contracts/deployments/97.json` is the machine-readable record. `script/DeployStipend.s.sol` writes the addresses. The deploy txs, the blocks and the `superseded` entry were added from the broadcast receipts. v2 and v3 were deployed with `STIPEND_FAUCET=0x441A…31bf`, which reuses the existing faucet. v3 was written to a separate file (`DEPLOYMENT_OUT`) and merged by hand, so the record keeps v2 and v1 under `superseded`.

Source verification uses Sourcify (`forge verify-contract --verifier sourcify`), which needs no account: [Stipend v3](https://repo.sourcify.dev/97/0xBe8293BCe85F65208AbDe0F28611B377a4A7fDeA), [Stipend v2](https://repo.sourcify.dev/97/0xCB6695B2083ac9A6be7Deac0e5F04c3be2987A30) and [StipendFaucet](https://repo.sourcify.dev/97/0x441Aa472d14aa169CA8ec39aacbe7e60175431bf) and, since 21 Dec 2026, [StipendRFQ](https://repo.sourcify.dev/97/0xD8505C19d13F09D05fa44D1b838557B9fc85898D), status `match` for both creation and runtime bytecode (a partial match, because the build sets `cbor_metadata = false` and embeds no metadata hash). Stipend v2, v3 and the faucet are verified on BscScan (v2 and the faucet on 18 Dec 2026, v3 on 19 Dec 2026 after a long BscScan queue). StipendRFQ was verified on BscScan and Sourcify on 21 Dec 2026. The commands are in [Verify on BscScan](#verify-on-bscscan).

Roles in the smoke runs (throwaway testnet keys, in the gitignored `.env`):

| Role | Address |
|---|---|
| Owner/deployer | `0x358aC78450594066376737E1bad32a22e772aB5B` |
| Agent | `0x2443eC1e086c674Ef28AA891a0e3a0Af5DB57b79` |
| Merchant (never funded) | `0x21789dc925Fb23f42998aBA55848F1a9B8b064f3` |

## Tripwire live run on v3

`pnpm --filter @stipend/merchant-demo e2e:tripwire` (script `apps/merchant-demo/e2e/tripwire.ts`, results in `apps/merchant-demo/results/tripwire-live.json`, `"failures": []`, exit 0), 18 Dec 2026 15:52–15:53 UTC, allowance #2 of v3, caps 5.00 per payment and 12.00 per day. Decryptions went through the real relayer and KMS.

Gas is `gasUsed` from the transaction receipts (`cast receipt <hash>`), not from the results JSON.

| Step | Transaction | Gas | Receipt (agent and merchant decrypt) |
|---|---|---|---|
| `createAllowance` | [0xdc179bf5…](https://testnet.bscscan.com/tx/0xdc179bf51997cc30b5bf0b3c58f10bc674ceeec4a6a852966da40d21890f5157) | | |
| `setTripwire(true)` | [0x7928fcfe…](https://testnet.bscscan.com/tx/0x7928fcfecb3a79bdcd8585f55db5a869af23ba4082b3c7f21c0a81173c7ba8b3) | | |
| pay 1.50, armed | [0x5e4d5c54…](https://testnet.bscscan.com/tx/0x5e4d5c540341472cee979f0a1e8e800cd3e31f06ad0c557cfda41ae56962ffd3) | 981,102 | 1.50 |
| pay 8.00, over the per-payment cap: trips the wire | [0xfd30577d…](https://testnet.bscscan.com/tx/0xfd30577df7e9d9f0764f5913d600c346482b31f84961f9e948c36ef3c6e97e4c) | 981,078 | 0 |
| pay 1.50, within the caps but the period is locked | [0xfc9ac3b2…](https://testnet.bscscan.com/tx/0xfc9ac3b2eef3ca103f5da0d60cc578d835897927b6da357e2e65c24c3d761bd1) | 981,066 | 0 |
| owner decrypts caps, spending and tripwire in one request | | | caps 5.00 / 12.00, spent 1.50, **tripped** |
| agent, merchant decrypt the tripwire state | | | both refused (`NotEntitledError`) |
| `rearmTripwire` | [0x8631d9d2…](https://testnet.bscscan.com/tx/0x8631d9d2d2f04f0be8548ceeea2647e5cae50c53d5da946d5369b574aaf46b73) | | |
| pay 1.50 after the re-arm | [0x9089ca26…](https://testnet.bscscan.com/tx/0x9089ca26cddfc3637fbc1683397a85a5c9ec1b2383f9391685029367233e009f) | 981,102 | 1.50; owner decrypts spent 3.00, **armed** |
| `revoke` (cleanup) | [0xa3ce867c…](https://testnet.bscscan.com/tx/0xa3ce867c930ef798ab678bef8088aedef71a1c4648c6383f4ee1018438cb43ef) | | |

The paid, refused and locked payments cost the same gas (the few units of difference are calldata), and the merchant decrypts the same 0 for the refusal and for the locked payment. The full SDK run (`pnpm e2e:testnet`, `apps/merchant-demo/results/g2-e2e-live.json`) also passed on v3; its v2 run is kept as `g2-e2e-live-v2.json`.

## Live smoke run on v2

Command (the `g1-` prefix marks milestone 1, see [`README.md`](README.md)): `node scripts/g1-smoke.mjs --target live --revoke-operator 0x144A9c48864eEac5154465cD836a74f3959D1881`. Results are in `scripts/results/g1-smoke-live.json`, which has `"failures": []`, and the script printed "all checks passed" and exited 0. The script exits 1 if any expected value, ACL flag or refusal differs.

Allowance id 1 on v2:
- per-payment cap 50, period cap 120 (cUSDCMock, 6 decimals);
- period 1 day, expiry 7 days, 10 payments per period;
- 0.001 tBNB forwarded to the agent.

| Step | Tx | Gas used | HCU (real HCULimit, block) |
|---|---|---|---|
| `StipendFaucet.claim()` | skipped: `TooSoon` (the owner had claimed about 33 min earlier in the v1 run) | | |
| `cUSDCMock.setOperator(Stipend v2, now + 2 days)` | [0x8d457ea6…](https://testnet.bscscan.com/tx/0x8d457ea64a3ae11a17b6f419db2327e6998b527d62496999998767fed117b778) | 51,210 | 0 |
| `createAllowance` (2 encrypted caps, 1 proof, 0.001 tBNB to agent) | [0xc64eb422…](https://testnet.bscscan.com/tx/0xc64eb4223560804ec54f7004c79cd089e007f8c58fd95f2a45c784376328da28) | 623,024 | 162,000 |
| `pay` 25 (in cap) | [0x52a4010a…](https://testnet.bscscan.com/tx/0x52a4010ab60e573c4dc6998ce1644b8d097f3083e66c6f15165b6dd190e55118) | 900,093 | 1,669,064 |
| `pay` 80 (over the per-payment cap: moves 0, no revert) | [0x25bab4b9…](https://testnet.bscscan.com/tx/0x25bab4b972eb5248a695b3a79bd8e5c7fb8bb3c8b008b06e1417829a7ef87721) | 900,117 | 1,669,064 |
| Revoke v1 operator: `cUSDCMock.setOperator(0x144A…1881, 0)` | [0xb41a7f8e…](https://testnet.bscscan.com/tx/0xb41a7f8ed7d2d7fb286b6ec1fd97377415374c552cc0169db12326c682733aa1) | 29,262 | 0 |

**The accepted and refused payments cannot be told apart by cost.**
- HCU is identical.
- Execution gas is identical (873,685 each).
- The 24-gas difference is calldata: the random input bytes held 152 and 150 zero bytes (intrinsic gas 26,408 and 26,432).

The fix for finding R1 added about 1,850 gas per `pay` compared with v1 (898,246). It is one ACL read and costs no HCU.

**Costs and refusals:**
- With a period rollover, `pay` costs 1,831,064 HCU (fork measurement, `test_fork_hcuAndGas`). The cap is 20,000,000 HCU.
- Simulated with eth_call (no gas), replaying invoice 1 returns `InvoiceAlreadyUsed(1, merchant, invoiceId)`.
- Simulated the same way, the merchant calling `pay` returns `NotAgent(1, merchant)`.

**Operator state after the run.** On the deployer's cUSDCMock:

| Operator | `isOperator` |
|---|---|
| Stipend v2 | `true` (expires in 2 days) |
| Stipend v1 | `false` |
| SpikePay | `false` |

### Decryption (relayer + KMS, `@zama-fhe/sdk` 3.9.2, Node)

| Who | Handles | Context (`contractAddress`) | Result |
|---|---|---|---|
| Merchant | `transferred` of both payments | cUSDCMock | 25,000,000 and 0, first attempt, 4.9 s |
| Owner | `perTxCap`, `periodCap`, `spentInPeriod`, `lifetimeSpent` | Stipend v2 | 50,000,000 / 120,000,000 / 25,000,000 / 25,000,000, first attempt, 3.5 s |
| Agent | its own `transferred` | cUSDCMock | 25,000,000 (positive control), 2.9 s |
| Agent | `perTxCap`, `periodCap` | Stipend v2, and cUSDCMock | **Refused** under both contexts: `NotEntitledError` wrapping `@fhevm/sdk` `AclUserDecryptionError` |

**Where the agent's refusal happens.** `@fhevm/sdk` raises it after checking the real chain-97 ACL, before the request reaches the relayer. A refusal by the KMS itself was not exercised, because the SDK never sends the request.

**On-chain ACL, read directly.**

| Handle | Account | `persistAllowed` |
|---|---|---|
| `perTxCap` | agent | false |
| `periodCap` | agent | false |
| `periodCap` | owner | true |
| `periodCap` | Stipend | true |
| `transferred` | agent | true |
| `transferred` | merchant | true |
| `transferred` | Stipend | false |
| `spentInPeriod` | merchant | false |

**Collision check.** The accumulator handle (shared by `spentInPeriod` and `lifetimeSpent`, as expected before the first rollover) differs from the merchant's balance handle.

## v1 run (superseded contract, kept for the record)

Results are in `scripts/results/g1-smoke-live-v1.json`. It used the same flow on v1 and produced the same decrypted values and ACL flags.

| Step | Tx | Gas used | HCU |
|---|---|---|---|
| `StipendFaucet.claim()` | [0x5932c0b2…](https://testnet.bscscan.com/tx/0x5932c0b21c516317307e72b9bfb2fb297c5963bbbe06e03a3aeb55f1147136c8) | 395,474 | 586,064 |
| `setOperator(v1, now + 2 days)` | [0xf8c66f9a…](https://testnet.bscscan.com/tx/0xf8c66f9a76a6cfb50f03d68ef6369a83114846e1adb773be3fd3f8362670f081) | 51,210 | 0 |
| `createAllowance` | [0x5774d3e7…](https://testnet.bscscan.com/tx/0x5774d3e705915e76607070b386ec12d35cd90d6f2d06481d11ff2c961511b036) | 623,036 | 162,000 |
| `pay` 25 | [0x1458d3ad…](https://testnet.bscscan.com/tx/0x1458d3ad64f511ed9bc5d74c0af00b7387d0f7e8051b056fd54ef3ad23bc1378) | 898,246 | 1,669,064 |
| `pay` 80 | [0xe9862541…](https://testnet.bscscan.com/tx/0xe98625412144cc0bc4d8e92bdad1b7d8d354a6b6456365b145982505c0bf71cb) | 898,246 | 1,669,064 |
| Spike clean-up: `setOperator(SpikePay 0xe766…cefe, 0)` | [0xd86cba9d…](https://testnet.bscscan.com/tx/0xd86cba9dd8a8fb37e25f286962ec9a57de0d48492aef652c32dbf6607ead451c) | 29,262 | 0 |

Before any spending, the deploy script and the smoke script also ran against an anvil fork of chain 97. That fork used the real host bytecode and real relayer input proofs. Results: `scripts/results/g1-smoke-anvil.json` (v1 code). v2 went straight to live; the fork and unit suites cover the change.

## Incident: a deploy transaction priced at 1 wei

The first v1 `forge script --broadcast` sent the deployment (nonce 7) with `maxFeePerGas = maxPriorityFeePerGas = 1 wei`. That is forge's EIP-1559 estimate on BSC testnet, where the base fee is 0. The node accepted the transaction into its pool, but it could never be mined.

The fix:
1. A 0-value self-transfer at nonce 7, priced at 0.12 gwei, replaced it ([0xe06d2c04…](https://testnet.bscscan.com/tx/0xe06d2c04a3c1e9db2d4be0ddb63c91a90df2cffeee430e79e0ddef60c8a5cc1b), 21,000 gas).
2. The script was rerun with explicit prices.

**Always pass `--with-gas-price 120000000 --priority-gas-price 120000000` on chain 97.** The forge script writes `deployments/97.json` during its simulation, so a broadcast that fails afterwards still leaves the file rewritten; check the receipts. viem, used by the Node scripts, prices transactions correctly by itself (0.1–0.12 gwei).

## Verify on BscScan

Done on 18 Dec 2026: both contracts show verified source on BscScan testnet (Stipend and StipendFaucet, solc v0.8.27). The commands below need an Etherscan API key (Etherscan's v2 API covers BscScan testnet, chain 97). Put the key in the
environment as `ETHERSCAN_API_KEY` (for example in the gitignored root `.env`); never paste it on the command line.
Compiler settings come from `contracts/foundry.toml` (solc 0.8.27, optimizer on with 800 runs, EVM `cancun`,
`cbor_metadata = false`, `bytecode_hash = "none"`); they are repeated explicitly below. Comments do not change the
bytecode with these settings, so the current source verifies against the deployed contracts.

The constructor arguments were checked against the tail of each deployment transaction's input (read-only `cast tx`):
Stipend takes the token (cUSDCMock), StipendFaucet the token and the amount per claim (100,000,000 = 100.00).

```sh
cd contracts
set -a; source ../.env; set +a          # provides ETHERSCAN_API_KEY
forge build

# Stipend v2 (deploy tx 0x5b06807b…, block 148,943,697)
forge verify-contract 0xCB6695B2083ac9A6be7Deac0e5F04c3be2987A30 src/Stipend.sol:Stipend \
  --chain 97 --verifier etherscan --etherscan-api-key "$ETHERSCAN_API_KEY" \
  --compiler-version 0.8.27 --num-of-optimizations 800 --evm-version cancun \
  --constructor-args $(cast abi-encode "constructor(address)" 0xbD875FBC6048461f703691793049Da082CeF9e78) \
  --license-type MIT --watch

# StipendRFQ (deploy tx 0x8d178b87…, block 149,531,984; constructor: Stipend v3, operator 0x2443…7b79)
# Verified on Sourcify (exact match); BscScan shows the same source as verified (getsourcecode: StipendRFQ, 0.8.27).
# The operator was later changed with setOperator to the live-run wallet 0xb05E…f637 (21 Dec 2026).
forge verify-contract 0xD8505C19d13F09D05fa44D1b838557B9fc85898D src/StipendRFQ.sol:StipendRFQ \
  --chain 97 --verifier sourcify \
  --constructor-args $(cast abi-encode "c(address,address)" 0xBe8293BCe85F65208AbDe0F28611B377a4A7fDeA 0x2443ec1e086c674ef28aa891a0e3a0af5db57b79)

# StipendFaucet (deploy tx 0x939b3ff6…, block 148,939,304)
forge verify-contract 0x441Aa472d14aa169CA8ec39aacbe7e60175431bf src/StipendFaucet.sol:StipendFaucet \
  --chain 97 --verifier etherscan --etherscan-api-key "$ETHERSCAN_API_KEY" \
  --compiler-version 0.8.27 --num-of-optimizations 800 --evm-version cancun \
  --constructor-args $(cast abi-encode "constructor(address,uint256)" 0xbD875FBC6048461f703691793049Da082CeF9e78 100000000) \
  --license-type MIT --watch
```

The encoded arguments are
`0x000000000000000000000000bd875fbc6048461f703691793049da082cef9e78` (Stipend) and
`0x000000000000000000000000bd875fbc6048461f703691793049da082cef9e780000000000000000000000000000000000000000000000000000000005f5e100`
(StipendFaucet). Foundry 1.x sends `--verifier etherscan` requests to Etherscan's v2 endpoint with `chainid=97`; with an
older Foundry add `--verifier-url "https://api.etherscan.io/v2/api?chainid=97"`. `--watch` polls until BscScan reports
`Pass - Verified`. The superseded v1 (`0x144A…1881`) is not verified on purpose.

## Reproduce

```sh
cd contracts
set -a; source ../.env; set +a
forge build
# STIPEND_FAUCET=<addr> keeps an existing faucet; omit it to deploy a new one
STIPEND_FAUCET=0x441Aa472d14aa169CA8ec39aacbe7e60175431bf \
forge script script/DeployStipend.s.sol --rpc-url bnb_smart_chain_testnet --broadcast --slow \
  --with-gas-price 120000000 --priority-gas-price 120000000      # writes deployments/97.json
forge verify-contract --chain 97 --verifier sourcify <stipend> src/Stipend.sol:Stipend \
  --constructor-args $(cast abi-encode "c(address)" 0xbD875FBC6048461f703691793049Da082CeF9e78)

cd ../scripts
node g1-smoke.mjs --target live [--revoke-operator <old stipend>]   # -> results/g1-smoke-live.json, exit 1 on any mismatch
```

A second live run on the same day skips the faucet step (`TooSoon`, 24 h per address) and creates the next allowance id.

## Appendix: tBNB used

| | Deployer | Agent |
|---|---|---|
| Before the deployment | 0.0957652863 | 0.0034424982 |
| After v1 deploy + v1 smoke run | 0.0943153035 | 0.0042628490 |
| **Now** (after v2 deploy + v2 smoke run) | **0.0929462809** | **0.0050828280** |

Gas spent on deployment and smoke runs:

| Phase | Deployer | Agent | Total |
|---|---|---|---|
| v1 | 0.00045 | 0.00018 | 0.00063 |
| v2 | 0.00037 | 0.00018 | 0.00055 |
| **Total** | | | **0.00118** |

The deployer also sent 2 × 0.001 tBNB to the agent through `createAllowance`; that stays in project wallets. The budget was 0.04 tBNB.
