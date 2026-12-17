// A minimal injected EIP-1193 wallet for Playwright (adapted from apps/browser-check). The page sees `window.ethereum`;
// every request goes to this Node process, which signs with a testnet key read from the gitignored root .env at
// runtime. The key never enters the page, the bundle or any log.
import type { Page } from "@playwright/test";
import { createPublicClient, createWalletClient, http } from "viem";
import type { Hex, TypedDataDefinition } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { bscTestnet } from "viem/chains";

export interface WalletLog {
  method: string;
  ms: number;
  error?: string;
}

export async function injectWallet(page: Page, key: Hex, rpcUrl: string) {
  const account = privateKeyToAccount(key);
  const transport = http(rpcUrl, { timeout: 120_000 });
  const pub = createPublicClient({ chain: bscTestnet, transport });
  const wallet = createWalletClient({ account, chain: bscTestnet, transport });
  const log: WalletLog[] = [];
  const txs: Hex[] = [];

  await page.exposeFunction("__e2eWalletRequest", async (method: string, params: unknown[]) => {
    const t0 = Date.now();
    try {
      let r: unknown;
      switch (method) {
        case "eth_requestAccounts":
        case "eth_accounts":
          r = [account.address];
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
        case "wallet_getPermissions":
          r = [{ parentCapability: "eth_accounts" }];
          break;
        case "wallet_revokePermissions":
          r = null;
          break;
        case "eth_signTypedData_v4": {
          const [from, json] = params as [string, string];
          if (from.toLowerCase() !== account.address.toLowerCase()) throw new Error("unknown account");
          const td = (typeof json === "string" ? JSON.parse(json) : json) as TypedDataDefinition & { types: Record<string, unknown> };
          const types = { ...td.types };
          delete types.EIP712Domain;
          r = await account.signTypedData({ ...td, types } as TypedDataDefinition);
          break;
        }
        case "personal_sign": {
          const [msg] = params as [Hex];
          r = await account.signMessage({ message: { raw: msg } });
          break;
        }
        case "eth_sendTransaction": {
          const [tx] = params as [{ to: Hex; data?: Hex; gas?: Hex; gasPrice?: Hex; value?: Hex }];
          const hash = await wallet.sendTransaction({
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

  await page.addInitScript(() => {
    const w = window as unknown as {
      ethereum: unknown;
      __e2eWalletRequest: (m: string, p: unknown[]) => Promise<{ ok?: unknown; err?: { message: string; code: number } }>;
    };
    w.ethereum = {
      isE2EWallet: true,
      async request({ method, params }: { method: string; params?: unknown[] }) {
        const r = await w.__e2eWalletRequest(method, params ?? []);
        if (r.err) throw Object.assign(new Error(r.err.message), { code: r.err.code });
        return r.ok;
      },
      on() {},
      removeListener() {},
    };
  });

  return { address: account.address, log, txs, pub, wallet };
}
