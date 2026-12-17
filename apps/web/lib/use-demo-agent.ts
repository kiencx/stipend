"use client";
import { useMemo, useSyncExternalStore } from "react";
import type { Address, Hex } from "viem";
import { demoAgentAddress, demoAgentStore } from "./demo-agent";

/** The demo agent's key and address in this tab (re-renders when it is created or forgotten). */
export function useDemoAgent(): { key: Hex | undefined; address: Address | undefined } {
  const key = useSyncExternalStore(demoAgentStore.subscribe, demoAgentStore.getSnapshot, demoAgentStore.getServerSnapshot);
  const address = useMemo(() => (key ? demoAgentAddress(key) : undefined), [key]);
  return { key, address };
}
