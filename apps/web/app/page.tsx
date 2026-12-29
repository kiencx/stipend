import Link from "next/link";
import type { ReactNode } from "react";
import { AuctionSlip, ContractList, SealedPurchaseTable } from "@/components/content";
import { AgentRun } from "@/components/procurement/agent-run";
import { Card, Eyebrow, ExternalLink } from "@/components/ui";
import { REPO_URL } from "@/lib/config";
import { formatToken } from "@/lib/format";
import { AGENT_RUN, AGENT_STEPS } from "@/lib/rfq/agent-run";
import { outcome } from "@/lib/leak-lab/rules";
import { RECORDED_RUN } from "@/lib/leak-lab/recorded-run";

const PRIMARY = "inline-flex h-12 items-center rounded-full bg-seal px-6 text-[15px] font-medium text-white hover:bg-seal-2";
const SECONDARY = "inline-flex h-12 items-center rounded-full border border-line-2 bg-card px-6 text-[15px] font-medium text-ink hover:border-ink";
const TEXT_LINK = "underline decoration-seal/40 underline-offset-4 hover:decoration-seal";

const STEPS: readonly (readonly [string, string])[] = [
  ["The owner sets limits", "A cap per payment and a budget per period, encrypted in the browser. The agent can spend within them but cannot read them."],
  ["Suppliers bid in private", "The agent invites two or three approved suppliers. Each encrypts its own price before it reaches the chain."],
  ["The contract picks and pays", "One transaction finds the lowest bid, checks it against the limits and pays, all on ciphertext. Over the limit, it pays zero."],
  ["Each side opens its own", "A supplier decrypts its payout: the price if it won, zero if not. It delivers only when it was paid."],
];

function H2({ children }: { children: ReactNode }) {
  return <h2 className="max-w-3xl text-balance font-display text-3xl font-medium tracking-tight sm:text-4xl">{children}</h2>;
}

export default function Landing() {
  const leak = RECORDED_RUN ? outcome(RECORDED_RUN) : null;
  return (
    <>
      <section className="mx-auto grid max-w-6xl items-center gap-12 overflow-x-clip px-4 pb-16 pt-12 sm:px-6 md:pt-20 lg:grid-cols-[1.1fr_0.9fr]">
        <div>
          <Eyebrow>Zama FHE · BNB Smart Chain testnet</Eyebrow>
          <h1 className="mt-4 text-balance font-display text-[44px] font-medium leading-[1.02] tracking-tight text-ink sm:text-[60px]">
            Sealed bids for AI agents. <span className="text-seal">No supplier sees the budget.</span>
          </h1>
          <p className="mt-6 max-w-xl text-[18px] leading-relaxed text-ink" data-testid="hero-sentence">
            Your agent asks competing suppliers for a price. Stipend picks the lowest bid and pays it within your limits,{" "}
            <strong>while the bids and the limits stay encrypted on chain</strong>.
          </p>
          {RECORDED_RUN && leak && (
            <p className="mt-5 max-w-xl border-l-2 border-seal pl-4 text-[16px] leading-relaxed text-ink-2" data-testid="hero-proof">
              Our scripted seller bot charged <strong className="tabular text-seal-ink">{formatToken(leak.publicPaid)}</strong> for a{" "}
              {formatToken(BigInt(RECORDED_RUN.item.listPrice))} item when it could read the budget, and{" "}
              <strong className="tabular text-moss">{formatToken(leak.stipendPaid)}</strong> when it could not.
            </p>
          )}
          <div className="mt-8 flex flex-wrap items-center gap-3">
            <Link href="/try" className={PRIMARY} data-testid="cta-try">
              Bid in a live auction
            </Link>
            <Link href="/procurement" className={SECONDARY} data-testid="cta-procurement">
              Watch a live purchase
            </Link>
          </div>
          <p className="mt-4 text-[14px] text-muted">Both run on the real testnet contracts, with a scripted buyer. No wallet needed.{" "}
            <a href="#claude" className={TEXT_LINK} data-testid="cta-claude">
              See Claude as the buyer
            </a>
          </p>
        </div>
        <AuctionSlip />
      </section>

      <section id="how" className="border-y border-line bg-card/60">
        <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6">
          <H2>How a sealed purchase works</H2>
          <ol className="mt-10 grid gap-x-8 gap-y-10 sm:grid-cols-2 lg:grid-cols-4">
            {STEPS.map(([title, body], i) => (
              <li key={title} className="border-t-2 border-ink pt-4">
                <h3 className="text-[17px] font-semibold text-ink">
                  <span className="mr-2 font-display text-seal">{i + 1}</span>
                  {title}
                </h3>
                <p className="mt-2 text-[15px] leading-relaxed text-ink-2">{body}</p>
              </li>
            ))}
          </ol>
        </div>
      </section>

      <section id="claude" className="mx-auto max-w-6xl scroll-mt-20 px-4 pt-16 sm:px-6">
        <H2>Claude bought a report without seeing a single price</H2>
        <p className="mt-4 max-w-3xl text-[16px] leading-relaxed text-ink-2">
          On 20 December 2026 we gave {AGENT_RUN.model} one order and only the Stipend MCP tools. It ran auction #{AGENT_RUN.rfqId} on BNB Smart
          Chain testnet in about two minutes, without ever holding a key. These are its {AGENT_STEPS.length} calls.
        </p>
        <div className="mt-8">
          <AgentRun />
        </div>
      </section>

      <section className="mx-auto max-w-6xl px-4 py-16 sm:px-6">
        <H2>Who can decrypt what</H2>
        <p className="mt-4 max-w-3xl text-[15px] leading-relaxed text-ink-2">
          Zama&apos;s access-control list on chain decides who may open each value. Suppliers can still draw conclusions from their own payout, and
          everyone sees who took part;{" "}
          <Link href="/docs#v4-procurement" className={TEXT_LINK}>
            these limits are listed in the docs
          </Link>
          .
        </p>
        <div className="mt-8">
          <SealedPurchaseTable />
        </div>
      </section>

      {RECORDED_RUN && leak && (
        <section className="border-y border-line bg-paper-2/40">
          <div className="mx-auto grid max-w-6xl items-center gap-10 px-4 py-16 sm:px-6 lg:grid-cols-[1.1fr_0.9fr]">
            <div>
              <H2>A budget sellers can read becomes the price</H2>
              <p className="mt-4 max-w-xl text-[16px] leading-relaxed text-ink-2">
                An ordinary token allowance is public. In the Leak Lab, a scripted seller bot reads it and quotes 90% of whatever it finds. The
                agent and the item are the same; only the allowance is encrypted.
              </p>
              <Link href="/leak-lab" className={`mt-6 ${SECONDARY}`} data-testid="cta-leak-lab">
                Try it with your own budget
              </Link>
            </div>
            <dl className="grid grid-cols-2 gap-4">
              {(
                [
                  ["Public allowance", leak.publicPaid, "text-seal-ink"],
                  ["Stipend allowance", leak.stipendPaid, "text-moss"],
                ] as const
              ).map(([label, paid, tone]) => (
                <Card key={label} className="p-6">
                  <dt className="text-[14px] text-ink-2">{label}</dt>
                  <dd className={`tabular mt-2 font-display text-5xl ${tone}`}>{formatToken(paid)}</dd>
                  <dd className="mt-2 text-[13px] text-muted">paid for a {formatToken(BigInt(RECORDED_RUN!.item.listPrice))} item</dd>
                </Card>
              ))}
            </dl>
          </div>
        </section>
      )}

      <section className="mx-auto grid max-w-6xl gap-10 px-4 pb-6 pt-16 sm:px-6 lg:grid-cols-2">
        <div>
          <H2>Checked on chain</H2>
          <ul className="mt-6 divide-y divide-line border-y border-line text-[15px] leading-relaxed text-ink-2">
            <li className="py-4">
              <strong className="text-ink">43 of 43</strong> permitted decryptions matched, and <strong className="text-ink">6 of 6</strong> attempts by the
              wrong party were refused, because the on-chain access list did not allow them.
            </li>
            <li className="py-4">
              Settling takes the same amount of encrypted computation whether the winner is paid, the price is over the limit or the budget is locked.
            </li>
          </ul>
          <p className="mt-5 text-[14px]">
            <ExternalLink href={`${REPO_URL}/blob/main/docs/v4/EVIDENCE-AND-BENCHMARKS.md`}>Transactions and measurements</ExternalLink>
          </p>
          <h3 className="mt-10 font-display text-2xl font-medium">Use it with your own wallet</h3>
          <p className="mt-2 max-w-xl text-[15px] leading-relaxed text-ink-2">
            The encrypted allowance also works on its own, for agents that pay fixed prices over HTTP 402.
          </p>
          <div className="mt-4 flex flex-wrap gap-x-6 gap-y-2 text-[15px]">
            <Link href="/app" className={TEXT_LINK}>
              Owner console
            </Link>
            <Link href="/procurement/seller" className={TEXT_LINK}>
              Seller portal
            </Link>
            <Link href="/docs#integrate" className={TEXT_LINK}>
              Integrate the SDK
            </Link>
          </div>
        </div>
        <div>
          <H2>Contracts</H2>
          <div className="mt-6">
            <ContractList />
          </div>
        </div>
      </section>
    </>
  );
}
