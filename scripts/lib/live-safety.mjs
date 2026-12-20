// Safety helpers for the live runner (rfq-live.mjs). Pure logic behind a minimal client interface, so they can be
// unit-tested without a network (scripts/test/live-safety.test.mjs).
//
//   1. classifyRefusal / combineRefusal (finding M-02): an expected ACL denial PASSES only on the SDK's
//      NotEntitledError naming the expected account, handle and contract, corroborated by the on-chain ACL.
//      A timeout, an RPC, relayer or SDK failure is INCONCLUSIVE, never a pass.
//   2. sendSafely (finding M-04): one logical operation is never re-sent with a NEW nonce while the fate of an
//      earlier signed transaction for it is unknown. Each transaction is signed locally first, so its hash is
//      known and journaled before broadcast; a retry re-broadcasts the SAME signed bytes (same nonce and hash,
//      so idempotent). A new nonce is used only when the transaction that took the old nonce was found on chain
//      (account + nonce) and its hash differs from ours. Reads from a lagging, load-balanced RPC are
//      therefore never taken as "not ours"; when there is no proof the run stops (TransactionOutcomeUnknown).
//   3. Round 2 (R2-H01, R2-M01): every journal entry is bound to the operation's public INTENT (account, target,
//      function, stable arguments): a journaled entry for the same label but another intent is refused before any
//      read or send, the signed bytes are checked against the account and target before a re-broadcast, and a
//      receipt from another account or contract is never accepted. `broadcastAttempted` is journaled before the
//      first broadcast, so a cleanup can tell bytes that never left this process from bytes that may still land.

import { decodeFunctionData, encodeFunctionData, keccak256, parseTransaction, recoverTransactionAddress } from "viem";
import { JournalError, canonical, hashOf } from "./run-journal.mjs";

// ---------------------------------------------------------------------------------------------------------------
// Error sanitizing
// ---------------------------------------------------------------------------------------------------------------

/** Replace every known secret, and the path, query and credentials of every URL, in a message. */
export function sanitize(message, secrets = []) {
  let out = String(message ?? "");
  for (const s of secrets) {
    if (!s || typeof s !== "string" || s.length < 8) continue;
    out = out.split(s).join("<redacted>");
    if (s.startsWith("0x") && s.length >= 34) out = out.split(s.slice(2)).join("<redacted>"); // key without 0x
  }
  out = out.replace(/\b(https?|wss?):\/\/(?:[^@\s/"']+@)?([^/\s"'?#]+)[^\s"']*/gi, "$1://$2/<redacted>");
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// M-02: ACL refusal classification
// ---------------------------------------------------------------------------------------------------------------

const lower = (v) => (typeof v === "string" ? v.toLowerCase() : v);
const missing = (v) => v === undefined || v === null || v === ""; // the SDK fills "" when it cannot parse a field

/** True for the SDK's NotEntitledError (class name or error code, so it survives bundling). */
export function isNotEntitled(err) {
  return Boolean(err) && (err.name === "NotEntitledError" || err.code === "NOT_ENTITLED");
}

const TRANSIENT =
  /timeout|timed out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket|network|fetch failed|rate.?limit|\b429\b|\b50[234]\b|relayer|not ready/i;

/**
 * Classify the outcome of a decryption that is EXPECTED to be refused.
 * @param {{ok: true, value: unknown} | {ok: false, error: any}} outcome
 * @param {{handle: string, contractAddress: string, account: string}} expected
 * @returns {{verdict: "PASS"|"FAIL"|"INCONCLUSIVE", reason: string}}
 */
export function classifyRefusal(outcome, expected) {
  if (outcome.ok) {
    if (outcome.value === undefined) return { verdict: "INCONCLUSIVE", reason: "decryption returned no value for the handle" };
    return { verdict: "FAIL", reason: "decryption succeeded: the account is entitled" };
  }
  const e = outcome.error;
  if (isNotEntitled(e)) {
    if (missing(e.encryptedValue) || missing(e.account) || missing(e.contractAddress)) {
      return { verdict: "INCONCLUSIVE", reason: "NotEntitledError without account/handle/contract details" };
    }
    const wrong = [];
    if (lower(e.encryptedValue) !== lower(expected.handle)) wrong.push("handle");
    if (lower(e.contractAddress) !== lower(expected.contractAddress)) wrong.push("contract");
    if (lower(e.account) !== lower(expected.account)) wrong.push("account");
    if (wrong.length) return { verdict: "FAIL", reason: `NotEntitledError about another ${wrong.join("/")}` };
    return { verdict: "PASS", reason: "NotEntitledError for the expected account, handle and contract" };
  }
  const text = `${e?.name ?? ""} ${e?.code ?? ""} ${e?.message ?? e}`;
  if (e?.retryable === true || TRANSIENT.test(text)) {
    return { verdict: "INCONCLUSIVE", reason: `transient failure, not an ACL refusal (${e?.name || "Error"})` };
  }
  return { verdict: "INCONCLUSIVE", reason: `unexpected error, not an ACL refusal (${e?.name || "Error"})` };
}

/** PASS needs both the SDK's NotEntitledError and persistAllowed(handle, account) == false on chain. */
export function combineRefusal(sdk, aclAllowed) {
  if (aclAllowed === true) return { verdict: "FAIL", reason: "the on-chain ACL grants the account" };
  if (aclAllowed !== false) {
    return sdk.verdict === "PASS" ? { verdict: "INCONCLUSIVE", reason: "on-chain ACL read failed" } : sdk;
  }
  return sdk;
}

// ---------------------------------------------------------------------------------------------------------------
// M-04: transaction safety
// ---------------------------------------------------------------------------------------------------------------

export class TransactionOutcomeUnknown extends Error {
  constructor(label, hash, detail) {
    super(`${label}: outcome of ${hash} is unknown (${detail}). Not re-sent: inspect it, then re-run with the same --journal.`);
    this.name = "TransactionOutcomeUnknown";
    this.hash = hash;
  }
}

/** Classify an error raised by eth_sendRawTransaction. */
export function classifySendError(err) {
  const m = String(err?.details || err?.shortMessage || err?.message || err).toLowerCase();
  if (m.includes("already known") || m.includes("known transaction") || m.includes("already imported")) return "already-known";
  if (m.includes("nonce too low") || m.includes("nonce has already been used") || m.includes("nonce is too low")) return "nonce-too-low";
  if (m.includes("replacement transaction underpriced") || m.includes("replacement fee too low")) return "replacement-underpriced";
  if (m.includes("insufficient funds") || m.includes("execution reverted") || m.includes("intrinsic gas")) return "fatal";
  return "unknown"; // network error, timeout, 5xx: the bytes may or may not have reached the node
}

const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

const transactionMismatch = (field) => {
  throw new JournalError("MISMATCH", `journaled transaction has a different ${field}; nothing is reused or sent`);
};

/** Verify the signed bytes before trusting or rebroadcasting any attempt that still has them. */
async function readSigned(entry, recover) {
  const { raw, hash } = entry;
  if (lower(keccak256(raw)) !== lower(hash)) transactionMismatch("hash");
  let tx;
  let from;
  try {
    tx = parseTransaction(raw);
    from = await recover({ serializedTransaction: raw });
  } catch {
    transactionMismatch("transaction encoding or signature");
  }
  return { ...tx, from, hash, input: tx.data };
}

// Cleanup may inspect entries that will never be sent again. Check their identity locally too.
export async function verifyJournalIdentity(entry) {
  const tx = await readSigned(entry, recoverTransactionAddress);
  verifyIdentity(entry, { ...entry.intent, value: BigInt(entry.intent.value) }, tx, false);
}

export async function verifySignedOperation(entry, operation, recover = recoverTransactionAddress) {
  verifyOperationFields(entry, operation, await readSigned(entry, recover), false);
}

/** Raw-less v2 entries are verified using the transaction returned by the chain-checked RPC. */
export function verifyMinedOperation(entry, operation, tx) {
  if (!tx) throw new TransactionOutcomeUnknown(operation.functionName ?? "transaction", entry.hash, "transaction data could not corroborate the receipt");
  verifyOperationFields(entry, operation, tx, true);
}

function verifyIdentity(entry, { from, to, value, chainId }, tx, chainChecked) {
  if (lower(tx.hash) !== lower(entry.hash)) transactionMismatch("hash");
  if (tx.nonce !== entry.nonce) transactionMismatch("nonce");
  if ((tx.value ?? 0n) !== value) transactionMismatch("value");
  if (tx.chainId !== chainId && !(chainChecked && tx.chainId === undefined)) transactionMismatch("chain");
  if (lower(tx.from) !== lower(from)) transactionMismatch("sender");
  if (lower(tx.to ?? null) !== lower(to ?? null)) transactionMismatch("destination");
}

function verifyOperationFields(entry, operation, tx, chainChecked) {
  verifyIdentity(entry, operation, tx, chainChecked);
  const { data, abi, functionName, args, randomizedArgs } = operation;
  const actual = lower(tx.input ?? "0x");
  if (actual === lower(data ?? "0x")) return;
  if (!randomizedArgs?.length) transactionMismatch("calldata");
  let stable;
  try {
    const decoded = decodeFunctionData({ abi, data: actual });
    if (decoded.functionName === functionName && lower(encodeFunctionData({ abi, ...decoded })) === actual) {
      const stableArgs = decoded.args.map((arg, index) => randomizedArgs.includes(index) ? args[index] : arg);
      stable = encodeFunctionData({ abi, functionName, args: stableArgs });
    }
  } catch {
    transactionMismatch("calldata");
  }
  if (lower(stable) !== lower(data)) transactionMismatch("calldata");
}

/** A foreign mined transaction has ruled out this attempt. A rejection alone leaves it live. */
export const isVoidEntry = (e) => e?.status === "superseded";

/** Send one logical operation. Every broadcast uses journaled bytes and a rebuild needs a proven foreign nonce. */
export async function sendSafely({ label, client, journal, intent, opts = {} }) {
  const {
    receiptTimeoutMs = 240_000,
    pollMs = 3_000,
    maxRebuilds = 3,
    maxRebroadcasts = 5,
    dryRun = false,
    assessedRevoke = false,
    snapshotNonce,
    sleep = realSleep,
    now = () => Date.now(),
  } = opts;
  if (dryRun) throw new Error(`${label}: --dry-run, nothing is broadcast`);
  const intentHash = intent === undefined ? undefined : hashOf(intent);
  const intentPlain = intent === undefined ? undefined : JSON.parse(canonical(intent));
  const put = (fields) => journal.set(label, intentHash === undefined ? fields : { ...fields, intentHash, intent: intentPlain });
  const prior = journal.get(label);
  let retry;
  let nonce;
  if (prior) {
    if (!isVoidEntry(prior)) checkIntent(prior);
    if (prior.raw) await client.verifySigned?.(prior);
    const state = await inspect(prior);
    if (state.receipt || state.own || prior.status === "mined" || prior.status === "reverted") {
      checkIntent(prior);
      return state.receipt ? done(prior, state.receipt) : await waitFor(prior);
    }
    if (state.foreign) {
      nonce = afterForeign(prior, state);
    } else {
      if (!prior.raw) {
        throw unknown(prior, "the original signed bytes are unavailable; wait for its receipt or proof of a foreign mined transaction at its nonce");
      }
      if (assessedRevoke && prior.broadcastAttempted) throw unknown(prior, "revoke still needs a fresh permission assessment");
      if (snapshotNonce !== undefined && prior.nonce !== snapshotNonce) throw unknown(prior, "permission snapshot nonce differs");
      retry = prior;
    }
  }
  for (let rebuilds = 0; ; rebuilds++) {
    if (!retry) {
      if (nonce === undefined) {
        nonce = await client.getPendingNonce();
        if (assessedRevoke && nonce !== await client.getLatestNonce()) {
          throw new Error(`${label}: latest and pending nonce differ; reassess permissions before sending a revoke`);
        }
      }
      if (snapshotNonce !== undefined && nonce !== snapshotNonce) {
        throw new Error(`${label}: owner nonce changed since the permission snapshot; reassess before revoking`);
      }
      if (!validNonce(nonce)) throw new Error(`${label}: invalid pending nonce`);
      const { raw, hash } = await client.sign(nonce);
      retry = { hash, nonce, raw, status: "signed", broadcastAttempted: false };
      await client.verifySigned?.(retry);
      put(retry);
    }
    const outcome = await broadcastSame(retry);
    if (outcome !== "nonce-too-low" && outcome !== "replacement-underpriced") return await waitFor(retry);
    const state = await inspect(retry, outcome === "replacement-underpriced");
    if (state.receipt) return done(retry, state.receipt);
    if (state.own) return await waitFor(retry);
    if (!state.foreign) throw unknown(retry, "the node rejected the nonce but no mined transaction at that nonce was found");
    nonce = afterForeign(retry, state);
    if (rebuilds + 1 >= maxRebuilds) throw new Error(`${label}: nonce taken by other transactions ${rebuilds + 1} times`);
    retry = undefined;
  }

  function unknown(entry, detail) {
    return new TransactionOutcomeUnknown(label, entry.hash, detail);
  }

  function checkIntent(entry) {
    if (intentHash !== undefined && entry.intentHash !== intentHash) {
      throw new JournalError("MISMATCH", `${label}: the journaled operation has another intent (${entry.intentHash ?? "none recorded"}) than this one (${intentHash}). Its receipt is not reused and nothing is sent.`);
    }
  }

  // Determine whether the old nonce is free, known to belong to this hash, or provably mined by another hash.
  async function inspect(entry, waitForMined = false) {
    const { hash, nonce } = entry;
    const start = now();
    do {
      try {
        const receipt = await client.getReceipt(hash);
        if (receipt) return { receipt };
        const tx = await client.getTx(hash);
        if (tx) {
          if (lower(tx.hash) !== lower(hash)) throw new JournalError("MISMATCH", `${label}: transaction lookup returned a different hash`);
          return { own: true };
        }
        const latest = await client.getLatestNonce();
        const pending = await client.getPendingNonce();
        if (!validNonce(latest) || !validNonce(pending) || pending < latest || latest < nonce) {
          throw unknown(entry, `latest/pending nonce reads disagree with journaled nonce ${nonce}`);
        }
        if (latest > nonce) {
          const taker = await client.findNonceTx(nonce);
          if (!taker) throw unknown(entry, `nonce ${nonce} is taken but its mined transaction was not found`);
          if (lower(taker) === lower(hash)) return { own: true };
          return { foreign: taker, latest, pending };
        }
        if (!waitForMined && pending === nonce) return { free: true };
        if (!waitForMined) throw unknown(entry, `another pending transaction may hold nonce ${nonce}`);
      } catch (e) {
        if (e instanceof TransactionOutcomeUnknown || e instanceof JournalError) throw e;
        throw unknown(entry, `read failed while checking nonce ${nonce}: ${e?.shortMessage || e?.message || e}`);
      }
      await sleep(pollMs);
    } while (now() - start < receiptTimeoutMs);
    throw unknown(entry, `no mined transaction at nonce ${nonce} was found before the timeout`);
  }

  function afterForeign(entry, state) {
    if (!isVoidEntry(entry)) {
      const { hash, nonce } = entry;
      put({ hash, nonce, status: "superseded", broadcastAttempted: true });
    }
    if (assessedRevoke && !isVoidEntry(entry)) throw unknown(entry, "a foreign transaction took the revoke nonce; reassess permissions before sending a new revoke");
    if (state.latest !== state.pending) throw unknown(entry, "the pending nonce is ahead of the mined nonce; no new transaction was signed");
    return state.latest;
  }

  async function done(entry, receipt) {
    const { hash, nonce } = entry;
    if (lower(receipt.transactionHash) !== lower(hash)) throw new JournalError("MISMATCH", `${label}: receipt lookup returned a different hash`);
    if (receipt.status !== "success" && receipt.status !== "reverted") throw new JournalError("MISMATCH", `${label}: receipt has an invalid status`);
    try {
      await client.verifyReceipt?.(receipt, entry);
    } catch (e) {
      if (e instanceof JournalError || e instanceof TransactionOutcomeUnknown) throw e;
      throw unknown(entry, `receipt could not be corroborated: ${e?.shortMessage || e?.message || e}`);
    }
    const block = receipt.blockNumber === undefined ? {} : { block: String(receipt.blockNumber) };
    put({ hash, nonce, status: receipt.status === "success" ? "mined" : "reverted", broadcastAttempted: true, ...block });
    return receipt;
  }

  async function broadcastSame(entry) {
    const { raw, hash, nonce } = entry;
    const firstAttempt = !entry.broadcastAttempted;
    if (firstAttempt) put({ ...entry, broadcastAttempted: true });
    let unknownFate = false;
    for (let i = 0; i < (assessedRevoke ? 1 : maxRebroadcasts); i++) {
      try {
        await client.broadcast(raw);
        return "sent";
      } catch (e) {
        const kind = classifySendError(e);
        if (kind === "fatal") {
          if (firstAttempt && !unknownFate) put({ hash, nonce, raw, status: "rejected", broadcastAttempted: true });
          throw e;
        }
        if (kind !== "unknown") return kind;
        unknownFate = true;
        await sleep(pollMs);
      }
    }
    return "maybe-sent";
  }

  async function waitFor(entry) {
    const { hash, nonce } = entry;
    const start = now();
    while (now() - start < receiptTimeoutMs) {
      const receipt = await client.getReceipt(hash).catch(() => null);
      if (receipt) return done(entry, receipt);
      await sleep(pollMs);
    }
    const pending = await client.getTx(hash).catch(() => "unknown");
    const latest = await client.getLatestNonce().catch(() => -1);
    throw unknown(entry, pending === "unknown"
      ? "the node could not be read"
      : pending ? "still pending after the timeout"
        : latest > nonce ? "not found; its nonce was consumed" : "not found (dropped?)");
  }
}

const validNonce = (value) => Number.isSafeInteger(value) && value >= 0;

/** In-memory journal with sendSafely's interface (tests). The file journal is scripts/lib/run-journal.mjs. */
export function memoryJournal(initial = {}) {
  const data = structuredClone(initial);
  return { get: (l) => data[l], set: (l, e) => void (data[l] = e), all: () => data };
}
