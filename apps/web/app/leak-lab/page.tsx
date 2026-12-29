import type { Metadata } from "next";
import { BudgetTry } from "@/components/leak-lab/budget-try";
import { LeakLab } from "@/components/leak-lab/leak-lab";
import { ProbeLab } from "@/components/leak-lab/probe-lab";
import { Eyebrow } from "@/components/ui";
import { RECORDED_RUN } from "@/lib/leak-lab/recorded-run";

export const metadata: Metadata = {
  title: "Leak Lab",
  description: "The same purchase twice on BNB Smart Chain testnet: a seller bot reads a public allowance and quotes near the ceiling; it cannot read a Stipend allowance and quotes the list price.",
};

export default function LeakLabPage() {
  return (
    <div className="mx-auto max-w-6xl px-4 py-10 sm:px-6">
      <Eyebrow>Leak Lab · same purchase, twice, on chain 97</Eyebrow>
      <h1 className="mt-2 max-w-4xl font-display text-4xl font-medium tracking-tight sm:text-5xl">
        A seller that can read your agent&apos;s budget charges up to it.
      </h1>
      <p className="mt-4 max-w-3xl text-[16px] leading-relaxed text-ink-2">
        An owner gives its agent a 50.00 budget, once as a public ERC-20 allowance and once as a Stipend allowance with encrypted caps. The same
        seller bot reads each from the chain and quotes for the same 4.00 item. The agent pays any quote within its budget.
      </p>
      <div className="mt-8">
        <BudgetTry />
      </div>
      <h2 className="mt-12 font-display text-2xl font-medium tracking-tight">The same thing, bought twice on chain</h2>
      <div className="mt-5">
        <LeakLab recorded={RECORDED_RUN} />
      </div>
      <div className="mt-16 border-t border-line pt-12">
        <ProbeLab />
      </div>
    </div>
  );
}
