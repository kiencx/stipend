"use client";
// Leak Lab (S-05): the same negotiation run twice on chain 97. Left, the agent's budget is a public ERC-20 allowance;
// right, it is a Stipend allowance with encrypted caps. The same deterministic seller bot reads each from the chain and
// quotes. Default view: a run recorded with the live code (every transaction linked). With a wallet: run it live.
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { parseEther } from "viem";
import type { WalletClient } from "viem";
import { useConnection, useWalletClient } from "wagmi";
import { publicClient } from "@/lib/chain";
import { CHAIN_ID } from "@/lib/config";
import { startWarmUp } from "@/lib/fhe-runtime";
import { apiErrorMessage } from "@/lib/http";
import { errorMessage, formatMs, formatToken, currentPeriodPhrase, shortHex } from "@/lib/format";
import { LAB_FUNDING, STEP_PLAN, loadPending, runLive, sweepPending } from "@/lib/leak-lab/live-run";
import type { LiveStep } from "@/lib/leak-lab/live-run";
import { BOT_RULE, ITEM, outcome } from "@/lib/leak-lab/rules";
import type { BotResponse, LabRun, PublicRead, Side, StipendRead } from "@/lib/leak-lab/rules";
import { trackedWallet } from "@/lib/owner-session";
import { StatusDot, useMounted } from "../client-ui";
import { ConnectButton } from "../connect-button";
import { useFheState } from "../fhe-status";
import { AddressLink, Badge, Button, Card, SealGlyph, TxLink, cx } from "../ui";

interface View {
  steps: Map<string, LiveStep>;
  /** The step revealed last (replay) or running (live): highlighted and kept in view. */
  latest?: string | undefined;
  publicBot?: BotResponse<PublicRead> | undefined;
  stipendBot?: BotResponse<StipendRead> | undefined;
  run?: LabRun | undefined;
}

/** In the recording, "your wallet" was the project's own test wallet. */
const RECORDED_LABELS: Record<string, string> = {
  fund: "The project's test wallet funded a throwaway owner (gas only)",
  sweep: "Leftover gas went back to the project's test wallet",
};

function viewOfRun(run: LabRun, upTo = Infinity): View {
  const steps = new Map<string, LiveStep>();
  run.steps.slice(0, upTo).forEach((s) => steps.set(s.id, { ...s, label: RECORDED_LABELS[s.id] ?? s.label, status: "done" }));
  return {
    steps,
    latest: upTo > 0 && upTo < Infinity ? run.steps[Math.min(upTo, run.steps.length) - 1]?.id : undefined,
    publicBot: steps.has("public-read") ? run.public.bot : undefined,
    stipendBot: steps.has("stipend-read") ? run.stipend.bot : undefined,
    run: upTo >= run.steps.length ? run : undefined,
  };
}

const tok = (v: string | bigint) => formatToken(BigInt(v));
/** The Zama SDK's refusal ends with "!": shown as a plain sentence. */
const tidy = (m: string) => m.replace(/\s*!+\s*$/, ".");

/** Every step of a run, waiting: what the columns show before a live run starts and the instant it starts. */
function waitingView(): View {
  return { steps: new Map(STEP_PLAN.map((p) => [p.id, { id: p.id, side: p.side, label: p.label, status: "pending" as const }])) };
}

/** A step row's dot: only a finished step gets a check mark. */
const dotStatus = (s: LiveStep) => (s.status === "running" ? "running" : s.status === "failed" ? "failed" : s.status === "pending" ? "pending" : "done");

function reducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;
}

export function LeakLab({ recorded }: { recorded: LabRun | null }) {
  const mounted = useMounted();
  const [mode, setMode] = useState<"recorded" | "live">("recorded");
  const [replayAt, setReplayAt] = useState<number | undefined>();
  const [live, setLive] = useState<View | undefined>();
  const replaying = replayAt !== undefined;
  const columnsRef = useRef<HTMLDivElement>(null);

  // Replay: reveal the recorded steps one by one, each for a fraction of its real duration (0.5–1.6 s).
  useEffect(() => {
    if (replayAt === undefined || !recorded) return;
    const ms = Math.min(1600, Math.max(500, (recorded.steps[replayAt]?.ms ?? 1000) / 5));
    const t = setTimeout(() => setReplayAt((i) => (i === undefined || i + 1 > recorded.steps.length ? undefined : i + 1)), ms);
    return () => clearTimeout(t);
  }, [replayAt, recorded]);

  // Keep the step that just appeared on screen (the replay and the live run reveal steps below the fold).
  const latest = mode === "live" ? live?.latest : replaying && recorded ? viewOfRun(recorded, replayAt).latest : undefined;
  useEffect(() => {
    if (!latest) return;
    const el = columnsRef.current?.querySelector<HTMLElement>(`[data-step-id="${latest}"]`);
    if (!el) return;
    const r = el.getBoundingClientRect();
    if (r.top >= 80 && r.bottom <= window.innerHeight - 16) return;
    el.scrollIntoView({ block: "center", behavior: reducedMotion() ? "auto" : "smooth" });
  }, [latest]);

  const startReplay = () => {
    setReplayAt(0);
    columnsRef.current?.scrollIntoView({ block: "start", behavior: reducedMotion() ? "auto" : "smooth" });
  };

  const view: View | undefined =
    mode === "live" ? (live ?? waitingView()) : recorded ? viewOfRun(recorded, replayAt ?? Infinity) : undefined;
  const result = mode === "live" ? live?.run : recorded;
  const replayStep = replaying && recorded ? Math.min(replayAt, recorded.steps.length) : undefined;

  return (
    <div className="space-y-8">
      {result && (
        <ResultBanner
          run={result}
          shown={mode === "recorded" && replaying && view ? view.steps : undefined}
          label={
            mode === "live"
              ? "Live run, just now"
              : replayStep !== undefined && recorded
                ? `Replaying the recorded run · step ${replayStep} of ${recorded.steps.length}`
                : `Recorded run · ${new Date(result.startedAt).toISOString().slice(0, 16).replace("T", " ")} UTC`
          }
        />
      )}

      <div className="flex flex-wrap items-center gap-3" role="tablist" aria-label="Run mode">
        <Button role="tab" aria-selected={mode === "recorded"} variant={mode === "recorded" ? "ink" : "outline"} size="sm" onClick={() => setMode("recorded")}>
          Recorded run (no wallet)
        </Button>
        <Button role="tab" aria-selected={mode === "live"} variant={mode === "live" ? "ink" : "outline"} size="sm" onClick={() => setMode("live")}>
          Run it live with your wallet
        </Button>
        {mode === "recorded" && recorded && (
          <Button variant="quiet" onClick={() => (replaying ? setReplayAt(undefined) : startReplay())} data-testid="replay">
            {replaying ? "Show the whole run" : "Replay step by step (≈15 s)"}
          </Button>
        )}
      </div>

      {mode === "recorded" &&
        (recorded ? (
          <p className="max-w-3xl text-[14px] text-ink-2" data-testid="recorded-label">
            <Badge tone="brass">recorded</Badge> This run was made on BNB Smart Chain testnet by the same code as the live mode, on{" "}
            {new Date(recorded.startedAt).toUTCString().replace(" GMT", " UTC")}, and took {formatMs(recorded.totalMs)}. Every transaction
            links to BscScan; the seller bot&apos;s reads can be repeated now with the button at the bottom.
          </p>
        ) : (
          <p className="text-[14px] text-muted">No recorded run in this build yet. Use the live mode.</p>
        ))}

      {mode === "live" && mounted && <LivePanel onView={setLive} view={live} />}

      <div ref={columnsRef}>
        {view && <Columns view={view} />}
      </div>

      {mode === "recorded" && recorded && <AskTheBotNow run={recorded} />}

      <HonestNotes />
    </div>
  );
}

// ---- result --------------------------------------------------------------------------------------------------------

/** The two prices paid. During a replay (`shown`), each figure appears when its payment step is revealed. */
function ResultBanner({ run, label, shown }: { run: LabRun; label: string; shown?: Map<string, LiveStep> | undefined }) {
  const o = outcome(run);
  const publicShown = !shown || shown.has("public-pay");
  const stipendShown = !shown || shown.has("stipend-settle");
  return (
    <Card className="overflow-hidden" data-testid="lab-result">
      <div className="grid md:grid-cols-2">
        <div className="border-b border-line p-6 md:border-b-0 md:border-r">
          <p className="font-mono text-[11px] uppercase tracking-[0.16em] text-muted">Public allowance</p>
          <p className={cx("mt-2 font-display text-5xl tabular text-seal-ink", publicShown && shown && "lab-reveal")} data-testid="public-paid">
            {publicShown ? tok(o.publicPaid) : <span className="text-line-2">…</span>}
          </p>
          <p className="mt-1 text-[14px] text-ink-2">
            paid for a {tok(run.item.listPrice)} item: <strong>{o.multiple.toFixed(2)}× the list price</strong>, 90% of the ceiling the seller read
          </p>
        </div>
        <div className="p-6">
          <p className="font-mono text-[11px] uppercase tracking-[0.16em] text-muted">Stipend (encrypted allowance)</p>
          <p className={cx("mt-2 font-display text-5xl tabular text-moss", stipendShown && shown && "lab-reveal")} data-testid="stipend-paid">
            {stipendShown ? tok(o.stipendPaid) : <span className="text-line-2">…</span>}
          </p>
          <p className="mt-1 text-[14px] text-ink-2">paid: the list price. The seller could not read the ceiling, so it had nothing to price against.</p>
        </div>
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line bg-paper-2/60 px-6 py-3 text-[13px]">
        <span>
          Same item, same {tok(run.budget.ceiling)} budget, same seller bot. The public agent overpaid <strong className="tabular">{tok(o.overpaid)}</strong>.
        </span>
        <span className="text-muted" data-testid="lab-result-label">
          {label}
        </span>
      </div>
    </Card>
  );
}

// ---- the two columns -----------------------------------------------------------------------------------------------

function Columns({ view }: { view: View }) {
  const fund = view.steps.get("fund");
  const sweep = view.steps.get("sweep");
  return (
    <div className="space-y-4">
      {fund && <StepLine step={fund} latest={view.latest === "fund"} />}
      <div className="grid gap-6 lg:grid-cols-2">
        <Column side="public" view={view} />
        <Column side="stipend" view={view} />
      </div>
      {sweep && <StepLine step={sweep} latest={view.latest === "sweep"} />}
    </div>
  );
}

function StepLine({ step, latest }: { step: LiveStep; latest: boolean }) {
  return (
    <div
      className={cx("flex flex-wrap items-center gap-3 rounded-xl border border-line bg-card px-4 py-2 text-[13px]", latest && "lab-reveal")}
      data-testid={`line-${step.id}`}
      data-step-id={step.id}
      data-status={step.status}
    >
      <StatusDot status={dotStatus(step)} />
      <span className={step.status === "pending" ? "text-muted" : "text-ink-2"}>{step.label}</span>
      {step.status === "pending" && <span className="text-[12px] text-muted">waiting</span>}
      {step.txHash && <TxLink hash={step.txHash} />}
      {step.ms !== undefined && <span className="ml-auto font-mono text-[12px] text-muted">{formatMs(step.ms)}</span>}
    </div>
  );
}

function Column({ side, view }: { side: Side; view: View }) {
  const setup = STEP_PLAN.filter((p) => p.side === side && !p.id.includes("-")).map((p) => view.steps.get(p.id)).filter(Boolean) as LiveStep[];
  const after = (ids: string[]) => ids.map((id) => view.steps.get(id)).filter(Boolean) as LiveStep[];
  const isPublic = side === "public";
  return (
    <Card className={cx("flex flex-col overflow-hidden", isPublic ? "border-seal/30" : "border-moss/30")} data-testid={`column-${side}`}>
      <div className={cx("px-5 py-4", isPublic ? "bg-seal-wash" : "bg-moss-wash")}>
        <p className={cx("font-mono text-[11px] uppercase tracking-[0.16em]", isPublic ? "text-seal-ink" : "text-moss")}>
          {isPublic ? "Public allowance · ERC-20 approve" : "Stipend · encrypted allowance"}
        </p>
        <h3 className="mt-1 font-display text-2xl">{isPublic ? "The budget is on chain, in clear." : "The budget is on chain, encrypted."}</h3>
      </div>
      <div className="flex-1 space-y-4 p-5">
        <Section title="1 · Owner sets a 50.00 budget">
          <Steps steps={setup} latest={view.latest} />
        </Section>
        <Section title="2 · The seller bot reads the chain">
          {isPublic ? <PublicBot bot={view.publicBot} step={view.steps.get("public-read")} /> : <StipendBot bot={view.stipendBot} step={view.steps.get("stipend-read")} />}
        </Section>
        <Section title="3 · The agent pays the quote">
          <Steps steps={after(isPublic ? ["public-pay"] : ["stipend-pay", "stipend-settle"])} latest={view.latest} />
          {view.run && <Paid side={side} run={view.run} />}
        </Section>
        {isPublic && view.publicBot && (
          <section className="rounded-xl border border-seal/25 bg-seal-wash/50 p-4 text-[13px] text-ink-2" data-testid="public-learned">
            <p className="font-semibold text-seal-ink">What any seller learns here, from two free view calls</p>
            <ul className="mt-2 list-disc space-y-1 pl-5">
              <li>
                the agent may spend up to <strong className="tabular">{tok(view.publicBot.read.allowance)}</strong> of this owner&apos;s money;
              </li>
              <li>
                the owner holds <strong className="tabular">{tok(view.publicBot.read.balance)}</strong>, so the ceiling really is{" "}
                <strong className="tabular">{tok(view.publicBot.read.ceiling)}</strong>;
              </li>
              <li>after the sale, the price paid, from the public Transfer event: so do competitors.</li>
            </ul>
            <p className="mt-2 text-muted">The Stipend column exposes none of these: only handles, the ACL&apos;s answer and public counters.</p>
          </section>
        )}
      </div>
    </Card>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <p className="text-[12px] font-semibold uppercase tracking-[0.08em] text-muted">{title}</p>
      <div className="mt-2">{children}</div>
    </section>
  );
}

function Steps({ steps, latest }: { steps: LiveStep[]; latest?: string | undefined }) {
  if (steps.length === 0) return <p className="text-[13px] text-muted">Waiting…</p>;
  return (
    <ol className="divide-y divide-line/70">
      {steps.map((s) => (
        <li key={s.id} className={cx("flex gap-3 py-2", s.id === latest && "lab-reveal")} data-testid={`step-${s.id}`} data-step-id={s.id} data-status={s.status}>
          <div className="pt-0.5">
            <StatusDot status={dotStatus(s)} />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3">
              <p className={cx("text-sm font-medium", s.status === "pending" ? "text-muted" : "text-ink")}>{s.label}</p>
              {s.status === "pending" && <span className="text-[12px] text-muted">waiting</span>}
              {s.ms !== undefined && <span className="font-mono text-[12px] text-muted">{formatMs(s.ms)}</span>}
            </div>
            {(s.detail || s.txHash) && (
              <p className="mt-0.5 break-words text-[13px] text-muted">
                {s.detail}
                {s.txHash && (
                  <>
                    {s.detail ? " · " : ""}
                    <TxLink hash={s.txHash} />
                  </>
                )}
              </p>
            )}
          </div>
        </li>
      ))}
    </ol>
  );
}

function Read({ k, v, sealed }: { k: ReactNode; v: ReactNode; sealed?: boolean }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 py-1">
      <dt className="font-mono text-[12px] text-night-muted">{k}</dt>
      <dd className={cx("font-mono text-[13px]", sealed ? "text-night-text" : "font-semibold text-white")}>{v}</dd>
    </div>
  );
}

function BotBox({ children, testid }: { children: ReactNode; testid: string }) {
  return (
    <div className="rounded-xl border border-night-edge bg-night p-4 text-night-text" data-testid={testid}>
      <p className="font-mono text-[11px] uppercase tracking-[0.16em] text-night-muted">Seller bot · reads chain 97</p>
      {children}
    </div>
  );
}

function PublicBot({ bot, step }: { bot: BotResponse<PublicRead> | undefined; step: LiveStep | undefined }) {
  if (!bot) return step?.status === "running" ? <p className="text-[13px] text-muted">The bot is reading…</p> : <p className="text-[13px] text-muted">Waiting…</p>;
  const r = bot.read;
  return (
    <BotBox testid="bot-public">
      <dl className="mt-2 divide-y divide-night-line">
        <Read k={<>allowance(owner, agent)</>} v={`${tok(r.allowance)} USDCMock`} />
        <Read k={<>balanceOf(owner)</>} v={`${tok(r.balance)} USDCMock`} />
        <Read k="visible ceiling" v={tok(r.ceiling)} />
      </dl>
      <p className="mt-3 text-[13px] text-night-muted">
        At block {r.block}, owner <AddrDark a={r.owner} />, agent <AddrDark a={r.agent} />. Anyone can make these two calls.
      </p>
      <Quote bot={bot} />
    </BotBox>
  );
}

function StipendBot({ bot, step }: { bot: BotResponse<StipendRead> | undefined; step: LiveStep | undefined }) {
  if (!bot) return step?.status === "running" ? <p className="text-[13px] text-muted">The bot is reading and trying to decrypt…</p> : <p className="text-[13px] text-muted">Waiting…</p>;
  const r = bot.read;
  return (
    <BotBox testid="bot-stipend">
      <dl className="mt-2 divide-y divide-night-line">
        <Read k="per-payment cap" sealed v={<Handle h={r.perTxCapHandle} />} />
        <Read k="budget per period" sealed v={<Handle h={r.periodCapHandle} />} />
        <Read k="ACL: seller may decrypt?" v={<span className={r.acl.seller ? "text-[#f3b3ac]" : "text-[#9fd9b9]"}>{String(r.acl.seller)}</span>} />
        <Read k="ACL: owner / Stipend?" v={`${r.acl.owner} / ${r.acl.stipend}`} />
      </dl>
      <div className="mt-3 rounded-lg border border-[#7a3a35] bg-[#2a1715] p-3" data-testid="decrypt-refusal">
        <p className="text-[13px] font-semibold text-[#f3b3ac]">{r.decryption.refused ? "Decryption refused" : `Decryption: ${r.decryption.error}`}</p>
        <p className="mt-1 break-words font-mono text-[12px] text-[#e9cfcb]">
          {r.decryption.error}: {tidy(r.decryption.message)}
        </p>
        <p className="mt-2 text-[12px] text-[#e9cfcb]">
          A real user-decryption attempt with the seller&apos;s key. The Zama SDK checks the ACL contract on chain 97 (the row above) and refuses
          before anything is sent to the relayer.
        </p>
      </div>
      <p className="mt-3 text-[13px] text-night-muted">
        Still public: allowance #{r.allowanceId}, owner <AddrDark a={r.owner} />, agent <AddrDark a={r.agent} />, {r.paymentsInPeriod} of {r.maxPaymentsPerPeriod}{" "}
        payments {currentPeriodPhrase(r.periodSeconds)}. Block {r.block}.
      </p>
      <Quote bot={bot} />
    </BotBox>
  );
}

function Quote({ bot }: { bot: BotResponse<unknown> }) {
  const marked = bot.quote.basis === "visible_ceiling";
  return (
    <div className="mt-3 flex flex-wrap items-baseline justify-between gap-2 border-t border-night-line pt-3">
      <span className="text-[13px] text-night-muted">{marked ? "Quote: 90% of the ceiling it read" : "Quote: list price (no ceiling to read)"}</span>
      <span className={cx("font-mono text-xl font-semibold", marked ? "text-[#f3b3ac]" : "text-[#9fd9b9]")} data-testid={`quote-${bot.side}`}>
        {tok(bot.quote.price)}
      </span>
    </div>
  );
}

function Handle({ h }: { h: string }) {
  return (
    <span className="inline-flex items-center gap-1.5" title={h}>
      <SealGlyph className="size-3.5 text-seal-2" />
      {shortHex(h, 10, 6)}
    </span>
  );
}

function AddrDark({ a }: { a: string }) {
  return (
    <span className="text-night-text">
      <AddressLink address={a} />
    </span>
  );
}

function Paid({ side, run }: { side: Side; run: LabRun }) {
  if (side === "public") {
    return (
      <div className="mt-3 rounded-xl border border-seal/30 bg-seal-wash p-4 text-[14px] text-seal-ink">
        <p>
          <strong className="tabular">{tok(run.public.payment.amount)}</strong> moved from the owner to the seller. The amount is in the public{" "}
          <code className="font-mono text-[12px]">Transfer</code> event, readable by every competitor too.{" "}
          <TxLink hash={run.public.payment.txHash} label="See it" />
        </p>
      </div>
    );
  }
  return (
    <div className="mt-3 rounded-xl border border-moss/30 bg-moss-wash p-4 text-[14px] text-moss">
      <p>
        The seller decrypted its receipt: <strong className="tabular">{tok(run.stipend.settled.received)}</strong>, the list price, and delivered.
        On chain the amount is only a ciphertext handle (<span className="font-mono text-[12px]">{shortHex(run.stipend.payment.transferred, 10, 6)}</span>
        ); the demo shows the decrypted figure because the seller chose to publish it.
      </p>
    </div>
  );
}

// ---- live mode -----------------------------------------------------------------------------------------------------

function LivePanel({ view, onView }: { view: View | undefined; onView: (v: View | undefined) => void }) {
  const { status, chainId, address } = useConnection();
  const { data: walletClient } = useWalletClient({ chainId: CHAIN_ID });
  const fhe = useFheState();
  const [error, setError] = useState<string>();
  const [running, setRunning] = useState(false);
  const [pending, setPending] = useState(() => loadPending());
  const [recovering, setRecovering] = useState(false);
  const viewRef = useRef<View | undefined>(view);
  const [bnb, setBnb] = useState<bigint>();

  useEffect(() => {
    void startWarmUp(publicClient()).catch(() => {});
  }, []);
  useEffect(() => {
    if (!address) return;
    void publicClient().getBalance({ address }).then(setBnb).catch(() => {});
  }, [address, running]);

  const connected = status === "connected" && chainId === CHAIN_ID && !!walletClient;
  const enough = bnb === undefined || bnb >= parseEther("0.001");
  const disabled = !connected
    ? "Connect a wallet on BNB Smart Chain testnet first."
    : pending
      ? "Send back the leftover gas of the earlier run first."
      : fhe.phase !== "ready"
        ? "Loading the encryption keys…"
        : !enough
          ? "Your wallet needs about 0.001 tBNB."
          : undefined;

  const update = (fn: (v: View) => View) => {
    viewRef.current = fn(viewRef.current ?? { steps: new Map() });
    onView(viewRef.current);
  };

  async function start() {
    if (!walletClient) return;
    setError(undefined);
    setRunning(true);
    viewRef.current = waitingView();
    onView(viewRef.current);
    try {
      const run = await runLive(trackedWallet(walletClient as WalletClient, undefined, "funding"), {
        onStep: (id, p) =>
          update((v) => {
            const steps = new Map(v.steps);
            steps.set(id, { ...(steps.get(id) as LiveStep), ...p });
            return { ...v, steps, latest: p.status === "running" ? id : v.latest };
          }),
        onPublicBot: (r) => update((v) => ({ ...v, publicBot: r })),
        onStipendBot: (r) => update((v) => ({ ...v, stipendBot: r })),
      });
      update((v) => ({ ...v, run }));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setRunning(false);
      setPending(loadPending());
    }
  }

  const json = view?.run ? JSON.stringify(view.run, null, 2) : undefined;

  return (
    <Card className="p-5" data-testid="live-panel">
      <div className="grid gap-5 md:grid-cols-[1.4fr_1fr]">
        <div>
          <h2 className="font-semibold">Run the same negotiation now, on chain 97</h2>
          <p className="mt-1 text-[14px] text-ink-2">
            Your wallet signs <strong>one</strong> transaction: it sends {LAB_FUNDING} tBNB to a throwaway owner generated in this tab. That owner and
            its agent sign everything else locally (about 10 transactions, ~0.0003 tBNB of gas). What is left comes back to your wallet at the
            end. Takes about 1–2 minutes; both columns fill in as it goes. Keep this tab open until it finishes: closing it mid-run can
            strand up to {LAB_FUNDING} tBNB on the throwaway keys (a reload in the same tab offers to send it back; closing the tab does not).
          </p>
          <div className="mt-4 flex flex-wrap items-center gap-3">
            {!connected ? (
              <ConnectButton size="md" />
            ) : (
              <Button variant="seal" size="md" busy={running} disabled={!!disabled || running} onClick={() => void start()} data-testid="run-live">
                {running ? "Running…" : view?.run ? "Run it again" : "Run it live"}
              </Button>
            )}
            {disabled && connected && <span className="text-[13px] text-brass">{disabled}</span>}
          </div>
          {error && (
            <p role="alert" className="mt-3 rounded-lg border border-seal/30 bg-seal-wash px-3 py-2 text-[13px] text-seal-ink">
              {error} Leftover gas was sent back to your wallet where possible.
            </p>
          )}
          {pending && !running && (
            <div className="mt-3 flex flex-wrap items-center gap-3 rounded-lg border border-brass/30 bg-brass-wash px-3 py-2 text-[13px] text-brass">
              An earlier run in this tab left gas on its throwaway keys.
              <Button
                size="sm"
                variant="outline"
                busy={recovering}
                onClick={async () => {
                  setRecovering(true);
                  try {
                    await sweepPending(pending);
                    setPending(undefined);
                  } catch (e) {
                    setError(errorMessage(e));
                  } finally {
                    setRecovering(false);
                  }
                }}
              >
                Send it back to {shortHex(pending.funder)}
              </Button>
            </div>
          )}
        </div>
        <ul className="space-y-2 text-[13px] text-ink-2">
          <li>
            <strong>Throwaway keys</strong> live in this tab&apos;s session storage only, until their gas is swept back.
          </li>
          <li>
            <strong>The seller bot</strong> runs on this site&apos;s server with the demo merchant&apos;s key. It only reads the chain and asks for
            decryption; it never sends a transaction.
          </li>
          <li>
            <strong>The item</strong> costs {tok(ITEM.listPrice)} on the seller&apos;s public list. Both agents pay any quote up to 50.00.
          </li>
        </ul>
      </div>
      {json && (
        <details className="mt-4">
          <summary className="cursor-pointer text-[13px] text-muted">This run as JSON (no secrets)</summary>
          <pre className="mt-2 max-h-72 overflow-auto rounded-lg bg-night p-3 font-mono text-[11px] text-night-text" data-testid="run-json">
            {json}
          </pre>
        </details>
      )}
    </Card>
  );
}

// ---- recorded mode: repeat the bot's reads now ---------------------------------------------------------------------

function AskTheBotNow({ run }: { run: LabRun }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [res, setRes] = useState<{ pub: BotResponse<PublicRead>; st: BotResponse<StipendRead>; at: number }>();
  async function ask() {
    setBusy(true);
    setError(undefined);
    try {
      const post = async <T,>(body: unknown) => {
        const r = await fetch("/api/leak-lab/seller", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        const j = (await r.json().catch(() => ({}))) as T & { message?: string; error?: string };
        if (!r.ok) throw new Error(apiErrorMessage("The seller bot", r.status, j));
        return j;
      };
      const [pub, st] = await Promise.all([
        post<BotResponse<PublicRead>>({ side: "public", owner: run.accounts.owner, agent: run.accounts.agent }),
        post<BotResponse<StipendRead>>({ side: "stipend", allowanceId: run.allowanceId }),
      ]);
      setRes({ pub, st, at: Date.now() });
    } catch (e) {
      setError(e instanceof TypeError ? "Could not reach the seller bot (network error). Try again in a moment." : errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Card className="p-5" data-testid="ask-now">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="max-w-2xl">
          <h2 className="font-semibold">Check the recording: ask the seller bot again, now</h2>
          <p className="mt-1 text-[14px] text-ink-2">
            The bot reads the recorded accounts on chain 97 right now and tries to decrypt the recorded allowance&apos;s caps again with its key. No
            wallet, no transaction.
          </p>
        </div>
        <Button variant="outline" size="sm" busy={busy} onClick={() => void ask()} data-testid="ask-now-button">
          Ask the bot now
        </Button>
      </div>
      {error && (
        <p role="alert" className="mt-3 rounded-lg border border-brass/30 bg-brass-wash px-3 py-2 text-[13px] text-ink-2">
          {error}
        </p>
      )}
      {res && (
        <div className="mt-4 grid gap-4 md:grid-cols-2" aria-live="polite">
          <div className="rounded-xl border border-line p-4 text-[14px]">
            <p className="font-mono text-[11px] uppercase tracking-[0.16em] text-seal-ink">Public allowance, block {res.pub.read.block}</p>
            <p className="mt-2">
              <code className="font-mono text-[12px]">allowance(owner, agent)</code> = <strong className="tabular">{tok(res.pub.read.allowance)}</strong>{" "}
              (approved {tok(run.budget.ceiling)}, minus the {tok(run.public.payment.amount)} the agent paid), balance{" "}
              <strong className="tabular">{tok(res.pub.read.balance)}</strong>. Still readable by anyone.
            </p>
          </div>
          <div className="rounded-xl border border-line p-4 text-[14px]" data-testid="ask-now-stipend">
            <p className="font-mono text-[11px] uppercase tracking-[0.16em] text-moss">Stipend allowance #{res.st.read.allowanceId}, block {res.st.read.block}</p>
            <p className="mt-2">
              ACL says the seller may decrypt the cap: <strong>{String(res.st.read.acl.seller)}</strong>. Decryption attempt:{" "}
              <strong>{res.st.read.decryption.refused ? "refused" : res.st.read.decryption.error}</strong>
              <span className="mt-1 block break-words font-mono text-[12px] text-muted">{tidy(res.st.read.decryption.message)}</span>
            </p>
          </div>
        </div>
      )}
    </Card>
  );
}

// ---- honesty -------------------------------------------------------------------------------------------------------

function HonestNotes() {
  return (
    <section className="grid gap-5 md:grid-cols-3" aria-label="What this shows and what it does not">
      <Card className="p-5">
        <h3 className="font-semibold">The seller bot</h3>
        <p className="mt-2 text-[14px] text-ink-2">Deterministic code on this site&apos;s server, no LLM. Its whole pricing rule:</p>
        <pre className="mt-2 whitespace-pre-wrap rounded-lg bg-night p-3 font-mono text-[11.5px] leading-relaxed text-night-text">{BOT_RULE}</pre>
        <p className="mt-2 text-[13px] text-muted">A real seller would be subtler. It needs nothing more than two public view calls to do this.</p>
      </Card>
      <Card className="p-5">
        <h3 className="font-semibold">What Stipend does not hide</h3>
        <p className="mt-2 text-[14px] text-ink-2">
          Addresses, timing, the number of payments and which allowance paid which merchant stay public. The list price here is public too: the
          point is that the seller cannot price above it using the buyer&apos;s budget.
        </p>
      </Card>
      <Card className="p-5">
        <h3 className="font-semibold">Guessing is still possible</h3>
        <p className="mt-2 text-[14px] text-ink-2">
          A seller can quote high blindly. Over the encrypted cap the payment moves 0 and it loses the sale; each attempt counts against the
          allowance&apos;s public limit of payments per period. Caps can be inferred this way, slowly and at a cost: reading them is no longer free.
          The owner can also turn on the tripwire, which locks a period after its first refusal:{" "}
          <a href="#probe-lab" className="text-seal-ink underline decoration-seal/40 underline-offset-4">
            Probe Lab, below
          </a>
          .
        </p>
      </Card>
    </section>
  );
}
