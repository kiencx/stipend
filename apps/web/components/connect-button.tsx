"use client";
// Connect button with a wallet picker. Every browser wallet that announces itself through EIP-6963 (MetaMask, Phantom,
// Binance Wallet, Rabby...) is listed by name and icon, so a browser with several extensions does not simply get the one
// that owns `window.ethereum`. The plain injected connector is offered only when no wallet announced itself.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useConnect, useConnection, useConnections, useConnectors, useDisconnect, useSwitchChain } from "wagmi";
import { CHAIN_ID } from "@/lib/config";
import { errorMessage, shortHex } from "@/lib/format";
import { GENERIC_INJECTED_ID, forgetLastWallet, legacyInjected, loadLastWallet, needsLegacyFallback, reconnectStore, rememberLastWallet, safeIcon, walletOptions } from "@/lib/wallets";
import { useMounted } from "./client-ui";
import { Button, ExternalLink, Spinner, cx } from "./ui";

function hasWindowEthereum(): boolean {
  return typeof window !== "undefined" && typeof (window as unknown as { ethereum?: unknown }).ethereum !== "undefined";
}

/** Closes a popover on outside click and Escape. */
function usePopover() {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);
  return { open, setOpen, ref };
}

const popoverClass = (align: "left" | "right") =>
  cx(
    "absolute z-30 mt-2 w-72 max-w-[calc(100vw-2rem)] rounded-xl border border-line bg-card p-2 text-left shadow-[var(--shadow-lift)]",
    align === "right" ? "right-0" : "left-0",
  );

export function ConnectButton({ size = "sm", align = "left" }: { size?: "sm" | "md" | "lg"; align?: "left" | "right" }) {
  const { address, chainId, status, connector: active } = useConnection();
  const connectors = useConnectors();
  const connect = useConnect();
  const switchChain = useSwitchChain();
  const disconnect = useDisconnect();
  const connections = useConnections();
  const reconnectPending = useSyncExternalStore(reconnectStore.subscribe, reconnectStore.getSnapshot, reconnectStore.getServerSnapshot);
  const mounted = useMounted();
  /** Disconnects EVERY connection (several wallets may be connected at once), not only the current one. */
  const disconnectAll = async () => {
    for (const c of connections) await disconnect.mutateAsync({ connector: c.connector }).catch(() => {});
  };
  const { open: popOpen, setOpen: setPopOpen, ref: popRef } = usePopover();
  const [error, setError] = useState<string>();
  const [pending, setPending] = useState<string>();

  if (!mounted || status === "reconnecting" || (reconnectPending && status !== "connected")) {
    return (
      <Button size={size} variant="outline" disabled>
        Wallet…
      </Button>
    );
  }

  if (status !== "connected" || !address) {
    const announced = walletOptions(connectors, { lastUsedId: loadLastWallet() });
    type Choice = { key: string; id: string; name: string; icon: string | undefined; lastUsed: boolean; target: Parameters<typeof connect.mutateAsync>[0]["connector"] };
    const options: Choice[] = announced.map((o) => ({ key: o.connector.uid, id: o.connector.id, name: o.name, icon: o.icon, lastUsed: o.lastUsed, target: o.connector }));
    if (needsLegacyFallback(announced.length, hasWindowEthereum())) {
      options.push({ key: GENERIC_INJECTED_ID, id: GENERIC_INJECTED_ID, name: "Browser wallet", icon: undefined, lastUsed: false, target: legacyInjected });
    }
    if (options.length === 0) {
      return (
        <span className="text-[13px] text-muted">
          No browser wallet. <ExternalLink href="https://metamask.io/download/">Install MetaMask</ExternalLink>
        </span>
      );
    }
    return (
      <div ref={popRef} className={cx("relative flex flex-col gap-1", align === "right" ? "items-end" : "items-start")}>
        <Button
          size={size}
          variant="ink"
          busy={connect.isPending}
          aria-haspopup="menu"
          aria-expanded={popOpen}
          onClick={() => {
            setError(undefined);
            setPopOpen((o) => !o);
          }}
        >
          Connect wallet
        </Button>
        {popOpen && (
          <div role="menu" aria-label="Choose a wallet" className={cx(popoverClass(align), "top-full")} data-testid="wallet-picker">
            <p className="px-2 pb-1 pt-1 text-[12px] font-medium text-muted">Choose a wallet</p>
            <ul>
              {options.map((o) => (
                <li key={o.key}>
                  <button
                    role="menuitem"
                    type="button"
                    disabled={!!pending}
                    className="flex w-full items-center gap-3 rounded-lg px-2 py-2 text-left text-sm hover:bg-paper-2 disabled:opacity-60"
                    data-testid="wallet-option"
                    onClick={async () => {
                      setError(undefined);
                      setPending(o.key);
                      try {
                        await connect.mutateAsync({ connector: o.target, chainId: CHAIN_ID });
                        rememberLastWallet(o.id);
                        setPopOpen(false);
                      } catch (e) {
                        setError(errorMessage(e));
                      } finally {
                        setPending(undefined);
                      }
                    }}
                  >
                    {o.icon ? (
                      // eslint-disable-next-line @next/next/no-img-element -- a data: URI announced by the wallet
                      <img src={o.icon} alt="" width={24} height={24} className="size-6 shrink-0 rounded-md" />
                    ) : (
                      <span aria-hidden className="grid size-6 shrink-0 place-items-center rounded-md bg-paper-2 text-[11px] font-semibold text-ink-2">
                        {o.name.slice(0, 1).toUpperCase()}
                      </span>
                    )}
                    <span className="min-w-0 flex-1 truncate">{o.name}</span>
                    {pending === o.key ? (
                      <Spinner className="size-3.5" />
                    ) : (
                      o.lastUsed && <span className="text-[11px] text-muted">last used</span>
                    )}
                  </button>
                </li>
              ))}
            </ul>
            {error && (
              <p role="alert" className="px-2 pt-1 text-[12px] text-seal-ink">
                {error}
              </p>
            )}
          </div>
        )}
        {!popOpen && error && <span role="alert" className="max-w-64 text-[12px] text-seal-ink">{error}</span>}
      </div>
    );
  }

  const activeName = !active ? "wallet" : active.id === GENERIC_INJECTED_ID ? "browser wallet" : active.name;
  const activeIcon = active && active.id !== GENERIC_INJECTED_ID ? safeIcon(active.icon) : undefined;

  if (chainId !== CHAIN_ID) {
    return (
      <div className={cx("flex flex-col gap-1", align === "right" ? "items-end" : "items-start")}>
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
        {error && <span role="alert" className="max-w-64 text-[12px] text-seal-ink">{error}</span>}
      </div>
    );
  }

  return (
    <div ref={popRef} className="relative">
      <Button
        size={size}
        variant="outline"
        aria-expanded={popOpen}
        aria-haspopup="menu"
        onClick={() => setPopOpen((o) => !o)}
        data-testid="wallet-address"
        title={active ? `Connected with ${activeName}` : undefined}
      >
        {activeIcon ? (
          // eslint-disable-next-line @next/next/no-img-element -- a data: URI announced by the wallet
          <img src={activeIcon} alt={activeName} width={16} height={16} className="size-4 rounded" data-testid="wallet-icon" />
        ) : (
          <span aria-hidden className="size-2 rounded-full bg-moss" />
        )}
        <span className="font-mono">{shortHex(address)}</span>
        <span className="sr-only"> via {activeName}</span>
      </Button>
      {popOpen && (
        <div role="menu" className={popoverClass(align)}>
          <p className="px-2 py-1 font-mono text-[11px] break-all text-muted">{address}</p>
          {active && (
            <p className="px-2 pb-1 text-[12px] text-muted" data-testid="wallet-name">
              via {activeName}
            </p>
          )}
          <button
            role="menuitem"
            type="button"
            className="w-full rounded-lg px-2 py-2 text-left text-sm hover:bg-paper-2"
            onClick={async () => {
              await disconnectAll();
              // The picker opens once disconnected (this component re-renders in the disconnected state).
              setPopOpen(true);
            }}
          >
            Switch wallet
          </button>
          <button
            role="menuitem"
            type="button"
            className="w-full rounded-lg px-2 py-2 text-left text-sm hover:bg-paper-2"
            onClick={async () => {
              setPopOpen(false);
              forgetLastWallet();
              await disconnectAll();
            }}
          >
            Disconnect
          </button>
        </div>
      )}
    </div>
  );
}
