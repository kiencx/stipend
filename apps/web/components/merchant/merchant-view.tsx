"use client";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useRef, useState } from "react";
import type { Ledger, LedgerEntry } from "@/lib/server-types";
import { useCatalog } from "@/lib/catalog";
import { TOKEN_SYMBOL } from "@/lib/config";
import { formatDate, formatMs, formatToken, shortHex } from "@/lib/format";
import { apiErrorMessage, ledgerPollDelay } from "@/lib/http";
import { SealedValue } from "../client-ui";
import { AddressLink, Badge, Button, Card, TxLink, cx } from "../ui";

async function fetchLedger(): Promise<Ledger> {
  const r = await fetch("/api/merchant/ledger", { cache: "no-store" });
  if (!r.ok) throw new Error(apiErrorMessage("The merchant's ledger", r.status, await r.json().catch(() => undefined)));
  const l = (await r.json()) as Ledger;
  return { ...l, earlier: l.earlier ?? [] };
}

const hasPending = (l: Ledger | undefined) => !!l && [...l.entries, ...l.earlier].some((e) => e.amount === null);

/** `initial`: the ledger the server rendered into the page, when it was ready in time. */
export function MerchantView({ initial }: { initial?: Ledger | undefined }) {
  const catalog = useCatalog();
  // Poll while the server is still decrypting receipts, backing off (lib/http.ts: 3, 4, 6, 10, 20 s), then every 30 s:
  // one visitor stays well under the site's limit of 30 API requests per minute.
  const pendingPolls = useRef(0);
  const ledger = useQuery({
    queryKey: ["ledger"],
    queryFn: async () => {
      const l = await fetchLedger();
      pendingPolls.current = hasPending(l) ? pendingPolls.current + 1 : 0;
      return l;
    },
    initialData: initial && { ...initial, earlier: initial.earlier ?? [] },
    refetchInterval: (q) => ledgerPollDelay(Math.max(0, pendingPolls.current - 1), hasPending(q.state.data)),
  });
  const l = ledger.data;
  const paid = l?.entries.filter((e) => e.status === "paid").length ?? 0;

  return (
    <div className="space-y-8">
      <div role="note" className="rounded-xl border border-brass/30 bg-brass-wash px-4 py-3 text-[14px] text-ink-2">
        <strong className="text-brass">This is the merchant&apos;s private view, opened to everyone for the demo.</strong> Anyone visiting this
        page sees the amount and the paid/refused outcome of every payment to the demo merchant, <strong>including yours</strong>, next to
        its allowance id; with two known prices that narrows your caps (a refused 8.00 means a cap is below 8). The amounts are decrypted on
        this app&apos;s server with the merchant&apos;s key through the Zama relayer, the same decryption the merchant API does before it
        delivers. On chain every amount is a ciphertext handle (shown beside it). A merchant may disclose its own receipts like this; a real
        one keeps this page behind its own login.
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label={`Revenue (${l && l.shown > 0 ? `${l.entries.filter((e) => e.amount !== null).length} decrypted of ${l.shown} latest` : "latest receipts"})`} value={l ? `${formatToken(BigInt(l.revenue))} ${TOKEN_SYMBOL}` : "…"} testId="revenue" />
        <Stat label="Paid (receipt above 0)" value={l ? String(paid) : "…"} />
        <Stat label="Refused (receipt = 0)" value={l ? String(l.refused) : "…"} />
        <Stat label="Payments in window" value={l ? String(l.totalPayments) : "…"} hint={l ? (l.fromTimestamp ? `since ${formatDate(l.fromTimestamp)}` : `blocks ${l.fromBlock}–${l.toBlock}`) : undefined} />
      </div>

      <Card className="overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-4">
          <div>
            <h2 className="font-semibold">Receipts</h2>
            <p className="text-[13px] text-muted">
              Payment events to <span className="font-mono">{l ? shortHex(l.payTo) : "…"}</span>, newest first.
              {l?.decryptMs ? ` Server decryption of new receipts took ${formatMs(l.decryptMs)}.` : ""}
            </p>
          </div>
          <Button size="sm" variant="ghost" onClick={() => void ledger.refetch()} busy={ledger.isFetching}>
            Refresh
          </Button>
        </div>
        {ledger.isPending && <p className="p-5 text-sm text-muted">Reading the merchant&apos;s payments on the server… Each amount is decrypted once with the merchant&apos;s key (a brand-new receipt can take 10 to 20 s) and kept, so the table usually appears complete.</p>}
        {ledger.isError && <p className="p-5 text-sm text-seal-ink">{(ledger.error as Error).message}</p>}
        {l?.decryptError && <p className="px-5 pt-4 text-[13px] text-brass">Some receipts could not be decrypted yet ({l.decryptError}); refresh in a moment.</p>}
        {l && l.entries.length === 0 && (
          <p className="p-5 text-sm text-muted">
            No payments to this merchant since {l.fromTimestamp ? formatDate(l.fromTimestamp) : `block ${l.fromBlock}`}.
            {l.earlier.length > 0 ? " Earlier receipts are below." : ""} Make one from the{" "}
            <Link href="/app/agent" className="underline">
              demo agent
            </Link>
            .
          </p>
        )}
        {l && l.entries.length > 0 && <ReceiptTable entries={l.entries} />}
        {l && l.earlier.length > 0 && (
          <div className="border-t border-line" data-testid="earlier-receipts">
            <div className="px-5 pb-1 pt-4">
              <h3 className="text-[14px] font-semibold">Earlier receipts</h3>
              <p className="text-[13px] text-muted">
                Recorded payments to this merchant from before the window above (the Leak Lab&apos;s recorded run and an end-to-end run), read
                from their transactions and decrypted the same way. Not counted in the figures above.
              </p>
            </div>
            <ReceiptTable entries={l.earlier} testId="earlier-row" />
          </div>
        )}
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card className="p-5">
          <h2 className="font-semibold">Catalogue</h2>
          <p className="mt-1 text-[13px] text-muted">
            List prices, quoted the same to everyone, are effectively public. A merchant that wants private per-customer quotes issues a separate
            invoice per requester (the SDK&apos;s <code className="font-mono text-[12px]">createInvoice(price)</code>).
          </p>
          <ul className="mt-3 divide-y divide-line">
            {catalog.data?.products.map((p) => (
              <li key={p.slug} className="flex items-baseline justify-between gap-3 py-2 text-[14px]">
                <span>
                  {p.title} <span className="font-mono text-[12px] text-muted">GET {p.path}</span>
                </span>
                <span className="tabular font-mono font-semibold">{p.price}</span>
              </li>
            ))}
          </ul>
          {catalog.data && (
            <p className="mt-3 text-[13px] text-muted">
              Pays to <AddressLink address={catalog.data.payTo} full />
            </p>
          )}
        </Card>
        <InvoiceSample />
      </div>
    </div>
  );
}

function ReceiptTable({ entries, testId = "ledger-row" }: { entries: readonly LedgerEntry[]; testId?: string }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[760px] text-left text-[13px]">
        <thead className="text-[12px] text-muted">
          <tr className="border-b border-line">
            <th className="px-5 py-2 font-medium">Time (UTC)</th>
            <th className="px-3 py-2 font-medium">Allowance</th>
            <th className="px-3 py-2 font-medium">Invoice</th>
            <th className="px-3 py-2 font-medium">Transaction</th>
            <th className="px-3 py-2 font-medium">On chain</th>
            <th className="px-3 py-2 font-medium">Decrypted by merchant</th>
            <th className="px-5 py-2 font-medium">Status</th>
          </tr>
        </thead>
        <tbody>
          {entries.map((e) => (
            <tr key={`${e.txHash}-${e.invoiceId}`} className="border-b border-line/60 last:border-0" data-testid={testId}>
              <td className="px-5 py-2.5 text-muted">{e.timestamp ? formatDate(e.timestamp, { zone: false }) : `block ${e.blockNumber}`}</td>
              <td className="px-3 py-2.5 tabular">#{e.allowanceId}</td>
              <td className="px-3 py-2.5 font-mono text-[12px]">{shortHex(e.invoiceId, 8, 4)}</td>
              <td className="px-3 py-2.5">
                <TxLink hash={e.txHash} />
              </td>
              <td className="px-3 py-2.5">
                <SealedValue size="sm" handle={e.handle} state="sealed" />
              </td>
              <td className="px-3 py-2.5 tabular font-mono font-semibold">{e.amount === null ? "…" : formatToken(BigInt(e.amount))}</td>
              <td className="px-5 py-2.5">
                {e.status === "paid" ? (
                  <Badge tone="moss">{e.product ? `Paid · ${e.product}` : "Paid"}</Badge>
                ) : e.status === "refused" ? (
                  <Badge tone="seal">Refused · 0</Badge>
                ) : (
                  <Badge tone="brass">Decrypting…</Badge>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Stat({ label, value, hint, testId }: { label: string; value: string; hint?: string | undefined; testId?: string }) {
  return (
    <Card className="p-4">
      <p className="text-[12px] text-muted">{label}</p>
      <p className="tabular mt-1 font-display text-2xl" data-testid={testId}>
        {value}
      </p>
      {hint && <p className="mt-1 font-mono text-[11px] text-muted">{hint}</p>}
    </Card>
  );
}

function InvoiceSample() {
  const [body, setBody] = useState<string>();
  const [busy, setBusy] = useState(false);
  return (
    <Card className="p-5">
      <h2 className="font-semibold">Invoices without a database</h2>
      <p className="mt-1 text-[13px] text-muted">
        Each 402 invoice carries a 32-byte secret; only <code className="font-mono text-[12px]">keccak256(secret)</code> goes on chain as the
        invoice id. This merchant keeps no invoice store: the secret itself encodes the price, expiry and allowance under an HMAC only the server
        can make. Anyone who sees a payment on chain still cannot claim its goods without the secret.
      </p>
      <Button
        className="mt-3"
        size="sm"
        variant="outline"
        busy={busy}
        onClick={async () => {
          setBusy(true);
          try {
            const r = await fetch("/api/merchant/quote", { cache: "no-store" });
            const j = (await r.json()) as { invoice?: { secret?: string } };
            if (j.invoice?.secret) j.invoice.secret = "0x•••• (only the requester sees it)";
            setBody(`HTTP ${r.status}\n${JSON.stringify(j, null, 2)}`);
          } finally {
            setBusy(false);
          }
        }}
      >
        Request a sample 402
      </Button>
      {body && <pre className={cx("mt-3 max-h-80 overflow-auto rounded-lg bg-night p-3 font-mono text-[12px] leading-relaxed text-night-text")}>{body}</pre>}
    </Card>
  );
}
