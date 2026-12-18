"use client";
// Client-side UI pieces: live elapsed timers, step rows, sealed values, copy button.
import { useEffect, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { formatMs } from "@/lib/format";
import { SealGlyph, Spinner, TxLink, cx } from "./ui";

/** Re-renders every `ms` while `active`. */
export function useTicker(active: boolean, ms = 250): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [active, ms]);
  return now;
}

export function Elapsed({ startedAt, endedAt, className }: { startedAt: number | undefined; endedAt?: number | undefined; className?: string }) {
  const now = useTicker(startedAt !== undefined && endedAt === undefined);
  if (startedAt === undefined) return null;
  return <span className={cx("tabular font-mono text-[12px]", className)}>{formatMs((endedAt ?? now) - startedAt)}</span>;
}

export type RowStatus = "pending" | "running" | "done" | "failed" | "skipped" | "warn";

export function StatusDot({ status }: { status: RowStatus }) {
  if (status === "running") return <Spinner className="size-4 text-brass" />;
  const map: Record<Exclude<RowStatus, "running">, string> = {
    pending: "border-line-2 bg-transparent",
    done: "border-moss bg-moss",
    failed: "border-seal bg-seal",
    skipped: "border-line-2 bg-paper-2",
    warn: "border-brass bg-brass",
  };
  return (
    <span aria-hidden className={cx("grid size-4 place-items-center rounded-full border-2", map[status])}>
      {status === "done" && (
        <svg viewBox="0 0 12 12" className="size-2.5 text-white">
          <path d="M2.5 6.2l2.2 2.2 4.8-4.9" stroke="currentColor" strokeWidth="1.8" fill="none" strokeLinecap="round" />
        </svg>
      )}
      {status === "failed" && (
        <svg viewBox="0 0 12 12" className="size-2.5 text-white">
          <path d="M3.5 3.5l5 5M8.5 3.5l-5 5" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
        </svg>
      )}
    </span>
  );
}

const STATUS_TEXT: Record<RowStatus, string> = {
  pending: "waiting",
  running: "in progress",
  done: "done",
  failed: "failed",
  skipped: "skipped",
  warn: "needs attention",
};

/** One step of a multi-step action, with its own state and elapsed time. */
export function StepRow({
  status,
  label,
  startedAt,
  endedAt,
  detail,
  txHash,
  dark,
  typical,
}: {
  status: RowStatus;
  label: ReactNode;
  startedAt?: number | undefined;
  endedAt?: number | undefined;
  detail?: ReactNode;
  txHash?: string | undefined;
  dark?: boolean;
  /** Typical duration, shown while the step waits or runs. */
  typical?: string | undefined;
}) {
  return (
    <li className="flex gap-3 py-2">
      <div className="pt-0.5">
        <StatusDot status={status} />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3">
          <p className={cx("text-sm font-medium", status === "pending" || status === "skipped" ? (dark ? "text-night-muted" : "text-muted") : dark ? "text-night-text" : "text-ink")}>
            {label}
            <span className="sr-only"> ({STATUS_TEXT[status]})</span>
          </p>
          <span className="flex items-baseline gap-2">
            {typical && (status === "running" || status === "pending") && (
              <span className={cx("text-[11px]", dark ? "text-night-muted" : "text-muted")}>{typical}</span>
            )}
            <Elapsed startedAt={startedAt} endedAt={endedAt} className={dark ? "text-night-muted" : "text-muted"} />
          </span>
        </div>
        {(detail || txHash) && (
          <p className={cx("mt-0.5 break-words text-[13px]", dark ? "text-night-muted" : "text-muted")}>
            {detail}
            {txHash && (
              <>
                {detail ? " · " : ""}
                <TxLink hash={txHash} />
              </>
            )}
          </p>
        )}
      </div>
    </li>
  );
}

export type SealState = "sealed" | "decrypting" | "revealed" | "denied";

/** An encrypted value: its handle while sealed, its plaintext (held in memory) once the viewer decrypted it. */
export function SealedValue({
  handle,
  state,
  value,
  unit,
  size = "md",
  deniedLabel = "not entitled",
}: {
  handle: string;
  state: SealState;
  value?: ReactNode;
  unit?: string;
  size?: "sm" | "md";
  /** Shown in the "denied" state. */
  deniedLabel?: string;
}) {
  if (state === "revealed") {
    return (
      <span className="inline-flex items-baseline gap-1.5" title={`Decrypted in this browser; handle ${handle}`}>
        <span className={cx("tabular font-mono font-semibold text-ink", size === "md" ? "text-lg" : "text-sm")}>{value}</span>
        {unit && <span className="text-[12px] text-muted">{unit}</span>}
      </span>
    );
  }
  return (
    <span
      className={cx(
        "inline-flex items-center gap-1.5 rounded-md border font-mono",
        size === "md" ? "px-2 py-1 text-[12px]" : "px-1.5 py-0.5 text-[11px]",
        state === "denied" ? "border-seal/40 bg-seal-wash text-seal-ink" : "border-ink/80 bg-ink text-night-text",
      )}
      title={`Encrypted handle ${handle}`}
    >
      {state === "decrypting" ? <Spinner className="size-3" /> : <SealGlyph className="size-3.5 text-seal-2" />}
      <span>{state === "denied" ? deniedLabel : `${handle.slice(0, 12)}…`}</span>
      <span className="sr-only">{state === "decrypting" ? " (decrypting)" : " (encrypted)"}</span>
    </span>
  );
}

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="rounded px-1.5 py-0.5 text-[12px] text-muted hover:bg-paper-2 hover:text-ink"
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setDone(true);
          setTimeout(() => setDone(false), 1200);
        });
      }}
    >
      {done ? "Copied" : label}
    </button>
  );
}

/** Current unix time in seconds, refreshed every `ms`. */
export function useNowSeconds(ms = 1000): number {
  const now = useTicker(true, ms);
  return Math.floor(now / 1000);
}

/** True after the first client render (avoids hydration mismatches for wallet- and storage-dependent UI). */
const noopSubscribe = () => () => {};
export function useMounted(): boolean {
  return useSyncExternalStore(noopSubscribe, () => true, () => false);
}
