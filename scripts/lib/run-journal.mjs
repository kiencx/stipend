// The live runner's journal (finding R2-H01, R2-M01): one file per run, versioned, with an immutable manifest that
// ties it to one configuration. Pure logic over an injected `fs`, so every failure mode is testable without a
// network (scripts/test/run-journal.test.mjs).
//
//   - A NEW run creates its journal exclusively (never over an existing file). A RESUME (`--journal <path>`) opens an
//     existing journal and fails closed when it is missing, empty, not JSON, truncated, of another schema or
//     version, a legacy (round 1) journal, or written for another configuration. Nothing is ever created on resume.
//   - Every write is atomic (temp file, fsync, rename, fsync of the directory) and read back before the caller goes
//     on: a crash leaves either the old or the new content, never a truncated file, and a write that did not
//     persist stops the run BEFORE the broadcast it was protecting.
//   - One process at a time: an exclusive lock file next to the journal. A second runner on the same journal is
//     refused, and a lock left by a crash is never broken automatically (the owner removes it after checking).
//
// No private key, RPC URL or other secret is ever written here: the manifest holds public addresses, hashes and the
// plan's public parameters; entries hold hashes, nonces, public intents and the signed bytes (git-ignored file).

import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { keccak256 } from "viem";

export const JOURNAL_SCHEMA = "stipend.rfq-live.journal";
export const JOURNAL_VERSION = 2;

export class JournalError extends Error {
  /** @param {string} code MISSING | EMPTY | CORRUPT | LEGACY | SCHEMA | MISMATCH | LOCKED | EXISTS | PERSIST | USAGE */
  constructor(code, message) {
    super(message);
    this.name = "JournalError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Canonical hashing (bigint-safe, key order independent)
// ---------------------------------------------------------------------------------------------------------------

export function canonical(value) {
  if (typeof value === "bigint") return JSON.stringify(`${value}n`);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(typeof value === "string" ? value : (value ?? null));
}

export const hashOf = (value) => `sha256:${createHash("sha256").update(canonical(value)).digest("hex")}`;

// ---------------------------------------------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------------------------------------------

/**
 * Where the journal lives, and whether this is a new run or a resume.
 * - `journalArg` given: a RESUME of that file, resolved against `cwd` like any other CLI path (so the absolute path
 *   the runner printed, or a path relative to where the command is typed, both work).
 * - otherwise: a NEW run in `<resultsDir>/journal/rfq-live-<stamp>.json` (`resultsDir` is absolute).
 * @returns {{path: string, mode: "new" | "resume"}} `path` is always absolute.
 */
export function resolveJournalPath({ journalArg, cwd, resultsDir, stamp }) {
  if (journalArg !== undefined) {
    if (typeof journalArg !== "string" || journalArg === "" || journalArg.startsWith("--")) {
      throw new JournalError("USAGE", "--journal needs a file path");
    }
    return { path: resolve(cwd, journalArg), mode: "resume" };
  }
  return { path: resolve(resultsDir, "journal", `rfq-live-${stamp}.json`), mode: "new" };
}

// ---------------------------------------------------------------------------------------------------------------
// Atomic persistence
// ---------------------------------------------------------------------------------------------------------------

let tmpCounter = 0;

function writeTemp(fs, path, text) {
  const tmp = `${path}.tmp-${process.pid}-${++tmpCounter}`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    fs.writeSync(fd, text);
    fs.fsyncSync(fd);
  } catch (e) {
    try {
      fs.closeSync(fd);
    } catch {}
    try {
      fs.unlinkSync(tmp);
    } catch {}
    throw e;
  }
  fs.closeSync(fd);
  return tmp;
}

function syncDir(fs, path) {
  try {
    const d = fs.openSync(dirname(path), "r");
    try {
      fs.fsyncSync(d);
    } finally {
      fs.closeSync(d);
    }
  } catch {} // not supported everywhere; the rename itself is atomic
}

function verifyPersisted(fs, path, text) {
  let back;
  try {
    back = fs.readFileSync(path, "utf8");
  } catch (e) {
    throw new JournalError("PERSIST", `journal ${path} could not be read back after writing: ${e?.message || e}`);
  }
  if (back !== text) throw new JournalError("PERSIST", `journal ${path} did not persist (read-back differs)`);
}

/** Replace `path` atomically with `text`, then read it back. Throws JournalError("PERSIST") on any failure. */
export function atomicWrite(fs, path, text) {
  let tmp;
  try {
    tmp = writeTemp(fs, path, text);
    fs.renameSync(tmp, path);
  } catch (e) {
    if (tmp) {
      try {
        fs.unlinkSync(tmp);
      } catch {}
    }
    throw new JournalError("PERSIST", `journal ${path} could not be written: ${e?.message || e}`);
  }
  syncDir(fs, path);
  verifyPersisted(fs, path, text);
}

/** Create `path` with `text` only if it does not exist (atomic and exclusive: link of a complete temp file). */
export function atomicCreate(fs, path, text) {
  let tmp;
  try {
    tmp = writeTemp(fs, path, text);
    fs.linkSync(tmp, path); // EEXIST if the path exists: never overwrites
  } catch (e) {
    if (e?.code === "EEXIST") throw new JournalError("EXISTS", `journal ${path} already exists: not overwritten`);
    throw new JournalError("PERSIST", `journal ${path} could not be created: ${e?.message || e}`);
  } finally {
    if (tmp) {
      try {
        fs.unlinkSync(tmp);
      } catch {}
    }
  }
  syncDir(fs, path);
  verifyPersisted(fs, path, text);
}

// ---------------------------------------------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------------------------------------------

/** Fields compared on resume and cleanup. `runId` and `createdAt` identify the journal and are not compared. */
export const IMMUTABLE_FIELDS = Object.freeze(["chainId", "owner", "operator", "sellers", "stipend", "token", "faucet", "rfqArtifact", "config"]);

const normAddr = (a) => (typeof a === "string" ? a.toLowerCase() : a);

function fieldEqual(field, a, b) {
  if (field === "sellers") {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => normAddr(x) === normAddr(b[i]));
  }
  if (["owner", "operator", "stipend", "token", "faucet"].includes(field)) return normAddr(a) === normAddr(b);
  return canonical(a) === canonical(b);
}

/** The immutable fields that differ between the journal's manifest and the current configuration. */
export function manifestMismatches(journalManifest, current, fields = IMMUTABLE_FIELDS) {
  return fields.filter((f) => !fieldEqual(f, journalManifest?.[f], current[f]));
}

const legacyHelp = (path) =>
  `journal ${path} is a legacy (round 1) journal without a manifest: this runner will not resume or clean it up, ` +
  "because nothing in it proves which owner, operator, sellers, contracts or plan it belongs to. Recovery: " +
  "(1) list its entries read-only with `node rfq-live.mjs --inspect-journal <file>`; (2) check each hash on a " +
  "block explorer; (3) revoke by hand what that run granted (Stipend.revoke(id) for its allowance, and " +
  "cUSDCMock.setOperator(Stipend, 0) only if that run made the grant and nothing changed it since). " +
  "Then start a new run without --journal. The legacy file is left untouched.";

const ENTRY_STATUSES = new Set(["signed", "rejected", "mined", "reverted", "superseded"]);
const object = (value) => value && typeof value === "object" && !Array.isArray(value);
const matches = (value, pattern) => typeof value === "string" && pattern.test(value);
const address = (value) => matches(value, /^0x[0-9a-fA-F]{40}$/);
const txHash = (value) => matches(value, /^0x[0-9a-fA-F]{64}$/);
const quantity = (value) => matches(value, /^(?:0|[1-9][0-9]*)$/);
const validArg = (arg) => typeof arg === "string" || typeof arg === "boolean" || Number.isSafeInteger(arg) || (Array.isArray(arg) && arg.every(validArg));

function validIntent(intent, chainId) {
  if (!object(intent) || !Number.isSafeInteger(intent.chainId) || intent.chainId <= 0 || intent.chainId !== chainId) return false;
  if (!address(intent.from) || !quantity(intent.value) || !matches(intent.fn, /^[a-z_$][\w$]*$/i)) return false;
  if (!Array.isArray(intent.args) || !intent.args.every(validArg)) return false;
  return intent.fn === "deploy" ? intent.to === null && txHash(intent.code) : address(intent.to) && intent.code === undefined;
}

function validateEntry(entry, label, path, chainId) {
  const bad = (field) => {
    throw new JournalError("SCHEMA", `journal ${path}: entry ${JSON.stringify(label)} has an invalid ${field}`);
  };
  if (!label || !object(entry) || !ENTRY_STATUSES.has(entry.status)) bad("status");
  if (!txHash(entry.hash)) bad("transaction hash");
  if (!Number.isSafeInteger(entry.nonce) || entry.nonce < 0) bad("nonce");
  if (typeof entry.broadcastAttempted !== "boolean" || (!entry.broadcastAttempted && entry.status !== "signed")) bad("broadcastAttempted flag");
  if (!validIntent(entry.intent, chainId) || entry.intentHash !== hashOf(entry.intent)) bad("canonical intent or intent hash");
  if (entry.status === "signed" || entry.raw !== undefined) {
    if ((entry.status !== "signed" && entry.status !== "rejected") || !matches(entry.raw, /^0x(?:[0-9a-fA-F]{2})+$/)) bad("signed bytes for its status");
    if (keccak256(entry.raw).toLowerCase() !== entry.hash.toLowerCase()) bad("hash of the signed bytes");
  }
  if (entry.block !== undefined && (!["mined", "reverted"].includes(entry.status) || !quantity(entry.block))) bad("receipt block for its status");
  if (entry.reason !== undefined && (entry.status !== "rejected" || typeof entry.reason !== "string")) bad("reason for its status");
}

/** Parse and check a journal file's text. Throws JournalError on anything but a well-formed v2 journal. */
export function parseJournal(text, path) {
  if (text.trim() === "") throw new JournalError("EMPTY", `journal ${path} is empty: refusing to resume (nothing proves what was sent)`);
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new JournalError("CORRUPT", `journal ${path} is not valid JSON (corrupt or truncated): ${e.message}. Refusing to resume; inspect it by hand.`);
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new JournalError("CORRUPT", `journal ${path} is not a JSON object`);
  if (data.schema === undefined && data.version === undefined) throw new JournalError("LEGACY", legacyHelp(path));
  if (data.schema !== JOURNAL_SCHEMA) throw new JournalError("SCHEMA", `journal ${path} has schema ${JSON.stringify(data.schema)}, expected ${JOURNAL_SCHEMA}`);
  if (data.version !== JOURNAL_VERSION) throw new JournalError("SCHEMA", `journal ${path} has version ${JSON.stringify(data.version)}, this runner reads version ${JOURNAL_VERSION}`);
  const m = data.manifest;
  if (!m || typeof m !== "object" || typeof m.runId !== "string" || !m.runId) throw new JournalError("SCHEMA", `journal ${path} has no valid manifest`);
  for (const f of IMMUTABLE_FIELDS) if (m[f] === undefined) throw new JournalError("SCHEMA", `journal ${path}: manifest field ${f} is missing`);
  for (const k of ["entries", "params", "run"]) {
    if (!data[k] || typeof data[k] !== "object" || Array.isArray(data[k])) throw new JournalError("SCHEMA", `journal ${path}: ${k} is missing or not an object`);
  }
  for (const [label, entry] of Object.entries(data.entries)) validateEntry(entry, label, path, data.manifest.chainId);
  return data;
}

// ---------------------------------------------------------------------------------------------------------------
// Lock
// ---------------------------------------------------------------------------------------------------------------

/**
 * Take the journal's lock (`<journal>.lock`, created exclusively). Returns a release function.
 * A held lock is never broken automatically, even if its process looks dead: PIDs are reused and a second host may
 * share the directory. The error says how to check and remove it.
 */
export function acquireLock(fs, journalPath, info) {
  const lockPath = `${journalPath}.lock`;
  const body = JSON.stringify({ pid: process.pid, ...info, lockedAt: new Date().toISOString() });
  try {
    const fd = fs.openSync(lockPath, "wx", 0o600);
    try {
      fs.writeSync(fd, body);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch (e) {
    if (e?.code !== "EEXIST") throw new JournalError("PERSIST", `lock ${lockPath} could not be created: ${e?.message || e}`);
    let holder = "unknown holder";
    try {
      const h = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      let alive = "unknown";
      if (Number.isInteger(h.pid) && h.host === info.host) {
        try {
          process.kill(h.pid, 0);
          alive = "running";
        } catch (k) {
          alive = k?.code === "EPERM" ? "running" : "not running";
        }
      }
      holder = `pid ${h.pid} on ${h.host}, locked at ${h.lockedAt}, process ${alive}`;
    } catch {}
    throw new JournalError(
      "LOCKED",
      `journal is locked by another runner (${holder}): ${lockPath}. Two processes must never drive the same run. ` +
        "If no runner is using this journal (the holder crashed), delete the .lock file by hand, then re-run.",
    );
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      const h = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      if (h.pid === process.pid) fs.unlinkSync(lockPath);
    } catch {}
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The journal object
// ---------------------------------------------------------------------------------------------------------------

function wrap(fs, path, data) {
  Object.setPrototypeOf(data.entries, null);
  const save = () => atomicWrite(fs, path, JSON.stringify(data, null, 2));
  return {
    path,
    manifest: data.manifest,
    // sendSafely's interface: one entry per logical operation.
    get: (label) => data.entries[label],
    set: (label, entry) => {
      validateEntry(entry, label, path, data.manifest.chainId);
      const before = data.entries[label];
      data.entries[label] = entry;
      try {
        save();
      } catch (e) {
        if (before === undefined) delete data.entries[label];
        else data.entries[label] = before;
        throw e;
      }
    },
    all: () => data.entries,
    // Run parameters that are part of journaled calldata (deadline, expiry, grant end): reused on resume.
    param: (name) => data.params[name],
    setParam: (name, value) => {
      data.params[name] = value;
      save();
    },
    // Facts established from verified receipts or reads (deployment, permission states, cleanup status).
    run: () => data.run,
    updateRun: (patch) => {
      Object.assign(data.run, patch);
      save();
    },
  };
}

/** Create the journal of a NEW run (exclusive). */
export function createJournal(fs, path, manifest) {
  fs.mkdirSync(dirname(path), { recursive: true });
  const data = { schema: JOURNAL_SCHEMA, version: JOURNAL_VERSION, manifest, params: {}, run: {}, entries: {} };
  atomicCreate(fs, path, JSON.stringify(data, null, 2));
  return wrap(fs, path, data);
}

/**
 * Open an EXISTING journal to resume or clean up a run, and check it against the current configuration.
 * Never creates a file. `fields` narrows the manifest comparison (cleanup needs only the owner side).
 */
export function openJournal(fs, path, currentManifest, { fields = IMMUTABLE_FIELDS } = {}) {
  let text;
  try {
    if (!fs.existsSync(path)) throw Object.assign(new Error("no such file"), { code: "ENOENT" });
    text = fs.readFileSync(path, "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") {
      throw new JournalError("MISSING", `journal ${path} does not exist: refusing to resume (a resume never starts a new run). Check the path the runner printed.`);
    }
    throw new JournalError("MISSING", `journal ${path} cannot be read: ${e?.message || e}`);
  }
  // One journal = one file: a second name (symlink or hard link) would split the lock and the atomic rename.
  const st = fs.lstatSync(path);
  if (st.isSymbolicLink() || st.nlink > 1) {
    throw new JournalError("USAGE", `journal ${path} is a ${st.isSymbolicLink() ? "symbolic link" : "file with several hard links"}: pass the real file (realpath) so one lock and one file guard the run. A leftover ${path}.tmp-* file from a crash during creation is a second link: check it is identical, then delete it`);
  }
  const data = parseJournal(text, path);
  if (currentManifest) {
    const bad = manifestMismatches(data.manifest, currentManifest, fields);
    if (bad.length) {
      throw new JournalError(
        "MISMATCH",
        `journal ${path} (run ${data.manifest.runId}) was written for another configuration: ${bad.join(", ")} differ. ` +
          "Refusing to resume or clean up with it. Use the same .env keys, --seller-keys file and contracts/out build as that run.",
      );
    }
  }
  return wrap(fs, path, data);
}

/** The canonical path of an existing journal (symlinks resolved), so the lock and every write use one name. */
export function canonicalJournalPath(fs, path) {
  try {
    return fs.realpathSync(path);
  } catch {
    return path; // missing: openJournal reports it
  }
}

/** Read-only listing of any journal file (v2 or legacy) without signed bytes, for manual recovery. */
export function inspectJournal(fs, path) {
  const text = fs.readFileSync(path, "utf8");
  const data = JSON.parse(text);
  const entries = data.schema === JOURNAL_SCHEMA ? data.entries : data;
  const list = Object.entries(entries)
    .filter(([, e]) => e && typeof e === "object")
    .map(([label, e]) => ({ label, hash: e.hash, nonce: e.nonce, status: e.status, from: e.intent?.from }));
  return { schema: data.schema ?? "legacy (no manifest)", version: data.version, manifest: data.manifest, run: data.run, entries: list };
}
