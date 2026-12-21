// The demo agent's throwaway key. It is generated in this tab, kept ONLY in sessionStorage (cleared when the tab
// closes) and never sent anywhere: the agent signs its transactions and decryption permits locally. Demo only: a real
// agent keeps its key in its own runtime (see the MCP server / SDK docs).
import { createWalletClient } from "viem";
import type { Hex, WalletClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { bscTestnet } from "@stipend-protocol/sdk";
import { chainTransport } from "./transport";

const STORAGE_KEY = "stipend.demoAgentKey.v1";
const EVENT = "stipend:demo-agent";

function valid(k: string | null): k is Hex {
  return !!k && /^0x[0-9a-fA-F]{64}$/.test(k);
}

export function loadDemoAgentKey(): Hex | undefined {
  try {
    const k = sessionStorage.getItem(STORAGE_KEY);
    return valid(k) ? k : undefined;
  } catch {
    return undefined;
  }
}

export function createDemoAgentKey(): Hex {
  const k = generatePrivateKey();
  sessionStorage.setItem(STORAGE_KEY, k);
  window.dispatchEvent(new Event(EVENT));
  return k;
}

export function clearDemoAgentKey(): void {
  sessionStorage.removeItem(STORAGE_KEY);
  window.dispatchEvent(new Event(EVENT));
}

export function demoAgentAddress(key: Hex) {
  return privateKeyToAccount(key).address;
}

export function demoAgentWalletClient(key: Hex): WalletClient {
  return createWalletClient({ account: privateKeyToAccount(key), chain: bscTestnet, transport: chainTransport() });
}

/** The demo agent key of this tab, as a React external store (undefined on the server and when there is none). */
export const demoAgentStore = {
  subscribe: (cb: () => void) => onDemoAgentChange(cb),
  getSnapshot: (): Hex | undefined => loadDemoAgentKey(),
  getServerSnapshot: (): Hex | undefined => undefined,
};

/** Subscribe to key changes in this tab. */
export function onDemoAgentChange(cb: () => void): () => void {
  window.addEventListener(EVENT, cb);
  return () => window.removeEventListener(EVENT, cb);
}
