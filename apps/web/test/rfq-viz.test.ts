import { describe, expect, it } from "vitest";
import { formatToken } from "@/lib/format";
import { VERIFIED_EVIDENCE } from "@/lib/rfq/evidence";
import { AUCTION_STAGES, VIEWER_ROLES, resolveRoleVisibility } from "@/lib/rfq/viz-model";
import type { ViewerRole } from "@/lib/rfq/viz-model";

const NON_AUDIT_ROLES: readonly ViewerRole[] = [
  "public_observer",
  "ai_operator",
  "owner",
  "seller_0",
  "seller_1",
  "seller_2",
];

describe("Inside the Sealed Auction visualization privacy & fidelity model", () => {
  it("exposes all 7 stages, accurate StipendRFQ formulas, and verified HCU depth benchmarks", () => {
    expect(AUCTION_STAGES).toHaveLength(7);
    expect(AUCTION_STAGES[2]!.kind).toBe("conceptual_fhe_circuit");
    expect(AUCTION_STAGES[3]!.kind).toBe("conceptual_fhe_circuit");
    expect(AUCTION_STAGES[3]!.fheFormula).toContain("!(le02 | le12)");
    expect(AUCTION_STAGES[3]!.fheFormula).toContain("FHE.max");
    expect(AUCTION_STAGES[4]!.fheFormula).toContain("periodCap - FHE.min(spent, periodCap)");
    expect(VIEWER_ROLES.find((r) => r.id === "disclosed_audit")?.isDisclosedAudit).toBe(true);

    // Exact fork-benchmarked HCU depth from HCU-GAS-BENCHMARK.md:100,138 (NOT 2_690_000!).
    expect(VERIFIED_EVIDENCE.hcuBudget.worstCaseMeasuredDepth).toBe(2_230_000);
    expect(VERIFIED_EVIDENCE.hcuBudget.firstPriceMeasuredDepth).toBe(2_013_000);
    expect(VERIFIED_EVIDENCE.scenarios[0]!.forkMeasuredDepth).toBe(2_013_000);
    expect(VERIFIED_EVIDENCE.scenarios[1]!.forkMeasuredDepth).toBe(2_230_000);
  });

  it("never leaks encrypted policy outcomes in public scenario titles or public pricing labels", () => {
    for (const sc of VERIFIED_EVIDENCE.scenarios) {
      expect(sc.publicTitle.toLowerCase()).not.toMatch(/over.?cap|tripwire|refusal|paid 0/);
      expect(sc.publicPricingLabel.toLowerCase()).not.toMatch(/over.?cap|tripwire/);
    }
  });

  it("exhaustively enforces ACL privacy across ALL 4 scenarios × ALL 6 non-audit roles × ALL 7 stages", () => {
    for (const sc of VERIFIED_EVIDENCE.scenarios) {
      const quoteStrings = sc.disclosedQuotes.map((q) => formatToken(q));
      for (const role of NON_AUDIT_ROLES) {
        for (let s = 0; s < AUCTION_STAGES.length; s++) {
          const vis = resolveRoleVisibility(sc, role, s);
          const allText = [
            vis.roleSummary,
            vis.deliveryGateMessage,
            ...vis.sellers.map((x) => x.statusCaption),
          ].join("\n");

          if (role === "public_observer" || role === "ai_operator") {
            expect(vis.canSeeOwnerCaps).toBe(false);
            expect(vis.visibleEscrowReceived).toBeNull();
            expect(vis.visibleTripwireState).toBeNull();
            expect(vis.visibleWinnerIndex).toBeNull();
            for (const card of vis.sellers) {
              expect(card.visibleQuote).toBeNull();
              expect(card.highlightWinner).toBe(false);
              expect(card.visiblePayout).toBeNull();
            }
            // Neither Public Observer nor AI Operator may see ANY plaintext quote or clearing price in any text field!
            for (const qStr of quoteStrings) {
              expect(allText, `Leak of ${qStr} to ${role} in scenario ${sc.id} stage ${s}`).not.toContain(qStr);
            }
          } else if (role === "owner") {
            expect(vis.canSeeOwnerCaps).toBe(true);
            // Owner NEVER sees seller quotes or seller payouts or showDelivered (R2-L03)!
            for (const card of vis.sellers) {
              expect(card.visibleQuote).toBeNull();
              expect(card.visiblePayout).toBeNull();
              expect(card.showDelivered).toBeNull();
            }
            if (s < 6) {
              expect(vis.visibleWinnerIndex).toBeNull();
              expect(vis.visibleEscrowReceived).toBeNull();
              expect(vis.visibleTripwireState).toBeNull();
              expect(vis.sellers.every((c) => !c.highlightWinner)).toBe(true);
            } else {
              expect(vis.visibleWinnerIndex).toBe(sc.winnerIndex);
              expect(vis.visibleEscrowReceived).toBe(sc.escrowReceived);
              expect(vis.visibleTripwireState).toBe(sc.tripwireAfter);
            }
            // Critical check: Owner text MUST NEVER contain any unauthorized raw seller quote!
            // (The only authorized figure at Stage 7 is `escrowReceived` when `> 0n`.)
            const allowedNum = s >= 6 && sc.escrowReceived > 0n ? formatToken(sc.escrowReceived) : null;
            for (const qStr of quoteStrings) {
              if (qStr !== allowedNum) {
                expect(allText, `Owner leak of raw quote ${qStr} in scenario ${sc.id} stage ${s}`).not.toContain(qStr);
              }
            }
          } else {
            // seller_0 / seller_1 / seller_2
            const myIdx = role === "seller_0" ? 0 : role === "seller_1" ? 1 : 2;
            expect(vis.canSeeOwnerCaps).toBe(false);
            expect(vis.visibleEscrowReceived).toBeNull();
            expect(vis.visibleTripwireState).toBeNull();
            expect(vis.visibleWinnerIndex).toBeNull();
            for (const card of vis.sellers) {
              expect(card.highlightWinner).toBe(false);
              if (card.index === myIdx) {
                expect(card.visibleQuote).toBe(s >= 1 ? sc.disclosedQuotes[myIdx] : null);
                expect(card.visiblePayout).toBe(s >= 6 ? sc.sellerPayouts[myIdx] : null);
              } else {
                expect(card.visibleQuote).toBeNull();
                expect(card.visiblePayout).toBeNull();
                expect(card.showDelivered).toBeNull();
              }
            }
            // Rival quotes MUST NEVER appear in seller text (unless equal to this seller's own authorized payout in second-price)!
            const myAllowedPayout = s >= 6 && sc.sellerPayouts[myIdx] > 0n ? formatToken(sc.sellerPayouts[myIdx]) : null;
            const myOwnQuote = formatToken(sc.disclosedQuotes[myIdx]);
            for (let j = 0; j < 3; j++) {
              if (j === myIdx) continue;
              const rivalQ = quoteStrings[j]!;
              if (rivalQ !== myOwnQuote && rivalQ !== myAllowedPayout) {
                expect(allText, `Seller ${myIdx} leak of rival quote ${rivalQ} in scenario ${sc.id} stage ${s}`).not.toContain(rivalQ);
              }
            }
          }
        }
      }
    }
  });
});
