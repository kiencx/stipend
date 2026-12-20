#!/usr/bin/env node
// Sealed RFQ spike, live run on chain 97 (docs/sealed-rfq-spike.md). Runbook:
// docs/qa/sealed-rfq-hardening-round2/10-LIVE-VALIDATION-RUNBOOK.md.
//
//   node rfq-live.mjs --seller-keys <file outside the repo>    # NEW run (seller keys generated on the first run)
//                     [--dry-run]               # read-only preflight: checks and the plan, broadcasts nothing
//                     [--keep-permissions]      # do not revoke, at the end, what THIS run granted
//                     [--results-dir <dir>]     # default: scripts/results (journals in <dir>/journal/)
//                     [--env <file>]            # default: <repo>/.env
//   node rfq-live.mjs --seller-keys <file> --journal <file>                  # RESUME that run (file must exist)
//   node rfq-live.mjs [--seller-keys <file>] --journal <file> --cleanup-only # only revoke what that run granted
//                                                                            # (seller keys optional: not used)
//   node rfq-live.mjs --seller-keys <file> --journal <file> [--cleanup-only] --dry-run   # read-only check of a resume
//   node rfq-live.mjs --inspect-journal <file>                               # read-only listing (no signed bytes)
//
// Paths given on the command line are resolved against the directory the command is typed in. A new run prints
// its journal's ABSOLUTE path: pass exactly that to --journal. A resume never creates a journal: a missing, empty,
// corrupt, legacy or foreign journal (another chain, owner, operator, seller set or order, Stipend, token, RFQ
// build or plan) stops the runner before anything is signed (findings R2-H01, R2-M01).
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
// Exit code 0 only if every expected value was observed, every expected refusal PASSED (the SDK's NotEntitledError
// for the expected account, handle and contract, and persistAllowed == false on chain) and the cleanup completed
// (or --keep-permissions). 1 on a failure, 2 if some refusal was only INCONCLUSIVE, 3 if the cleanup is
// INCOMPLETE (re-run --cleanup-only) or needs the owner (MANUAL_CLEANUP_REQUIRED). 64 for a usage error (nothing
// done). 66 for a journal error. At start-up (missing, empty, corrupt, legacy, foreign, locked) nothing is signed.
// Mid-run (a journal write that did not persist; journaled bytes or a receipt that do not match the intent) no
// automatic cleanup is attempted: the runner says whether permissions of the run may be live, and the owner then
// runs --journal <file> --cleanup-only. No results file is written unless the run's journal was open and locked.
// When checks fail (1), the cleanup status is still printed and written to the results file.
// Results: <results-dir>/rfq-live-<timestamp>.json, a new file per run (the archived results/rfq-live.json, from
// the pre-hardening bytecode, is never overwritten). No keys, no RPC URL, sanitized errors.
//
// Transactions (findings M-04, R2-H01): each one is bound to its public intent, signed locally, journaled
// (atomically, read back) before broadcast; a retry re-sends the SAME signed bytes. A new nonce is used only when
// another transaction provably took the old one. A receipt that does not come in time stops the run
// (TransactionOutcomeUnknown) instead of re-sending: inspect the hash, then re-run with the same --journal.
// Permissions (R2-M02): see scripts/lib/permissions.mjs.

import * as fs from "node:fs";
import { readFileSync, writeFileSync, mkdirSync, existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve, relative, isAbsolute, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { hostname, homedir, tmpdir } from "node:os";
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
import { sanitize, classifyRefusal, combineRefusal, sendSafely, TransactionOutcomeUnknown, isVoidEntry, verifyJournalIdentity, verifySignedOperation, verifyMinedOperation } from "./lib/live-safety.mjs";
import { JournalError, resolveJournalPath, createJournal, openJournal, acquireLock, inspectJournal, canonicalJournalPath, IMMUTABLE_FIELDS } from "./lib/run-journal.mjs";
import {
  runCleanup,
  assessAllowance,
  assessTokenOperator,
  CLEANUP,
  TOKEN_OPERATOR_GRANT,
  TOKEN_OPERATOR_REVOKE,
  ALLOWANCE_CREATE,
  ALLOWANCE_REVOKE,
} from "./lib/permissions.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
const CWD = process.cwd();
const args = process.argv.slice(2);
const VALUE_FLAGS = ["--env", "--seller-keys", "--journal", "--results-dir", "--inspect-journal"];
const BOOL_FLAGS = ["--dry-run", "--keep-permissions", "--cleanup-only"];
for (let i = 0; i < args.length; i++) {
  if (VALUE_FLAGS.includes(args[i])) {
    if (args[i + 1] === undefined || args[i + 1].startsWith("--")) usage(`${args[i]} needs a value`);
    i++;
  } else if (!BOOL_FLAGS.includes(args[i])) usage(`unknown argument ${args[i]}`);
}
function usage(m) {
  console.error(`rfq-live: ${m}. See the header of scripts/rfq-live.mjs.`);
  process.exit(64);
}
const arg = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const fromCwd = (p) => resolve(CWD, p);
const repoRel = (p) => {
  const rel = relative(ROOT, p);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : "<outside the repository>";
};

if (arg("--inspect-journal")) {
  // Read-only: no key, no network. Signed bytes are never printed.
  console.log(JSON.stringify(inspectJournal(fs, fromCwd(arg("--inspect-journal"))), null, 2));
  process.exit(0);
}

const DRY_RUN = args.includes("--dry-run");
const KEEP_PERMISSIONS = args.includes("--keep-permissions");
const CLEANUP_ONLY = args.includes("--cleanup-only");
const ENV_PATH = fromCwd(arg("--env") ?? join(ROOT, ".env"));
const RESULTS_DIR = fromCwd(arg("--results-dir") ?? join(HERE, "results"));
const SELLER_KEYS = arg("--seller-keys") && fromCwd(arg("--seller-keys"));
if (!SELLER_KEYS && !CLEANUP_ONLY) usage("--seller-keys <file> is required (keep it outside the repository)");
if (CLEANUP_ONLY && arg("--journal") === undefined) usage("--cleanup-only needs --journal <file> of the run to clean up (it never creates a journal)");
if (CLEANUP_ONLY && KEEP_PERMISSIONS) usage("--cleanup-only and --keep-permissions contradict each other");
const STAMP = new Date().toISOString().replace(/[:.]/g, "-");
const { path: JOURNAL_PATH, mode: JOURNAL_MODE } = resolveJournalPath({ journalArg: arg("--journal"), cwd: CWD, resultsDir: RESULTS_DIR, stamp: STAMP });
const RESUMING = JOURNAL_MODE === "resume";

// Outside the repository, after resolving symlinks (of the file if it exists, else of its directory).
const insideRepo = (p) => {
  const real = existsSync(p) ? realpathSync(p) : join(realpathSync(dirname(resolve(p))), basename(p));
  const rel = relative(realpathSync(ROOT), real);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};
if (SELLER_KEYS && insideRepo(SELLER_KEYS)) usage("--seller-keys must be outside the repository");
// A resume or a cleanup must use the SAME seller keys: never generate them then.
if (SELLER_KEYS && RESUMING && !existsSync(SELLER_KEYS)) usage("--seller-keys file not found: a resume or cleanup needs the keys of the original run");

process.loadEnvFile(ENV_PATH);
for (const k of ["DEPLOYER_PRIVATE_KEY", "SPIKE_AGENT_PRIVATE_KEY", "SPIKE_MERCHANT_PRIVATE_KEY"]) {
  if (!process.env[k]) usage(`${k} missing from the env file`);
}
const extraKeys = !SELLER_KEYS ? [] : existsSync(SELLER_KEYS) ? JSON.parse(readFileSync(SELLER_KEYS, "utf8")) : [generatePrivateKey(), generatePrivateKey()];

const owner = privateKeyToAccount(process.env.DEPLOYER_PRIVATE_KEY);
const operator = privateKeyToAccount(process.env.SPIKE_AGENT_PRIVATE_KEY);
const sellers = [privateKeyToAccount(process.env.SPIKE_MERCHANT_PRIVATE_KEY), ...extraKeys.map((k) => privateKeyToAccount(k))];

const RPC = process.env.BNB_SMART_CHAIN_TESTNET_RPC_URL || "https://bsc-testnet-rpc.publicnode.com";
// Everything that must never reach a log, an error message or a result file.
const SECRETS = [process.env.DEPLOYER_PRIVATE_KEY, process.env.SPIKE_AGENT_PRIVATE_KEY, process.env.SPIKE_MERCHANT_PRIVATE_KEY, ...extraKeys, RPC];
const clean = (m) => sanitize(m, SECRETS);
// Result files may be committed: besides secrets, no local path and no host name (the console keeps the absolute
// journal path, which the owner needs to resume).
const LOCAL = [...new Set([JOURNAL_PATH, dirname(JOURNAL_PATH), RESULTS_DIR, ENV_PATH, SELLER_KEYS, ROOT, CWD, homedir(), tmpdir()].filter(Boolean))]
  .flatMap((p) => [p, (() => { try { return realpathSync(p); } catch { return p; } })()])
  .sort((a, b) => b.length - a.length);
function cleanForFile(m) {
  let out = clean(m);
  for (const p of LOCAL) if (p.length > 1) out = out.split(p).join(p === ROOT ? "<repo>" : "<local path>");
  out = out.replace(/(?:\/Users|\/home|\/private|\/var|\/tmp|\/Volumes)\/[^\s"'),;]+/g, "<local path>");
  return out.split(hostname()).join("<host>");
}
const transport = http(RPC, { timeout: 120_000 });
const pub = createPublicClient({ chain: bscViem, transport });
const wallet = (account) => createWalletClient({ account, chain: bscViem, transport });

const dep = JSON.parse(readFileSync(join(ROOT, "contracts/deployments/97.json"), "utf8"));
const CHAIN_ID = 97;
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
  "event OperatorSet(address indexed holder, address indexed operator, uint48 until)",
]);
const aclAbi = parseAbi(["function persistAllowed(bytes32 handle, address account) view returns (bool)"]);
const hcuAbi = parseAbi(["function isAllowlistActivated() view returns (bool)"]);

const SP = 0; // Pricing.SecondPrice
const FP = 1; // Pricing.FirstPrice
const U = 1_000_000n; // 6 decimals

// The plan and every parameter that shapes the run's transactions: part of the journal's immutable manifest
// (R2-M01). Changing any of it makes an old journal foreign, so it cannot be resumed with the new plan.
const PLAN = [
  { name: "A", pricing: SP, quotes: [310n, 240n, 275n], winner: 1, paid: 275n },
  { name: "D", pricing: FP, quotes: [190n, 260n, 220n], winner: 0, paid: 190n },
  { name: "B", pricing: SP, quotes: [700n, 650n, 800n], winner: 1, paid: 0n },
  { name: "C", pricing: SP, quotes: [300n, 350n, 290n], winner: 2, paid: 0n },
].map((p) => ({ ...p, quotes: p.quotes.map((q) => (q * U) / 100n), paid: (p.paid * U) / 100n }));
const RUN_CONFIG = {
  runner: "rfq-live/2",
  sellerFunding: { belowTBNB: "0.0008", amountTBNB: "0.0015" },
  allowance: { perTxCap: "5000000", periodCap: "20000000", periodSeconds: 86400, expiresAfterSeconds: 2 * 86400, maxPaymentsPerPeriod: 10, tripwire: true },
  tokenOperatorGrantSeconds: 86400,
  policy: { minQuotes: 2, operatorMaySecondPrice: true },
  quoteWindowSeconds: 180,
  settleWindowSeconds: 3600,
  plan: PLAN.map((p) => ({ name: p.name, pricing: p.pricing, quotes: p.quotes.map(String), winner: p.winner, paid: String(p.paid) })),
};
const CURRENT_MANIFEST = {
  chainId: CHAIN_ID,
  owner: owner.address,
  operator: operator.address,
  sellers: sellers.map((s) => s.address),
  stipend: STIPEND,
  token: CUSDC,
  faucet: FAUCET,
  rfqArtifact: { contract: "StipendRFQ", creationBytecodeKeccak: keccak256(rfqArtifact.bytecode.object) },
  config: RUN_CONFIG,
};
// A cleanup sends only owner transactions to Stipend and the token: it does not need the same build or plan.
const CLEANUP_FIELDS = IMMUTABLE_FIELDS.filter((f) => f !== "rfqArtifact" && f !== "config");

const results = {
  target: "live chain 97",
  mode: DRY_RUN ? "dry-run" : CLEANUP_ONLY ? "cleanup-only" : RESUMING ? "resume" : "new",
  startedAt: new Date().toISOString(),
  addresses: { owner: owner.address, operator: operator.address, sellers: sellers.map((s) => s.address), stipend: STIPEND, token: CUSDC, ACL },
  steps: [],
  journal: repoRel(JOURNAL_PATH), // never an absolute local path in a result file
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

// ---------------------------------------------------------------------------------------------------------------
// Journal (R2-H01, R2-M01). Opened (resume, cleanup, dry-run check) BEFORE any network access; a new run creates
// its journal after the chain id check and before its first transaction.
// ---------------------------------------------------------------------------------------------------------------

let journal; // run-journal object, or undefined for a dry run of a new run
let releaseLock = () => {};
const lockInfo = () => ({ host: hostname(), mode: results.mode });
process.on("exit", () => releaseLock());
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(sig, () => {
    console.error(`${sig}: stopping. The journal is consistent: re-run with --journal ${JOURNAL_PATH}`);
    releaseLock();
    process.exit(130);
  });
}
const journaled = (label) => {
  const e = journal?.get(label);
  return Boolean(e) && !isVoidEntry(e);
};

function openForResume() {
  // Cleanup does not use the sellers; without --seller-keys they are not compared.
  const fields = CLEANUP_ONLY ? CLEANUP_FIELDS.filter((f) => SELLER_KEYS || f !== "sellers") : IMMUTABLE_FIELDS;
  // One name for the file (symlinks resolved), and the lock BEFORE the read: no stale snapshot, no split lock.
  const path = canonicalJournalPath(fs, JOURNAL_PATH);
  if (!DRY_RUN && existsSync(path)) releaseLock = acquireLock(fs, path, lockInfo());
  journal = openJournal(fs, path, CURRENT_MANIFEST, { fields });
  // A run whose cleanup journaled a revocation cannot be resumed (it would continue against revoked permissions).
  // A cleanup that found nothing to revoke (e.g. an error before any grant) leaves the run resumable.
  const revocations = Object.entries(journal.all())
    .filter(([k, e]) => k.startsWith("cleanup:") && !isVoidEntry(e))
    .map(([k]) => k);
  if (!CLEANUP_ONLY && revocations.length) {
    throw new JournalError("USAGE", `run ${journal.manifest.runId} already journaled its cleanup (${revocations.join("; ")}; status ${journal.run().cleanup?.status ?? "unknown"}): it cannot be resumed. Finish it with --cleanup-only, or start a new run without --journal.`);
  }
}

function createForNewRun() {
  const manifest = { runId: randomUUID(), createdAt: new Date().toISOString(), ...CURRENT_MANIFEST };
  journal = createJournal(fs, JOURNAL_PATH, manifest);
  releaseLock = acquireLock(fs, JOURNAL_PATH, { ...lockInfo(), runId: manifest.runId });
}

// ---------------------------------------------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------------------------------------------

const NONCE_SEARCH_BLOCKS = 20_000n;
const notFound = (e, cls) => e instanceof cls || e?.name === cls.name;
const lc = (a) => (typeof a === "string" ? a.toLowerCase() : a);
const getReceipt = (hash) =>
  pub.getTransactionReceipt({ hash }).catch((e) => {
    if (notFound(e, TransactionReceiptNotFoundError)) return null;
    throw e;
  });
const getTx = (hash) =>
  pub.getTransaction({ hash }).catch((e) => {
    if (notFound(e, TransactionNotFoundError)) return null;
    throw e;
  });

// The mined transaction of `address` that used `nonce`: the first block (exponential step back over the last
// NONCE_SEARCH_BLOCKS, then binary search) where the account's nonce exceeds it, then that block's transaction from
// the account with that nonce. null if the node does not show the nonce as used (lag), so no rebuild happens.
async function findNonceTx(address, nonce) {
  const head = await pub.getBlockNumber({ cacheTime: 0 });
  const countAt = (blockNumber) => pub.getTransactionCount({ address, blockNumber });
  if ((await countAt(head)) <= nonce) return null;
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
  const tx = block.transactions.find((t) => lc(t.from) === lc(address) && Number(t.nonce) === nonce);
  return tx?.hash ?? null;
}

// The public intent of an operation (R2-M01): what a journaled entry is bound to. Encrypted arguments are fresh on
// every encryption, so they are described by their plaintext role (`intentArgs`), never by their handle.
const normArg = (a) =>
  typeof a === "bigint" ? String(a) : typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a) ? a.toLowerCase() : Array.isArray(a) ? a.map(normArg) : a;
function intentOf(account, req, deploy) {
  return {
    chainId: CHAIN_ID,
    from: lc(account.address),
    to: deploy ? null : lc(req.address ?? req.to),
    value: String(req.value ?? 0n),
    fn: deploy ? "deploy" : (req.functionName ?? "transfer"),
    args: (req.intentArgs ?? req.args ?? []).map(normArg),
    code: deploy ? keccak256(req.bytecode) : undefined,
  };
}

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
  const mismatch = (what) => {
    throw new JournalError("MISMATCH", `${what}: not this run's operation; nothing is reused or sent`);
  };
  const operation = {
    from: account.address, to, value: req.value ?? 0n, chainId: CHAIN_ID, data,
    abi: req.abi, functionName: req.functionName, args: req.args, randomizedArgs: req.randomizedArgs,
  };
  return {
    getPendingNonce: () => pub.getTransactionCount({ address: account.address, blockTag: "pending" }),
    getLatestNonce: () => pub.getTransactionCount({ address: account.address, blockTag: "latest" }),
    sign: async (nonce) => {
      const prepared = await w.prepareTransactionRequest({ account, chain: bscViem, to, data, value: req.value, nonce });
      const raw = await w.signTransaction(prepared);
      return { raw, hash: keccak256(raw) };
    },
    broadcast: (raw) => pub.sendRawTransaction({ serializedTransaction: raw }),
    getReceipt,
    getTx,
    findNonceTx: (nonce) => findNonceTx(account.address, nonce),
    verifySigned: (entry) => verifySignedOperation(entry, operation),
    // Never accept a receipt from another account, to another contract, or of another deployment.
    verifyReceipt: async (r, entry) => {
      if (lc(r.from) !== lc(account.address)) mismatch(`receipt ${r.transactionHash} is from ${r.from}`);
      if (deploy) {
        const known = journal?.run().rfq?.address;
        if (r.to) mismatch(`receipt ${r.transactionHash} is not a deployment`);
        if (known && lc(r.contractAddress) !== lc(known)) mismatch(`deployment ${r.contractAddress} is not the journaled ${known}`);
      } else if (lc(r.to) !== lc(to)) mismatch(`receipt ${r.transactionHash} is to ${r.to}`);
      if (!entry.raw) verifyMinedOperation(entry, operation, await getTx(entry.hash));
    },
  };
}

// One logical operation = one stable label = at most one transaction that can land (see sendSafely).
async function send(account, req, label, { deploy = false, snapshotNonce } = {}) {
  const assessedRevoke = label === ALLOWANCE_REVOKE || label === TOKEN_OPERATOR_REVOKE;
  const rcpt = await sendSafely({ label, client: txClient(account, req, deploy), journal, intent: intentOf(account, req, deploy), opts: { dryRun: DRY_RUN, assessedRevoke, snapshotNonce } });
  if (rcpt.status !== "success") throw new Error(`${label} reverted: ${rcpt.transactionHash}`);
  const hcu = await readHcu(rcpt.blockNumber);
  const hcuInBlock = hcu.meteredBlock === rcpt.blockNumber ? hcu.usedInBlock : 0n;
  record(label, { tx: rcpt.transactionHash, block: rcpt.blockNumber, gasUsed: rcpt.gasUsed, feeTBNB: formatEther(rcpt.gasUsed * rcpt.effectiveGasPrice), hcuMeteredInBlock: hcuInBlock });
  return rcpt;
}

// ---------------------------------------------------------------------------------------------------------------
// Permissions (R2-M02): read-only chain reads for scripts/lib/permissions.mjs, and its two revocations.
// ---------------------------------------------------------------------------------------------------------------

const LOG_CHUNK = 5_000n;
const LOG_MAX_CHUNKS = 400n; // ~2M blocks; beyond that the grant's history is not established (manual)
const rawPermissionReads = {
  getReceipt,
  getTx,
  getLatestNonce: (address) => pub.getTransactionCount({ address, blockTag: "latest" }),
  findNonceTx,
  isOperator: () => pub.readContract({ address: CUSDC, abi: cusdcAbi, functionName: "isOperator", args: [owner.address, STIPEND] }),
  operatorSetEvents: (r) =>
    parseEventLogs({ abi: cusdcAbi, logs: r.logs, eventName: "OperatorSet" })
      .filter((l) => lc(l.address) === lc(CUSDC))
      .map((l) => ({ holder: l.args.holder, operator: l.args.operator, until: String(l.args.until), logIndex: l.logIndex, transactionHash: l.transactionHash, blockNumber: l.blockNumber })),
  // Every OperatorSet(owner, Stipend) on the token from `fromBlock` to one head, in chunks, and the live grant AT
  // that head (one consistent view; a head below `minHead`, the run's grant block, means a lagging backend).
  operatorStateSince: async (fromBlock, minHead) => {
    const head = await pub.getBlockNumber({ cacheTime: 0 });
    if (head < minHead) throw new Error(`the RPC head ${head} is below block ${minHead}: lagging backend`);
    if ((head - fromBlock) / LOG_CHUNK > LOG_MAX_CHUNKS) throw new Error(`the grant is ${head - fromBlock} blocks old: history not scanned`);
    const event = cusdcAbi.find((x) => x.type === "event" && x.name === "OperatorSet");
    const events = [];
    for (let from = fromBlock; from <= head; from += LOG_CHUNK) {
      const to = from + LOG_CHUNK - 1n > head ? head : from + LOG_CHUNK - 1n;
      const logs = await pub.getLogs({ address: CUSDC, event, args: { holder: owner.address, operator: STIPEND }, fromBlock: from, toBlock: to, strict: true });
      for (const l of logs) events.push({ transactionHash: l.transactionHash, blockNumber: l.blockNumber, logIndex: l.logIndex, until: String(l.args.until) });
    }
    const active = await pub.readContract({ address: CUSDC, abi: cusdcAbi, functionName: "isOperator", args: [owner.address, STIPEND], blockNumber: head });
    const snapshotNonce = await pub.getTransactionCount({ address: owner.address, blockNumber: head });
    return { events, active, snapshotNonce };
  },
  allowanceCreatedEvents: (r) =>
    parseEventLogs({ abi: stipendAbi, logs: r.logs, eventName: "AllowanceCreated" })
      .filter((l) => lc(l.address) === lc(STIPEND))
      .map((l) => ({ id: String(l.args.id), owner: l.args.owner, agent: l.args.agent })),
  getAllowance: async (id) => {
    const a = await pub.readContract({ address: STIPEND, abi: stipendAbi, functionName: "getAllowance", args: [BigInt(id)] });
    return { owner: a.owner, agent: a.agent, revoked: a.revoked };
  },
};
// Read errors are sanitized before they reach a report or the journal (viem messages can carry the RPC URL).
const sanitizeError = (e) => {
  throw Object.assign(new Error(clean(String(e?.shortMessage || e?.message || e))), { name: e?.name });
};
const permissionReads = Object.fromEntries(
  Object.entries(rawPermissionReads).map(([k, f]) => [
    k,
    (...a) => {
      try {
        const r = f(...a);
        return r && typeof r.then === "function" ? r.catch(sanitizeError) : r;
      } catch (e) {
        sanitizeError(e);
      }
    },
  ]),
);
const PERMISSION_IDS = { owner: owner.address, spender: STIPEND, token: CUSDC, stipend: STIPEND };

async function cleanup() {
  if (!journal) return;
  const report = await runCleanup({
    journal,
    reads: permissionReads,
    ids: PERMISSION_IDS,
    keep: KEEP_PERMISSIONS,
    send: {
      revokeAllowance: (id) => send(owner, { address: STIPEND, abi: stipendAbi, functionName: "revoke", args: [BigInt(id)] }, ALLOWANCE_REVOKE),
      revokeTokenOperator: (snapshotNonce) => send(owner, { address: CUSDC, abi: cusdcAbi, functionName: "setOperator", args: [STIPEND, 0] }, TOKEN_OPERATOR_REVOKE, { snapshotNonce }),
    },
  });
  results.permissions = report;
  log(`cleanup: ${report.status}`, JSON.stringify({ allowance: report.allowance, tokenOperator: report.tokenOperator }, big));
  for (const i of report.instructions) console.error(`${report.status}: ${clean(i)}`);
  return report;
}

// The Zama SDK is loaded only when a run needs it (not for a cleanup, an inspection or a refused start).
async function makeSdk(account) {
  const [{ ZamaSDK, MemoryStorage }, { createConfig }, { node }, { bscTestnet }] = await Promise.all([
    import("@zama-fhe/sdk"),
    import("@zama-fhe/sdk/viem"),
    import("@zama-fhe/sdk/node"),
    import("@zama-fhe/sdk/chains"),
  ]);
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

// --cleanup-only: assess the run's two permissions from its receipts and live reads, revoke what is provably the
// run's (scripts/lib/permissions.mjs). Nothing else is sent.
async function cleanupOnly() {
  const report = await cleanup();
  writeResults(".cleanup");
  if (report.status !== CLEANUP.COMPLETE) process.exitCode = 3;
}

// A read-only look at what a resume or cleanup of this journal would do.
async function dryRunResume() {
  const entries = Object.entries(journal.all());
  const byStatus = {};
  for (const [, e] of entries) byStatus[e.status] = (byStatus[e.status] ?? 0) + 1;
  results.dryRun = {
    runId: journal.manifest.runId,
    createdAt: journal.manifest.createdAt,
    entries: entries.length,
    byStatus,
    rfq: journal.run().rfq?.address ?? null,
    cleanupStatus: journal.run().cleanup?.status ?? null,
    allowance: await assessAllowance({ journal, reads: permissionReads, ids: PERMISSION_IDS }),
    tokenOperator: await assessTokenOperator({ journal, reads: permissionReads, ids: PERMISSION_IDS }),
  };
  log(`dry run (${CLEANUP_ONLY ? "cleanup-only" : "resume"}) of ${JOURNAL_PATH}: nothing signed or broadcast`, JSON.stringify(results.dryRun, big));
}

async function main() {
  // 1. Local checks first: a resume or a cleanup opens and checks its journal before any network access.
  if (RESUMING) {
    openForResume();
    for (const entry of Object.values(journal.all())) {
      if (entry.raw) await verifyJournalIdentity(entry);
    }
  }
  // 2. The chain, before any write (also for --cleanup-only).
  const chainId = await pub.getChainId().catch(() => {
    throw new JournalError("MISMATCH", "RPC chain ID unavailable. No transaction or cleanup attempted.");
  });
  if (chainId !== CHAIN_ID || (journal && journal.manifest.chainId !== chainId)) {
    throw new JournalError("MISMATCH", `the RPC is on chain ${chainId}; this runner and its journal are for chain ${CHAIN_ID}. Nothing was sent.`);
  }
  if (RESUMING) {
    log(`${DRY_RUN ? "checking" : CLEANUP_ONLY ? "cleaning up" : "resuming"} run ${journal.manifest.runId} (created ${journal.manifest.createdAt}) from journal ${JOURNAL_PATH}`);
    if (DRY_RUN) return await dryRunResume();
    if (CLEANUP_ONLY) return await cleanupOnly();
  }
  results.checks.hcuAllowlistActivated = await pub.readContract({ address: HCU_LIMIT, abi: hcuAbi, functionName: "isAllowlistActivated" });
  if (results.checks.hcuAllowlistActivated) throw new Error("HCU allowlist is ON: StipendRFQ would revert (not admitted)");
  const bal = async (a) => formatEther(await pub.getBalance({ address: a }));
  results.balancesBefore = { owner: await bal(owner.address), operator: await bal(operator.address), sellers: await Promise.all(sellers.map((s) => bal(s.address))) };
  log("tBNB before", JSON.stringify(results.balancesBefore));
  const operatorBefore = await pub.readContract({ address: CUSDC, abi: cusdcAbi, functionName: "isOperator", args: [owner.address, STIPEND] });
  if (DRY_RUN) {
    results.dryRun = {
      wouldFundSellers: (await Promise.all(sellers.map(async (s) => (await pub.getBalance({ address: s.address })) < parseEther(RUN_CONFIG.sellerFunding.belowTBNB)))).filter(Boolean).length,
      wouldGrantTokenOperator: !operatorBefore,
      transactions: "deploy, faucet claim (if due), token operator (if missing), createAllowance, setTripwire, bindAllowance, setSellers, setPolicy, 4 x openRfq, 12 x submitQuote, 4 x settle, cleanup",
      journalWouldBe: JOURNAL_PATH,
    };
    log("dry run: nothing signed or broadcast", JSON.stringify(results.dryRun));
    return;
  }
  if (!RESUMING) {
    createForNewRun();
    if (!existsSync(SELLER_KEYS)) writeFileSync(SELLER_KEYS, JSON.stringify(extraKeys), { mode: 0o600 });
    log(`NEW run ${journal.manifest.runId}. Journal (absolute path; resume with --journal and exactly this path): ${JOURNAL_PATH}`);
  }

  // 0. Gas money for the sellers (small amounts, testnet).
  // A journaled funding is always followed (never skipped because the balance now looks sufficient).
  const fund = RUN_CONFIG.sellerFunding;
  for (const s of sellers) {
    const label = `fund seller ${s.address} ${fund.amountTBNB} tBNB`;
    if (journaled(label) || (await pub.getBalance({ address: s.address })) < parseEther(fund.belowTBNB)) {
      await send(owner, { to: s.address, value: parseEther(fund.amountTBNB) }, label);
    }
  }

  // 1. Owner: deploy StipendRFQ (operator = SPIKE_AGENT), test funds, operator on the token.
  const deployRcpt = await send(owner, { abi: rfqAbi, bytecode: rfqArtifact.bytecode.object, args: [STIPEND, operator.address] }, "deploy StipendRFQ", { deploy: true });
  const RFQ = deployRcpt.contractAddress;
  if (!journal.run().rfq) journal.updateRun({ rfq: { address: RFQ, deployTx: deployRcpt.transactionHash, block: String(deployRcpt.blockNumber) } });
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
  // The token operator grant (R2-M02): a pre-existing one is used as is and never revoked. The prior state is
  // journaled BEFORE a grant is signed, so a cleanup knows whether the grant can be the run's at all; the grant is
  // temporary (now + 1 day) and revoked at the end only if it is still provably the run's.
  let op = journal.run().tokenOperator;
  if (!op) {
    if (journaled(TOKEN_OPERATOR_GRANT)) throw new JournalError("SCHEMA", "the journaled token operator grant is missing its original parameters");
    op = operatorBefore ? { initial: "preexisting" } : { initial: "absent" };
    journal.updateRun({ tokenOperator: op });
  }
  if (op.initial === "absent" && !journaled(TOKEN_OPERATOR_GRANT)) {
    // The block is read BEFORE the check: any OperatorSet from it on, other than the run's, is someone else's.
    const absentAtBlock = await pub.getBlockNumber({ cacheTime: 0 });
    if (await pub.readContract({ address: CUSDC, abi: cusdcAbi, functionName: "isOperator", args: [owner.address, STIPEND], blockNumber: absentAtBlock })) {
      op = { initial: "preexisting", note: "granted by someone else before this run signed its grant" };
    } else {
      op = { initial: "absent", absentAtBlock: String(absentAtBlock), until: String(Math.floor(Date.now() / 1000) + RUN_CONFIG.tokenOperatorGrantSeconds) };
    }
    journal.updateRun({ tokenOperator: op });
  }
  if (op.initial === "absent") {
    await send(owner, { address: CUSDC, abi: cusdcAbi, functionName: "setOperator", args: [STIPEND, Number(op.until)] }, TOKEN_OPERATOR_GRANT);
  } else {
    record("Stipend v3 is already the owner's token operator (pre-existing grant: left as is)", {});
  }

  const ownerSdk = await makeSdk(owner);
  const operatorSdk = await makeSdk(operator);
  const sellerSdks = await Promise.all(sellers.map(makeSdk));

  const ownerBal0Handle = await pub.readContract({ address: CUSDC, abi: cusdcAbi, functionName: "confidentialBalanceOf", args: [owner.address] });
  const ownerBal0 = (await ownerSdk.decryption.decryptValues([{ encryptedValue: ownerBal0Handle, contractAddress: CUSDC }]))[ownerBal0Handle];
  results.ownerBalanceBefore = ownerBal0;
  log("owner cUSDCMock before", String(ownerBal0));
  if (BigInt(ownerBal0) < 5n * U) throw new Error("owner balance too low for the run");

  // 2. Owner: allowance with agent = the RFQ contract; tripwire on; bind; approve sellers.
  const al = RUN_CONFIG.allowance;
  const caps = await ownerSdk.encrypt({ values: [{ value: BigInt(al.perTxCap), type: "euint64" }, { value: BigInt(al.periodCap), type: "euint64" }], contractAddress: STIPEND, userAddress: owner.address });
  // The expiry is calldata: reused on resume once a createAllowance with it is journaled.
  if (!journaled(ALLOWANCE_CREATE)) journal.setParam("expiry", String(Math.floor(Date.now() / 1000) + al.expiresAfterSeconds));
  if (journal.param("expiry") === undefined) throw new JournalError("SCHEMA", "the journaled allowance is missing its original expiry");
  const expiry = BigInt(journal.param("expiry"));
  const createRcpt = await send(
    owner,
    {
      address: STIPEND,
      abi: stipendAbi,
      functionName: "createAllowance",
      args: [RFQ, caps.encryptedValues[0], caps.encryptedValues[1], caps.inputProof, al.periodSeconds, expiry, al.maxPaymentsPerPeriod],
      randomizedArgs: [1, 2, 3],
      intentArgs: [RFQ, `encrypted perTxCap ${al.perTxCap}`, `encrypted periodCap ${al.periodCap}`, "proof", al.periodSeconds, expiry, al.maxPaymentsPerPeriod],
    },
    ALLOWANCE_CREATE,
  );
  const created = permissionReads.allowanceCreatedEvents(createRcpt);
  if (created.length !== 1 || lc(created[0].owner) !== lc(owner.address) || lc(created[0].agent) !== lc(RFQ)) {
    throw new Error(`createAllowance ${createRcpt.transactionHash}: no AllowanceCreated(owner, agent = RFQ) event`);
  }
  const allowanceId = BigInt(created[0].id);
  results.allowanceId = allowanceId;
  journal.updateRun({ allowance: { id: String(allowanceId) } });
  await send(owner, { address: STIPEND, abi: stipendAbi, functionName: "setTripwire", args: [allowanceId, true] }, "Stipend.setTripwire(id, true)");
  await send(owner, { address: RFQ, abi: rfqAbi, functionName: "bindAllowance", args: [allowanceId] }, "RFQ.bindAllowance(id)");
  await send(owner, { address: RFQ, abi: rfqAbi, functionName: "setSellers", args: [sellers.map((s) => s.address), true] }, "RFQ.setSellers(3 sellers)");
  // The plan exercises second price through the operator, which the default policy forbids: opt in explicitly.
  await send(owner, { address: RFQ, abi: rfqAbi, functionName: "setPolicy", args: [RUN_CONFIG.policy.minQuotes, RUN_CONFIG.policy.operatorMaySecondPrice] }, "RFQ.setPolicy(quorum 2, operator may use second price)");

  // 3. Operator opens four RFQs with one deadline.
  const plan = PLAN.map((p) => ({ ...p }));
  // The deadline is part of the openRfq calldata: a resumed run reuses the journaled one once an openRfq with it
  // was journaled (otherwise a fresh deadline: an old one may have passed).
  const openJournaled = plan.some((p) => journaled(`operator: openRfq ${p.name} (${p.pricing === SP ? "second" : "first"} price)`));
  if (!openJournaled) journal.setParam("deadline", String((await pub.getBlock()).timestamp + BigInt(RUN_CONFIG.quoteWindowSeconds)));
  if (journal.param("deadline") === undefined) throw new JournalError("SCHEMA", "the journaled RFQ is missing its original deadline");
  const deadline = BigInt(journal.param("deadline"));
  results.deadline = deadline;
  for (const p of plan) {
    const rcpt = await send(operator, { address: RFQ, abi: rfqAbi, functionName: "openRfq", args: [sellers.map((s) => s.address), Number(deadline), Number(deadline + BigInt(RUN_CONFIG.settleWindowSeconds)), p.pricing, keccak256(toHex(`spec ${p.name}`)), keccak256(toHex(`order ${p.name} ${deadline}`))] }, `operator: openRfq ${p.name} (${p.pricing === SP ? "second" : "first"} price)`);
    p.rfqId = parseEventLogs({ abi: rfqAbi, logs: rcpt.logs, eventName: "RfqOpened" })[0].args.rfqId;
  }

  // 4. Sellers quote (in parallel across sellers, sequentially per seller).
  await Promise.all(
    sellers.map(async (s, i) => {
      for (const p of plan) {
        const enc = await sellerSdks[i].encrypt({ values: [{ value: p.quotes[i], type: "euint64" }], contractAddress: RFQ, userAddress: s.address });
        await send(s, { address: RFQ, abi: rfqAbi, functionName: "submitQuote", args: [p.rfqId, enc.encryptedValues[0], enc.inputProof], randomizedArgs: [1, 2], intentArgs: [p.rfqId, `encrypted quote ${p.quotes[i]}`, "proof"] }, `seller ${i}: submitQuote ${p.name}`);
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
  const report = await cleanup();
  results.balancesAfter = { owner: await bal(owner.address), operator: await bal(operator.address), sellers: await Promise.all(sellers.map((s) => bal(s.address))) };
  results.finishedAt = new Date().toISOString();
  writeResults("");
  if (results.failures.length) {
    console.error(`${results.failures.length} check(s) failed`);
    process.exitCode = 1;
  } else if (results.inconclusive.length) {
    console.error(`INCONCLUSIVE: ${results.inconclusive.length} refusal(s) could not be established (not a pass)`);
    process.exitCode = 2;
  } else if (report.status !== CLEANUP.COMPLETE && report.status !== CLEANUP.KEPT) {
    console.error(`checks passed but the cleanup is ${report.status}: not a pass until it completes (see above)`);
    process.exitCode = 3;
  } else log(`all checks passed; cleanup ${report.status}`);
}

function writeResults(suffix) {
  mkdirSync(RESULTS_DIR, { recursive: true });
  const out = join(RESULTS_DIR, `rfq-live-${STAMP}${suffix}.json`);
  if (existsSync(out)) throw new Error(`${out} exists: not overwritten`);
  writeFileSync(out, cleanForFile(JSON.stringify(results, big, 2)), { flag: "wx" });
  log(`wrote ${out}`);
}

main().then(
  () => process.exit(process.exitCode ?? 0),
  async (e) => {
    const msg = e instanceof BaseError ? `${e.shortMessage}\n${e.details || ""}` : String(e?.message || e);
    console.error(clean(msg));
    results.error = clean(msg).slice(0, 500);
    if (e instanceof JournalError) {
      // The journal could not be trusted or used: send nothing at all (no cleanup either). If the run already
      // journaled transactions, its permissions may be live: say so (exit 66 does not mean "nothing was signed").
      const midRun = Boolean(journal) && Object.values(journal.all()).some((x) => !isVoidEntry(x));
      results.permissions = {
        cleanup: midRun
          ? "not attempted: journal error, and this run's journal already records transactions. Permissions it granted may be live: check, then run --journal <file> --cleanup-only"
          : "not attempted: journal error",
      };
      if (midRun) console.error(`journal error, and this run's journal already records transactions: permissions it granted may be live. Check the journal (--inspect-journal), then run --journal ${JOURNAL_PATH} --cleanup-only`);
    } else if (e instanceof TransactionOutcomeUnknown) {
      // The run stays resumable: no automatic cleanup while a transaction's fate is unknown.
      results.permissions = { cleanup: "not attempted: outcome unknown. Resolve the journaled transaction, then re-run with --journal (resume) or --journal --cleanup-only" };
      if (journal) console.error(`resume: --journal ${JOURNAL_PATH}`);
    } else if (!DRY_RUN && journal) {
      try {
        await cleanup();
      } catch (c) {
        results.permissions = { cleanupError: clean(String(c?.shortMessage || c?.message || c)).slice(0, 300) };
      }
    }
    try {
      if (!DRY_RUN && journal) writeResults(".partial");
    } catch {}
    releaseLock();
    process.exit(e instanceof JournalError ? 66 : 1);
  },
);
