#!/usr/bin/env node
// Stipend feasibility spike, A6: latency from a mined pay() receipt to the merchant holding the decrypted `transferred`.
// Reuses the SpikePay deployed by `spike.mjs --target live` (address read from results/spike-live.json).
//   node latency.mjs [runs=3]
// Per run: agent encrypts (relayer) -> pay() mined -> merchant user-decrypts `transferred` through the relayer/KMS.
// Run 1 includes the merchant's one-time transport key pair + EIP-712 permit; later runs reuse them.

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { bscTestnet as bscViem } from "viem/chains";
import { ZamaSDK, MemoryStorage } from "@zama-fhe/sdk";
import { createConfig } from "@zama-fhe/sdk/viem";
import { node } from "@zama-fhe/sdk/node";
import { bscTestnet } from "@zama-fhe/sdk/chains";

const HERE = dirname(fileURLToPath(import.meta.url));
process.loadEnvFile(join(HERE, "..", ".env"));
const RPC = process.env.BNB_SMART_CHAIN_TESTNET_RPC_URL || "https://bsc-testnet-rpc.publicnode.com";
const CUSDC = "0xbD875FBC6048461f703691793049Da082CeF9e78";
const runs = Number(process.argv[2] || 3);

const prev = JSON.parse(readFileSync(join(HERE, "results/spike-live.json"), "utf8"));
const spike = prev.addresses.spikePay;
const abi = JSON.parse(readFileSync(join(HERE, "../contracts/out/SpikePay.sol/SpikePay.json"), "utf8")).abi;

const agent = privateKeyToAccount(process.env.SPIKE_AGENT_PRIVATE_KEY);
const merchant = privateKeyToAccount(process.env.SPIKE_MERCHANT_PRIVATE_KEY);
const pub = createPublicClient({ chain: bscViem, transport: http(RPC, { timeout: 120_000 }) });
const sdkFor = (account) =>
  new ZamaSDK(
    createConfig({
      chains: [bscTestnet],
      publicClient: pub,
      walletClient: createWalletClient({ account, chain: bscViem, transport: http(RPC) }),
      storage: new MemoryStorage(),
      relayers: { [bscTestnet.id]: node() },
    }),
  );
const agentSdk = sdkFor(agent);
const merchantSdk = sdkFor(merchant);
const agentWallet = createWalletClient({ account: agent, chain: bscViem, transport: http(RPC) });

const out = [];
for (let i = 0; i < runs; i++) {
  const amount = BigInt(1_000_000 + i); // 1.00000i cUSDCMock, cap 100
  const t0 = performance.now();
  const enc = await agentSdk.encrypt({
    values: [{ value: amount, type: "euint64" }, { value: 100_000_000n, type: "euint64" }],
    contractAddress: spike,
    userAddress: agent.address,
  });
  const tEnc = performance.now();
  const hash = await agentWallet.writeContract({
    address: spike, abi, functionName: "pay",
    args: [merchant.address, enc.encryptedValues[0], enc.encryptedValues[1], enc.inputProof],
  });
  const rcpt = await pub.waitForTransactionReceipt({ hash });
  const tMined = performance.now();
  const transferred = await pub.readContract({ address: spike, abi, functionName: "lastTransferred", blockNumber: rcpt.blockNumber });
  let value, attempts = 0, err;
  while (attempts < 30) {
    attempts++;
    try {
      value = (await merchantSdk.decryption.decryptValues([{ encryptedValue: transferred, contractAddress: CUSDC }]))[transferred];
      break;
    } catch (e) {
      err = e?.message || String(e);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  const tDec = performance.now();
  const row = {
    run: i + 1, tx: hash, block: rcpt.blockNumber.toString(), gasUsed: rcpt.gasUsed.toString(),
    encryptMs: Math.round(tEnc - t0), submitToMinedMs: Math.round(tMined - tEnc),
    receiptToDecryptedMs: Math.round(tDec - tMined), decryptAttempts: attempts,
    decrypted: value?.toString(), expected: amount.toString(), ok: value === amount, lastError: value === undefined ? err : undefined,
  };
  out.push(row);
  console.log(JSON.stringify(row));
}
agentSdk.terminate?.();
merchantSdk.terminate?.();
writeFileSync(join(HERE, "results/latency-live.json"), JSON.stringify({ spike, at: new Date().toISOString(), runs: out }, null, 2));
process.exit(0);
