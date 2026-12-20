// Round 2 (R2-H01, R2-M01): the versioned journal, its manifest, atomic persistence, locking, and the binding of a
// journaled operation to its intent. No network: real files in a temporary directory, and a fake chain.
//   node --test scripts/test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { keccak256 } from "viem";
import * as realFs from "node:fs";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join, resolve } from "node:path";
import {
  JournalError,
  resolveJournalPath,
  createJournal,
  openJournal,
  acquireLock,
  atomicWrite,
  manifestMismatches,
  inspectJournal,
  parseJournal,
  IMMUTABLE_FIELDS,
  hashOf,
} from "../lib/run-journal.mjs";
import { sendSafely, memoryJournal } from "../lib/live-safety.mjs";

const dir = () => mkdtempSync(join(tmpdir(), "rfq-journal-"));
const manifest = (o = {}) => ({
  chainId: 97,
  owner: "0x00000000000000000000000000000000000000A1",
  operator: "0x00000000000000000000000000000000000000B2",
  sellers: ["0x00000000000000000000000000000000000000C1", "0x00000000000000000000000000000000000000C2", "0x00000000000000000000000000000000000000C3"],
  stipend: "0xBe8293BCe85F65208AbDe0F28611B377a4A7fDeA",
  token: "0xbD875FBC6048461f703691793049Da082CeF9e78",
  faucet: "0x00000000000000000000000000000000000000F1",
  rfqArtifact: { contract: "StipendRFQ", creationBytecodeKeccak: "0xabc" },
  config: { runner: "rfq-live/2", plan: [{ name: "A", quotes: ["3100000"] }] },
  ...o,
});
const newJournal = (d, m = manifest()) => createJournal(realFs, join(d, "j.json"), { runId: "run-1", createdAt: "2026-12-20T00:00:00Z", ...m });
const code = (c) => (e) => e instanceof JournalError && e.code === c;
const fakeHash = (n) => `0x${BigInt(n).toString(16).padStart(64, "0")}`;
const fileIntent = (fn) => ({ chainId: 97, from: manifest().owner.toLowerCase(), to: manifest().stipend.toLowerCase(), fn, value: "0", args: [] });
const fileEntry = (status, nonce, raw) => {
  const intent = fileIntent("bindAllowance");
  return { hash: raw === undefined ? fakeHash(nonce) : keccak256(raw), nonce, status, raw, broadcastAttempted: true, intent, intentHash: hashOf(intent) };
};

// ---------------------------------------------------------------------------------------------------------------
// Paths: the root cause of R2-H01 (printed path relative to another directory than the one resolved against)
// ---------------------------------------------------------------------------------------------------------------

test("path: a new run gets an absolute path, whatever the working directory", () => {
  const repo = "/work/repo";
  const fromRoot = resolveJournalPath({ cwd: repo, resultsDir: `${repo}/scripts/results`, stamp: "S" });
  const fromScripts = resolveJournalPath({ cwd: `${repo}/scripts`, resultsDir: `${repo}/scripts/results`, stamp: "S" });
  assert.equal(fromRoot.mode, "new");
  assert.equal(fromRoot.path, "/work/repo/scripts/results/journal/rfq-live-S.json");
  assert.equal(fromScripts.path, fromRoot.path, "same file from the repository root and from scripts/");
});

test("path: the printed absolute path resumes the same file from any directory", () => {
  const printed = "/work/repo/scripts/results/journal/rfq-live-S.json";
  for (const cwd of ["/work/repo", "/work/repo/scripts", "/tmp"]) {
    const r = resolveJournalPath({ journalArg: printed, cwd, resultsDir: "/unused", stamp: "X" });
    assert.equal(r.mode, "resume");
    assert.equal(r.path, printed);
  }
});

test("path: a relative --journal is resolved against the working directory (as typed)", () => {
  assert.equal(resolveJournalPath({ journalArg: "results/journal/a.json", cwd: "/work/repo/scripts" }).path, "/work/repo/scripts/results/journal/a.json");
  assert.equal(resolveJournalPath({ journalArg: "scripts/results/journal/a.json", cwd: "/work/repo" }).path, "/work/repo/scripts/results/journal/a.json");
  // The round 1 failure: a repo-relative path typed from scripts/ points to scripts/scripts/...; it must now FAIL
  // (missing file) instead of silently starting an empty journal.
  const wrong = resolveJournalPath({ journalArg: "scripts/results/journal/a.json", cwd: "/work/repo/scripts" }).path;
  assert.equal(wrong, "/work/repo/scripts/scripts/results/journal/a.json");
  assert.throws(() => openJournal(realFs, wrong, manifest()), code("MISSING"));
  assert.throws(() => resolveJournalPath({ journalArg: "", cwd: "/" }), code("USAGE"));
  assert.throws(() => resolveJournalPath({ journalArg: "--dry-run", cwd: "/" }), code("USAGE"));
});

// ---------------------------------------------------------------------------------------------------------------
// Fail closed on a bad journal; never create one on resume
// ---------------------------------------------------------------------------------------------------------------

test("resume: missing, empty, invalid JSON, truncated, wrong schema or version, malformed: refused, nothing created", () => {
  const d = dir();
  const p = join(d, "j.json");
  assert.throws(() => openJournal(realFs, p, manifest()), code("MISSING"));
  assert.equal(existsSync(p), false, "a resume never creates the journal");
  writeFileSync(p, "");
  assert.throws(() => openJournal(realFs, p, manifest()), code("EMPTY"));
  writeFileSync(p, "  \n");
  assert.throws(() => openJournal(realFs, p, manifest()), code("EMPTY"));
  writeFileSync(p, "not json");
  assert.throws(() => openJournal(realFs, p, manifest()), code("CORRUPT"));
  const good = JSON.stringify({ schema: "stipend.rfq-live.journal", version: 2, manifest: { runId: "r", ...manifest() }, params: {}, run: {}, entries: {} }, null, 2);
  writeFileSync(p, good.slice(0, good.length - 7)); // truncated mid-write
  assert.throws(() => openJournal(realFs, p, manifest()), code("CORRUPT"));
  writeFileSync(p, "[]");
  assert.throws(() => openJournal(realFs, p, manifest()), code("CORRUPT"));
  writeFileSync(p, good.replace('"version": 2', '"version": 3'));
  assert.throws(() => openJournal(realFs, p, manifest()), code("SCHEMA"));
  writeFileSync(p, good.replace("stipend.rfq-live.journal", "something.else"));
  assert.throws(() => openJournal(realFs, p, manifest()), code("SCHEMA"));
  writeFileSync(p, good.replace('"entries": {}', '"entries": {"deploy": {"status": "signed"}}'));
  assert.throws(() => openJournal(realFs, p, manifest()), code("SCHEMA"), "an entry without a hash");
  const noOwner = JSON.parse(good);
  delete noOwner.manifest.owner;
  writeFileSync(p, JSON.stringify(noOwner));
  assert.throws(() => openJournal(realFs, p, manifest()), code("SCHEMA"));
  writeFileSync(p, good);
  assert.equal(openJournal(realFs, p, manifest()).manifest.runId, "r");
  rmSync(d, { recursive: true });
});

test("legacy (round 1) journal: refused with recovery instructions, file untouched, still inspectable", () => {
  const d = dir();
  const p = join(d, "legacy.json");
  const legacy = JSON.stringify({ "deploy StipendRFQ": { hash: "0x01", nonce: 3, raw: "0xdeadbeef", status: "mined" }, _deadline: "1700000000" });
  writeFileSync(p, legacy);
  assert.throws(() => openJournal(realFs, p, manifest()), (e) => code("LEGACY")(e) && /inspect-journal/.test(e.message) && /revoke by hand/.test(e.message));
  assert.equal(readFileSync(p, "utf8"), legacy, "never rewritten");
  const listing = inspectJournal(realFs, p);
  assert.equal(listing.schema, "legacy (no manifest)");
  assert.deepEqual(listing.entries.map((e) => e.label), ["deploy StipendRFQ"]);
  assert.ok(!JSON.stringify(listing).includes("deadbeef"), "the listing never shows signed bytes");
  rmSync(d, { recursive: true });
});

// ---------------------------------------------------------------------------------------------------------------
// Manifest (R2-M01)
// ---------------------------------------------------------------------------------------------------------------

test("manifest: every immutable field is checked; addresses case-insensitively; seller ORDER matters", () => {
  const base = manifest();
  assert.deepEqual(manifestMismatches(base, manifest({ owner: base.owner.toLowerCase() })), []);
  const s = base.sellers;
  const cases = {
    chainId: { chainId: 56 },
    owner: { owner: "0x00000000000000000000000000000000000000A9" },
    operator: { operator: "0x00000000000000000000000000000000000000B9" },
    sellers: { sellers: [s[0], s[1], "0x00000000000000000000000000000000000000C9"] },
    sellerOrder: { sellers: [s[1], s[0], s[2]] },
    sellerCount: { sellers: [s[0], s[1]] },
    token: { token: "0x0000000000000000000000000000000000000001" },
    stipend: { stipend: "0x0000000000000000000000000000000000000002" },
    faucet: { faucet: "0x0000000000000000000000000000000000000003" },
    rfqArtifact: { rfqArtifact: { contract: "StipendRFQ", creationBytecodeKeccak: "0xdef" } },
    config: { config: { runner: "rfq-live/2", plan: [{ name: "A", quotes: ["3200000"] }] } },
  };
  for (const [name, o] of Object.entries(cases)) {
    const bad = manifestMismatches(base, manifest(o));
    assert.equal(bad.length, 1, name);
    assert.equal(bad[0], name.startsWith("seller") ? "sellers" : name);
  }
  assert.deepEqual([...IMMUTABLE_FIELDS].sort(), ["chainId", "config", "faucet", "operator", "owner", "rfqArtifact", "sellers", "stipend", "token"]);
});

test("manifest: a journal of another configuration is refused before anything (resume and cleanup)", () => {
  const d = dir();
  newJournal(d);
  const p = join(d, "j.json");
  assert.throws(() => openJournal(realFs, p, manifest({ owner: "0x00000000000000000000000000000000000000A9" })), (e) => code("MISMATCH")(e) && /owner/.test(e.message));
  assert.throws(() => openJournal(realFs, p, manifest({ chainId: 56 })), code("MISMATCH"));
  // A cleanup compares only what it needs: a rebuilt artifact or a changed plan does not block it...
  const cleanupFields = IMMUTABLE_FIELDS.filter((f) => f !== "rfqArtifact" && f !== "config");
  openJournal(realFs, p, manifest({ rfqArtifact: { contract: "StipendRFQ", creationBytecodeKeccak: "0xnew" } }), { fields: cleanupFields });
  // ...but another owner, operator, seller set, Stipend or token does.
  assert.throws(() => openJournal(realFs, p, manifest({ token: "0x0000000000000000000000000000000000000001" }), { fields: cleanupFields }), code("MISMATCH"));
  rmSync(d, { recursive: true });
});

// ---------------------------------------------------------------------------------------------------------------
// Persistence: exclusive creation, atomic replacement, read-back, interrupted writes
// ---------------------------------------------------------------------------------------------------------------

test("create is exclusive: a second new run with the same path is refused, the first journal is kept", () => {
  const d = dir();
  const j = newJournal(d);
  j.setParam("deadline", "123");
  assert.throws(() => newJournal(d), code("EXISTS"));
  assert.equal(openJournal(realFs, join(d, "j.json"), manifest()).param("deadline"), "123");
  assert.deepEqual(readdirSync(d).sort(), ["j.json"], "no temp file left behind");
  rmSync(d, { recursive: true });
});

/** fs that fails at the n-th call of `op` (the crash point). */
function failingFs(op, n = 1, err = Object.assign(new Error(`simulated crash in ${op}`), { code: "EIO" })) {
  let calls = 0;
  return new Proxy(realFs, {
    get(t, k) {
      if (k !== op) return t[k];
      return (...a) => {
        if (++calls === n) {
          if (op === "writeSync") t.writeSync(a[0], String(a[1]).slice(0, 10)); // a partial write, then the crash
          throw err;
        }
        return t[k](...a);
      };
    },
  });
}

test("interrupted journal persistence: the old journal stays intact and valid, the write throws", () => {
  for (const op of ["writeSync", "fsyncSync", "renameSync"]) {
    const d = dir();
    const p = join(d, "j.json");
    newJournal(d).set("deploy", fileEntry("mined", 1));
    const before = readFileSync(p, "utf8");
    const j = openJournal(failingFs(op), p, manifest());
    assert.throws(() => j.set("fund", fileEntry("signed", 2, "0x1234")), code("PERSIST"), op);
    assert.equal(readFileSync(p, "utf8"), before, `${op}: the file on disk is the previous complete journal`);
    assert.equal(j.get("fund"), undefined, `${op}: the in-memory state was rolled back`);
    assert.equal(openJournal(realFs, p, manifest()).get("deploy").status, "mined");
    assert.deepEqual(readdirSync(d).filter((f) => f.includes(".tmp-")), [], `${op}: no temp file left`);
    rmSync(d, { recursive: true });
  }
});

test("a write that does not read back identically is a persistence failure", () => {
  const d = dir();
  const p = join(d, "x.json");
  const liar = new Proxy(realFs, { get: (t, k) => (k === "readFileSync" ? () => "something else" : t[k]) });
  assert.throws(() => atomicWrite(liar, p, "content"), code("PERSIST"));
  rmSync(d, { recursive: true });
});

test("no broadcast when the journal cannot persist the signed transaction", async () => {
  const d = dir();
  const p = join(d, "j.json");
  newJournal(d);
  const j = openJournal(failingFs("renameSync"), p, manifest());
  let broadcasts = 0;
  let signs = 0;
  const client = {
    getPendingNonce: async () => 7,
    getLatestNonce: async () => 7,
    sign: async () => (signs++, { raw: "0x0102", hash: keccak256("0x0102") }),
    broadcast: async () => void broadcasts++,
    getReceipt: async () => null,
    getTx: async () => null,
    findNonceTx: async () => null,
  };
  await assert.rejects(sendSafely({ label: "deploy", client, journal: j, intent: fileIntent("transfer"), opts: { pollMs: 1, receiptTimeoutMs: 5 } }), code("PERSIST"));
  assert.equal(signs, 1);
  assert.equal(broadcasts, 0, "nothing left the process");
  rmSync(d, { recursive: true });
});

// ---------------------------------------------------------------------------------------------------------------
// Locking: two runners never drive the same journal
// ---------------------------------------------------------------------------------------------------------------

test("lock: a second runner on the same journal is refused; release frees it; a crashed holder is not broken", () => {
  const d = dir();
  const p = join(d, "j.json");
  newJournal(d);
  const release = acquireLock(realFs, p, { host: hostname(), runId: "run-1" });
  assert.throws(() => acquireLock(realFs, p, { host: hostname(), runId: "run-1" }), (e) => code("LOCKED")(e) && /running/.test(e.message));
  release();
  release(); // idempotent
  const again = acquireLock(realFs, p, { host: hostname(), runId: "run-1" });
  again();
  // A lock left by a dead process (crash): refused, with the instruction to remove it by hand.
  writeFileSync(`${p}.lock`, JSON.stringify({ pid: 999999, host: hostname(), lockedAt: "x" }));
  assert.throws(() => acquireLock(realFs, p, { host: hostname() }), (e) => code("LOCKED")(e) && /not running/.test(e.message) && /delete the \.lock file/.test(e.message));
  assert.ok(existsSync(`${p}.lock`), "never broken automatically");
  rmSync(d, { recursive: true });
});

// ---------------------------------------------------------------------------------------------------------------
// Intent binding (R2-M01: same label, incompatible operation)
// ---------------------------------------------------------------------------------------------------------------

function chain() {
  const c = { signed: [], broadcasts: [], reads: 0 };
  c.client = {
    getPendingNonce: async () => 5,
    getLatestNonce: async () => 5,
    sign: async (n) => (c.signed.push(n), { raw: `raw-${n}`, hash: `ours-${n}` }),
    broadcast: async (raw) => void c.broadcasts.push(raw),
    getReceipt: async (h) => (c.reads++, { status: "success", transactionHash: h, from: "0xA1", to: "0xS" }),
    getTx: async () => (c.reads++, null),
    findNonceTx: async () => null,
  };
  return c;
}

test("intent: a journaled entry with the same label but another intent is refused before any read or send", async () => {
  const intentA = { from: "0xA1", to: "0xS", fn: "bindAllowance", args: ["11"] };
  const intentB = { from: "0xA1", to: "0xS", fn: "bindAllowance", args: ["12"] };
  const j = memoryJournal({ bind: { hash: "ours-5", nonce: 5, raw: "raw-5", status: "mined", intentHash: hashOf(intentA) } });
  const c = chain();
  await assert.rejects(sendSafely({ label: "bind", client: c.client, journal: j, intent: intentB }), code("MISMATCH"));
  assert.equal(c.reads, 0, "the old receipt is not even read");
  assert.deepEqual(c.signed, []);
  assert.deepEqual(c.broadcasts, []);
  // An entry without a recorded intent (legacy shape) is not trusted either.
  const legacy = memoryJournal({ bind: { hash: "ours-5", nonce: 5, raw: "raw-5", status: "mined" } });
  await assert.rejects(sendSafely({ label: "bind", client: c.client, journal: legacy, intent: intentA }), code("MISMATCH"));
  // The same intent (key order and bigint vs string irrelevant) resumes normally.
  const ok = await sendSafely({ label: "bind", client: c.client, journal: j, intent: { args: ["11"], fn: "bindAllowance", to: "0xS", from: "0xA1" } });
  assert.equal(ok.transactionHash, "ours-5");
  assert.deepEqual(c.signed, []);
});

test("intent: journaled bytes that are not this account's call to the target are never re-broadcast", async () => {
  const intent = { from: "0xA1", to: "0xS", fn: "revoke", args: ["11"] };
  const j = memoryJournal({ revoke: { hash: "ours-5", nonce: 5, raw: "raw-of-someone-else", status: "signed", broadcastAttempted: true, intentHash: hashOf(intent) } });
  const c = chain();
  c.client.getReceipt = async () => null;
  c.client.verifySigned = async () => {
    throw new JournalError("MISMATCH", "journaled bytes are signed by 0xB2");
  };
  await assert.rejects(sendSafely({ label: "revoke", client: c.client, journal: j, intent }), code("MISMATCH"));
  assert.deepEqual(c.broadcasts, []);
});

test("intent: a receipt from another account or contract is never accepted (journal unchanged)", async () => {
  const intent = { from: "0xA1", to: "0xS", fn: "createAllowance" };
  const entry = { hash: "ours-5", nonce: 5, raw: "raw-5", status: "signed", broadcastAttempted: true, intentHash: hashOf(intent) };
  const j = memoryJournal({ create: entry });
  const c = chain();
  c.client.verifyReceipt = (r) => {
    if (r.from !== "0xOWNER") throw new JournalError("MISMATCH", `receipt is from ${r.from}`);
  };
  await assert.rejects(sendSafely({ label: "create", client: c.client, journal: j, intent }), code("MISMATCH"));
  assert.equal(j.get("create").status, "signed", "not marked mined");
});

test("journal records broadcastAttempted before the bytes leave", async () => {
  const seen = [];
  const j = memoryJournal();
  const spy = { get: j.get, set: (l, e) => (seen.push({ ...e }), j.set(l, e)), all: j.all };
  const c = chain();
  c.client.broadcast = async (raw) => {
    assert.equal(seen.at(-1).broadcastAttempted, true, "persisted as attempted before broadcast");
    c.broadcasts.push(raw);
  };
  await sendSafely({ label: "x", client: c.client, journal: spy, intent: { fn: "x" } });
  assert.equal(seen[0].broadcastAttempted, false, "first written as not yet broadcast");
  assert.equal(seen[0].intentHash, hashOf({ fn: "x" }));
  assert.equal(j.get("x").status, "mined");
});

test("a rejected broadcast keeps its bytes; a resume retries at the original nonce and hash", async () => {
  const j = memoryJournal();
  const c = chain();
  let landed = false; // nothing is on chain until a broadcast is accepted
  c.client.getReceipt = async (h) => (landed ? { status: "success", transactionHash: h, from: "0xA1", to: "0xS" } : null);
  c.client.broadcast = async (raw) => {
    c.broadcasts.push(raw);
    throw new Error("insufficient funds for gas * price + value");
  };
  await assert.rejects(sendSafely({ label: "x", client: c.client, journal: j, intent: { fn: "x" } }), /insufficient funds/);
  assert.equal(j.get("x").status, "rejected");
  assert.equal(j.get("x").raw, "raw-5");
  // With both nonce counts still at 5, use the original bytes once funds have been topped up.
  c.client.broadcast = async (raw) => void (c.broadcasts.push(raw), (landed = true));
  const r = await sendSafely({ label: "x", client: c.client, journal: j, intent: { fn: "x" } });
  assert.equal(r.status, "success");
  assert.deepEqual(c.signed, [5]);
  assert.deepEqual(c.broadcasts, ["raw-5", "raw-5"]);
  assert.equal(j.get("x").status, "mined");
});

test("final review L2: a fatal refusal AFTER an unknown-fate broadcast of the same bytes is not declared rejected", async () => {
  const j = memoryJournal();
  const c = chain();
  let n = 0;
  c.client.broadcast = async (raw) => {
    c.broadcasts.push(raw);
    if (n++ === 0) throw new Error("HTTP request failed. Status: 502");
    throw new Error("insufficient funds for gas * price + value");
  };
  await assert.rejects(sendSafely({ label: "x", client: c.client, journal: j, intent: { fn: "x" }, opts: { sleep: async () => {} } }), /insufficient funds/);
  assert.equal(j.get("x").status, "signed", "the first copy may be in a mempool: kept as unresolved");
  assert.equal(j.get("x").raw, "raw-5");
});

test("resume-path first rejection preserves bytes; a rejected hash seen on chain is followed", async () => {
  // Resume of an entry that was signed but never broadcast (crash before the bytes left), refused outright now.
  const j = memoryJournal({ x: { hash: "ours-5", nonce: 5, raw: "raw-5", status: "signed", broadcastAttempted: false, intentHash: hashOf({ fn: "x" }) } });
  const c = chain();
  c.client.getReceipt = async () => null;
  c.client.broadcast = async (raw) => {
    c.broadcasts.push(raw);
    throw new Error("insufficient funds for gas * price + value");
  };
  await assert.rejects(sendSafely({ label: "x", client: c.client, journal: j, intent: { fn: "x" } }), /insufficient funds/);
  assert.equal(j.get("x").status, "rejected");
  assert.equal(j.get("x").raw, "raw-5");
  // The same refusal of bytes that MAY have left in the earlier run (broadcastAttempted true) is not voided.
  const j2 = memoryJournal({ x: { hash: "ours-5", nonce: 5, raw: "raw-5", status: "signed", broadcastAttempted: true, intentHash: hashOf({ fn: "x" }) } });
  await assert.rejects(sendSafely({ label: "x", client: c.client, journal: j2, intent: { fn: "x" } }), /insufficient funds/);
  assert.equal(j2.get("x").status, "signed");
  assert.equal(j2.get("x").raw, "raw-5");
  // A rejected entry whose hash nevertheless has a receipt (a relay fanned the bytes out) is followed, never re-signed.
  const j3 = memoryJournal({ x: { hash: "ours-5", nonce: 5, status: "rejected", broadcastAttempted: true, intentHash: hashOf({ fn: "x" }) } });
  const c3 = chain();
  const r = await sendSafely({ label: "x", client: c3.client, journal: j3, intent: { fn: "x" } });
  assert.equal(r.transactionHash, "ours-5");
  assert.deepEqual(c3.signed, [], "no second signature");
  assert.equal(j3.get("x").status, "mined");
});

test("a journal file never contains a private key or an RPC URL from the manifest helpers", () => {
  const d = dir();
  const j = newJournal(d);
  j.updateRun({ rfq: { address: "0x01" } });
  const text = readFileSync(join(d, "j.json"), "utf8");
  assert.ok(!/https?:\/\//.test(text));
  assert.ok(!/PRIVATE|privateKey/i.test(text));
  assert.equal(resolve(j.path), join(d, "j.json"));
  rmSync(d, { recursive: true });
});

// ---------------------------------------------------------------------------------------------------------------
// Recovery end to end: a run interrupted at every step, resumed from the FILE journal (a new process each time)
// ---------------------------------------------------------------------------------------------------------------

test("interrupted run resumed from the file journal: no duplicate funding, deployment, allowance or RFQ", async () => {
  const OPS = ["fund seller", "deploy StipendRFQ", "Stipend.createAllowance", "openRfq A", "openRfq D"];
  // One account's chain: every broadcast enters the pool; the pool is mined only on ticks we allow.
  const chainState = { latest: 0, pool: new Map(), mined: new Map(), signed: 0 };
  const tick = () => {
    for (const [h, n] of [...chainState.pool]) if (n === chainState.latest) (chainState.pool.delete(h), chainState.mined.set(h, { status: "success", transactionHash: h, nonce: n }), chainState.latest++);
  };
  const client = (mining) => ({
    getPendingNonce: async () => Math.max(chainState.latest, ...[...chainState.pool.values()].map((n) => n + 1)),
    getLatestNonce: async () => chainState.latest,
    sign: async (n) => {
      chainState.signed++;
      const raw = `0x${n.toString(16).padStart(2, "0")}${chainState.signed.toString(16).padStart(2, "0")}`;
      return { raw, hash: keccak256(raw) };
    },
    broadcast: async (raw) => {
      const n = Number.parseInt(raw.slice(2, 4), 16);
      const h = keccak256(raw);
      if (chainState.pool.has(h) || chainState.mined.has(h)) throw new Error("already known");
      if (Number(n) < chainState.latest) throw new Error("nonce too low");
      chainState.pool.set(h, Number(n));
    },
    getReceipt: async (h) => chainState.mined.get(h) ?? null,
    getTx: async (h) => (chainState.pool.has(h) ? { hash: h } : null),
    findNonceTx: async (n) => [...chainState.mined.values()].find((r) => r.nonce === n)?.transactionHash ?? null,
    _mining: mining,
  });
  const d = dir();
  const p = join(d, "j.json");
  newJournal(d);
  // Process k: resumes, then the chain stops mining after k operations (receipt timeout -> the process stops).
  for (let k = 1; k <= OPS.length + 1; k++) {
    const j = openJournal(realFs, p, manifest()); // a fresh process reads the file
    let mined = 0;
    const c = client();
    const opts = { pollMs: 1, receiptTimeoutMs: 3, sleep: async () => (mined < k ? tick() : undefined), now: (() => { let t = 0; return () => (t += 1); })() };
    try {
      for (const op of OPS) {
        await sendSafely({ label: op, client: c, journal: j, intent: fileIntent("testOperation"), opts });
        mined++;
      }
    } catch (e) {
      assert.equal(e.name, "TransactionOutcomeUnknown", String(e));
    }
  }
  tick();
  const j = openJournal(realFs, p, manifest());
  for (const op of OPS) assert.equal(j.get(op).status, "mined", op);
  assert.equal(chainState.mined.size, OPS.length, "exactly one transaction landed per logical operation");
  assert.equal(chainState.signed, OPS.length, "each operation was signed once, across all the interrupted processes");
  const hashes = OPS.map((op) => j.get(op).hash);
  assert.equal(new Set(hashes).size, OPS.length);
  for (const h of hashes) assert.ok(chainState.mined.has(h), "the journal points at the landed transaction");
  rmSync(d, { recursive: true });
});

test("review L3: a SUPERSEDED entry (proven never to land) binds nothing: the operation is re-signed with its new intent", async () => {
  const old = { from: "0xA1", fn: "setOperator", args: ["0xS", "1000"] };
  const fresh = { from: "0xA1", fn: "setOperator", args: ["0xS", "2000"] };
  const j = memoryJournal({ grant: { hash: "ours-4", nonce: 4, status: "superseded", intentHash: hashOf(old) } });
  const c = chain();
  c.client.getReceipt = async (h) => (h === "ours-5" ? { status: "success", transactionHash: h } : null);
  c.client.findNonceTx = async (n) => n === 4 ? "foreign-4" : null;
  const r = await sendSafely({ label: "grant", client: c.client, journal: j, intent: fresh });
  assert.equal(r.transactionHash, "ours-5");
  assert.deepEqual(c.signed, [5]);
  assert.equal(j.get("grant").intentHash, hashOf(fresh));
});


test("entry invariants reject unknown states, malformed nonces, hashes, flags, intents and raw/status combinations", () => {
  const d = dir();
  try {
    const j = newJournal(d);
    const good = fileEntry("signed", 5, "0xabcd");
    const broken = [
      { status: "pending" }, { nonce: Number.MAX_SAFE_INTEGER + 1 }, { nonce: -1 }, { nonce: "5" },
      { hash: "0x0000" }, { hash: [good.hash] }, { hash: fakeHash(1) }, { broadcastAttempted: "true" },
      { intentHash: undefined }, { intent: [] }, { intent: { ...good.intent, value: "1" } },
      { raw: undefined }, { raw: "0xabc" }, { raw: "0Xabcd" }, { status: "mined" },
      { status: "rejected", broadcastAttempted: false }, { block: "12" },
    ];
    for (const fields of [{ from: undefined }, { from: "0x01" }, { to: null }, { chainId: 56 }, { fn: "" }, { args: {} }, { args: [null] }, { value: "-1" }]) {
      const intent = { ...good.intent, ...fields };
      broken.push({ intent, intentHash: hashOf(intent) });
    }
    const doc = JSON.parse(readFileSync(j.path, "utf8"));
    for (const fields of broken) {
      const entry = { ...good, ...fields };
      assert.throws(() => j.set("deploy", entry), code("SCHEMA"), JSON.stringify(fields));
      assert.throws(() => parseJournal(JSON.stringify({ ...doc, entries: { deploy: entry } }), j.path), code("SCHEMA"), JSON.stringify(fields));
    }
    const v2Rejected = { ...good, status: "rejected", raw: undefined };
    j.set("deploy", v2Rejected);
    assert.equal(openJournal(realFs, j.path, manifest()).get("deploy").status, "rejected");
  } finally {
    rmSync(d, { recursive: true });
  }
});
