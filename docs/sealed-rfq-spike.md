# Spike: sealed RFQ with escrow settlement (Stipend V4 candidate)

Branch `spike/sealed-rfq`. Contract `contracts/src/StipendRFQ.sol`, tests `contracts/test/unit/StipendRFQ.t.sol` and
`contracts/test/fork/StipendRFQFork.t.sol`, live run `scripts/rfq-live.mjs` (results in `scripts/results/rfq-live.json`).
`Stipend.sol` and the deployed v3 (`0xBe8293BCe85F65208AbDe0F28611B377a4A7fDeA`) are used as they are.

**Result: GO.** Every acceptance criterion passed on chain 97 (details below). No blocker: the empty-proof hand-off
to Stipend, the ACL across the three contracts, and confidential transfers out of the escrow all work, and a settlement
uses about 25% of the per-transaction HCU limit and about 42% of the depth limit.

## Design as built

1. **Setup (owner).** Deploy `StipendRFQ(stipend, operator)`; `owner = msg.sender`. Create a Stipend allowance with
   `agent = the RFQ contract`, then `bindAllowance(id)` (it checks that the allowance's owner is the owner and its
   agent is the RFQ contract). The tripwire is optional. `setSellers(list, true)` keeps a registry of approved sellers.
2. **Open (owner or operator).** `openRfq(sellers[2..3], deadline, pricing, specHash)`: only approved sellers, no
   duplicates. `pricing` is `SecondPrice` (Vickrey, the default) or `FirstPrice`. Everything about an RFQ is public.
3. **Quote (seller).** `submitQuote(rfqId, externalEuint64, proof)` before the deadline, encrypted for the RFQ
   contract with the seller as the user. A seller can replace its quote before the deadline. **An empty proof is
   refused**, so the input verifier binds every quote to (this RFQ contract, this seller). Copying another seller's
   ciphertext and proof reverts with `InvalidSigner` (tested). The RFQ contract keeps the quote (`allowThis`) and grants
   it only to its seller.
4. **Settle (owner or operator, one transaction after the deadline, no decryption).**
   - Ranking over the k sellers that quoted (k is public), with ties going to the lower index:
     `w0 = q0<=q1 & q0<=q2`, `w1 = !(q0<=q1) & q1<=q2`, `w2 = !(q0<=q2 | q1<=q2)`. Exactly one flag is true for
     any values (fuzzed). `p1 = min(min(q0,q1),q2)`, `p2 = max(min(q0,q1), min(max(q0,q1),q2))`. For k = 2:
     `w0 = q0<=q1`, `p1 = min`, `p2 = max`. For k = 1 there is no second price: the only seller is paid its own quote.
   - `price = p2` (second price) or `p1` (first price). There is **no separate cap rule in the RFQ**. The RFQ
     contract cannot read the caps, and Stipend already applies `price <= perTxCap && price <= room ? price : 0`,
     with the tripwire on top. So with second pricing the effective rule is `pay = p2 <= caps ? p2 : 0`, and it is
     applied where the caps live.
   - **One** `Stipend.pay(id, merchant = RFQ contract, FHE.toExternal(price), "", invoiceId)`. Before the call,
     `FHE.allowTransient(price, stipend)`. Stipend's `fromExternal` with an empty proof accepts the handle because
     the caller (the RFQ contract) is allowed on it, and `_requireNotHeld` passes because `price` is fresh. This uses
     one payment slot and one invoice id (`keccak256(rfq, rfqId)`).
   - For every seller that quoted: `out_i = select(isWinner_i, received, 0)`, then `allowTransient(out_i, token)`,
     then `token.confidentialTransfer(seller_i, out_i)` (selector `0x5bebed7e`, present on the deployed cUSDCMock
     implementation).
5. **Accounting.** The payouts are based on `received`, the receipt that Stipend returns. It is the token's own
   handle for what was credited to the escrow, and Stipend's `_checkTransferred` has already validated it. The flags
   are one-hot, so the payouts add up to exactly `received`: the escrow cannot pay out more than it got for this RFQ.
   If a cap, the tripwire or the owner's balance refused the payment, `received` is 0 and every payout is 0. Tests:
   the escrow balance ends at 0 after every settlement (unit, fork, fuzz), and a balance already sitting in the
   escrow is left untouched (`test_escrow_aPrefundedEscrowStillForwardsOnlyWhatThisRfqReceived`). A balance-delta
   check (`newBal - oldBal`) gives the same value with an honest token. It was not used because it costs one more FHE
   subtraction and adds no safety beyond Stipend's checks.
6. **Delivery.** Each seller decrypts its own payout, with the **token** as the decryption context. The winner sees
   a non-zero amount and delivers the order described by `specHash` (the spec itself is kept off chain). The owner
   decrypts the winner flags with the **RFQ contract** as the context, so it knows which seller should deliver.

## Who learns what

| Party | Can decrypt | Learns | Does not learn |
|---|---|---|---|
| Winning seller, paid, second price | its payout = p2 | That it won, and the **exact second-lowest quote**. With 2 sellers, that is the rival's exact quote. Also that p2 fit within the owner's caps. | Any other quote, which seller quoted p2, the caps |
| Winning seller, paid, first price | its payout = its own quote | That it won, and that its quote fit within the caps | Any other quote |
| Winning seller, refused (cap, tripwire or owner balance) | payout 0 | Cannot tell this from losing, unless its bid was so low that it was sure to win. Then a 0 tells it that the price was over the caps (one cap comparison; see Risks). | Whether it won |
| Losing seller | payout 0 | "Lost, or the payment was refused" | Anything else |
| The only seller that quoted (k = 1) | its own quote, payout | It knows it was alone (`quoteCount` is public). A 0 means the payment was refused: its quote is over a cap. | |
| Owner | `received`, winner flags, Stipend's caps, spending and tripwire (existing views) | Who won and the amount paid. With second pricing, the amount paid is one losing seller's exact quote. Whether the tripwire tripped. | The other quotes, and p1 under second pricing |
| Stipend viewers | `received` (Stipend grants receipts to viewers) | The amount paid | Who won, any quote |
| Operator (the AI agent's key) and the MCP layer | **nothing** | Only the public metadata below. It does not even learn whether the purchase was paid or refused, so it cannot probe the caps through the RFQ. | Quotes, winner, amount, refusal |
| Public | nothing | The seller list, deadline, pricing mode, `specHash`, who quoted and when, replaced quotes, one Stipend `Payment` (allowance to RFQ escrow), and one `ConfidentialTransfer` from the escrow to each seller that quoted. HCU and gas are identical whoever wins and whether the payment was refused (unit test `test_hcu_isTheSameWhoeverWinsAndWhetherRefused`; live: settlements B and C, with different winners, cost the same 2,372,866 gas and 5,012,196 HCU in both runs). | Quotes, winner, amount, refusal |
| Token owner (upgradeable proxy) / token observers | Handles the token holds: `received`, payouts, balances | The amount and who was paid, if it upgrades the token or adds observers (none today) | Quotes (the token never holds them) |

ACL facts, checked on chain after the live run: no quote is held by the owner, the operator, another seller or
Stipend. `received` is held by the owner but not by the operator. Each winner flag is held by the owner, not by any
seller. A loser does not hold the winner's payout. Through `@zama-fhe/sdk` with the real ACL, user decryption was
refused (`NotEntitledError`) for: the operator on a quote and on `received`, the owner on a quote, seller 0 on
seller 1's quote, on the winner's payout and on `received`.

## Live run, chain 97 (19 Dec 2026)

Final run (the bytecode of this branch's last contract commit): RFQ contract
`0x66c03CE1967d4F919acE735757a189d5645f3Eb2` (not verified on BscScan), Stipend v3 allowance **11** (per-payment cap
5.00, period cap 20.00, 10 payments per period, **tripwire on**). Owner = deployer, operator = SPIKE_AGENT,
sellers = SPIKE_MERCHANT plus two throwaway keys (funded with 0.0015 tBNB each; their keys were never written to the
repository). Full log: `scripts/results/rfq-live.json`.

| RFQ | Pricing | Quotes (seller 0 / 1 / 2) | Expected | Decrypted by the sellers | Settle tx |
|---|---|---|---|---|---|
| A | second | 3.10 / 2.40 / 2.75 | seller 1 paid 2.75 | 0 / 2.75 / 0 | `0x9e0b7e3ebb8943d09a7fbe0c2b8d5aaa5e9b718579fc364cbb933e21c2e518bf` |
| D | first | 1.90 / 2.60 / 2.20 | seller 0 paid 1.90 | 1.90 / 0 / 0 | `0x7b6fc333fb688799e5a2f146f72d6f75fa54f693f58a61c2cd0109e4f058795a` |
| B | second | 7.00 / 6.50 / 8.00 | all over the cap, everyone gets 0, the tripwire trips | 0 / 0 / 0 | `0xf4815ca56718feaadaeb29c8a95ff0d69c8d0c24862e2d5b9d78e94296c3309c` |
| C | second | 3.00 / 3.50 / 2.90 | within the caps but the period is locked, everyone gets 0 | 0 / 0 / 0 | `0x7e3f862acc2dcbe62c94c2c8955813d9032fa83e2fb6f824de44bd747a7641a7` |

The owner decrypted: escrow receipts 2.75 / 1.90 / 0 / 0. Winner flags: exactly the expected seller for each RFQ,
including B and C, where the flag is set but the payout is 0. Through Stipend's existing views: `spentInPeriod` =
`lifetimeSpent` = 4.65, tripwire `armed = false`. `paymentsInPeriod = 4`, one per RFQ. Each settlement emitted
exactly one Stipend `Payment`, whose merchant is the escrow, and three forwards out of the escrow. Each seller also
decrypted its own quotes (positive control).

Other transactions: deploy `0x0637c7e29561ab685b209031236f1405499a68ff64b877fec928b5e18560f6e4`,
createAllowance `0x943556d1b9bacaedbeb697586d5b2c8d78a4c091dd8a1fdb423018fc78dd8bcd`, setTripwire
`0x27de026fc9b4785b486669ace9f9ffdca8315c580590016795cf33577127b3dc`, bindAllowance
`0x1a6c31376c52d53fb5f2b7d50cbe786ed19092450d662114c8db0566bdc4b880`, setSellers
`0x11fd6866b7b6e499575e1a456be2d1754b36f41ab4e2d9625129a3ec6068ff8e`. All 4 `openRfq` and 12 `submitQuote` hashes are in
`scripts/results/rfq-live.json`. Cost of the run: 0.00036 tBNB from the owner, 0.0010 tBNB from the operator and
0.00013 tBNB per seller.

An earlier identical run (RFQ contract `0xD70Bd2FEeADd8F7B70EFB22EA8dDf46C36A757e7`, allowance 10) used the bytecode
from before `openRfq` started refusing the owner and the operator as sellers. It also passed every check, with the
same values and costs. Its settle transactions: A `0xd614c5d7e4ce5fd2844ad0326e94b6468a47dcc885b0181462458be7c3c694a3`,
D `0x57ff0316491a85a5e9e063f2ce52e9289ab0f7bf84022398c4df80da3207a436`, B
`0x679508d16fae029a5f9e84e1544b44eb3977ca57344d71223b332c3ce2babaea`, C
`0xb67ded2bf4dbd43b6665a051884bcc877a6f6f5cde5d3a299d059b4e9ff31019`.

## HCU and gas

Limits (`contracts/README.md`): 20,000,000 HCU per transaction and 5,000,000 HCU of depth. "Fork" means the real
`HCULimit` accounting on a fork of chain 97 (`test_fork_hcuAndGas`). "Live" means the `HCULimit` block meter read
after each transaction; it covers everything in that block, so it is an upper bound for the transaction.

| Call | HCU per tx | HCU depth | Gas (live) |
|---|---|---|---|
| `openRfq` (3 sellers) | 0 | 0 | 209,548 |
| `submitQuote` | 0 | 0 | 320,689 to 325,511 |
| `settle`, 3 sellers, second price | 4,987,196 (fork) | 2,056,000 | |
| `settle`, 3 sellers, first price | 4,551,196 (fork) | 1,839,000 | |
| `settle`, 3 sellers, second price, tripwire on | 5,012,196 (fork, and live for B and C) | 2,081,000 | 2,372,866 (B, C); 2,398,267 (A, first receipt of a fresh escrow); 2,449,069 (first run, fresh escrow and sellers) |
| `settle`, 3 sellers, first price, tripwire on | 4,576,196 (live, D) | | 2,337,611 |
| `settle`, 3 sellers, second price, Stipend period rollover | 5,149,196 (fork) | 2,056,000 | |
| `settle`, 2 sellers, second / first price | 3,318,162 / 3,319,162 (fork) | 1,565,000 | |
| `bindAllowance` / `setSellers` (3) / deploy | 0 | | 55,320 / 95,674 / 2,629,604 |

The worst case measured is 5.15M per transaction (26% of the limit) and 2.08M of depth (42%). The depth is dominated by
Stipend's `pay` (about 1.0M) plus the escrow balance, which is updated in sequence by each forward. Going from 2 to
3 sellers adds 1.67M HCU per transaction and 0.49M of depth. Four or five sellers probably still fit, but they need a
general ranking network (the number of comparisons grows quadratically) and new measurements. A settlement costs about 0.00024 tBNB at 0.1 gwei.

## Tests

- `test/unit/StipendRFQ.t.sol`: 29 tests, including a 256-run fuzz over quotes, cap and pricing mode. They cover
  every winner position, ties, 2 sellers, 2 of 3 quoting, a single quote, replaced quotes, a budget below every quote
  (per-payment cap and period cap), a cap between p1 and p2 (second price refuses, first price pays), the owner short
  of funds, the tripwire (a refused settlement locks later RFQs, a rollover re-arms it), the payment limit (settle
  reverts and the RFQ stays open), pause, the allowlist on with only the escrow allowed, a pre-funded escrow, the ACL
  matrix (quotes, receipt, flags, payouts), viewers, HCU independent of the outcome, and every public rule
  (open, submit, settle, cancel, bind, owner-only functions, empty proof, proof replay, a proof made for another
  contract).
- `test/fork/StipendRFQFork.t.sol`: 7 tests against the **deployed** Stipend v3 bytecode and storage, the real
  cUSDCMock and the deployed faucet: second price, first price, a budget below every quote, the tripwire, HCU and
  gas, and HCU with fresh sellers.
- The existing suites are unchanged and pass. `MockConfidentialToken` gains `confidentialTransfer(address,euint64)`
  (the 0.5.3 behaviour); nothing that existed before changed.

## Sabotage: lowball bots

A bot that bids 0 or 1 unit on every RFQ always wins.
- **First price:** it is paid almost nothing, and it can win every order and not deliver. That denies service to
  the owner and starves honest sellers, at almost no cost to the bot.
- **Second price:** worse. It is paid p2, the honest runner-up's price, as soon as the RFQ settles and before any
  delivery. A bot that never delivers takes up to the per-payment cap on every RFQ. Sealed bids mean nobody sees it
  coming. The owner only finds out afterwards, from the winner flags.

**Mitigation built in:** only sellers in the owner's registry can be invited (`approvedSeller`, which only the owner
can change; the operator can only pick from it). Anonymous bots cannot enter. An approved seller that lowballs and
does not deliver is identified by the owner (the winner flags), is accountable off chain, and is removed with
`setSellers([s], false)`. The registry also stops a compromised operator from inviting sybil sellers it controls,
which would otherwise let it drain the allowance (within the caps) or learn the caps.
**Not built (options for V4):** payment held in escrow until the owner confirms delivery (a second transaction,
public timing); an encrypted floor below which a quote counts as absent; seller bonds.

## Risks and open points

1. **Second pricing reveals p2** to the winner (with 2 sellers, the rival's exact quote) and to the owner. First
   pricing reveals no other quote but has the usual incentive to shade bids. Both are implemented. The choice is per
   RFQ.
2. **Second pricing refuses when p1 <= cap < p2**, where first pricing would have paid (tested). With the tripwire on,
   that refusal locks the rest of the period for **every** payment of the allowance. So the RFQ must have its own
   dedicated allowance (as designed), and the owner should size the per-payment cap above the expected p2.
3. **Cap probing by sellers** stays possible. A seller that bids low enough to be sure to win learns from its
   payout whether the price fit within the caps, so one comparison per RFQ. This is the same issue as merchant
   probing in Stipend; it is limited by how often the operator opens RFQs, by `maxPaymentsPerPeriod` and by the
   tripwire. The operator itself gets no signal at all.
4. **Payment before delivery.** The escrow forwards in the same transaction. Recourse for a non-delivery is off chain
   (see Sabotage).
5. **Metadata.** Who was invited and who quoted is public, so anyone can say "one of these 2 or 3 won".
6. **Token trust.** The token can see `received` and the payouts (token handles) if it is upgraded or gets
   observers. It cannot see quotes.
7. **HCU allowlist.** It is off today (checked by the live script). If Zama turns it on, the RFQ contract must be
   admitted as well as Stipend.
8. **One allowance per RFQ contract.** The owner can call `bindAllowance` again (for example after a revoke).
   `settle` can run only once per RFQ (its status becomes `Settled`), and its invoice id `keccak256(rfq, rfqId)` is
   unique.
9. Not audited. The live RFQ contract is not verified on BscScan. Seller count is capped at 3; going higher needs a
   general sorting network and new HCU measurements.

## Estimate to productionize (engineer-days)

| Work | Days |
|---|---|
| Contract hardening (decide on a floor and hold-back, security review fixes, deploy and verify, deployment record) | 3 to 4 |
| SDK: `rfq` module (open, quote, settle, status, per-role decryption helpers, ABI generation, unit tests) | 2 |
| MCP `stipend_rfq` tool (open, status, settle with the operator key; never returns quotes; tests) | 1.5 to 2 |
| "Procurement Lab" web page (owner setup, seller quote UI, settlement, per-role views, the inference table live) | 3 to 4 |
| Docs (README, threat model, architecture, demo script) | 1 |
| Live end-to-end and review round | 1.5 to 2 |
| **Total** | **12 to 15** |

## Reproduce

```sh
cd contracts && forge soldeer install && forge build
FOUNDRY_PROFILE=unit forge test --match-contract StipendRFQTest
BNB_SMART_CHAIN_TESTNET_RPC_URL=... forge test --match-contract StipendRFQForkTest -vv   # prints HCU and gas
cd ../scripts && node rfq-live.mjs --seller-keys /path/outside/the/repo/seller-keys.json   # spends a little tBNB
```
