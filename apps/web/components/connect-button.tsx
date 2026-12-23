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

/** `connectingNote`: while a connection started elsewhere (the header) waits for the wallet, say so under the button. */
export function ConnectButton({
  size = "sm",
  align = "left",
  connectingNote = false,
  suggestInstall = true,
}: {
  size?: "sm" | "md" | "lg";
  align?: "left" | "right";
  connectingNote?: boolean;
  /** False: render nothing when the browser has no wallet, instead of a link to install one. */
  suggestInstall?: boolean;
}) {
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
  /** The picker was opened by "Disconnect and choose another". */
  const [switching, setSwitching] = useState(false);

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
      if (!suggestInstall) return null;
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
          // A connection is already waiting for the wallet: a second request would only fail as "already pending".
          disabled={status === "connecting"}
          aria-haspopup="menu"
          aria-expanded={popOpen}
          onClick={() => {
            setError(undefined);
            setSwitching(false);
            setPopOpen((o) => !o);
          }}
        >
          Connect wallet
        </Button>
        {popOpen && (
          <div role="menu" aria-label="Choose a wallet" className={cx(popoverClass(align), "top-full")} data-testid="wallet-picker">
            <p className="px-2 pb-1 pt-1 text-[12px] font-medium text-muted">{switching ? "Disconnected. Choose the wallet to connect" : "Choose a wallet"}</p>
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
                        setSwitching(false);
                      } catch (e) {
                        setError(errorMessage(e));
                      } finally {
                        setPending(undefined);
                      }
                    }}
                  >
                    {o.icon ? (
                      // eslint-disable-next-line @next/next/no-img-element -- a data: URI announced by the wallet
                      <img src={o.icon} alt="" width={24} height={24} className="size-6 shrink-0 rounded-md" data-testid="wallet-option-icon" />
                    ) : (
                      <WalletGlyph />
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
            {pending && (
              <p role="status" className="px-2 pt-1 text-[12px] text-brass" data-testid="approve-in-wallet">
                Approve the connection in {options.find((o) => o.key === pending)?.name ?? "your wallet"}. No window? Click the wallet&apos;s icon in
                the browser toolbar.
              </p>
            )}
            {error && (
              <p role="alert" className="px-2 pt-1 text-[12px] text-seal-ink">
                {error}
              </p>
            )}
          </div>
        )}
        {!popOpen && error && <span role="alert" className="max-w-64 text-[12px] text-seal-ink">{error}</span>}
        {connectingNote && status === "connecting" && !pending && (
          <p role="status" className="mt-2 max-w-lg text-sm text-ink-2" data-testid="connecting-note">
            <strong>Approve the connection in your wallet.</strong> If no window appeared, click the wallet&apos;s icon in the browser toolbar.
          </p>
        )}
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
        <span className="whitespace-nowrap font-mono">{shortHex(address)}</span>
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
              // Every connection is closed first (two live connections once sent requests to the wrong wallet); the
              // picker then opens at once, in the disconnected state, to choose the next one.
              await disconnectAll();
              setSwitching(true);
              setPopOpen(true);
            }}
          >
            Disconnect and choose another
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

/** Shown for a wallet that announced no usable icon: a neutral wallet outline, never a made-up logo. */
function WalletGlyph() {
  return (
    <span aria-hidden className="grid size-6 shrink-0 place-items-center rounded-md bg-paper-2 text-ink-2" data-testid="wallet-option-glyph">
      <svg viewBox="0 0 20 20" className="size-4" fill="none" stroke="currentColor" strokeWidth="1.5">
        <rect x="2.5" y="5" width="15" height="11" rx="2" />
        <path d="M5 5V4a1.5 1.5 0 0 1 1.9-1.4L14 4.6" />
        <path d="M13 10.5h4.5" />
        <circle cx="13.5" cy="10.5" r="0.6" fill="currentColor" />
      </svg>
    </span>
  );
}
