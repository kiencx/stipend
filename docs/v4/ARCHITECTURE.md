# Stipend V4 — Confidential AI Procurement Architecture, ACL Matrix & Security Model

> **Honesty & Scope Notice:** Stipend V4 (`StipendRFQ.sol` over unchanged Stipend V3 `Stipend.sol`) is a **BNB Smart Chain Testnet (chain 97)** deployment using Zama FHEVM and Zama's upgradeable `cUSDCMock` (legacy ERC-7984). It is **not audited** and **not mainnet-deployed**. FHE hides quote amounts, clearing prices, encrypted winner flags, and spending caps — it does **not** hide public addresses, participation, timing, pricing mode, or off-chain delivery topology.

---

## 1. System Architecture

```mermaid
flowchart TB
  subgraph OwnerSide["Owner Control Plane (Browser Wallet)"]
    OwnerUI["Buyer Dashboard (/procurement)<br/>& Owner Console (/app)"]
    OwnerFHE["Browser Zama FHE Client<br/>(@stipend-protocol/sdk/web)"]
    OwnerUI --> OwnerFHE
  end

  subgraph AgentSide["AI Operator Plane (Dedicated Operator Key — Zero ACL Grants)"]
    LLM["AI Model (e.g. Claude via MCP)"]
    MCP["@stipend-protocol/mcp (7 stipend_rfq_* tools)<br/>Strict key guard · OrderRef journal · Untrusted-data isolation"]
    LLM <-->|stdio MCP| MCP
  end

  subgraph Providers["Suppliers (2–3 Owner-Approved Sellers)"]
    S0["Supplier 0<br/>Seller Portal (/procurement/seller)<br/>or Local Demo HTTP Provider"]
    S1["Supplier 1<br/>Local FHE encryption & payout decryption"]
    S2["Supplier 2<br/>Deliver ONLY if decrypted payout > 0"]
  end

  subgraph Chain97["BNB Smart Chain Testnet (Chain ID 97 · Zama FHEVM)"]
    RFQ["StipendRFQ.sol (Owner-Bound, Non-Upgradeable)<br/>0xD8505C19d13F09D05fa44D1b838557B9fc85898D (reference)<br/>Pairwise FHE.le · One-hot winner · MIN_PRICE=1 · 1-to-N fan-out"]
    V3["Stipend.sol (V3 Policy Engine — Unchanged)<br/>0xBe8293BCe85F65208AbDe0F28611B377a4A7fDeA<br/>Encrypted perTxCap, periodCap, spent, tripwire"]
    Token["cUSDCMock (Legacy ERC-7984)<br/>0xbD875FBC6048461f703691793049Da082CeF9e78<br/>Encrypted balances & confidentialTransferFrom"]
    ACL["Zama ACL & KMS/Relayer<br/>0x9Adac873Ae2f737AF011f0778305Cff0B220ac36"]

    RFQ -->|"1. Transient ACL + Stipend.pay()"| V3
    V3 -->|"2. confidentialTransferFrom(owner, RFQ, approved)"| Token
    RFQ -->|"3. N × confidentialTransfer(seller_i, select(w_i, recv, 0))"| Token
    RFQ -.->|ACL grants| ACL
    V3 -.->|ACL grants| ACL
    Token -.->|ACL grants| ACL
  end

  OwnerUI -->|"deploy / bindAllowance / setSellers / setPolicy / decrypt"| RFQ
  OwnerUI -->|"createAllowance / setTripwire / decrypt"| V3
  MCP -->|"openRfq / settle (operator key only)"| RFQ
  MCP <-->|"HTTP quote request & post-settle delivery"| S0
  MCP <-->|"HTTP quote request & post-settle delivery"| S1
  MCP <-->|"HTTP quote request & post-settle delivery"| S2
  S0 & S1 & S2 -->|"submitQuote(encQuote, proof) · verifyOwnPayout()"| RFQ
```

---

## 2. Confidential Procurement Sequence Diagram

```mermaid
sequenceDiagram
  autonumber
  participant Owner as Owner Wallet
  participant AI as AI Model (Claude)
  participant MCP as @stipend-protocol/mcp (Operator Key)
  participant S as Suppliers (S0, S1, S2)
  participant RFQ as StipendRFQ (Chain 97)
  participant V3 as Stipend V3 (Chain 97)
  participant T as cUSDCMock (ERC-7984)

  Note over Owner,V3: One-time owner setup (immutable owner binding)
  Owner->>V3: createAllowance(agent=RFQ, encPerTxCap, encPeriodCap) + setTripwire(true)
  Owner->>RFQ: bindAllowance(id) · setOperator(op) · setSellers([S0,S1,S2], true) · setPolicy(minQuotes=2, secondPrice=false)

  Note over AI,MCP: Live procurement run (AI never sees owner key, seller keys, caps, or plaintext quotes)
  AI->>MCP: stipend_rfq_list_providers()
  AI->>MCP: stipend_rfq_create_request(order_id, service_description, pricing="first_price")
  MCP->>RFQ: openRfq(sellers[3], deadline, settleBy, FirstPrice, specHash, orderRef)
  RFQ-->>MCP: RfqOpened(rfqId)

  AI->>MCP: stipend_rfq_request_quotes(rfq_id)
  MCP->>S: POST /quote (rfqId, rfqAddress, specHash, serviceDescription? — no budget info)
  par Independent local FHE encryption per seller
    S->>RFQ: submitQuote(rfqId, encQ_i, inputProof_i)
    RFQ-->>S: QuoteSubmitted(rfqId, seller_i, replaced)
  end
  MCP->>RFQ: Re-read on-chain sellerStates & quoteHandle match
  MCP-->>AI: quoteCountOnChain=3 (handles only; zero plaintext prices)

  Note over AI,T: After quote deadline and before settleBy (quorum >= effectiveQuorum)
  AI->>MCP: stipend_rfq_settle(rfq_id)
  MCP->>RFQ: settle(rfqId)
  Note right of RFQ: Atomic single-tx FHE circuit:<br/>1. Raw pairwise FHE.le(q_i, q_j)<br/>2. One-hot w0, w1, w2 (earliest-index tie break)<br/>3. price = FHE.max(first ? p1 : p2, MIN_PRICE=1)
  RFQ->>V3: pay(allowanceId, merchant=RFQ, price, invoiceId)
  Note right of V3: room = periodCap - FHE.min(spent, periodCap)<br/>ok = armed & (price <= perTxCap) & (price <= room)<br/>approved = FHE.select(ok, price, 0) (never reverts)
  V3->>T: confidentialTransferFrom(owner, RFQ, approved)
  T-->>RFQ: received (encrypted escrow receipt)
  loop For EVERY quoting seller i (0, 1, 2)
    RFQ->>T: confidentialTransfer(seller_i, FHE.select(w_i, received, 0))
  end
  RFQ-->>MCP: RfqSettled(rfqId, quoteCount, receivedHandle)
  MCP-->>AI: Settled (paymentOutcomeKnownToAgent=false)

  AI->>MCP: stipend_rfq_retrieve_service(rfq_id)
  MCP->>S: POST /deliver (rfqId, rfqAddress, specHash)
  par Independent seller-side KMS payout decryption (token context)
    S->>T: userDecrypt(payoutHandle_i)
    alt payout_i > 0
      S-->>MCP: HTTP 200 + Report
    else payout_i == 0
      S-->>MCP: HTTP 402 (zero_payout — refuse delivery)
    end
  end
  MCP-->>AI: Report wrapped in trustBoundary="untrusted_supplier_data" + injection flags

  Note over Owner,T: Optional independent owner audit
  Owner->>RFQ: userDecrypt(isWinner[0..2]) [RFQ context]
  Owner->>T: userDecrypt(received) [Token context]
  Owner->>V3: userDecrypt(caps, spent, tripwire) [Stipend context]
```

---

## 3. Complete ACL Matrix (3 Contexts × 8 Roles)

Zama user decryption requires **both** the caller address **and** the contract decryption context to hold persistent ACL authorization on the ciphertext handle.

| Handle / Data | Decryption Context | Public Observer | AI Model (LLM) | Operator (MCP / Browser) | Owner | Authorized Viewer (V3) | Winning Supplier (`S_win`) | Losing Supplier (`S_lose`) | RFQ Contract |
|---|---|---|---|---|---|---|---|---|---|
| `perTxCap`, `periodCap` | `Stipend` | No | No | No | **Yes** | **Yes** (from add) | No | No | No |
| `spentInPeriod`, `lifetimeSpent`, `tripwire` | `Stipend` | No | No | No | **Yes** | **Yes** (from add) | No | No | No |
| Seller `i` quote `q[i]` | `StipendRFQ` | No | No | No | **No** (verified `NotEntitledError`) | No | Own `q[win]` only | Own `q[lose]` only | Persistent (for `settle`) |
| Winner flag `isWinner[i]` | `StipendRFQ` | No | No | No | **Yes** (post-settle) | No | No | No | Persistent |
| Escrow `received` | `cUSDCMock` | No | No | No | **Yes** | **Yes** (if V3 viewer at settle) | No | No | Persistent |
| Seller `i` `payout[i]` | `cUSDCMock` | No | No | No | **No** (verified in ACL tests) | No | **Yes** (`payout[win]`) | **Yes** (`payout[lose] = 0`) | Persistent (token grants `from=RFQ`) |
| Addresses, `specHash`, `orderRef`, pricing mode, deadlines, quote count, handles, txs | Public chain | **Public** | **Public** | **Public** | **Public** | **Public** | **Public** | **Public** | **Public** |

> **R2-L03 Separation Rule:** Three distinct facts must never be conflated:
> 1. **Auction Winner Flag (`isWinner[i]`):** Lowest-bid ranking only — can be `true` even when `escrowReceived == 0` (over cap, tripwire locked, or owner balance short).
> 2. **Escrow Funded (`received > 0`):** Proves `Stipend.pay()` funded `StipendRFQ` escrow; owner cannot decrypt individual `payout[i]` handles.
> 3. **Seller Paid (`payout[i] > 0`):** Independently verified only by seller `i` decrypting its own token-context handle before delivering a service.

---

## 4. Explicit Inference & Privacy Limitations

Stipend V4 does **not** claim zero leakage or participant anonymity. Every participant must account for the following inference channels:

1. **Inference from own payout & known quote:**
   - In **first-price** mode (default), the winning seller knows its payout equals its own quote (or `MIN_PRICE = 1` if it bid `0`), and infers all rival quotes were `>=` its quote (or strictly `>` for lower-indexed rivals due to earliest-index tie-breaking) AND its quote fit under the owner's remaining caps.
   - In **second-price** mode (owner opt-in only), the winning seller's decrypted payout reveals the exact second-lowest quote (or `MIN_PRICE = 1` when `p2 <= 1`, leaving `0` and `1` indistinguishable per R2-L02), and reveals an upper bound on how much higher it could have bid.
   - A **losing seller** receives encrypted `0`. It cannot cryptographically distinguish whether (a) another seller underbid it, (b) it tied with a lower-indexed seller, (c) the winning quote exceeded encrypted caps, (d) the tripwire was already locked, or (e) owner balance was insufficient.
2. **Tie-breaking rule:** Equal quotes are broken deterministically in favor of the **lowest seller array index** (`0 < 1 < 2`). Because the invited `sellers[]` order is public in `RfqOpened`, sellers know their tie priority before bidding.
3. **Public participation & timing:** Who was invited, who submitted a quote, whether a seller replaced its quote before deadline, `openRfq` / `submitQuote` / `settle` timestamps, `specHash`, `orderRef`, and pricing mode are all public on chain.
4. **Off-chain service delivery:** Because the winning provider delivers the purchased report off chain (HTTP 200) while losing providers return HTTP 402 (`zero_payout`), the AI operator observes which provider delivered and therefore learns which provider won when payment succeeds (though never the clearing price or owner caps).
5. **Gas vs. HCU:** Live and fork benchmarks prove **HCU is outcome-independent** (paid vs. over-cap vs. tripwire-locked use identical HCU for the same seller count and pricing mode), whereas **EVM gas is NOT a privacy guarantee** (cold vs. warm storage slots in `cUSDCMock` can vary gas slightly).
6. **Cap probing across auctions:** Repeated RFQs can still narrow the owner's encrypted caps over time (`0` vs. positive payout). Mitigation: keep the V3 tripwire enabled, keep `maxPaymentsPerPeriod` low, approve only trusted sellers, and use short operator expiries on a dedicated spending wallet.
7. **Legacy ERC-7984 operator power:** `cUSDCMock`'s `setOperator(stipend, until)` grants unrestricted transfer authority over the owner's token balance until expiry. Use a dedicated spending wallet and short expiry until amount-scoped ERC-7984 operators ship on mainnet.
8. **Seller scalability cap:** `StipendRFQ` is intentionally bounded to `2–3` sellers per RFQ (`RFQ_MIN_SELLERS = 2`, `RFQ_MAX_SELLERS = 3`) to stay well within Zama's `20,000,000` per-tx HCU cap and `5,000,000` FHE depth cap (`5,443,324` tx HCU / `2,230,000` depth in the 3-seller worst case).
9. **Zama infrastructure & mock token trust:** Zama's coprocessors, KMS, and relayer are trusted for FHE execution and ACL-gated decryption; `cUSDCMock` is Zama's upgradeable testnet token.
