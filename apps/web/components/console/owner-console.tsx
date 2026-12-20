"use client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { UseQueryResult } from "@tanstack/react-query";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useEffect, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import type { Address, WalletClient } from "viem";
import { parseEther } from "viem";
import { useConnection, useWalletClient } from "wagmi";
import type { AllowanceRow } from "@/lib/chain";
import { confidentialBalanceHandle, faucetStatus, listAllowances, listSharedAllowances, operatorStatus, publicClient, rememberOperatorUntil, ZERO_HANDLE } from "@/lib/chain";
import { settledLayout } from "@/lib/shared";
import type { ConsoleLayout } from "@/lib/shared";
import { CHAIN_ID, TBNB_FAUCET_URL, TOKEN_SYMBOL } from "@/lib/config";
import { loadDemoAgentKey, demoAgentAddress } from "@/lib/demo-agent";
import { forgetAccounts } from "@/lib/fhe-runtime";
import { reconnectStore } from "@/lib/wallets";
import { errorMessage, formatBnb, formatDate, formatToken, relativeTime } from "@/lib/format";
import { ownerClient, ownerFhe, useRefreshAfterTx, withDecryptSteps } from "@/lib/owner-session";
import { useRunner } from "@/lib/use-runner";
import { ADDRESSES } from "@/lib/config";
import { SealedValue, useMounted, useNowSeconds } from "../client-ui";
import { ConnectButton } from "../connect-button";
import { FheBanner } from "../fhe-status";
import { Badge, Button, Card, ExternalLink, cx, inputClass } from "../ui";
import { AllowanceCard, SharedAllowanceCard } from "./allowance-card";
import { CreateAllowanceForm } from "./create-allowance";
import { RunSteps } from "./run-steps";

export function OwnerConsole() {
  const mounted = useMounted();
  const { address, chainId, status } = useConnection();
  const { data: walletClient } = useWalletClient({ chainId: CHAIN_ID });
  const reconnectPending = useSyncExternalStore(reconnectStore.subscribe, reconnectStore.getSnapshot, reconnectStore.getServerSnapshot);

  // Wallet change: drop FHE clients (and their in-memory decrypted values) of every other account. The workspace below
  // is keyed by address, so its React state (decrypted caps, receipts) is discarded too.
  useEffect(() => {
    const keep: string[] = [];
    if (address) keep.push(address);
    const k = loadDemoAgentKey();
    if (k) keep.push(demoAgentAddress(k));
    forgetAccounts(keep);
    return () => {
      const unmountKeep: string[] = [];
      const dk = loadDemoAgentKey();
      if (dk) unmountKeep.push(demoAgentAddress(dk));
      forgetAccounts(unmountKeep);
    };
  }, [address]);

  if (!mounted || status === "reconnecting" || (reconnectPending && status !== "connected")) {
    return <Card className="p-8 text-sm text-muted">Looking for your wallet…</Card>;
  }
  // Also while "connecting": the prompt (and its ConnectButton) stays mounted, so a rejected connection or a refused
  // network switch is reported by the button; unmounting it would drop that message.
  if (status !== "connected" || !address) return <ConnectPrompt />;
  if (chainId !== CHAIN_ID) {
    return (
      <Card className="flex flex-col items-start gap-4 p-8">
        <h2 className="font-display text-2xl">Switch to BNB Smart Chain testnet</h2>
        <p className="max-w-xl text-sm text-ink-2">Stipend is deployed on chain 97. Your wallet will offer to add the network if it does not know it yet.</p>
        <ConnectButton size="md" />
      </Card>
    );
  }
  if (!walletClient) return <Card className="p-8 text-sm text-muted">Connecting to your wallet…</Card>;
  return <OwnerWorkspace key={address} owner={address} walletClient={walletClient as WalletClient} />;
}

function ConnectPrompt() {
  return (
    <Card className="grid gap-8 p-8 md:grid-cols-[1.2fr_1fr]">
      <div>
        <h2 className="font-display text-3xl">Connect a wallet to start</h2>
        <p className="mt-3 max-w-lg text-[15px] leading-relaxed text-ink-2">
          Use any browser wallet (MetaMask, Rabby, Brave…) on BNB Smart Chain testnet. You will need a little tBNB for gas; test cUSDC comes from
          the built-in faucet. Nothing here touches mainnet.
        </p>
        <div className="mt-6">
          <ConnectButton size="lg" connectingNote />
        </div>
      </div>
      <ul className="space-y-3 text-[14px] text-ink-2">
        <li className="flex items-start gap-3">
          <Badge tone="ink" className="shrink-0">1</Badge> Claim 100 test {TOKEN_SYMBOL} into your encrypted balance.
        </li>
        <li className="flex items-start gap-3">
          <Badge tone="ink" className="shrink-0">2</Badge> Authorize Stipend as a short-lived operator. Funds stay in your wallet.
        </li>
        <li className="flex items-start gap-3">
          <Badge tone="ink" className="shrink-0">3</Badge> Create an allowance for an agent: caps are encrypted in this browser before they leave it.
        </li>
        <li className="text-[13px] text-muted">
          No tBNB? <ExternalLink href={TBNB_FAUCET_URL}>BNB Chain testnet faucet</ExternalLink>.
        </li>
      </ul>
    </Card>
  );
}

function OwnerWorkspace({ owner, walletClient }: { owner: Address; walletClient: WalletClient }) {
  const search = useSearchParams();
  const allowances = useQuery({ queryKey: ["allowances", owner], queryFn: () => listAllowances({ owner }), refetchInterval: 30_000 });
  const operator = useQuery({ queryKey: ["operator", owner], queryFn: () => operatorStatus(owner) });
  // Gas and token balances change with every owner transaction (gas, tBNB forwarded to an agent, faucet).
  useRefreshAfterTx([["bnb"], ["cbalance", owner], ["faucet", owner]]);
  // Step 3 folds away once an allowance exists ("Create another allowance" opens it). The demo agent page links here
  // with ?create=demo-agent: the form opens with this tab's demo agent filled in.
  const [prefillDemo] = useState(() => search.get("create") === "demo-agent");
  const [createOpen, setCreateOpen] = useState(prefillDemo);
  // Allowances whose owner added this wallet as a viewer (read-only). A wallet that owns none but views some sees
  // them first, with the owner setup folded away.
  const shared = useQuery({ queryKey: ["shared", owner], queryFn: () => listSharedAllowances(owner), refetchInterval: 60_000, retry: 0 });
  // The layout is fixed once both lists are first read and never switches while mounted (a switch would remount the
  // setup and the cards, dropping typed input, step logs and decrypted values). Until then: the usual owner layout,
  // with step 3 waiting.
  const [layout, setLayout] = useState<ConsoleLayout>();
  const settled = settledLayout({ owned: allowances.data?.length, shared: shared.data?.rows.length, ownedPending: allowances.isPending, sharedPending: shared.isPending });
  if (layout === undefined && settled !== undefined) setLayout(settled);
  const folded = layout === "viewer";
  const [setupOpen, setSetupOpen] = useState(prefillDemo);
  useEffect(() => {
    // Again once the layout is fixed: the shared allowances may have been placed above the create step.
    if (prefillDemo) requestAnimationFrame(() => document.getElementById("create")?.scrollIntoView({ block: "start" }));
  }, [prefillDemo, layout]);
  const count = allowances.data?.length ?? 0;
  const setup = (
    <section aria-labelledby="setup-h">
      <h2 id="setup-h" className="font-display text-2xl">
        Get set up
      </h2>
      <p className="mt-1 text-sm text-muted">Three transactions, each with its own wallet prompt. Steps already done stay done.</p>
      <ol className="mt-5 grid gap-5 lg:grid-cols-3 lg:items-start">
        <FundsStep owner={owner} walletClient={walletClient} />
        <AuthorizeStep owner={owner} walletClient={walletClient} />
        <StepCard id="create" n={3} title="Create an allowance" done={count > 0} doneLabel={`${count} created`}>
          {!createOpen && (allowances.isPending || (count === 0 && layout === undefined)) ? (
            // Until the lists are read, an owner who already has allowances would see the form flash open, then fold (and
            // a viewer would start typing into a form about to be folded away).
            <p className="text-[13px] text-muted" role="status" data-testid="create-loading">
              Checking your allowances…
            </p>
          ) : count > 0 && !createOpen ? (
            <div className="flex flex-1 flex-col" data-testid="create-folded">
              <p className="text-[14px] text-ink-2">
                You have {count === 1 ? "an allowance" : `${count} allowances`}; {count === 1 ? "it is" : "they are"} listed below with
                {count === 1 ? " its" : " their"} encrypted caps.
              </p>
              <p className="mt-2 text-[13px] text-muted">A demo agent that should pay from this tab needs an allowance created in this tab.</p>
              <div className="mt-auto pt-4">
                <Button variant="outline" className="w-full" onClick={() => setCreateOpen(true)} data-testid="create-another">
                  Create another allowance
                </Button>
              </div>
            </div>
          ) : (
            <CreateAllowanceForm
              owner={owner}
              walletClient={walletClient}
              operatorUntil={operator.data?.until}
              operatorActive={operator.data?.active ?? false}
              prefillDemo={prefillDemo}
              onCreated={() => setCreateOpen(true)}
            />
          )}
        </StepCard>
      </ol>
    </section>
  );
  // Same element at the same position in every layout, so nothing below it remounts.
  return (
    <div className="space-y-10">
      <FheBanner />
      {folded && <SharedSection viewer={owner} walletClient={walletClient} query={shared} prominent={count === 0} />}
      <div className={folded ? "rounded-[var(--radius-card)] border border-line bg-card/60 px-5 py-4" : undefined} data-testid={folded ? "owner-setup-folded" : undefined}>
        {folded && (
          <button
            type="button"
            aria-expanded={setupOpen}
            aria-controls="owner-setup"
            onClick={() => setSetupOpen((o) => !o)}
            className="flex w-full items-center gap-2 text-left text-[15px] font-semibold text-ink-2 hover:text-ink"
            data-testid="owner-setup-toggle"
          >
            <span aria-hidden className={cx("inline-block transition-transform", setupOpen && "rotate-90")}>
              ▸
            </span>
            Want to give your own agent a budget? Set up an allowance
          </button>
        )}
        <div id="owner-setup" hidden={folded && !setupOpen} className={folded ? "mt-5" : undefined}>
          {setup}
        </div>
      </div>
      {(!folded || count > 0) && (
        <section aria-labelledby="list-h">
          <div className="flex flex-wrap items-baseline justify-between gap-3">
            <h2 id="list-h" className="font-display text-2xl">
              Your allowances
            </h2>
            <Button size="sm" variant="ghost" onClick={() => void allowances.refetch()} busy={allowances.isFetching}>
              Refresh
            </Button>
          </div>
          <div className="mt-4 space-y-5">
            {(allowances.isPending || (count === 0 && layout === undefined)) && <Card className="p-6 text-sm text-muted">Reading your allowances from chain 97…</Card>}
            {allowances.isError && <Card className="p-6 text-sm text-seal-ink [overflow-wrap:anywhere]">Could not read allowances: {errorMessage(allowances.error)}</Card>}
            {allowances.data?.length === 0 && layout !== undefined && <Card className="p-6 text-sm text-muted">No allowances yet. Create one above; it appears here with its encrypted caps.</Card>}
            {allowances.data?.map((a) => <AllowanceCard key={a.id.toString()} row={a} owner={owner} walletClient={walletClient} />)}
          </div>
        </section>
      )}
      {layout === "owner" && (shared.isError || (shared.data?.rows.length ?? 0) > 0) && (
        <SharedSection viewer={owner} walletClient={walletClient} query={shared} prominent={false} />
      )}
    </div>
  );
}

function SharedSection({
  viewer,
  walletClient,
  query,
  prominent,
}: {
  viewer: Address;
  walletClient: WalletClient;
  query: UseQueryResult<{ rows: AllowanceRow[]; truncated: boolean }>;
  /** This wallet owns no allowance (yet): the shared ones are what it came for. */
  prominent: boolean;
}) {
  const rows = query.data?.rows ?? [];
  return (
    <section aria-labelledby="shared-h" data-testid="shared-section">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h2 id="shared-h" className="font-display text-2xl">
          Shared with me
        </h2>
        <Button size="sm" variant="ghost" onClick={() => void query.refetch()} busy={query.isFetching}>
          Refresh
        </Button>
      </div>
      <p className="mt-1 max-w-3xl text-sm text-muted">
        {prominent && rows.length > 0 && <>This wallet owns no allowance; it is a viewer (auditor) of {rows.length === 1 ? "one" : rows.length}. </>}
        Read-only. The owner added this wallet as a viewer: it can decrypt the caps and spending totals granted to it (those current when it
        was added, and every later one). It cannot change, pause or spend from these allowances. If the owner removes it, later values are no
        longer shared.
      </p>
      <div className="mt-4 space-y-5">
        {query.isError && (
          <Card className="p-6 text-sm text-seal-ink [overflow-wrap:anywhere]">
            Could not check for allowances shared with this wallet{rows.length > 0 ? " (showing the last list read)" : ""}: {errorMessage(query.error)}
          </Card>
        )}
        {query.data && rows.length === 0 && <Card className="p-6 text-sm text-muted">No allowance lists this wallet as a viewer any more.</Card>}
        {rows.map((a) => (
          <SharedAllowanceCard key={a.id.toString()} row={a} viewer={viewer} walletClient={walletClient} />
        ))}
        {query.data?.truncated && <p className="text-[12px] text-muted">Only the newest allowances were checked for this wallet.</p>}
      </div>
    </section>
  );
}

export function StepCard({ id, n, title, done, doneLabel, children }: { id?: string; n: number; title: string; done: boolean; doneLabel?: string; children: ReactNode }) {
  return (
    <li id={id} className={cx("flex flex-col rounded-[var(--radius-card)] border bg-card p-5 shadow-[var(--shadow-card)]", done ? "border-moss/40" : "border-line")}>
      <div className="flex items-center gap-3">
        <span aria-hidden className={cx("grid size-8 place-items-center rounded-full font-display text-lg", done ? "bg-moss text-white" : "bg-ink text-paper")}>
          {done ? "✓" : n}
        </span>
        <h3 className="text-[17px] font-semibold">
          {title}
          <span className="sr-only">{done ? " (done)" : ""}</span>
        </h3>
        {done && (
          <Badge tone="moss" className="ml-auto">
            {doneLabel ?? "Done"}
          </Badge>
        )}
      </div>
      <div className="mt-4 flex flex-1 flex-col">{children}</div>
    </li>
  );
}

function FundsStep({ owner, walletClient }: { owner: Address; walletClient: WalletClient }) {
  const qc = useQueryClient();
  const now = useNowSeconds(1000);
  const faucet = useQuery({ queryKey: ["faucet", owner], queryFn: () => faucetStatus(owner) });
  const bnb = useQuery({ queryKey: ["bnb", owner], queryFn: () => publicClient().getBalance({ address: owner }), refetchInterval: 20_000 });
  const balance = useQuery({ queryKey: ["cbalance", owner], queryFn: () => confidentialBalanceHandle(owner) });
  const claim = useRunner();
  const reveal = useRunner();
  const [plainBalance, setPlainBalance] = useState<{ handle: string; value: bigint }>();
  const cooling = faucet.data !== undefined && faucet.data.nextClaimAt > now;
  const lowGas = bnb.data !== undefined && bnb.data < parseEther("0.001");

  return (
    <StepCard n={1} title="Get test funds" done={cooling} doneLabel="Claimed today">
      <p className="text-[14px] text-ink-2">
        One transaction mints test USDC and wraps it into your <strong>encrypted</strong> {TOKEN_SYMBOL} balance
        {faucet.data ? ` (${formatToken(faucet.data.amount)} per claim, once per 24 h)` : ""}.
      </p>
      <dl className="mt-4 space-y-2 text-[13px]">
        <div className="flex items-center justify-between gap-3">
          <dt className="text-muted">Gas (tBNB)</dt>
          <dd className="tabular font-mono">{bnb.data === undefined ? "…" : formatBnb(bnb.data)}</dd>
        </div>
        <div className="flex items-center justify-between gap-3">
          <dt className="text-muted">{TOKEN_SYMBOL} balance</dt>
          <dd>
            {balance.data === undefined ? (
              "…"
            ) : balance.data === ZERO_HANDLE ? (
              <span className="text-muted">none yet</span>
            ) : (
              <SealedValue
                size="sm"
                handle={balance.data}
                state={plainBalance?.handle === balance.data ? "revealed" : reveal.busy ? "decrypting" : "sealed"}
                value={plainBalance ? formatToken(plainBalance.value) : undefined}
              />
            )}
          </dd>
        </div>
      </dl>
      {lowGas && (
        <p className="mt-3 rounded-lg border border-brass/30 bg-brass-wash px-3 py-2 text-[13px] text-brass">
          You need a little tBNB for gas. Get some from the <ExternalLink href={TBNB_FAUCET_URL}>BNB Chain testnet faucet</ExternalLink>, then refresh.
        </p>
      )}
      <div className="mt-auto flex flex-wrap items-center gap-2 pt-4">
        {faucet.isPending ? (
          <p className="text-[13px] text-muted">Checking the faucet…</p>
        ) : cooling ? (
          <p className="text-[13px] text-muted" data-testid="faucet-cooldown">
            Next claim {relativeTime(faucet.data!.nextClaimAt, now)} ({formatDate(faucet.data!.nextClaimAt)}).
          </p>
        ) : (
          <Button
            variant="ink"
            busy={claim.busy}
            onClick={() =>
              void claim.run(async (ctl) => {
                const o = await ownerClient(walletClient, ctl, "faucet claim");
                const r = await o.getTestFunds();
                if (!r.claimed) throw new Error(`Already claimed today. Next claim ${relativeTime(Number(r.nextClaimAt))}.`);
                await Promise.all([qc.invalidateQueries({ queryKey: ["faucet", owner] }), qc.invalidateQueries({ queryKey: ["cbalance", owner] })]);
              })
            }
          >
            Claim test funds
          </Button>
        )}
        {balance.data && balance.data !== ZERO_HANDLE && plainBalance?.handle !== balance.data && (
          <Button
            variant="outline"
            size="sm"
            busy={reveal.busy}
            onClick={() =>
              void reveal.run(async (ctl) => {
                const handle = balance.data!;
                const fhe = await ownerFhe(walletClient);
                const [v] = await withDecryptSteps(ctl, owner, () => fhe.decryptUint64([{ handle, contractAddress: ADDRESSES.token }]));
                setPlainBalance({ handle, value: v! });
              })
            }
          >
            Decrypt balance
          </Button>
        )}
      </div>
      <RunSteps steps={claim.steps} error={claim.error} />
      <RunSteps steps={reveal.steps} error={reveal.error} />
    </StepCard>
  );
}

const DURATIONS = [
  { seconds: 86400, label: "1 day" },
  { seconds: 3 * 86400, label: "3 days" },
  { seconds: 7 * 86400, label: "7 days" },
];

function AuthorizeStep({ owner, walletClient }: { owner: Address; walletClient: WalletClient }) {
  const qc = useQueryClient();
  const now = useNowSeconds(30_000);
  const op = useQuery({ queryKey: ["operator", owner], queryFn: () => operatorStatus(owner) });
  const [duration, setDuration] = useState(3 * 86400);
  const run = useRunner();
  const active = op.data?.active ?? false;

  return (
    <StepCard n={2} title="Authorize Stipend" done={active} doneLabel="Authorized">
      <p className="text-[14px] text-ink-2">
        Makes the Stipend contract an operator of your {TOKEN_SYMBOL} until a date you pick. Your funds stay in your wallet; only allowances you
        create can spend through it. On this token an operator is all-or-nothing, so keep it short.
      </p>
      <p className="mt-3 text-[13px]" data-testid="operator-status">
        {op.isPending ? (
          <span className="text-muted">Checking…</span>
        ) : active ? (
          op.data?.until ? (
            <span>
              Authorized until <strong>{formatDate(op.data.until)}</strong> ({relativeTime(op.data.until, now)}).
            </span>
          ) : (
            <span>Authorized (granted earlier from another session; renew to see and shorten the expiry).</span>
          )
        ) : (
          <span className="text-muted">Not authorized.</span>
        )}
      </p>
      <div className="mt-auto flex flex-wrap items-end gap-2 pt-4">
        <label className="flex flex-col gap-1 text-[12px] text-muted">
          Expires after
          <select className={cx(inputClass, "h-9 w-28")} value={duration} onChange={(e) => setDuration(Number(e.target.value))}>
            {DURATIONS.map((d) => (
              <option key={d.seconds} value={d.seconds}>
                {d.label}
              </option>
            ))}
          </select>
        </label>
        <Button
          variant={active ? "outline" : "ink"}
          busy={run.busy}
          onClick={() =>
            void run.run(async (ctl) => {
              const o = await ownerClient(walletClient, ctl, "operator authorization");
              const r = await o.authorize({ durationSeconds: duration });
              rememberOperatorUntil(owner, r.until);
              await qc.invalidateQueries({ queryKey: ["operator", owner] });
            })
          }
        >
          {active ? "Renew authorization" : "Authorize Stipend"}
        </Button>
        {active && (
          <Button
            variant="ghost"
            size="sm"
            disabled={run.busy}
            onClick={() =>
              void run.run(async (ctl) => {
                const o = await ownerClient(walletClient, ctl, "operator removal");
                await o.removeOperator();
                rememberOperatorUntil(owner, 0);
                await qc.invalidateQueries({ queryKey: ["operator", owner] });
              })
            }
          >
            Remove operator
          </Button>
        )}
      </div>
      <RunSteps steps={run.steps} error={run.error} />
    </StepCard>
  );
}

export function DemoAgentLink() {
  return (
    <Link href="/app/agent" className="text-seal-ink underline decoration-seal/40 underline-offset-4 hover:decoration-seal">
      Open the demo agent →
    </Link>
  );
}
