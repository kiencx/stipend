import type { Metadata } from "next";
import { FheWarmUp } from "@/components/fhe-status";
import { GuestAuction } from "@/components/procurement/guest-auction";

export const metadata: Metadata = {
  title: "Bid in a sealed auction",
  description:
    "Take a seller's seat in a real sealed-bid auction on BNB Smart Chain testnet. Your price is encrypted in your browser with Zama FHE; no wallet needed.",
};

export default function TryPage() {
  return (
    <>
      <FheWarmUp />
      <GuestAuction />
    </>
  );
}
