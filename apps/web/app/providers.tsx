"use client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { WagmiProvider } from "wagmi";
import { reconnect } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { legacyInjected, loadLastWallet, markReconnectDone, reconnectTarget } from "@/lib/wallets";

type Persist = { persist?: { hasHydrated?: () => boolean } };

/**
 * Reconnects only the wallet chosen last (wagmi's own reconnect-on-mount is off: it would connect EVERY wallet that has
 * authorized the site and make the first one to announce itself current). Runs after wagmi has rehydrated its store
 * and registered the EIP-6963 wallets; if nothing was chosen before, nothing connects until the user picks a wallet.
 */
function ReconnectLastWallet() {
  useEffect(() => {
    let cancelled = false;
    const store = (wagmiConfig as unknown as { _internal: { store: Persist } })._internal.store;
    const hydrated = () => store.persist?.hasHydrated?.() ?? true;
    void (async () => {
      for (let i = 0; i < 60 && !hydrated(); i++) await new Promise((r) => setTimeout(r, 50));
      // wagmi clears hydrated connections right after hydration; let that run first.
      await new Promise((r) => setTimeout(r, 0));
      if (cancelled) return;
      const hasEthereum = typeof (window as unknown as { ethereum?: unknown }).ethereum !== "undefined";
      const target = reconnectTarget(wagmiConfig.connectors, loadLastWallet(), hasEthereum);
      if (!target) {
        wagmiConfig.setState((x) => ({ ...x, connections: new Map(), current: null, status: "disconnected" }));
      } else {
        await reconnect(wagmiConfig, { connectors: [target === "legacy" ? legacyInjected : target] }).catch(() => {});
      }
    })().finally(markReconnectDone);
    return () => {
      cancelled = true;
    };
  }, []);
  return null;
}

export function Providers({ children }: { children: ReactNode }) {
  const [queryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { refetchOnWindowFocus: false, retry: 1, staleTime: 10_000 } } }),
  );
  return (
    <WagmiProvider config={wagmiConfig} reconnectOnMount={false}>
      <QueryClientProvider client={queryClient}>
        <ReconnectLastWallet />
        {children}
      </QueryClientProvider>
    </WagmiProvider>
  );
}
