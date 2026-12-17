"use client";
// Runs a multi-step async action and records each step's own state and timing for the UI.
import { useCallback, useRef, useState } from "react";
import type { RowStatus } from "@/components/client-ui";
import { errorMessage } from "./format";

export interface RunStep {
  readonly key: string;
  readonly label: string;
  readonly status: RowStatus;
  readonly startedAt?: number;
  readonly endedAt?: number;
  readonly txHash?: string;
  readonly detail?: string;
}

export interface RunControl {
  /** Finishes the running step (if any) and starts `key`. */
  step(key: string, label: string, extra?: { txHash?: string; detail?: string }): void;
  update(key: string, patch: Partial<RunStep>): void;
}

export function useRunner() {
  const [steps, setSteps] = useState<RunStep[]>([]);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [doneAt, setDoneAt] = useState<number>();
  const busyRef = useRef(false);

  const control: RunControl = {
    step(key, label, extra = {}) {
      const now = Date.now();
      setSteps((s) => [
        ...s.map((x) => (x.status === "running" ? { ...x, status: "done" as const, endedAt: now } : x)).filter((x) => x.key !== key),
        { key, label, status: "running", startedAt: now, ...extra },
      ]);
    },
    update(key, patch) {
      setSteps((s) => s.map((x) => (x.key === key ? { ...x, ...patch } : x)));
    },
  };

  const run = useCallback(async <T,>(fn: (c: RunControl) => Promise<T>): Promise<T | undefined> => {
    if (busyRef.current) return undefined;
    busyRef.current = true;
    setBusy(true);
    setError(undefined);
    setDoneAt(undefined);
    setSteps([]);
    try {
      const r = await fn(control);
      const now = Date.now();
      setSteps((s) => s.map((x) => (x.status === "running" ? { ...x, status: "done", endedAt: now } : x)));
      setDoneAt(now);
      return r;
    } catch (e) {
      const now = Date.now();
      setSteps((s) => s.map((x) => (x.status === "running" ? { ...x, status: "failed", endedAt: now } : x)));
      setError(errorMessage(e));
      return undefined;
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const reset = useCallback(() => {
    setSteps([]);
    setError(undefined);
    setDoneAt(undefined);
  }, []);

  return { steps, error, busy, doneAt, run, reset };
}
