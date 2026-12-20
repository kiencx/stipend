# Sealed RFQ: ACL matrix

> **Round 2 sync (20 Dec 2026).** The viewer columns, the gas claim and the price-floor notes were corrected in place
> (R2-L01, R2-L02). Full round 2 matrix and channels: `docs/qa/sealed-rfq-hardening-round2/06-ACL-AND-PRIVACY.md`.

Scope: `contracts/src/StipendRFQ.sol` on branch `spike/sealed-rfq`, composed with Stipend v3 (`Stipend.sol`,
unchanged) and the cUSDCMock token (ERC-7984, OpenZeppelin Confidential Contracts 0.5.3).

**Tests:** `contracts/test/unit/StipendRFQAcl.t.sol` checks the cells of the tables below, in one fixed scenario. The
exception is "transient only" for L-01: Foundry does not clear transient storage inside a test, so only the absence of a
persistent grant is tested, plus that the handle passed to Stipend is never a quote (since the phase 3 price floor
it is a fresh `max(p, 1)` for every k). The scenario:
- tripwire on;
- one current viewer, and one viewer removed before the measured RFQ was settled;
- second price;
- s0 quotes 30 and loses, s1 quotes 20 and wins (paid 30), s2 stays silent.

A user cell is checked two ways: `persistAllowed`, and a real user decryption that must either return the value or be
refused for an ACL reason. A contract cell is checked with `persistAllowed`.

## Kinds of permission

| Kind | What it is | Where it occurs here |
|---|---|---|
| Persistent ACL (`FHE.allow`, `allowThis`) | Lasts forever. Grants cannot be withdrawn. | The cells marked **P** below. |
| Transient ACL (`FHE.allowTransient`) | Lasts for one transaction. Lets the receiving contract compute on the handle, **and also lets it make persistent grants** (`FHE.allow` needs only `isAllowed`, which includes transient access). It gives no user decryption by itself. So a transient holder is trusted not to re-grant. Stipend (immutable) never re-grants `price`, which is a fresh handle for every k (no quote handle ever reaches Stipend). The upgradeable token gets transient access to `approved` and to each `out_i`; it learns their values from `received` and the payouts anyway. | `settle` gives Stipend transient access to `price` and the token transient access to each `out_i`. Stipend gives the token transient access to `approved`. The token gives back transient access to its receipts. |
| User decryption | Both the user AND the decryption context (`contractAddress`) need persistent access. | The context is the RFQ contract (quotes, flags), the token (receipt, payouts) or Stipend (allowance state). |
| Public data | Visible to anyone: storage, calldata, events, handles, gas, HCU. | Listed under "Public metadata" below. |

## Handles created or touched by an RFQ

P = persistent ACL (can decrypt with the given context). `-` = no access (tested to be refused).

| Handle (context) | Owner | Operator | Seller, own | Other / losing seller | Silent seller | Viewer, current | Viewer, removed before | Outsider | RFQ contract | Stipend | Token |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Quote `q_i` (RFQ) | - | - | P | - | - (has no quote) | - | - | - | P | - (never touched since the price floor; before it, transient for k = 1, see L-01) | - |
| Winner flag `w_i` (RFQ) | P | - | - | - | none (zero handle) | - | - | - | P | - | - |
| Escrow receipt `received` (token or RFQ) | P | - | - | - | - | P | - | - | P | - (transient) | P |
| Payout `payout_i` (token) | - | - | P | - | none (zero handle) | - | - | - | P | - | P |
| Per-payment cap, period cap (Stipend) | P | - | - | - | - | P | **P** (kept from before removal) | - | - (the RFQ is the agent) | P | - |
| `spentInPeriod`, `lifetimeSpent`, tripwire `armed` (Stipend), created after the removal | P | - | - | - | - | P | - | - | - | P | - |
| Stipend receipt of an RFQ settled while the removed viewer was still a viewer | P | - | - | - | - | P | **P** | - | P | - | P |
| Token balance of the escrow (token) | - | - | - | - | - | - | - | - | P | - | P |
| Token balance of a seller (token) | - | - | P (its own) | - | - | - | - | - | - | - | P |

Notes:
- Each column is the role in the measured RFQ. The same address can play different roles in different RFQs.
- "Seller, own" is the seller that submitted the quote, or received the payout, in that row.
- The table is about ACL only. What a party can **infer** is in `SECURITY-MODEL.md`. For example, the paid winner
  holds no ACL on `received`, but its own payout has the same value.
- The winner flag for k = 1 is `FHE.asEbool(true)`, a trivial encryption: its value is public anyway.
- `price`, `p1`, `p2`, the ranking booleans and every `out_i` are intermediates. Nobody holds them persistently.
- Removing a viewer does not revoke anything (historical grants are permanent). Since round 2, neither the operator
  nor ANY invited seller (quoting or silent) can be a current viewer at open or at settlement, so the "Viewer,
  current" column is never one of them; a former viewer is not detectable and keeps its old grants. To cut a removed viewer off the caps, the owner must rotate them
  (`updateCaps`). This is tested in `test_matrix_capRotationCutsOffARemovedViewer`.

## Public metadata (no ACL needed)

- Seller list, deadline, `settleBy`, pricing mode, `specHash`, the bound allowance id and binding epoch, and each
  seller's approval epoch.
- Who quoted, when, and whether a quote was replaced (`QuoteSubmitted`). `quoteCount`.
- One Stipend `Payment` from the allowance to the RFQ contract per settlement, with its invoice id.
- One token `ConfidentialTransfer` from the escrow to each seller that quoted.
- The handles themselves. Handle equality is public: a reused quote handle would link quotes, and M-03 now refuses it.
- `OrderReleased(orderRef, rfqId)`: the owner freed an order, a hint that it saw that settlement refused.
- Gas and HCU. HCU does not depend on who wins or whether the payment is refused (tested). Gas is **not** a privacy
  guarantee: it varies with public conditions (viewers, tripwire, first-time recipients, rollover) and was compared
  across outcomes only on the fork harness. (Round 1 wrote "Gas is the same in the measured cases": true only of the
  cases measured; see `docs/sealed-rfq-spike.md`, "HCU and gas".)

## Off-chain and role overlap

These are not ACL questions. They are covered in `SECURITY-MODEL.md` (this folder) and in
`docs/sealed-rfq-spike.md`, "Who learns what":
- what the operator or MCP learns from delivery;
- what a seller that is also a viewer would learn (refused on chain for current viewers);
- what the token owner can see.
