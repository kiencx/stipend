// Drives the browser check page in headless Chromium. The page sees a plain EIP-1193 provider on `window.ethereum`;
// every request is forwarded to this Node process, which signs with a throwaway testnet key loaded from the
// gitignored .env at runtime. The key never enters the page or the bundle.
//
// Env: STIPEND_BROWSER_PAY=0 skips the paid step (no gas). STIPEND_BROWSER_ALLOWANCE (default 1, the smoke-run
// allowance of the agent key). STIPEND_RELAYER_URL overrides the relayer.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { createPublicClient, createWalletClient, http } from "viem";
import type { Hex, TypedDataDefinition } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { bscTestnet } from "viem/chains";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "../../..");
process.loadEnvFile(join(ROOT, ".env"));

const rpcUrl = process.env.BNB_SMART_CHAIN_TESTNET_RPC_URL || "https://bsc-testnet-rpc.publicnode.com";
const agentKey = process.env.SPIKE_AGENT_PRIVATE_KEY as Hex | undefined;
const merchantAddress = "0x21789dc925Fb23f42998aBA55848F1a9B8b064f3"; // smoke-run merchant (docs/deployment.md)

test("encrypt, pay and user-decrypt in a real browser", async ({ page }) => {
  expect(agentKey, "SPIKE_AGENT_PRIVATE_KEY missing from .env").toBeTruthy();
  const account = privateKeyToAccount(agentKey!);
  const transport = http(rpcUrl, { timeout: 120_000 });
  const pub = createPublicClient({ chain: bscTestnet, transport });
  const wallet = createWalletClient({ account, chain: bscTestnet, transport });
  const g1 = JSON.parse(readFileSync(join(ROOT, "scripts/results/g1-smoke-live.json"), "utf8"));

  const walletLog: { method: string; ms: number; error?: string }[] = [];
  const txs: Hex[] = [];
  await page.exposeFunction("__stipendWalletRequest", async (method: string, params: unknown[]) => {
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
        case "eth_signTypedData_v4": {
          const [from, json] = params as [string, string];
          if (from.toLowerCase() !== account.address.toLowerCase()) throw new Error("unknown account");
          const td = (typeof json === "string" ? JSON.parse(json) : json) as TypedDataDefinition & { types: Record<string, unknown> };
          const { EIP712Domain: _ignored, ...types } = td.types;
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
      walletLog.push({ method, ms: Date.now() - t0 });
      return { ok: r };
    } catch (e) {
      walletLog.push({ method, ms: Date.now() - t0, error: String((e as Error).message).slice(0, 200) });
      return { err: { message: String((e as Error).message).slice(0, 300), code: (e as { code?: number }).code ?? 4001 } };
    }
  });
  await page.addInitScript(() => {
    const w = window as unknown as {
      ethereum: unknown;
      __stipendWalletRequest: (m: string, p: unknown[]) => Promise<{ ok?: unknown; err?: { message: string; code: number } }>;
    };
    w.ethereum = {
      isStipendTestWallet: true,
      async request({ method, params }: { method: string; params?: unknown[] }) {
        const r = await w.__stipendWalletRequest(method, params ?? []);
        if (r.err) throw Object.assign(new Error(r.err.message), { code: r.err.code });
        return r.ok;
      },
      on() {},
      removeListener() {},
    };
  });

  const hosts = new Map<string, { requests: number; failed: number; statuses: Record<string, number> }>();
  const host = (url: string) => {
    try {
      return new URL(url).host;
    } catch {
      return url.slice(0, 40);
    }
  };
  const bump = (url: string) => {
    const h = host(url);
    if (!hosts.has(h)) hosts.set(h, { requests: 0, failed: 0, statuses: {} });
    return hosts.get(h)!;
  };
  page.on("request", (r) => void bump(r.url()).requests++);
  page.on("requestfailed", (r) => {
    const h = bump(r.url());
    h.failed++;
    h.statuses[`failed:${r.failure()?.errorText ?? "?"}`] = (h.statuses[`failed:${r.failure()?.errorText ?? "?"}`] ?? 0) + 1;
  });
  page.on("response", (r) => {
    const h = bump(r.url());
    h.statuses[String(r.status())] = (h.statuses[String(r.status())] ?? 0) + 1;
  });
  const consoleLines: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "error" || m.type() === "warning") consoleLines.push(`${m.type()}: ${m.text().slice(0, 300)}`);
  });
  page.on("pageerror", (e) => consoleLines.push(`pageerror: ${String(e.message).slice(0, 300)}`));

  const pay = process.env.STIPEND_BROWSER_PAY !== "0";
  const qs = new URLSearchParams({
    rpc: rpcUrl,
    receipt: g1.handles.transferredInCap,
    receiptValue: "25000000",
    ...(pay ? { allowance: process.env.STIPEND_BROWSER_ALLOWANCE ?? "1", merchant: merchantAddress, price: "10000" } : {}),
    ...(process.env.STIPEND_RELAYER_URL ? { relayer: process.env.STIPEND_RELAYER_URL } : {}),
  });
  const t0 = Date.now();
  await page.goto(`/?${qs}`);
  await page.waitForFunction(() => (window as unknown as { __stipendCheck?: { done: boolean } }).__stipendCheck?.done, null, {
    timeout: 400_000,
    polling: 1000,
  });
  const result = await page.evaluate(() => (window as unknown as { __stipendCheck: unknown }).__stipendCheck);
  const out = {
    at: new Date().toISOString(),
    mode: process.env.STIPEND_BROWSER_DEV === "1" ? "vite dev server" : "vite build + preview (production bundle)",
    coi: process.env.STIPEND_COI === "1",
    wallKMs: Date.now() - t0,
    result,
    txs,
    walletMethods: walletLog.reduce<Record<string, number>>((a, l) => ((a[l.method] = (a[l.method] ?? 0) + 1), a), {}),
    walletErrors: walletLog.filter((l) => l.error),
    hosts: Object.fromEntries(hosts),
    console: consoleLines.slice(0, 40),
  };
  const dir = join(HERE, "../results");
  mkdirSync(dir, { recursive: true });
  const name = `browser-check${out.mode.startsWith("vite dev") ? "-dev" : ""}${out.coi ? "-coi" : ""}.json`;
  writeFileSync(join(dir, name), JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
  expect((result as { ok: boolean }).ok, "every browser step passed").toBe(true);
});
