import { createConfig, http } from "wagmi";
import { bscTestnet } from "wagmi/chains";
import { injected } from "wagmi/connectors/injected";
import { RPC_URL } from "./endpoints";

/** Injected wallets only (MetaMask, Rabby, Brave, OKX...). `shimDisconnect` keeps "disconnect" sticky across reloads. */
export const wagmiConfig = createConfig({
  chains: [bscTestnet],
  connectors: [injected({ shimDisconnect: true })],
  transports: { [bscTestnet.id]: http(RPC_URL) },
  ssr: true,
});

declare module "wagmi" {
  interface Register {
    config: typeof wagmiConfig;
  }
}
