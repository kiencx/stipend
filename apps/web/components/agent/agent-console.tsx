"use client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useRef, useState } from "react";
import { parseEther } from "viem";
import type { Address, Hex, WalletClient } from "viem";
import { useConnection, useWalletClient } from "wagmi";
import type { PaymentProof, StipendAgent } from "@stipend-protocol/sdk";
import { listAllowances, listPayments, publicClient } from "@/lib/chain";
import type { AllowanceRow } from "@/lib/chain";
import { useCatalog } from "@/lib/catalog";
import { ADDRESSES, CHAIN_ID, DEMO_AGENT_GAS, TOKEN_SYMBOL } from "@/lib/config";
import { clearDemoAgentKey, createDemoAgentKey, demoAgentAddress, demoAgentWalletClient } from "@/lib/demo-agent";
import { useDemoAgent } from "@/lib/use-demo-agent";
import { fheFor, forgetAccounts } from "@/lib/fhe-runtime";
import { RATE_LIMITED_MESSAGE, isRateLimited } from "@/lib/http";
import { contractErrorMessage, errorMessage, formatBnb, formatDate, formatMs, formatToken, parseTokenInput, currentPeriodPhrase, perPeriodPhrase, shortHex } from "@/lib/format";
import { trackedWallet, useRefreshAfterTx } from "@/lib/owner-session";
import { newPurchase, reducePurchase } from "@/lib/purchase-log";
import type { PurchaseEvent, PurchaseLog } from "@/lib/purchase-log";
import type { Product } from "@/lib/products";
import { allowanceStatus, currentPeriod } from "@/lib/status";
import { PURCHASE_TYPICAL } from "@/lib/timings";
import { useRunner } from "@/lib/use-runner";
import { CopyButton, SealedValue, StepRow, useMounted, useNowSeconds } from "../client-ui";
import { ConnectButton } from "../connect-button";
import { RunSteps } from "../console/run-steps";
import { FheBanner, useFheState } from "../fhe-status";
import { AddressLink, Badge, Button, Card, Field, TxLink, cx, inputClass } from "../ui";

const DEFAULT_GAS_PRICE = 120_000_000n;

export function AgentConsole() {
  const mounted = useMounted();
  const { key } = useDemoAgent();
  if (!mounted) return <Card className="p-8 text-sm text-muted">Loading…</Card>;
  if (!key) return <NoAgentKey />;
  return <AgentWorkspace key={key} agentKey={key} />;
}

/** Where a new demo agent gets its allowance: the owner console, create form open, agent field set to this tab's key. */
export const CREATE_FOR_DEMO_AGENT = "/app?create=demo-agent#create";

function NoAgentKey() {
  const router = useRouter();
  const { address, chainId, status } = useConnection();
  const connected = status === "connected" && chainId === CHAIN_ID && !!address;
  const owned = useQuery({ queryKey: ["allowances", address], queryFn: () => listAllowances({ owner: address! }), enabled: connected, staleTime: 30_000 });
  const ids = (owned.data ?? []).map((a) => `#${a.id.toString()}`);
  const freshAgent = () => {
    createDemoAgentKey();
    router.push(CREATE_FOR_DEMO_AGENT);
  };

  if (connected && ids.length > 0) {
    return (
      <Card className="grid gap-6 p-8 md:grid-cols-[1.3fr_1fr]" data-testid="agent-key-elsewhere">
        <div>
          <h2 className="font-display text-3xl">Your allowances are here, their agent keys are not</h2>
          <p className="mt-3 max-w-xl text-[15px] leading-relaxed text-ink-2">
            Your wallet owns {ids.length === 1 ? "allowance" : "allowances"} <strong>{ids.slice(0, 6).join(", ")}</strong>
            {ids.length > 6 ? ` and ${ids.length - 6} more` : ""}. The demo agent of each one is a throwaway key that lived in the session storage
            of the browser tab where you created it. This tab cannot read it, and no server has a copy: that is the point of a key held by the
            agent alone.
          </p>
          <p className="mt-3 max-w-xl text-[15px] leading-relaxed text-ink-2">
            To watch an agent pay from here, give this tab a fresh demo agent and an allowance for it (one transaction, caps encrypted in your
            browser). If the original tab is still open, you can also go back to it.
          </p>
          <div className="mt-6 flex flex-wrap gap-3">
            <Button variant="seal" size="lg" onClick={freshAgent} data-testid="fresh-agent">
              New demo agent and allowance
            </Button>
            <Link href="/app" className="inline-flex h-12 items-center rounded-full border border-line-2 bg-card px-6 text-[15px] font-medium hover:border-ink">
              See my allowances
            </Link>
          </div>
        </div>
        <ol className="space-y-2 text-[14px] text-ink-2">
          <li>1. A demo agent key is generated in this tab.</li>
          <li>2. The owner console opens with the create form filled in for it (default caps 5 per payment, 12 per day, some gas forwarded).</li>
          <li>3. After the transaction, come back here and let it buy.</li>
        </ol>
      </Card>
    );
  }

  return (
    <Card className="grid gap-6 p-8 md:grid-cols-[1.3fr_1fr]">
      <div>
        <h2 className="font-display text-3xl">No demo agent in this tab yet</h2>
        <p className="mt-3 max-w-lg text-[15px] leading-relaxed text-ink-2">
          The demo agent is a throwaway key generated in your browser. It lives only in this tab&apos;s session storage, is never sent to any
          server, and is forgotten when you close the tab. A real agent keeps its key in its own runtime.
        </p>
        <div className="mt-6 flex flex-wrap gap-3">
          <Button variant="ink" size="lg" onClick={() => createDemoAgentKey()}>
            Generate a demo agent key
          </Button>
          <Link href="/app" className="inline-flex h-12 items-center rounded-full border border-line-2 bg-card px-6 text-[15px] font-medium hover:border-ink">
            Go to the owner console
          </Link>
        </div>
        {connected && owned.isPending && <p className="mt-4 text-[13px] text-muted">Checking whether your wallet already owns allowances…</p>}
      </div>
      <ol className="space-y-2 text-[14px] text-ink-2">
        <li>1. Generate the agent key (here or in the console).</li>
        <li>2. In the owner console, create an allowance for it (and forward a little gas).</li>
        <li>3. Come back and let it buy from the demo merchant.</li>
      </ol>
    </Card>
  );
}

function AgentWorkspace({ agentKey }: { agentKey: Hex }) {
  const { address: connectedWallet } = useConnection();
  const address = useMemo(() => demoAgentAddress(agentKey), [agentKey]);
  const walletClient = useMemo(() => demoAgentWalletClient(agentKey), [agentKey]);
  const now = useNowSeconds(15_000);
  const bnb = useQuery({ queryKey: ["bnb", address], queryFn: () => publicClient().getBalance({ address }), refetchInterval: 10_000 });
  const allowances = useQuery({ queryKey: ["agent-allowances", address], queryFn: () => listAllowances({ agent: address }), refetchInterval: 20_000 });
  const [selected, setSelected] = useState<string>();
  useRefreshAfterTx([["bnb"]]);
  const usable = (allowances.data ?? []).filter((a) => allowanceStatus(a, now).key === "active");
  const current = allowances.data?.find((a) => a.id.toString() === selected) ?? usable[0] ?? allowances.data?.[0];

  return (
    <div className="space-y-8">
      <FheBanner />
      <div className="grid gap-6 lg:grid-cols-[0.9fr_1.1fr]">
        <div className="space-y-6">
          <Card className="p-5">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="font-mono text-[11px] uppercase tracking-[0.16em] text-seal">Demo agent · throwaway key</p>
                <p className="mt-2 flex flex-wrap items-center gap-2 break-all font-mono text-[13px]" data-testid="agent-address">
                  {address}
                  <CopyButton text={address} />
                </p>
              </div>
              <Badge tone="brass" className="shrink-0">
                demo only
              </Badge>
            </div>
            <p className="mt-3 text-[13px] text-muted">
              Key held in this tab&apos;s sessionStorage, never sent to a server. It signs its own transactions and decryption permits locally.
            </p>
            <dl className="mt-4 grid grid-cols-2 gap-3 text-[13px]">
              <div>
                <dt className="text-muted">Gas balance</dt>
                <dd className="tabular font-mono" data-testid="agent-gas">
                  {bnb.data === undefined ? "…" : `${formatBnb(bnb.data, 5)} tBNB`}
                </dd>
              </div>
              <div>
                <dt className="text-muted">Allowances for it</dt>
                <dd>{allowances.data === undefined ? "…" : allowances.data.length}</dd>
              </div>
            </dl>
            <FundGas agent={address} />
            <div className="mt-4 border-t border-line pt-3">
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  clearDemoAgentKey();
                  forgetAccounts(connectedWallet ? [connectedWallet] : []);
                }}
              >
                Forget this key
              </Button>
            </div>
          </Card>

          <Card className="p-5">
            <h2 className="font-semibold">Allowance it pays from</h2>
            {allowances.isPending && <p className="mt-2 text-sm text-muted">Looking for allowances whose agent is this key…</p>}
            {allowances.data?.length === 0 && (
              <p className="mt-2 text-sm text-ink-2">
                None yet. In the <Link href="/app" className="underline">owner console</Link>, create an allowance with &quot;Use this tab&apos;s demo agent&quot;.
              </p>
            )}
            <ul className="mt-3 space-y-2">
              {allowances.data?.map((a) => (
                <AllowanceOption key={a.id.toString()} a={a} now={now} checked={current?.id === a.id} onSelect={() => setSelected(a.id.toString())} />
              ))}
            </ul>
          </Card>

          {current && <CapsProbe walletClient={walletClient} allowance={current} />}
        </div>

        <div className="space-y-6">
          <Shop walletClient={walletClient} allowance={current} gas={bnb.data} />
          {current && <Receipts walletClient={walletClient} allowance={current} />}
        </div>
      </div>
    </div>
  );
}

function AllowanceOption({ a, now, checked, onSelect }: { a: AllowanceRow; now: number; checked: boolean; onSelect: () => void }) {
  const s = allowanceStatus(a, now);
  const p = currentPeriod(a, now);
  return (
    <li>
      <label className={cx("flex cursor-pointer items-start gap-3 rounded-xl border p-3", checked ? "border-ink bg-paper-2/60" : "border-line hover:border-line-2")}>
        <input type="radio" name="allowance" checked={checked} onChange={onSelect} className="mt-1 size-4 accent-[var(--color-ink)]" />
        <span className="flex-1 text-[13px]">
          <span className="flex flex-wrap items-center gap-2">
            <strong>#{a.id.toString()}</strong>
            <Badge tone={s.key === "active" ? "moss" : s.key === "paused" ? "brass" : "seal"}>{s.label}</Badge>
            <span className="text-muted">
              owner <AddressLink address={a.owner} />
            </span>
          </span>
          <span className="mt-1 block text-muted">
            {p.used} of {a.maxPaymentsPerPeriod} payments {currentPeriodPhrase(a.periodLength)} · expires {formatDate(a.expiry)}
          </span>
          <span className="mt-1.5 flex flex-wrap items-center gap-2 text-muted">
            caps <SealedValue size="sm" handle={a.handles.perTxCap} state="sealed" /> <SealedValue size="sm" handle={a.handles.periodCap} state="sealed" />
          </span>
        </span>
      </label>
    </li>
  );
}

function FundGas({ agent }: { agent: Address }) {
  const { address, chainId, status } = useConnection();
  const { data: owner } = useWalletClient({ chainId: CHAIN_ID });
  const qc = useQueryClient();
  const run = useRunner();
  if (status !== "connected" || chainId !== CHAIN_ID || !owner) {
    return (
      <div className="mt-4 flex flex-wrap items-center gap-3 rounded-xl bg-paper-2/70 p-3 text-[13px]">
        <span className="text-ink-2">Fund its gas from your wallet:</span>
        <ConnectButton />
      </div>
    );
  }
  return (
    <div className="mt-4 rounded-xl bg-paper-2/70 p-3">
      <div className="flex flex-wrap items-center gap-3">
        <Button
          size="sm"
          variant="outline"
          busy={run.busy}
          onClick={() =>
            void run.run(async (ctl) => {
              const w = trackedWallet(owner as WalletClient, ctl, "transfer");
              await w.sendTransaction({ account: address!, chain: w.chain, to: agent, value: parseEther(DEMO_AGENT_GAS), gasPrice: DEFAULT_GAS_PRICE });
              ctl.step("wait", "Waiting for the balance to update");
              await new Promise((r) => setTimeout(r, 1500));
              await qc.invalidateQueries({ queryKey: ["bnb", agent] });
            })
          }
        >
          Send {DEMO_AGENT_GAS} tBNB from my wallet
        </Button>
        <span className="text-[12px] text-muted">About 18 payments of gas. Or forward gas when creating the allowance.</span>
      </div>
      <RunSteps steps={run.steps} error={run.error} />
    </div>
  );
}

async function makeAgent(walletClient: WalletClient, allowanceId: bigint, payTo: Address | undefined, maxPrice?: bigint): Promise<StipendAgent> {
  const [{ createStipendAgent }, fhe] = await Promise.all([import("@stipend-protocol/sdk"), fheFor(publicClient(), walletClient)]);
  return createStipendAgent({
    publicClient: publicClient(),
    walletClient,
    fhe,
    allowanceId,
    ...(payTo ? { expectedPayTo: payTo } : {}),
    ...(maxPrice !== undefined ? { maxPrice } : {}),
  });
}

function classify(e: unknown): PurchaseEvent {
  const err = e as { code?: string; reason?: string; errorName?: string; message?: string; proof?: PaymentProof; txHash?: string };
  switch (err.code) {
    case "payment_rejected":
      if (err.reason === "payment_refused") {
        return {
          type: "refused",
          reason: "payment_refused",
          message:
            "The contract moved 0: the price is above a cap, the period budget is used up, or the owner's balance is short. The merchant decrypted its receipt, saw 0 and did not deliver. On chain this payment looks exactly like an accepted one.",
        };
      }
      return { type: "refused", reason: err.reason ?? "rejected", message: `The merchant did not accept the payment (${err.reason ?? "rejected"}).` };
    case "price_limit":
      return { type: "blocked", message: "The price is above this agent's own max-price guard. Nothing was encrypted or sent." };
    case "invalid_invoice":
    case "invoice_expired":
      return { type: "blocked", message: `Invoice refused by the agent before paying: ${err.message}` };
    case "contract_revert": {
      // Without a hash the revert came from the pre-send simulation (after encryption): nothing was broadcast.
      if (err.txHash) return { type: "failed", message: err.errorName ? `Stipend.pay reverted on chain: ${contractErrorMessage(err.errorName)}` : "Stipend.pay reverted on chain." };
      const reason = err.errorName ? contractErrorMessage(err.errorName) : "Stipend refused: revert.";
      return { type: "blocked", simulated: true, message: `${reason} This is a public check: the transaction was simulated first and not sent.` };
    }
    default:
      if (/insufficient funds/i.test(err.message ?? "")) return { type: "failed", message: "The agent has no tBNB for gas. Fund it above." };
      return { type: "failed", message: errorMessage(e) };
  }
}

function Shop({ walletClient, allowance, gas }: { walletClient: WalletClient; allowance: AllowanceRow | undefined; gas: bigint | undefined }) {
  const fhe = useFheState();
  const catalog = useCatalog();
  const qc = useQueryClient();
  const [maxPrice, setMaxPrice] = useState("10");
  const [logs, setLogs] = useState<PurchaseLog[]>([]);
  const [busy, setBusy] = useState(false);
  const counter = useRef(0);
  const proofs = useRef(new Map<number, { proof: PaymentProof; product: Product }>());
  const [resumable, setResumable] = useState<ReadonlySet<number>>(new Set());
  const markResumable = (id: number, on: boolean) =>
    setResumable((s) => {
      const n = new Set(s);
      if (on) n.add(id);
      else n.delete(id);
      return n;
    });
  const max = parseTokenInput(maxPrice);
  const now = useNowSeconds(15_000);
  const active = allowance && allowanceStatus(allowance, now).key === "active";
  const disabledReason =
    fhe.phase !== "ready"
      ? "Waiting for encryption keys…"
      : !allowance
        ? "No allowance for this agent yet."
        : !active
          ? "The selected allowance is not active."
          : gas === undefined || gas === 0n
            ? "The agent needs tBNB for gas."
            : !max
              ? "Set a valid max price."
              : undefined;

  const dispatch = (id: number, e: PurchaseEvent) =>
    setLogs((ls) => ls.map((l) => (l.id === id ? reducePurchase(l, e, Date.now(), formatToken) : l)));

  async function buy(product: Product, resume?: PaymentProof, logId?: number) {
    if (!allowance) return;
    setBusy(true);
    const id = logId ?? ++counter.current;
    if (!logId) setLogs((ls) => [newPurchase(id, product.title, product.path, Date.now()), ...ls].slice(0, 12));
    try {
      const agent = await makeAgent(walletClient, allowance.id, catalog.data?.payTo);
      const res = await agent.fetchWithPay(product.path, undefined, {
        maxPrice: max!,
        ...(resume ? { resume } : {}),
        onEvent: (e) => dispatch(id, e),
      });
      if (res.ok) {
        dispatch(id, { type: "delivered", data: await res.json() });
        proofs.current.delete(id);
        markResumable(id, false);
      } else dispatch(id, { type: "failed", message: isRateLimited(res.status) ? RATE_LIMITED_MESSAGE : `The merchant answered HTTP ${res.status}.` });
    } catch (e) {
      const proof = (e as { proof?: PaymentProof }).proof;
      if (proof) {
        proofs.current.set(id, { proof, product });
        markResumable(id, true);
        const status = (e as { status?: number }).status;
        dispatch(id, {
          type: "failed",
          message:
            status !== undefined && isRateLimited(status)
              ? `${RATE_LIMITED_MESSAGE} The payment is made and kept in this tab: after a minute, resume delivery (no new payment).`
              : `${errorMessage(e)} The payment may have gone through: resume delivery instead of paying again.`,
        });
      } else dispatch(id, classify(e));
    } finally {
      setBusy(false);
      await Promise.all([
        qc.invalidateQueries({ queryKey: ["agent-allowances"] }),
        qc.invalidateQueries({ queryKey: ["payments", allowance.id.toString()] }),
        qc.invalidateQueries({ queryKey: ["bnb"] }),
      ]);
    }
  }

  return (
    <Card className="overflow-hidden">
      <div className="border-b border-line p-5">
        <h2 className="font-semibold">Buy from the demo merchant</h2>
        <p className="mt-1 text-[13px] text-muted">
          The agent requests a paid endpoint, gets an HTTP 402 invoice, encrypts the price, pays through Stipend and presents the payment. It
          only pays merchant <span className="font-mono">{catalog.data ? shortHex(catalog.data.payTo) : "…"}</span> (expectedPayTo).
        </p>
        {catalog.isError && (
          <p className="mt-2 flex flex-wrap items-center gap-2 text-[13px] text-seal-ink">
            {(catalog.error as Error).message}
            <Button size="sm" variant="outline" busy={catalog.isFetching} onClick={() => void catalog.refetch()} data-testid="catalog-retry">
              Retry
            </Button>
          </p>
        )}
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          {catalog.data?.products.map((p) => (
            <div key={p.slug} className="flex flex-col rounded-xl border border-line p-4">
              <div className="flex items-baseline justify-between gap-2">
                <p className="font-medium">{p.title}</p>
                <p className="tabular font-mono text-[15px] font-semibold">
                  {p.price} <span className="text-[11px] font-normal text-muted">{TOKEN_SYMBOL}</span>
                </p>
              </div>
              <p className="mt-1 flex-1 text-[12px] text-muted">{p.blurb}</p>
              <Button className="mt-3" size="sm" variant={p.slug === "quote" ? "ink" : "outline"} disabled={!!disabledReason || busy} onClick={() => void buy(p)}>
                Buy {p.slug === "quote" ? "quote" : "report"} for {p.price}
              </Button>
            </div>
          ))}
        </div>
        <div className="mt-4 flex flex-wrap items-end gap-3">
          <Field label={`Agent's max price (${TOKEN_SYMBOL})`} htmlFor="maxPrice" hint="Client-side guard: refuse quotes above this before paying." className="w-56">
            <input id="maxPrice" inputMode="decimal" className={inputClass} value={maxPrice} onChange={(e) => setMaxPrice(e.target.value)} aria-invalid={!max} />
          </Field>
          {disabledReason && <p className="pb-6 text-[12px] text-brass">{disabledReason}</p>}
        </div>
        <p className="mt-1 text-[12px] text-muted">
          With the console&apos;s default caps (5 per payment, 12 per day) the quote passes and the report is refused by the contract, without the agent
          ever seeing the caps.
        </p>
        <p className="mt-1 text-[12px] text-brass">
          Demo merchant: its ledger is public, so anyone can see the amount and outcome of these purchases on the{" "}
          <Link href="/merchant" className="underline">
            Merchant page
          </Link>
          , which narrows this allowance&apos;s caps.
        </p>
      </div>
      <div className="hatch-soft min-h-48 bg-night p-5 text-night-text" aria-label="Purchase log">
        <p className="font-mono text-[11px] uppercase tracking-[0.16em] text-night-muted">Agent log</p>
        {logs.length === 0 && <p className="mt-3 text-[13px] text-night-muted">Purchases appear here step by step, with timings and transactions.</p>}
        <ul className="mt-2 space-y-5">
          {logs.map((l) => (
            <LogEntry key={l.id} log={l} canResume={resumable.has(l.id) && !busy} onResume={() => {
              const p = proofs.current.get(l.id);
              if (p) void buy(p.product, p.proof, l.id);
            }} />
          ))}
        </ul>
      </div>
    </Card>
  );
}

function LogEntry({ log, canResume, onResume }: { log: PurchaseLog; canResume: boolean; onResume: () => void }) {
  const last = Math.max(...log.steps.map((s) => s.endedAt ?? 0));
  const outcome = log.outcome;
  return (
    <li className="rounded-xl border border-night-edge bg-night-2 p-4 shadow-[0_8px_24px_-12px_rgb(0_0_0/0.7)]" data-testid="purchase" data-outcome={outcome ?? "running"}>
      <div className="flex flex-wrap items-center gap-2">
        <p className="font-medium">{log.product}</p>
        {log.price && <span className="font-mono text-[12px] text-night-muted">{log.price} {TOKEN_SYMBOL}</span>}
        {outcome && (
          <span
            className={cx(
              "ml-auto rounded-full px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wider",
              outcome === "delivered" ? "bg-moss text-white" : outcome === "refused" ? "bg-seal text-white" : "bg-brass text-white",
            )}
          >
            {outcome}
          </span>
        )}
        {outcome && last > 0 && <span className="font-mono text-[12px] text-night-muted">{formatMs(last - log.startedAt)}</span>}
      </div>
      <ol className="mt-2 divide-y divide-night-line">
        {log.steps.map((s) => (
          <StepRow key={s.key} status={s.status} label={s.label} startedAt={s.startedAt} endedAt={s.endedAt} detail={s.detail} txHash={s.txHash} dark typical={PURCHASE_TYPICAL[s.key]} />
        ))}
      </ol>
      {log.message && <p className={cx("mt-2 text-[13px]", outcome === "refused" ? "text-[#f3b3ac]" : "text-[#f0d79b]")}>{log.message}</p>}
      {canResume && (
        <Button size="sm" variant="outline" className="mt-2" onClick={onResume}>
          Resume delivery (no new payment)
        </Button>
      )}
      {outcome === "delivered" && log.data !== undefined && (
        <pre className="mt-3 overflow-x-auto rounded-lg border border-night-line bg-night-deep p-3 font-mono text-[12px] leading-relaxed text-night-text">{JSON.stringify((log.data as { data?: unknown }).data ?? log.data, null, 2)}</pre>
      )}
    </li>
  );
}

function CapsProbe({ walletClient, allowance }: { walletClient: WalletClient; allowance: AllowanceRow }) {
  const run = useRunner();
  const [result, setResult] = useState<"denied" | "leaked">();
  return (
    <Card className="p-5">
      <h2 className="font-semibold">Can the agent read its own caps?</h2>
      <p className="mt-1 text-[13px] text-muted">
        It asks to decrypt the caps of allowance #{allowance.id.toString()} with its own key; the SDK checks the on-chain ACL first. The ACL lists
        only the owner, the viewers and Stipend for those handles.
      </p>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Button
          size="sm"
          variant="outline"
          busy={run.busy}
          onClick={() =>
            void run.run(async (ctl) => {
              setResult(undefined);
              ctl.step("ask", "Requesting decryption of the caps (Stipend context)");
              const agent = await makeAgent(walletClient, allowance.id, undefined);
              try {
                await agent.decryptAllowance({ timeoutMs: 20_000 });
                setResult("leaked");
              } catch (e) {
                if ((e as { code?: string }).code === "not_entitled") {
                  setResult("denied");
                  return;
                }
                throw e;
              }
            })
          }
        >
          Try to decrypt my caps
        </Button>
        <span className="flex items-center gap-2 text-[13px]">
          <SealedValue size="sm" handle={allowance.handles.perTxCap} state={result === "denied" ? "denied" : run.busy ? "decrypting" : "sealed"} />
        </span>
      </div>
      {result === "denied" && (
        <p role="status" className="mt-3 rounded-lg border border-seal/30 bg-seal-wash px-3 py-2 text-[13px] text-seal-ink" data-testid="caps-denied">
          Refused: this agent is not entitled to decrypt its caps (NotEntitledError from the ACL check). It can only learn them by paying, one
          comparison per attempt, at most {allowance.maxPaymentsPerPeriod} attempts {perPeriodPhrase(allowance.periodLength)}.
        </p>
      )}
      {result === "leaked" && <p className="mt-3 text-[13px] text-seal-ink">Unexpected: the decryption succeeded. Please report this.</p>}
      <RunSteps steps={run.steps} error={run.error} />
    </Card>
  );
}

function Receipts({ walletClient, allowance }: { walletClient: WalletClient; allowance: AllowanceRow }) {
  const q = useQuery({ queryKey: ["payments", allowance.id.toString()], queryFn: () => listPayments(allowance.id), refetchInterval: 30_000 });
  const run = useRunner();
  const [plain, setPlain] = useState<Record<string, bigint>>({});
  const rows = q.data ?? [];
  const todo = rows.filter((p) => plain[p.transferred] === undefined).slice(0, 20);
  return (
    <Card className="p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-semibold">The agent&apos;s receipts</h2>
        {todo.length > 0 && (
          <Button
            size="sm"
            variant="outline"
            busy={run.busy}
            onClick={() =>
              void run.run(async (ctl) => {
                ctl.step("decrypt", "Decrypting with the agent's key (token context)");
                const fhe = await fheFor(publicClient(), walletClient);
                const values = await fhe.decryptUint64(todo.map((p) => ({ handle: p.transferred, contractAddress: ADDRESSES.token })));
                setPlain((s) => ({ ...s, ...Object.fromEntries(todo.map((p, i) => [p.transferred, values[i]!])) }));
              })
            }
          >
            Decrypt my receipts
          </Button>
        )}
      </div>
      <p className="mt-1 text-[13px] text-muted">
        The agent may decrypt what each of its payments moved: the price, or 0 when refused. That is how it knows; it is also why it could
        probe its caps by paying.
      </p>
      <RunSteps steps={run.steps} error={run.error} />
      {q.isPending && <p className="mt-3 text-sm text-muted">Reading payments…</p>}
      {rows.length === 0 && q.data && <p className="mt-3 text-sm text-muted">No payments yet.</p>}
      <ul className="mt-3 divide-y divide-line">
        {rows.map((p) => {
          const v = plain[p.transferred];
          return (
            <li key={`${p.txHash}-${p.logIndex}`} className="flex flex-wrap items-center justify-between gap-2 py-2 text-[13px]">
              <span className="flex items-center gap-2">
                <span className="text-muted">#{p.paymentIndex}</span>
                <TxLink hash={p.txHash} />
              </span>
              {v === undefined ? (
                <SealedValue size="sm" handle={p.transferred} state={run.busy ? "decrypting" : "sealed"} />
              ) : (
                <span className={cx("tabular font-mono", v === 0n ? "text-seal-ink" : "font-semibold")} data-testid="agent-receipt">
                  {formatToken(v)} {v === 0n ? "· refused" : ""}
                </span>
              )}
            </li>
          );
        })}
      </ul>
    </Card>
  );
}
