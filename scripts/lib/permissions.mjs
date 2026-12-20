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
//   - no NEW owner transaction is sent while another owner transaction of the run is unresolved (pending, or of
//     unknown fate): it could take or race the same nonce. A step may follow its OWN journaled, unresolved revoke
//     (sendSafely re-broadcasts the same bytes or waits); a revoke whose outcome is unknown stops every further
//     owner transaction of the cleanup;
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
      if (entry.intent?.from && lc(r.from) !== lc(entry.intent.from)) {
        return { outcome: "unknown", detail: `receipt of ${entry.hash} is from ${r.from}, not the journaled account` };
      }
      return { outcome: r.status === "success" ? "mined" : "reverted", receipt: r };
    }
    if (await reads.getTx(entry.hash)) return { outcome: "pending", detail: `${entry.hash} is pending` };
    const from = entry.intent?.from;
    if (from && Number.isInteger(entry.nonce) && (await reads.getLatestNonce(from)) > entry.nonce) {
      const taker = await reads.findNonceTx(from, entry.nonce);
      if (taker && lc(taker) !== lc(entry.hash)) return { outcome: "dropped", detail: `nonce ${entry.nonce} was taken by ${taker}` };
      if (taker) return { outcome: "unknown", detail: `${entry.hash} took nonce ${entry.nonce} but its receipt is not visible yet` };
      return { outcome: "unknown", detail: `nonce ${entry.nonce} is used but its transaction was not found` };
    }
    if (entry.broadcastAttempted === false) return { outcome: "never-broadcast", detail: `${entry.hash} was signed but never broadcast` };
    // Refused outright by the node the only time its bytes left the process (sendSafely dropped the raw bytes). Only
    // after the hash and nonce checks above: a hit there (e.g. a relay that fanned the bytes out) wins.
    if (entry.status === "rejected") return { outcome: "never-broadcast", detail: `${entry.hash} was rejected at broadcast: ${entry.reason ?? "fatal"}` };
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
  const ev = reads.operatorSetEvents(r).find((e) => lc(e.holder) === lc(ids.owner) && lc(e.operator) === lc(ids.spender));
  if (lc(r.to) !== lc(ids.token) || !ev || String(ev.until) !== String(rec.until)) {
    return { state: "unknown", action: "none", manual: true, detail: "the journaled grant's receipt does not carry the run's OperatorSet(owner, Stipend, until) event" };
  }
  const revoke = await resolveEntry(entries[TOKEN_OPERATOR_REVOKE], reads);
  // The run's own revoke is journaled but unresolved: follow it (sendSafely re-broadcasts the SAME bytes or waits).
  if (UNRESOLVED.has(revoke.outcome)) return { state: "revoke-pending", action: "revoke", follow: true, detail: `following the journaled revoke: ${revoke.detail}` };
  // Events and the live grant are read at ONE block (`head`), from the block at which the run saw no grant (so a
  // grant someone else made between that check and the run's own grant is seen too).
  const pos = (e) => [BigInt(e.blockNumber), Number(e.logIndex)];
  const before = (a, b) => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
  const grantPos = [BigInt(r.blockNumber), Number(ev.logIndex)];
  let events, active;
  try {
    // isOperator at `absentAtBlock` already reflects that block's events: scan from the next one.
    const from = rec.absentAtBlock !== undefined ? BigInt(rec.absentAtBlock) + 1n : BigInt(r.blockNumber);
    ({ events, active } = await reads.operatorStateSince(from < grantPos[0] ? from : grantPos[0], grantPos[0]));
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
  if (revoke.outcome === "mined") {
    const revEv = reads.operatorSetEvents(revoke.receipt).find((e) => lc(e.holder) === lc(ids.owner) && lc(e.operator) === lc(ids.spender));
    const revPos = revEv ? [BigInt(revoke.receipt.blockNumber), Number(revEv.logIndex)] : [BigInt(revoke.receipt.blockNumber), 0];
    const between = foreign.filter((e) => before(grantPos, pos(e)) && before(pos(e), revPos));
    if (between.length) {
      return { state: "externally-modified", action: "none", manual: true, detail: `the grant changed (${list(between)}) before the run's revoke landed: the revoke may have removed the owner's newer grant; check it` };
    }
    // Anything after the run's revoke is the owner's own later business: the run's cleanup is done.
    return { state: "revoked-by-run", action: "none" };
  }
  if (revoke.outcome === "reverted") {
    return { state: "revoke-failed", action: "none", manual: true, detail: `the run's revoke ${revoke.receipt.transactionHash} reverted: check why, then revoke by hand if the grant is still the run's` };
  }
  const later = foreign.filter((e) => before(grantPos, pos(e)));
  if (later.length && !active) {
    return { state: "revoked-externally", action: "none", detail: `changed after the run's grant (${list(later)}) and inactive now: nothing to revoke` };
  }
  if (later.length) {
    return {
      state: "externally-modified",
      action: "none",
      manual: true,
      detail: `the owner's operator grant to Stipend changed after the run's grant (${list(later)}) and is active: it is not provably the run's, so it is left as is`,
    };
  }
  if (!active) return { state: "expired", action: "none", detail: "the run's grant has expired; nothing to revoke" };
  return { state: "granted-by-run", action: "revoke" };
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
  const created = lc(r.to) === lc(ids.stipend) ? reads.allowanceCreatedEvents(r) : [];
  if (created.length !== 1) {
    return { state: "unknown", action: "none", manual: true, detail: `createAllowance mined but ${created.length} AllowanceCreated events from Stipend in its receipt: the allowance id is not established` };
  }
  const { id, owner, agent } = created[0];
  if (lc(owner) !== lc(ids.owner) || !expectedAgent || lc(agent) !== lc(expectedAgent)) {
    return { state: "unknown", action: "none", manual: true, id, detail: "the AllowanceCreated event does not name the run's owner and RFQ contract" };
  }
  const revoke = await resolveEntry(entries[ALLOWANCE_REVOKE], reads);
  if (UNRESOLVED.has(revoke.outcome)) return { state: "revoke-pending", action: "revoke", follow: true, id, detail: `following the journaled revoke: ${revoke.detail}` };
  let info;
  try {
    info = await reads.getAllowance(id);
  } catch (e) {
    return { state: "unknown", action: "blocked", id, detail: `getAllowance failed: ${msg(e)}` };
  }
  if (lc(info.owner) !== lc(ids.owner) || lc(info.agent) !== lc(expectedAgent)) {
    return { state: "unknown", action: "none", manual: true, id, detail: "the allowance's live owner or agent is not the run's" };
  }
  if (info.revoked) return { state: revoke.outcome === "mined" ? "revoked-by-run" : "revoked-externally", action: "none", id };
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
 * @param {object} p.send     {revokeAllowance(id), revokeTokenOperator()}: each sends ONE journaled transaction
 * @param {boolean} [p.keep]  --keep-permissions: assess, report, send nothing
 */
export async function runCleanup({ journal, reads, ids, send, keep = false }) {
  const report = { allowance: undefined, tokenOperator: undefined, blockedBy: [], instructions: [] };

  // Nonce safety: an unresolved owner transaction of this run blocks every new owner transaction. Re-read before
  // each step; a step may only follow its OWN journaled revoke (same signed bytes, same nonce).
  const unresolvedOwner = async (ownLabel) => {
    const out = [];
    for (const [label, e] of Object.entries(journal.all())) {
      if (label === ownLabel || lc(e?.intent?.from) !== lc(ids.owner)) continue;
      const res = await resolveEntry(e, reads);
      if (UNRESOLVED.has(res.outcome)) out.push(`${label}: ${res.detail}`);
    }
    return out;
  };

  let unknownSend; // a revoke of this cleanup whose outcome is unknown: no further owner transaction, whatever the reads say
  const steps = [
    ["allowance", ALLOWANCE_REVOKE, () => assessAllowance({ journal, reads, ids }), (a) => send.revokeAllowance(a.id), async (a) => (await reads.getAllowance(a.id)).revoked],
    ["tokenOperator", TOKEN_OPERATOR_REVOKE, () => assessTokenOperator({ journal, reads, ids }), () => send.revokeTokenOperator(), async () => !(await reads.isOperator())],
  ];
  for (const [name, ownLabel, assess, revoke, verifyRevoked] of steps) {
    let a;
    try {
      a = await assess();
    } catch (e) {
      a = { state: "unknown", action: "blocked", detail: `assessment failed: ${msg(e)}` };
    }
    if (a.action === "revoke") {
      const blocking = keep ? [] : [...(unknownSend ? [unknownSend] : []), ...(await unresolvedOwner(ownLabel))];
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
          if (re.state === "revoked-by-run") {
            a = (await verifyRevoked(a)) ? re : { ...re, action: "blocked", detail: "revoke mined but the permission still reads as active" };
          } else {
            a = re.action === "revoke" ? { ...re, action: "blocked", detail: `after the revoke: ${re.detail ?? re.state}` } : re;
          }
        } catch (e) {
          const unknown = e?.name === "TransactionOutcomeUnknown";
          if (unknown) unknownSend = `${ownLabel}: outcome unknown`;
          a = { ...a, action: "blocked", detail: `revoke ${unknown ? "outcome unknown" : "failed"}: ${msg(e)}` };
        }
      }
    } else if (a.action === "blocked") {
      // An unresolved earlier transaction (grant or createAllowance) of this step: also counted as blocking.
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
        `${name}: ${a.detail}. Wait for the transaction (or the RPC) and re-run with --journal <file> --cleanup-only. ` +
          "A journaled transaction that never reached a node is re-broadcast (same bytes) only by a resume (--journal <file> without --cleanup-only).",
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
