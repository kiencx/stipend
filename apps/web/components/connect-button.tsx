"use client";
import { useEffect, useRef, useState } from "react";
import { useMounted } from "./client-ui";
import { useConnect, useConnection, useConnectors, useDisconnect, useSwitchChain } from "wagmi";
import { CHAIN_ID } from "@/lib/config";
import { errorMessage, shortHex } from "@/lib/format";
import { Button, ExternalLink } from "./ui";

function hasInjected(): boolean {
  return typeof window !== "undefined" && typeof (window as unknown as { ethereum?: unknown }).ethereum !== "undefined";
}

export function ConnectButton({ size = "sm" }: { size?: "sm" | "md" | "lg" }) {
  const { address, chainId, status } = useConnection();
  const connectors = useConnectors();
  const connect = useConnect();
  const switchChain = useSwitchChain();
  const disconnect = useDisconnect();
  const [open, setOpen] = useState(false);
  const mounted = useMounted();
  const [error, setError] = useState<string>();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);

  if (!mounted || status === "reconnecting") {
    return (
      <Button size={size} variant="outline" disabled>
        Wallet…
      </Button>
    );
  }

  if (status !== "connected" || !address) {
    if (!hasInjected()) {
      return (
        <span className="text-[13px] text-muted">
          No browser wallet. <ExternalLink href="https://metamask.io/download/">Install MetaMask</ExternalLink>
        </span>
      );
    }
    return (
      <div className="flex flex-col items-end gap-1">
        <Button
          size={size}
          variant="ink"
          busy={connect.isPending}
          onClick={async () => {
            setError(undefined);
            try {
              await connect.mutateAsync({ connector: connectors[0]!, chainId: CHAIN_ID });
            } catch (e) {
              setError(errorMessage(e));
            }
          }}
        >
          Connect wallet
        </Button>
        {error && <span role="alert" className="max-w-64 text-right text-[12px] text-seal-ink">{error}</span>}
      </div>
    );
  }

  if (chainId !== CHAIN_ID) {
    return (
      <div className="flex flex-col items-end gap-1">
        <Button
          size={size}
          variant="seal"
          busy={switchChain.isPending}
          onClick={async () => {
            setError(undefined);
            try {
              await switchChain.mutateAsync({ chainId: CHAIN_ID });
            } catch (e) {
              setError(errorMessage(e));
            }
          }}
        >
          Switch to BNB testnet
        </Button>
        {error && <span role="alert" className="max-w-64 text-right text-[12px] text-seal-ink">{error}</span>}
      </div>
    );
  }

  return (
    <div ref={ref} className="relative">
      <Button size={size} variant="outline" aria-expanded={open} aria-haspopup="menu" onClick={() => setOpen((o) => !o)} data-testid="wallet-address">
        <span aria-hidden className="size-2 rounded-full bg-moss" />
        <span className="font-mono">{shortHex(address)}</span>
      </Button>
      {open && (
        <div role="menu" className="absolute right-0 z-30 mt-2 w-56 rounded-xl border border-line bg-card p-2 shadow-[var(--shadow-lift)]">
          <p className="px-2 py-1 font-mono text-[11px] break-all text-muted">{address}</p>
          <button
            role="menuitem"
            type="button"
            className="w-full rounded-lg px-2 py-2 text-left text-sm hover:bg-paper-2"
            onClick={() => {
              setOpen(false);
              disconnect.mutate({});
            }}
          >
            Disconnect
          </button>
        </div>
      )}
    </div>
  );
}
