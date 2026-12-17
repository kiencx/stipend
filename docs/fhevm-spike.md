# Feasibility spike: can Stipend be a non-custodial ERC-7984 operator on chain 97?

Date: 17 Dec 2026. Network: BNB Smart Chain testnet (chain 97). Scope: the seven assumptions (A1–A7) the design depended on, listed under "Results by assumption".

## Verdict

**Proceed with the non-custodial design (a policy contract that is the owner's token operator), with seven named changes (below). No fallback (a custodial design, or our own test token) is needed.**

All seven assumptions hold on the real chain. A minimal operator contract (`SpikePay`) computed an approved amount under FHE, pulled it from the owner's real cUSDCMock with `confidentialTransferFrom(owner, merchant, euint64)`, and added the returned `transferred` to an encrypted `spent`. The merchant then decrypted `transferred` from Node: 25 for the in-cap payment, 0 for the over-cap one, about 5 s after the receipt. The full `pay()` arithmetic (per-payment cap, period room, spent in period, lifetime total) costs 1,654,096 HCU, against a cap of 20,000,000 per transaction.

The spike also found one thing the design did not foresee: **handle collision**. Result handles are a deterministic function of the operation and its operands, not of the contract that computes them. When `spent` and the merchant's balance both start uninitialised, the token's `add(balance, transferred)` and our `add(spent, transferred)` produce the same handle. They then share ACL entries: the merchant can decrypt our `spent`, and the owner can decrypt the merchant's balance. Colliding handles always hold equal values, so no hidden value leaks, but the equality is public and per-handle ACL reasoning breaks. Swapping the operand order avoids it (verified on the real executor).

### Changes to the contract design

1. **Config contract.** Inherit `ZamaBscConfig` (or `ZamaMultiChainConfig`). **Do not use `ZamaEthereumConfig`**: on chain 97 its constructor reverts with `ZamaProtocolUnsupported()` (A7).
2. **Accumulators.** Write `spentInPeriod = FHE.add(transferred, spentInPeriod)` and `lifetimeSpent = FHE.add(transferred, lifetimeSpent)`, with `transferred` first, so no Stipend handle can equal the token's `add(balance, transferred)`. Add "handle equality is public" to the threat model (now in `contracts/README.md`).
3. **ACL grants on `transferred`.** The token already grants persistent access to `from` (owner), `to` (merchant) and itself, and only transient access to the caller (Stipend). Stipend must call `FHE.allow(transferred, agent)` and `FHE.allow(transferred, viewer)` itself. It does not need to grant the merchant (A2). The transient access Stipend gets is enough for those `FHE.allow` calls; this was verified live in `payFull`.
4. **`owner` is always `msg.sender` at `createAllowance`.** Zama's ERC-7984 guidance says an operator should pull only from `msg.sender`. Stipend deliberately pulls from a stored `owner` while the agent calls. That is safe only if `owner` can never come from a parameter.
5. **HCU allowlist.** The chain's `HCULimit` has an allowlist that is **off today** (`isAllowlistActivated() == false`). If Zama turns it on, every FHE operation from a non-admitted contract reverts with `CallerNotAllowlisted`, and fork tests cannot show this. Ask Zama, and check `isAllowlistActivated()` before relying on the deployment.
6. **UX: warm up encryption.** The first `sdk.encrypt` in a fresh process takes about 30 s: the SDK downloads the FHE public key and CRS and verifies them against `KMSGeneration` on **Sepolia**. Later calls take about 4 s. Decryption is about 5 s. Start the SDK on page load, and show "preparing encryption" in the UI.
7. **Threat model, the token itself.** cUSDCMock is a UUPS-upgradeable proxy with an owner (`0xE3c1b892FfC56d7653c7F9c76Bc2D91AEe768d17`), a pause switch, a denylist, and an **observer** mechanism. The owner can add observers, and each observer gets wildcard user-decryption delegation from the token, so it could read every handle the token can (balances and `transferred`, but not Stipend's caps). Today there are no observers, no pauser, and the token is not paused.

## Results by assumption

| # | Assumption | Status | Evidence (live = real chain 97; anvil = real bytecode on a local fork; forge = `@fhevm/forge` fork) |
|---|---|---|---|
| A1 | After `confidentialTransferFrom(from,to,euint64)` the token grants `msg.sender` transient access to `transferred` | **Confirmed** | Source: deployed `ERC7984Upgradeable` ends with `FHE.allowTransient(transferred, msg.sender)`. Live: `pay()` ran `spent = add(spent, transferred)` successfully (tx `0x7e7a9016…`). The owner decrypted `spent` = 25,000,000 from Node. ACL afterwards: `persistAllowed(transferred, SpikePay) == false`, so the access is transient only. forge: `test_A1_*` (in cap, over cap → 0, owner short of funds → 0). |
| A2 | The token lets the recipient (`to`) decrypt `transferred` | **Confirmed** | Source: `_update` calls `FHE.allow(transferred, to)` and `FHE.allow(transferred, from)`. Live: the merchant decrypted `transferred` through the relayer/KMS with `@zama-fhe/sdk` 3.9.2 from Node: 25,000,000 (in cap), 0 (over cap), 20,000,000 (`payFull`). ACL: merchant, owner and token are persistent; agent has none. |
| A3 | The token checks `FHE.isAllowed(amount, msg.sender)`, so we must `FHE.allowTransient(amount, token)` before calling | **Confirmed, with detail** | Two separate checks apply. (1) Token guard: `require(FHE.isAllowed(amount, msg.sender))` reverts with `ERC7984UnauthorizedUseOfEncryptedAmount(handle, caller)` (forge `test_A3_tokenRejectsHandleTheCallerCannotUse`). Stipend passes it automatically, because it computed `approved`. (2) Executor: without `allowTransient(approved, token)`, the token's own FHE operations on `approved` revert with **`ACLNotAllowed(approved, cUSDCMock)`** (`0x9de3392c…`). Seen on live (eth_call simulation), on anvil, and in forge `test_A3_withoutTransientGrantTokenReverts`. Order: `allowTransient(approved, token)`, then call the token. |
| A4 | One `pay()` stays within the per-transaction HCU limits | **Confirmed, large margin** | Live caps read from `HCULimit` v0.5.0 (`0x7bDfa66E…441E`): 20,000,000 per tx, 5,000,000 depth per tx, block cap uint48 max. HCU measured by the **real** HCULimit (packed storage slot, see Method): `pay()` 952,128; `payFull()` (the full `pay()` arithmetic) 1,654,096; `wrap` 586,096; `setCaps` 64. forge `lastHCU()` gives the same totals and depths of 573,000 (`pay`) and 815,000 (`payFull`). Depth on the real contract cannot be read, but it did not revert under its 5M cap. Neither `lifetimeSpent` nor the two caps need to be dropped. |
| A5 | One input proof can carry two encrypted values | **Confirmed** | Live: the relayer returned one 262-byte proof for two `euint64` handles (index bytes `00`/`01`). `pay(merchant, amount, cap, proof)` and `setCaps(perTx, period, proof)` were both accepted by the real InputVerifier. A proof made for another user is refused with `InvalidSigner(address)` (`0xbf18af43…`) on live, anvil and forge (`test_A5_proofIsBoundToSender`). |
| A6 | User decryption works in Node (merchant key) and in the browser, under 15 s | **Confirmed for Node; browser not tested** | Live `scripts/latency.mjs`, 3 fresh payments, receipt → merchant holds the cleartext: **5.5 s** (cold: new transport key pair and permit), **4.6 s** and **5.7 s** (warm). Each succeeded on the first attempt. Owner decryption of `spent` via SpikePay: 3.3 s. The browser path (`web()` relayer, wallet-signed permit) was **not** exercised. |
| A7 | Which config contract to inherit for chain 97 | **Resolved; the initially assumed `ZamaEthereumConfig` is wrong** | `@fhevm/solidity` 0.14.9 `ZamaConfig.sol` routes chain 97 in `getBscCoprocessorConfig()` and `getCoprocessorConfig()`, not in `getEthereumCoprocessorConfig()`. forge `test_A7_bscConfigResolvesChain97Stack` (the stored config equals Zama's published chain-97 addresses) and `test_A7_ethereumConfigRevertsOnChain97` (`ZamaProtocolUnsupported`). Live: `SpikePay is ZamaBscConfig` deployed and computed. |

Extra finding: **handle collision.** forge `test_finding_spentCollidesWithFreshMerchantBalance`. Live: `spent` handle == merchant balance handle == `0x961055cf255f3581874a6ca685633a31a2847b97abff00000000000000610500` (`scripts/results/spike-live.json`, `spentCollidesWithMerchantBalance: true`), and the ACL shows `persistAllowed(spent, merchant) == true`. A probe on the real executor (`contracts/test/spike/HandleProbe.sol`, run on anvil) showed that `add(0,x)` is deterministic across calls and that `add(0,x) != add(x,0)`, so operand order is a working mitigation. With a merchant that already holds a balance, the negative ACL checks behave as expected: outsider, agent and merchant are all refused on `spent` (`test_negativeACL_outsiderAgentMerchantCannotDecrypt`).

## Live run on chain 97

Addresses (all throwaway, testnet only; keys only in the gitignored `.env`):

| Role | Address |
|---|---|
| Owner / deployer | `0x358aC78450594066376737E1bad32a22e772aB5B` |
| Agent | `0x2443eC1e086c674Ef28AA891a0e3a0Af5DB57b79` |
| Merchant | `0x21789dc925Fb23f42998aBA55848F1a9B8b064f3` (never funded; decryption needs only a signature) |
| SpikePay (spike only, not Stipend) | `0xe76697191a6c2445a352b83dc73e4ff50a31cefe` |

`scripts/spike.mjs --target live` (gas price 0.1 gwei):

| Step | Tx | Gas used | HCU metered in block (real HCULimit) |
|---|---|---|---|
| fund agent gas (0.004 tBNB) | [0x4b4bde78…](https://testnet.bscscan.com/tx/0x4b4bde784edc2348cf573fd78090cef1616d02ce8520b296198bdc768c0a2293) | 21,000 | – |
| USDCMock.mint | [0xb7ca83d6…](https://testnet.bscscan.com/tx/0xb7ca83d63cb0f0ca7bbd97da92d032d0b3468cb9ac05dd8ccb29ccb707c366e0) | 52,575 | 0 |
| USDCMock.approve | [0x1cd8a443…](https://testnet.bscscan.com/tx/0x1cd8a44306a5db43d3df63126a96f86ea0854561d09a8336d48c329f93a0e786) | 46,892 | 0 |
| cUSDCMock.wrap | [0xa2d73f4e…](https://testnet.bscscan.com/tx/0xa2d73f4ecb64a1744153c42564c275a96cc8ea11ea9bc93a6d9ca61e47fb7264) | 374,961 | 586,096 |
| deploy SpikePay | [0xc12694ea…](https://testnet.bscscan.com/tx/0xc12694ea89192251efd5e6cef639b1f20d68e401ef3fb981cbdb8b7a724a92e1) | 1,233,111 | – |
| cUSDCMock.setOperator | [0x49267d94…](https://testnet.bscscan.com/tx/0x49267d945bde25e11fc9901c804e08f1bfbaff718235e35a5ee3bc794c6cbf24) | 51,210 | 0 |
| `pay()` in cap (25 ≤ 100) | [0x7e7a9016…](https://testnet.bscscan.com/tx/0x7e7a90164477db68faf20c129d1d1b1f23823106643156ee0473048ce2a5132d) | 813,820 | 952,128 |
| `pay()` over cap (250 > 100) | [0xe96d4e5e…](https://testnet.bscscan.com/tx/0xe96d4e5ee902cd59df2a7b3cc1d90e50608ea96aed144e9b48a9de07c0e6a3c1) | 747,473 | 2,191,192 (block shared with another FHE tx; anvil alone: 952,064) |
| `setCaps()` (2 values, 1 proof) | [0xb1bc8d3a…](https://testnet.bscscan.com/tx/0xb1bc8d3a3476578a9fd9d2c9c673ea859734e60497728b1dc2dfb142407c7581) | 567,388 | 64 |
| `payFull()` #1 (full `pay()` arithmetic) | [0x24162034…](https://testnet.bscscan.com/tx/0x241620342c42d237e768e45d406c4a6b84120ec3543bb5a33dfb09327cccd5ad) | 885,671 | 1,654,096 |
| `payFull()` #2 | [0x19c4d6cd…](https://testnet.bscscan.com/tx/0x19c4d6cda52b62ced6f0b9c5d87db5dce560943a95b9f898977f0ff12d261e12) | 885,671 | 1,654,096 |

Merchant decryption (Node, `@zama-fhe/sdk` 3.9.2, `bscTestnet` preset, `node()` relayer), right after the last receipt, one request for three handles: 25,000,000 / 0 / 20,000,000, correct, first attempt, 5.6 s including key pair and permit.

`scripts/latency.mjs` (A6), one in-cap payment per run, merchant SDK cold on run 1:

| Run | Tx | Encrypt (relayer) | Submit → mined | Receipt → merchant has cleartext | Value |
|---|---|---|---|---|---|
| 1 | [0x84f0e640…](https://testnet.bscscan.com/tx/0x84f0e640f9dbd8f0c47b58fb72f8191873aaac183fa722708c8282cacb74c94c) | 29.2 s (cold: key fetch + Sepolia verification) | 6.0 s | 5.5 s | 1,000,000 ✓ |
| 2 | [0x189e903e…](https://testnet.bscscan.com/tx/0x189e903e8e75958d94d6dc6e5f983798ab004d4897bf6294ac94504a35d192be) | 4.1 s | 5.5 s | 4.6 s | 1,000,001 ✓ |
| 3 | [0x74dd59ea…](https://testnet.bscscan.com/tx/0x74dd59ea124801b4efb34d18024a91e6d4739773d8efdcb7f8fb76ad94f70164) | 3.7 s | 5.6 s | 5.7 s | 1,000,002 ✓ |

Spend: about 0.00079 tBNB of gas in total. The deployer has 0.0958 tBNB left; 0.0034 tBNB of the 0.004 sent to the agent remains with the agent.

## Method: the three routes and what each proves

1. **forge fork** (`contracts/test/fork/SpikePayFork.t.sol`, `@fhevm/forge` 0.14.1). `fhevm.createSelectFork` forks chain 97. The token, its implementation and USDCMock run their **real bytecode**. The FHEVM host contracts keep their **real storage and addresses**, but the library **replaces their code** with its cleartext implementation, registers its own input and KMS signers, and switches the HCU allowlist off. Inputs come from `encryptValues` (proofs signed by the library's signers). *Proves:* contract logic, the token's real checks and ACL grants, revert selectors, and decryption permissions under the library's ACL. *Does not prove:* the real InputVerifier, executor or ACL code, coprocessors, KMS or relayer. Its gas is not real (cleartext overhead: 921k for `pay` vs 814k real).
2. **anvil fork, real bytecode** (`scripts/spike.mjs --target anvil`). A plain anvil fork of chain 97 with no library: **real** ACL, executor, InputVerifier and HCULimit code, fed with **genuine input proofs from the Zama testnet relayer** (encryption needs no gas). *Proves:* the real InputVerifier accepts our proofs (2 values in 1 proof), the real ACL and executor behaviour (A1, A3), the real HCU caps and per-tx HCU, real gas. *Does not prove:* decryption, because the handles never reach the real coprocessors.
3. **live** (`scripts/spike.mjs --target live`, `scripts/latency.mjs`). Everything on chain 97, plus user decryption through relayer and KMS. This is what settles A2 and A6.

**HCU measured by the real contract.** `HCULimit` v0.5.0 (source not verified anywhere) keeps its state in one packed ERC-7201 slot, `0xc13af6c5…ad6500`, located with a `prestateTracer` trace of `getMaxHCUPerTx()`. From the low bytes up, in 6-byte fields: block cap, HCU used in the last metered block, that block's number, max depth per tx, max per tx. Reading the slot at a receipt's block gives the HCU the real contract metered in that block. It equals one transaction's HCU only when no other FHE transaction shares the block (true on anvil; on live, the over-cap block was shared). This field layout is inferred, but it matched `@fhevm/forge`'s `lastHCU()` exactly for every transaction measured.

## Versions and configuration

| Item | Version |
|---|---|
| Foundry (forge/cast/anvil) | 1.10.1 (`7c15a1dd0c`, 2026-11-26), installed with `foundryup` |
| solc / EVM | 0.8.27 / cancun (as the Zama template) |
| `@fhevm/solidity` (Soldeer `@fhevm-solidity`) | 0.14.9. Note: npm `latest` still points to 0.13.4; 0.14.9 is tagged `next`. |
| `@fhevm/forge` (Soldeer `@fhevm-forge`) | 0.14.1 (as the template and docs). 0.14.2 is on npm (15 Dec) and not yet in the docs changelog; not used. |
| `encrypted-types` / `forge-std` | 0.0.4 / 1.11.0 |
| `@zama-fhe/sdk` | 3.9.2 (bundles `@fhevm/sdk` 0.13.9); `viem` 2.58.13 |
| Node / pnpm | 22.13.0 / 10.3.0 |
| Host contracts on chain 97 | FHEVMExecutor v0.6.0, ACL v0.5.0, HCULimit v0.5.0 (`0x7bDfa66E82659de3e47C6bc69E97B82f7142441E`) |
| cUSDCMock implementation | `0xc2200ccd…6795`, exact match on Sourcify: OZ Confidential Contracts 0.5.3 port, fhevm-solidity 0.13.0, solc 0.8.28 |

Config mechanism for chain 97: `contract X is ZamaBscConfig` (the constructor calls `FHE.setCoprocessor(ZamaConfig.getBscCoprocessorConfig())`). Forge fork: `getFhevmChain("testnet", "bnb_smart_chain_testnet")`. The RPC comes from `[rpc_endpoints] bnb_smart_chain_testnet = "${BNB_SMART_CHAIN_TESTNET_RPC_URL}"`. SDK: the `bscTestnet` preset with the `node()` relayer, no API key.

## Reproduce

```sh
# 0. Tooling (once)
curl -sSL https://foundry.paradigm.xyz -o foundryup-init.sh && sh foundryup-init.sh -y && ~/.foundry/bin/foundryup
export PATH="$PATH:$HOME/.foundry/bin"
cp .env.example .env   # fill DEPLOYER_PRIVATE_KEY/ADDRESS; agent/merchant keys are created on first script run

# 1. Contracts
cd contracts
forge soldeer install
forge build
BNB_SMART_CHAIN_TESTNET_RPC_URL=https://bsc-testnet-rpc.publicnode.com forge test -vv   # unit + fork suites, incl. the 14 spike tests
FOUNDRY_PROFILE=unit forge test                                                        # unit suites only, no RPC (the fork suites fail without one)

# 2. Scripts
cd ../scripts
pnpm install
# 2a. Real-bytecode simulation (no funds): terminal 1
anvil --fork-url https://bsc-testnet-rpc.publicnode.com --port 8545
#     terminal 2
node spike.mjs --target anvil            # -> results/spike-anvil.json
# 2b. Live (needs >= 0.01 tBNB on DEPLOYER_ADDRESS)
node spike.mjs --target live             # -> results/spike-live.json (txs, gas, HCU, ACL, decryptions)
node latency.mjs 3                       # -> results/latency-live.json
```

## Not verified, or verified only partly

- **Browser decryption** (the A6 browser half): not run. Node only.
- **HCU depth on the real contract**: not readable. The 573k/815k figures come from `@fhevm/forge`; on the real contract we know only that the 5M depth cap did not trip.
- **HCULimit slot layout**: inferred from storage, not from source (the source is unverified), but it is consistent with every independent measurement.
- **Allowlist**: off at block ~148.93M. Zama can switch it on at any time.
- **Fork-test ACL**: the ACL code under forge is the library's cleartext copy. Real-ACL behaviour comes from the anvil and live routes.
- The **observer/delegation** implications of the token were read from source only, not exercised.

## Where reality differed from the initial assumptions

| Assumed | Reality |
|---|---|
| `ZamaEthereumConfig` as the config contract | It reverts on chain 97. Use `ZamaBscConfig` / `ZamaMultiChainConfig`. |
| Stipend grants `transferred` to the merchant if the token has not | The token always grants `to` and `from`. Stipend must still grant the agent and viewers. |
| `spentInPeriod + transferred` | Operand order matters: write `transferred + spentInPeriod` to avoid colliding with the token's balance handles (new finding). |
| HCU limits of 20M per transaction and 5M depth (devnet figures; may differ) | The same values are live on chain 97. Our worst path uses 8% of the tx cap. |
| The token's only risk is that an operator is all-or-nothing | The token is also upgradeable and pausable, and has a denylist and observers that can be granted wildcard decryption. |
| Solidity ^0.8.26 | Template and pins use 0.8.27 (the token uses 0.8.28). Fine as a floor. |
| Not anticipated | The SDK `bscTestnet` preset verifies keys on **Sepolia** (`KMSGeneration` there), so clients also reach a Sepolia RPC (preset default: publicnode). First encryption about 30 s. |
| Not anticipated | HCU allowlist exists (`CallerNotAllowlisted`), currently off. |

Everything else checked beforehand matched what was observed: token proxy, implementation, decimals, rate and underlying; the legacy selectors (`confidentialTransferFrom(address,address,bytes32)` = `0xeb3155b5`, `…,bytes)` = `0xe064b9bb`, `setOperator(address,uint48)` = `0xd4febb96`, `wrap` = `0xbf376c7a`); open `mint` on USDCMock (executed live); protocol addresses; registry; and the relayer URL with no key.

## Files

- `contracts/test/spike/SpikePay.sol`: spike operator contract (minimal `pay`, `payWithoutTokenAllow`, the full `pay()` arithmetic: `setCaps` + `payFull`).
- `contracts/src/interfaces/IERC7984Legacy.sol`: minimal interface matching the deployed selectors.
- `contracts/test/spike/HandleProbe.sol`: handle-derivation probe (spike only).
- `contracts/test/fork/SpikePayFork.t.sol`: 14 fork tests.
- `scripts/spike.mjs`, `scripts/latency.mjs`: anvil and live end-to-end scripts. Results are in `scripts/results/*.json` (addresses, tx hashes, gas, HCU, ACL flags, decrypted values; no keys).
