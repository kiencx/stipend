/**
 * Pure ACL-faithful privacy model for Phase 5 ("Inside the Sealed Auction" FHE visualization).
 *
 * CRITICAL PRIVACY INVARIANTS (exhaustively matrix-tested in `apps/web/test/rfq-viz.test.ts`):
 * 1. NEVER visually identify a winner, reveal a quote/clearing price, or expose encrypted policy outcomes
 *    (`over cap`, `tripwire locked`) for any role not cryptographically entitled to that fact on chain
 *    (`ACL-MATRIX.md`), OR before Stage 7 (Authorized Decryption) for post-settlement outcomes.
 * 2. Owner Stage 7 summary is computed STRICTLY from owner-authorized handles (`winnerIndex` in StipendRFQ context,
 *    `escrowReceived` in cUSDCMock token context, `tripwireAfter` + caps in Stipend context) — NEVER raw seller quotes
 *    (verified live `NotEntitledError`), and NEVER conflating `escrow funded` with `seller paid` (R2-L03).
 * 3. Explicitly separates `observed_on_chain` blockchain events from `conceptual_fhe_circuit` operations inside the
 *    single `settle()` transaction and `kms_user_decryption` off-chain ACL-checked reveals.
 * 4. Explicitly distinguishes on-chain verified Dec 20 payouts from the expected off-chain HTTP 402 delivery rule
 *    (`LIVE-VALIDATION.md:26`: the Dec 20 on-chain script did not execute off-chain HTTP delivery).
 */
import { formatToken } from "../format";
import { VERIFIED_EVIDENCE } from "./evidence";
import type { VerifiedRfqScenario } from "./evidence";

export type ViewerRole =
  | "public_observer"
  | "ai_operator"
  | "owner"
  | "seller_0"
  | "seller_1"
  | "seller_2"
  | "disclosed_audit";

export type StageEvidenceKind =
  | "observed_on_chain"
  | "conceptual_fhe_circuit"
  | "kms_user_decryption";

export interface AuctionStageDefinition {
  readonly index: number;
  readonly id:
    | "invite"
    | "encrypt_quotes"
    | "fhe_compare"
    | "fhe_winner"
    | "allowance_check"
    | "confidential_forward"
    | "authorized_reveal";
  readonly shortLabel: string;
  readonly title: string;
  readonly kind: StageEvidenceKind;
  readonly kindBadge: string;
  readonly onChainEvent: string;
  readonly summary: string;
  readonly fheFormula?: string;
}

export const AUCTION_STAGES: readonly AuctionStageDefinition[] = [
  {
    index: 0,
    id: "invite",
    shortLabel: "1. Invite",
    title: "AI operator opens a sealed RFQ for 3 approved suppliers",
    kind: "observed_on_chain",
    kindBadge: "Observed on-chain tx",
    onChainEvent: "RfqOpened(rfqId, allowanceId, orderRef, pricing, deadline, settleBy, specHash, sellers[3])",
    summary:
      "The AI operator calls StipendRFQ.openRfq() using only its operator key. Public metadata (supplier addresses, deadlines, specHash, pricing rule) is logged; the owner's spending caps remain encrypted inside Stipend V3.",
  },
  {
    index: 1,
    id: "encrypt_quotes",
    shortLabel: "2. Sealed quotes",
    title: "Each supplier encrypts its quote locally before submitting",
    kind: "observed_on_chain",
    kindBadge: "Observed on-chain (3 txs)",
    onChainEvent: "3 × QuoteSubmitted(rfqId, seller, replaced)",
    summary:
      "Each supplier encrypts its own euint64 quote locally with a Zama input proof bound to StipendRFQ and its wallet. Only that seller (and StipendRFQ) holds ACL permission on its quote handle.",
  },
  {
    index: 2,
    id: "fhe_compare",
    shortLabel: "3. FHE compare",
    title: "Homomorphic pairwise comparison of raw encrypted quotes inside settle()",
    kind: "conceptual_fhe_circuit",
    kindBadge: "Conceptual FHE step (inside 1 settle tx)",
    onChainEvent: "No separate tx — executed atomically inside StipendRFQ.settle()",
    summary:
      "After the deadline, StipendRFQ compares the raw encrypted quotes pairwise inside FHE without decrypting any bid (price flooring is applied after ranking so 0 and 1 do not artificially tie).",
    fheFormula: "le01 = FHE.le(q0, q1);  le02 = FHE.le(q0, q2);  le12 = FHE.le(q1, q2)",
  },
  {
    index: 3,
    id: "fhe_winner",
    shortLabel: "4. Encrypted winner",
    title: "One-hot encrypted winner flags, clearing price & MIN_PRICE floor",
    kind: "conceptual_fhe_circuit",
    kindBadge: "Conceptual FHE step (inside 1 settle tx)",
    onChainEvent: "No separate tx — executed atomically inside StipendRFQ.settle()",
    summary:
      "StipendRFQ derives mutually exclusive encrypted winner flags (earliest-index tie-breaking), selects the clearing price (first-price p1 or opt-in second-price p2), and applies a single MIN_PRICE = 1 base unit floor after ranking.",
    fheFormula: "w0 = le01 & le02;  w1 = !le01 & le12;  w2 = !(le02 | le12);  price = FHE.max(first ? p1 : p2, MIN_PRICE)",
  },
  {
    index: 4,
    id: "allowance_check",
    shortLabel: "5. Policy & tripwire",
    title: "Stipend V3 enforces encrypted caps and tripwire into escrow",
    kind: "observed_on_chain",
    kindBadge: "Observed on-chain event (inside settle tx)",
    onChainEvent: "Stipend.Payment(allowanceId, merchant = StipendRFQ, invoiceId, transferred, paymentIndex)",
    summary:
      "StipendRFQ passes the encrypted clearing price to Stipend.pay() via transient ACL. Stipend checks remaining period room, per-tx cap, and tripwire on ciphertexts — over cap or tripped moves 0 without reverting.",
    fheFormula: "room = periodCap - FHE.min(spent, periodCap);  ok = armed & (price <= perTxCap) & (price <= room);  approved = FHE.select(ok, price, 0)",
  },
  {
    index: 5,
    id: "confidential_forward",
    shortLabel: "6. 1-to-3 fan-out",
    title: "Confidential forwarding sends an encrypted transfer to EVERY quoting seller",
    kind: "observed_on_chain",
    kindBadge: "Observed on-chain events (inside settle tx)",
    onChainEvent: "3 × ConfidentialTransfer(from = StipendRFQ, to = seller_i, amount_i) + RfqSettled",
    summary:
      "To avoid revealing which supplier won via transfer topology, StipendRFQ executes one confidential token transfer per quoting seller: the winning slot receives `received`, while losing slots receive encrypted 0.",
    fheFormula: "payout[i] = FHE.select(w[i], received, 0)   // for i = 0, 1, 2",
  },
  {
    index: 6,
    id: "authorized_reveal",
    shortLabel: "7. Reveal & deliver",
    title: "Role-scoped KMS decryption (3 ACL contexts) & delivery-gate rule",
    kind: "kms_user_decryption",
    kindBadge: "Off-chain decryption, on-chain ACL",
    onChainEvent: "Authorized userDecrypt() across Stipend, StipendRFQ, and cUSDCMock — unauthorized calls get NotEntitledError",
    summary:
      "Each role decrypts only its permitted handles: Owner decrypts caps/spent/tripwire (Stipend), winner flags (StipendRFQ), and escrow received (cUSDCMock); each seller decrypts only its own quote (StipendRFQ) and own payout (cUSDCMock). AI Operator decrypts nothing.",
  },
];

export interface RoleOption {
  readonly id: ViewerRole;
  readonly label: string;
  readonly shortLabel: string;
  readonly description: string;
  readonly isDisclosedAudit?: boolean;
}

export const VIEWER_ROLES: readonly RoleOption[] = [
  {
    id: "public_observer",
    label: "Public Observer",
    shortLabel: "Observer",
    description: "Sees only public transactions, addresses, gas, HCU, and opaque ciphertext handles. Zero decryption rights.",
  },
  {
    id: "ai_operator",
    label: "AI Operator (MCP)",
    shortLabel: "AI Operator",
    description: "Opens & settles RFQs, requests encrypted quotes, and fetches reports off chain. Zero FHE ACL grants.",
  },
  {
    id: "owner",
    label: "Owner Wallet",
    shortLabel: "Owner",
    description:
      "Decrypts own caps/tripwire (Stipend), winner flags (StipendRFQ), and escrow received (cUSDCMock) after settlement — NEVER seller quotes or seller payouts.",
  },
  {
    id: "seller_0",
    label: "Seller 0 (AlphaFlow)",
    shortLabel: "Seller 0",
    description: "Can decrypt ONLY its own quote (StipendRFQ) and own payout (cUSDCMock). Denied on rival data, owner caps, and winner flags.",
  },
  {
    id: "seller_1",
    label: "Seller 1 (Meridian)",
    shortLabel: "Seller 1",
    description: "Can decrypt ONLY its own quote (StipendRFQ) and own payout (cUSDCMock). Denied on rival data, owner caps, and winner flags.",
  },
  {
    id: "seller_2",
    label: "Seller 2 (Keystone)",
    shortLabel: "Seller 2",
    description: "Can decrypt ONLY its own quote (StipendRFQ) and own payout (cUSDCMock). Denied on rival data, owner caps, and winner flags.",
  },
  {
    id: "disclosed_audit",
    label: "Disclosed Test Audit (Replay Only)",
    shortLabel: "Test Audit",
    description:
      "Intentionally disclosed testnet values from the Dec 20 validation report so judges can check the FHE math end to end. Never available on chain.",
    isDisclosedAudit: true,
  },
];

export interface SellerCardVisibility {
  readonly index: 0 | 1 | 2;
  /** Non-null ONLY when this role is authorized to know this seller's quote at this stage. */
  readonly visibleQuote: bigint | null;
  /** True ONLY when this role is authorized to highlight this seller as the ranked winner at this stage. */
  readonly highlightWinner: boolean;
  /** Non-null ONLY when this role is authorized to know this seller's payout at this stage. */
  readonly visiblePayout: bigint | null;
  /** Non-null ONLY for roles entitled to observe off-chain delivery outcomes (NEVER owner; per R2-L03). */
  readonly showDelivered: boolean | null;
  readonly statusCaption: string;
}

export interface RoleStageSnapshot {
  readonly canSeeOwnerCaps: boolean;
  readonly visibleEscrowReceived: bigint | null;
  readonly visibleTripwireState: "armed" | "tripped" | null;
  readonly visibleWinnerIndex: (0 | 1 | 2) | null;
  readonly sellers: readonly [SellerCardVisibility, SellerCardVisibility, SellerCardVisibility];
  readonly roleSummary: string;
  readonly deliveryGateMessage: string;
  readonly deliveryGateTone: "neutral" | "moss" | "seal";
}

const CAP_PER_TX = formatToken(VERIFIED_EVIDENCE.allowanceSetup.perTxCap);
const CAP_PERIOD = formatToken(VERIFIED_EVIDENCE.allowanceSetup.periodCap);

/**
 * Computes strictly ACL-scoped Owner Stage 7 summary — ZERO raw seller quotes or unfunded clearing prices!
 */
function buildOwnerRevealedSummary(scenario: VerifiedRfqScenario): string {
  const winnerName = VERIFIED_EVIDENCE.addresses.sellers[scenario.winnerIndex].name;
  const tripLabel = scenario.tripwireAfter === "tripped" ? "TRIPPED (period locked)" : "ARMED";
  if (scenario.escrowReceived > 0n) {
    return `Owner decrypted (1) StipendRFQ winner flag: Seller ${scenario.winnerIndex} (${winnerName}) ranked lowest; (2) cUSDCMock escrow receipt: ${formatToken(scenario.escrowReceived)} cUSDCMock funded; (3) Stipend tripwire: ${tripLabel}. Raw seller quotes remain ACL-denied to the owner, and escrow funding does not itself decrypt the seller's payout (R2-L03).`;
  }
  return `Owner decrypted (1) StipendRFQ winner flag: Seller ${scenario.winnerIndex} (${winnerName}) ranked lowest (ranking only — NOT a payment); (2) cUSDCMock escrow receipt: 0.00 cUSDCMock funded (blocked by encrypted cap, tripwire lock, or owner balance); (3) Stipend tripwire: ${tripLabel}. All seller quotes remain ACL-denied to the owner.`;
}

/**
 * Pure ACL-faithful visibility resolver for any `(scenario, role, stageIndex)`.
 * Enforces strict zero-premature-leakage and R2-L03 rules for every non-audit role.
 */
export function resolveRoleVisibility(
  scenario: VerifiedRfqScenario,
  role: ViewerRole,
  stageIndex: number,
): RoleStageSnapshot {
  const quotesSubmitted = stageIndex >= 1;
  const revealed = stageIndex >= 6;
  const anyAuthorized = scenario.deliveryAuthorized.some(Boolean);

  if (role === "disclosed_audit") {
    const sellers = ([0, 1, 2] as const).map((i): SellerCardVisibility => ({
      index: i,
      visibleQuote: quotesSubmitted ? scenario.disclosedQuotes[i] : null,
      highlightWinner: stageIndex >= 3 && scenario.winnerIndex === i,
      visiblePayout: stageIndex >= 5 ? scenario.sellerPayouts[i] : null,
      showDelivered: revealed ? scenario.deliveryAuthorized[i] : null,
      statusCaption: !quotesSubmitted
        ? "Invited (awaiting quote)"
        : !revealed
          ? "Test-harness value (encrypted on chain)"
          : scenario.deliveryAuthorized[i]
            ? "Verified payout > 0 → Delivery authorized"
            : "Verified payout = 0 → Refuse delivery (HTTP 402 rule)",
    })) as unknown as readonly [SellerCardVisibility, SellerCardVisibility, SellerCardVisibility];

    return {
      canSeeOwnerCaps: true,
      visibleEscrowReceived: stageIndex >= 4 ? scenario.escrowReceived : null,
      visibleTripwireState: stageIndex >= 4 ? scenario.tripwireAfter : null,
      visibleWinnerIndex: stageIndex >= 3 ? scenario.winnerIndex : null,
      sellers,
      roleSummary: scenario.auditExplanation,
      deliveryGateMessage: !revealed
        ? "Advances to Stage 7 after settlement. Providers never deliver based on a transaction hash alone."
        : anyAuthorized
          ? `Expected off-chain delivery rule (derived from verified Dec 20 on-chain payouts): Seller ${scenario.winnerIndex} decrypts payout > 0 and authorizes delivery; unpaid sellers refuse with HTTP 402. (Note: the Dec 20 on-chain script validated payouts and ACL, not HTTP delivery.)`
          : "Expected off-chain delivery rule (derived from verified Dec 20 on-chain payouts): all three sellers decrypted payout = 0.00 and must refuse delivery with HTTP 402. (Note: off-chain HTTP delivery is validated separately in local MCP integration tests.)",
      deliveryGateTone: !revealed ? "neutral" : anyAuthorized ? "moss" : "seal",
    };
  }

  if (role === "public_observer") {
    const sellers = ([0, 1, 2] as const).map((i): SellerCardVisibility => ({
      index: i,
      visibleQuote: null,
      highlightWinner: false,
      visiblePayout: null,
      showDelivered: null,
      statusCaption: !quotesSubmitted
        ? "Invited seller address (public)"
        : stageIndex < 5
          ? "Sealed euint64 quote (ciphertext)"
          : "Received ConfidentialTransfer (encrypted amount)",
    })) as unknown as readonly [SellerCardVisibility, SellerCardVisibility, SellerCardVisibility];

    return {
      canSeeOwnerCaps: false,
      visibleEscrowReceived: null,
      visibleTripwireState: null,
      visibleWinnerIndex: null,
      sellers,
      roleSummary:
        "Public observer sees addresses, timing, 3 quote txs, 1 Stipend.Payment to escrow, and 3 ConfidentialTransfer events — NEVER any quote, cap, winner, or whether payment moved 0.",
      deliveryGateMessage: !revealed
        ? "Advances to Stage 7 after settlement. Public chain logs never reveal off-chain delivery decisions."
        : "Off-chain HTTP delivery occurs privately between operator and supplier; public chain logs do not show which seller (if any) delivered.",
      deliveryGateTone: "neutral",
    };
  }

  if (role === "ai_operator") {
    const sellers = ([0, 1, 2] as const).map((i): SellerCardVisibility => ({
      index: i,
      visibleQuote: null,
      highlightWinner: false,
      visiblePayout: null,
      // Off-chain HTTP responses show the operator whether a provider delivered (expected rule), NEVER any price or cap.
      showDelivered: revealed ? scenario.deliveryAuthorized[i] : null,
      statusCaption: !quotesSubmitted
        ? "Pre-configured provider invited"
        : !revealed
          ? "Encrypted handle only (ACL denied)"
          : scenario.deliveryAuthorized[i]
            ? "Expected HTTP 200 delivery (price still hidden)"
            : "Expected HTTP 402 refusal (no delivery)",
    })) as unknown as readonly [SellerCardVisibility, SellerCardVisibility, SellerCardVisibility];

    return {
      canSeeOwnerCaps: false,
      visibleEscrowReceived: null,
      visibleTripwireState: null,
      visibleWinnerIndex: null,
      sellers,
      roleSummary:
        "AI Operator holds ZERO FHE ACL grants (verified live NotEntitledError on quotes and escrow receipt). It cannot verify payouts on chain; at Stage 7 it only observes off-chain HTTP 200 vs HTTP 402 supplier responses — never the clearing price, rival quotes, or owner caps.",
      deliveryGateMessage: !revealed
        ? "Advances to Stage 7 after settlement. Operator calls stipend_rfq_retrieve_service only after settle() confirms."
        : anyAuthorized
          ? "Expected off-chain MCP outcome: one provider claims positive payout and returns HTTP 200 (wrapped as untrusted_supplier_data); the other two return HTTP 402. Operator cannot decrypt or independently verify the payout amount."
          : "Expected off-chain MCP outcome: all quoting providers return HTTP 402 (no delivery). Operator cannot tell on chain whether bids breached a cap, tripwire locked, or owner balance was short.",
      deliveryGateTone: !revealed ? "neutral" : anyAuthorized ? "moss" : "seal",
    };
  }

  if (role === "owner") {
    const sellers = ([0, 1, 2] as const).map((i): SellerCardVisibility => ({
      index: i,
      // CRITICAL: Owner NEVER gets ACL on seller quotes or seller payouts (verified live NotEntitledError)!
      visibleQuote: null,
      highlightWinner: revealed && scenario.winnerIndex === i,
      visiblePayout: null,
      // R2-L03: Owner verifies escrow funding, NOT seller payout/delivery on chain.
      showDelivered: null,
      statusCaption: !quotesSubmitted
        ? "Approved supplier"
        : !revealed
          ? "Seller quote sealed (owner has NO ACL)"
          : scenario.winnerIndex === i
            ? scenario.escrowReceived > 0n
              ? "Winner flag TRUE · Escrow funded (seller payout separate)"
              : "Winner flag TRUE · 0.00 escrow funded (cap, tripwire, or balance)"
            : "Winner flag false · Quote still sealed",
    })) as unknown as readonly [SellerCardVisibility, SellerCardVisibility, SellerCardVisibility];

    return {
      canSeeOwnerCaps: true,
      visibleEscrowReceived: revealed ? scenario.escrowReceived : null,
      visibleTripwireState: revealed ? scenario.tripwireAfter : null,
      visibleWinnerIndex: revealed ? scenario.winnerIndex : null,
      sellers,
      roleSummary: revealed
        ? buildOwnerRevealedSummary(scenario)
        : `Owner knows own encrypted caps (${CAP_PER_TX} / ${CAP_PERIOD}) in Stipend context and can decrypt winner flags (StipendRFQ) and escrow received (cUSDCMock) ONLY after settlement — never any seller's raw quote (ACL denied).`,
      deliveryGateMessage: !revealed
        ? "Advances to Stage 7 after settlement. Owner decrypts winner flags and escrow receipt explicitly."
        : scenario.escrowReceived > 0n
          ? "Owner verified escrow funded (> 0 in cUSDCMock context). Seller payout verification and off-chain delivery occur independently in the winning seller's own token context (R2-L03)."
          : "Owner verified 0.00 escrow funded (cap exceeded, tripwire locked, or balance short). Expected delivery rule: all sellers decrypt 0.00 and refuse delivery; owner may call releaseOrder(orderRef, fixedRfqId).",
      deliveryGateTone: !revealed ? "neutral" : scenario.escrowReceived > 0n ? "moss" : "seal",
    };
  }

  // Individual seller perspective (`seller_0`, `seller_1`, `seller_2`)
  const myIdx = role === "seller_0" ? 0 : role === "seller_1" ? 1 : 2;
  const myPayout = scenario.sellerPayouts[myIdx];
  const myAuthorized = scenario.deliveryAuthorized[myIdx];
  const sellers = ([0, 1, 2] as const).map((i): SellerCardVisibility => {
    const isMe = i === myIdx;
    return {
      index: i,
      visibleQuote: isMe && quotesSubmitted ? scenario.disclosedQuotes[i] : null,
      // Sellers NEVER hold ACL on winner flags (verified live). They only learn their own payout!
      highlightWinner: false,
      visiblePayout: isMe && revealed ? scenario.sellerPayouts[i] : null,
      showDelivered: isMe && revealed ? scenario.deliveryAuthorized[i] : null,
      statusCaption: isMe
        ? !quotesSubmitted
          ? "Your wallet (preparing local FHE quote)"
          : !revealed
            ? "Your own encrypted quote (StipendRFQ ACL)"
            : myAuthorized
              ? "Your payout > 0 → Delivery authorized"
              : "Your payout = 0 → Refuse delivery (HTTP 402)"
        : "Rival supplier (quote & payout ACL DENIED)",
    };
  }) as unknown as readonly [SellerCardVisibility, SellerCardVisibility, SellerCardVisibility];

  return {
    canSeeOwnerCaps: false,
    visibleEscrowReceived: null,
    visibleTripwireState: null,
    visibleWinnerIndex: null,
    sellers,
    roleSummary: !revealed
      ? `Seller ${myIdx} sees ONLY its own quote (StipendRFQ context). Rival bids, owner caps, winner flags, and escrow receipt are denied by Zama's ACL.`
      : myAuthorized
        ? `Seller ${myIdx} decrypted its own payout (+${formatToken(myPayout)} cUSDCMock) in cUSDCMock token context, which authorizes delivery under the off-chain gate rule.${scenario.pricing === "second_price" ? " In second-price mode, this payout reveals the second-lowest floored bid." : " In first-price mode, exact rival quote values remain unknown."}`
        : `Seller ${myIdx} decrypted payout = 0.00 in cUSDCMock token context, which requires refusing delivery under the HTTP 402 rule. A zero payout does not distinguish losing the auction from cap breach, tripwire lock, or short owner balance.`,
    deliveryGateMessage: !revealed
      ? "Advances to Stage 7 after settlement. Your wallet must decrypt its own payout handle before delivering."
      : myAuthorized
        ? `Your wallet (Seller ${myIdx}) verified payout > 0 (+${formatToken(myPayout)} cUSDCMock) → Delivery authorized under the off-chain delivery gate rule.`
        : `Your wallet (Seller ${myIdx}) verified 0.00 payout → Refuse delivery (HTTP 402). You do not know whether another supplier won and delivered, or whether policy blocked settlement.`,
    deliveryGateTone: !revealed ? "neutral" : myAuthorized ? "moss" : "seal",
  };
}
