// Wallet choice for the connect picker. Pure helpers (unit tested in test/wallets.test.ts) plus the remembered choice.
//
// wagmi discovers every browser wallet that announces itself through EIP-6963 (MetaMask, Phantom, Binance Wallet,
// Rabby, OKX...) and adds one connector per wallet, with its id set to the wallet's reverse-DNS name (`io.metamask`).
// The plain `injected()` connector (id "injected") talks to whichever extension owns `window.ethereum`, so it is only
// offered when no wallet announced itself; it is created on demand (`legacyInjected`), never registered statically.
import { injected } from "wagmi/connectors/injected";

/** The generic connector for wallets that do not implement EIP-6963. */
export const legacyInjected = injected({ shimDisconnect: true });

export interface WalletConnectorLike {
  readonly id: string;
  readonly name: string;
  readonly icon?: string | undefined;
  readonly type: string;
}

export interface WalletOption<C extends WalletConnectorLike = WalletConnectorLike> {
  readonly connector: C;
  readonly name: string;
  /** A `data:` image URI announced by the wallet (EIP-6963), or undefined. */
  readonly icon: string | undefined;
  readonly lastUsed: boolean;
}

/** The id of the generic `injected()` connector. */
export const GENERIC_INJECTED_ID = "injected";

/** EIP-6963 icons must be data URIs (the spec says so, and the CSP only allows `data:` images from elsewhere). Any
 *  `data:image/<type>` URI is accepted, whatever its parameters (`;base64`, `;charset=utf-8`, `;utf8`) or the case of
 *  its type, with surrounding whitespace trimmed: an icon is shown in an <img>, where an SVG cannot run scripts. Remote
 *  URLs and other data types are dropped; the picker then shows a neutral wallet glyph. */
export function safeIcon(icon: string | undefined): string | undefined {
  const t = icon?.trim();
  return t && t.length <= 200_000 && /^data:image\/[a-z0-9.+-]+(;[^,]*)?,./i.test(t) ? t : undefined;
}

/**
 * Wallets to offer: every EIP-6963 wallet (deduplicated by id), the last one used first, then by name. A generic
 * injected connector, if one is registered, is never offered here (see `needsLegacyFallback`).
 */
export function walletOptions<C extends WalletConnectorLike>(
  connectors: readonly C[],
  opts: { lastUsedId?: string | null | undefined },
): WalletOption<C>[] {
  const seen = new Set<string>();
  const announced: C[] = [];
  for (const c of connectors) {
    if (c.id === GENERIC_INJECTED_ID || c.type !== "injected" || seen.has(c.id)) continue;
    seen.add(c.id);
    announced.push(c);
  }
  return announced
    .map((c) => ({ connector: c, name: c.name, icon: safeIcon(c.icon), lastUsed: !!opts.lastUsedId && c.id === opts.lastUsedId }))
    .sort((a, b) => (a.lastUsed === b.lastUsed ? a.name.localeCompare(b.name) : a.lastUsed ? -1 : 1));
}

/** Offer the generic "Browser wallet" entry only when no wallet announced itself but a `window.ethereum` exists. */
export function needsLegacyFallback(announcedCount: number, hasWindowEthereum: boolean): boolean {
  return announcedCount === 0 && hasWindowEthereum;
}

/**
 * Which connector to reconnect on page load: ONLY the wallet chosen last in this browser, never every wallet that has
 * authorized the site (wagmi's default reconnects all of them and makes the first announcer current). Undefined when
 * there is no remembered choice or it is no longer installed: the user picks again.
 */
export function reconnectTarget<C extends WalletConnectorLike>(
  connectors: readonly C[],
  lastId: string | null | undefined,
  hasWindowEthereum: boolean,
): C | "legacy" | undefined {
  if (!lastId) return undefined;
  if (lastId === GENERIC_INJECTED_ID) {
    const announced = connectors.some((c) => c.id !== GENERIC_INJECTED_ID && c.type === "injected");
    return needsLegacyFallback(announced ? 1 : 0, hasWindowEthereum) ? "legacy" : undefined;
  }
  return connectors.find((c) => c.id === lastId && c.type === "injected");
}

const LAST_KEY = "stipend.wallet.lastConnector.v1";

/** The connector id chosen last in this browser (public: a wallet's reverse-DNS name). */
export function loadLastWallet(): string | undefined {
  try {
    return localStorage.getItem(LAST_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

export function rememberLastWallet(id: string): void {
  try {
    localStorage.setItem(LAST_KEY, id);
  } catch {
    // storage unavailable
  }
}

/** After "Disconnect": nothing is reconnected on the next load. */
export function forgetLastWallet(): void {
  try {
    localStorage.removeItem(LAST_KEY);
  } catch {
    // storage unavailable
  }
}

// ---- the initial reconnect, as a tiny external store: the UI shows "Wallet…" until it has run ------------------------

let reconnectPending = true;
const reconnectListeners = new Set<() => void>();

export const reconnectStore = {
  subscribe(l: () => void): () => void {
    reconnectListeners.add(l);
    return () => reconnectListeners.delete(l);
  },
  getSnapshot: (): boolean => reconnectPending,
  getServerSnapshot: (): boolean => true,
};

export function markReconnectDone(): void {
  if (!reconnectPending) return;
  reconnectPending = false;
  for (const l of reconnectListeners) l();
}
