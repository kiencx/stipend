import type { Metadata } from "next";
import { MerchantView } from "@/components/merchant/merchant-view";
import { Eyebrow } from "@/components/ui";

export const metadata: Metadata = { title: "Merchant view" };

export default function MerchantPage() {
  return (
    <div className="mx-auto max-w-6xl px-4 py-10 sm:px-6">
      <Eyebrow>Demo merchant · x402-style API</Eyebrow>
      <h1 className="mt-2 font-display text-4xl font-medium tracking-tight">The seller sees what it was paid, not your budget.</h1>
      <p className="mt-3 max-w-2xl text-[15px] text-ink-2">
        The demo merchant sells two data endpoints for encrypted Stipend payments. It can decrypt each amount it received, so it knows whether to
        deliver, but it cannot decrypt the buyer&apos;s caps, budget or spending elsewhere. Like any seller it could still probe the caps by
        raising its quotes until payments come back as 0, which is why allowances limit the number of payments per period.
      </p>
      <div className="mt-8">
        <MerchantView />
      </div>
    </div>
  );
}
