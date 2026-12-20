// Safety helpers for the live runner (rfq-live.mjs). Pure logic behind a minimal client interface, so they can be
// unit-tested without a network (scripts/test/live-safety.test.mjs).
//
//   1. classifyRefusal / combineRefusal (finding M-02): an expected ACL denial PASSES only on the SDK's
//      NotEntitledError naming the expected account, handle and contract, corroborated by the on-chain ACL.
//      A timeout, an RPC, relayer or SDK failure is INCONCLUSIVE, never a pass.
//   2. sendSafely (finding M-04): one logical operation is never re-sent with a NEW nonce while the fate of an
//      earlier signed transaction for it is unknown. Each transaction is signed locally first, so its hash is
//      known and journaled before broadcast; a retry re-broadcasts the SAME signed bytes (same nonce and hash,
//      so idempotent). A new nonce is used only when the old nonce went to ANOTHER transaction: either our bytes
//      never reached a node (every broadcast of them got a definite answer), or the transaction that took the nonce
//      was found on chain (account + nonce) and its hash is not ours. Reads from a lagging, load-balanced RPC are
//      therefore never taken as "not ours"; when there is no proof the run stops (TransactionOutcomeUnknown).
//   3. Round 2 (R2-H01, R2-M01): every journal entry is bound to the operation's public INTENT (account, target,
//      function, stable arguments): a journaled entry for the same label but another intent is refused before any
//      read or send, the signed bytes are checked against the account and target before a re-broadcast, and a
//      receipt from another account or contract is never accepted. `broadcastAttempted` is journaled before the
//      first broadcast, so a cleanup can tell bytes that never left this process from bytes that may still land.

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

/**
 * A journal entry that binds nothing and can never land: "superseded" (another transaction provably took its nonce)
 * or "rejected" (the node refused the bytes outright the first time they left the process, e.g. insufficient
 * funds, and no earlier broadcast of them had an unknown fate; the signed bytes are dropped from the journal).
 */
export const isVoidEntry = (e) => e?.status === "superseded" || e?.status === "rejected";

/**
 * Send one logical operation exactly once.
 * @param {object} p
 * @param {string} p.label  Unique, stable name of the logical operation (the journal key).
 * @param {object} [p.intent] Public description of the operation (from, to, function, stable args). Journaled with
 *                          the entry; a resume whose intent differs from the journaled one is refused
 *                          (JournalError "MISMATCH") before anything is read or sent.
 * @param {object} p.client {getPendingNonce(), getLatestNonce(), sign(nonce) -> {raw, hash}, broadcast(raw),
 *                          getReceipt(hash) -> receipt|null, getTx(hash) -> tx|null,
 *                          findNonceTx(nonce) -> hash of the MINED transaction of this account with this nonce, or
 *                          null if the node does not show the nonce as used yet,
 *                          [verifySigned(raw)]: throws if journaled bytes are not this account's call to the target,
 *                          [verifyReceipt(receipt)]: throws if a receipt is not from this account to the target}
 * @param {object} p.journal {get(label), set(label, entry)}: persisted BEFORE every broadcast; a failed write throws
 *                          and nothing is broadcast.
 * @param {object} [p.opts] {receiptTimeoutMs, pollMs, maxRebuilds, maxRebroadcasts, dryRun, sleep, now}
 * @returns {Promise<object>} the receipt (status may be "reverted": the caller decides)
 */
export async function sendSafely({ label, client, journal, intent, opts = {} }) {
  const {
    receiptTimeoutMs = 240_000,
    pollMs = 3_000,
    maxRebuilds = 3,
    maxRebroadcasts = 5,
    dryRun = false,
    sleep = realSleep,
    now = () => Date.now(),
  } = opts;
  if (dryRun) throw new Error(`${label}: --dry-run, nothing is broadcast`);
  const intentHash = intent === undefined ? undefined : hashOf(intent);
  const intentPlain = intent === undefined ? undefined : JSON.parse(canonical(intent));
  const put = (fields) => journal.set(label, intentHash === undefined ? fields : { ...fields, intentHash, intent: intentPlain });

  // Resume: a journaled transaction for this operation is followed to its end. It is replaced only with proof
  // that another transaction took its nonce (it may have reached a node in the earlier run).
  const prior = journal.get(label);
  // A superseded entry is proven never to land (another transaction took its nonce): it binds nothing, and the
  // operation may be re-signed with fresh parameters.
  if (prior && !isVoidEntry(prior) && intentHash !== undefined && prior.intentHash !== intentHash) {
    throw new JournalError(
      "MISMATCH",
      `${label}: the journaled operation has another intent (${prior.intentHash ?? "none recorded"}) than this one (${intentHash}). ` +
        "Its receipt is not reused and nothing is sent.",
    );
  }
  // A rejected entry is void only if its hash is nowhere to be seen (defence against a relay that fanned the bytes
  // out to several backends and returned one backend's refusal).
  if (prior?.status === "rejected" && prior.hash) {
    let r, pending;
    try {
      r = await client.getReceipt(prior.hash);
      pending = r ? null : await client.getTx(prior.hash);
    } catch (e) {
      throw new TransactionOutcomeUnknown(label, prior.hash, `read failed on resume: ${e?.shortMessage || e?.message || e}`);
    }
    if (r) return done(prior.hash, prior.nonce, r);
    if (pending) return await waitFor(prior.hash, prior.nonce);
  }
  if (prior?.hash && !isVoidEntry(prior)) {
    let r, pending;
    try {
      r = await client.getReceipt(prior.hash);
      pending = r ? null : await client.getTx(prior.hash);
    } catch (e) {
      throw new TransactionOutcomeUnknown(label, prior.hash, `read failed on resume: ${e?.shortMessage || e?.message || e}`);
    }
    if (r) return done(prior.hash, prior.nonce, r);
    if (pending || !prior.raw) return await waitFor(prior.hash, prior.nonce);
    if (client.verifySigned) await client.verifySigned(prior.raw);
    const neverLeft = !prior.broadcastAttempted;
    if (neverLeft) put({ ...stripIntent(prior), broadcastAttempted: true });
    let resumeUnknown = false;
    let outcome;
    try {
      outcome = await broadcastOnce(prior.raw, () => (resumeUnknown = true)); // same bytes: idempotent
    } catch (e) {
      // Only bytes that had provably never left the process can be declared rejected.
      if (neverLeft && !resumeUnknown) rejected(prior.hash, prior.nonce, e);
      throw e;
    }
    if (outcome !== "nonce-too-low" && outcome !== "replacement-underpriced") return await waitFor(prior.hash, prior.nonce);
    const mine = await resolveTakenNonce(prior.hash, prior.nonce, outcome, true);
    if (mine) return mine;
  }

  for (let rebuilds = 0; ; rebuilds++) {
    const nonce = await client.getPendingNonce();
    const { raw, hash } = await client.sign(nonce);
    put({ hash, nonce, raw, status: "signed", broadcastAttempted: false });
    put({ hash, nonce, raw, status: "signed", broadcastAttempted: true }); // persisted before the bytes leave
    let mayHaveArrived = false; // set when a broadcast of these bytes had an unknown fate
    let outcome;
    try {
      outcome = await broadcastOnce(raw, () => (mayHaveArrived = true));
    } catch (e) {
      // A definite refusal (fatal) of bytes that never had an unknown fate: they are in no mempool and never will be
      // (their raw form is dropped), so they must not block a later cleanup or resume.
      if (!mayHaveArrived) rejected(hash, nonce, e);
      throw e;
    }
    if (outcome !== "nonce-too-low" && outcome !== "replacement-underpriced") return await waitFor(hash, nonce);
    const mine = await resolveTakenNonce(hash, nonce, outcome, mayHaveArrived);
    if (mine) return mine;
    if (rebuilds + 1 >= maxRebuilds) throw new Error(`${label}: nonce taken by other transactions ${rebuilds + 1} times`);
  }

  // The nonce of our signed transaction is taken. Returns the receipt if the taker is ours; null once it is PROVEN
  // that another transaction took it (the journal entry is then superseded); throws TransactionOutcomeUnknown when
  // neither can be established (including any failed read).
  async function resolveTakenNonce(hash, nonce, outcome, mayHaveArrived) {
    try {
      const r = await client.getReceipt(hash);
      if (r) return done(hash, nonce, r);
      if (await client.getTx(hash)) return await waitFor(hash, nonce);
      if (outcome === "replacement-underpriced") await waitNonceConsumed(nonce);
      if (mayHaveArrived) {
        // Our bytes may be on chain while this RPC backend lags: find who took the nonce.
        const taker = await client.findNonceTx(nonce);
        if (!taker) throw new TransactionOutcomeUnknown(label, hash, `nonce ${nonce} is taken but its transaction was not found`);
        if (taker.toLowerCase() === hash.toLowerCase()) return await waitFor(hash, nonce);
      } else {
        // Every broadcast of these bytes was answered (none got lost): they never entered a mempool.
        const again = await client.getReceipt(hash);
        if (again) return done(hash, nonce, again);
      }
    } catch (e) {
      if (e instanceof TransactionOutcomeUnknown) throw e;
      throw new TransactionOutcomeUnknown(label, hash, `read failed while checking who took nonce ${nonce}: ${e?.shortMessage || e?.message || e}`);
    }
    put({ hash, nonce, status: "superseded", broadcastAttempted: true });
    return null;
  }

  function rejected(hash, nonce, e) {
    if (classifySendError(e) !== "fatal") return;
    const reason = String(e?.shortMessage || e?.message || e).slice(0, 200);
    put({ hash, nonce, status: "rejected", broadcastAttempted: true, reason });
  }

  function done(hash, nonce, r) {
    if (client.verifyReceipt) client.verifyReceipt(r); // never accept another account's or contract's receipt
    const block = r.blockNumber === undefined ? {} : { block: String(r.blockNumber) };
    put({ hash, nonce, status: r.status === "success" ? "mined" : "reverted", broadcastAttempted: true, ...block });
    return r;
  }

  async function broadcastOnce(raw, onUnknown = () => {}) {
    for (let i = 0; i < maxRebroadcasts; i++) {
      try {
        await client.broadcast(raw);
        return "sent";
      } catch (e) {
        const kind = classifySendError(e);
        if (kind === "fatal") throw e;
        if (kind !== "unknown") return kind;
        onUnknown(); // the bytes may have reached a node
        await sleep(pollMs); // unknown fate: re-send the SAME bytes
      }
    }
    return "maybe-sent"; // never rebuild on this: wait on the hash
  }

  async function waitNonceConsumed(nonce) {
    const start = now();
    while (now() - start < receiptTimeoutMs) {
      if ((await client.getLatestNonce()) > nonce) return;
      await sleep(pollMs);
    }
    throw new TransactionOutcomeUnknown(label, `nonce ${nonce}`, "another pending transaction holds the nonce");
  }

  async function waitFor(hash, nonce) {
    const start = now();
    while (now() - start < receiptTimeoutMs) {
      // Only a read: a failed poll means "not known yet", never a reason to send anything.
      const r = await client.getReceipt(hash).catch(() => null);
      if (r) return done(hash, nonce, r);
      await sleep(pollMs);
    }
    const pending = await client.getTx(hash).catch(() => "unknown");
    const latest = await client.getLatestNonce().catch(() => -1);
    throw new TransactionOutcomeUnknown(
      label,
      hash,
      pending === "unknown"
        ? "the node could not be read"
        : pending
          ? "still pending after the timeout"
          : latest > nonce ? "not found; its nonce was used by another transaction" : "not found (dropped?)",
    );
  }
}

function stripIntent(e) {
  const { intentHash, intent, ...rest } = e;
  return rest;
}

/** In-memory journal with sendSafely's interface (tests). The file journal is scripts/lib/run-journal.mjs. */
export function memoryJournal(initial = {}) {
  const data = structuredClone(initial);
  return { get: (l) => data[l], set: (l, e) => void (data[l] = e), all: () => data };
}
