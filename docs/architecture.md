# Architecture

Stipend has three parts: a policy contract on BNB Smart Chain testnet (chain 97), a TypeScript SDK for the three roles
(owner, agent, merchant), and the clients built on it (the web app, the demo merchant API, the MCP server). Encryption,
the access-control list (ACL) and decryption are provided by the Zama Protocol (FHEVM). The threat model is in
[`threat-model.md`](threat-model.md); contract details are in [`contracts/README.md`](../contracts/README.md).

```mermaid
flowchart LR
  Owner["Owner (browser wallet)<br/>encrypts caps, decrypts spending"]
  Agent["Agent (own key)<br/>encrypts the price, pays"]
  Merchant["Merchant API<br/>signed invoices, verifies payment"]
  Stipend["Stipend.sol (chain 97)<br/>encrypted caps and spending<br/>no proxy, no admin"]
  Token["cUSDCMock (ERC-7984)<br/>funds stay in the owner's wallet"]
  Zama["Zama protocol<br/>relayer, KMS, coprocessors, ACL"]
  Owner -->|"createAllowance(enc caps)"| Stipend
  Agent -->|"pay(enc amount)"| Stipend
  Stipend -->|"confidentialTransferFrom"| Token
  Agent <-->|"402 invoice / payment proof"| Merchant
  Merchant -->|"decrypt its receipt"| Zama
  Stipend -.->|"ACL grants"| Zama
```

## Contract

`Stipend.sol` is a non-custodial operator of the owner's confidential token. The owner calls
`token.setOperator(stipend, until)` once and keeps the funds. An allowance has public fields (owner, agent, period length,
expiry, maximum payments per period, counter, pause/revoke, merchant allowlist, up to three viewers) and four encrypted
`euint64` values: the per-payment cap, the budget per period, the amount spent in the period and the lifetime total.

`pay(id, merchant, encAmount, proof, invoiceId)` runs the public checks (revert on failure), then computes on ciphertexts:

```
approved    = (amount <= perTxCap && amount <= room) ? amount : 0      // FHE.select, no branch
transferred = token.confidentialTransferFrom(owner, merchant, approved)
spent      += transferred                                              // what actually moved
```

It never branches or reverts on an encrypted value, so an accepted and a refused payment use the same execution gas and HCU and look
the same on chain.

## The HTTP 402 flow

```mermaid
sequenceDiagram
  participant A as Agent
  participant M as Merchant API
  participant S as Stipend (chain 97)
  participant T as cUSDCMock
  A->>M: GET /api/merchant/quote (X-Stipend-Allowance)
  M-->>A: 402 + invoice (payTo, price, expiry, secret)
  Note over A: checks chain, contract, token, payTo and its own max price
  A->>A: encrypt the price (input proof)
  A->>S: pay(id, payTo, encAmount, proof, keccak256(secret))
  S->>S: approved = fits both caps ? amount : 0 (on ciphertexts)
  S->>T: confidentialTransferFrom(owner, payTo, approved)
  A->>M: retry with X-PAYMENT {txHash, invoiceId, secret}
  M->>S: read the Payment event, wait for finality, re-read the receipt
  M->>M: decrypt its receipt with its own key
  M-->>A: 200 + goods (receipt >= price) or a new 402 (0 moved)
```

1. The agent requests a resource; the merchant answers `402` with an invoice: chain, Stipend, token, `payTo`, price,
   expiry and a 32-byte `secret`. Only `invoiceId = keccak256(secret)` ever goes on chain.
2. The agent checks the invoice (chain, contract, token, `expectedPayTo`, its own maximum price), encrypts the price and
   calls `Stipend.pay`.
3. It retries with `X-PAYMENT: { txHash, invoiceId, secret }`. Without the right secret the merchant answers a fresh 402
   and reveals nothing.
4. The merchant checks the `Payment` event (contract, payTo, invoice, allowance), waits for finality, re-reads the
   receipt, decrypts `transferred` with its own key and compares it with the price.
5. Enough: `200` and the goods. Zero or less: a new `402`. The flow is x402-shaped; it is not compatible with x402 or
   other protocols that settle public ERC-20 transfers.

## Off-chain trust

What the chain enforces: the caps (on ciphertexts), the public payment counter, the allowlist, expiry, pause, revoke,
single use of an invoice per `(allowance, merchant, invoiceId)`, and who may decrypt what (the ACL).

What it does not, and who is trusted for it:

- **Delivery.** The merchant decides whether to deliver after decrypting its receipt. A merchant that takes a payment and
  does not deliver is a commercial dispute, as with any payment; the amount it received is visible to the owner.
- **Price honesty.** The invoice price is the merchant's. The agent's maximum price (SDK `maxPrice`, MCP
  `STIPEND_MAX_PRICE`) and the encrypted caps bound what a dishonest quote can take.
- **Zama infrastructure.** Coprocessors, the KMS and the relayer are trusted for confidentiality and for correct
  decryption.
- **The token.** cUSDCMock is Zama's upgradeable test token; its owner could upgrade it, pause it or add observers over
  the token's own handles (not Stipend's caps or spending). See [`threat-model.md`](threat-model.md).
- **The RPC.** Clients read the chain through a public RPC; a lying RPC could hide or fake state from that client. The
  merchant's finality rule (below) re-reads the receipt and the canonical block before delivering.

## Signed invoices (no database)

Serverless functions run in many short-lived instances, so an in-memory invoice store cannot enforce single use. The demo
merchant therefore uses **signed invoices** (`signedInvoices: { key }` in the SDK, `packages/sdk/src/signed-invoice.ts`).
The 32-byte invoice secret encodes `0x5e | price u64 | expiresAt u32 | bound allowance u32 | 5-byte nonce`, followed by an
80-bit HMAC-SHA256 tag over those bytes plus the chain id, Stipend, token, `payTo` and the resource path.

- An observer who sees a payment on chain has its transaction hash and invoice id, not the secret: it gets a fresh 402.
- Two different proofs cannot redeem one payment: the secret is the keccak preimage of the on-chain invoice id.
- A forged invoice (a lower price, another product, another merchant) fails the tag check before any chain read.
- The chain enforces one payment per `(allowance, merchant, invoiceId)`.
- The merchant does not remember deliveries: anyone holding a valid proof can present it again until 10 minutes after the
  invoice expired and receives the identical response (built only from the verified payment, never from the clock). Fine
  for data and API calls; goods that must be delivered once need a shared store with an atomic compare-and-set, which the
  SDK supports through its `InvoiceStore` interface.
- The HMAC key is `MERCHANT_INVOICE_KEY`, or derived from the merchant key when unset.

## Finality rule

The merchant delivers only when the payment block is at or below the RPC's `finalized` block **and** has at least 3
confirmations (some RPCs report `finalized` at or past their own head). Without a `finalized` tag it requires 15
confirmations; after a failed `finalized` query it uses the depth rule for 60 s, then asks again. It then re-fetches the
receipt: it must still exist, succeed and have the same block hash, and that block must be the canonical one at its height.
Otherwise the answer is `payment_reorged` (retryable). The gate never waits for an unknown transaction: the agent presents
its proof after its own receipt and retries on `payment_pending`.

## MCP server guardrails

`@stipend-protocol/mcp` ([`packages/mcp/README.md`](../packages/mcp/README.md)) adds client-side limits on top of the contract:

- a hard maximum price per payment (`STIPEND_MAX_PRICE`, required; a tool call can only lower it);
- a required list of merchants it may pay (`STIPEND_EXPECTED_PAY_TO`);
- an optional origin allowlist; without one, local and private hosts are refused;
- redirects are never followed, and a request carrying a payment proof refuses redirects in the SDK too;
- a payment proof can be presented again only to the origin and path it paid for;
- no key or invoice secret in any tool result or log.

## Browser key handling (web app)

- **Owner.** The owner's key stays in the wallet extension. The app asks the wallet for transactions and for EIP-712
  decryption permits; it never sees the key. Every request goes through the wallet the user picked (EIP-6963 discovery,
  one connector per announced wallet), never through whichever extension owns `window.ethereum`.
- **Decrypted values** live only in memory: the FHE client's in-memory storage and React state. Nothing decrypted is
  written to `localStorage` or sent to the server. A reload needs one new permit signature.
- **Demo agent.** The demo agent's throwaway key is generated in the tab and kept only in that tab's `sessionStorage`
  (cleared when the tab closes, not shared with other tabs). It signs its own transactions and permits locally and is
  never sent to a server. A real agent keeps its key in its own runtime (SDK or MCP server).
- **Leak Lab live run.** The throwaway owner and agent keys live in the tab's `sessionStorage` until their leftover gas is
  swept back to the visitor's wallet.
- **`localStorage`** holds only non-secret hints: the last wallet chosen, the operator expiry set from this browser, and
  allowance creation blocks.
- **Content-Security-Policy** with a per-request nonce, `connect-src` limited to the chain-97 RPC, the Zama relayer, Zama's
  key bucket and a Sepolia RPC (next section), and cross-origin isolation (COOP `same-origin`, COEP `credentialless`) so the
  TFHE WebAssembly can use threads.

## Why the browser talks to Ethereum Sepolia

Before its first encryption the Zama SDK downloads the FHE public key and CRS from Zama's key bucket. With the
`bscTestnet` preset it then **verifies that key against Zama's `KMSGeneration` contract on Ethereum Sepolia**, where
Zama's testnet key management is anchored. This is a read-only check: no transaction, no wallet prompt, nothing about the
user is sent. That is why the CSP allows a Sepolia RPC (`ethereum-sepolia-rpc.publicnode.com`, the preset default) and
why the app's warm-up banner says it is "verifying Zama's public key". All of Stipend's own transactions and reads are on
BNB Smart Chain testnet. Measured cost of the whole warm-up (download, verification, WASM): 1.8–6.4 s in most runs, once 74 s when
the key download was slow ([`sdk-e2e.md`](sdk-e2e.md)).
