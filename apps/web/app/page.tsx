import Link from "next/link";
import { AllowanceSlip, ContractList, PAY_SNIPPET, WhoDecryptsTable } from "@/components/content";
import { Card, Eyebrow } from "@/components/ui";
import { formatToken } from "@/lib/format";
import { outcome } from "@/lib/leak-lab/rules";
import type { LabRun } from "@/lib/leak-lab/rules";
import { RECORDED_RUN } from "@/lib/leak-lab/recorded-run";

/** The recorded Leak Lab result, in one line, with its transactions one click away. */
function HeroProof({ run }: { run: LabRun }) {
  const o = outcome(run);
  return (
    <p className="mt-4 max-w-xl rounded-xl border border-line bg-card px-4 py-3 text-[14px] text-ink-2">
      Recorded on BSC testnet against this project&apos;s scripted seller bot, which quotes 90% of any budget it can read. Same 50.00 budget, same{" "}
      {formatToken(BigInt(run.item.listPrice))} item: the agent with a public allowance paid{" "}
      <strong className="tabular text-seal-ink">{formatToken(o.publicPaid)}</strong>, the Stipend agent paid{" "}
      <strong className="tabular text-moss">{formatToken(o.stipendPaid)}</strong>.{" "}
      <Link href="/leak-lab" className="underline decoration-seal/40 underline-offset-4 hover:decoration-seal">
        See the transactions
      </Link>
    </p>
  );
}

export default function Landing() {
  return (
    <>
      {/* Hero */}
      <section className="mx-auto grid max-w-6xl items-center gap-12 overflow-x-clip px-4 pb-16 pt-12 sm:px-6 md:pt-20 lg:grid-cols-[1.1fr_0.9fr]">
        <div>
          <Eyebrow>Zama FHE · BNB Smart Chain testnet</Eyebrow>
          <h1 className="mt-4 font-display text-[44px] leading-[1.02] font-medium tracking-tight text-ink sm:text-[60px]">
            Your agent&apos;s wallet is its negotiating hand. <span className="text-seal">Don&apos;t show it.</span>
          </h1>
          <p className="mt-6 max-w-xl text-[18px] leading-relaxed text-ink" data-testid="hero-sentence">
            When an AI agent&apos;s spending limit is a public allowance, every seller can read it and price up to it; Stipend keeps the limit{" "}
            <strong>encrypted on-chain</strong> and enforces it there, so the agent pays the list price.
          </p>
          {RECORDED_RUN && <HeroProof run={RECORDED_RUN} />}
          <div className="mt-8 flex flex-wrap items-center gap-3">
            <Link href="/procurement" className="inline-flex h-12 items-center rounded-full bg-seal px-6 text-[15px] font-medium text-white hover:bg-seal-2" data-testid="cta-procurement">
              Explore V4 Sealed Procurement
            </Link>
            <Link href="/leak-lab" className="inline-flex h-12 items-center rounded-full bg-ink px-6 text-[15px] font-medium text-paper hover:bg-ink-2" data-testid="cta-leak-lab">
              See the leak in the Leak Lab
            </Link>
            <Link href="/app" className="inline-flex h-12 items-center rounded-full border border-line-2 bg-card px-6 text-[15px] font-medium text-ink hover:border-ink">
              Open V3 Owner Console
            </Link>
          </div>
          <p className="mt-4 text-[13px] text-muted">
            Both V4 Procurement Evidence Replay and the Leak Lab work without a wallet. To run live on chain 97, bring any browser wallet
            with a little tBNB; test cUSDC comes from the built-in faucet.
          </p>
        </div>
        <AllowanceSlip />
      </section>

      {/* V4 Flagship: Confidential AI Procurement */}
      <section className="border-t border-line bg-paper-2/40">
        <div className="mx-auto grid max-w-6xl items-center gap-8 px-4 py-14 sm:px-6 lg:grid-cols-[1.2fr_0.8fr]">
          <div>
            <Eyebrow>New in Stipend V4 · Confidential AI Procurement</Eyebrow>
            <h2 className="mt-2 font-display text-3xl font-medium tracking-tight sm:text-4xl">
              Three encrypted quotes. One FHE winner. Budgets stay encrypted on chain.
            </h2>
            <p className="mt-3 max-w-2xl text-[15px] leading-relaxed text-ink-2">
              Tell your AI agent to buy the best market intelligence report within your private budget.{" "}
              <code className="font-mono text-[13px]">StipendRFQ</code> collects competing encrypted quotes from up to three approved
              suppliers, selects the lowest valid bid inside Zama FHE, enforces your encrypted Stipend caps and tripwire without reverting,
              and forwards payment confidentially to all quoting slots so outsiders cannot see who won.
            </p>
            <div className="mt-5 flex flex-wrap gap-3">
              <Link
                href="/procurement#sealed-auction"
                className="inline-flex h-10 items-center rounded-full bg-ink px-5 text-sm font-medium text-paper hover:bg-ink-2"
              >
                Step inside the Sealed Auction →
              </Link>
              <Link
                href="/procurement/seller"
                className="inline-flex h-10 items-center rounded-full border border-line-2 bg-card px-5 text-sm font-medium text-ink hover:border-ink"
              >
                Open Seller Portal
              </Link>
            </div>
          </div>
          <Card className="p-5 text-[13.5px] text-ink-2">
            <p className="font-mono text-[11px] uppercase tracking-[0.14em] text-moss">Verified on BSC Testnet · Dec 20, 2026</p>
            <ul className="mt-3 space-y-2">
              <li>
                <strong className="text-ink">29 live transactions</strong> across first-price, second-price, over-cap refusal, and tripwire lock.
              </li>
              <li>
                <strong className="text-ink">43 / 43 decryption checks</strong> matched; <strong className="text-seal-ink">6 / 6 unauthorized decryptions</strong> denied by Zama KMS.
              </li>
              <li>
                <strong className="text-ink">4.73M – 5.16M HCU</strong> per settlement (20M cap) and{" "}
                <strong className="text-ink">2.01M – 2.23M</strong> fork depth (5M depth cap).
              </li>
            </ul>
          </Card>
        </div>
      </section>

      {/* Problem */}
      <section className="border-y border-line bg-card/60">
        <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6">
          <Eyebrow>The problem</Eyebrow>
          <h2 className="mt-3 max-w-3xl font-display text-3xl font-medium tracking-tight sm:text-4xl">
            Today an agent&apos;s spending limit is either public or missing.
          </h2>
          <div className="mt-10 grid gap-6 md:grid-cols-2">
            <Card className="p-6">
              <p className="font-mono text-[12px] text-muted">ERC-20 approve(agent, 500 USDC)</p>
              <h3 className="mt-2 font-display text-2xl">A public allowance is a price ceiling.</h3>
              <p className="mt-3 text-[15px] leading-relaxed text-ink-2">
                Every seller can read <code className="font-mono text-[13px]">allowance()</code> and <code className="font-mono text-[13px]">balanceOf()</code>.
                The cap you set to protect yourself becomes the price you get quoted, and your spend per supplier is visible to competitors.
              </p>
              <pre className="mt-4 overflow-x-auto rounded-lg bg-night p-3 font-mono text-[12px] leading-relaxed text-night-text">
                <span className="text-night-comment">{"// the Leak Lab's seller bot, in full\n"}</span>
                {`ceiling = min(allowance(owner, agent), balanceOf(owner))
quote   = max(listPrice, ceiling * 0.9)`}
              </pre>
              <p className="mt-3 text-[14px]">
                <Link href="/leak-lab" className="text-seal-ink underline decoration-seal/40 underline-offset-4 hover:decoration-seal">
                  Watch it happen on testnet, next to a Stipend allowance →
                </Link>
              </p>
            </Card>
            <Card className="p-6">
              <p className="font-mono text-[12px] text-muted">cUSDCMock.setOperator(agent, until)</p>
              <h3 className="mt-2 font-display text-2xl">Confidential tokens hide amounts, but operators are all-or-nothing.</h3>
              <p className="mt-3 text-[15px] leading-relaxed text-ink-2">
                On the ERC-7984 token deployed on BSC testnet, an operator may move <em>any</em> amount until its expiry. Hand that to an agent
                and one leaked key or prompt injection can drain the wallet. Newer releases of the reference implementation add one lifetime cap on an operator; there is
                still no per-payment cap, budget per period, merchant list or rate limit.
              </p>
            </Card>
          </div>
        </div>
      </section>

      {/* How it works */}
      <section id="how" className="mx-auto max-w-6xl px-4 py-20 sm:px-6">
        <Eyebrow>How Stipend works</Eyebrow>
        <h2 className="mt-3 max-w-3xl font-display text-3xl font-medium tracking-tight sm:text-4xl">A policy contract between your wallet and your agent.</h2>
        <ol className="mt-10 grid gap-5 md:grid-cols-2 lg:grid-cols-4">
          {[
            ["Authorize, briefly", "You make Stipend an operator of your cUSDC for a few days. Funds stay in your wallet: Stipend is non-custodial."],
            ["Set encrypted caps", "Your browser encrypts a per-payment cap and a budget per period under one proof. One transaction creates the allowance."],
            ["The agent pays", "On an HTTP 402 invoice the agent encrypts the price and calls pay(). The contract compares ciphertexts: over a cap, it moves 0. No revert, so success and refusal look the same on chain."],
            ["Each side decrypts its part", "The merchant decrypts what it received and delivers. You decrypt caps and spending whenever you want. The agent never can decrypt its caps."],
          ].map(([t, d], i) => (
            <li key={t} className="relative rounded-[var(--radius-card)] border border-line bg-card p-5">
              <span className="font-display text-5xl text-seal/25">{i + 1}</span>
              <h3 className="mt-1 text-[17px] font-semibold text-ink">{t}</h3>
              <p className="mt-2 text-[14px] leading-relaxed text-ink-2">{d}</p>
            </li>
          ))}
        </ol>
        <div className="mt-8 grid gap-6 lg:grid-cols-[1fr_0.8fr]">
          <pre className="hatch self-start overflow-x-auto rounded-[var(--radius-card)] bg-night py-5 pl-5 pr-6 font-mono text-[12px] leading-relaxed text-night-text">
            <span className="text-night-comment">{"// inside Stipend.pay(): no branch on encrypted values\n"}</span>
            {PAY_SNIPPET}
          </pre>
          <div className="rounded-[var(--radius-card)] border border-line bg-card p-5 text-[14px] leading-relaxed text-ink-2">
            <p className="font-semibold text-ink">Also enforced, in public:</p>
            <ul className="mt-2 list-disc space-y-1 pl-5">
              <li>a maximum number of payment attempts per period (refused attempts count),</li>
              <li>an optional merchant allowlist,</li>
              <li>expiry, pause and irreversible revoke,</li>
              <li>single use of each invoice per allowance and merchant,</li>
              <li>up to three viewers (auditors) who can decrypt caps and spending.</li>
            </ul>
          </div>
        </div>
      </section>

      {/* Confidentiality */}
      <section className="border-y border-line bg-card/60">
        <div className="mx-auto max-w-6xl px-4 py-20 sm:px-6">
          <Eyebrow>Confidentiality, honestly</Eyebrow>
          <h2 className="mt-3 max-w-3xl font-display text-3xl font-medium tracking-tight sm:text-4xl">Who can decrypt what.</h2>
          <p className="mt-4 max-w-3xl text-[15px] leading-relaxed text-ink-2">
            Every encrypted value is a handle on chain; Zama&apos;s access-control list decides who may decrypt it. This is the full table, limits
            included.
          </p>
          <div className="mt-8">
            <WhoDecryptsTable />
          </div>
          <div className="mt-8 grid gap-5 md:grid-cols-3">
            <Card className="p-5">
              <h3 className="font-semibold text-ink">The agent can probe, slowly</h3>
              <p className="mt-2 text-[14px] leading-relaxed text-ink-2">
                The agent cannot decrypt its caps, but every receipt it decrypts is the amount or 0, so each payment answers one comparison. A
                binary search needs about log₂(range) attempts. <code className="font-mono text-[12px]">maxPaymentsPerPeriod</code> limits the
                rate, not the total, and every successful probe moves real funds. Keep the allowlist on and the count low, or turn on the{" "}
                <strong>tripwire</strong>: the first refusal in a period locks the rest of it under FHE, so a search gets one refusal per period
                and needs about log<sub>rate+1</sub>(range) periods instead of a few, and the owner gets an encrypted alarm. It slows
                probing; it does not prevent it.{" "}
                <a href="/leak-lab#probe-lab" className="text-seal-ink underline decoration-seal/40 underline-offset-4">
                  Probe Lab
                </a>
              </p>
            </Card>
            <Card className="p-5">
              <h3 className="font-semibold text-ink">What stays public</h3>
              <p className="mt-2 text-[14px] leading-relaxed text-ink-2">
                Owner, agent and merchant addresses, timing, the number of payments, invoice ids, and which allowance paid which merchant. A
                refused payment and an accepted one look the same on chain.
              </p>
            </Card>
            <Card className="p-5">
              <h3 className="font-semibold text-ink">What you trust</h3>
              <p className="mt-2 text-[14px] leading-relaxed text-ink-2">
                Zama&apos;s coprocessors, KMS and relayer for confidentiality and correct decryption; the token for its own handles. Stipend is
                an operator of your whole balance until the expiry you choose, so keep it short and use a dedicated spending wallet.
              </p>
            </Card>
          </div>
          <p className="mt-6 text-[14px]">
            <Link href="/docs#threat-model" className="text-seal-ink underline decoration-seal/40 underline-offset-4 hover:decoration-seal">
              Full threat model and limitations →
            </Link>
          </p>
        </div>
      </section>

      {/* Contracts + CTA */}
      <section className="mx-auto grid max-w-6xl gap-10 px-4 pb-6 pt-20 sm:px-6 lg:grid-cols-2">
        <div>
          <Eyebrow>Deployed on chain 97</Eyebrow>
          <h2 className="mt-3 font-display text-3xl font-medium tracking-tight">Contracts</h2>
          <div className="mt-6">
            <ContractList />
          </div>
        </div>
        <div className="flex flex-col justify-center rounded-[var(--radius-card)] bg-ink p-8 text-paper">
          <h2 className="font-display text-3xl font-medium">Try it with your own wallet.</h2>
          <ol className="mt-5 space-y-2 text-[15px] text-night-text">
            <li>1. Claim 100 test cUSDC (one transaction).</li>
            <li>2. Authorize Stipend for a few days (one transaction).</li>
            <li>3. Create an allowance for a demo agent (one transaction, caps encrypted in your browser).</li>
            <li>4. Watch the agent buy from a demo merchant, then decrypt what it spent.</li>
          </ol>
          <div className="mt-7 flex flex-wrap gap-3">
            <Link href="/app" className="inline-flex h-11 items-center rounded-full bg-seal px-5 text-sm font-medium text-white hover:bg-seal-2">
              Open the owner console
            </Link>
            <Link href="/docs" className="inline-flex h-11 items-center rounded-full border border-night-line px-5 text-sm font-medium text-paper hover:border-paper">
              Read the docs
            </Link>
          </div>
        </div>
      </section>
    </>
  );
}
