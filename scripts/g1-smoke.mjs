#!/usr/bin/env node
// Stipend contract smoke run: the deployed Stipend + StipendFaucet end to end (contract rules: contracts/README.md).
//
//   node g1-smoke.mjs --target anvil [--deployments <file>]  # anvil fork of chain 97: REAL host bytecode and REAL relayer
//                                                           # input proofs; decryption skipped (the KMS never sees
//                                                           # handles that exist only on the fork).
//   node g1-smoke.mjs --target live                          # chain 97. Adds user decryption by merchant, owner, agent.
//
// Steps: faucet claim -> setOperator(Stipend, short until) -> createAllowance (encrypted caps, gas forwarded to the
// agent) -> agent pays in cap and over cap -> merchant decrypts receipts -> owner decrypts caps and spending -> agent is
// refused on the caps. Live only: revoke the spike's SpikePay operator, and any operator given with --revoke-operator <addr>
// (e.g. a superseded Stipend), on the deployer wallet.
//
// Exit code: 0 only if every expected value and every expected refusal was observed; 1 otherwise (results are still
// written, with the list in "failures").
//
// Keys come from ../.env (gitignored): DEPLOYER_PRIVATE_KEY (owner), SPIKE_AGENT_PRIVATE_KEY, SPIKE_MERCHANT_PRIVATE_KEY.
// No key is printed or written. Prerequisite: `forge build` in ../contracts and a deployment file
// (script/DeployStipend.s.sol).

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createPublicClient,
  createWalletClient,
  http,
  parseAbi,
  formatEther,
  parseEther,
  parseEventLogs,
  decodeErrorResult,
  keccak256,
  toHex,
  BaseError,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { bscTestnet as bscViem } from "viem/chains";
import { ZamaSDK, MemoryStorage } from "@zama-fhe/sdk";
import { createConfig } from "@zama-fhe/sdk/viem";
import { node } from "@zama-fhe/sdk/node";
import { bscTestnet } from "@zama-fhe/sdk/chains";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const ENV_PATH = join(ROOT, ".env");

const ACL = "0x9Adac873Ae2f737AF011f0778305Cff0B220ac36";
const SPIKE_PAY = "0xe76697191a6c2445a352b83dc73e4ff50a31cefe"; // spike operator to revoke

const args = process.argv.slice(2);
const arg = (name, dflt) => (args.includes(name) ? args[args.indexOf(name) + 1] : dflt);
const target = arg("--target", "anvil");
if (!["anvil", "live"].includes(target)) throw new Error("--target must be anvil or live");
const deploymentsPath = resolve(arg("--deployments", join(ROOT, "contracts/deployments/97.json")));
const revokeOperators = args.flatMap((a, i) => (a === "--revoke-operator" ? [args[i + 1]] : []));

process.loadEnvFile(ENV_PATH);
for (const k of ["DEPLOYER_PRIVATE_KEY", "SPIKE_AGENT_PRIVATE_KEY", "SPIKE_MERCHANT_PRIVATE_KEY"]) {
  if (!process.env[k]) throw new Error(`${k} missing from .env`);
}
const owner = privateKeyToAccount(process.env.DEPLOYER_PRIVATE_KEY);
const agent = privateKeyToAccount(process.env.SPIKE_AGENT_PRIVATE_KEY);
const merchant = privateKeyToAccount(process.env.SPIKE_MERCHANT_PRIVATE_KEY);

const LIVE_RPC = process.env.BNB_SMART_CHAIN_TESTNET_RPC_URL || "https://bsc-testnet-rpc.publicnode.com";
const RPC = target === "anvil" ? process.env.ANVIL_RPC_URL || "http://127.0.0.1:8545" : LIVE_RPC;
const transport = http(RPC, { timeout: 120_000 });
const pub = createPublicClient({ chain: bscViem, transport });
const wallet = (account) => createWalletClient({ account, chain: bscViem, transport });

const dep = JSON.parse(readFileSync(deploymentsPath, "utf8"));
const STIPEND = dep.stipend;
const FAUCET = dep.stipendFaucet;
const CUSDC = dep.token;
const artifact = (name) => JSON.parse(readFileSync(join(ROOT, `contracts/out/${name}.sol/${name}.json`), "utf8")).abi;
const stipendAbi = artifact("Stipend");
const faucetAbi = artifact("StipendFaucet");
const cusdcAbi = parseAbi([
  "function setOperator(address operator, uint48 until)",
  "function isOperator(address holder, address spender) view returns (bool)",
  "function confidentialBalanceOf(address) view returns (bytes32)",
]);
const aclAbi = parseAbi(["function persistAllowed(bytes32 handle, address account) view returns (bool)"]);

const results = {
  target,
  rpc: target === "anvil" ? "anvil fork of chain 97" : LIVE_RPC.replace(/\/\/([^/]*@)/, "//"),
  startedAt: new Date().toISOString(),
  addresses: { owner: owner.address, agent: agent.address, merchant: merchant.address, stipend: STIPEND, faucet: FAUCET, token: CUSDC, ACL },
  steps: [],
  checks: {},
  failures: [],
};
const fail = (what) => {
  results.failures.push(what);
  console.error(`[${target}] FAILED: ${what}`);
};
const log = (...a) => console.log(`[${target}]`, ...a);
const big = (_, v) => (typeof v === "bigint" ? v.toString() : v);
function record(step, data) {
  results.steps.push({ step, ...data });
  log(step, JSON.stringify(data, big));
}

// Real HCULimit (v0.5.0) packed state slot; see docs/fhevm-spike.md "Method".
const HCU_LIMIT = "0x7bDfa66E82659de3e47C6bc69E97B82f7142441E";
const HCU_SLOT = "0xc13af6c514bff8997f30c90003baa82bd02aad978179d1ce58d85c4319ad6500";
async function readHcu(blockNumber) {
  const raw = BigInt(await pub.getStorageAt({ address: HCU_LIMIT, slot: HCU_SLOT, blockNumber }));
  const f = (i) => (raw >> BigInt(48 * i)) & ((1n << 48n) - 1n);
  return { usedInBlock: f(1), meteredBlock: f(2) };
}

async function send(account, req, label) {
  const t0 = performance.now();
  const hash = await wallet(account).writeContract({ ...req, account, chain: bscViem });
  const rcpt = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
  if (rcpt.status !== "success") throw new Error(`${label} reverted: ${hash}`);
  const hcu = await readHcu(rcpt.blockNumber);
  const hcuInBlock = hcu.meteredBlock === rcpt.blockNumber ? hcu.usedInBlock : 0n;
  const fee = rcpt.gasUsed * rcpt.effectiveGasPrice;
  record(label, { tx: hash, block: rcpt.blockNumber, gasUsed: rcpt.gasUsed, feeTBNB: formatEther(fee), hcuMeteredInBlock: hcuInBlock, ms: Math.round(performance.now() - t0) });
  return rcpt;
}

function findRevertData(e) {
  if (e instanceof BaseError) {
    const inner = e.walk((x) => typeof x?.data === "string" && x.data.startsWith("0x"));
    if (inner?.data) return inner.data;
  }
  return String(e?.shortMessage || e?.message || e).slice(0, 300);
}

async function expectRevert(account, req, label, expectedError) {
  try {
    await pub.simulateContract({ ...req, account: account.address });
    results.checks[label] = "DID NOT REVERT";
  } catch (e) {
    const data = findRevertData(e);
    let decoded = null;
    try {
      const d = decodeErrorResult({ abi: stipendAbi, data });
      decoded = { name: d.errorName, args: d.args };
    } catch {}
    results.checks[label] = { revertData: data, decoded };
  }
  if (results.checks[label]?.decoded?.name !== expectedError) fail(`${label}: expected ${expectedError}`);
  log(label, JSON.stringify(results.checks[label], big));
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

async function encrypt(sdk, values, userAddress, label) {
  const t0 = performance.now();
  const r = await sdk.encrypt({ values: values.map((v) => ({ value: BigInt(v), type: "euint64" })), contractAddress: STIPEND, userAddress });
  record(label, { handles: r.encryptedValues.length, ms: Math.round(performance.now() - t0) });
  return r;
}

async function decryptRetry(sdk, items, label) {
  const t0 = performance.now();
  let lastErr;
  for (let attempt = 1; attempt <= 36; attempt++) {
    try {
      const res = await sdk.decryption.decryptValues(items.map(({ h, ctx }) => ({ encryptedValue: h, contractAddress: ctx })));
      const values = items.map((it) => ({ label: it.label, value: res[it.h], expected: it.expect, ok: BigInt(res[it.h]) === it.expect }));
      const out = { ms: Math.round(performance.now() - t0), attempts: attempt, values };
      log(label, JSON.stringify(out, big));
      for (const v of values) if (!v.ok) fail(`${label}: ${v.label} = ${v.value}, expected ${v.expected}`);
      return out;
    } catch (e) {
      lastErr = e;
      log(`${label}: not ready / failed:`, (e?.message || String(e)).slice(0, 160));
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
  fail(`${label}: decryption never succeeded`);
  return { error: String(lastErr?.message || lastErr).slice(0, 400) };
}

async function main() {
  const chainId = await pub.getChainId();
  if (chainId !== 97) throw new Error(`expected chain 97, got ${chainId}`);
  const code = await pub.getCode({ address: STIPEND });
  if (!code || code === "0x") throw new Error(`no Stipend code at ${STIPEND} on this RPC`);

  if (target === "anvil") {
    for (const a of [owner, agent, merchant]) await pub.request({ method: "anvil_setBalance", params: [a.address, "0x56BC75E2D63100000"] });
  }
  const bal = async (a) => pub.getBalance({ address: a });
  results.balancesBefore = { owner: formatEther(await bal(owner.address)), agent: formatEther(await bal(agent.address)) };
  log("tBNB before", JSON.stringify(results.balancesBefore));

  // 1. Test funds in one transaction.
  try {
    await send(owner, { address: FAUCET, abi: faucetAbi, functionName: "claim" }, "faucet.claim");
  } catch (e) {
    record("faucet.claim skipped", { reason: findRevertData(e) });
  }

  // 2. Make Stipend an operator of the owner, briefly.
  const until = BigInt(Math.floor(Date.now() / 1000) + 2 * 86400);
  await send(owner, { address: CUSDC, abi: cusdcAbi, functionName: "setOperator", args: [STIPEND, until] }, "cUSDCMock.setOperator(Stipend, now+2d)");

  // 3. Owner encrypts both caps under one proof and creates the allowance (gas forwarded to the agent).
  const agentSdk = makeSdk(agent);
  const ownerSdk = makeSdk(owner);
  const caps = await encrypt(ownerSdk, [50_000_000n, 120_000_000n], owner.address, "encrypt caps perTx=50 period=120 (owner)");
  const expiry = BigInt(Math.floor(Date.now() / 1000) + 7 * 86400);
  const createRcpt = await send(
    owner,
    {
      address: STIPEND, abi: stipendAbi, functionName: "createAllowance",
      args: [agent.address, caps.encryptedValues[0], caps.encryptedValues[1], caps.inputProof, 86400, expiry, 10],
      value: parseEther("0.001"),
    },
    "createAllowance (value 0.001 tBNB to agent)",
  );
  const created = parseEventLogs({ abi: stipendAbi, logs: createRcpt.logs, eventName: "AllowanceCreated" })[0];
  const id = created.args.id;
  results.allowanceId = id;

  // 4. Agent pays in cap and over cap.
  const pay = async (amount, invoice, label) => {
    const enc = await encrypt(agentSdk, [amount], agent.address, `encrypt ${label}`);
    const invoiceId = keccak256(toHex(`${invoice}:${results.startedAt}`));
    const rcpt = await send(agent, { address: STIPEND, abi: stipendAbi, functionName: "pay", args: [id, merchant.address, enc.encryptedValues[0], enc.inputProof, invoiceId] }, label);
    const ev = parseEventLogs({ abi: stipendAbi, logs: rcpt.logs, eventName: "Payment" })[0];
    return { transferred: ev.args.transferred, invoiceId, enc, rcpt };
  };
  const p1 = await pay(25_000_000n, "g1-smoke-1", "pay 25 (in cap)");
  const p2 = await pay(80_000_000n, "g1-smoke-2", "pay 80 (over per-tx cap 50)");

  // 5. Public refusals, simulated (no gas).
  const replay = await encrypt(agentSdk, [1_000_000n], agent.address, "encrypt replay probe");
  await expectRevert(agent, { address: STIPEND, abi: stipendAbi, functionName: "pay", args: [id, merchant.address, replay.encryptedValues[0], replay.inputProof, p1.invoiceId] }, "replayed invoice", "InvoiceAlreadyUsed");
  await expectRevert(merchant, { address: STIPEND, abi: stipendAbi, functionName: "pay", args: [id, merchant.address, replay.encryptedValues[0], replay.inputProof, keccak256(toHex("x"))] }, "non-agent caller", "NotAgent");

  const [perTx, period, spent, lifetime] = await pub.readContract({ address: STIPEND, abi: stipendAbi, functionName: "getEncryptedState", args: [id] });
  const acl = (h, who) => pub.readContract({ address: ACL, abi: aclAbi, functionName: "persistAllowed", args: [h, who] });
  results.handles = { perTx, period, spent, lifetime, transferredInCap: p1.transferred, transferredOverCap: p2.transferred };
  results.checks.acl = {
    agentOnPerTx: await acl(perTx, agent.address),
    agentOnPeriod: await acl(period, agent.address),
    ownerOnPeriod: await acl(period, owner.address),
    stipendOnPeriod: await acl(period, STIPEND),
    agentOnTransferred: await acl(p1.transferred, agent.address),
    merchantOnTransferred: await acl(p1.transferred, merchant.address),
    stipendOnTransferred: await acl(p1.transferred, STIPEND),
    merchantOnSpent: await acl(spent, merchant.address),
  };
  const merchantBal = await pub.readContract({ address: CUSDC, abi: cusdcAbi, functionName: "confidentialBalanceOf", args: [merchant.address] });
  results.checks.spentCollidesWithMerchantBalance = spent.toLowerCase() === merchantBal.toLowerCase() || lifetime.toLowerCase() === merchantBal.toLowerCase();
  const expectAcl = { agentOnPerTx: false, agentOnPeriod: false, ownerOnPeriod: true, stipendOnPeriod: true, agentOnTransferred: true, merchantOnTransferred: true, stipendOnTransferred: false, merchantOnSpent: false };
  for (const [k, v] of Object.entries(expectAcl)) if (results.checks.acl[k] !== v) fail(`ACL ${k} = ${results.checks.acl[k]}, expected ${v}`);
  if (results.checks.spentCollidesWithMerchantBalance) fail("accumulator handle collides with the merchant balance");
  log("checks", JSON.stringify(results.checks, big));

  // 6. Decryption (live only).
  if (target === "live") {
    const merchantSdk = makeSdk(merchant);
    results.decryption = {};
    results.decryption.merchant = await decryptRetry(merchantSdk, [
      { h: p1.transferred, ctx: CUSDC, expect: 25_000_000n, label: "transferred in cap" },
      { h: p2.transferred, ctx: CUSDC, expect: 0n, label: "transferred over cap" },
    ], "merchant decrypts receipts (token context)");
    results.decryption.owner = await decryptRetry(ownerSdk, [
      { h: perTx, ctx: STIPEND, expect: 50_000_000n, label: "perTxCap" },
      { h: period, ctx: STIPEND, expect: 120_000_000n, label: "periodCap" },
      { h: spent, ctx: STIPEND, expect: 25_000_000n, label: "spentInPeriod" },
      { h: lifetime, ctx: STIPEND, expect: 25_000_000n, label: "lifetimeSpent" },
    ], "owner decrypts caps and spending (Stipend context)");
    results.decryption.agentOwnReceipt = await decryptRetry(agentSdk, [
      { h: p1.transferred, ctx: CUSDC, expect: 25_000_000n, label: "agent's own receipt" },
    ], "agent decrypts its receipt (positive control)");
    // Agent on the caps: must be refused. One attempt per context; the ciphertexts are ready (owner read them).
    results.decryption.agentOnCaps = {};
    for (const [label, ctx] of [["Stipend context", STIPEND], ["token context", CUSDC]]) {
      try {
        const r = await agentSdk.decryption.decryptValues([{ encryptedValue: perTx, contractAddress: ctx }, { encryptedValue: period, contractAddress: ctx }]);
        results.decryption.agentOnCaps[label] = { REFUSED: false, values: r };
      } catch (e) {
        results.decryption.agentOnCaps[label] = { REFUSED: true, error: `${e?.name || ""}: ${(e?.message || String(e)).slice(0, 300)}` };
      }
      log(`agent on caps (${label})`, JSON.stringify(results.decryption.agentOnCaps[label], big));
      if (!results.decryption.agentOnCaps[label].REFUSED) fail(`agent decrypted the caps (${label})`);
    }
    merchantSdk.terminate?.();

    // 7. Spike clean-up: revoke the SpikePay operator on the deployer wallet.
    const spikeOp = await pub.readContract({ address: CUSDC, abi: cusdcAbi, functionName: "isOperator", args: [owner.address, SPIKE_PAY] });
    if (spikeOp) {
      await send(owner, { address: CUSDC, abi: cusdcAbi, functionName: "setOperator", args: [SPIKE_PAY, 0] }, "cUSDCMock.setOperator(SpikePay, 0) — revoke");
    }
    results.checks.spikePayOperatorAfter = await pub.readContract({ address: CUSDC, abi: cusdcAbi, functionName: "isOperator", args: [owner.address, SPIKE_PAY] });
    if (results.checks.spikePayOperatorAfter) fail("SpikePay is still an operator");
    results.checks.revokedOperators = {};
    for (const op of revokeOperators) {
      if (await pub.readContract({ address: CUSDC, abi: cusdcAbi, functionName: "isOperator", args: [owner.address, op] })) {
        await send(owner, { address: CUSDC, abi: cusdcAbi, functionName: "setOperator", args: [op, 0] }, `cUSDCMock.setOperator(${op}, 0) — revoke`);
      }
      const still = await pub.readContract({ address: CUSDC, abi: cusdcAbi, functionName: "isOperator", args: [owner.address, op] });
      results.checks.revokedOperators[op] = !still;
      if (still) fail(`${op} is still an operator`);
    }
  } else {
    results.decryption = "skipped on anvil: the handles exist only on the local fork";
  }

  agentSdk.terminate?.();
  ownerSdk.terminate?.();
  results.balancesAfter = { owner: formatEther(await bal(owner.address)), agent: formatEther(await bal(agent.address)) };
  results.finishedAt = new Date().toISOString();
  const outDir = join(HERE, "results");
  if (!existsSync(outDir)) mkdirSync(outDir);
  const outFile = join(outDir, `g1-smoke-${target}.json`);
  writeFileSync(outFile, JSON.stringify(results, big, 2));
  log("wrote", outFile);
  if (results.failures.length) {
    console.error(`[${target}] ${results.failures.length} check(s) failed`);
    process.exitCode = 1;
  } else {
    log("all checks passed");
  }
}

main().then(
  () => process.exit(process.exitCode ?? 0),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
