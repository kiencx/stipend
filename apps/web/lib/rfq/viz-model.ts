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
    title: "The AI buyer opens a sealed auction for 3 approved suppliers",
    kind: "observed_on_chain",
    kindBadge: "On-chain transaction",
    onChainEvent: "RfqOpened(rfqId, allowanceId, orderRef, pricing, deadline, settleBy, specHash, sellers[3])",
    summary:
      "The AI buyer opens the auction with a key that can run auctions but cannot read the owner's limits. Supplier addresses, the deadline and the pricing rule are public. The owner's spending limits stay encrypted.",
  },
  {
    index: 1,
    id: "encrypt_quotes",
    shortLabel: "2. Sealed quotes",
    title: "Each supplier encrypts its price before sending it",
    kind: "observed_on_chain",
    kindBadge: "3 on-chain transactions",
    onChainEvent: "3 × QuoteSubmitted(rfqId, seller, replaced)",
    summary:
      "The price is encrypted on the supplier's own machine. Only that supplier can decrypt it; the contract can compute with it but not read it.",
  },
  {
    index: 2,
    id: "fhe_compare",
    shortLabel: "3. Compare",
    title: "The contract compares the prices without decrypting them",
    kind: "conceptual_fhe_circuit",
    kindBadge: "Encrypted step inside the settlement",
    onChainEvent: "No separate tx — executed atomically inside StipendRFQ.settle()",
    summary:
      "After the deadline, the contract compares every pair of encrypted prices. It never decrypts one to do this.",
    fheFormula: "le01 = FHE.le(q0, q1);  le02 = FHE.le(q0, q2);  le12 = FHE.le(q1, q2)",
  },
  {
    index: 3,
    id: "fhe_winner",
    shortLabel: "4. Sealed winner",
    title: "The winner and the price to pay are chosen, still encrypted",
    kind: "conceptual_fhe_circuit",
    kindBadge: "Encrypted step inside the settlement",
    onChainEvent: "No separate tx — executed atomically inside StipendRFQ.settle()",
    summary:
      "The contract marks one supplier as the winner in encrypted form. On equal prices the supplier listed first wins. The price to pay is the lowest bid, or the second lowest if the owner chose that rule.",
    fheFormula: "w0 = le01 & le02;  w1 = !le01 & le12;  w2 = !(le02 | le12);  price = FHE.max(first ? p1 : p2, MIN_PRICE)",
  },
  {
    index: 4,
    id: "allowance_check",
    shortLabel: "5. Check limits",
    title: "The owner's encrypted limits are checked",
    kind: "observed_on_chain",
    kindBadge: "On-chain event inside the settlement",
    onChainEvent: "Stipend.Payment(allowanceId, merchant = StipendRFQ, invoiceId, transferred, paymentIndex)",
    summary:
      "Stipend compares the encrypted price with the encrypted limits. If the price is too high, an encrypted 0 moves instead of an error, so nobody watching the chain can tell a refusal from a payment.",
    fheFormula: "room = periodCap - FHE.min(spent, periodCap);  ok = armed & (price <= perTxCap) & (price <= room);  approved = FHE.select(ok, price, 0)",
  },
  {
    index: 5,
    id: "confidential_forward",
    shortLabel: "6. Pay",
    title: "Every supplier gets an encrypted transfer, so the winner stays hidden",
    kind: "observed_on_chain",
    kindBadge: "On-chain events inside the settlement",
    onChainEvent: "3 × ConfidentialTransfer(from = StipendRFQ, to = seller_i, amount_i) + RfqSettled",
    summary:
      "One transfer to one supplier would give the winner away. The contract sends one to each: the winner's holds the payment, the others hold an encrypted 0.",
    fheFormula: "payout[i] = FHE.select(w[i], received, 0)   // for i = 0, 1, 2",
  },
  {
    index: 6,
    id: "authorized_reveal",
    shortLabel: "7. Read & deliver",
    title: "Each role decrypts only what it is allowed to read",
    kind: "kms_user_decryption",
    kindBadge: "Decryption checked against on-chain rights",
    onChainEvent: "Authorized userDecrypt() across Stipend, StipendRFQ, and cUSDCMock — unauthorized calls get NotEntitledError",
    summary:
      "The owner reads its own limits, who won and how much moved. Each supplier reads its own price and its own payout, and delivers only if the payout is above 0. The AI buyer can decrypt nothing.",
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
    label: "AI buyer",
    shortLabel: "AI buyer",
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
  const lock = scenario.tripwireAfter === "tripped" ? "The refusal lock (tripwire) is on: no more payments this period." : "The refusal lock (tripwire) is armed but not triggered.";
  if (scenario.escrowReceived > 0n) {
    return `The owner reads: Seller ${scenario.winnerIndex} (${winnerName}) won, and ${formatToken(scenario.escrowReceived)} cUSDCMock moved. ${lock} It still cannot decrypt any supplier's price or payout.`;
  }
  return `The owner reads: Seller ${scenario.winnerIndex} (${winnerName}) was the lowest, but 0.00 cUSDCMock moved (over a limit, limits locked, or balance too low). ${lock} It still cannot decrypt any supplier's price.`;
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
          ? "Test value (encrypted on chain)"
          : scenario.deliveryAuthorized[i]
            ? "Paid: delivers"
            : "Payout 0: refuses to deliver",
    })) as unknown as readonly [SellerCardVisibility, SellerCardVisibility, SellerCardVisibility];

    return {
      canSeeOwnerCaps: true,
      visibleEscrowReceived: stageIndex >= 4 ? scenario.escrowReceived : null,
      visibleTripwireState: stageIndex >= 4 ? scenario.tripwireAfter : null,
      visibleWinnerIndex: stageIndex >= 3 ? scenario.winnerIndex : null,
      sellers,
      roleSummary: scenario.auditExplanation,
      deliveryGateMessage: !revealed
        ? "Decided at step 7. A supplier never delivers on a transaction hash alone."
        : anyAuthorized
          ? `Expected from the recorded payouts: Seller ${scenario.winnerIndex} was paid and delivers; the others refuse (HTTP 402). This recording checked payouts and decryption rights, not the delivery itself.`
          : "Expected from the recorded payouts: all three suppliers read 0.00 and refuse to deliver (HTTP 402). This recording checked payouts and decryption rights, not the delivery itself.",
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
          ? "Encrypted price"
          : "Got a transfer, amount encrypted",
    })) as unknown as readonly [SellerCardVisibility, SellerCardVisibility, SellerCardVisibility];

    return {
      canSeeOwnerCaps: false,
      visibleEscrowReceived: null,
      visibleTripwireState: null,
      visibleWinnerIndex: null,
      sellers,
      roleSummary:
        "Anyone can see the addresses, the timing and the transactions. Nobody watching can see a price, a limit, the winner, or whether any money moved.",
      deliveryGateMessage: !revealed
        ? "Decided at step 7. The chain never shows who delivered."
        : "Delivery happens privately between the AI buyer and a supplier. The chain does not show which supplier delivered, or if any did.",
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
        ? "Invited"
        : !revealed
          ? "Encrypted; the AI buyer may not decrypt it"
          : scenario.deliveryAuthorized[i]
            ? "Delivers the report (price still hidden)"
            : "Refuses to deliver",
    })) as unknown as readonly [SellerCardVisibility, SellerCardVisibility, SellerCardVisibility];

    return {
      canSeeOwnerCaps: false,
      visibleEscrowReceived: null,
      visibleTripwireState: null,
      visibleWinnerIndex: null,
      sellers,
      roleSummary:
        "The AI buyer can decrypt nothing: Zama refused it on the prices and on the payment. It only learns which supplier delivers, never a price or the owner's limits.",
      deliveryGateMessage: !revealed
        ? "Decided at step 7. The AI buyer asks for the report only after the settlement is confirmed."
        : anyAuthorized
          ? "Expected: the paid supplier delivers and the other two refuse (HTTP 402). The AI buyer cannot check the amount itself."
          : "Expected: all three suppliers refuse (HTTP 402). The AI buyer cannot tell why nothing was paid.",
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
          ? "Price encrypted, also for the owner"
          : scenario.winnerIndex === i
            ? scenario.escrowReceived > 0n
              ? "Won the auction, payment moved"
              : "Won the auction, but 0.00 moved"
            : "Did not win, price still encrypted",
    })) as unknown as readonly [SellerCardVisibility, SellerCardVisibility, SellerCardVisibility];

    return {
      canSeeOwnerCaps: true,
      visibleEscrowReceived: revealed ? scenario.escrowReceived : null,
      visibleTripwireState: revealed ? scenario.tripwireAfter : null,
      visibleWinnerIndex: revealed ? scenario.winnerIndex : null,
      sellers,
      roleSummary: revealed
        ? buildOwnerRevealedSummary(scenario)
        : `The owner reads its own limits (${CAP_PER_TX} per payment, ${CAP_PERIOD} per period). After settlement it can also read who won and how much moved, but never a losing supplier's price.`,
      deliveryGateMessage: !revealed
        ? "Decided at step 7. The owner then reads who won and how much moved."
        : scenario.escrowReceived > 0n
          ? "The owner sees that the payment moved. The winning supplier checks its own payout separately before it delivers."
          : "The owner sees that 0.00 moved (over a limit, limits locked, or balance too low). All suppliers read 0.00 and refuse to deliver. The owner can release the order and try again.",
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
          ? "You (preparing your price)"
          : !revealed
            ? "Your own price; only you can read it"
            : myAuthorized
              ? "You were paid: deliver"
              : "Your payout is 0: do not deliver"
        : "Rival: price and payout hidden from you",
    };
  }) as unknown as readonly [SellerCardVisibility, SellerCardVisibility, SellerCardVisibility];

  return {
    canSeeOwnerCaps: false,
    visibleEscrowReceived: null,
    visibleTripwireState: null,
    visibleWinnerIndex: null,
    sellers,
    roleSummary: !revealed
      ? `Seller ${myIdx} can read only its own price. Rival prices, the owner's limits and the winner are refused.`
      : myAuthorized
        ? `Seller ${myIdx} decrypted its own payout (+${formatToken(myPayout)} cUSDCMock), so it delivers.${scenario.pricing === "second_price" ? " Under the second-price rule this payout equals the second-lowest bid, so the winner learns that one price." : " It does not learn what its rivals bid."}`
        : `Seller ${myIdx} decrypted a payout of 0.00, so it does not deliver. It cannot tell whether it lost, or whether the owner's limits or balance stopped the payment.`,
    deliveryGateMessage: !revealed
      ? "Decided at step 7. Decrypt your own payout before you deliver."
      : myAuthorized
        ? `Your payout is +${formatToken(myPayout)} cUSDCMock: deliver the report.`
        : `Your payout is 0.00: refuse to deliver (HTTP 402). You do not know whether another supplier won, or whether nobody was paid.`,
    deliveryGateTone: !revealed ? "neutral" : myAuthorized ? "moss" : "seal",
  };
}
