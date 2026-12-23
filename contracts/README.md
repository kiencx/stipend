# Stipend contracts

Encrypted spending allowances for AI agents, on BNB Smart Chain testnet (chain 97) with the Zama Protocol (FHEVM).

| File | What it is |
|---|---|
| `src/Stipend.sol` | The policy contract. Non-custodial operator of the owner's confidential token. No proxy, no global admin. |
| `src/StipendFaucet.sol` | Testnet helper: one transaction mints USDCMock, approves and wraps it into the caller's cUSDCMock balance, once per address per 24 h. |
| `src/StipendRFQ.sol` | **The V4 contract**, deployed as `0xD8505C19d13F09D05fa44D1b838557B9fc85898D` (reference) and `0x337c2C18108630f3bd5cDA90cDdD7884DD61242C` (guest market). Its source comments still say "spike" to stay identical to the verified source. Sealed-bid RFQ that is the agent of one Stipend allowance: sellers quote encrypted, one `settle` pays once through Stipend into escrow and forwards `isWinner ? received : 0` to every seller. See `docs/v4/ARCHITECTURE.md`. |
| `src/interfaces/IERC7984Legacy.sol` | Minimal interface matching the selectors of the cUSDCMock deployed on chain 97. |
| `script/DeployStipend.s.sol` | Deploys both contracts and writes `deployments/97.json`. |
| `test/spike/SpikePay.sol`, `test/spike/HandleProbe.sol` | Contracts of the initial feasibility spike, kept for the record (`docs/fhevm-spike.md`). Not part of the deployment. |

Deployed addresses: `deployments/97.json`. Deployment, live smoke run and BscScan verification commands: `docs/deployment.md`.

## How it works

1. The owner calls `cUSDCMock.setOperator(stipend, until)` once (keep `until` short).
2. The owner calls `createAllowance(agent, encPerTxCap, encPeriodCap, proof, periodLength, expiry, maxPaymentsPerPeriod)`. Both caps are encrypted client-side under one input proof. `owner = msg.sender`. Any `msg.value` is forwarded to the agent as gas.
3. The agent calls `pay(id, merchant, encAmount, proof, invoiceId)`. Public checks revert; encrypted checks never do:

```
approved    = (amount <= perTxCap && amount <= room) ? amount : 0      // FHE.select, no branch
room        = periodCap - min(spentInPeriod, periodCap)                // saturates at 0, never wraps
transferred = token.confidentialTransferFrom(owner, merchant, approved) // token moves 0 if the owner is short
spentInPeriod = transferred + spentInPeriod                            // amount-first operand order
lifetimeSpent = transferred + lifetimeSpent
```

Public checks, in order: allowance exists, caller is the agent, not revoked, not paused, `block.timestamp < expiry`, merchant is not `0`/Stipend, merchant on the allowlist when it is enabled, `(id, merchant, invoiceId)` not used before (then marked used), period rollover, `paymentsInPeriod < maxPaymentsPerPeriod` (refused zero-amount attempts count too).

Owner functions: `updateCaps` (keeps spending), `setMerchants`, `setAllowlistEnabled`, `pause`, `unpause`, `setTripwire` / `rearmTripwire`, `revoke` (terminal), `addViewer` / `removeViewer` (max 3). Views: `getAllowance`, `getEncryptedState`, `getTripwireState`, `getViewers`, `isMerchantAllowed`, `isInvoiceUsed`.

## Who can decrypt what

"ACL" means the protocol's access list: user decryption needs the user AND the decryption context (`contractAddress`) to hold persistent access to the handle.

| Data | Owner | Agent | Merchant | Viewer | Outsider |
|---|---|---|---|---|---|
| Per-payment cap, period cap | Yes | **Cannot decrypt (enforced by the ACL)**; can only infer by paying (see below) | No | Yes (caps current when added, and every later cap) | No |
| Tripwire state (`armed`, when the tripwire is on) | Yes | No (it sees only 0 receipts) | No | Yes | No |
| Spent in period, lifetime spent | Yes | No ACL access, **but not secret from the agent**: it knows every amount it asked for and can decrypt every receipt, so it can sum them | No (it knows its own receipts) | Yes (from the moment it is added) | No |
| One payment's amount (`transferred`) | Yes | Yes (its own payments) | Yes (what it received) | Yes, for payments made while it is a viewer | No |
| Whether a payment succeeded | Yes | Yes | Yes | Yes | No |
| Owner, agent, merchant addresses; timing; payment count; invoice ids; handles | Public | Public | Public | Public | Public |

The headline property is the first row: **the agent cannot decrypt its caps.** It does not hold them, so a prompt-injected agent cannot simply read them out. It CAN learn them by spending attempts: every receipt it decrypts is either the amount or 0, so each payment answers one comparison against the caps. A binary search needs about log2(range) attempts (an internal review recovered an exact per-payment cap in 27 payments over 3 periods). `maxPaymentsPerPeriod` limits how fast this goes (at most that many attempts per period), not how much is eventually learned, and every successful attempt moves real funds to the chosen merchant. Owners who care should keep the allowlist on and `maxPaymentsPerPeriod` low, and can turn on the tripwire (next section).

### Tripwire (against cap probing)

`setTripwire(id, true)` stores an encrypted boolean `armed` (seeded as `eq(periodCap, periodCap)`, which only holders of `periodCap` can have computed). In `pay`, while the tripwire is on, `ok = armed AND withinCaps` and the new `armed` is that `ok`: the first payment in a period that a cap refuses keeps `armed` false, and every later payment of the period moves an encrypted zero whatever its amount. A rollover re-seeds it; `rearmTripwire` re-arms it within a period. `armed` is granted to the owner and viewers like the caps (decrypt with Stipend as the context) and never to the agent, the merchant or the token. The stored handle changes on every payment whatever the outcome, and a refused payment costs the same HCU as a paid one, so neither the handle nor the cost tells a tripped wire apart. What is public: whether the tripwire is on, and any `rearmTripwire` call.

Effect, in the scenario of `test/unit/StipendTripwire.t.sol` (`test_probe_*`: per-payment cap 37.421337 known to be below 100.00, 10 payments per period; found, periods, payments and total moved are pinned with `assertEq` on the real contract, and the web Probe Lab replays the same algorithms with the same numbers):

| Prober | Answer | Periods | Payments | Moved to the merchant |
|---|---|---|---|---|
| No tripwire, binary search | 37.421337 (exact) | 3 | 27 | 611.88 |
| Tripwire, binary search that reads every 0 as "over the cap" | 0.097655 (wrong) | 3 | 27 | 1.56 |
| Tripwire, binary search that waits for the next period after a 0 | exact | 11 | 27 | 611.88 |
| Tripwire, ascending: each period pays `lo + (hi - lo) * k / (rate + 1)`, k = 1..rate, stops at the first 0 | exact | 8 | 40 | 1,138.21 |

The tripwire leaves one refusal per period, but a prober that spends it well learns about log2(rate + 1) bits per period, so a search takes about log_(rate+1)(range) periods (4 at 100 payments per period). It is a speed bump plus an owner alarm, strongest with a low `maxPaymentsPerPeriod` and the allowlist on; it does not prevent inference. Whether it is on is public, so an agent that knows it is on knows after its first 0 that the rest of the period is locked; whether and when it tripped is hidden from merchants and third parties. Cost: an honest payment over a cap also locks the period (off by default). After `setTripwire(id, false)` the `armed` handle stays non-zero but stale.

Tests: `test/unit/StipendACL.t.sol` (`test_agentNeverGetsCaps_acrossLifecycle`, `test_matrix_*`), `test/fork/StipendFork.t.sol` (`test_fork_fullFlowAndWhoDecryptsWhat`), and the live run. On chain the agent's decryption request was refused by `@fhevm/sdk`'s check against the real ACL (`AclUserDecryptionError`) before it reached the relayer; a refusal by the KMS itself was not exercised (`docs/deployment.md`).

### Decryption contexts (for the SDK)

| Handle | Decrypt with `contractAddress` = | Why |
|---|---|---|
| `perTxCap`, `periodCap`, `spentInPeriod`, `lifetimeSpent` (`getEncryptedState`), `armed` (`getTripwireState`, an `ebool`) | **Stipend** | Stipend holds them persistently (`allowThis`). |
| `transferred` (from the `Payment` event or `pay`'s return value) | **the token** (cUSDCMock) | The token holds it persistently; Stipend only has transient access during `pay`. |

### Viewers

- `addViewer` grants the CURRENT caps and accumulators. Every handle created later (new caps, new accumulators, new receipts) is granted to the viewers listed at that moment.
- Receipts of payments made before a viewer was added are not shared. Stipend deliberately keeps no persistent access to `transferred`, so it cannot grant old receipts later. The viewer still sees the totals.
- `removeViewer` stops sharing NEW handles. ACL grants cannot be withdrawn: a removed viewer keeps every handle it was given.
- The agent, the owner, Stipend and the token cannot be viewers.

## Design decisions

| # | Decision | Where |
|---|---|---|
| 1 | Inherits `ZamaBscConfig` (`ZamaEthereumConfig` reverts on chain 97). | `Stipend is ZamaBscConfig` |
| 2 | Accumulators are `add(transferred, acc)`. Each accumulator chain starts from a per-allowance zero `sub(periodCap, periodCap)`, recomputed at each rollover. Anyone can predict the bytes of that handle (see Threat model), but only holders of `periodCap` (Stipend, owner, viewers) can make the executor compute it and so obtain ACL access to it; neither the token, an agent nor a merchant can obtain access to a handle equal to an accumulator. Either measure alone prevents the collision with a fresh merchant balance found in the feasibility spike (`docs/fhevm-spike.md`) (the seed makes the operand order irrelevant for that collision); both are kept, and the order is pinned by `test_collision_accumulatorsUseAmountFirstOperandOrder`. The seed also keeps allowances created in the same block apart. Cost: one `sub` (about 160k HCU) per create and per rollover. | `createAllowance`, `_startPayment`, `_recordPayment` |
| 3 | `spentInPeriod` and `lifetimeSpent` share a handle until the first rollover. Tests never assert they differ before a reset. | |
| 4 | Stipend grants `transferred` to the agent and every current viewer; the token already grants owner, merchant and itself. Stipend does NOT `allowThis(transferred)` (see Viewers). | `_recordPayment` |
| 5 | `owner = msg.sender`; there is no owner parameter. | `createAllowance` |
| 6 | The token is an immutable constructor argument (cUSDCMock in the deployment). Second layer: a returned `transferred` reverts with `UntrustedTransferred` if it is zero, if the TOKEN does not hold it persistently (an honest receipt always is: `_update` calls `allowThis(transferred)`), if Stipend already holds it persistently (a cap or accumulator of any allowance), or if Stipend cannot use it. The token-persistence condition was added after an internal security review (finding R1, `docs/security-review.md`): without it a hostile token could recompute and return `pay`'s transient intermediate `room` (= periodCap − spent) and Stipend would grant it to the agent. The token cannot get ACL access to any of `pay`'s intermediates (`min`, `room`, the rollover zero, the `le`/`and` booleans, the amount): Stipend grants it only `approved`, whose value an honest receipt reveals anyway. Tests: `test_maliciousToken_*`, `test_R1_*`. | `token`, `_checkTransferred` |
| 7 | Caps come only from the owner (`createAllowance`, `updateCaps`). The agent's input is only the amount. | |
| 8 | `updateCaps` never touches the accumulators; they change only in `createAllowance` and at period rollover. `room` uses `min`, so lowering the cap below what was spent leaves zero room instead of wrapping. | `updateCaps`, `_approvedAmount` |
| 9 | No function takes a raw `euint64`. Every ciphertext enters through `FHE.fromExternal`. With an EMPTY proof, `fromExternal` accepts any handle the caller is allowed on, so every imported handle is also checked: refused if Stipend already holds it (`HandleAlreadyHeld`), and the executor/ACL refuse any handle Stipend cannot use. | `_importCaps`, `_requireNotHeld` |
| 10 | No branch or revert depends on an encrypted value. | |
| 11 | The agent's "No ACL access" on spending is not a secrecy guarantee (table above). Negative ACL tests on spending are ACL tests only. | |
| 12 | Threat-model notes below. | |

Other choices worth a reviewer's attention:

- **Invoice scope is `(allowance, merchant, invoiceId)`**, not `(merchant, invoiceId)` as first designed. A global per-merchant flag lets anyone who sees an invoice id in the mempool burn it first from an allowance of their own (a zero payment), griefing the real payer. Per-allowance scope still stops an agent from paying the same invoice twice. The merchant must treat an invoice as single-use on its side anyway.
- **Refused payments consume the invoice and count toward `maxPaymentsPerPeriod`.** That is the point of the counter: it limits the rate of cap probing (see Threat model).
- **Periods are aligned** to whole periods since creation (`periodStart` jumps by multiples of `periodLength`).
- **`expiry` is exclusive**: the allowance can pay while `block.timestamp < expiry`.
- **Reentrancy lock** (transient storage) on `createAllowance` and `pay`. The pinned token has no callbacks on the handle-based `confidentialTransferFrom`, but the lock removes the question.
- **Merchant may be the agent.** Allowed by design: the loss is bounded by the caps. Use the allowlist to prevent it.
- `lifetimeSpent` could wrap only after 2^64 − 1 units (1.8e13 tokens) through one allowance.

## Threat model notes

- **Handles are predictable and handle equality is public.** A binary operation's result handle is keccak256 over the operation, its operands, the scalar flag, the ACL address, the chain id, the previous block hash and `block.timestamp` (`test/mocks/HandleFormula.sol`), not over the calling contract. Anyone can compute in advance the handle an operation will produce in a block; knowing a handle grants no access to it. Equal handles mean equal values and shared ACL entries. Stipend's mitigations are in decisions 2 and 6.
- **What observers see:** addresses, timing, payment count, invoice ids, which allowance paid which merchant, and the handles. A refused payment and an accepted one look the same on chain.
- **The token is trusted for its own handles.** cUSDCMock is a UUPS-upgradeable proxy whose owner (`0xE3c1b892FfC56d7653c7F9c76Bc2D91AEe768d17`) can upgrade it, pause it, maintain a denylist, and add **observers** that get wildcard user-decryption delegation over every handle the token holds (balances and `transferred`; not Stipend's caps or accumulators). Today there are no observers, no pauser and the token is not paused. A malicious upgrade could already move or reveal any balance; Stipend's own guarantee is narrower and holds against it: the token cannot make Stipend grant one of Stipend's own handles (caps, accumulators) to anyone (decision 6, `test_maliciousToken_*`).
- **Operator power.** On this legacy ERC-7984, an operator can move ANY amount until `until`. Stipend is that operator, so a bug in Stipend is a bug with the owner's whole balance. Mitigations: small non-upgradeable contract, tests, short `until`, a dedicated spending wallet.
- **Agent key compromise.** Loss is bounded by the per-payment cap, the period budget and `maxPaymentsPerPeriod`, until the owner calls `pause` or `revoke`.
- **Cap probing.** Caps cannot be decrypted by the agent or a merchant, but they can be inferred by paying. The **agent** learns from each receipt whether an amount passed, so it can binary-search either cap in about log2(range) attempts. A **merchant** can do the same by raising its quote until payments come back as 0. `maxPaymentsPerPeriod` bounds the attempts per period, i.e. the RATE, not the total over many periods. Every successful probe moves real funds (to a merchant the agent may control when the allowlist is off), and a merchant's successes cost it a delivery. Mitigations: allowlist on, low `maxPaymentsPerPeriod`, the owner watching spending, `pause`/`revoke`.
- **Token denylist can block Stipend.** The token owner can denylist Stipend itself (the operator check runs `_requireNotBlocked(msg.sender)`), which makes every `pay` revert: a denial of service on all allowances. Funds are not at risk.
- **`revoke` does not remove the token operator.** Stipend cannot call `setOperator` for the owner. Revoking one allowance leaves Stipend an operator until `until`, which other allowances of the same owner need anyway. To withdraw completely the owner (or the UI on its behalf) must call `token.setOperator(stipend, 0)`.
- **Fixed per allowance:** `agent`, `expiry`, `periodLength` and `maxPaymentsPerPeriod` cannot be changed after creation. To change them, revoke and create a new allowance (caps, allowlist, pause and viewers can be changed).
- **HCU allowlist.** The chain's `HCULimit` has an allowlist that is currently OFF (`isAllowlistActivated() == false`, checked 17/12/2026). If Zama turns it on, every FHE operation from a contract that is not admitted reverts with `CallerNotAllowlisted`, including all of Stipend. Open question for Zama; check before relying on the deployment.
- **Viewer removal** does not revoke old grants (see Viewers).
- **Zama infrastructure** (coprocessors, KMS, relayer) is trusted for confidentiality and correctness of decryption.

## Cost

Measured by the real `HCULimit` on chain 97 and in `test_fork_hcuAndGas` (limits: 20,000,000 HCU per transaction, 5,000,000 depth). The tripwire rows come from the fork test `test_fork_hcuAndGas_tripwire` (the real `HCULimit` bytecode on a fork of chain 97), not from a chain measurement; that test asserts a paid, a refused and a locked payment cost the same HCU:

| Call | HCU | HCU depth (forge) |
|---|---|---|
| `pay` | 1,669,064 | 979,000 |
| `pay` with period rollover | 1,831,064 | 1,141,000 |
| `pay`, tripwire on (paid, refused or locked alike) | 1,694,064 | 1,004,000 |
| `pay`, tripwire on, with period rollover | 1,976,064 | 1,166,000 |
| `setTripwire(true)` / `rearmTripwire` | 120,000 | |
| `createAllowance` | 162,000 | |

The fix for finding R1 adds one ACL read (no HCU) to `pay`.

Gas on chain: see `docs/deployment.md`.

## Build and test

```sh
cd contracts
forge soldeer install
forge build

BNB_SMART_CHAIN_TESTNET_RPC_URL=https://bsc-testnet-rpc.publicnode.com forge test   # the full suite (unit + fork)
forge test                               # without the RPC variable the fork suites FAIL (never skip)
FOUNDRY_PROFILE=unit forge test          # test/unit only, no RPC: a fast local loop, NOT the full suite
```

CI (`.github/workflows/ci.yml`): the `contracts` job runs `forge build` and the unit profile (no RPC). The `fork` job runs plain `forge test` (unit + fork, the full suite) on every push to `main` and every pull request. Its RPC is `BNB_SMART_CHAIN_TESTNET_RPC_URL` from a repository secret or variable when one is set, otherwise the public `https://bsc-testnet-rpc.publicnode.com`; the run is retried up to 3 times because a public RPC can fail transiently.


| Suite | Needs RPC | Contents |
|---|---|---|
| `test/unit/Stipend.t.sol` | no | every public rule of `createAllowance`, `pay`, periods, `updateCaps`, management, viewers |
| `test/unit/StipendACL.t.sol` | no | who-decrypts-what matrix, agent never gets caps, viewer lifecycle, collision regression |
| `test/unit/StipendSecurity.t.sol` | no | malicious token (including finding R1: every transient intermediate of `pay`), empty proofs, proof replay, reentrancy |
| `test/unit/StipendSecurityR1c.t.sol` | no | finding R1c: a token that owns an allowance returns its own cap as `transferred`: refused only by the "Stipend already holds it" clause of `_checkTransferred` (and shown to leak without it) |
| `test/unit/StipendFuzz.t.sol` | no | single-payment fuzz and random-sequence invariants |
| `test/unit/StipendFaucet.t.sol` | no | faucet |
| `test/fork/StipendFork.t.sol` | yes | the same flows against the real cUSDCMock bytecode, HCU |
| `test/fork/SpikePayFork.t.sol` | yes | feasibility spike assumptions A1–A7 (`docs/fhevm-spike.md`) |

Unit tests use `test/mocks/MockConfidentialToken.sol`, a double that reproduces the deployed token's checks, its order of FHE operations and its ACL grants (not its pause, denylist, observers or upgradeability).

Deploy:

```sh
forge script script/DeployStipend.s.sol --rpc-url bnb_smart_chain_testnet --broadcast --slow \
  --with-gas-price 120000000 --priority-gas-price 120000000
```

The explicit gas prices are required on chain 97: without them forge prices the transaction at 1 wei and it is never mined.
