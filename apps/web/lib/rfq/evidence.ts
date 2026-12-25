/**
 * Verified public-safe BSC Testnet (chain 97) evidence from the Dec 20, 2026 live StipendRFQ validation run
 * (`scripts/results/rfq-live-2026-12-20T06-50-44-914Z.json`, documented in `docs/qa/sealed-rfq-hardening-round3/LIVE-VALIDATION.md`)
 * and fork HCU depth benchmarks (`docs/qa/sealed-rfq-hardening/HCU-GAS-BENCHMARK.md`).
 *
 * Honesty note:
 * - Every address, transaction hash, block number, gas count, live HCU reading, ACL refusal, and disclosed test value
 *   below comes verbatim from that verified chain-97 run.
 * - Per `LIVE-VALIDATION.md`, the Dec 20 live run verified on-chain settlements, encrypted payouts, balance reconciliation,
 *   and ACL refusals (raised by the Zama SDK after it read the on-chain ACL, before any request reached the relayer or the
 *   KMS); it did NOT execute off-chain HTTP service delivery.
 * - Per `ACL-MATRIX.md`, gas is NOT a privacy guarantee (paid vs refused settlements can differ slightly in gas due to
 *   cold/warm storage); HCU is outcome-independent.
 * - Allowance #12 used in that run was revoked at cleanup (tx `0xcaea8102...ca3d`) and must never be reused.
 */
import type { Address, Hex } from "viem";
import type { RfqPricingMode } from "@stipend-protocol/sdk";

export interface VerifiedRfqScenario {
  readonly id: "A" | "D" | "B" | "C";
  readonly rfqId: number;
  /** Public-safe scenario label (NEVER reveals encrypted policy outcomes like over-cap or tripwire). */
  readonly publicTitle: string;
  /** Full test-harness audit title (ONLY rendered in explicit Disclosed Test Audit mode). */
  readonly auditTitle: string;
  readonly subtitle: string;
  readonly pricing: RfqPricingMode;
  /** Public on-chain pricing mode label (never leaks cap/tripwire state). */
  readonly publicPricingLabel: string;
  readonly servicePrompt: string;
  readonly openTx: Hex;
  readonly openBlock: number;
  readonly quoteTxs: readonly [Hex, Hex, Hex];
  readonly settleTx: Hex;
  readonly settleBlock: number;
  readonly settleGas: number;
  /** Live metered HCU in block on chain 97 (from `rfq-live-2026-12-20T06-50-44-914Z.json`). */
  readonly settleHcu: number;
  /** Fork-benchmarked FHE depth for this pricing + tripwire configuration (`HCU-GAS-BENCHMARK.md`). */
  readonly forkMeasuredDepth: number;
  readonly settleFeeTbnb: string;
  /** Disclosed testnet quotes (cUSDCMock base units, 6 decimals) from authorized test wallets. */
  readonly disclosedQuotes: readonly [bigint, bigint, bigint];
  /** Owner's decrypted one-hot winner index (0, 1, or 2). Ranking ONLY — NOT proof of payment (R2-L03). */
  readonly winnerIndex: 0 | 1 | 2;
  /** Owner's decrypted escrow receipt (cUSDCMock base units). 0n = unfunded (cap, tripwire, or balance short). */
  readonly escrowReceived: bigint;
  /** Each seller's independently decrypted payout (cUSDCMock base units, token context). */
  readonly sellerPayouts: readonly [bigint, bigint, bigint];
  /** Expected off-chain delivery authorization derived strictly from `sellerPayouts[i] > 0n` (off-chain HTTP delivery was not run on Dec 20). */
  readonly deliveryAuthorized: readonly [boolean, boolean, boolean];
  readonly policyOutcome: "paid" | "blocked_over_cap" | "blocked_tripwire_locked";
  readonly tripwireAfter: "armed" | "tripped";
  /** Full plaintext explanation strictly for Disclosed Test Audit replay (NEVER shown to Owner or non-audit roles). */
  readonly auditExplanation: string;
  readonly observerExplanation: string;
}

export interface VerifiedAclRefusal {
  readonly label: string;
  readonly role: string;
  readonly account: Address;
  readonly handle: Hex;
  readonly contextContract: Address;
  readonly contextLabel: string;
  readonly errorKind: "NotEntitledError";
}

export const VERIFIED_EVIDENCE = {
  network: "BNB Smart Chain Testnet",
  chainId: 97,
  recordedAtUtc: "2026-12-20T06:50:44Z",
  finishedAtUtc: "2026-12-20T06:55:40Z",
  totalUniqueTxs: 29,
  decryptedAssertionsPassed: 43,
  unauthorizedDecryptionsDenied: 6,
  aclSnapshotsPassed: 10,
  allowanceId: 12,
  allowanceRevokedTx: "0xcaea81027fbcff6de706cda9ce75bb02f199ab664bc5566d632a043e6082ca3d" as Hex,
  allowanceRevokedBlock: 149532596,
  allowanceSetup: {
    perTxCap: 5_000_000n,
    periodCap: 20_000_000n,
    maxPaymentsPerPeriod: 10,
    tripwireEnabled: true,
    createTx: "0x274da7eaa53fc127e9f184d824414b74732de674742fa9e17e52edaee008e96b" as Hex,
    tripwireTx: "0xee5ae8fdd146a28de4fa3be7beac19b5ab3b6d64aad02a5229027e2ff42ccba4" as Hex,
    bindTx: "0x0c9f8cdb8191f1f71e06d81182247f5b81b315a5742a41b696c8212bb4d65acf" as Hex,
    setSellersTx: "0x7c3e36a66ed87ed94221472c3305080005f3e182ff00df92b215cb7faa706c8d" as Hex,
    setPolicyTx: "0x30f79c4651dba945fb7f42adaa5e3e1cb022ab806fae3e26a7c9a383d8e6f326" as Hex,
  },
  addresses: {
    rfq: "0xD8505C19d13F09D05fa44D1b838557B9fc85898D" as Address,
    rfqDeployTx: "0x8d178b879e67577d7536fac50b33c0005da8c24f8fe340931a2734432f3e3ef2" as Hex,
    rfqDeployBlock: 149531984,
    stipend: "0xBe8293BCe85F65208AbDe0F28611B377a4A7fDeA" as Address,
    token: "0xbD875FBC6048461f703691793049Da082CeF9e78" as Address,
    acl: "0x9Adac873Ae2f737AF011f0778305Cff0B220ac36" as Address,
    owner: "0x358aC78450594066376737E1bad32a22e772aB5B" as Address,
    operator: "0x2443eC1e086c674Ef28AA891a0e3a0Af5DB57b79" as Address,
    sellers: [
      {
        index: 0,
        id: "alphaflow-research",
        name: "AlphaFlow Research",
        specialty: "DEX depth & whale orderflow",
        address: "0x21789dc925Fb23f42998aBA55848F1a9B8b064f3" as Address,
      },
      {
        index: 1,
        id: "meridian-onchain",
        name: "Meridian Onchain Desk",
        specialty: "Stablecoin & credit flows",
        address: "0x6bEfDc670E25466205104d1a6397370C9241e090" as Address,
      },
      {
        index: 2,
        id: "keystone-liquidity",
        name: "Keystone Liquidity Labs",
        specialty: "Derivatives & LP risk",
        address: "0x033026ffDb6C488eDe7afdF85A9b761b74D08115" as Address,
      },
    ] as const,
  },
  reconciliation: {
    ownerDelta: -4_650_000n,
    sellerDeltas: [1_900_000n, 2_750_000n, 0n] as const,
    stipendSpentInPeriod: 4_650_000n,
    stipendLifetimeSpent: 4_650_000n,
    tripwireArmedAtEnd: false,
  },
  hcuBudget: {
    txCap: 20_000_000,
    depthCap: 5_000_000,
    firstPriceObserved: 4_725_196,
    secondPriceObserved: 5_161_292,
    /** Exact fork-benchmarked 3-seller worst-case FHE depth (`HCU-GAS-BENCHMARK.md:100,138`: 2,230,000 = 44.6% of 5M cap). */
    worstCaseMeasuredDepth: 2_230_000,
    firstPriceMeasuredDepth: 2_013_000,
  },
  scenarios: [
    {
      id: "D",
      rfqId: 2,
      publicTitle: "First-Price Sealed RFQ (Replay D)",
      auditTitle: "First-Price Procurement (Paid 1.90)",
      subtitle: "Default first-price mode across three approved suppliers.",
      pricing: "first_price",
      publicPricingLabel: "First-price (default)",
      servicePrompt: "BSC Market Intelligence Report — Liquidity & Orderflow",
      openTx: "0x8b9dd127e6bcf9eca7de4ce5fb539f9c65c83476d300e5d7a548a39dbf2f2674" as Hex,
      openBlock: 149532093,
      quoteTxs: [
        "0x0b4fa412f4f40bc23c6ae589c226a10ac748a1d6667191fbdd02f5f95de2ce4e" as Hex,
        "0x4ab3865e6feaaadaf080c45252e5a3841ee68f3c1945dee188e1f72daf5c7654" as Hex,
        "0xda931b61bc95fc2c0adfe2146e8003ba262d42762331a8700e1492b6ed9156ed" as Hex,
      ],
      settleTx: "0x6532b465dd3dc7a446902758ddaac171cac63c4416dd66421497cbf13cd3077a" as Hex,
      settleBlock: 149532502,
      settleGas: 2_382_528,
      settleHcu: 4_725_196,
      forkMeasuredDepth: 2_013_000,
      settleFeeTbnb: "0.0002382528",
      disclosedQuotes: [1_900_000n, 2_600_000n, 2_200_000n],
      winnerIndex: 0,
      escrowReceived: 1_900_000n,
      sellerPayouts: [1_900_000n, 0n, 0n],
      deliveryAuthorized: [true, false, false],
      policyOutcome: "paid",
      tripwireAfter: "armed",
      auditExplanation:
        "Disclosed test values: Seller 0 bid 1.90, Seller 1 bid 2.60, Seller 2 bid 2.20 (per-tx cap 5.00). First-price selected Seller 0 at 1.90; escrow received 1.90; Seller 0 independently decrypted payout = 1.90 while Sellers 1 and 2 decrypted 0.00.",
      observerExplanation:
        "Public chain shows 1 Stipend.Payment to StipendRFQ escrow and 3 ConfidentialTransfer events (one per quoting seller). Amounts, winner, and caps remain encrypted ciphertexts.",
    },
    {
      id: "A",
      rfqId: 1,
      publicTitle: "Second-Price Sealed RFQ (Replay A)",
      auditTitle: "Second-Price Auction (Paid 2.75)",
      subtitle: "Owner opt-in Vickrey second-price auction across three approved suppliers.",
      pricing: "second_price",
      publicPricingLabel: "Second-price (Vickrey, owner opt-in)",
      servicePrompt: "BSC Market Intelligence Report — Capital & Credit Flows",
      openTx: "0x564d27091ed397a55511f6dc4b50bdc2463cfdcdd32aee23c5f588eeaaae0cf8" as Hex,
      openBlock: 149532084,
      quoteTxs: [
        "0xd90b530833ba43662bb19c9a0b146b1a5a02ba7c0255243e4fb1d4363ea865f5" as Hex,
        "0x7d1382afa3727502c4e4f662a49d717cb5dfdfeafd7be723a15c667bc68562a2" as Hex,
        "0x62139d9150bc2eb31901bbefeed94d77546a9cd4654ab4a9088de52a6f5b6ba7" as Hex,
      ],
      settleTx: "0xab34965d8b381093c5ddc08eb3c5460cf60af78c5f6e41b9669939d6cc700c11" as Hex,
      settleBlock: 149532491,
      settleGas: 2_494_112,
      settleHcu: 5_161_292,
      forkMeasuredDepth: 2_230_000,
      settleFeeTbnb: "0.0002494112",
      disclosedQuotes: [3_100_000n, 2_400_000n, 2_750_000n],
      winnerIndex: 1,
      escrowReceived: 2_750_000n,
      sellerPayouts: [0n, 2_750_000n, 0n],
      deliveryAuthorized: [false, true, false],
      policyOutcome: "paid",
      tripwireAfter: "armed",
      auditExplanation:
        "Disclosed test values: Seller 0 bid 3.10, Seller 1 bid 2.40, Seller 2 bid 2.75. Seller 1 ranked lowest and second-price cleared at 2.75 (under 5.00 cap). Escrow received 2.75 and Seller 1 independently decrypted payout = 2.75; Seller 0's 3.10 and owner caps remained encrypted.",
      observerExplanation:
        "Public chain shows the same 1 Payment + 3 ConfidentialTransfer fan-out with all amounts encrypted. HCU is 5.16M (outcome-independent; gas is not a privacy guarantee).",
    },
    {
      id: "B",
      rfqId: 3,
      publicTitle: "Second-Price Sealed RFQ (Replay B)",
      auditTitle: "Above-Cap Refusal & Tripwire Trigger (Paid 0.00)",
      subtitle: "Second-price settlement testing encrypted spending-cap enforcement.",
      pricing: "second_price",
      publicPricingLabel: "Second-price (Vickrey, owner opt-in)",
      servicePrompt: "BSC Market Intelligence Report — High-Cost Quote Breach Test",
      openTx: "0xe4f6c721ccfe8cb23f403896ba63d79d0d3da6e9caab6dd0d28403ea73f6759f" as Hex,
      openBlock: 149532103,
      quoteTxs: [
        "0xb8effc5fb47051f0ac58a63cb81181302bec77c04021bc7696944c2e54d9e717" as Hex,
        "0x3c38e8d3eb902a5700085a6b5e0b6e66fe5d8a7fee0de8aa064ffd5c76cc71c1" as Hex,
        "0x2e6f3d22e3b9f3e860973982c1a6fc0ffb9254e458944359cf8b729837da7d54" as Hex,
      ],
      settleTx: "0x3dd98ba34df995f534905148f8c4be5c10ccba9aff9b1afb23cab87585c88c06" as Hex,
      settleBlock: 149532510,
      settleGas: 2_417_909,
      settleHcu: 5_161_196,
      forkMeasuredDepth: 2_230_000,
      settleFeeTbnb: "0.0002417909",
      disclosedQuotes: [7_000_000n, 6_500_000n, 8_000_000n],
      winnerIndex: 1,
      escrowReceived: 0n,
      sellerPayouts: [0n, 0n, 0n],
      deliveryAuthorized: [false, false, false],
      policyOutcome: "blocked_over_cap",
      tripwireAfter: "tripped",
      auditExplanation:
        "Disclosed test values: Seller 0 bid 7.00, Seller 1 bid 6.50, Seller 2 bid 8.00 (clearing price 7.00 > 5.00 cap). Seller 1's winner flag is TRUE, yet escrowReceived = 0.00 and all three sellers decrypted payout = 0.00. Stipend's encrypted tripwire flipped to TRIPPED.",
      observerExplanation:
        "No revert on cap breach. Metered HCU (5.16M) is outcome-independent relative to paid second-price settlement (Scenario A: 5.16M). Note: EVM gas is not a privacy guarantee (storage warmth differs slightly across txs).",
    },
    {
      id: "C",
      rfqId: 4,
      publicTitle: "Second-Price Sealed RFQ (Replay C)",
      auditTitle: "Tripwire Lock Enforcement (Paid 0.00)",
      subtitle: "Subsequent settlement after an earlier period refusal.",
      pricing: "second_price",
      publicPricingLabel: "Second-price (Vickrey, owner opt-in)",
      servicePrompt: "BSC Market Intelligence Report — Post-Breach Lock Verification",
      openTx: "0x34e26de163f472ed9d0a433cb917a00228b7f1f3f10d0929db9fedb47d897b06" as Hex,
      openBlock: 149532117,
      quoteTxs: [
        "0x8d5976487dc3d470bfa352af1273d1cfd5357716aab6b4f68e8712627e66e608" as Hex,
        "0xd1681d2e933c77463972cc867b644a238155343f6a97347b75e0c1ff04f53375" as Hex,
        "0x944eacd1b86f6c0d4566a196b83d5371d43c01264e1bf4e9b478cde419517e3e" as Hex,
      ],
      settleTx: "0xf5bdf588f5672d959e7864341d6b2ade651e90636d252e3b7b5903fd0cc984e7" as Hex,
      settleBlock: 149532522,
      settleGas: 2_417_909,
      settleHcu: 5_161_196,
      forkMeasuredDepth: 2_230_000,
      settleFeeTbnb: "0.0002417909",
      disclosedQuotes: [3_000_000n, 3_500_000n, 2_900_000n],
      winnerIndex: 2,
      escrowReceived: 0n,
      sellerPayouts: [0n, 0n, 0n],
      deliveryAuthorized: [false, false, false],
      policyOutcome: "blocked_tripwire_locked",
      tripwireAfter: "tripped",
      auditExplanation:
        "Disclosed test values: Seller 0 bid 3.00, Seller 1 bid 3.50, Seller 2 bid 2.90 (clearing price 3.00 <= 5.00 cap). Because the encrypted tripwire was already tripped by Scenario B, Stipend moved 0.00 and all three sellers decrypted payout = 0.00.",
      observerExplanation:
        "Outcome-independent HCU (5.16M) and no revert. Whether the encrypted tripwire is armed or tripped stays hidden on chain.",
    },
  ] as readonly VerifiedRfqScenario[],
  aclRefusals: [
    {
      label: "AI Operator on Seller 1's quote",
      role: "AI Operator",
      account: "0x2443eC1e086c674Ef28AA891a0e3a0Af5DB57b79" as Address,
      handle: "0x2f6f8b55cd37ea91a09c24feefba72784fb5730db60000000000000000610500" as Hex,
      contextContract: "0xD8505C19d13F09D05fa44D1b838557B9fc85898D" as Address,
      contextLabel: "StipendRFQ",
      errorKind: "NotEntitledError",
    },
    {
      label: "AI Operator on escrow receipt",
      role: "AI Operator",
      account: "0x2443eC1e086c674Ef28AA891a0e3a0Af5DB57b79" as Address,
      handle: "0x1be90490063aae4f69d2f7f19336ff7ae5e1c25b76ff00000000000000610500" as Hex,
      contextContract: "0xbD875FBC6048461f703691793049Da082CeF9e78" as Address,
      contextLabel: "cUSDCMock",
      errorKind: "NotEntitledError",
    },
    {
      label: "Owner on Seller 1's quote",
      role: "Owner",
      account: "0x358aC78450594066376737E1bad32a22e772aB5B" as Address,
      handle: "0x2f6f8b55cd37ea91a09c24feefba72784fb5730db60000000000000000610500" as Hex,
      contextContract: "0xD8505C19d13F09D05fa44D1b838557B9fc85898D" as Address,
      contextLabel: "StipendRFQ",
      errorKind: "NotEntitledError",
    },
    {
      label: "Seller 0 on Seller 1's quote",
      role: "Competing Seller",
      account: "0x21789dc925Fb23f42998aBA55848F1a9B8b064f3" as Address,
      handle: "0x2f6f8b55cd37ea91a09c24feefba72784fb5730db60000000000000000610500" as Hex,
      contextContract: "0xD8505C19d13F09D05fa44D1b838557B9fc85898D" as Address,
      contextLabel: "StipendRFQ",
      errorKind: "NotEntitledError",
    },
    {
      label: "Seller 0 on winner's payout",
      role: "Losing Seller",
      account: "0x21789dc925Fb23f42998aBA55848F1a9B8b064f3" as Address,
      handle: "0x4cf510a9c359fc555932485cd412a8f28e16265133ff00000000000000610500" as Hex,
      contextContract: "0xbD875FBC6048461f703691793049Da082CeF9e78" as Address,
      contextLabel: "cUSDCMock",
      errorKind: "NotEntitledError",
    },
    {
      label: "Seller 0 on escrow receipt",
      role: "Losing Seller",
      account: "0x21789dc925Fb23f42998aBA55848F1a9B8b064f3" as Address,
      handle: "0x1be90490063aae4f69d2f7f19336ff7ae5e1c25b76ff00000000000000610500" as Hex,
      contextContract: "0xbD875FBC6048461f703691793049Da082CeF9e78" as Address,
      contextLabel: "cUSDCMock",
      errorKind: "NotEntitledError",
    },
  ] as readonly VerifiedAclRefusal[],
} as const;
