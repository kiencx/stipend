// Minimal injected EIP-1193 wallets for Playwright (adapted from apps/browser-check), announced through EIP-6963. Every
// request goes to this Node process, which signs with testnet keys read from the gitignored root .env at runtime. The
// keys never enter the page, the bundle or any log.
import type { Locator, Page } from "@playwright/test";
import { createPublicClient, createWalletClient, http } from "viem";
import type { Hex, TypedDataDefinition } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { bscTestnet } from "viem/chains";

export interface WalletLog {
  method: string;
  ms: number;
  error?: string;
}

export interface AnnouncedWallet {
  readonly name: string;
  readonly rdns: string;
  /** This wallet's own key. Default: the key passed to `injectWallet`. */
  readonly key?: Hex;
}

/** The wallet the harness announces by default (EIP-6963). */
export const E2E_WALLET: AnnouncedWallet = { name: "E2E Wallet", rdns: "dev.stipend.e2e" };

/** A tiny square icon as a data URI, like real EIP-6963 announcements. */
const ICON = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8" fill="#a8231b"/></svg>').toString("base64")}`;

const unauthorized = () => Object.assign(new Error("The requested method and/or account has not been authorized by the user."), { code: 4100 });

/**
 * Injects one EIP-1193 provider per entry of `wallets`, each announced through EIP-6963 (`eip6963:announceProvider`,
 * also in reply to `eip6963:requestProvider`). `window.ethereum` is the FIRST one, as when several extensions compete
 * for it. Each wallet signs in Node with its own key (default: `key`). Like a real extension, a wallet reveals its
 * account only after `eth_requestAccounts`, and refuses to send or sign before that, or for another account, with
 * EIP-1193 error 4100. `usedBy` records which wallet received each request.
 */
export async function injectWallet(page: Page, key: Hex, rpcUrl: string, wallets: readonly AnnouncedWallet[] = [E2E_WALLET]) {
  const account = privateKeyToAccount(key);
  const transport = http(rpcUrl, { timeout: 120_000 });
  const pub = createPublicClient({ chain: bscTestnet, transport });
  const wallet = createWalletClient({ account, chain: bscTestnet, transport });
  const byRdns = new Map(
    wallets.map((x) => {
      const acct = privateKeyToAccount(x.key ?? key);
      return [x.rdns, { account: acct, client: createWalletClient({ account: acct, chain: bscTestnet, transport }) }] as const;
    }),
  );
  const log: WalletLog[] = [];
  const txs: Hex[] = [];
  const usedBy = new Map<string, string[]>();
  // Kept in Node, so a wallet's authorization survives reloads like a real extension's.
  const authorized = new Set<string>();

  await page.exposeFunction("__e2eWalletRequest", async (method: string, params: unknown[], rdns: string) => {
    const t0 = Date.now();
    usedBy.set(rdns, [...(usedBy.get(rdns) ?? []), method]);
    const me = byRdns.get(rdns)!;
    const mine = (from: string | undefined) => {
      if (!authorized.has(rdns) || (from !== undefined && from.toLowerCase() !== me.account.address.toLowerCase())) throw unauthorized();
    };
    try {
      let r: unknown;
      switch (method) {
        case "eth_requestAccounts":
          authorized.add(rdns);
          r = [me.account.address];
          break;
        case "eth_accounts":
          r = authorized.has(rdns) ? [me.account.address] : [];
          break;
        case "eth_chainId":
          r = "0x61";
          break;
        case "net_version":
          r = "97";
          break;
        case "wallet_switchEthereumChain":
        case "wallet_addEthereumChain":
          r = null;
          break;
        case "wallet_requestPermissions":
          authorized.add(rdns);
          r = [{ parentCapability: "eth_accounts" }];
          break;
        case "wallet_getPermissions":
          r = authorized.has(rdns) ? [{ parentCapability: "eth_accounts" }] : [];
          break;
        case "wallet_revokePermissions":
          authorized.delete(rdns);
          r = null;
          break;
        case "eth_signTypedData_v4": {
          const [from, json] = params as [string, string];
          mine(from);
          const td = (typeof json === "string" ? JSON.parse(json) : json) as TypedDataDefinition & { types: Record<string, unknown> };
          const types = { ...td.types };
          delete types.EIP712Domain;
          r = await me.account.signTypedData({ ...td, types } as TypedDataDefinition);
          break;
        }
        case "personal_sign": {
          const [msg, from] = params as [Hex, string];
          mine(from);
          r = await me.account.signMessage({ message: { raw: msg } });
          break;
        }
        case "eth_sendTransaction": {
          const [tx] = params as [{ from?: string; to: Hex; data?: Hex; gas?: Hex; gasPrice?: Hex; value?: Hex }];
          mine(tx.from);
          const hash = await me.client.sendTransaction({
            to: tx.to,
            ...(tx.data ? { data: tx.data } : {}),
            ...(tx.gas ? { gas: BigInt(tx.gas) } : {}),
            ...(tx.value ? { value: BigInt(tx.value) } : {}),
            gasPrice: tx.gasPrice ? BigInt(tx.gasPrice) : 120_000_000n,
          });
          txs.push(hash);
          r = hash;
          break;
        }
        default:
          r = await pub.request({ method: method as "eth_call", params: params as never });
      }
      log.push({ method, ms: Date.now() - t0 });
      return { ok: r };
    } catch (e) {
      log.push({ method, ms: Date.now() - t0, error: String((e as Error).message).slice(0, 200) });
      return { err: { message: String((e as Error).message).slice(0, 300), code: (e as { code?: number }).code ?? 4001 } };
    }
  });

  await page.addInitScript(
    ({ wallets, icon }) => {
      const w = window as unknown as {
        ethereum: unknown;
        __e2eWalletRequest: (m: string, p: unknown[], rdns: string) => Promise<{ ok?: unknown; err?: { message: string; code: number } }>;
      };
      const details = wallets.map((info, i) => ({
        info: { uuid: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, name: info.name, icon, rdns: info.rdns },
        provider: {
          isE2EWallet: true,
          async request({ method, params }: { method: string; params?: unknown[] }) {
            const r = await w.__e2eWalletRequest(method, params ?? [], info.rdns);
            if (r.err) throw Object.assign(new Error(r.err.message), { code: r.err.code });
            return r.ok;
          },
          on() {},
          removeListener() {},
        },
      }));
      w.ethereum = details[0]!.provider;
      const announce = () => {
        for (const d of details) window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: Object.freeze({ ...d }) }));
      };
      window.addEventListener("eip6963:requestProvider", announce);
      announce();
    },
    { wallets: wallets.map((x) => ({ name: x.name, rdns: x.rdns })), icon: ICON },
  );

  return { address: account.address, log, txs, pub, wallet, usedBy };
}

/** Opens the wallet picker (the button inside `scope`) and connects the wallet called `name`. */
export async function connectWallet(scope: Locator, page: Page, name = E2E_WALLET.name) {
  await scope.getByRole("button", { name: "Connect wallet" }).click();
  await page.getByTestId("wallet-picker").getByRole("menuitem", { name }).click();
}
