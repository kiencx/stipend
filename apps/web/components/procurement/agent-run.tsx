import { REPO_URL, txUrl } from "@/lib/config";
import { formatToken } from "@/lib/format";
import { AGENT_RUN, AGENT_STEPS, sinceStart } from "@/lib/rfq/agent-run";
import { ExternalLink } from "../ui";

/** A recorded purchase by an AI model, call by call, and what it could not read. No data is fetched. */
export function AgentRun() {
  return (
    <div className="grid gap-10 lg:grid-cols-[1.35fr_0.65fr]" data-testid="agent-run">
      <ol className="divide-y divide-line border-y border-line">
        {AGENT_STEPS.map((s) => (
          <li key={s.at} className="grid grid-cols-[3rem_1fr] gap-x-3 py-4" data-testid="agent-step">
            <span className="tabular pt-0.5 font-mono text-[13px] text-muted">{sinceStart(s.at)}</span>
            <div className="min-w-0">
              <h3 className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-[16px] font-semibold text-ink">
                {s.title}
                <code className="font-mono text-[12px] font-normal text-muted">{s.tool}</code>
              </h3>
              <p className="mt-1 text-[15px] leading-relaxed text-ink-2">
                {s.body}
                {s.txs.map((tx, i) => (
                  <span key={tx}>
                    {" "}
                    <ExternalLink href={txUrl(tx)}>{s.txs.length > 1 ? `Bid ${i + 1}` : "Transaction"}</ExternalLink>
                  </span>
                ))}
              </p>
            </div>
          </li>
        ))}
      </ol>

      <div className="self-start rounded-[var(--radius-card)] border border-line bg-card p-6">
        <h3 className="text-[17px] font-semibold text-ink">What Claude could not read</h3>
        <dl className="mt-3 divide-y divide-line text-[15px]">
          {(
            [
              ["Spending limits", "encrypted"],
              ["The three bids", "encrypted"],
              ["Price paid", "encrypted"],
            ] as const
          ).map(([label, value]) => (
            <div key={label} className="flex items-baseline justify-between gap-4 py-2.5">
              <dt className="text-ink-2">{label}</dt>
              <dd className="font-mono text-[13px] text-seal-ink">{value}</dd>
            </div>
          ))}
        </dl>
        <p className="mt-4 border-t border-line pt-4 text-[15px] leading-relaxed text-ink-2">
          Afterwards the owner and the winner each decrypted the price: <strong className="tabular text-ink">{formatToken(AGENT_RUN.paid)}</strong>.
        </p>
        <p className="mt-4 text-[13px] leading-relaxed text-muted">
          We wrote the order, limited it to one purchase and ran the three suppliers.{" "}
          <ExternalLink href={`${REPO_URL}/blob/main/${AGENT_RUN.record}`}>Full record</ExternalLink>
        </p>
      </div>
    </div>
  );
}
