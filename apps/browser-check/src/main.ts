// Browser check for the SDK (spike assumption A6, browser half: docs/fhevm-spike.md). Runs in a real browser page:
//   1. connect the injected wallet with @wagmi/core (Playwright injects an EIP-1193 provider; no extension)
//   2. warm up the FHE client (encryption key + Sepolia key verification, transport key pair)
//   3. encrypt a value (input proof from the relayer)
//   4. user-decrypt an existing receipt (EIP-712 permit signed through the wallet)
//   5. pay a fresh invoice through Stipend (encrypt in the browser, tx through the wallet), then decrypt its receipt
// Results go to `window.__stipendCheck` for the Playwright test. No key is in this bundle.
import { connect, createConfig, getPublicClient, getWalletClient, http, injected } from "@wagmi/core";
import { bscTestnet } from "viem/chains";
import type { Address, Hex, PublicClient } from "viem";
import { createStipendAgent, deployment, newInvoiceSecret, STIPEND_SCHEME } from "@stipend-protocol/sdk";
import type { IssuedInvoice } from "@stipend-protocol/sdk";
import { createWebFhe } from "@stipend-protocol/sdk/web";

interface Step {
  name: string;
  ok: boolean;
  ms: number;
  detail?: unknown;
}
interface CheckResult {
  done: boolean;
  ok: boolean;
  env: Record<string, unknown>;
  steps: Step[];
  error?: string;
}

declare global {
  interface Window {
    __stipendCheck: CheckResult;
  }
}

const q = new URLSearchParams(location.search);
const rpcUrl = q.get("rpc") ?? "https://bsc-testnet-rpc.publicnode.com";
const allowanceId = BigInt(q.get("allowance") ?? "0");
const merchant = q.get("merchant") as Address | null;
const oldReceipt = q.get("receipt") as Hex | null;
const oldReceiptValue = q.get("receiptValue");
const payUnits = BigInt(q.get("price") ?? "10000");
const relayerUrl = q.get("relayer") ?? undefined;

const result: CheckResult = {
  done: false,
  ok: false,
  env: {
    userAgent: navigator.userAgent,
    crossOriginIsolated: globalThis.crossOriginIsolated,
    sharedArrayBuffer: typeof SharedArrayBuffer !== "undefined",
    hardwareConcurrency: navigator.hardwareConcurrency,
    origin: location.origin,
    relayerUrl: relayerUrl ?? "preset (https://relayer.testnet.zama.org)",
  },
  steps: [],
};
window.__stipendCheck = result;

const list = document.getElementById("steps")!;
document.getElementById("env")!.textContent = `crossOriginIsolated=${String(result.env.crossOriginIsolated)}`;

async function step<T>(name: string, fn: () => Promise<T>, detail?: (v: T) => unknown): Promise<T> {
  const t0 = performance.now();
  const li = document.createElement("li");
  li.textContent = `${name}…`;
  list.appendChild(li);
  try {
    const v = await fn();
    const ms = Math.round(performance.now() - t0);
    const s: Step = { name, ok: true, ms, ...(detail ? { detail: detail(v) } : {}) };
    result.steps.push(s);
    li.className = "ok";
    li.textContent = `${name}: ${ms} ms ${s.detail !== undefined ? JSON.stringify(s.detail) : ""}`;
    return v;
  } catch (e) {
    const ms = Math.round(performance.now() - t0);
    const err = e as Error & { code?: string; cause?: unknown };
    const causes: string[] = [];
    let c: unknown = err.cause;
    for (let i = 0; i < 4 && c; i++) {
      causes.push(`${(c as Error).name}: ${String((c as Error).message).slice(0, 300)}`);
      c = (c as { cause?: unknown }).cause;
    }
    result.steps.push({ name, ok: false, ms, detail: { name: err.name, code: err.code, message: String(err.message).slice(0, 500), causes } });
    li.className = "fail";
    li.textContent = `${name}: FAILED ${err.name}: ${err.message}`;
    throw e;
  }
}

async function main() {
  const config = createConfig({
    chains: [bscTestnet],
    connectors: [injected()],
    transports: { [bscTestnet.id]: http(rpcUrl) },
  });
  const account = await step("wagmi connect (injected EIP-1193)", async () => {
    const r = await connect(config, { connector: injected(), chainId: bscTestnet.id });
    return r.accounts[0]!;
  }, (a) => a);
  const walletClient = await getWalletClient(config, { chainId: bscTestnet.id, account });
  const publicClient = getPublicClient(config, { chainId: bscTestnet.id }) as unknown as PublicClient;

  const fhe = createWebFhe({ publicClient, walletClient, rpcUrl, ...(relayerUrl ? { relayerUrl } : {}) });
  await step("warmUp (FHE key + Sepolia verification + transport key pair)", () => fhe.warmUp());
  await step("encrypt 1 value (after warm-up)", () => fhe.encryptUint64([1n], deployment.stipend), (r) => ({
    handles: r.handles.length,
    proofBytes: (r.inputProof.length - 2) / 2,
  }));

  if (oldReceipt) {
    await step("user-decrypt an existing receipt (token context, permit signed by the wallet)", async () => {
      const [v] = await fhe.decryptUint64([{ handle: oldReceipt, contractAddress: deployment.token }]);
      if (oldReceiptValue !== null && v !== BigInt(oldReceiptValue)) throw new Error("decrypted value differs from the expected one");
      return v;
    }, () => ({ matchesExpected: oldReceiptValue !== null }));
  }

  if (allowanceId > 0n && merchant) {
    const agent = createStipendAgent({ publicClient, walletClient, fhe, allowanceId });
    const invoice: IssuedInvoice = {
      scheme: STIPEND_SCHEME,
      chainId: 97,
      stipend: deployment.stipend,
      token: deployment.token,
      payTo: merchant,
      ...newInvoiceSecret(),
      price: payUnits.toString(),
      expiresAt: Math.floor(Date.now() / 1000) + 300,
      allowanceId: allowanceId.toString(),
    };
    const paid = await step("agent.pay (encrypt in browser + Stipend.pay via wallet eth_sendTransaction)", () =>
      agent.pay(invoice, { maxPrice: payUnits }), (p) => ({ txHash: p.txHash, block: p.blockNumber.toString(), timings: p.timings }));
    await step("agent decrypts its new receipt (token context)", async () => {
      const v = await agent.decryptReceipt(paid.transferred);
      if (v !== payUnits) throw new Error("receipt does not equal the price");
      return v;
    }, () => ({ equalsPrice: true }));
  }
  fhe.dispose();
}

main().then(
  () => {
    result.ok = result.steps.every((s) => s.ok);
    result.done = true;
    document.getElementById("status")!.textContent = result.ok ? "ALL OK" : "FAILED";
  },
  (e) => {
    result.error = `${(e as Error).name}: ${(e as Error).message}`.slice(0, 500);
    result.done = true;
    document.getElementById("status")!.textContent = `FAILED: ${result.error}`;
  },
);
