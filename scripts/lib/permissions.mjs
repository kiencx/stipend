// Permission lifecycle of a live run (finding R2-M02). Pure logic over injected read-only chain reads and one send
// function, so every case is testable without a network (scripts/test/permissions.test.mjs).
//
// The run can leave two permissions behind, both granted by the OWNER:
//   1. the token operator grant cUSDCMock.setOperator(Stipend, until), made only if none existed when the run
//      started (a pre-existing grant is never touched);
//   2. the run's Stipend allowance (agent = the run's own freshly deployed RFQ contract).
//
// Cleanup derives everything from verified receipts and live reads, never from what the journal merely says:
//   - before granting, the run journals that no grant existed and the block at which it read that
//     (`absentAtBlock`); a grant counts as the run's only when its receipt succeeded, comes from the owner to the
//     token and carries the run's own OperatorSet(owner, Stipend, until) event;
//   - the OperatorSet(owner, Stipend) history after `absentAtBlock` and the live grant are read at ONE head. Any
//     foreign event between the "no grant" check and the run's grant, or between the run's grant and its revoke,
//     makes the state not provably the run's: MANUAL_CLEANUP_REQUIRED, nothing revoked. A foreign event after the
//     run's grant with the grant still active is the same (left alone, MANUAL); with the grant inactive, nothing is
//     left to revoke. Events after the run's own mined revoke are the owner's later business;
//   - the allowance is identified by the AllowanceCreated event of the run's own createAllowance receipt, and checked
//     live (owner, agent = the run's RFQ contract) before it is revoked;
//   - the two steps are assessed and executed independently: a failure in one never hides the other;
//   - no owner transaction is sent while any owner transaction of the run is unresolved (pending, or of
//     unknown fate): it could take or race the same nonce. Cleanup observes pending revokes through reads only;
//   - permission state is assessed after the nonce checks and before each revoke;
//   - a reverted revoke is MANUAL (not retried forever);
//   - after each revoke the step is re-assessed and the state re-read; a cleanup that did not finish never reports
//     success. Re-running it is idempotent (it re-derives the state and sends only what is still missing).

export const CLEANUP = {
  COMPLETE: "CLEANUP_COMPLETE",
  INCOMPLETE: "CLEANUP_INCOMPLETE", // retryable: an RPC failure or an unresolved transaction; re-run --cleanup-only
  MANUAL: "MANUAL_CLEANUP_REQUIRED", // the owner must look and decide; the runner will not act on it
  KEPT: "PERMISSIONS_KEPT", // --keep-permissions
};

export const TOKEN_OPERATOR_GRANT = "cUSDCMock.setOperator(Stipend v3, temporary grant)";
export const TOKEN_OPERATOR_REVOKE = "cleanup: cUSDCMock.setOperator(Stipend v3, 0)";
export const ALLOWANCE_CREATE = "Stipend.createAllowance(agent = RFQ, perTx 5, period 20, 10/period)";
export const ALLOWANCE_REVOKE = "cleanup: Stipend.revoke(run allowance)";

const lc = (a) => (typeof a === "string" ? a.toLowerCase() : a);
const msg = (e) => String(e?.shortMessage || e?.message || e).slice(0, 300);

/**
 * The fate of one journaled transaction, read-only.
 * @returns {Promise<{outcome: "none"|"never-broadcast"|"mined"|"reverted"|"pending"|"dropped"|"unknown", receipt?, detail?}>}
 *   dropped = another transaction PROVABLY took its nonce (found on chain, not ours): it can never land.
 *   never-broadcast = journaled but its bytes never left the process (crash between journaling and broadcast).
 *   unknown = it may still land (or a read failed): nothing may be sent from that account.
 */
export async function resolveEntry(entry, reads) {
  if (!entry || entry.status === "superseded") return { outcome: "none" };
  try {
    const r = await reads.getReceipt(entry.hash);
    if (r) {
      if (lc(r.transactionHash) !== lc(entry.hash)) {
        return { outcome: "unknown", detail: `receipt lookup for ${entry.hash} returned a different transaction` };
      }
      if (entry.intent?.from && lc(r.from) !== lc(entry.intent.from)) {
        return { outcome: "unknown", detail: `receipt of ${entry.hash} is from ${r.from}, not the journaled account` };
      }
      if (r.status !== "success" && r.status !== "reverted") {
        return { outcome: "unknown", detail: `receipt of ${entry.hash} has an unknown status` };
      }
      return { outcome: r.status === "success" ? "mined" : "reverted", receipt: r };
    }
    const pending = await reads.getTx(entry.hash);
    if (pending) {
      if (lc(pending.hash) !== lc(entry.hash)) {
        return { outcome: "unknown", detail: `transaction lookup for ${entry.hash} returned a different hash` };
      }
      return { outcome: "pending", detail: `${entry.hash} is pending` };
    }
    const from = entry.intent?.from;
    if (from && Number.isInteger(entry.nonce) && (await reads.getLatestNonce(from)) > entry.nonce) {
      const taker = await reads.findNonceTx(from, entry.nonce);
      if (taker && lc(taker) !== lc(entry.hash)) return { outcome: "dropped", detail: `nonce ${entry.nonce} was taken by ${taker}` };
      if (taker) return { outcome: "unknown", detail: `${entry.hash} took nonce ${entry.nonce} but its receipt is not visible yet` };
      return { outcome: "unknown", detail: `nonce ${entry.nonce} is used but its transaction was not found` };
    }
    // A relay may have sent rejected bytes to another backend. A missing hash and a free nonce do not prove its fate.
    if (entry.status === "rejected") {
      return {
        outcome: "unknown",
        detail: `${entry.hash} was rejected by a backend and may still land. Check the hash and recorded nonce ${entry.nonce} on an independent RPC or explorer. If the hash stays absent, resolve that nonce manually before retrying cleanup`,
      };
    }
    if (entry.broadcastAttempted === false) return { outcome: "never-broadcast", detail: `${entry.hash} was signed but never broadcast` };
    return { outcome: "unknown", detail: `${entry.hash} was broadcast and is neither mined nor pending: it may still land` };
  } catch (e) {
    return { outcome: "unknown", detail: `read failed: ${msg(e)}` };
  }
}

const NOT_SENT = new Set(["none", "never-broadcast", "dropped", "reverted"]);
const UNRESOLVED = new Set(["pending", "unknown"]);

/**
 * Token operator grant (owner -> Stipend on the token).
 * @returns {Promise<{state, action: "none"|"revoke"|"blocked", manual?: boolean, detail?: string}>}
 */
export async function assessTokenOperator({ journal, reads, ids }) {
  const rec = journal.run().tokenOperator;
  const entries = journal.all();
  if (!rec) {
    if (entries[TOKEN_OPERATOR_GRANT]) return { state: "unknown", action: "none", manual: true, detail: "a grant is journaled without the run's record of the prior state" };
    return { state: "not-granted", action: "none", detail: "the run never granted a token operator" };
  }
  if (rec.initial === "preexisting") return { state: "preexisting", action: "none", detail: "the grant existed before the run: never touched" };
  const grant = await resolveEntry(entries[TOKEN_OPERATOR_GRANT], reads);
  if (NOT_SENT.has(grant.outcome)) {
    return { state: grant.outcome === "reverted" ? "grant-failed" : "not-granted", action: "none", detail: grant.detail ?? `grant ${grant.outcome}` };
  }
  if (UNRESOLVED.has(grant.outcome)) return { state: "unknown", action: "blocked", detail: `grant unresolved: ${grant.detail}` };
  // Mined: it must be the run's own grant, exactly as journaled.
  const r = grant.receipt;
  const matchesOperator = (e) => lc(e.holder) === lc(ids.owner) && lc(e.operator) === lc(ids.spender);
  const ev = reads.operatorSetEvents(r).find(matchesOperator);
  if (lc(r.from) !== lc(ids.owner) || lc(r.to) !== lc(ids.token) || !ev || String(ev.until) !== String(rec.until)) {
    return { state: "unknown", action: "none", manual: true, detail: "the journaled grant's receipt does not carry the run's OperatorSet(owner, Stipend, until) event" };
  }
  const revoke = await resolveEntry(entries[TOKEN_OPERATOR_REVOKE], reads);
  const pos = (e) => [BigInt(e.blockNumber), Number(e.logIndex)];
  const before = (a, b) => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
  const matchesEvent = (event, receipt, [block, index], until) =>
    lc(event.transactionHash) === lc(receipt.transactionHash) && BigInt(event.blockNumber) === block &&
    Number(event.logIndex) === index && String(event.until) === String(until);
  const grantPos = pos({ ...ev, blockNumber: r.blockNumber });
  let revokePos;
  if (revoke.outcome === "mined") {
    const rr = revoke.receipt;
    const operatorEvents = reads.operatorSetEvents(rr).filter(matchesOperator);
    const [zero] = operatorEvents;
    if (lc(rr.from) !== lc(ids.owner) || lc(rr.to) !== lc(ids.token) || operatorEvents.length !== 1 || String(zero.until) !== "0") {
      return { state: "unknown", action: "none", manual: true, detail: "the journaled revoke's receipt does not prove OperatorSet(owner, Stipend, 0) on the token" };
    }
    revokePos = pos({ ...zero, blockNumber: rr.blockNumber });
    if (!before(grantPos, revokePos)) {
      return { state: "unknown", action: "none", manual: true, detail: "the journaled revoke's OperatorSet does not follow the grant" };
    }
  }
  // Read history and the live grant at one head at or above both mined transactions.
  // Include changes between the initial no-grant check and the run's grant.
  let events, active, snapshotNonce;
  try {
    // isOperator at `absentAtBlock` already reflects that block's events: scan from the next one.
    const from = rec.absentAtBlock !== undefined ? BigInt(rec.absentAtBlock) + 1n : BigInt(r.blockNumber);
    ({ events, active, snapshotNonce } = await reads.operatorStateSince(from < grantPos[0] ? from : grantPos[0], revokePos?.[0] ?? grantPos[0]));
    if (typeof active !== "boolean") throw new Error("the operator's live state was not returned");
    if (!events.some((event) => matchesEvent(event, r, grantPos, ev.until))) {
      throw new Error("the snapshot does not include the known grant event");
    }
    if (revokePos && !events.some((event) => matchesEvent(event, revoke.receipt, revokePos, "0"))) {
      throw new Error("the snapshot does not include the known revoke event");
    }
  } catch (e) {
    return { state: "unknown", action: "blocked", detail: `could not establish who holds the grant now: ${msg(e)}` };
  }
  const foreign = events.filter((e) => lc(e.transactionHash) !== lc(r.transactionHash) && !(revoke.outcome === "mined" && lc(e.transactionHash) === lc(revoke.receipt.transactionHash)));
  const list = (xs) => xs.map((e) => e.transactionHash).join(", ");
  const earlier = foreign.filter((e) => before(pos(e), grantPos));
  if (earlier.length) {
    // Someone set a grant between the run's "no grant" check and the run's grant: the run's grant overwrote it.
    return { state: "externally-modified", action: "none", manual: true, detail: `another OperatorSet(owner, Stipend) landed between the run's check and its grant (${list(earlier)}): the prior grant was not the run's; restore it by hand if it was wanted` };
  }
  if (revokePos) {
    const between = foreign.filter((e) => before(grantPos, pos(e)) && before(pos(e), revokePos));
    if (between.length) {
      return { state: "externally-modified", action: "none", manual: true, detail: `the grant changed (${list(between)}) before the run's revoke landed: the revoke may have removed the owner's newer grant; check it` };
    }
    if (active) {
      let latest;
      for (const event of foreign) {
        if (before(revokePos, pos(event)) && (!latest || before(pos(latest), pos(event)))) latest = event;
      }
      if (!latest || BigInt(latest.until) <= 0n) {
        return { state: "unknown", action: "blocked", detail: "revoke mined but the operator still reads as active without a later grant" };
      }
    }
    return { state: "revoked-by-run", action: "none" };
  }
  if (revoke.outcome === "reverted") {
    return { state: "revoke-failed", action: "none", manual: true, detail: `the run's revoke ${revoke.receipt.transactionHash} reverted: check why, then revoke by hand if the grant is still the run's` };
  }
  const later = foreign.filter((e) => before(grantPos, pos(e)));
  if (later.length && active) {
    return {
      state: "externally-modified",
      action: "none",
      manual: true,
      detail: `the owner's operator grant to Stipend changed after the run's grant (${list(later)}) and is active: it is not provably the run's, so it is left as is`,
    };
  }
  if (UNRESOLVED.has(revoke.outcome)) return { state: "revoke-pending", action: "blocked", detail: `journaled revoke unresolved: ${revoke.detail}` };
  if (later.length) {
    return { state: "revoked-externally", action: "none", detail: `changed after the run's grant (${list(later)}) and inactive now: nothing to revoke` };
  }
  if (!active) return { state: "expired", action: "none", detail: "the run's grant has expired; nothing to revoke" };
  if (!Number.isSafeInteger(snapshotNonce) || snapshotNonce < 0) {
    return { state: "unknown", action: "blocked", detail: "the snapshot does not establish the owner's nonce" };
  }
  return { state: "granted-by-run", action: "revoke", snapshotNonce };
}

/** The run's Stipend allowance. */
export async function assessAllowance({ journal, reads, ids }) {
  const entries = journal.all();
  const create = await resolveEntry(entries[ALLOWANCE_CREATE], reads);
  if (NOT_SENT.has(create.outcome)) {
    return { state: create.outcome === "reverted" ? "create-failed" : "not-created", action: "none", detail: create.detail ?? `createAllowance ${create.outcome}` };
  }
  if (UNRESOLVED.has(create.outcome)) return { state: "unknown", action: "blocked", detail: `createAllowance unresolved: ${create.detail}` };
  const r = create.receipt;
  const expectedAgent = journal.run().rfq?.address ?? entries[ALLOWANCE_CREATE].intent?.args?.[0];
  const created = lc(r.from) === lc(ids.owner) && lc(r.to) === lc(ids.stipend) ? reads.allowanceCreatedEvents(r) : [];
  if (created.length !== 1) {
    return { state: "unknown", action: "none", manual: true, detail: `createAllowance mined but ${created.length} AllowanceCreated events from Stipend in its receipt: the allowance id is not established` };
  }
  const { id, owner, agent } = created[0];
  if (lc(owner) !== lc(ids.owner) || !expectedAgent || lc(agent) !== lc(expectedAgent)) {
    return { state: "unknown", action: "none", manual: true, id, detail: "the AllowanceCreated event does not name the run's owner and RFQ contract" };
  }
  const revoke = await resolveEntry(entries[ALLOWANCE_REVOKE], reads);
  let info;
  try {
    info = await reads.getAllowance(id);
    if (typeof info?.revoked !== "boolean") throw new Error("the allowance's live revocation state was not returned");
  } catch (e) {
    return { state: "unknown", action: "blocked", id, detail: `getAllowance failed: ${msg(e)}` };
  }
  if (lc(info.owner) !== lc(ids.owner) || lc(info.agent) !== lc(expectedAgent)) {
    return { state: "unknown", action: "none", manual: true, id, detail: "the allowance's live owner or agent is not the run's" };
  }
  if (UNRESOLVED.has(revoke.outcome)) return { state: "revoke-pending", action: "blocked", id, detail: `journaled revoke unresolved: ${revoke.detail}` };
  if (revoke.outcome === "mined") {
    const rr = revoke.receipt;
    if (lc(rr.from) !== lc(ids.owner) || lc(rr.to) !== lc(ids.stipend) || BigInt(rr.blockNumber) < BigInt(r.blockNumber)) {
      return { state: "unknown", action: "none", manual: true, id, detail: "the journaled revoke's receipt is not from the run's owner to Stipend after the allowance was created" };
    }
    if (!info.revoked) return { state: "unknown", action: "blocked", id, detail: "revoke mined but the allowance still reads as active" };
    return { state: "revoked-by-run", action: "none", id };
  }
  if (info.revoked) return { state: "revoked-externally", action: "none", id };
  if (revoke.outcome === "reverted") {
    return { state: "revoke-failed", action: "none", manual: true, id, detail: `the run's revoke ${revoke.receipt.transactionHash} reverted: check why, then revoke allowance ${id} by hand` };
  }
  return { state: "created-by-run", action: "revoke", id };
}

/**
 * Assess both permissions, then revoke what is provably the run's. Never throws for a step: every outcome is in the
 * returned report, which is also journaled (`run.cleanup`).
 * @param {object} p
 * @param {object} p.journal  run-journal object (get/all/run/updateRun)
 * @param {object} p.reads    read-only chain reads (see the assess functions and resolveEntry)
 * @param {object} p.ids      {owner, spender (Stipend), token, stipend}
 * @param {object} p.send     {revokeAllowance(id), revokeTokenOperator(snapshotNonce)}: each sends ONE journaled transaction
 * @param {boolean} [p.keep]  --keep-permissions: assess, report, send nothing
 */
export async function runCleanup({ journal, reads, ids, send, keep = false }) {
  const report = { allowance: undefined, tokenOperator: undefined, blockedBy: [], instructions: [] };

  // Check every owner transaction before each permission assessment, so the permission reads are closest to the send.
  const unresolvedOwner = async () => {
    const out = [];
    for (const [label, e] of Object.entries(journal.all())) {
      if (lc(e?.intent?.from) !== lc(ids.owner)) continue;
      const res = await resolveEntry(e, reads);
      if (UNRESOLVED.has(res.outcome)) out.push(`${label}: ${res.detail}`);
    }
    return out;
  };

  let unknownSend; // a revoke of this cleanup whose outcome is unknown: no further owner transaction, whatever the reads say
  const steps = [
    ["allowance", ALLOWANCE_REVOKE, () => assessAllowance({ journal, reads, ids }), (a) => send.revokeAllowance(a.id)],
    ["tokenOperator", TOKEN_OPERATOR_REVOKE, () => assessTokenOperator({ journal, reads, ids }), (a) => send.revokeTokenOperator(a.snapshotNonce)],
  ];
  for (const [name, ownLabel, assess, revoke] of steps) {
    let a, blocking;
    try {
      blocking = keep ? [] : [...(unknownSend ? [unknownSend] : []), ...(await unresolvedOwner())];
      a = await assess();
    } catch (e) {
      a = { state: "unknown", action: "blocked", detail: `assessment failed: ${msg(e)}` };
    }
    if (a.action === "revoke") {
      for (const b of blocking) if (!report.blockedBy.includes(b)) report.blockedBy.push(b);
      if (keep) a = { ...a, action: "kept", detail: "--keep-permissions: left in place" };
      else if (blocking.length) a = { ...a, action: "blocked", detail: `not sent: unresolved owner transaction(s): ${blocking.join("; ")}` };
      else {
        try {
          await revoke(a);
          // Re-assess from the receipts (the revoke is now mined) and re-read the live state.
          let re;
          try {
            re = await assess();
          } catch (e) {
            re = { state: "unknown", action: "blocked", detail: `re-assessment failed: ${msg(e)}` };
          }
          a = re.action === "revoke" ? { ...re, action: "blocked", detail: `after the revoke: ${re.detail ?? re.state}` } : re;
        } catch (e) {
          const unknown = e?.name === "TransactionOutcomeUnknown";
          if (unknown) unknownSend = `${ownLabel}: outcome unknown`;
          a = { ...a, action: "blocked", detail: `revoke ${unknown ? "outcome unknown" : "failed"}: ${msg(e)}` };
        }
      }
    } else if (a.action === "blocked") {
      // Record an unresolved transaction or an unavailable permission read from this step.
      if (a.detail && !report.blockedBy.includes(`${name}: ${a.detail}`)) report.blockedBy.push(`${name}: ${a.detail}`);
    }
    report[name] = a;
  }

  const all = [report.allowance, report.tokenOperator];
  if (all.some((a) => a.manual)) report.status = CLEANUP.MANUAL;
  else if (all.some((a) => a.action === "blocked")) report.status = CLEANUP.INCOMPLETE;
  else if (all.some((a) => a.action === "kept")) report.status = CLEANUP.KEPT;
  else report.status = CLEANUP.COMPLETE;

  for (const [name, a] of [["allowance", report.allowance], ["tokenOperator", report.tokenOperator]]) {
    if (a.manual) report.instructions.push(`${name}: ${a.detail}. Check it on a block explorer; revoke it by hand only if it is not wanted.`);
    else if (a.action === "blocked") {
      report.instructions.push(
        `${name}: ${a.detail}. Wait for the transaction (or the RPC) and re-run with --journal <file> --cleanup-only.`,
      );
    }
  }
  try {
    journal.updateRun({ cleanup: { status: report.status, at: new Date().toISOString(), allowance: report.allowance, tokenOperator: report.tokenOperator } });
  } catch (e) {
    report.status = report.status === CLEANUP.COMPLETE ? CLEANUP.INCOMPLETE : report.status;
    report.instructions.push(`the cleanup report could not be journaled: ${msg(e)}`);
  }
  return report;
}
