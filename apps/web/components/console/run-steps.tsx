"use client";
import type { RunStep } from "@/lib/use-runner";
import { ACTION_TYPICAL } from "@/lib/timings";
import { StepRow } from "../client-ui";

/** The steps of one action, each with its own state and elapsed time, plus the error if it failed. */
export function RunSteps({ steps, error, dark }: { steps: readonly RunStep[]; error?: string | undefined; dark?: boolean }) {
  if (steps.length === 0 && !error) return null;
  return (
    <div aria-live="polite" className="mt-3">
      {steps.length > 0 && (
        <ol className={dark ? "divide-y divide-night-line" : "divide-y divide-line/70"}>
          {steps.map((s) => (
            <StepRow key={s.key} status={s.status} label={s.label} startedAt={s.startedAt} endedAt={s.endedAt} txHash={s.txHash} detail={s.detail} dark={dark} typical={ACTION_TYPICAL[s.key]} />
          ))}
        </ol>
      )}
      {error && (
        <p role="alert" className="mt-2 rounded-lg border border-seal/30 bg-seal-wash px-3 py-2 text-[13px] text-seal-ink">
          {error}
        </p>
      )}
    </div>
  );
}
