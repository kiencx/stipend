// Round 2 integration tests of the live runner itself (R2-H01, R2-M01): the real `rfq-live.mjs` is spawned from
// different working directories against a FAKE JSON-RPC server on 127.0.0.1 that answers only harmless reads and
// refuses every nonce read (so nothing can ever be signed). Keys are random test keys generated here; no .env, no
// real RPC, no real transaction. Each test records every RPC method the runner called.
//   node --test scripts/test/
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync, mkdirSync, unlinkSync, symlinkSync, linkSync, chmodSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import { join, dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { hashOf } from "../lib/run-journal.mjs";
import { keccak256 } from "viem";
import { generatePrivateKey } from "viem/accounts";

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = join(SCRIPTS, "..");
const RUNNER = join(SCRIPTS, "rfq-live.mjs");
const HAVE_ARTIFACTS = ["Stipend", "StipendRFQ", "StipendFaucet"].every((n) => existsSync(join(ROOT, `contracts/out/${n}.sol/${n}.json`)));
const SKIP = HAVE_ARTIFACTS ? false : "contracts/out is missing: run `forge build` in contracts/ first";

// ---------------------------------------------------------------------------------------------------------------
// Fake RPC
// ---------------------------------------------------------------------------------------------------------------

const rpc = { chainId: 97, isOperator: false, balanceDelayMs: 0, calls: [], errorText: "" };
let server;
let RPC_URL;
const word = (b) => `0x${(b ? "1" : "0").padStart(64, "0")}`;
function answer(req) {
  rpc.calls.push(req.method);
  const ok = (result) => ({ jsonrpc: "2.0", id: req.id, result });
  switch (req.method) {
    case "eth_chainId":
      if (rpc.chainId === null) break;
      return ok(`0x${rpc.chainId.toString(16)}`);
    case "eth_call": {
      const sel = String(req.params?.[0]?.data ?? req.params?.[0]?.input ?? "").slice(0, 10);
      if (sel === "0xd1f31d15") return ok(word(false)); // isAllowlistActivated()
      if (sel === "0xb6363cf2") return ok(word(rpc.isOperator)); // isOperator(owner, Stipend)
      break;
    }
    case "eth_getBalance":
      return ok("0xde0b6b3a7640000"); // 1 tBNB: no seller funding
  }
  // Everything else (eth_getTransactionCount above all: the first step of signing) is refused.
  return { jsonrpc: "2.0", id: req.id, error: { code: -32000, message: `fake rpc: ${req.method} refused${rpc.errorText}` } };
}

before(async () => {
  server = createServer((q, s) => {
    let body = "";
    q.on("data", (c) => (body += c));
    q.on("end", async () => {
      const req = JSON.parse(body);
      if (rpc.balanceDelayMs && (Array.isArray(req) ? req : [req]).some((r) => r.method === "eth_getBalance")) await new Promise((r) => setTimeout(r, rpc.balanceDelayMs));
      const out = Array.isArray(req) ? req.map(answer) : answer(req);
      s.setHeader("content-type", "application/json");
      s.end(JSON.stringify(out));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  RPC_URL = `http://127.0.0.1:${server.address().port}`;
});
after(() => server?.close());

// ---------------------------------------------------------------------------------------------------------------
// Fixtures: a scratch directory OUTSIDE the repository with an env file, seller keys and a results directory.
// ---------------------------------------------------------------------------------------------------------------

function fixture() {
  const d = mkdtempSync(join(tmpdir(), "rfq-cli-"));
  const keys = { DEPLOYER_PRIVATE_KEY: generatePrivateKey(), SPIKE_AGENT_PRIVATE_KEY: generatePrivateKey(), SPIKE_MERCHANT_PRIVATE_KEY: generatePrivateKey() };
  const env = (k) => Object.entries({ ...k, BNB_SMART_CHAIN_TESTNET_RPC_URL: RPC_URL }).map(([a, b]) => `${a}=${b}`).join("\n");
  writeFileSync(join(d, "test.env"), env(keys));
  writeFileSync(join(d, "other-owner.env"), env({ ...keys, DEPLOYER_PRIVATE_KEY: generatePrivateKey() }));
  writeFileSync(join(d, "other-operator.env"), env({ ...keys, SPIKE_AGENT_PRIVATE_KEY: generatePrivateKey() }));
  const sellers = [generatePrivateKey(), generatePrivateKey()];
  writeFileSync(join(d, "sellers.json"), JSON.stringify(sellers));
  writeFileSync(join(d, "sellers-swapped.json"), JSON.stringify([sellers[1], sellers[0]]));
  writeFileSync(join(d, "sellers-other.json"), JSON.stringify([sellers[0], generatePrivateKey()]));
  mkdirSync(join(d, "results"));
  return { d, env: join(d, "test.env"), sellers: join(d, "sellers.json"), results: join(d, "results"), journalDir: join(d, "results", "journal") };
}

function run(cwd, argv) {
  rpc.calls = [];
  return new Promise((res) => {
    const p = spawn(process.execPath, [RUNNER, ...argv], { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME } });
    let out = "";
    let err = "";
    p.stdout.on("data", (c) => (out += c));
    p.stderr.on("data", (c) => (err += c));
    p.on("close", (code) => res({ code, out, err, all: out + err, calls: [...rpc.calls] }));
  });
}
const base = (f, extra = []) => ["--env", f.env, "--seller-keys", f.sellers, "--results-dir", f.results, ...extra];
const printedJournal = (r) => r.out.match(/resume with --journal and exactly this path\): (\S+)/)?.[1];
const SIGNING = ["eth_sendRawTransaction", "eth_sendTransaction", "eth_estimateGas", "eth_gasPrice", "eth_maxPriorityFeePerGas", "eth_feeHistory"];
const assertNothingSigned = (r) => {
  for (const m of SIGNING) assert.ok(!r.calls.includes(m), `${m} was called`);
  assert.ok(!r.all.includes("NEW run") || printedJournal(r), "a new run prints its journal");
};
const journalsIn = (f) => (existsSync(f.journalDir) ? readdirSync(f.journalDir).filter((x) => x.endsWith(".json")) : []);

/** A new run that creates its journal, then stops at the first nonce read (refused by the fake RPC). */
async function newRun(f, cwd = ROOT) {
  const r = await run(cwd, base(f));
  assert.equal(r.code, 1, r.all);
  const p = printedJournal(r);
  assert.ok(p && p.startsWith("/"), `absolute journal path printed: ${r.out}`);
  assert.ok(existsSync(p));
  assert.ok(r.calls.includes("eth_getTransactionCount"), "stopped at the nonce read, before signing");
  assertNothingSigned(r);
  return { r, path: p, runId: JSON.parse(readFileSync(p, "utf8")).manifest.runId };
}

// ---------------------------------------------------------------------------------------------------------------

test("new run from the repository root, resumed from scripts/ with the printed path: the same journal", { skip: SKIP }, async () => {
  const f = fixture();
  const first = await newRun(f, ROOT);
  const j = JSON.parse(readFileSync(first.path, "utf8"));
  assert.equal(j.schema, "stipend.rfq-live.journal");
  assert.equal(j.version, 2);
  assert.equal(j.manifest.chainId, 97);
  assert.equal(j.manifest.sellers.length, 3);
  assert.deepEqual(j.entries, {}, "nothing was sent");
  const r = await run(SCRIPTS, base(f, ["--journal", first.path]));
  assert.match(r.out, new RegExp(`resuming run ${first.runId}`));
  assert.ok(r.out.includes(first.path));
  assert.equal(r.code, 1);
  assertNothingSigned(r);
  assert.deepEqual(journalsIn(f), [first.path.split("/").at(-1)], "no second journal was created");
  assert.equal(JSON.parse(readFileSync(first.path, "utf8")).manifest.runId, first.runId);
  rmSync(f.d, { recursive: true });
});

test("new run from scripts/ (default results directory), resumed from the repository root: the same journal", { skip: SKIP }, async () => {
  const f = fixture();
  const outputs = [];
  let p;
  try {
    const r = await run(SCRIPTS, ["--env", f.env, "--seller-keys", f.sellers]);
    outputs.push(r.out);
    p = printedJournal(r);
    assert.ok(p, r.all);
    assert.equal(dirname(p), join(SCRIPTS, "results", "journal"), "the default is <repo>/scripts/results/journal, whatever the cwd");
    const again = await run(ROOT, ["--env", f.env, "--seller-keys", f.sellers, "--journal", p]);
    outputs.push(again.out);
    assert.match(again.out, /resuming run/);
    assertNothingSigned(again);
  } finally {
    // This test used the real default directory: remove exactly the files it created (journal, results).
    for (const x of [p, p && `${p}.lock`]) if (x && existsSync(x)) unlinkSync(x);
    for (const out of outputs) {
      for (const [, file] of out.matchAll(/wrote (\S+)/g)) if (file.startsWith(join(SCRIPTS, "results")) && existsSync(file)) unlinkSync(file);
    }
    rmSync(f.d, { recursive: true });
  }
});

test("resume with a valid relative path (relative to the working directory)", { skip: SKIP }, async () => {
  const f = fixture();
  const { path, runId } = await newRun(f);
  const fromScripts = await run(SCRIPTS, base(f, ["--journal", relative(SCRIPTS, path)]));
  assert.match(fromScripts.out, new RegExp(`resuming run ${runId}`));
  const fromRoot = await run(ROOT, base(f, ["--journal", relative(ROOT, path)]));
  assert.match(fromRoot.out, new RegExp(`resuming run ${runId}`));
  assert.equal(journalsIn(f).length, 1);
  rmSync(f.d, { recursive: true });
});

test("the round 1 failure: a path relative to another directory is MISSING, not a new empty journal; zero RPC calls", { skip: SKIP }, async () => {
  const f = fixture();
  const { path } = await newRun(f);
  const wrong = relative(ROOT, path); // valid from the root, typed from scripts/
  const r = await run(SCRIPTS, base(f, ["--journal", wrong]));
  assert.equal(r.code, 66);
  assert.match(r.err, /does not exist: refusing to resume/);
  assert.deepEqual(r.calls, [], "refused before any network access");
  assert.equal(existsSync(join(SCRIPTS, wrong)), false, "nothing created at the wrong path");
  rmSync(f.d, { recursive: true });
});

test("missing, empty, invalid JSON, truncated, legacy: refused before any RPC call, never signed", { skip: SKIP }, async () => {
  const f = fixture();
  const { path } = await newRun(f);
  const good = readFileSync(path, "utf8");
  const cases = {
    missing: [join(f.d, "nope.json"), null, /does not exist/],
    empty: [join(f.d, "empty.json"), "", /is empty/],
    invalid: [join(f.d, "bad.json"), "{oops", /not valid JSON/],
    truncated: [join(f.d, "trunc.json"), good.slice(0, Math.floor(good.length / 2)), /not valid JSON/],
    legacy: [join(f.d, "legacy.json"), JSON.stringify({ "deploy StipendRFQ": { hash: "0x01", nonce: 1, status: "mined" } }), /legacy/],
  };
  for (const [name, [p, content, re]] of Object.entries(cases)) {
    if (content !== null) writeFileSync(p, content);
    for (const extra of [[], ["--cleanup-only"]]) {
      const r = await run(ROOT, base(f, ["--journal", p, ...extra]));
      assert.equal(r.code, 66, `${name} ${extra}: ${r.all}`);
      assert.match(r.err, re, name);
      assert.deepEqual(r.calls, [], `${name}: no RPC call`);
    }
    if (content === null) assert.equal(existsSync(p), false, "never created");
  }
  rmSync(f.d, { recursive: true });
});

test("--cleanup-only without a journal is refused (and never creates one)", { skip: SKIP }, async () => {
  const f = fixture();
  const r = await run(ROOT, base(f, ["--cleanup-only"]));
  assert.equal(r.code, 64);
  assert.match(r.err, /--cleanup-only needs --journal/);
  assert.deepEqual(r.calls, []);
  assert.deepEqual(journalsIn(f), []);
  const w = await run(ROOT, base(f, ["--cleanup-only", "--journal", join(f.d, "wrong.json")]));
  assert.equal(w.code, 66);
  assert.equal(existsSync(join(f.d, "wrong.json")), false);
  rmSync(f.d, { recursive: true });
});

test("valid cleanup-only: chain checked first, nothing to revoke, COMPLETE, exit 0, no transaction", { skip: SKIP }, async () => {
  const f = fixture();
  const { path, runId } = await newRun(f);
  const r = await run(SCRIPTS, base(f, ["--journal", path, "--cleanup-only"]));
  assert.equal(r.code, 0, r.all);
  assert.equal(r.calls[0], "eth_chainId", "the chain id is the first network read");
  assert.match(r.out, new RegExp(`cleaning up run ${runId}`));
  assert.match(r.out, /CLEANUP_COMPLETE/);
  assertNothingSigned(r);
  rmSync(f.d, { recursive: true });
});

test("wrong chain: a new run and a cleanup-only stop before any journal or write", { skip: SKIP }, async () => {
  const f = fixture();
  const { path } = await newRun(f);
  rpc.chainId = 56;
  try {
    const n = await run(ROOT, base(f));
    assert.equal(n.code, 66);
    assert.match(n.err, /chain 56/);
    assert.equal(journalsIn(f).length, 1, "no journal for the refused new run");
    const c = await run(ROOT, base(f, ["--journal", path, "--cleanup-only"]));
    assert.equal(c.code, 66);
    assert.deepEqual(c.calls, ["eth_chainId"]);
  } finally {
    rpc.chainId = 97;
  }
  // A journal whose manifest names another chain is refused locally.
  const j = JSON.parse(readFileSync(path, "utf8"));
  j.manifest.chainId = 56;
  writeFileSync(join(f.d, "chain56.json"), JSON.stringify(j));
  const m = await run(ROOT, base(f, ["--journal", join(f.d, "chain56.json")]));
  assert.equal(m.code, 66);
  assert.match(m.err, /chainId/);
  assert.deepEqual(m.calls, []);
  rmSync(f.d, { recursive: true });
});

test("wrong owner, wrong operator, other seller, other seller order: resume and cleanup refused, zero RPC calls", { skip: SKIP }, async () => {
  const f = fixture();
  const { path } = await newRun(f);
  const variants = {
    owner: ["--env", join(f.d, "other-owner.env"), "--seller-keys", f.sellers],
    operator: ["--env", join(f.d, "other-operator.env"), "--seller-keys", f.sellers],
    sellers: ["--env", f.env, "--seller-keys", join(f.d, "sellers-other.json")],
    "sellers (order)": ["--env", f.env, "--seller-keys", join(f.d, "sellers-swapped.json")],
  };
  for (const [name, argv] of Object.entries(variants)) {
    for (const extra of [[], ["--cleanup-only"]]) {
      const r = await run(ROOT, [...argv, "--results-dir", f.results, "--journal", path, ...extra]);
      assert.equal(r.code, 66, `${name} ${extra}: ${r.all}`);
      assert.match(r.err, new RegExp(`another configuration: ${name.split(" ")[0]}`));
      assert.deepEqual(r.calls, [], name);
    }
  }
  rmSync(f.d, { recursive: true });
});

test("different token, Stipend, RFQ artifact or run configuration in the journal: resume refused", { skip: SKIP }, async () => {
  const f = fixture();
  const { path } = await newRun(f);
  const edits = {
    token: (m) => (m.token = "0x0000000000000000000000000000000000000001"),
    stipend: (m) => (m.stipend = "0x0000000000000000000000000000000000000002"),
    rfqArtifact: (m) => (m.rfqArtifact.creationBytecodeKeccak = "0x" + "00".repeat(32)),
    config: (m) => (m.config.plan[0].quotes[0] = "1"),
  };
  for (const [field, edit] of Object.entries(edits)) {
    const j = JSON.parse(readFileSync(path, "utf8"));
    edit(j.manifest);
    const p = join(f.d, `${field}.json`);
    writeFileSync(p, JSON.stringify(j));
    const r = await run(ROOT, base(f, ["--journal", p]));
    assert.equal(r.code, 66, field);
    assert.match(r.err, new RegExp(`another configuration: ${field}`));
    assert.deepEqual(r.calls, []);
  }
  rmSync(f.d, { recursive: true });
});

test("concurrent runners on one journal: the second is refused while the first runs; the lock is released after", { skip: SKIP }, async () => {
  const f = fixture();
  const { path } = await newRun(f);
  rpc.balanceDelayMs = 1500; // keeps the first runner inside its run
  let first;
  try {
    const p1 = run(ROOT, base(f, ["--journal", path]));
    for (let i = 0; i < 100 && !existsSync(`${path}.lock`); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(existsSync(`${path}.lock`), "the first runner holds the lock");
    const second = await new Promise((res) => {
      const p = spawn(process.execPath, [RUNNER, ...base(f, ["--journal", path])], { cwd: ROOT, env: { PATH: process.env.PATH, HOME: process.env.HOME } });
      let all = "";
      p.stdout.on("data", (c) => (all += c));
      p.stderr.on("data", (c) => (all += c));
      p.on("close", (code) => res({ code, all }));
    });
    assert.equal(second.code, 66);
    assert.match(second.all, /locked by another runner \(pid \d+ on .*, process running\)/);
    first = await p1;
  } finally {
    rpc.balanceDelayMs = 0;
  }
  assert.match(first.out, /resuming run/);
  assert.equal(existsSync(`${path}.lock`), false, "released at exit");
  rmSync(f.d, { recursive: true });
});

test("a lock left by a crashed runner is never broken automatically", { skip: SKIP }, async () => {
  const f = fixture();
  const { path } = await newRun(f);
  writeFileSync(`${path}.lock`, JSON.stringify({ pid: 999999, host: "elsewhere", lockedAt: "x" }));
  const r = await run(ROOT, base(f, ["--journal", path]));
  assert.equal(r.code, 66);
  assert.match(r.err, /delete the \.lock file by hand/);
  assert.deepEqual(r.calls, []);
  rmSync(f.d, { recursive: true });
});

test("dry run of a new run: no journal, no seller key file, nothing signed", { skip: SKIP }, async () => {
  const f = fixture();
  const keys = join(f.d, "fresh-sellers.json");
  const r = await run(ROOT, ["--env", f.env, "--seller-keys", keys, "--results-dir", f.results, "--dry-run"]);
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, /dry run: nothing signed or broadcast/);
  assert.deepEqual(journalsIn(f), []);
  assert.equal(existsSync(keys), false);
  assertNothingSigned(r);
  rmSync(f.d, { recursive: true });
});

test("dry run of a resume checks the journal read-only (no lock, nothing signed)", { skip: SKIP }, async () => {
  const f = fixture();
  const { path, runId } = await newRun(f);
  const r = await run(SCRIPTS, base(f, ["--journal", path, "--dry-run"]));
  assert.equal(r.code, 0, r.all);
  assert.match(r.out, new RegExp(`checking run ${runId}`));
  assert.match(r.out, /not-created/);
  assert.equal(existsSync(`${path}.lock`), false);
  assertNothingSigned(r);
  rmSync(f.d, { recursive: true });
});

test("--inspect-journal lists entries without signed bytes, without keys or network", { skip: SKIP }, async () => {
  const f = fixture();
  const p = join(f.d, "legacy.json");
  writeFileSync(p, JSON.stringify({ "deploy StipendRFQ": { hash: "0x01", nonce: 1, raw: "0xdeadbeef", status: "signed" } }));
  const r = await run(ROOT, ["--inspect-journal", p]);
  assert.equal(r.code, 0);
  assert.match(r.out, /legacy \(no manifest\)/);
  assert.ok(!r.out.includes("deadbeef"));
  assert.deepEqual(r.calls, []);
  rmSync(f.d, { recursive: true });
});

test("results files hold a repository-relative or redacted journal path, never an absolute local path", { skip: SKIP }, async () => {
  const f = fixture();
  await newRun(f);
  const files = readdirSync(f.results).filter((x) => x.endsWith(".json"));
  assert.ok(files.length >= 1);
  for (const x of files) {
    const res = JSON.parse(readFileSync(join(f.results, x), "utf8"));
    assert.equal(res.journal, "<outside the repository>");
    assert.ok(!JSON.stringify(res).includes(f.d), "no scratch path");
    assert.ok(!JSON.stringify(res).includes("127.0.0.1"), "no RPC URL");
  }
  rmSync(f.d, { recursive: true });
});

test("unknown arguments and a flag without its value are refused before anything", { skip: SKIP }, async () => {
  const f = fixture();
  const a = await run(ROOT, [...base(f), "--jornal", "x"]);
  assert.equal(a.code, 64);
  const b = await run(ROOT, [...base(f), "--journal", "--cleanup-only"]);
  assert.equal(b.code, 64);
  assert.deepEqual(b.calls, []);
  rmSync(f.d, { recursive: true });
});

// ---------------------------------------------------------------------------------------------------------------
// Phase 1 review fixes
// ---------------------------------------------------------------------------------------------------------------

const resultFiles = (f) => readdirSync(f.results).filter((x) => x.endsWith(".json"));

test("review M1: a stale lock or an unwritable journal directory writes NO results file (no path, no host leak)", { skip: SKIP }, async () => {
  const f = fixture();
  const { path } = await newRun(f);
  const before = resultFiles(f);
  writeFileSync(`${path}.lock`, JSON.stringify({ pid: 999999, host: hostname(), lockedAt: "x" }));
  const r = await run(ROOT, base(f, ["--journal", path]));
  assert.equal(r.code, 66);
  assert.deepEqual(resultFiles(f), before, "no results file for a refused start");
  unlinkSync(`${path}.lock`);
  chmodSync(f.journalDir, 0o500); // the lock cannot be created
  try {
    const w = await run(ROOT, base(f, ["--journal", path]));
    assert.equal(w.code, 66, w.all);
    assert.match(w.err, /lock .* could not be created/);
    assert.deepEqual(resultFiles(f), before);
    assertNothingSigned(w);
  } finally {
    chmodSync(f.journalDir, 0o700);
  }
  rmSync(f.d, { recursive: true });
});

test("review M1: an error carrying local paths and the host name is redacted in the results file", { skip: SKIP }, async () => {
  const f = fixture();
  rpc.errorText = ` at ${f.d}/somewhere and /Users/someone/secret-dir on ${hostname()}`;
  try {
    await newRun(f);
  } finally {
    rpc.errorText = "";
  }
  for (const x of resultFiles(f)) {
    const text = readFileSync(join(f.results, x), "utf8");
    assert.ok(text.includes("fake rpc"), "the error is recorded");
    assert.ok(!text.includes(f.d), "no scratch path");
    assert.ok(!text.includes("/Users/someone"), "no home path");
    assert.ok(!text.includes(hostname()), "no host name");
    assert.ok(text.includes("<local path>"));
  }
  rmSync(f.d, { recursive: true });
});

test("review L1: a journal passed through a symlink is locked and written under its real name; a hard link is refused", { skip: SKIP }, async () => {
  const f = fixture();
  const { path, runId } = await newRun(f);
  const link = join(f.d, "link.json");
  symlinkSync(path, link);
  rpc.balanceDelayMs = 1500;
  try {
    const p1 = run(ROOT, base(f, ["--journal", link]));
    for (let i = 0; i < 100 && !existsSync(`${path}.lock`); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(existsSync(`${path}.lock`), "the lock is on the real file");
    assert.equal(existsSync(`${link}.lock`), false);
    const second = await new Promise((res) => {
      const p = spawn(process.execPath, [RUNNER, ...base(f, ["--journal", path])], { cwd: ROOT, env: { PATH: process.env.PATH, HOME: process.env.HOME } });
      let all = "";
      p.stdout.on("data", (c) => (all += c));
      p.stderr.on("data", (c) => (all += c));
      p.on("close", (code) => res({ code, all }));
    });
    assert.equal(second.code, 66, "the real name is locked too");
    const first = await p1;
    assert.match(first.out, new RegExp(`resuming run ${runId}`));
  } finally {
    rpc.balanceDelayMs = 0;
  }
  const hard = join(f.d, "hard.json");
  linkSync(path, hard);
  const h = await run(ROOT, base(f, ["--journal", hard]));
  assert.equal(h.code, 66);
  assert.match(h.err, /several hard links/);
  rmSync(f.d, { recursive: true });
});

test("cleanup-only does not need the seller keys (owner, operator, chain, Stipend and token are still checked)", { skip: SKIP }, async () => {
  const f = fixture();
  const { path } = await newRun(f);
  const ok = await run(ROOT, ["--env", f.env, "--results-dir", f.results, "--journal", path, "--cleanup-only"]);
  assert.equal(ok.code, 0, ok.all);
  assert.match(ok.out, /CLEANUP_COMPLETE/);
  const bad = await run(ROOT, ["--env", join(f.d, "other-owner.env"), "--results-dir", f.results, "--journal", path, "--cleanup-only"]);
  assert.equal(bad.code, 66);
  assert.deepEqual(bad.calls, []);
  const noKeysResume = await run(ROOT, ["--env", f.env, "--results-dir", f.results, "--journal", path]);
  assert.equal(noKeysResume.code, 64, "a resume still needs them");
  rmSync(f.d, { recursive: true });
});

test("the runner's journal holds no private key and no RPC URL", { skip: SKIP }, async () => {
  const f = fixture();
  const { path } = await newRun(f);
  const text = readFileSync(path, "utf8");
  const env = readFileSync(f.env, "utf8");
  for (const line of env.split("\n")) {
    const v = line.split("=")[1];
    assert.ok(!text.includes(v) && !text.includes(v.replace(/^0x/, "")), "no env value in the journal");
  }
  for (const k of JSON.parse(readFileSync(f.sellers, "utf8"))) assert.ok(!text.includes(k.slice(2)));
  rmSync(f.d, { recursive: true });
});


test("malformed journal entries are refused before any chain access on resume or cleanup", { skip: SKIP }, async () => {
  const f = fixture();
  try {
    const { path } = await newRun(f);
    const j = JSON.parse(readFileSync(path, "utf8"));
    const m = j.manifest;
    const intent = { chainId: 97, from: m.owner, to: null, fn: "deploy", value: "0", args: [m.stipend, m.operator], code: m.rfqArtifact.creationBytecodeKeccak };
    j.entries["deploy StipendRFQ"] = { intent, intentHash: hashOf(intent), hash: `0x${"00".repeat(32)}`, nonce: -1, broadcastAttempted: true, status: "rejected" };
    writeFileSync(path, JSON.stringify(j));
    for (const extra of [[], ["--cleanup-only"]]) {
      const result = await run(ROOT, base(f, ["--journal", path, ...extra]));
      assert.equal(result.code, 66, result.all);
      assert.match(result.err, /invalid nonce/);
      assert.deepEqual(result.calls, []);
    }
  } finally {
    rmSync(f.d, { recursive: true });
  }
});

test("an unavailable chain ID cannot trigger automatic cleanup on resume", { skip: SKIP }, async () => {
  const f = fixture();
  try {
    const { path } = await newRun(f);
    const before = readFileSync(path, "utf8");
    rpc.chainId = null;
    const r = await run(ROOT, base(f, ["--journal", path]));
    assert.notEqual(r.code, 0);
    assert.ok(r.calls.length && r.calls.every((method) => method === "eth_chainId"));
    assert.equal(readFileSync(path, "utf8") === before, true, "journal changed before network verification");
  } finally {
    rpc.chainId = 97;
    rmSync(f.d, { recursive: true });
  }
});

test("cleanup refuses inconsistent signed entries before RPC", { skip: SKIP }, async () => {
  const f = fixture();
  try {
    const { path } = await newRun(f);
    const j = JSON.parse(readFileSync(path, "utf8"));
    const m = j.manifest;
    const deploy = { chainId: 97, from: m.owner, to: null, fn: "deploy", value: "0", args: [m.stipend, m.operator], code: m.rfqArtifact.creationBytecodeKeccak };
    const zeroHash = `0x${"00".repeat(32)}`;
    for (const [intent, hash] of [[{}, zeroHash], [deploy, zeroHash], [deploy, keccak256("0xabcd")]]) {
      j.entries["deploy StipendRFQ"] = { intent, intentHash: hashOf(intent), hash, nonce: 0, broadcastAttempted: true, status: "signed", raw: "0xabcd" };
      writeFileSync(path, JSON.stringify(j));
      const r = await run(ROOT, base(f, ["--journal", path, "--cleanup-only"]));
      assert.equal(r.code, 66);
      assert.deepEqual(r.calls, []);
    }
  } finally {
    rmSync(f.d, { recursive: true });
  }
});
