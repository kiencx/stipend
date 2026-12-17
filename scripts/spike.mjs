#!/usr/bin/env node
// Stipend feasibility spike: end-to-end check of the non-custodial operator design (see docs/fhevm-spike.md) on BSC testnet (chain 97).
//
//   node spike.mjs --target anvil   # local anvil fork of chain 97: REAL host bytecode (ACL, executor, input verifier,
//                                   # HCU limit, cUSDCMock), REAL relayer input proofs, simulated gas money.
//                                   # Decryption is skipped: the handles never exist on the real chain.
//   node spike.mjs --target live    # the real chain 97. Needs tBNB on DEPLOYER_ADDRESS. Adds user decryption by the
//                                   # merchant and the owner through the relayer, with latency (A2, A6).
//
// Keys come from ../.env (gitignored). The owner is DEPLOYER_PRIVATE_KEY. Agent and merchant keys are throwaway keys
// created on first run and appended to ../.env. No key is ever printed or written to the results file.
//
// Prerequisite: `forge build` in ../contracts (the script deploys out/SpikePay.sol/SpikePay.json).

import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createPublicClient,
  createWalletClient,
  http,
  parseAbi,
  formatEther,
  parseEther,
  decodeErrorResult,
  BaseError,
} from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { bscTestnet as bscViem } from "viem/chains";
import { ZamaSDK, MemoryStorage } from "@zama-fhe/sdk";
import { createConfig } from "@zama-fhe/sdk/viem";
import { node } from "@zama-fhe/sdk/node";
import { bscTestnet } from "@zama-fhe/sdk/chains";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const ENV_PATH = join(ROOT, ".env");

// ---- addresses (Zama's published chain-97 values and the cUSDCMock deployment, re-checked on chain in the spike) ----
const CUSDC = "0xbD875FBC6048461f703691793049Da082CeF9e78";
const USDC = "0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC";
const ACL = "0x9Adac873Ae2f737AF011f0778305Cff0B220ac36";

const args = process.argv.slice(2);
const target = args.includes("--target") ? args[args.indexOf("--target") + 1] : "anvil";
if (!["anvil", "live"].includes(target)) throw new Error("--target must be anvil or live");

// ---- env ----
process.loadEnvFile(ENV_PATH);
function ensureKey(name) {
  if (process.env[name]) return process.env[name];
  const pk = generatePrivateKey();
  appendFileSync(ENV_PATH, `${name}=${pk}\n`);
  process.env[name] = pk;
  return pk;
}
const owner = privateKeyToAccount(process.env.DEPLOYER_PRIVATE_KEY);
const agent = privateKeyToAccount(ensureKey("SPIKE_AGENT_PRIVATE_KEY"));
const merchant = privateKeyToAccount(ensureKey("SPIKE_MERCHANT_PRIVATE_KEY"));

const LIVE_RPC = process.env.BNB_SMART_CHAIN_TESTNET_RPC_URL || "https://bsc-testnet-rpc.publicnode.com";
const RPC = target === "anvil" ? process.env.ANVIL_RPC_URL || "http://127.0.0.1:8545" : LIVE_RPC;

const transport = http(RPC, { timeout: 120_000 });
const pub = createPublicClient({ chain: bscViem, transport });
const wallet = (account) => createWalletClient({ account, chain: bscViem, transport });

// ---- ABIs ----
const usdcAbi = parseAbi([
  "function mint(address to, uint256 amount)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
]);
const cusdcAbi = parseAbi([
  "function wrap(address to, uint256 amount) returns (bytes32)",
  "function setOperator(address operator, uint48 until)",
  "function isOperator(address holder, address spender) view returns (bool)",
  "function confidentialBalanceOf(address) view returns (bytes32)",
]);
const aclAbi = parseAbi(["function persistAllowed(bytes32 handle, address account) view returns (bool)"]);
const artifact = JSON.parse(readFileSync(join(ROOT, "contracts/out/SpikePay.sol/SpikePay.json"), "utf8"));
const spikeAbi = artifact.abi;
const spikeBytecode = artifact.bytecode.object;

// ---- results ----
const results = {
  target,
  rpc: target === "anvil" ? "anvil fork of chain 97" : LIVE_RPC.replace(/\/\/([^/]*@)/, "//"),
  startedAt: new Date().toISOString(),
  addresses: { owner: owner.address, agent: agent.address, merchant: merchant.address, cUSDCMock: CUSDC, ACL },
  steps: [],
  checks: {},
};
const log = (...a) => console.log(`[${target}]`, ...a);
function record(step, data) {
  results.steps.push({ step, ...data });
  log(step, JSON.stringify(data, (_, v) => (typeof v === "bigint" ? v.toString() : v)));
}

// The real HCULimit (v0.5.0, unverified source) packs its state in one ERC-7201 slot, found with a prestate trace of
// getMaxHCUPerTx(). From the low bytes up, six bytes each: block cap, HCU used in the last metered block, that block's
// number, max depth per tx, max HCU per tx. Reading it at a receipt's block gives the HCU the REAL contract metered for
// that block; when our transaction is the only FHE transaction in its block, that is our transaction's HCU.
const HCU_LIMIT = "0x7bDfa66E82659de3e47C6bc69E97B82f7142441E";
const HCU_SLOT = "0xc13af6c514bff8997f30c90003baa82bd02aad978179d1ce58d85c4319ad6500";
async function readHcu(blockNumber) {
  const raw = BigInt(await pub.getStorageAt({ address: HCU_LIMIT, slot: HCU_SLOT, blockNumber }));
  const f = (i) => (raw >> BigInt(48 * i)) & ((1n << 48n) - 1n);
  return { blockCap: f(0), usedInBlock: f(1), meteredBlock: f(2), maxDepthPerTx: f(3), maxPerTx: f(4) };
}

async function send(account, req, label) {
  const t0 = performance.now();
  const hash = await wallet(account).writeContract({ ...req, account, chain: bscViem });
  const rcpt = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
  const ms = Math.round(performance.now() - t0);
  if (rcpt.status !== "success") throw new Error(`${label} reverted: ${hash}`);
  const hcu = await readHcu(rcpt.blockNumber);
  const hcuInBlock = hcu.meteredBlock === rcpt.blockNumber ? hcu.usedInBlock : 0n;
  record(label, { tx: hash, gasUsed: rcpt.gasUsed, block: rcpt.blockNumber, hcuMeteredInBlock: hcuInBlock, ms });
  return rcpt;
}

function makeSdk(account) {
  const config = createConfig({
    chains: [bscTestnet],
    publicClient: createPublicClient({ chain: bscViem, transport: http(LIVE_RPC) }),
    walletClient: createWalletClient({ account, chain: bscViem, transport: http(LIVE_RPC) }),
    storage: new MemoryStorage(),
    relayers: { [bscTestnet.id]: node() },
  });
  return new ZamaSDK(config);
}

async function encrypt(sdk, values, contractAddress, userAddress, label) {
  const t0 = performance.now();
  const r = await sdk.encrypt({
    values: values.map((v) => ({ value: BigInt(v), type: "euint64" })),
    contractAddress,
    userAddress,
  });
  record(label, { handles: r.encryptedValues.length, proofBytes: (r.inputProof.length - 2) / 2, ms: Math.round(performance.now() - t0) });
  return r;
}

async function main() {
  log("RPC chain id", await pub.getChainId());
  // ---- gas money ----
  if (target === "anvil") {
    for (const a of [owner, agent]) await pub.request({ method: "anvil_setBalance", params: [a.address, "0x56BC75E2D63100000"] });
  }
  const ownerBal = await pub.getBalance({ address: owner.address });
  log("owner tBNB", formatEther(ownerBal));
  if (target === "live") {
    const need = parseEther("0.01");
    if (ownerBal < need) {
      console.error(`Owner ${owner.address} has ${formatEther(ownerBal)} tBNB; fund it with at least 0.01 tBNB and rerun.`);
      process.exit(2);
    }
    const agentBal = await pub.getBalance({ address: agent.address });
    if (agentBal < parseEther("0.003")) {
      const hash = await wallet(owner).sendTransaction({ to: agent.address, value: parseEther("0.004"), chain: bscViem });
      await pub.waitForTransactionReceipt({ hash });
      record("fund agent gas", { tx: hash, value: "0.004 tBNB" });
    }
  }

  // ---- owner: mint, wrap ----
  const FUND = 100_000_000n; // 100 USDCMock, 6 decimals
  await send(owner, { address: USDC, abi: usdcAbi, functionName: "mint", args: [owner.address, FUND] }, "USDCMock.mint");
  await send(owner, { address: USDC, abi: usdcAbi, functionName: "approve", args: [CUSDC, FUND] }, "USDCMock.approve");
  await send(owner, { address: CUSDC, abi: cusdcAbi, functionName: "wrap", args: [owner.address, FUND] }, "cUSDCMock.wrap");

  // ---- deploy spike ----
  let t0 = performance.now();
  const deployHash = await wallet(owner).deployContract({ abi: spikeAbi, bytecode: spikeBytecode, args: [CUSDC, owner.address, agent.address], chain: bscViem });
  const deployRcpt = await pub.waitForTransactionReceipt({ hash: deployHash, timeout: 180_000 });
  const spike = deployRcpt.contractAddress;
  results.addresses.spikePay = spike;
  record("deploy SpikePay", { tx: deployHash, gasUsed: deployRcpt.gasUsed, address: spike, ms: Math.round(performance.now() - t0) });

  // ---- operator ----
  const until = BigInt(Math.floor(Date.now() / 1000) + 2 * 86400);
  await send(owner, { address: CUSDC, abi: cusdcAbi, functionName: "setOperator", args: [spike, until] }, "cUSDCMock.setOperator");
  results.checks.isOperator = await pub.readContract({ address: CUSDC, abi: cusdcAbi, functionName: "isOperator", args: [owner.address, spike] });

  // ---- encryption (gasless, real relayer) ----
  const agentSdk = makeSdk(agent);
  const ownerSdk = makeSdk(owner);

  // In-cap payment: amount 25, cap 100, ONE proof for two values (A5).
  const inCap = await encrypt(agentSdk, [25_000_000n, 100_000_000n], spike, agent.address, "encrypt amount+cap (in cap)");
  const payIn = await send(
    agent,
    { address: spike, abi: spikeAbi, functionName: "pay", args: [merchant.address, inCap.encryptedValues[0], inCap.encryptedValues[1], inCap.inputProof] },
    "pay() in cap (A1, A3, A5)",
  );
  const transferredIn = await pub.readContract({ address: spike, abi: spikeAbi, functionName: "lastTransferred" });
  const spentAfterIn = await pub.readContract({ address: spike, abi: spikeAbi, functionName: "spent" });

  // ACL state on the REAL ACL bytecode (A2 at the ACL level).
  const acl = async (h, who) => pub.readContract({ address: ACL, abi: aclAbi, functionName: "persistAllowed", args: [h, who] });
  results.checks.transferredIn = transferredIn;
  results.checks.acl_transferred = {
    merchant: await acl(transferredIn, merchant.address),
    owner: await acl(transferredIn, owner.address),
    token: await acl(transferredIn, CUSDC),
    spikePay: await acl(transferredIn, spike),
    agent: await acl(transferredIn, agent.address),
  };
  results.checks.acl_spent = {
    spikePay: await acl(spentAfterIn, spike),
    owner: await acl(spentAfterIn, owner.address),
    merchant: await acl(spentAfterIn, merchant.address),
    agent: await acl(spentAfterIn, agent.address),
  };
  const merchantBal = await pub.readContract({ address: CUSDC, abi: cusdcAbi, functionName: "confidentialBalanceOf", args: [merchant.address] });
  results.checks.spentHandle = spentAfterIn;
  results.checks.merchantBalanceHandle = merchantBal;
  results.checks.spentCollidesWithMerchantBalance = spentAfterIn.toLowerCase() === merchantBal.toLowerCase();
  log("checks so far", JSON.stringify(results.checks));

  // Over-cap payment: amount 250, cap 100. Must not revert; moves an encrypted zero.
  const overCap = await encrypt(agentSdk, [250_000_000n, 100_000_000n], spike, agent.address, "encrypt amount+cap (over cap)");
  await send(
    agent,
    { address: spike, abi: spikeAbi, functionName: "pay", args: [merchant.address, overCap.encryptedValues[0], overCap.encryptedValues[1], overCap.inputProof] },
    "pay() over cap",
  );
  const transferredOver = await pub.readContract({ address: spike, abi: spikeAbi, functionName: "lastTransferred" });
  const spentAfterOver = await pub.readContract({ address: spike, abi: spikeAbi, functionName: "spent" });

  // A3 negative, simulated against the real bytecode (eth_call, no transaction).
  const a3 = await encrypt(agentSdk, [5_000_000n, 100_000_000n], spike, agent.address, "encrypt amount+cap (A3 probe)");
  try {
    await pub.simulateContract({
      account: agent.address, address: spike, abi: spikeAbi, functionName: "payWithoutTokenAllow",
      args: [merchant.address, a3.encryptedValues[0], a3.encryptedValues[1], a3.inputProof],
    });
    results.checks.A3_withoutTransientGrant = "DID NOT REVERT";
  } catch (e) {
    const data = findRevertData(e);
    let decoded = null;
    try {
      decoded = decodeErrorResult({ abi: parseAbi(["error ACLNotAllowed(bytes32 handle, address account)"]), data });
    } catch {}
    results.checks.A3_withoutTransientGrant = { revertData: data, decoded: decoded ? { name: decoded.errorName, args: decoded.args } : null };
  }
  // A5 negative: proof made for the owner, sent by the agent.
  const wrongUser = await encrypt(ownerSdk, [5_000_000n, 100_000_000n], spike, owner.address, "encrypt for wrong user (A5 probe)");
  try {
    await pub.simulateContract({
      account: agent.address, address: spike, abi: spikeAbi, functionName: "pay",
      args: [merchant.address, wrongUser.encryptedValues[0], wrongUser.encryptedValues[1], wrongUser.inputProof],
    });
    results.checks.A5_wrongUserProof = "DID NOT REVERT";
  } catch (e) {
    results.checks.A5_wrongUserProof = { revertData: findRevertData(e) };
  }

  // ---- full pay() arithmetic: owner sets two caps with one proof, agent pays ----
  const caps = await encrypt(ownerSdk, [50_000_000n, 120_000_000n], spike, owner.address, "encrypt perTx+period caps (owner)");
  await send(owner, { address: spike, abi: spikeAbi, functionName: "setCaps", args: [caps.encryptedValues[0], caps.encryptedValues[1], caps.inputProof] }, "setCaps() (A5 owner side)");
  const full1 = await encrypt(agentSdk, [10_000_000n], spike, agent.address, "encrypt amount (payFull 1)");
  await send(agent, { address: spike, abi: spikeAbi, functionName: "payFull", args: [merchant.address, full1.encryptedValues[0], full1.inputProof] }, "payFull() #1 (A4)");
  const full2 = await encrypt(agentSdk, [20_000_000n], spike, agent.address, "encrypt amount (payFull 2)");
  const payFull2 = await send(agent, { address: spike, abi: spikeAbi, functionName: "payFull", args: [merchant.address, full2.encryptedValues[0], full2.inputProof] }, "payFull() #2 (A4, warm)");
  const transferredFull2 = await pub.readContract({ address: spike, abi: spikeAbi, functionName: "lastTransferred" });

  // ---- decryption (live only): A2 + A6 ----
  if (target === "live") {
    const merchantSdk = makeSdk(merchant);
    results.decryption = {};
    results.decryption.merchant = await timedDecrypt(merchantSdk, [
      { encryptedValue: transferredIn, contractAddress: CUSDC, expect: 25_000_000n, label: "in-cap transferred" },
      { encryptedValue: transferredOver, contractAddress: CUSDC, expect: 0n, label: "over-cap transferred" },
      { encryptedValue: transferredFull2, contractAddress: CUSDC, expect: 20_000_000n, label: "payFull #2 transferred" },
    ], payFull2.blockNumber);
    results.decryption.owner = await timedDecrypt(ownerSdk, [
      { encryptedValue: spentAfterOver, contractAddress: spike, expect: 25_000_000n, label: "spent (owner, via SpikePay)" },
    ], payFull2.blockNumber);
    merchantSdk.terminate?.();
  } else {
    results.decryption = "skipped on anvil: the handles exist only on the local fork, the KMS never saw them";
  }

  agentSdk.terminate?.();
  ownerSdk.terminate?.();
  results.finishedAt = new Date().toISOString();
  const outDir = join(HERE, "results");
  if (!existsSync(outDir)) mkdirSync(outDir);
  const outFile = join(outDir, `spike-${target}.json`);
  writeFileSync(outFile, JSON.stringify(results, (_, v) => (typeof v === "bigint" ? v.toString() : v), 2));
  log("wrote", outFile);
}

async function timedDecrypt(sdk, items, afterBlock) {
  const out = [];
  const t0 = performance.now();
  // Ciphertexts appear some time after the receipt (coprocessor lag): retry until available or 180 s.
  let lastErr;
  for (let attempt = 0; attempt < 36; attempt++) {
    try {
      const res = await sdk.decryption.decryptValues(items.map(({ encryptedValue, contractAddress }) => ({ encryptedValue, contractAddress })));
      for (const it of items) {
        const v = res[it.encryptedValue];
        out.push({ label: it.label, value: v, expected: it.expect, ok: BigInt(v) === it.expect });
      }
      return { ms: Math.round(performance.now() - t0), attempts: attempt + 1, afterBlock, values: out };
    } catch (e) {
      lastErr = e;
      log("decrypt not ready / failed:", e?.name || "", (e?.message || String(e)).slice(0, 200));
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
  return { ms: Math.round(performance.now() - t0), error: String(lastErr?.message || lastErr) };
}

function findRevertData(e) {
  if (e instanceof BaseError) {
    const inner = e.walk((x) => typeof x?.data === "string" && x.data.startsWith("0x"));
    if (inner?.data) return inner.data;
    const raw = e.walk((x) => x?.raw);
    if (raw?.raw) return raw.raw;
  }
  return String(e?.shortMessage || e?.message || e).slice(0, 400);
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
