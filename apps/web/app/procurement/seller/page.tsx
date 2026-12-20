import type { Metadata } from "next";
import { FheWarmUp } from "@/components/fhe-status";
import { SellerProcurementPortal } from "@/components/procurement/seller-portal";

export const metadata: Metadata = {
  title: "Seller Portal · Confidential Procurement",
  description:
    "Stipend V4 supplier workflow: encrypt competing quotes locally under Zama FHE, verify your own confidential payout, and deliver only when payment > 0.",
};

export default function SellerProcurementPage() {
  return (
    <>
      <FheWarmUp />
      <SellerProcurementPortal />
    </>
  );
}
