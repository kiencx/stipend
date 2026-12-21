// Runs the demo merchant: `pnpm merchant:demo` from the repo root.
//   MERCHANT_PRIVATE_KEY (or SPIKE_MERCHANT_PRIVATE_KEY) in the root .env: the merchant's throwaway key. It only signs
//   the decryption permit; it never needs gas.
//   PORT (default 8402), MERCHANT_PRICE in tokens (default 1.5), MERCHANT_STORE (default .data/invoices.json).
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, http } from "viem";
import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { bscTestnet, createStipendMerchant, DEFAULT_RPC_URL, toBaseUnits } from "@stipend-protocol/sdk";
import { createNodeFhe, FileInvoiceStore } from "@stipend-protocol/sdk/node";
import { createMerchantServer } from "./server.js";

const HERE = dirname(fileURLToPath(import.meta.url));
try {
  process.loadEnvFile(join(HERE, "../../../.env"));
} catch {
  // no .env: rely on the environment
}
const key = (process.env.MERCHANT_PRIVATE_KEY ?? process.env.SPIKE_MERCHANT_PRIVATE_KEY) as Hex | undefined;
if (!key) throw new Error("set MERCHANT_PRIVATE_KEY (or SPIKE_MERCHANT_PRIVATE_KEY) in .env");
const rpcUrl = process.env.BNB_SMART_CHAIN_TESTNET_RPC_URL || DEFAULT_RPC_URL;
const account = privateKeyToAccount(key);
const transport = http(rpcUrl, { timeout: 60_000 });
const publicClient = createPublicClient({ chain: bscTestnet, transport });
const walletClient = createWalletClient({ account, chain: bscTestnet, transport });
const fhe = createNodeFhe({ publicClient, walletClient, rpcUrl });
const merchant = createStipendMerchant({
  publicClient,
  fhe,
  store: new FileInvoiceStore(process.env.MERCHANT_STORE ?? join(HERE, "../.data/invoices.json")),
});
const price = toBaseUnits(process.env.MERCHANT_PRICE ?? "1.5");
const server = createMerchantServer({
  merchant,
  products: [
    {
      path: "/api/data",
      price,
      description: "BNB/USD reference quote",
      data: () => ({ pair: "BNB/USD", price: "612.40", source: "stipend-demo", at: new Date().toISOString() }),
    },
  ],
});
const port = Number(process.env.PORT ?? 8402);
server.listen(port, "127.0.0.1", () => {
  console.log(`merchant ${merchant.payTo} listening on http://127.0.0.1:${port}/api/data (x402-style, scheme stipend-fhe)`);
  void fhe.warmUp().then(() => console.log("FHE client warm"), (e: unknown) => console.error("warm-up failed:", (e as Error).message));
});
