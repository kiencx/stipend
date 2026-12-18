"use client";
import Link from "next/link";
import { useEffect, useSyncExternalStore } from "react";
import { publicClient } from "@/lib/chain";
import { fheStore, startWarmUp } from "@/lib/fhe-runtime";
import { formatMs } from "@/lib/format";
import { useTicker } from "./client-ui";
import { Spinner, cx } from "./ui";

export function useFheState() {
  return useSyncExternalStore(fheStore.subscribe, fheStore.getSnapshot, fheStore.getServerSnapshot);
}

/** Mount on app pages: starts the one-time FHE warm-up in the background. */
export function FheWarmUp() {
  useEffect(() => {
    void startWarmUp(publicClient()).catch(() => {});
  }, []);
  return null;
}

/** Compact status for the header. Below md it shrinks to an icon and a few characters; the full sentence stays
 *  available to screen readers. */
export function FheStatusPill() {
  const s = useFheState();
  const busy = s.phase === "loading" || s.phase === "warming";
  const now = useTicker(busy, 1000);
  if (s.phase === "idle") return null;
  const elapsed = s.startedAt ? Math.max(0, (s.readyAt ?? now) - s.startedAt) : 0;
  return (
    <div
      role="status"
      aria-live="polite"
      className={cx(
        "inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2 py-1 text-[12px] md:gap-2 md:px-3",
        s.phase === "ready" && "border-moss/30 bg-moss-wash text-moss",
        busy && "border-brass/30 bg-brass-wash text-brass",
        s.phase === "error" && "border-seal/30 bg-seal-wash text-seal-ink",
      )}
      title={s.phase === "ready" ? (s.isolated ? "Multi-threaded encryption (cross-origin isolated)" : "Single-threaded encryption") : busy ? "Preparing encryption keys" : undefined}
    >
      {busy ? <Spinner className="size-3" /> : <span aria-hidden className={cx("size-2 rounded-full", s.phase === "ready" ? "bg-moss" : "bg-seal")} />}
      {busy && (
        <>
          <span aria-hidden className="md:hidden">FHE</span>
          <span className="sr-only md:not-sr-only">Preparing encryption keys…</span>
          {/* The counter is visual only: a live region would announce it every second. */}
          <span aria-hidden className="tabular">{Math.round(elapsed / 1000)}s</span>
        </>
      )}
      {s.phase === "ready" && (
        <>
          <span aria-hidden className="md:hidden">FHE</span>
          <span className="sr-only md:not-sr-only">Encryption ready · {formatMs(elapsed)}</span>
        </>
      )}
      {s.phase === "error" && (
        <button type="button" className="underline" title="Encryption keys failed: retry" onClick={() => void startWarmUp(publicClient()).catch(() => {})}>
          {/* Only one label is displayed (and named) at a time, so the accessible name is the visible text. */}
          <span className="md:hidden">
            FHE: retry<span className="sr-only"> (encryption keys failed)</span>
          </span>
          <span className="hidden md:inline">Encryption keys failed: retry</span>
        </button>
      )}
    </div>
  );
}

/** Full-width explanation shown above encrypt actions while the keys load. */
export function FheBanner() {
  const s = useFheState();
  const busy = s.phase === "loading" || s.phase === "warming";
  const now = useTicker(busy, 1000);
  if (s.phase === "ready" || s.phase === "idle") return null;
  const elapsed = s.startedAt ? Math.max(0, now - s.startedAt) : 0;
  return (
    <div role="status" aria-live="polite" className={cx("flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border px-4 py-3 text-sm", busy ? "border-brass/30 bg-brass-wash text-brass" : "border-seal/30 bg-seal-wash text-seal-ink")}>
      {busy ? <Spinner className="size-4" /> : null}
      {busy ? (
        <>
          <strong className="font-semibold">Preparing encryption keys… {Math.round(elapsed / 1000)}s</strong>
          <span>
            Your browser is downloading Zama&apos;s FHE public key and verifying it (
            <Link href="/docs#local" className="underline">
              why
            </Link>
            ). The first time can take up to a
            minute; encrypt buttons unlock when it is done, and stay unlocked as you move between pages.
          </span>
        </>
      ) : (
        <>
          <strong className="font-semibold">Encryption keys could not be loaded.</strong>
          <span>{s.error}</span>
          <button type="button" className="underline" onClick={() => void startWarmUp(publicClient()).catch(() => {})}>
            Retry
          </button>
        </>
      )}
    </div>
  );
}
