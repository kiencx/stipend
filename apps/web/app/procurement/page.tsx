import type { Metadata } from "next";
import { FheWarmUp } from "@/components/fhe-status";
import { BuyerProcurementDashboard } from "@/components/procurement/buyer-dashboard";
import { LiveRunPanel } from "@/components/procurement/live-run-panel";
import { SealedAuctionViz } from "@/components/procurement/sealed-auction-viz";

export const metadata: Metadata = {
  title: "Confidential Procurement",
  description:
    "Confidential AI procurement with Stipend: collect encrypted quotes from approved suppliers, settle via Zama FHE, and pay within an encrypted Stipend allowance.",
};

export default function ProcurementPage() {
  return (
    <>
      <FheWarmUp />
      <BuyerProcurementDashboard
        visualizationSlot={
          <>
            <LiveRunPanel />
            <div className="mt-6">
              <SealedAuctionViz />
            </div>
          </>
        }
      />
    </>
  );
}
