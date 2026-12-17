import { describe, expect, it } from "vitest";
import { needsLegacyFallback, reconnectTarget, safeIcon, walletOptions } from "@/lib/wallets";

const generic = { id: "injected", name: "Injected", type: "injected" };
const icon = "data:image/svg+xml;base64,PHN2Zy8+";
const metamask = { id: "io.metamask", name: "MetaMask", type: "injected", icon };
const phantom = { id: "app.phantom", name: "Phantom", type: "injected", icon };
const binance = { id: "com.binance.wallet", name: "Binance Wallet", type: "injected", icon: "https://example.com/x.png" };

describe("walletOptions", () => {
  it("lists every announced wallet and hides the generic injected connector", () => {
    const o = walletOptions([generic, binance, metamask, phantom], {});
    expect(o.map((x) => x.connector.id)).toEqual(["com.binance.wallet", "io.metamask", "app.phantom"]);
    expect(o.map((x) => x.name)).toEqual(["Binance Wallet", "MetaMask", "Phantom"]);
  });

  it("puts the last used wallet first", () => {
    const o = walletOptions([generic, binance, metamask, phantom], { lastUsedId: "app.phantom" });
    expect(o[0]!.connector.id).toBe("app.phantom");
    expect(o[0]!.lastUsed).toBe(true);
    expect(o.filter((x) => x.lastUsed)).toHaveLength(1);
  });

  it("never offers a generic injected connector; falls back only when nothing announced itself", () => {
    expect(walletOptions([generic], {})).toEqual([]);
    expect(needsLegacyFallback(0, true)).toBe(true);
    expect(needsLegacyFallback(0, false)).toBe(false);
    expect(needsLegacyFallback(2, true)).toBe(false);
  });

  it("deduplicates by id and ignores non-injected connectors", () => {
    const o = walletOptions([metamask, { ...metamask }, { id: "walletConnect", name: "WalletConnect", type: "walletConnect" }], {});
    expect(o.map((x) => x.connector.id)).toEqual(["io.metamask"]);
  });

  it("keeps only data: image icons", () => {
    const o = walletOptions([binance, metamask], {});
    expect(o.find((x) => x.connector.id === "com.binance.wallet")!.icon).toBeUndefined();
    expect(o.find((x) => x.connector.id === "io.metamask")!.icon).toBe(icon);
    expect(safeIcon("data:text/html,<script>")).toBeUndefined();
    expect(safeIcon("data:image/png;base64,AAAA")).toBe("data:image/png;base64,AAAA");
    // Forms real wallets announce: parameters other than base64, an upper-case type, whitespace around the URI.
    expect(safeIcon("data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E")).toBe("data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E");
    expect(safeIcon("data:image/svg+xml;utf8,<svg/>")).toBe("data:image/svg+xml;utf8,<svg/>");
    expect(safeIcon(" data:image/SVG+XML;base64,PHN2Zy8+\n")).toBe("data:image/SVG+XML;base64,PHN2Zy8+");
    expect(safeIcon("data:image/avif;base64,AAAA")).toBe("data:image/avif;base64,AAAA");
    // Still refused: remote URLs, other data types, an empty payload.
    expect(safeIcon("https://wallet.example/icon.svg")).toBeUndefined();
    expect(safeIcon("data:image/svg+xml;base64,")).toBeUndefined();
    expect(safeIcon(undefined)).toBeUndefined();
  });
});


describe("reconnectTarget", () => {
  const generic2 = { id: "injected", name: "Injected", type: "injected" };
  const mm = { id: "io.metamask", name: "MetaMask", type: "injected" };
  const bn = { id: "com.binance.wallet", name: "Binance Wallet", type: "injected" };
  it("reconnects only the remembered wallet, or nothing", () => {
    expect(reconnectTarget([bn, mm], "io.metamask", true)).toBe(mm);
    expect(reconnectTarget([bn, mm], undefined, true)).toBeUndefined();
    expect(reconnectTarget([bn], "io.metamask", true)).toBeUndefined();
  });
  it("the generic connector only when it was chosen and nothing announces itself", () => {
    expect(reconnectTarget([], "injected", true)).toBe("legacy");
    expect(reconnectTarget([generic2], "injected", true)).toBe("legacy");
    expect(reconnectTarget([mm], "injected", true)).toBeUndefined();
    expect(reconnectTarget([], "injected", false)).toBeUndefined();
  });
});
