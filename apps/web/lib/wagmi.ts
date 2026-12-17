import { createConfig } from "wagmi";
import type { CreateConnectorFn } from "wagmi";
import { bscTestnet } from "wagmi/chains";
import { chainTransport } from "./transport";

/**
 * Browser wallets only, discovered through EIP-6963 (`multiInjectedProviderDiscovery`): one connector per extension
 * that announces itself (MetaMask, Phantom, Binance Wallet, Rabby...), each talking to ITS OWN provider, so the picker
 * can offer each by name and every request goes to the wallet the user chose.
 *
 * There is deliberately no static generic `injected()` connector: it talks to whichever extension owns
 * `window.ethereum` (with several extensions, often not the chosen one, and some route requests to yet another wallet),
 * and wagmi's reconnect would revive it on every load. Wallets that do not announce themselves get it on demand
 * (lib/wallets.ts, `legacyInjected`).
 */
export const wagmiConfig = createConfig({
  chains: [bscTestnet],
  connectors: [] as CreateConnectorFn[],
  multiInjectedProviderDiscovery: true,
  transports: { [bscTestnet.id]: chainTransport() },
  ssr: true,
});

declare module "wagmi" {
  interface Register {
    config: typeof wagmiConfig;
  }
}
