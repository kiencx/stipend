# Threat model and limits

What Stipend protects, against whom, and where it stops. Contract-level detail (design decisions, ACL table, viewers,
cost) is in [`contracts/README.md`](../contracts/README.md); the system around it is in
[`architecture.md`](architecture.md); individual findings and their tests are in [`security-review.md`](security-review.md).

## What is protected

The per-payment cap and the budget per period are encrypted on chain, and **the agent cannot decrypt them**: the
contract never grants the agent ACL access to a cap, so a prompt-injected agent cannot read them out. Sellers and outsiders
cannot decrypt them either. The owner (and up to three viewers the owner adds) can.

| Data | Owner | Agent | Merchant | Viewer | Outsider |
|---|---|---|---|---|---|
| Per-payment cap, period budget | Yes | **No** (ACL-enforced); can only infer by paying | No | Yes | No |
| Spent in period, lifetime spent | Yes | No ACL access, but it can sum its own receipts | No | Yes, from when added | No |
| One payment's amount | Yes | Yes, its own | Yes, what it received | Yes, while a viewer | No |
| Whether a payment succeeded | Yes | Yes | Yes | Yes | No* |
| Addresses, timing, payment count, invoice ids | Public | Public | Public | Public | Public |

\* What the protocol enforces. Anyone who can decrypt a value can publish it; the demo merchant publishes its receipts on
purpose.

## Threats and limits

| Topic | What holds, and what does not |
|---|---|
| Public metadata | Owner, agent and merchant addresses, timing, the number of payments, invoice ids and which allowance paid which merchant are public. Out of scope: Stipend hides amounts and limits, not the payment graph. |
| Public list prices | A gate that quotes the same price to everyone makes that price public, and with it the amount of each payment. Private per-requester quotes need one invoice per requester (`createInvoice(price)`). |
| Cap probing | Neither the agent nor a merchant can decrypt the caps, but both can infer them by paying: each receipt is the amount or 0. A binary search needs about log2(range) attempts (an internal review recovered an exact cap in 27 payments over 3 periods). `maxPaymentsPerPeriod` bounds the rate, not the total; every successful probe moves real funds, and a merchant's successes cost it a delivery. Keep the allowlist on and the count low, watch spending, pause or revoke. **Tripwire** (`setTripwire`, off by default): the first payment in a period that a cap refuses sets an encrypted flag that makes every later payment of the period move 0. The prober cannot tell a locked period from a refusal, so it gets one useful refusal per period. In the scenario of `test_probe_*` (cap 37.421337 below 100.00, 10 payments per period, numbers pinned on the real contract): a prober that does not know ends on a wrong cap (0.097655); a prober that keeps binary-searching then needs 11 periods instead of 3, but a better one pays rising amounts within a period (splitting the range in `maxPaymentsPerPeriod + 1` steps) and stops at its first 0, so it learns about log2(rate + 1) bits per period: the exact cap in 8 periods and 40 payments (moving about 1,138 tokens to the merchant, against 612 for the binary search), or 4 periods at 100 payments per period. In general about log_(rate+1)(range) periods. The owner and viewers can decrypt the flag (`getTripwireState`) as a probing alarm; the agent is never granted it. It is a speed bump plus an alarm, strongest with a low `maxPaymentsPerPeriod` and the allowlist on (so every probing payment pays a seller the owner chose); it does not prevent inference. Whether the tripwire is on is public, so an agent that knows it is on knows after its first 0 that the rest of the period is locked; what is hidden from merchants and third parties is whether and when it tripped. Costs: an honest over-cap payment also locks the period; `rearmTripwire` is public, so an agent may guess the wire had tripped. |
| Agent key compromise | Loss is bounded by the per-payment cap, the period budget and `maxPaymentsPerPeriod` until the owner pauses or revokes. |
| Prompt injection of an agent | The agent cannot read its caps. Through the MCP server it also cannot exceed its hard price limit, pay an unlisted merchant, reach local or private hosts (unless listed), follow redirects, or present a proof to another resource. |
| Operator power | On this legacy ERC-7984 token an operator can move ANY amount until its expiry, and Stipend is that operator: a bug in Stipend is a bug with the owner's whole balance. Mitigations: a small non-upgradeable contract with tests, a short expiry, a dedicated spending wallet. Revoking an allowance does not remove the operator (other allowances need it); remove it explicitly with `setOperator(stipend, 0)`. |
| Owner balance short | The token moves 0, the merchant decrypts 0 and does not deliver, and the owner sees it when decrypting spending. |
| Reorgs | The merchant delivers only when the payment block is at or below the RPC's finalized block and has at least 3 confirmations (15 when the RPC has no finalized tag), then re-reads the receipt and requires the same canonical block. |
| Proof theft | A payment's transaction hash and invoice id are public once broadcast. Redeeming it also needs the invoice secret (the keccak preimage of the invoice id), which only the buyer received. |
| Viewer removal | Removing a viewer stops sharing new values only. ACL grants cannot be withdrawn: a removed viewer keeps every handle it was given. |
| Token trust | cUSDCMock is an upgradeable proxy whose owner can upgrade, pause, denylist and add observers with decryption rights over the token's handles (balances, receipts; not Stipend's caps or spending). Today there are none. Stipend's own guarantee is narrower and holds against a hostile token: it cannot make Stipend grant Stipend's handles to anyone. A denylisted Stipend would make every `pay()` revert (a denial of service; funds are not at risk). |
| Predictable handles | A handle is a hash of the operation, its operands and the block; equal handles mean equal values. Stipend seeds each allowance's accumulators so they never collide with another account's handles, and refuses imported or returned handles it already holds. |
| HCU allowlist | Chain 97's HCU limit contract has an allowlist that is currently off. If Zama turns it on, every FHE operation from a contract that is not admitted reverts, including all of Stipend. |
| Zama infrastructure | Coprocessors, the KMS and the relayer are trusted for confidentiality and for correct decryption. The agent's refusal on its caps observed in testing comes from the Zama SDK's check of the on-chain ACL before a request is sent; a refusal by the KMS itself was not exercised. |
| Web page | On `/try` the page's own JavaScript makes the throwaway wallet, encrypts the price and decrypts the payout. A visitor trusts the code this site serves, as with any web app: a tampered page could send the price elsewhere. The code is open source, and the price can be encrypted with the SDK instead. |
| Fixed per allowance | `agent`, `expiry`, period length and `maxPaymentsPerPeriod` cannot change after creation; caps, allowlist, pause, tripwire and viewers can. |

## This demo deployment

- The demo agent's key sits in the tab's `sessionStorage` (demo only).
- The demo merchant's ledger page is public: anyone can see the amount and the paid/refused outcome of every payment to the
  demo merchant, including a visitor's own, by allowance id. That narrows the allowance's caps (with two known prices, a
  refused 8.00 tells that a cap is below 8).
- Anyone holding a payment proof can re-fetch the same purchase until 10 minutes after the invoice expired (see
  [Signed invoices](architecture.md#signed-invoices-no-database)).
- The public API routes have a per-instance, per-IP rate limit; a platform firewall rule is recommended on top
  ([`deploy-vercel.md`](deploy-vercel.md#rate-limiting)).
- Testnet only. Not audited. The token is Zama's test token.
