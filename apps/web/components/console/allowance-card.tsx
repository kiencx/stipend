"use client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { Address, Hex, WalletClient } from "viem";
import { getAddress, isAddress } from "viem";
import type { AllowanceRow, PaymentRow } from "@/lib/chain";
import { getAllowanceRow, isMerchantAllowed, listPayments, publicClient } from "@/lib/chain";
import { useCatalog } from "@/lib/catalog";
import { ADDRESSES, TOKEN_SYMBOL } from "@/lib/config";
import { useDemoAgent } from "@/lib/use-demo-agent";
import { formatDate, formatToken, parseTokenInput, perPeriodPhrase, relativeTime, shortHex } from "@/lib/format";
import { markDecrypted, wasDecrypted } from "@/lib/fhe-runtime";
import { ownerClient, ownerFhe, withDecryptSteps } from "@/lib/owner-session";
import { decryptGranted } from "@/lib/shared";
import { allowanceStatus, currentPeriod } from "@/lib/status";
import type { StatusKey } from "@/lib/status";
import { useRunner } from "@/lib/use-runner";
import { SealedValue, useNowSeconds } from "../client-ui";
import type { SealState } from "../client-ui";
import { useFheState } from "../fhe-status";
import { AddressLink, Badge, Button, Card, Field, TxLink, cx, inputClass } from "../ui";
import { RunSteps } from "./run-steps";

type Tab = "overview" | "payments" | "settings";

/** Values decrypted for the handles current at that time: a value is shown only while its handle is unchanged.
 *  `undefined`: this account is not on the handle's ACL (not shared with it). */
interface Plain extends Record<keyof AllowanceRow["handles"], bigint | undefined> {
  handles: AllowanceRow["handles"];
  /** The tripwire state decrypted with the values, when it was on: its handle and the boolean (`undefined`: not
   *  shared with this account). */
  armed?: { handle: Hex; value: bigint | undefined };
}

const ZERO_HANDLE = `0x${"00".repeat(32)}`;
/** The tripwire state is worth decrypting: it is on and has a handle. */
const tripwireOn = (row: AllowanceRow) => row.tripwire.enabled && row.tripwire.armed.toLowerCase() !== ZERO_HANDLE;

const statusTone = (key: StatusKey) => (key === "active" ? "moss" : key === "paused" ? "brass" : "seal");

export function AllowanceCard({ row, owner, walletClient }: { row: AllowanceRow; owner: Address; walletClient: WalletClient }) {
  const [tab, setTab] = useState<Tab>("overview");
  const now = useNowSeconds(15_000);
  const status = allowanceStatus(row, now);
  const period = currentPeriod(row, now);
  const demo = useDemoAgent();
  const isDemo = demo.address?.toLowerCase() === row.agent.toLowerCase();
  const tone = statusTone(status.key);
  const id = row.id.toString();

  return (
    <Card className="overflow-hidden" data-testid={`allowance-${id}`}>
      <div className="flex flex-wrap items-center gap-3 border-b border-line px-5 py-4">
        <h3 className="font-display text-xl">Allowance #{id}</h3>
        <Badge tone={tone}>{status.label}</Badge>
        <span className="text-[13px] text-muted">
          agent <AddressLink address={row.agent} />
          {isDemo && <span className="ml-1 text-[12px] text-seal-ink">(this tab&apos;s demo agent)</span>}
        </span>
        <div role="tablist" aria-label={`Allowance ${id}`} className="ml-auto flex gap-1 rounded-full bg-paper-2 p-1">
          {(["overview", "payments", "settings"] as const).map((t) => (
            <button
              key={t}
              role="tab"
              type="button"
              aria-selected={tab === t}
              aria-controls={`panel-${id}-${t}`}
              id={`tab-${id}-${t}`}
              onClick={() => setTab(t)}
              className={cx("rounded-full px-3 py-1 text-[13px] capitalize", tab === t ? "bg-card text-ink shadow-sm" : "text-muted hover:text-ink")}
            >
              {t}
            </button>
          ))}
        </div>
      </div>
      <div role="tabpanel" id={`panel-${id}-${tab}`} aria-labelledby={`tab-${id}-${tab}`} className="p-5 lg:min-h-[22rem]" data-testid="allowance-panel">
        {tab === "overview" && (
          <Overview role="owner" row={row} account={owner} walletClient={walletClient} periodUsed={period.used} periodEndsAt={period.endsAt} ended={status.key === "revoked" || status.key === "expired" ? status.label : undefined} now={now} />
        )}
        {tab === "payments" && <Payments row={row} owner={owner} walletClient={walletClient} />}
        {tab === "settings" && <Settings row={row} owner={owner} walletClient={walletClient} />}
      </div>
    </Card>
  );
}

/** Read-only card of an allowance shared with `viewer` (the connected wallet): public fields and decryption of the
 *  caps and totals granted to it. No owner actions. */
export function SharedAllowanceCard({ row, viewer, walletClient }: { row: AllowanceRow; viewer: Address; walletClient: WalletClient }) {
  const now = useNowSeconds(15_000);
  const status = allowanceStatus(row, now);
  const period = currentPeriod(row, now);
  const id = row.id.toString();
  return (
    <Card className="overflow-hidden" data-testid={`shared-allowance-${id}`}>
      <div className="flex flex-wrap items-center gap-3 border-b border-line px-5 py-4">
        <h3 className="font-display text-xl">Allowance #{id}</h3>
        <Badge tone={statusTone(status.key)}>{status.label}</Badge>
        <Badge tone="neutral">Viewer · read-only</Badge>
        <span className="text-[13px] text-muted">
          owner <AddressLink address={row.owner} />
        </span>
        <span className="text-[13px] text-muted">
          agent <AddressLink address={row.agent} />
        </span>
      </div>
      <div className="p-5">
        <Overview role="viewer" row={row} account={viewer} walletClient={walletClient} periodUsed={period.used} periodEndsAt={period.endsAt} ended={status.key === "revoked" || status.key === "expired" ? status.label : undefined} now={now} />
      </div>
    </Card>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="text-[12px] text-muted">{label}</dt>
      <dd className="mt-0.5 text-[14px] text-ink">{children}</dd>
    </div>
  );
}

function Overview({
  role,
  row,
  account,
  walletClient,
  periodUsed,
  periodEndsAt,
  ended,
  now,
}: {
  /** "owner": the connected wallet owns the allowance; "viewer": it is one of its viewers. */
  role: "owner" | "viewer";
  row: AllowanceRow;
  /** The connected wallet: it signs the decryption permit. */
  account: Address;
  walletClient: WalletClient;
  periodUsed: number;
  periodEndsAt: number;
  /** "Revoked" or "Expired": no period starts again. */
  ended?: string;
  now: number;
}) {
  const run = useRunner();
  const qc = useQueryClient();
  const [plain, setPlain] = useState<Plain>();
  const fields: { key: keyof AllowanceRow["handles"]; label: string; note?: string }[] = [
    { key: "perTxCap", label: "Per-payment cap" },
    { key: "periodCap", label: `Budget ${perPeriodPhrase(row.periodLength)}` },
    { key: "spentInPeriod", label: "Spent this period", note: row.periodElapsed ? "last period; resets at the next payment" : undefined },
    { key: "lifetimeSpent", label: "Spent in total" },
  ];
  const sealState = (k: keyof AllowanceRow["handles"]): SealState =>
    plain && plain.handles[k] === row.handles[k] ? (plain[k] === undefined ? "denied" : "revealed") : run.busy ? "decrypting" : "sealed";
  const stale = plain && (fields.some((f) => plain.handles[f.key] !== row.handles[f.key]) || (plain.armed !== undefined && plain.armed.handle !== row.tripwire.armed));
  // Set while this account's permit is alive: until the console is left, the page reloads or the wallet changes. The card
  // uses it to explain hidden values and that decrypting them again needs no signature.
  const flagKey = `allowance:${row.id}`;
  const decryptedBefore = !plain && wasDecrypted(account, flagKey);

  return (
    <div className="grid gap-6 lg:grid-cols-[1fr_1.1fr]">
      <div>
        <p className="font-mono text-[11px] uppercase tracking-[0.16em] text-muted">Public on chain</p>
        <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-3">
          <Fact label="Payments this period">
            <span className="tabular" data-testid="payments-used">
              {periodUsed} of {row.maxPaymentsPerPeriod}
            </span>
          </Fact>
          <Fact label="Period resets">{ended ? <span className="text-muted">Never ({ended.toLowerCase()})</span> : relativeTime(periodEndsAt, now)}</Fact>
          <Fact label="Expires">{formatDate(row.expiry)}</Fact>
          <Fact label="Merchant allowlist">{row.allowlistEnabled ? "On" : "Off (any merchant)"}</Fact>
          <Fact label="Tripwire">
            <span data-testid="tripwire-public">{row.tripwire.enabled ? "On (whether it tripped is encrypted)" : "Off"}</span>
          </Fact>
          <Fact label="Viewers">{row.viewers.length === 0 ? "None" : row.viewers.map((v) => <AddressLink key={v} address={v} />)}</Fact>
          <Fact label="Owner">
            <AddressLink address={row.owner} />
          </Fact>
        </dl>
      </div>
      <div className="rounded-xl bg-paper-2/70 p-4">
        <div className="flex items-center justify-between gap-3">
          <p className="font-mono text-[11px] uppercase tracking-[0.16em] text-seal">
            {role === "owner" ? "Encrypted · only you and viewers can decrypt" : "Encrypted · the owner and its viewers can decrypt"}
          </p>
        </div>
        <dl className="mt-3 space-y-2.5">
          {fields.map((f) => (
            <div key={f.key} className="flex items-center justify-between gap-3">
              <dt className="text-[13px] text-ink-2">
                {f.label}
                {f.note && plain && <span className="block text-[11px] text-muted">{f.note}</span>}
              </dt>
              <dd data-testid={`value-${f.key}`}>
                <SealedValue
                  handle={row.handles[f.key]}
                  state={sealState(f.key)}
                  value={plain?.[f.key] !== undefined ? formatToken(plain[f.key]!) : undefined}
                  unit={TOKEN_SYMBOL}
                  deniedLabel="not shared"
                />
              </dd>
            </div>
          ))}
          {tripwireOn(row) && (
            <div className="flex items-center justify-between gap-3">
              <dt className="text-[13px] text-ink-2">
                Tripwire this period
                {plain?.armed && row.periodElapsed && <span className="block text-[11px] text-muted">last period; re-arms at the next payment</span>}
              </dt>
              <dd data-testid="value-tripwire">
                {plain?.armed && plain.armed.handle === row.tripwire.armed && plain.armed.value !== undefined ? (
                  plain.armed.value === 0n ? (
                    <Badge tone="seal">Tripped · payments locked</Badge>
                  ) : (
                    <Badge tone="moss">Armed</Badge>
                  )
                ) : (
                  <SealedValue
                    handle={row.tripwire.armed}
                    state={plain?.armed && plain.armed.handle === row.tripwire.armed ? "denied" : run.busy ? "decrypting" : "sealed"}
                    deniedLabel="not shared"
                  />
                )}
              </dd>
            </div>
          )}
        </dl>
        {row.tripwire.enabled && plain?.armed?.value === 0n && plain.armed.handle === row.tripwire.armed && !row.periodElapsed && (
          <p className="mt-2 text-[12px] text-seal-ink" data-testid="tripwire-tripped-note">
            A payment this period was over a cap, so every later payment this period moves 0. If you did not expect that, someone may be
            probing your caps: check the Payments tab, and pause or revoke. Otherwise re-arm it in Settings or wait for the next period.
          </p>
        )}
        {row.handles.spentInPeriod.toLowerCase() === row.handles.lifetimeSpent.toLowerCase() && (
          <p className="mt-2 text-[12px] text-muted" data-testid="same-handle-note">
            &quot;Spent this period&quot; and &quot;Spent in total&quot; show the same handle: until the period first rolls over both are the
            same sum of the same receipts, and FHEVM derives a handle from the computation, so equal results computed the same way share
            one.
          </p>
        )}
        <div className="mt-4 flex flex-wrap items-center gap-3">
          <Button
            variant="ink"
            size="sm"
            busy={run.busy}
            onClick={() =>
              void run.run(async (ctl) => {
                ctl.step("read", "Reading the current handles from chain");
                const fhe = await ownerFhe(walletClient);
                const decrypt = (hs: Hex[]) => fhe.decryptUint64(hs.map((handle) => ({ handle, contractAddress: ADDRESSES.stipend })));
                if (role === "owner") {
                  const { getEncryptedState, getTripwireState, deployment } = await import("@stipend-protocol/sdk");
                  // Fresh handles, not the cached row: spending and the tripwire change with every payment.
                  const [handles, trip] = await Promise.all([getEncryptedState(publicClient(), deployment, row.id), getTripwireState(publicClient(), deployment, row.id)]);
                  void qc.invalidateQueries({ queryKey: ["allowances", account] });
                  const withTrip = trip.enabled && trip.armed.toLowerCase() !== ZERO_HANDLE;
                  // One request: one permit covers the caps, the spending and the tripwire.
                  const values = await withDecryptSteps(ctl, account, () =>
                    decrypt([handles.perTxCap, handles.periodCap, handles.spentInPeriod, handles.lifetimeSpent, ...(withTrip ? [trip.armed] : [])]),
                  );
                  setPlain({
                    handles,
                    perTxCap: values[0]!,
                    periodCap: values[1]!,
                    spentInPeriod: values[2]!,
                    lifetimeSpent: values[3]!,
                    ...(withTrip ? { armed: { handle: trip.armed, value: values[4] } } : {}),
                  });
                  markDecrypted(account, flagKey);
                  return;
                }
                // Viewer: re-read this allowance only (not the whole viewer scan) and put it in the shared list.
                const fresh = await getAllowanceRow(row.id);
                qc.setQueryData<{ rows: AllowanceRow[]; truncated: boolean }>(["shared", account], (d) => d && { ...d, rows: d.rows.map((r) => (r.id === fresh.id ? fresh : r)) });
                // A value whose handle is not on this wallet's access list shows "not shared" instead of failing the rest.
                const withTrip = tripwireOn(fresh);
                const granted = await withDecryptSteps(ctl, account, () =>
                  decryptGranted({ ...fresh.handles, ...(withTrip ? { armed: fresh.tripwire.armed } : {}) } as Record<string, Hex>, decrypt),
                );
                const values = { perTxCap: granted.perTxCap, periodCap: granted.periodCap, spentInPeriod: granted.spentInPeriod, lifetimeSpent: granted.lifetimeSpent };
                setPlain({ handles: fresh.handles, ...values, ...(withTrip ? { armed: { handle: fresh.tripwire.armed, value: granted.armed } } : {}) });
                const denied = fields.filter((f) => values[f.key] === undefined).length;
                if (denied < fields.length) markDecrypted(account, flagKey);
                if (denied > 0) {
                  throw new Error(
                    `This wallet is not on the access list of ${denied === fields.length ? "these values" : "the values marked \"not shared\""} at the block checked. If the owner has not removed it as a viewer, try again in a moment.`,
                  );
                }
              })
            }
          >
            {(plain && !stale) || decryptedBefore ? "Decrypt again" : tripwireOn(row) ? "Decrypt caps, spending and tripwire" : "Decrypt caps and spending"}
          </Button>
          {plain && (
            <Button variant="ghost" size="sm" onClick={() => setPlain(undefined)}>
              Hide
            </Button>
          )}
          {stale && <span className="text-[12px] text-brass">Values changed on chain since you decrypted.</span>}
        </div>
        {decryptedBefore && (
          <p className="mt-2 text-[12px] text-ink-2" data-testid="decrypt-cleared-note">
            Decrypted earlier on this page, then hidden. Decrypting again needs no new signature while your decryption permit is valid.
          </p>
        )}
        <p className="mt-2 text-[12px] text-muted">Decrypted values stay in this page&apos;s memory and are cleared, with your permit, when you leave the console, switch wallets or reload.</p>
        <RunSteps steps={run.steps} error={run.error} />
      </div>
    </div>
  );
}

function Payments({ row, owner, walletClient }: { row: AllowanceRow; owner: Address; walletClient: WalletClient }) {
  const q = useQuery({ queryKey: ["payments", row.id.toString()], queryFn: () => listPayments(row.id), refetchInterval: 30_000 });
  const catalog = useCatalog();
  const run = useRunner();
  const [plain, setPlain] = useState<Record<string, bigint>>({});
  const rows = q.data ?? [];
  const undecrypted = rows.filter((p) => plain[p.transferred] === undefined);
  const merchantName = (m: Address) => (catalog.data && catalog.data.payTo.toLowerCase() === m.toLowerCase() ? "demo merchant" : undefined);

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-[13px] text-muted">
          Payment events of this allowance, read from the chain. Each receipt is a ciphertext; the token lets you (the payer) decrypt it.
        </p>
        <div className="flex gap-2">
          <Button size="sm" variant="ghost" onClick={() => void q.refetch()} busy={q.isFetching}>
            Refresh
          </Button>
          {undecrypted.length > 0 && (
            <Button
              size="sm"
              variant="ink"
              busy={run.busy}
              onClick={() =>
                void run.run(async (ctl) => {
                  const fhe = await ownerFhe(walletClient);
                  const items = undecrypted.slice(0, 20);
                  const values = await withDecryptSteps(ctl, owner, () => fhe.decryptUint64(items.map((p) => ({ handle: p.transferred, contractAddress: ADDRESSES.token }))));
                  setPlain((s) => ({ ...s, ...Object.fromEntries(items.map((p, i) => [p.transferred, values[i]!])) }));
                })
              }
            >
              Decrypt receipts{undecrypted.length > 20 ? " (latest 20)" : ""}
            </Button>
          )}
        </div>
      </div>
      <RunSteps steps={run.steps} error={run.error} />
      {q.isPending && <p className="mt-4 text-sm text-muted">Scanning blocks since this allowance was created…</p>}
      {q.isError && <p className="mt-4 text-sm text-seal-ink">Could not read payments: {(q.error as Error).message}</p>}
      {q.data && rows.length === 0 && <p className="mt-4 text-sm text-muted">No payments yet.</p>}
      {rows.length > 0 && (
        <div className="mt-4 overflow-x-auto">
          <table className="w-full min-w-[640px] text-left text-[13px]">
            <thead className="text-[12px] text-muted">
              <tr className="border-b border-line">
                <th className="py-2 pr-3 font-medium">#</th>
                <th className="py-2 pr-3 font-medium">Merchant</th>
                <th className="py-2 pr-3 font-medium">Invoice</th>
                <th className="py-2 pr-3 font-medium">Transaction</th>
                <th className="py-2 font-medium">Receipt</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((p: PaymentRow) => {
                const v = plain[p.transferred];
                return (
                  <tr key={`${p.txHash}-${p.logIndex}`} className="border-b border-line/60 last:border-0">
                    <td className="py-2 pr-3 tabular">{p.paymentIndex}</td>
                    <td className="py-2 pr-3">
                      <AddressLink address={p.merchant} />
                      {merchantName(p.merchant) && <span className="ml-1 text-[11px] text-muted">{merchantName(p.merchant)}</span>}
                    </td>
                    <td className="py-2 pr-3 font-mono text-[12px]">{shortHex(p.invoiceId, 8, 4)}</td>
                    <td className="py-2 pr-3">
                      <TxLink hash={p.txHash} />
                    </td>
                    <td className="py-2" data-testid="receipt">
                      {v === undefined ? (
                        <SealedValue size="sm" handle={p.transferred} state={run.busy ? "decrypting" : "sealed"} />
                      ) : v === 0n ? (
                        <span className="font-mono text-seal-ink">0.00 · refused</span>
                      ) : (
                        <span className="tabular font-mono font-semibold">{formatToken(v)}</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function Settings({ row, owner, walletClient }: { row: AllowanceRow; owner: Address; walletClient: WalletClient }) {
  const qc = useQueryClient();
  const fhe = useFheState();
  const catalog = useCatalog();
  const refresh = () => qc.invalidateQueries({ queryKey: ["allowances", owner] });
  const capsRun = useRunner();
  const stateRun = useRunner();
  const viewerRun = useRunner();
  const merchantRun = useRunner();
  const revokeRun = useRunner();
  const tripRun = useRunner();
  const [tripAction, setTripAction] = useState<"toggle" | "rearm">();
  const [caps, setCaps] = useState({ perTx: "", period: "" });
  const [viewer, setViewer] = useState("");
  const [merchant, setMerchant] = useState("");
  const [removeOperator, setRemoveOperator] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  /** Which viewer / allowlist button started the running action, so only that one shows a spinner. */
  const [viewerAction, setViewerAction] = useState<string>();
  const [merchantAction, setMerchantAction] = useState<string>();
  const demoMerchant = catalog.data?.payTo;
  const demoAllowed = useQuery({
    queryKey: ["merchant-allowed", row.id.toString(), demoMerchant],
    queryFn: () => isMerchantAllowed(row.id, demoMerchant!),
    enabled: !!demoMerchant,
  });
  const terminal = row.revoked;
  const perTx = parseTokenInput(caps.perTx);
  const period = parseTokenInput(caps.period);

  if (terminal) {
    return (
      <div>
        <p className="text-sm text-muted">This allowance is revoked. Revocation is permanent; create a new allowance instead.</p>
        {/* Revoking from this tab: keep its steps and transaction links in view. */}
        <RunSteps steps={revokeRun.steps} error={revokeRun.error} />
      </div>
    );
  }

  return (
    <div className="grid gap-6 lg:grid-cols-2">
      <section aria-labelledby={`caps-${row.id}`} className="rounded-xl border border-line p-4">
        <h4 id={`caps-${row.id}`} className="font-semibold">
          Change caps
        </h4>
        <p className="mt-1 text-[13px] text-muted">New caps are encrypted in your browser. Spending so far is kept.</p>
        <p className="mt-1 text-[12px] text-muted" id={`caps-hint-${row.id}`}>
          Enter both caps: both are replaced together. The current values are encrypted; decrypt them on the Overview tab.
        </p>
        <div className="mt-3 grid grid-cols-2 gap-3">
          <Field label="Per-payment cap" htmlFor={`ptx-${row.id}`}>
            <input id={`ptx-${row.id}`} inputMode="decimal" className={inputClass} value={caps.perTx} onChange={(e) => setCaps((c) => ({ ...c, perTx: e.target.value }))} placeholder="New cap, e.g. 5" aria-describedby={`caps-hint-${row.id}`} />
          </Field>
          <Field label="Budget per period" htmlFor={`pc-${row.id}`}>
            <input id={`pc-${row.id}`} inputMode="decimal" className={inputClass} value={caps.period} onChange={(e) => setCaps((c) => ({ ...c, period: e.target.value }))} placeholder="New budget, e.g. 12" aria-describedby={`caps-hint-${row.id}`} />
          </Field>
        </div>
        <Button
          className="mt-3"
          size="sm"
          variant="seal"
          busy={capsRun.busy}
          disabled={!perTx || !period || fhe.phase !== "ready"}
          onClick={() =>
            void capsRun.run(async (ctl) => {
              ctl.step("encrypt", "Encrypting the new caps in your browser");
              const o = await ownerClient(walletClient, ctl, "cap update");
              await o.updateCaps(row.id, { perTxCap: perTx!, periodCap: period! });
              setCaps({ perTx: "", period: "" });
              await refresh();
            })
          }
        >
          {fhe.phase === "ready" ? "Encrypt and update caps" : "Waiting for encryption keys…"}
        </Button>
        <RunSteps steps={capsRun.steps} error={capsRun.error} />
      </section>

      <section aria-labelledby={`state-${row.id}`} className="rounded-xl border border-line p-4">
        <h4 id={`state-${row.id}`} className="font-semibold">
          Pause
        </h4>
        <p className="mt-1 text-[13px] text-muted">A paused allowance refuses every payment (publicly, with a revert) until you resume it.</p>
        <Button
          className="mt-3"
          size="sm"
          variant="outline"
          busy={stateRun.busy}
          onClick={() =>
            void stateRun.run(async (ctl) => {
              const o = await ownerClient(walletClient, ctl, row.paused ? "unpause" : "pause");
              if (row.paused) await o.unpause(row.id);
              else await o.pause(row.id);
              await refresh();
            })
          }
        >
          {row.paused ? "Resume payments" : "Pause payments"}
        </Button>
        <RunSteps steps={stateRun.steps} error={stateRun.error} />
      </section>

      <section aria-labelledby={`tripwire-${row.id}`} className="rounded-xl border border-line p-4" data-testid="tripwire-settings">
        <h4 id={`tripwire-${row.id}`} className="font-semibold">
          Tripwire (against cap probing)
        </h4>
        <p className="mt-1 text-[13px] text-muted">
          Each receipt is the amount or 0, so an agent or a seller can find a cap by searching. With the tripwire on, the first payment in
          a period that a cap refuses locks the rest of the period: later payments move 0. A prober then gets one refusal per period, so a
          search takes about log<sub>rate+1</sub>(range) periods instead of a few (8 instead of 3 at 10 payments per period). It slows
          probing and warns you, since only you and your viewers can see that it tripped; it does not prevent it. It works best with a low
          payments-per-period limit and the merchant allowlist on. Trade-off: an honest over-cap payment also locks the period.{" "}
          <a className="text-seal-ink underline decoration-seal/40 underline-offset-4" href="/leak-lab#probe-lab">
            See the probes
          </a>
          .
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Badge tone={row.tripwire.enabled ? "moss" : "neutral"}>{row.tripwire.enabled ? "Tripwire on" : "Tripwire off"}</Badge>
          <Button
            size="sm"
            variant="outline"
            disabled={tripRun.busy}
            busy={tripRun.busy && tripAction === "toggle"}
            onClick={() => {
              setTripAction("toggle");
              void tripRun.run(async (ctl) => {
                const o = await ownerClient(walletClient, ctl, row.tripwire.enabled ? "tripwire off" : "tripwire on");
                await o.setTripwire(row.id, !row.tripwire.enabled);
                await refresh();
              });
            }}
          >
            {row.tripwire.enabled ? "Turn off" : "Turn on"}
          </Button>
          {row.tripwire.enabled && (
            <Button
              size="sm"
              variant="ghost"
              disabled={tripRun.busy}
              busy={tripRun.busy && tripAction === "rearm"}
              onClick={() => {
                setTripAction("rearm");
                void tripRun.run(async (ctl) => {
                  const o = await ownerClient(walletClient, ctl, "tripwire re-arm");
                  await o.rearmTripwire(row.id);
                  await refresh();
                });
              }}
            >
              Re-arm for this period
            </Button>
          )}
        </div>
        {row.tripwire.enabled && (
          <p className="mt-2 text-[12px] text-muted">
            Re-arming is a public transaction: an agent watching the chain may guess the tripwire had tripped. A new period re-arms it on its own.
          </p>
        )}
        <RunSteps steps={tripRun.steps} error={tripRun.error} />
      </section>

      <section aria-labelledby={`viewers-${row.id}`} className="rounded-xl border border-line p-4">
        <h4 id={`viewers-${row.id}`} className="font-semibold">
          Viewers (auditors)
        </h4>
        <p className="mt-1 text-[13px] text-muted">
          Up to 3. A viewer can decrypt the current caps and spending, and every later value. Removing one stops sharing new values only: grants
          already made cannot be withdrawn.
        </p>
        <ul className="mt-2 space-y-1">
          {row.viewers.map((v) => (
            <li key={v} className="flex items-center justify-between gap-2 text-[13px]">
              <AddressLink address={v} full />
              <Button
                size="sm"
                variant="ghost"
                disabled={viewerRun.busy}
                busy={viewerRun.busy && viewerAction === `remove-${v}`}
                onClick={() => {
                  setViewerAction(`remove-${v}`);
                  void viewerRun.run(async (ctl) => {
                    const o = await ownerClient(walletClient, ctl, "viewer removal");
                    await o.removeViewer(row.id, v);
                    await refresh();
                  });
                }}
              >
                Remove
              </Button>
            </li>
          ))}
        </ul>
        {row.viewers.length < 3 && (
          <div className="mt-3 flex gap-2">
            <label htmlFor={`viewer-${row.id}`} className="sr-only">
              Viewer address
            </label>
            <input id={`viewer-${row.id}`} className={cx(inputClass, "h-9 font-mono text-[12px]")} placeholder="0x… viewer" value={viewer} onChange={(e) => setViewer(e.target.value)} spellCheck={false} />
            <Button
              size="sm"
              variant="outline"
              disabled={!isAddress(viewer.trim()) || viewerRun.busy}
              busy={viewerRun.busy && viewerAction === "add"}
              onClick={() => {
                setViewerAction("add");
                void viewerRun.run(async (ctl) => {
                  const o = await ownerClient(walletClient, ctl, "viewer");
                  await o.addViewer(row.id, getAddress(viewer.trim()));
                  setViewer("");
                  await refresh();
                });
              }}
            >
              Add
            </Button>
          </div>
        )}
        <RunSteps steps={viewerRun.steps} error={viewerRun.error} />
      </section>

      <section aria-labelledby={`merchants-${row.id}`} className="rounded-xl border border-line p-4">
        <h4 id={`merchants-${row.id}`} className="font-semibold">
          Merchant allowlist
        </h4>
        <p className="mt-1 text-[13px] text-muted">
          When on, the agent can pay only listed merchants. Recommended: it stops an agent from probing its caps by paying itself.
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Badge tone={row.allowlistEnabled ? "moss" : "neutral"}>{row.allowlistEnabled ? "Allowlist on" : "Allowlist off"}</Badge>
          <Button
            size="sm"
            variant="outline"
            disabled={merchantRun.busy}
            busy={merchantRun.busy && merchantAction === "toggle"}
            onClick={() => {
              setMerchantAction("toggle");
              void merchantRun.run(async (ctl) => {
                const o = await ownerClient(walletClient, ctl, "allowlist change");
                await o.setAllowlistEnabled(row.id, !row.allowlistEnabled);
                await refresh();
              });
            }}
          >
            {row.allowlistEnabled ? "Turn off" : "Turn on"}
          </Button>
        </div>
        {demoMerchant && (
          <p className="mt-3 flex flex-wrap items-center gap-2 text-[13px]">
            Demo merchant <AddressLink address={demoMerchant} />:
            <strong>{demoAllowed.data === undefined ? "…" : demoAllowed.data ? "listed" : "not listed"}</strong>
            <Button
              size="sm"
              variant="ghost"
              disabled={merchantRun.busy || demoAllowed.data === undefined}
              busy={merchantRun.busy && merchantAction === "demo"}
              onClick={() => {
                setMerchantAction("demo");
                void merchantRun.run(async (ctl) => {
                  const o = await ownerClient(walletClient, ctl, "allowlist change");
                  await o.setMerchants(row.id, [{ merchant: demoMerchant, allowed: !demoAllowed.data }]);
                  await demoAllowed.refetch();
                });
              }}
            >
              {demoAllowed.data ? "Unlist" : "List it"}
            </Button>
          </p>
        )}
        <div className="mt-3 flex gap-2">
          <label htmlFor={`merchant-${row.id}`} className="sr-only">
            Merchant address
          </label>
          <input id={`merchant-${row.id}`} className={cx(inputClass, "h-9 font-mono text-[12px]")} placeholder="0x… merchant" value={merchant} onChange={(e) => setMerchant(e.target.value)} spellCheck={false} />
          <Button
            size="sm"
            variant="outline"
            disabled={!isAddress(merchant.trim()) || merchantRun.busy}
            busy={merchantRun.busy && merchantAction === "custom"}
            onClick={() => {
              setMerchantAction("custom");
              void merchantRun.run(async (ctl) => {
                const o = await ownerClient(walletClient, ctl, "allowlist change");
                await o.setMerchants(row.id, [{ merchant: getAddress(merchant.trim()), allowed: true }]);
                setMerchant("");
                // The address may be the demo merchant: refresh its listed / not listed line.
                if (demoMerchant) await demoAllowed.refetch();
              });
            }}
          >
            List
          </Button>
        </div>
        <RunSteps steps={merchantRun.steps} error={merchantRun.error} />
      </section>

      <section aria-labelledby={`revoke-${row.id}`} className="rounded-xl border border-seal/40 bg-seal-wash/40 p-4 lg:col-span-2">
        <h4 id={`revoke-${row.id}`} className="font-semibold text-seal-ink">
          Revoke
        </h4>
        <p className="mt-1 text-[13px] text-ink-2">
          Permanently disables this allowance. Revoking does not remove Stipend as the operator of your {TOKEN_SYMBOL} (your other allowances need
          it). Tick the box to also remove it: that stops <strong>every</strong> allowance of this wallet and costs a second transaction.
        </p>
        <label className="mt-3 flex items-center gap-2 text-[13px]">
          <input type="checkbox" checked={removeOperator} onChange={(e) => setRemoveOperator(e.target.checked)} className="size-4 accent-[var(--color-seal)]" />
          Also remove Stipend as operator
        </label>
        <div className="mt-3 flex flex-wrap gap-2">
          {!confirmRevoke ? (
            <Button size="sm" variant="outline" className="border-seal/50 text-seal-ink" onClick={() => setConfirmRevoke(true)} disabled={revokeRun.busy}>
              Revoke allowance #{row.id.toString()}…
            </Button>
          ) : (
            <>
              <Button
                size="sm"
                variant="seal"
                busy={revokeRun.busy}
                onClick={() =>
                  void revokeRun.run(async (ctl) => {
                    const o = await ownerClient(walletClient, ctl, "revocation");
                    await o.revoke(row.id, { removeOperator });
                    setConfirmRevoke(false);
                    await Promise.all([refresh(), qc.invalidateQueries({ queryKey: ["operator", owner] })]);
                  })
                }
              >
                Yes, revoke permanently
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setConfirmRevoke(false)} disabled={revokeRun.busy}>
                Cancel
              </Button>
            </>
          )}
        </div>
        <RunSteps steps={revokeRun.steps} error={revokeRun.error} />
      </section>
    </div>
  );
}

export type { Hex };
