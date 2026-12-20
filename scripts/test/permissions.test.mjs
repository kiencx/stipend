// Round 2 (R2-M02): permission lifecycle and cleanup. A fake chain of receipts, events and live reads; a fake
// sender that records every revoke. No network.
//   node --test scripts/test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { runCleanup, assessTokenOperator, CLEANUP, TOKEN_OPERATOR_GRANT, TOKEN_OPERATOR_REVOKE, ALLOWANCE_CREATE, ALLOWANCE_REVOKE } from "../lib/permissions.mjs";
import { TransactionOutcomeUnknown } from "../lib/live-safety.mjs";

const OWNER = "0x00000000000000000000000000000000000000a1";
const STIPEND = "0x00000000000000000000000000000000000000aa";
const TOKEN = "0x00000000000000000000000000000000000000bb";
const RFQ = "0x00000000000000000000000000000000000000cc";
const IDS = { owner: OWNER, spender: STIPEND, token: TOKEN, stipend: STIPEND };
const UNTIL = "1800000000";

/** A run that granted the token operator and created allowance 7; both still active. Options alter it. */
function world(o = {}) {
  const w = {
    entries: {},
    run: { rfq: { address: RFQ }, tokenOperator: { initial: "absent", until: UNTIL } },
    receipts: new Map(),
    pending: new Set(),
    latestNonce: 20,
    nonceTakers: new Map(),
    active: true,
    events: [],
    allowances: new Map([["7", { owner: OWNER, agent: RFQ, revoked: false }]]),
    sent: [],
    fail: new Set(),
    revokeAllowanceError: undefined,
    revokeOperatorError: undefined,
    block: 200n,
  };
  const entry = (label, hash, nonce, extra = {}) => (w.entries[label] = { hash, nonce, status: "signed", broadcastAttempted: true, intent: { from: OWNER, args: [RFQ] }, ...extra });
  w.mine = (hash, r) => w.receipts.set(hash, { status: "success", from: OWNER, transactionHash: hash, logs: [], ...r });
  entry(TOKEN_OPERATOR_GRANT, "0xgrant", 3);
  w.mine("0xgrant", { to: TOKEN, blockNumber: 100n, opEvents: [{ holder: OWNER, operator: STIPEND, until: UNTIL, logIndex: 1 }] });
  w.events.push({ transactionHash: "0xgrant", blockNumber: 100n, logIndex: 1, until: UNTIL });
  entry(ALLOWANCE_CREATE, "0xcreate", 4);
  w.mine("0xcreate", { to: STIPEND, blockNumber: 101n, created: [{ id: "7", owner: OWNER, agent: RFQ }] });
  const read = (name, f) => async (...a) => {
    if (w.fail.has(name)) throw new Error(`HTTP request failed. Status: 503 (${name})`);
    return f(...a);
  };
  w.reads = {
    getReceipt: read("getReceipt", (h) => w.receipts.get(h) ?? null),
    getTx: read("getTx", (h) => (w.pending.has(h) ? { hash: h } : null)),
    getLatestNonce: read("getLatestNonce", () => w.latestNonce),
    findNonceTx: read("findNonceTx", (a, n) => w.nonceTakers.get(n) ?? null),
    isOperator: read("isOperator", () => w.active),
    operatorSetEvents: (r) => r.opEvents ?? [],
    operatorStateSince: read("operatorStateSince", (from, minHead) => {
      if (w.head !== undefined && w.head < minHead) throw new Error(`head ${w.head} is below block ${minHead}`);
      if (w.fail.has("isOperator")) throw new Error("HTTP request failed. Status: 503 (isOperator)");
      return { events: w.events.filter((e) => e.blockNumber >= from), active: w.active, snapshotNonce: w.latestNonce };
    }),
    allowanceCreatedEvents: (r) => r.created ?? [],
    getAllowance: read("getAllowance", (id) => ({ ...w.allowances.get(String(id)) })),
  };
  // Each revoke is one journaled, mined owner transaction (as send() + sendSafely would leave it).
  w.send = {
    revokeAllowance: async (id) => {
      w.sent.push(`revokeAllowance(${id})`);
      if (w.revokeAllowanceError) {
        if (w.revokeAllowanceError.name === "TransactionOutcomeUnknown") entry(ALLOWANCE_REVOKE, "0xrevA", 30); // journaled, fate unknown
        throw w.revokeAllowanceError;
      }
      entry(ALLOWANCE_REVOKE, "0xrevA", 30, { status: "mined" });
      w.mine("0xrevA", { to: STIPEND, blockNumber: ++w.block });
      w.allowances.get(String(id)).revoked = true;
    },
    revokeTokenOperator: async () => {
      w.sent.push("revokeTokenOperator");
      if (w.revokeOperatorError) throw w.revokeOperatorError;
      entry(TOKEN_OPERATOR_REVOKE, "0xrevT", 31, { status: "mined" });
      w.mine("0xrevT", { to: TOKEN, blockNumber: ++w.block, opEvents: [{ holder: OWNER, operator: STIPEND, until: "0", logIndex: 0 }] });
      w.events.push({ transactionHash: "0xrevT", blockNumber: w.block, logIndex: 0, until: "0" });
      w.active = false;
    },
  };
  w.journal = {
    get: (l) => w.entries[l],
    all: () => w.entries,
    run: () => w.run,
    updateRun: (patch) => Object.assign(w.run, patch),
  };
  w.cleanup = (opts = {}) => runCleanup({ journal: w.journal, reads: w.reads, ids: IDS, send: w.send, ...opts });
  w.entry = entry;
  o.setup?.(w);
  return w;
}

test("temporary grant created by this run + allowance: both revoked, verified, COMPLETE", async () => {
  const w = world();
  const r = await w.cleanup();
  assert.equal(r.status, CLEANUP.COMPLETE);
  assert.deepEqual(w.sent, ["revokeAllowance(7)", "revokeTokenOperator"]);
  assert.equal(r.allowance.state, "revoked-by-run");
  assert.equal(r.tokenOperator.state, "revoked-by-run");
  assert.equal(w.run.cleanup.status, CLEANUP.COMPLETE, "journaled");
});

test("cleanup-only resumed twice: idempotent, the second run sends nothing and is COMPLETE", async () => {
  const w = world();
  await w.cleanup();
  w.sent.length = 0;
  const r = await w.cleanup();
  assert.equal(r.status, CLEANUP.COMPLETE);
  assert.deepEqual(w.sent, []);
  assert.equal(r.tokenOperator.state, "revoked-by-run");
  assert.equal(r.allowance.state, "revoked-by-run");
});

test("existing (pre-existing) token operator grant: never revoked", async () => {
  const w = world({
    setup: (w) => {
      w.run.tokenOperator = { initial: "preexisting" };
      delete w.entries[TOKEN_OPERATOR_GRANT];
    },
  });
  const r = await w.cleanup();
  assert.deepEqual(w.sent, ["revokeAllowance(7)"]);
  assert.equal(r.tokenOperator.state, "preexisting");
  assert.equal(r.status, CLEANUP.COMPLETE);
  assert.equal(w.active, true, "the owner's grant is untouched");
});

test("grant transaction reverted: nothing to revoke for it; the allowance is still cleaned", async () => {
  const w = world({ setup: (w) => w.mine("0xgrant", { status: "reverted", to: TOKEN, blockNumber: 100n }) });
  const r = await w.cleanup();
  assert.equal(r.tokenOperator.state, "grant-failed");
  assert.deepEqual(w.sent, ["revokeAllowance(7)"]);
  assert.equal(r.status, CLEANUP.COMPLETE);
});

test("grant receipt temporarily missing (still pending): nothing sent at all (nonce safety), INCOMPLETE; later COMPLETE", async () => {
  const w = world({
    setup: (w) => {
      w.receipts.delete("0xgrant");
      w.pending.add("0xgrant");
    },
  });
  const r = await w.cleanup();
  assert.equal(r.status, CLEANUP.INCOMPLETE);
  assert.deepEqual(w.sent, [], "no owner transaction while an owner transaction is unresolved");
  assert.equal(r.allowance.action, "blocked", "the allowance revoke waits too");
  assert.match(r.instructions.join(" "), /re-run with --journal <file> --cleanup-only/);
  // The grant lands; the cleanup is re-run.
  w.pending.delete("0xgrant");
  w.mine("0xgrant", { to: TOKEN, blockNumber: 100n, opEvents: [{ holder: OWNER, operator: STIPEND, until: UNTIL, logIndex: 1 }] });
  const r2 = await w.cleanup();
  assert.equal(r2.status, CLEANUP.COMPLETE);
  assert.deepEqual(w.sent, ["revokeAllowance(7)", "revokeTokenOperator"]);
});

test("grant journaled but never broadcast: not granted, nothing revoked for it", async () => {
  const w = world({
    setup: (w) => {
      w.receipts.delete("0xgrant");
      w.entries[TOKEN_OPERATOR_GRANT].broadcastAttempted = false;
      w.latestNonce = 3; // its nonce is still free
      w.active = false;
    },
  });
  const r = await w.cleanup();
  assert.equal(r.tokenOperator.state, "not-granted");
  assert.deepEqual(w.sent, ["revokeAllowance(7)"]);
  assert.equal(r.status, CLEANUP.COMPLETE);
});

test("grant dropped (its nonce provably taken by another transaction): not granted", async () => {
  const w = world({
    setup: (w) => {
      w.receipts.delete("0xgrant");
      w.nonceTakers.set(3, "0xforeign");
      w.active = false;
    },
  });
  const r = await w.cleanup();
  assert.equal(r.tokenOperator.state, "not-granted");
  assert.deepEqual(w.sent, ["revokeAllowance(7)"]);
});

test("grant broadcast with an unknown fate and its nonce used, taker not found: unresolved, nothing sent", async () => {
  const w = world({ setup: (w) => w.receipts.delete("0xgrant") }); // latestNonce 20 > 3, no taker found (lagging RPC)
  const r = await w.cleanup();
  assert.equal(r.status, CLEANUP.INCOMPLETE);
  assert.deepEqual(w.sent, []);
});

test("createAllowance reverted: no allowance to revoke; the token operator is still revoked", async () => {
  const w = world({ setup: (w) => w.mine("0xcreate", { status: "reverted", to: STIPEND, blockNumber: 101n }) });
  const r = await w.cleanup();
  assert.equal(r.allowance.state, "create-failed");
  assert.deepEqual(w.sent, ["revokeTokenOperator"]);
  assert.equal(r.status, CLEANUP.COMPLETE);
});

test("createAllowance receipt missing (may still land): the token step is assessed and reported but NOT sent", async () => {
  const w = world({ setup: (w) => w.receipts.delete("0xcreate") });
  const r = await w.cleanup();
  assert.equal(r.status, CLEANUP.INCOMPLETE);
  assert.deepEqual(w.sent, []);
  assert.equal(r.tokenOperator.state, "granted-by-run", "the token step's information is kept");
  assert.equal(r.tokenOperator.action, "blocked");
  assert.match(r.tokenOperator.detail, /unresolved owner transaction/);
  assert.equal(r.instructions.length, 2, "instructions for both steps");
});

test("missing AllowanceCreated event: MANUAL for the allowance, the token operator is still revoked", async () => {
  const w = world({ setup: (w) => w.mine("0xcreate", { to: STIPEND, blockNumber: 101n, created: [] }) });
  const r = await w.cleanup();
  assert.equal(r.status, CLEANUP.MANUAL);
  assert.equal(r.allowance.manual, true);
  assert.deepEqual(w.sent, ["revokeTokenOperator"]);
});

test("an AllowanceCreated event for another agent is not the run's allowance: MANUAL, not revoked", async () => {
  const w = world({ setup: (w) => w.mine("0xcreate", { to: STIPEND, blockNumber: 101n, created: [{ id: "7", owner: OWNER, agent: "0x00000000000000000000000000000000000000dd" }] }) });
  const r = await w.cleanup();
  assert.equal(r.status, CLEANUP.MANUAL);
  assert.ok(!w.sent.some((x) => x.startsWith("revokeAllowance")));
});

test("allowance already revoked (by the owner): nothing sent for it", async () => {
  const w = world({ setup: (w) => (w.allowances.get("7").revoked = true) });
  const r = await w.cleanup();
  assert.equal(r.allowance.state, "revoked-externally");
  assert.deepEqual(w.sent, ["revokeTokenOperator"]);
  assert.equal(r.status, CLEANUP.COMPLETE);
});

test("owner externally EXTENDED the grant after the run: left alone, MANUAL_CLEANUP_REQUIRED", async () => {
  const w = world({ setup: (w) => w.events.push({ transactionHash: "0xownerExtends", blockNumber: 150n, logIndex: 0, until: "1900000000" }) });
  const r = await w.cleanup();
  assert.equal(r.tokenOperator.state, "externally-modified");
  assert.equal(r.status, CLEANUP.MANUAL);
  assert.deepEqual(w.sent, ["revokeAllowance(7)"], "the extended grant is not revoked");
  assert.equal(w.active, true);
  assert.match(r.instructions.join(" "), /revoke it by hand only if it is not wanted/);
});

test("owner externally REPLACED the grant (revoke then a new grant, same block as ours): left alone, MANUAL", async () => {
  const w = world({
    setup: (w) => {
      w.events.push({ transactionHash: "0xownerRevokes", blockNumber: 100n, logIndex: 5, until: "0" });
      w.events.push({ transactionHash: "0xownerRegrants", blockNumber: 120n, logIndex: 2, until: "1700000000" });
    },
  });
  const r = await w.cleanup();
  assert.equal(r.tokenOperator.state, "externally-modified");
  assert.ok(!w.sent.includes("revokeTokenOperator"));
});

test("owner externally revoked the grant: nothing left to revoke, COMPLETE", async () => {
  const w = world({
    setup: (w) => {
      w.events.push({ transactionHash: "0xownerRevokes", blockNumber: 130n, logIndex: 0, until: "0" });
      w.active = false;
    },
  });
  const r = await w.cleanup();
  assert.equal(r.tokenOperator.state, "revoked-externally");
  assert.ok(!w.sent.includes("revokeTokenOperator"));
  assert.equal(r.status, CLEANUP.COMPLETE);
});

test("the grant expired: nothing to revoke", async () => {
  const w = world({ setup: (w) => (w.active = false) });
  const r = await w.cleanup();
  assert.equal(r.tokenOperator.state, "expired");
  assert.ok(!w.sent.includes("revokeTokenOperator"));
});

test("a grant receipt without the run's OperatorSet event (or another until) is not the run's: MANUAL", async () => {
  for (const opEvents of [[], [{ holder: OWNER, operator: STIPEND, until: "1", logIndex: 1 }], [{ holder: OWNER, operator: TOKEN, until: UNTIL, logIndex: 1 }]]) {
    const w = world({ setup: (w) => w.mine("0xgrant", { to: TOKEN, blockNumber: 100n, opEvents }) });
    const r = await w.cleanup();
    assert.equal(r.tokenOperator.manual, true);
    assert.ok(!w.sent.includes("revokeTokenOperator"));
  }
});

test("a grant journaled without the run's prior-state record is never revoked", async () => {
  const w = world({ setup: (w) => delete w.run.tokenOperator });
  const r = await w.cleanup();
  assert.equal(r.tokenOperator.manual, true);
  assert.ok(!w.sent.includes("revokeTokenOperator"));
});

test("cleanup interrupted halfway (allowance revoked, crash before the token revoke): the re-run finishes it", async () => {
  const w = world();
  w.revokeOperatorError = new Error("process killed");
  const r = await w.cleanup();
  assert.equal(r.status, CLEANUP.INCOMPLETE);
  assert.equal(r.allowance.state, "revoked-by-run");
  w.revokeOperatorError = undefined;
  w.sent.length = 0;
  const r2 = await w.cleanup();
  assert.deepEqual(w.sent, ["revokeTokenOperator"], "only what is missing");
  assert.equal(r2.status, CLEANUP.COMPLETE);
});

test("a rejected revoke blocks new owner sends until a foreign transaction provably takes its nonce", async () => {
  const w = world();
  const revoke = w.send.revokeAllowance;
  w.send.revokeAllowance = async () => {
    w.sent.push("revokeAllowance(7)");
    w.entry(ALLOWANCE_REVOKE, "0xrejected", 29, { status: "rejected", reason: "insufficient funds" });
    throw new Error("insufficient funds for gas * price + value");
  };
  const r = await w.cleanup();
  assert.equal(r.status, CLEANUP.INCOMPLETE);
  assert.equal(r.tokenOperator.action, "blocked");
  assert.deepEqual(w.sent, ["revokeAllowance(7)"]);
  w.sent.length = 0;
  w.send.revokeAllowance = revoke;
  const unresolved = await w.cleanup();
  assert.equal(unresolved.allowance.action, "blocked");
  assert.match(unresolved.instructions.join(" "), /recorded nonce 29/);
  assert.deepEqual(w.sent, [], "an empty receipt and pending lookup do not resolve a rejected send");

  w.latestNonce = 30;
  w.nonceTakers.set(29, "0xforeign");
  const r2 = await w.cleanup();
  assert.equal(r2.status, CLEANUP.COMPLETE);
  assert.equal(r2.allowance.state, "revoked-by-run");
  assert.deepEqual(w.sent, ["revokeAllowance(7)", "revokeTokenOperator"]);
});

test("final review re-review: a rejected grant whose hash nevertheless mined counts as the run's grant", async () => {
  // The grant entry says rejected, but the receipt exists (relay fan-out): it is assessed as mined and revoked.
  const w = world({ setup: (w) => (w.entries[TOKEN_OPERATOR_GRANT].status = "rejected") });
  const r = await w.cleanup();
  assert.equal(r.tokenOperator.state, "revoked-by-run");
  assert.ok(w.sent.includes("revokeTokenOperator"));
});

test("unknown outcome of a revoke: the other revoke is not sent, INCOMPLETE", async () => {
  const w = world();
  w.revokeAllowanceError = new TransactionOutcomeUnknown(ALLOWANCE_REVOKE, "0xrevA", "still pending after the timeout");
  const r = await w.cleanup();
  assert.equal(r.status, CLEANUP.INCOMPLETE);
  assert.deepEqual(w.sent, ["revokeAllowance(7)"], "no second owner transaction behind an unresolved one");
  assert.equal(r.tokenOperator.action, "blocked");
});

test("an RPC result with a different hash cannot resolve the journaled revoke", async () => {
  for (const lookup of ["getReceipt", "getTx"]) {
    const w = world({ setup: (w) => w.entry(ALLOWANCE_REVOKE, "0xrevA", 30, { status: "rejected" }) });
    const read = w.reads[lookup];
    w.reads[lookup] = async (hash) => {
      if (hash !== "0xrevA") return read(hash);
      return { hash: "0xother", transactionHash: "0xother", status: "success", from: OWNER, to: STIPEND, blockNumber: 150n };
    };
    const r = await w.cleanup();
    assert.equal(r.status, CLEANUP.INCOMPLETE);
    assert.match(r.allowance.detail, /different/);
    assert.deepEqual(w.sent, []);
  }
});

test("a rejected allowance revoke visible in a mempool is read-only until it lands", async () => {
  const w = world({ setup: (w) => w.entry(ALLOWANCE_REVOKE, "0xrevA", 30, { status: "rejected" }) });
  w.pending.add("0xrevA");
  let allowanceReads = 0;
  const getAllowance = w.reads.getAllowance;
  w.reads.getAllowance = async (id) => {
    allowanceReads++;
    return getAllowance(id);
  };
  const r = await w.cleanup();
  assert.equal(allowanceReads, 1);
  assert.equal(r.allowance.action, "blocked");
  assert.match(r.allowance.detail, /is pending/);
  assert.equal(r.tokenOperator.action, "blocked");
  assert.deepEqual(w.sent, []);
  assert.equal(r.status, CLEANUP.INCOMPLETE);

  w.pending.delete("0xrevA");
  w.mine("0xrevA", { to: STIPEND, blockNumber: 150n });
  w.allowances.get("7").revoked = true;
  const r2 = await w.cleanup();
  assert.deepEqual(w.sent, ["revokeTokenOperator"]);
  assert.equal(r2.allowance.state, "revoked-by-run");
  assert.equal(r2.status, CLEANUP.COMPLETE);
});

test("cleanup-only refuses a mined operator revoke without proof of the expected zero OperatorSet after the grant", async () => {
  const event = { holder: OWNER, operator: STIPEND, until: "0", logIndex: 0 };
  const variants = [
    { to: RFQ },
    { opEvents: [] },
    { opEvents: [{ ...event, holder: RFQ }] },
    { opEvents: [{ ...event, operator: RFQ }] },
    { opEvents: [{ ...event, until: UNTIL }] },
    { blockNumber: 100n }, // same block, earlier log index than the grant
  ];
  for (const [i, variant] of variants.entries()) {
    const w = world();
    w.entry(TOKEN_OPERATOR_REVOKE, "0xrevT", 31);
    w.mine("0xrevT", { to: TOKEN, blockNumber: 150n, opEvents: [event], ...variant });
    const r = await w.cleanup();
    assert.equal(r.tokenOperator.manual, true, `receipt variant ${i + 1}`);
    assert.ok(!w.sent.includes("revokeTokenOperator"));
  }
});

test("cleanup-only requires a snapshot at or after the mined operator revoke", async () => {
  const w = world();
  await w.cleanup();
  w.head = w.block - 1n;
  w.sent.length = 0;
  const r = await w.cleanup();
  assert.equal(r.tokenOperator.action, "blocked");
  assert.match(r.tokenOperator.detail, /head/);
  assert.deepEqual(w.sent, []);
});

test("operator snapshots must include the known grant and any mined revoke", async () => {
  for (const [hash, variant] of [
    ["0xgrant", { transactionHash: "0xother" }],
    ["0xgrant", { blockNumber: 101n }],
    ["0xgrant", { logIndex: 2 }],
    ["0xgrant", { until: "10" }],
    ["0xrevT", { until: "10" }],
  ]) {
    const w = world();
    if (hash === "0xrevT") await w.cleanup();
    Object.assign(w.events.find((e) => e.transactionHash === hash), variant);
    w.sent.length = 0;
    const r = await w.cleanup();
    assert.equal(r.tokenOperator.action, "blocked");
    assert.match(r.tokenOperator.detail, /snapshot/);
    assert.ok(!w.sent.includes("revokeTokenOperator"));
  }
});

test("the authorized operator revoke receives the owner nonce from the fresh snapshot", async () => {
  const w = world();
  const revoke = w.send.revokeTokenOperator;
  w.send.revokeTokenOperator = (nonce) => {
    assert.equal(nonce, w.latestNonce);
    return revoke();
  };
  assert.equal((await w.cleanup()).status, CLEANUP.COMPLETE);

  const uncertain = world();
  const operatorStateSince = uncertain.reads.operatorStateSince;
  uncertain.reads.operatorStateSince = async (...args) => ({ ...(await operatorStateSince(...args)), snapshotNonce: undefined });
  const r = await uncertain.cleanup();
  assert.equal(r.tokenOperator.action, "blocked");
  assert.match(r.tokenOperator.detail, /nonce/);
  assert.deepEqual(uncertain.sent, ["revokeAllowance(7)"]);
});

test("an unexplained active token operator after a mined revoke blocks both initial cleanup and recovery", async () => {
  const w = world();
  const revoke = w.send.revokeTokenOperator;
  w.send.revokeTokenOperator = async () => {
    await revoke();
    w.active = true; // the live read is still active, with no event explaining it
  };
  const r = await w.cleanup();
  assert.equal(r.tokenOperator.action, "blocked");
  w.sent.length = 0;
  const stillActive = await w.cleanup();
  assert.equal(stillActive.tokenOperator.action, "blocked");
  assert.deepEqual(w.sent, []);
  w.active = false;
  assert.equal((await w.cleanup()).status, CLEANUP.COMPLETE);
  assert.deepEqual(w.sent, []);
});

test("a newer owner operator grant after cleanup's revoke stays active during initial verification", async () => {
  const w = world();
  const revoke = w.send.revokeTokenOperator;
  w.send.revokeTokenOperator = async () => {
    await revoke();
    w.events.push({ transactionHash: "0xownerLater", blockNumber: w.block, logIndex: 1, until: "1900000000" });
    w.active = true;
  };
  const r = await w.cleanup();
  assert.equal(r.tokenOperator.state, "revoked-by-run");
  assert.equal(r.status, CLEANUP.COMPLETE);
  assert.equal(w.active, true);
  assert.deepEqual(w.sent, ["revokeAllowance(7)", "revokeTokenOperator"]);
});

test("a positive OperatorSet followed by a zero OperatorSet does not explain an active operator", async () => {
  const w = world();
  await w.cleanup();
  w.events.push(
    { transactionHash: "0xownerZero", blockNumber: w.block, logIndex: 2, until: "0" },
    { transactionHash: "0xownerPositive", blockNumber: w.block, logIndex: 1, until: "1900000000" },
  );
  w.active = true;
  w.sent.length = 0;
  assert.equal((await w.cleanup()).tokenOperator.action, "blocked");
  assert.deepEqual(w.sent, []);
});

test("cleanup-only cannot resend a mined allowance revoke when the allowance still reads as active", async () => {
  const w = world();
  w.entry(ALLOWANCE_REVOKE, "0xrevA", 30);
  w.mine("0xrevA", { to: STIPEND, blockNumber: 150n });
  const r = await w.cleanup();
  assert.equal(r.allowance.action, "blocked");
  assert.deepEqual(w.sent, ["revokeTokenOperator"]);
  w.sent.length = 0;
  w.allowances.get("7").revoked = true;
  assert.equal((await w.cleanup()).status, CLEANUP.COMPLETE);
  assert.deepEqual(w.sent, []);
});

test("history is checked after the owner nonce guard and before the token operator send", async () => {
  const w = world();
  const getReceipt = w.reads.getReceipt;
  w.entry("other owner operation", "0xownerOperation", 25);
  w.mine("0xownerOperation", { to: TOKEN, blockNumber: 150n });
  let scans = 0;
  w.reads.getReceipt = async (hash) => {
    if (hash === "0xownerOperation" && ++scans === 2) {
      w.events.push({ transactionHash: hash, blockNumber: 150n, logIndex: 1, until: "1900000000" });
    }
    return getReceipt(hash);
  };
  const r = await w.cleanup();
  assert.equal(r.tokenOperator.state, "externally-modified");
  assert.deepEqual(w.sent, ["revokeAllowance(7)"]);
});

test("a reverted revoke is reported MANUAL (not retried forever)", async () => {
  const w = world({
    setup: (w) => {
      w.entry(ALLOWANCE_REVOKE, "0xrevA", 30, { status: "reverted" });
      w.mine("0xrevA", { status: "reverted", to: STIPEND, blockNumber: 150n });
      w.entry(TOKEN_OPERATOR_REVOKE, "0xrevT", 31, { status: "reverted" });
      w.mine("0xrevT", { status: "reverted", to: TOKEN, blockNumber: 151n });
    },
  });
  const r = await w.cleanup();
  assert.equal(r.status, CLEANUP.MANUAL);
  assert.equal(r.allowance.state, "revoke-failed");
  assert.equal(r.tokenOperator.state, "revoke-failed");
  assert.deepEqual(w.sent, []);
});

test("the owner re-grants AFTER the run's revoke: the run's cleanup stays COMPLETE (idempotent), nothing sent", async () => {
  const w = world();
  await w.cleanup();
  w.events.push({ transactionHash: "0xownerLater", blockNumber: 500n, logIndex: 0, until: "1900000000" });
  w.active = true;
  w.sent.length = 0;
  const r = await w.cleanup();
  assert.equal(r.tokenOperator.state, "revoked-by-run");
  assert.equal(r.status, CLEANUP.COMPLETE);
  assert.deepEqual(w.sent, []);
});

test("a foreign grant between the run's 'no grant' check and its own grant: MANUAL, not revoked", async () => {
  const w = world({
    setup: (w) => {
      w.run.tokenOperator.absentAtBlock = "90";
      w.events.push({ transactionHash: "0xownerMeanwhile", blockNumber: 95n, logIndex: 0, until: "1900000000" });
    },
  });
  const r = await w.cleanup();
  assert.equal(r.tokenOperator.state, "externally-modified");
  assert.equal(r.tokenOperator.manual, true);
  assert.ok(!w.sent.includes("revokeTokenOperator"));
});

test("a lagging RPC whose head is below the grant block: no revoke on a stale view", async () => {
  const w = world({ setup: (w) => (w.head = 99n) });
  const r = await w.cleanup();
  assert.equal(r.tokenOperator.action, "blocked");
  assert.ok(!w.sent.includes("revokeTokenOperator"));
  assert.notEqual(r.status, CLEANUP.COMPLETE);
});

test("cleanup RPC failures: no revoke without evidence, never COMPLETE", async () => {
  for (const name of ["operatorStateSince", "isOperator"]) {
    const w = world();
    w.fail.add(name);
    const r = await w.cleanup();
    assert.notEqual(r.status, CLEANUP.COMPLETE, name);
    assert.ok(!w.sent.includes("revokeTokenOperator"), name);
  }
  const w = world();
  w.fail.add("getReceipt");
  const r = await w.cleanup();
  assert.equal(r.status, CLEANUP.INCOMPLETE);
  assert.deepEqual(w.sent, [], "every receipt unknown: nothing sent");
  const g = world();
  g.fail.add("getAllowance");
  const rg = await g.cleanup();
  assert.notEqual(rg.status, CLEANUP.COMPLETE);
  assert.ok(!g.sent.some((x) => x.startsWith("revokeAllowance")));
});

test("a revoke that mined but leaves the permission active is not reported as done", async () => {
  const w = world();
  w.send.revokeTokenOperator = async () => void w.sent.push("revokeTokenOperator"); // nothing changes on chain
  const r = await w.cleanup();
  assert.equal(r.status, CLEANUP.INCOMPLETE);
  assert.equal(r.tokenOperator.action, "blocked");
});

test("--keep-permissions: assessed and reported, nothing sent", async () => {
  const w = world();
  const r = await w.cleanup({ keep: true });
  assert.equal(r.status, CLEANUP.KEPT);
  assert.deepEqual(w.sent, []);
});

test("an unresolved transaction of ANOTHER account (operator, seller) does not block the owner's cleanup", async () => {
  const w = world({ setup: (w) => (w.entries["operator: settle A"] = { hash: "0xsettle", nonce: 9, status: "signed", broadcastAttempted: true, intent: { from: "0x00000000000000000000000000000000000000b2" } }) });
  const r = await w.cleanup();
  assert.equal(r.status, CLEANUP.COMPLETE);
});

test("assessTokenOperator never proposes a revoke without the run's own mined grant", async () => {
  // Exhaustive over the grant's possible fates: only "mined + event + no later change + active" yields a revoke.
  const fates = ["none", "never", "dropped", "reverted", "pending", "unknown", "mined"];
  for (const f of fates) {
    const w = world({
      setup: (w) => {
        if (f !== "mined") w.receipts.delete("0xgrant");
        if (f === "none") delete w.entries[TOKEN_OPERATOR_GRANT];
        if (f === "never") Object.assign(w.entries[TOKEN_OPERATOR_GRANT], { broadcastAttempted: false }), (w.latestNonce = 3);
        if (f === "dropped") w.nonceTakers.set(3, "0xforeign");
        if (f === "reverted") w.mine("0xgrant", { status: "reverted", to: TOKEN, blockNumber: 100n });
        if (f === "pending") w.pending.add("0xgrant");
      },
    });
    const a = await assessTokenOperator({ journal: w.journal, reads: w.reads, ids: IDS });
    assert.equal(a.action === "revoke", f === "mined", f);
  }
});

test("a pending operator revoke stays read-only when the operator changed after the grant", async () => {
  const w = world({ setup: (w) => w.entry(TOKEN_OPERATOR_REVOKE, "0xrevT", 31) });
  w.pending.add("0xrevT");
  w.events.push({ transactionHash: "0xforeign", blockNumber: 140n, logIndex: 0, until: "1900000000" });
  const r = await w.cleanup();
  assert.equal(r.tokenOperator.state, "externally-modified");
  assert.equal(r.status, CLEANUP.MANUAL);
  assert.deepEqual(w.sent, []);

  w.pending.delete("0xrevT");
  w.mine("0xrevT", { to: TOKEN, blockNumber: 160n, opEvents: [{ holder: OWNER, operator: STIPEND, until: "0", logIndex: 0 }] });
  w.events.push({ transactionHash: "0xrevT", blockNumber: 160n, logIndex: 0, until: "0" });
  w.active = false;
  const r2 = await w.cleanup();
  assert.equal(r2.status, CLEANUP.MANUAL);
  assert.match(r2.tokenOperator.detail, /before the run's revoke landed/);
  assert.deepEqual(w.sent, ["revokeAllowance(7)"]);
});

test("an operator history read error with a pending revoke blocks every send", async () => {
  const w = world({ setup: (w) => w.entry(TOKEN_OPERATOR_REVOKE, "0xrevT", 31) });
  w.pending.add("0xrevT");
  w.fail.add("operatorStateSince");
  const r = await w.cleanup();
  assert.equal(r.status, CLEANUP.INCOMPLETE);
  assert.match(r.tokenOperator.detail, /operatorStateSince/);
  assert.deepEqual(w.sent, []);
});

test("review N2: an OperatorSet in the very block where 'no grant' was read is not counted as foreign", async () => {
  const w = world({
    setup: (w) => {
      w.run.tokenOperator.absentAtBlock = "90";
      w.events.push({ transactionHash: "0xownerRevokedOldGrant", blockNumber: 90n, logIndex: 3, until: "0" });
    },
  });
  const r = await w.cleanup();
  assert.equal(r.status, CLEANUP.COMPLETE);
  assert.ok(w.sent.includes("revokeTokenOperator"));
});
