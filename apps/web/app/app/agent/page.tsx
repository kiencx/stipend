import type { Metadata } from "next";
import { AgentConsole } from "@/components/agent/agent-console";
import { FheWarmUp } from "@/components/fhe-status";
import { Eyebrow } from "@/components/ui";

export const metadata: Metadata = { title: "Demo agent" };

export default function AgentPage() {
  return (
    <div className="mx-auto max-w-6xl px-4 py-10 sm:px-6">
      <FheWarmUp />
      <Eyebrow>Demo agent · runs in your browser</Eyebrow>
      <h1 className="mt-2 font-display text-4xl font-medium tracking-tight">Watch an agent pay without seeing its budget.</h1>
      <p className="mt-3 max-w-2xl text-[15px] text-ink-2">
        A throwaway agent buys data from the demo merchant through Stipend. Every step is logged: the 402 invoice, encryption, the transaction,
        the merchant&apos;s verification and the delivery or refusal.
      </p>
      <div className="mt-8">
        <AgentConsole />
      </div>
    </div>
  );
}
