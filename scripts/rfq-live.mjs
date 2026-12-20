#!/usr/bin/env node
// Sealed RFQ spike, live run on chain 97 (docs/sealed-rfq-spike.md).
//
//   node rfq-live.mjs --seller-keys <file outside the repo>   # e.g. a scratch file; created if missing
//                     [--journal <file>]     # resume an interrupted run: every journaled transaction is followed,
//                                            # never re-sent with a new nonce (default: a new journal per run)
//                     [--dry-run]            # read-only preflight: checks and the plan, broadcasts nothing
//                     [--keep-permissions]   # do not revoke, at the end, the token operator grant and the allowance
//                                            # that THIS run created (grants that existed before are never touched)
//                     [--journal <file> --cleanup-only]   # only revoke what that journaled run granted
//
// Composes a freshly deployed StipendRFQ with the DEPLOYED Stipend v3 (contracts/deployments/97.json), as-is.
// Roles: owner = DEPLOYER (creates the allowance, agent = the RFQ contract, tripwire ON), operator = SPIKE_AGENT
// (opens and settles RFQs for the owner's AI agent), sellers = SPIKE_MERCHANT + two throwaway keys kept in
// --seller-keys (generated on first run, funded with a little tBNB by the owner; never printed or committed).
//
// Four RFQs on one allowance (per-payment cap 5.00, period cap 20.00, tripwire on):
//   A  second price, quotes 3.10 / 2.40 / 2.75 -> seller 1 wins, paid 2.75
//   D  first price,  quotes 1.90 / 2.60 / 2.20 -> seller 0 wins, paid 1.90
//   B  second price, quotes 7.00 / 6.50 / 8.00 -> all above the cap: everyone gets 0, the tripwire trips
//   C  second price, quotes 3.00 / 3.50 / 2.90 -> within the caps, but the period is locked: everyone gets 0
// Then user decryption: each seller its payouts and its own quote; the owner the escrow receipts, the winner flags,
// Stipend's spending and the tripwire state; refusals for the operator, the owner and other sellers on quotes.
//
// Exit code 0 only if every expected value was observed and every expected refusal PASSED (the SDK's
// NotEntitledError for the expected account, handle and contract, and persistAllowed == false on chain). 1 on a
// failure, 2 if some refusal was only INCONCLUSIVE (timeout, RPC or relayer error: not evidence either way).
// Results: results/rfq-live-<timestamp>.json, a new file per run (the archived results/rfq-live.json, from the
// pre-hardening bytecode, is never overwritten). No keys, no RPC URL, sanitized errors.
//
// Transactions (finding M-04): each one is signed locally, its hash journaled, then broadcast; a retry re-sends the
// SAME signed bytes. A new nonce is used only when another transaction took the old one: our bytes never
// reached a node (every broadcast was answered), or the transaction found on chain at that account and nonce
// is not ours. A receipt that does not come in time stops the run (TransactionOutcomeUnknown)
// instead of re-sending: inspect the hash, then re-run with the same --journal.

import { readFileSync, writeFileSync, mkdirSync, existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve, relative, isAbsolute, basename } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createPublicClient,
  createWalletClient,
  http,
  parseAbi,
  formatEther,
  parseEther,
  parseEventLogs,
  keccak256,
  toHex,
  BaseError,
  encodeDeployData,
  encodeFunctionData,
  TransactionReceiptNotFoundError,
  TransactionNotFoundError,
} from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { bscTestnet as bscViem } from "viem/chains";
import { ZamaSDK, MemoryStorage } from "@zama-fhe/sdk";
import { createConfig } from "@zama-fhe/sdk/viem";
import { node } from "@zama-fhe/sdk/node";
import { bscTestnet } from "@zama-fhe/sdk/chains";
import { sanitize, classifyRefusal, combineRefusal, sendSafely, fileJournal, TransactionOutcomeUnknown } from "./lib/live-safety.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const args = process.argv.slice(2);
const arg = (name, dflt) => (args.includes(name) ? args[args.indexOf(name) + 1] : dflt);
const ENV_PATH = resolve(arg("--env", join(ROOT, ".env")));
const SELLER_KEYS = arg("--seller-keys");
if (!SELLER_KEYS) throw new Error("--seller-keys <file> is required (keep it outside the repository)");
// Outside the repository, after resolving symlinks (of the file if it exists, else of its directory).
const insideRepo = (p) => {
  const real = existsSync(p) ? realpathSync(p) : join(realpathSync(dirname(resolve(p))), basename(p));
  const rel = relative(realpathSync(ROOT), real);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};
if (insideRepo(SELLER_KEYS)) throw new Error("--seller-keys must be outside the repository");
const DRY_RUN = args.includes("--dry-run");
const KEEP_PERMISSIONS = args.includes("--keep-permissions");
const STAMP = new Date().toISOString().replace(/[:.]/g, "-");
const JOURNAL_PATH = resolve(arg("--journal", join(HERE, "results", "journal", `rfq-live-${STAMP}.json`)));

process.loadEnvFile(ENV_PATH);
for (const k of ["DEPLOYER_PRIVATE_KEY", "SPIKE_AGENT_PRIVATE_KEY", "SPIKE_MERCHANT_PRIVATE_KEY"]) {
  if (!process.env[k]) throw new Error(`${k} missing from .env`);
}
const extraKeys = existsSync(SELLER_KEYS)
  ? JSON.parse(readFileSync(SELLER_KEYS, "utf8"))
  : [generatePrivateKey(), generatePrivateKey()];
if (!existsSync(SELLER_KEYS) && !DRY_RUN) writeFileSync(SELLER_KEYS, JSON.stringify(extraKeys), { mode: 0o600 });

const owner = privateKeyToAccount(process.env.DEPLOYER_PRIVATE_KEY);
const operator = privateKeyToAccount(process.env.SPIKE_AGENT_PRIVATE_KEY);
const sellers = [privateKeyToAccount(process.env.SPIKE_MERCHANT_PRIVATE_KEY), ...extraKeys.map((k) => privateKeyToAccount(k))];

const RPC = process.env.BNB_SMART_CHAIN_TESTNET_RPC_URL || "https://bsc-testnet-rpc.publicnode.com";
// Everything that must never reach a log, an error message or a result file.
const SECRETS = [process.env.DEPLOYER_PRIVATE_KEY, process.env.SPIKE_AGENT_PRIVATE_KEY, process.env.SPIKE_MERCHANT_PRIVATE_KEY, ...extraKeys, RPC];
const clean = (m) => sanitize(m, SECRETS);
const transport = http(RPC, { timeout: 120_000 });
const pub = createPublicClient({ chain: bscViem, transport });
const wallet = (account) => createWalletClient({ account, chain: bscViem, transport });

const dep = JSON.parse(readFileSync(join(ROOT, "contracts/deployments/97.json"), "utf8"));
const STIPEND = dep.stipend;
const CUSDC = dep.token;
const FAUCET = dep.stipendFaucet;
const ACL = "0x9Adac873Ae2f737AF011f0778305Cff0B220ac36";
const HCU_LIMIT = "0x7bDfa66E82659de3e47C6bc69E97B82f7142441E";
const HCU_SLOT = "0xc13af6c514bff8997f30c90003baa82bd02aad978179d1ce58d85c4319ad6500";

const artifact = (name) => JSON.parse(readFileSync(join(ROOT, `contracts/out/${name}.sol/${name}.json`), "utf8"));
const stipendAbi = artifact("Stipend").abi;
const rfqArtifact = artifact("StipendRFQ");
const rfqAbi = rfqArtifact.abi;
const faucetAbi = artifact("StipendFaucet").abi;
const cusdcAbi = parseAbi([
  "function setOperator(address operator, uint48 until)",
  "function isOperator(address holder, address spender) view returns (bool)",
  "function confidentialBalanceOf(address) view returns (bytes32)",
  "event ConfidentialTransfer(address indexed from, address indexed to, bytes32 indexed amount)",
]);
const aclAbi = parseAbi(["function persistAllowed(bytes32 handle, address account) view returns (bool)"]);
const hcuAbi = parseAbi(["function isAllowlistActivated() view returns (bool)"]);

const SP = 0; // Pricing.SecondPrice
const FP = 1; // Pricing.FirstPrice
const U = 1_000_000n; // 6 decimals

const results = {
  target: "live chain 97",
  rpc: clean(RPC),
  startedAt: new Date().toISOString(),
  addresses: { owner: owner.address, operator: operator.address, sellers: sellers.map((s) => s.address), stipend: STIPEND, token: CUSDC, ACL },
  steps: [],
  journal: JOURNAL_PATH.startsWith(ROOT) ? JOURNAL_PATH.slice(ROOT.length + 1) : "<outside the repository>",
  checks: {},
  refusals: {},
  permissions: {},
  failures: [],
  inconclusive: [],
};
const fail = (what) => {
  results.failures.push(clean(what));
  console.error(`FAILED: ${clean(what)}`);
};
const big = (_, v) => (typeof v === "bigint" ? v.toString() : v);
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a.map((x) => clean(x)));
function record(step, data) {
  results.steps.push({ step, ...data });
  log(step, JSON.stringify(data, big));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function readHcu(blockNumber) {
  const raw = BigInt(await pub.getStorageAt({ address: HCU_LIMIT, slot: HCU_SLOT, blockNumber }));
  const f = (i) => (raw >> BigInt(48 * i)) & ((1n << 48n) - 1n);
  return { usedInBlock: f(1), meteredBlock: f(2) };
}

if (!DRY_RUN) mkdirSync(dirname(JOURNAL_PATH), { recursive: true });
const journal = DRY_RUN ? { get: () => undefined, set: () => {}, all: () => ({}) } : fileJournal(JOURNAL_PATH, { existsSync, readFileSync, writeFileSync });
// A journal whose run already revoked its allowance and operator grant cannot be resumed (it would continue against
// revoked permissions): start a new run instead. A cleanup that did not complete (an entry not mined) is resumed
// with --cleanup-only, which follows the journaled revocations and sends the missing ones.
const CLEANUP_ONLY = args.includes("--cleanup-only");
const cleanupEntries = Object.entries(journal.all()).filter(([k]) => k.startsWith("cleanup:"));
if (!CLEANUP_ONLY && cleanupEntries.length) {
  throw new Error(
    cleanupEntries.every(([, e]) => e.status === "mined")
      ? "this journal's run already ran its cleanup: start a new run (without --journal)"
      : "this journal's cleanup did not complete: re-run with --journal <file> --cleanup-only",
  );
}
const journaled = (label) => {
  const e = journal.get(label);
  return Boolean(e) && e.status !== "superseded";
};

const NONCE_SEARCH_BLOCKS = 20_000n;
const notFound = (e, cls) => e instanceof cls || e?.name === cls.name;

// The minimal client sendSafely needs, for one account and one request. `sign` prepares (gas, fees) and signs
// locally: the hash is known before anything is broadcast.
function txClient(account, req, deploy) {
  const w = wallet(account);
  const to = deploy ? undefined : (req.address ?? req.to);
  const data = deploy
    ? encodeDeployData({ abi: req.abi, bytecode: req.bytecode, args: req.args })
    : req.abi
      ? encodeFunctionData({ abi: req.abi, functionName: req.functionName, args: req.args })
      : req.data;
  return {
    getPendingNonce: () => pub.getTransactionCount({ address: account.address, blockTag: "pending" }),
    getLatestNonce: () => pub.getTransactionCount({ address: account.address, blockTag: "latest" }),
    sign: async (nonce) => {
      const prepared = await w.prepareTransactionRequest({ account, chain: bscViem, to, data, value: req.value, nonce });
      const raw = await w.signTransaction(prepared);
      return { raw, hash: keccak256(raw) };
    },
    broadcast: (raw) => pub.sendRawTransaction({ serializedTransaction: raw }),
    getReceipt: (hash) =>
      pub.getTransactionReceipt({ hash }).catch((e) => {
        if (notFound(e, TransactionReceiptNotFoundError)) return null;
        throw e;
      }),
    getTx: (hash) =>
      pub.getTransaction({ hash }).catch((e) => {
        if (notFound(e, TransactionNotFoundError)) return null;
        throw e;
      }),
    // The mined transaction of this account that used `nonce`: the first block (binary search over the last
    // NONCE_SEARCH_BLOCKS) where the account's nonce exceeds it, then that block's transaction from the account
    // with that nonce. null if the node does not show the nonce as used (lag), so no rebuild happens.
    findNonceTx: async (nonce) => {
      const head = await pub.getBlockNumber();
      const countAt = (blockNumber) => pub.getTransactionCount({ address: account.address, blockNumber });
      if ((await countAt(head)) <= nonce) return null;
      // Step back exponentially (the nonce is almost always recent, which also suits RPCs with little history),
      // then binary-search: countAt(lo) <= nonce < countAt(hi).
      let hi = head;
      let lo;
      for (let step = 1n; ; step *= 2n) {
        if (step > NONCE_SEARCH_BLOCKS) return null;
        const b = head > step ? head - step : 0n;
        if ((await countAt(b)) <= nonce) {
          lo = b;
          break;
        }
        hi = b;
        if (b === 0n) return null;
      }
      while (hi - lo > 1n) {
        const mid = (lo + hi) / 2n;
        if ((await countAt(mid)) > nonce) hi = mid;
        else lo = mid;
      }
      const block = await pub.getBlock({ blockNumber: hi, includeTransactions: true });
      const tx = block.transactions.find((t) => t.from.toLowerCase() === account.address.toLowerCase() && Number(t.nonce) === nonce);
      return tx?.hash ?? null;
    },
  };
}

// One logical operation = one stable label = at most one transaction that can land (see sendSafely).
async function send(account, req, label, { deploy = false } = {}) {
  const rcpt = await sendSafely({ label, client: txClient(account, req, deploy), journal, opts: { dryRun: DRY_RUN } });
  if (rcpt.status !== "success") throw new Error(`${label} reverted: ${rcpt.transactionHash}`);
  const hcu = await readHcu(rcpt.blockNumber);
  const hcuInBlock = hcu.meteredBlock === rcpt.blockNumber ? hcu.usedInBlock : 0n;
  record(label, { tx: rcpt.transactionHash, block: rcpt.blockNumber, gasUsed: rcpt.gasUsed, feeTBNB: formatEther(rcpt.gasUsed * rcpt.effectiveGasPrice), hcuMeteredInBlock: hcuInBlock });
  return rcpt;
}

function makeSdk(account) {
  const config = createConfig({
    chains: [bscTestnet],
    publicClient: createPublicClient({ chain: bscViem, transport: http(RPC) }),
    walletClient: createWalletClient({ account, chain: bscViem, transport: http(RPC) }),
    storage: new MemoryStorage(),
    relayers: { [bscTestnet.id]: node() },
  });
  return new ZamaSDK(config);
}

const norm = (v) => (v === true || v === "true" ? 1n : v === false || v === "false" ? 0n : BigInt(v));

async function decryptRetry(sdk, items, label) {
  let lastErr;
  for (let attempt = 1; attempt <= 36; attempt++) {
    try {
      const res = await sdk.decryption.decryptValues(items.map(({ h, ctx }) => ({ encryptedValue: h, contractAddress: ctx })));
      const values = items.map((it) => ({ label: it.label, value: res[it.h], expected: it.expect, ok: norm(res[it.h]) === norm(it.expect) }));
      log(label, JSON.stringify({ attempts: attempt, values }, big));
      for (const v of values) if (!v.ok) fail(`${label}: ${v.label} = ${v.value}, expected ${v.expected}`);
      return { attempts: attempt, values };
    } catch (e) {
      lastErr = e;
      log(`${label}: not ready / failed:`, (e?.message || String(e)).slice(0, 160));
      await sleep(5000);
    }
  }
  fail(`${label}: decryption never succeeded`);
  return { error: String(lastErr?.message || lastErr).slice(0, 400) };
}

// Finding M-02: an expected refusal PASSES only on the SDK's NotEntitledError naming this account, handle and
// contract, corroborated by persistAllowed(handle, account) == false on chain. Any other error is INCONCLUSIVE
// (retried a few times), a successful decryption FAILS.
async function expectRefused(sdk, account, h, ctx, label) {
  let verdict;
  let aclAllowed;
  for (let attempt = 1; attempt <= 4; attempt++) {
    let outcome;
    try {
      const r = await sdk.decryption.decryptValues([{ encryptedValue: h, contractAddress: ctx }]);
      outcome = { ok: true, value: r[h] };
    } catch (e) {
      outcome = { ok: false, error: e };
    }
    try {
      aclAllowed = await pub.readContract({ address: ACL, abi: aclAbi, functionName: "persistAllowed", args: [h, account] });
    } catch {
      aclAllowed = undefined;
    }
    verdict = combineRefusal(classifyRefusal(outcome, { handle: h, contractAddress: ctx, account }), aclAllowed);
    verdict.error = outcome.ok ? undefined : clean(`${outcome.error?.name || ""}: ${(outcome.error?.message || String(outcome.error)).slice(0, 240)}`);
    verdict.attempts = attempt;
    if (verdict.verdict !== "INCONCLUSIVE") break;
    await sleep(5000 * attempt);
  }
  results.refusals[label] = { account, handle: h, contract: ctx, aclAllowed, ...verdict };
  log(`refusal ${verdict.verdict}: ${label}`, verdict.reason);
  if (verdict.verdict === "FAIL") fail(`refusal ${label}: ${verdict.reason}`);
  if (verdict.verdict === "INCONCLUSIVE") results.inconclusive.push(`refusal ${label}: ${verdict.reason}`);
}

// --cleanup-only: rebuild the run's permission record from its journal (the createAllowance and grant receipts),
// then revoke exactly those. Nothing else is sent.
async function cleanupOnly() {
  const createLabel = Object.keys(journal.all()).find((k) => k.startsWith("Stipend.createAllowance") && journaled(k));
  if (createLabel) {
    const rcpt = await pub.getTransactionReceipt({ hash: journal.get(createLabel).hash });
    const id = parseEventLogs({ abi: stipendAbi, logs: rcpt.logs, eventName: "AllowanceCreated" })[0].args.id;
    const revoked = (await pub.readContract({ address: STIPEND, abi: stipendAbi, functionName: "getAllowance", args: [id] })).revoked;
    const pendingRevoke = journaled("cleanup: Stipend.revoke(run allowance)");
    results.permissions.allowance = { id, createdByRun: true, revokedByRun: revoked && !pendingRevoke };
  }
  const grantLabel = "cUSDCMock.setOperator(Stipend v3, now+1d)";
  if (journaled(grantLabel)) results.permissions.tokenOperator = { preexisting: false, grantedByRun: true, revokedByRun: false };
  await cleanup();
  writeResults(".cleanup");
}

async function main() {
  if (CLEANUP_ONLY) return await cleanupOnly();
  if ((await pub.getChainId()) !== 97) throw new Error("expected chain 97");
  results.checks.hcuAllowlistActivated = await pub.readContract({ address: HCU_LIMIT, abi: hcuAbi, functionName: "isAllowlistActivated" });
  if (results.checks.hcuAllowlistActivated) throw new Error("HCU allowlist is ON: StipendRFQ would revert (not admitted)");
  const bal = async (a) => formatEther(await pub.getBalance({ address: a }));
  results.balancesBefore = { owner: await bal(owner.address), operator: await bal(operator.address), sellers: await Promise.all(sellers.map((s) => bal(s.address))) };
  log("tBNB before", JSON.stringify(results.balancesBefore));
  const operatorBefore = await pub.readContract({ address: CUSDC, abi: cusdcAbi, functionName: "isOperator", args: [owner.address, STIPEND] });
  results.permissions.tokenOperator = { preexisting: operatorBefore, grantedByRun: false, revokedByRun: false };
  if (DRY_RUN) {
    results.dryRun = {
      wouldFundSellers: (await Promise.all(sellers.map(async (s) => (await pub.getBalance({ address: s.address })) < parseEther("0.0008")))).filter(Boolean).length,
      wouldGrantTokenOperator: !operatorBefore,
      transactions: "deploy, faucet claim (if due), token operator (if missing), createAllowance, setTripwire, bindAllowance, setSellers, setPolicy, 4 x openRfq, 12 x submitQuote, 4 x settle, cleanup",
      journal: results.journal,
    };
    log("dry run: nothing broadcast", JSON.stringify(results.dryRun));
    return;
  }
  log(`journal: ${results.journal} (re-run with --journal <that file> to resume without duplicate transactions)`);

  // 0. Gas money for the sellers (small amounts, testnet).
  for (const s of sellers) {
    if ((await pub.getBalance({ address: s.address })) < parseEther("0.0008")) {
      await send(owner, { to: s.address, value: parseEther("0.0015") }, `fund seller ${s.address} 0.0015 tBNB`);
    }
  }

  // 1. Owner: deploy StipendRFQ (operator = SPIKE_AGENT), test funds, operator on the token.
  const deployRcpt = await send(owner, { abi: rfqAbi, bytecode: rfqArtifact.bytecode.object, args: [STIPEND, operator.address] }, "deploy StipendRFQ", { deploy: true });
  const RFQ = deployRcpt.contractAddress;
  results.addresses.rfq = RFQ;
  const claimLabel = "faucet.claim (owner, +100 cUSDCMock)";
  let claimDue = journaled(claimLabel); // journaled: follow it, whatever the faucet says now
  if (!claimDue) {
    try {
      await pub.simulateContract({ address: FAUCET, abi: faucetAbi, functionName: "claim", account: owner.address });
      claimDue = true;
    } catch {
      record("faucet.claim skipped (claimed in the last 24 h)", {});
    }
  }
  if (claimDue) await send(owner, { address: FAUCET, abi: faucetAbi, functionName: "claim" }, claimLabel);
  // The token operator grant: a pre-existing one is used as is and never revoked; one made here is temporary
  // (until now + 1 day) and revoked at the end unless --keep-permissions.
  const grantLabel = "cUSDCMock.setOperator(Stipend v3, now+1d)";
  const grantJournaled = journaled(grantLabel); // a resumed run: the grant is ours even if now visible
  const operatorNow = await pub.readContract({ address: CUSDC, abi: cusdcAbi, functionName: "isOperator", args: [owner.address, STIPEND] });
  if (grantJournaled || !operatorNow) {
    const until = BigInt(Math.floor(Date.now() / 1000) + 86400);
    await send(owner, { address: CUSDC, abi: cusdcAbi, functionName: "setOperator", args: [STIPEND, until] }, grantLabel);
    results.permissions.tokenOperator = { preexisting: false, grantedByRun: true, revokedByRun: false };
  } else {
    record("Stipend v3 is already the owner's token operator (pre-existing grant: left as is)", {});
  }

  const ownerSdk = makeSdk(owner);
  const operatorSdk = makeSdk(operator);
  const sellerSdks = sellers.map(makeSdk);

  const ownerBal0Handle = await pub.readContract({ address: CUSDC, abi: cusdcAbi, functionName: "confidentialBalanceOf", args: [owner.address] });
  const ownerBal0 = (await ownerSdk.decryption.decryptValues([{ encryptedValue: ownerBal0Handle, contractAddress: CUSDC }]))[ownerBal0Handle];
  results.ownerBalanceBefore = ownerBal0;
  log("owner cUSDCMock before", String(ownerBal0));
  if (BigInt(ownerBal0) < 5n * U) throw new Error("owner balance too low for the run");

  // 2. Owner: allowance with agent = the RFQ contract; tripwire on; bind; approve sellers.
  const caps = await ownerSdk.encrypt({ values: [{ value: 5n * U, type: "euint64" }, { value: 20n * U, type: "euint64" }], contractAddress: STIPEND, userAddress: owner.address });
  const expiry = BigInt(Math.floor(Date.now() / 1000) + 2 * 86400);
  const createRcpt = await send(owner, { address: STIPEND, abi: stipendAbi, functionName: "createAllowance", args: [RFQ, caps.encryptedValues[0], caps.encryptedValues[1], caps.inputProof, 86400, expiry, 10] }, "Stipend.createAllowance(agent = RFQ, perTx 5, period 20, 10/period)");
  const allowanceId = parseEventLogs({ abi: stipendAbi, logs: createRcpt.logs, eventName: "AllowanceCreated" })[0].args.id;
  results.allowanceId = allowanceId;
  results.permissions.allowance = { id: allowanceId, createdByRun: true, revokedByRun: false };
  await send(owner, { address: STIPEND, abi: stipendAbi, functionName: "setTripwire", args: [allowanceId, true] }, "Stipend.setTripwire(id, true)");
  await send(owner, { address: RFQ, abi: rfqAbi, functionName: "bindAllowance", args: [allowanceId] }, "RFQ.bindAllowance(id)");
  await send(owner, { address: RFQ, abi: rfqAbi, functionName: "setSellers", args: [sellers.map((s) => s.address), true] }, "RFQ.setSellers(3 sellers)");
  // The plan exercises second price through the operator, which the default policy forbids: opt in explicitly.
  await send(owner, { address: RFQ, abi: rfqAbi, functionName: "setPolicy", args: [2, true] }, "RFQ.setPolicy(quorum 2, operator may use second price)");

  // 3. Operator opens four RFQs with one deadline.
  const plan = [
    { name: "A", pricing: SP, quotes: [310n, 240n, 275n], winner: 1, paid: 275n },
    { name: "D", pricing: FP, quotes: [190n, 260n, 220n], winner: 0, paid: 190n },
    { name: "B", pricing: SP, quotes: [700n, 650n, 800n], winner: 1, paid: 0n },
    { name: "C", pricing: SP, quotes: [300n, 350n, 290n], winner: 2, paid: 0n },
  ].map((p) => ({ ...p, quotes: p.quotes.map((q) => (q * U) / 100n), paid: (p.paid * U) / 100n }));
  // The deadline is part of the openRfq calldata: a resumed run reuses the journaled one, but only if an openRfq
  // with it was journaled (otherwise a fresh deadline).
  const openJournaled = Object.keys(journal.all()).some((k) => k.startsWith("operator: openRfq") && journaled(k));
  const deadline = openJournaled && journal.get("_deadline") ? BigInt(journal.get("_deadline")) : (await pub.getBlock()).timestamp + 180n;
  journal.set("_deadline", deadline.toString());
  results.deadline = deadline;
  for (const p of plan) {
    const rcpt = await send(operator, { address: RFQ, abi: rfqAbi, functionName: "openRfq", args: [sellers.map((s) => s.address), Number(deadline), Number(deadline + 3600n), p.pricing, keccak256(toHex(`spec ${p.name}`)), keccak256(toHex(`order ${p.name} ${deadline}`))] }, `operator: openRfq ${p.name} (${p.pricing === SP ? "second" : "first"} price)`);
    p.rfqId = parseEventLogs({ abi: rfqAbi, logs: rcpt.logs, eventName: "RfqOpened" })[0].args.rfqId;
  }

  // 4. Sellers quote (in parallel across sellers, sequentially per seller).
  await Promise.all(
    sellers.map(async (s, i) => {
      for (const p of plan) {
        const enc = await sellerSdks[i].encrypt({ values: [{ value: p.quotes[i], type: "euint64" }], contractAddress: RFQ, userAddress: s.address });
        await send(s, { address: RFQ, abi: rfqAbi, functionName: "submitQuote", args: [p.rfqId, enc.encryptedValues[0], enc.inputProof] }, `seller ${i}: submitQuote ${p.name}`);
      }
    }),
  );

  // 5. Wait for the deadline (chain time), then settle in order A, D, B, C.
  for (;;) {
    const b = await pub.getBlock();
    if (b.timestamp >= deadline) break;
    log(`waiting for the deadline: ${deadline - b.timestamp}s`);
    await sleep(Math.min(30, Number(deadline - b.timestamp) + 2) * 1000);
  }
  for (const p of plan) {
    const rcpt = await send(operator, { address: RFQ, abi: rfqAbi, functionName: "settle", args: [p.rfqId] }, `operator: settle ${p.name}`);
    const pay = parseEventLogs({ abi: stipendAbi, logs: rcpt.logs, eventName: "Payment" });
    const xfers = parseEventLogs({ abi: cusdcAbi, logs: rcpt.logs, eventName: "ConfidentialTransfer" }).filter((l) => l.address.toLowerCase() === CUSDC.toLowerCase());
    p.settleTx = rcpt.transactionHash;
    p.public = {
      stipendPayments: pay.length,
      paymentMerchant: pay[0]?.args.merchant,
      transfersFromEscrow: xfers.filter((x) => x.args.from.toLowerCase() === RFQ.toLowerCase()).map((x) => x.args.to),
    };
    if (pay.length !== 1 || pay[0].args.merchant.toLowerCase() !== RFQ.toLowerCase()) fail(`${p.name}: expected exactly one Stipend payment to the escrow`);
    if (p.public.transfersFromEscrow.length !== 3) fail(`${p.name}: expected 3 forwards from the escrow`);
    const enc = await pub.readContract({ address: RFQ, abi: rfqAbi, functionName: "getEncryptedRfq", args: [p.rfqId] });
    [p.handles] = [{ quotes: enc[0], received: enc[1], isWinner: enc[2], payouts: enc[3] }];
  }
  const info = await pub.readContract({ address: STIPEND, abi: stipendAbi, functionName: "getAllowance", args: [allowanceId] });
  results.checks.paymentsInPeriod = info.paymentsInPeriod;
  if (info.paymentsInPeriod !== 4) fail(`paymentsInPeriod = ${info.paymentsInPeriod}, expected 4 (one per RFQ)`);

  // 6. ACL snapshot (public reads).
  const acl = (h, who) => pub.readContract({ address: ACL, abi: aclAbi, functionName: "persistAllowed", args: [h, who] });
  const A = plan[0];
  results.checks.acl = {
    sellerOnOwnQuote: await acl(A.handles.quotes[0], sellers[0].address),
    ownerOnQuote: await acl(A.handles.quotes[0], owner.address),
    operatorOnQuote: await acl(A.handles.quotes[0], operator.address),
    otherSellerOnQuote: await acl(A.handles.quotes[0], sellers[1].address),
    stipendOnQuote: await acl(A.handles.quotes[0], STIPEND),
    operatorOnReceived: await acl(A.handles.received, operator.address),
    ownerOnReceived: await acl(A.handles.received, owner.address),
    ownerOnWinnerFlag: await acl(A.handles.isWinner[1], owner.address),
    sellerOnWinnerFlag: await acl(A.handles.isWinner[1], sellers[1].address),
    loserOnWinnersPayout: await acl(A.handles.payouts[1], sellers[0].address),
  };
  const expectAcl = { sellerOnOwnQuote: true, ownerOnQuote: false, operatorOnQuote: false, otherSellerOnQuote: false, stipendOnQuote: false, operatorOnReceived: false, ownerOnReceived: true, ownerOnWinnerFlag: true, sellerOnWinnerFlag: false, loserOnWinnersPayout: false };
  for (const [k, v] of Object.entries(expectAcl)) if (results.checks.acl[k] !== v) fail(`ACL ${k} = ${results.checks.acl[k]}, expected ${v}`);
  log("acl", JSON.stringify(results.checks.acl));

  // 7. User decryption.
  results.decryption = { sellers: [], owner: {} };
  for (let i = 0; i < 3; i++) {
    const items = [];
    for (const p of plan) {
      items.push({ h: p.handles.payouts[i], ctx: CUSDC, expect: i === p.winner ? p.paid : 0n, label: `${p.name} payout` });
      items.push({ h: p.handles.quotes[i], ctx: RFQ, expect: p.quotes[i], label: `${p.name} own quote` });
    }
    results.decryption.sellers.push(await decryptRetry(sellerSdks[i], items, `seller ${i} decrypts its payouts and own quotes`));
  }
  const [, , spent, lifetime] = await pub.readContract({ address: STIPEND, abi: stipendAbi, functionName: "getEncryptedState", args: [allowanceId] });
  const [, armed] = await pub.readContract({ address: STIPEND, abi: stipendAbi, functionName: "getTripwireState", args: [allowanceId] });
  const totalPaid = plan.reduce((a, p) => a + p.paid, 0n);
  const ownerItems = [
    { h: spent, ctx: STIPEND, expect: totalPaid, label: "Stipend spentInPeriod" },
    { h: lifetime, ctx: STIPEND, expect: totalPaid, label: "Stipend lifetimeSpent" },
    { h: armed, ctx: STIPEND, expect: false, label: "Stipend tripwire armed" },
  ];
  for (const p of plan) {
    ownerItems.push({ h: p.handles.received, ctx: CUSDC, expect: p.paid, label: `${p.name} escrow receipt` });
    for (let i = 0; i < 3; i++) ownerItems.push({ h: p.handles.isWinner[i], ctx: RFQ, expect: i === p.winner, label: `${p.name} winner flag ${i}` });
  }
  results.decryption.owner = await decryptRetry(ownerSdk, ownerItems, "owner decrypts receipts, winner flags, spending, tripwire");

  // Refusals (the SDK checks the on-chain ACL before asking the relayer).
  await expectRefused(operatorSdk, operator.address, A.handles.quotes[1], RFQ, "operator (AI agent key) on a quote");
  await expectRefused(operatorSdk, operator.address, A.handles.received, CUSDC, "operator on the escrow receipt");
  await expectRefused(ownerSdk, owner.address, A.handles.quotes[1], RFQ, "owner on a quote");
  await expectRefused(sellerSdks[0], sellers[0].address, A.handles.quotes[1], RFQ, "seller 0 on seller 1's quote");
  await expectRefused(sellerSdks[0], sellers[0].address, A.handles.payouts[1], CUSDC, "seller 0 on the winner's payout");
  await expectRefused(sellerSdks[0], sellers[0].address, A.handles.received, CUSDC, "seller 0 on the escrow receipt");

  // Escrow balance: nobody can decrypt it, but its handle must be what the forwards left (checked in forge).
  results.rfqs = plan.map((p) => ({ name: p.name, rfqId: p.rfqId, pricing: p.pricing === SP ? "second" : "first", quotes: p.quotes, winner: p.winner, paid: p.paid, settleTx: p.settleTx, public: p.public }));
  for (const sdk of [ownerSdk, operatorSdk, ...sellerSdks]) sdk.terminate?.();
  await cleanup();
  results.balancesAfter = { owner: await bal(owner.address), operator: await bal(operator.address), sellers: await Promise.all(sellers.map((s) => bal(s.address))) };
  results.finishedAt = new Date().toISOString();
  writeResults("");
  if (results.failures.length) {
    console.error(`${results.failures.length} check(s) failed`);
    process.exitCode = 1;
  } else if (results.inconclusive.length) {
    console.error(`INCONCLUSIVE: ${results.inconclusive.length} refusal(s) could not be established (not a pass)`);
    process.exitCode = 2;
  } else log("all checks passed");
}

// Revoke what this run granted, never what existed before: the temporary token operator grant and the run's
// allowance. ACL grants on handles are permanent by design and cannot be withdrawn.
async function cleanup() {
  if (KEEP_PERMISSIONS) {
    results.permissions.kept = "--keep-permissions";
    return;
  }
  const a = results.permissions.allowance;
  if (a?.createdByRun && !a.revokedByRun) {
    await send(owner, { address: STIPEND, abi: stipendAbi, functionName: "revoke", args: [a.id] }, "cleanup: Stipend.revoke(run allowance)");
    a.revokedByRun = true;
  }
  const t = results.permissions.tokenOperator;
  if (t?.grantedByRun && !t.revokedByRun) {
    await send(owner, { address: CUSDC, abi: cusdcAbi, functionName: "setOperator", args: [STIPEND, 0] }, "cleanup: cUSDCMock.setOperator(Stipend v3, 0)");
    t.revokedByRun = true;
  }
}

function writeResults(suffix) {
  const outDir = join(HERE, "results");
  if (!existsSync(outDir)) mkdirSync(outDir);
  const out = join(outDir, `rfq-live-${STAMP}${suffix}.json`);
  if (existsSync(out)) throw new Error(`${out} exists: not overwritten`);
  writeFileSync(out, clean(JSON.stringify(results, big, 2)));
  log(`wrote ${out.slice(ROOT.length + 1)}`);
}

main().then(
  () => process.exit(process.exitCode ?? 0),
  async (e) => {
    const msg = e instanceof BaseError ? `${e.shortMessage}\n${e.details || ""}` : String(e?.message || e);
    console.error(clean(msg));
    results.error = clean(msg).slice(0, 500);
    if (e instanceof TransactionOutcomeUnknown) {
      // Sending more from this account could queue behind (or race) the unknown transaction: no cleanup now.
      results.permissions.cleanupPending = "outcome unknown: resolve the journaled transaction, then re-run with --journal";
    } else if (!DRY_RUN) {
      try {
        await cleanup();
      } catch (c) {
        results.permissions.cleanupError = clean(String(c?.shortMessage || c?.message || c)).slice(0, 300);
      }
    }
    try {
      if (!DRY_RUN) writeResults(".partial");
    } catch {}
    process.exit(1);
  },
);
