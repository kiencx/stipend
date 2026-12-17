import type { Metadata } from "next";
import { OwnerConsole } from "@/components/console/owner-console";
import { FheWarmUp } from "@/components/fhe-status";
import { Eyebrow } from "@/components/ui";

export const metadata: Metadata = { title: "Owner console" };

export default function ConsolePage() {
  return (
    <div className="mx-auto max-w-6xl px-4 py-10 sm:px-6">
      <FheWarmUp />
      <Eyebrow>Owner console · chain 97</Eyebrow>
      <h1 className="mt-2 font-display text-4xl font-medium tracking-tight">Give an agent a budget it cannot read.</h1>
      <p className="mt-3 max-w-2xl text-[15px] text-ink-2">
        Set encrypted caps, watch spending, and stay in control: pause, change caps, add an auditor or revoke at any time.
      </p>
      <div className="mt-8">
        <OwnerConsole />
      </div>
    </div>
  );
}
