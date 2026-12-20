// Controlled simulations for scripts/lib/live-safety.mjs (findings M-02 and M-04). No network.
//   node --test scripts/test/
import { test } from "node:test";
import assert from "node:assert/strict";
import { encodeDeployData, encodeFunctionData, keccak256, parseAbi, serializeTransaction } from "viem";
import {
  classifyRefusal,
  combineRefusal,
  classifySendError,
  sanitize,
  sendSafely,
  memoryJournal,
  TransactionOutcomeUnknown,
  verifyMinedOperation,
  verifySignedOperation,
} from "../lib/live-safety.mjs";

// ---------------------------------------------------------------------------------------------------------------
// A fake chain for one account. Our transactions: hash "ours-<nonce>". Foreign ones: "foreign-<nonce>".
// ---------------------------------------------------------------------------------------------------------------

function fakeChain({ startNonce = 5 } = {}) {
  const c = {
    latest: startNonce, // next nonce to be mined
    pool: new Map(), // hash -> nonce (pending)
    mined: new Map(), // hash -> receipt
    signed: [],
    broadcasts: [],
    behaviour: [], // queue of functions (raw) => void | throw, consumed per broadcast
    mineOnTick: true,
    clock: 0,
  };
  c.pendingNonce = () => Math.max(c.latest, ...[...c.pool.values()].map((n) => n + 1));
  c.tick = () => {
    if (!c.mineOnTick) return;
    for (const [hash, nonce] of [...c.pool]) {
      if (nonce === c.latest) {
        c.pool.delete(hash);
        c.mined.set(hash, { status: "success", transactionHash: hash, nonce });
        c.latest++;
      }
    }
  };
  c.addForeign = (nonce, { mined }) => {
    if (mined) {
      c.mined.set(`foreign-${nonce}`, { status: "success", transactionHash: `foreign-${nonce}`, nonce });
      c.latest = Math.max(c.latest, nonce + 1);
    } else c.pool.set(`foreign-${nonce}`, nonce);
  };
  c.client = {
    getPendingNonce: async () => c.pendingNonce(),
    getLatestNonce: async () => c.latest,
    sign: async (nonce) => {
      c.signed.push(nonce);
      return { raw: `raw-${nonce}`, hash: `ours-${nonce}` };
    },
    broadcast: async (raw) => {
      c.broadcasts.push(raw);
      const nonce = Number(raw.split("-")[1]);
      const hash = `ours-${nonce}`;
      const b = c.behaviour.shift();
      if (b) return b(raw, hash, nonce);
      if (c.pool.has(hash)) throw new Error("already known");
      if (nonce < c.latest) throw new Error("nonce too low");
      if ([...c.pool.values()].includes(nonce)) throw new Error("replacement transaction underpriced");
      c.pool.set(hash, nonce);
    },
    getReceipt: async (hash) => c.mined.get(hash) ?? null,
    getTx: async (hash) => (c.pool.has(hash) ? { hash } : null),
    findNonceTx: async (nonce) => {
      if (c.latest <= nonce) return null;
      for (const [hash, r] of c.mined) if (r.nonce === nonce) return hash;
      return null;
    },
  };
  c.opts = {
    pollMs: 1,
    receiptTimeoutMs: 50,
    sleep: async (ms) => {
      c.clock += ms;
      c.tick();
    },
    now: () => c.clock,
  };
  return c;
}

const ours = (c) => [...c.mined.keys()].filter((h) => h.startsWith("ours-"));

test("happy path: one signature, one broadcast, one mined transaction", async () => {
  const c = fakeChain();
  const j = memoryJournal();
  const r = await sendSafely({ label: "deploy", client: c.client, journal: j, opts: c.opts });
  assert.equal(r.status, "success");
  assert.deepEqual(c.signed, [5]);
  assert.deepEqual(ours(c), ["ours-5"]);
  assert.equal(j.get("deploy").status, "mined");
  assert.equal(j.get("deploy").hash, "ours-5");
});

test("network error after the node accepted the bytes: same bytes re-sent, never a new nonce", async () => {
  const c = fakeChain();
  c.behaviour.push((raw, hash, nonce) => {
    c.pool.set(hash, nonce); // it did arrive...
    throw new Error("fetch failed: socket hang up"); // ...but the client never heard back
  });
  await sendSafely({ label: "fund seller", client: c.client, journal: memoryJournal(), opts: c.opts });
  assert.deepEqual(c.signed, [5], "signed once");
  assert.deepEqual(c.broadcasts, ["raw-5", "raw-5"], "re-broadcast of the same bytes");
  assert.deepEqual(ours(c), ["ours-5"], "exactly one funding transaction");
});

test("nonce too low because OUR earlier broadcast was mined: no re-send", async () => {
  const c = fakeChain();
  c.behaviour.push((raw, hash, nonce) => {
    c.pool.set(hash, nonce);
    c.tick(); // mined at once
    throw new Error("timeout");
  });
  // the retry of the same bytes now gets "nonce too low"
  const r = await sendSafely({ label: "createAllowance", client: c.client, journal: memoryJournal(), opts: c.opts });
  assert.equal(r.transactionHash, "ours-5");
  assert.deepEqual(c.signed, [5]);
  assert.deepEqual(ours(c), ["ours-5"]);
});

test("nonce too low because ANOTHER transaction used the nonce: rebuilt once with the next nonce", async () => {
  const c = fakeChain();
  c.addForeign(5, { mined: true });
  let calls = 0; // the first pending count is stale: another process shares the key
  c.client.getPendingNonce = async () => (calls++ === 0 ? 5 : c.pendingNonce());
  await sendSafely({ label: "openRfq A", client: c.client, journal: memoryJournal(), opts: c.opts });
  assert.deepEqual(c.signed, [5, 6]);
  assert.deepEqual(ours(c), ["ours-6"], "exactly one openRfq");
});

test("replacement underpriced: waits until the other transaction is mined, then rebuilds", async () => {
  const c = fakeChain();
  c.addForeign(5, { mined: false });
  let calls = 0;
  c.client.getPendingNonce = async () => (calls++ === 0 ? 5 : c.pendingNonce());
  await sendSafely({ label: "settle A", client: c.client, journal: memoryJournal(), opts: c.opts });
  assert.ok(c.mined.has("foreign-5"));
  assert.deepEqual(c.signed, [5, 6]);
  assert.deepEqual(ours(c), ["ours-6"]);
});

test("already known: waits on the known hash", async () => {
  const c = fakeChain();
  c.pool.set("ours-5", 5); // a previous process broadcast it; the pending count has not caught up
  c.client.getPendingNonce = async () => 5;
  await sendSafely({ label: "y", client: c.client, journal: memoryJournal(), opts: c.opts });
  assert.deepEqual(c.signed, [5]);
  assert.deepEqual(ours(c), ["ours-5"]);
});

test("receipt timeout while still pending: TransactionOutcomeUnknown, nothing re-sent", async () => {
  const c = fakeChain();
  c.mineOnTick = false;
  await assert.rejects(
    sendSafely({ label: "settle B", client: c.client, journal: memoryJournal(), opts: c.opts }),
    (e) => e instanceof TransactionOutcomeUnknown && /still pending/.test(e.message),
  );
  assert.deepEqual(c.signed, [5]);
  assert.equal(c.broadcasts.length, 1);
});

test("receipt timeout and the transaction vanished: TransactionOutcomeUnknown, no new nonce", async () => {
  const c = fakeChain();
  c.mineOnTick = false;
  c.behaviour.push(() => {}); // accepted by the RPC, then dropped (never in the pool)
  await assert.rejects(
    sendSafely({ label: "deploy", client: c.client, journal: memoryJournal(), opts: c.opts }),
    (e) => e instanceof TransactionOutcomeUnknown && /dropped/.test(e.message),
  );
  assert.deepEqual(c.signed, [5]);
});

test("RPC down for every broadcast attempt: waits on the hash instead of rebuilding", async () => {
  const c = fakeChain();
  c.mineOnTick = false;
  for (let i = 0; i < 10; i++) c.behaviour.push(() => Promise.reject(new Error("ECONNREFUSED")));
  await assert.rejects(
    sendSafely({ label: "deploy", client: c.client, journal: memoryJournal(), opts: c.opts }),
    TransactionOutcomeUnknown,
  );
  assert.deepEqual(c.signed, [5], "one signature only");
});

test("a failed read while deciding whose transaction holds the nonce aborts instead of rebuilding", async () => {
  const c = fakeChain();
  c.addForeign(5, { mined: true });
  let calls = 0;
  c.client.getPendingNonce = async () => (calls++ === 0 ? 5 : c.pendingNonce());
  c.client.getReceipt = async () => {
    throw new Error("HTTP request failed. Status: 503");
  };
  const j = memoryJournal();
  await assert.rejects(
    sendSafely({ label: "deploy", client: c.client, journal: j, opts: c.opts }),
    (e) => e instanceof TransactionOutcomeUnknown && /503/.test(e.message),
  );
  assert.deepEqual(c.signed, [5], "no second signature");
  assert.equal(j.get("deploy").status, "signed", "the journal still holds the transaction for a resume");
});

test("lagging RPC: our lost broadcast was mined, the reads are a block behind: no second transaction", async () => {
  const c = fakeChain();
  c.behaviour.push((raw, hash, nonce) => {
    c.pool.set(hash, nonce); // reached the mempool...
    throw new Error("fetch failed: ECONNRESET"); // ...the response was lost
  });
  const real = c.client.getReceipt;
  let lag = 2; // the receipt reads hit a backend one block behind, twice
  c.client.getReceipt = async (h) => (lag-- > 0 ? null : real(h));
  await sendSafely({ label: "fund", client: c.client, journal: memoryJournal(), opts: c.opts });
  assert.deepEqual(ours(c), ["ours-5"], "exactly one funding transaction lands");
  assert.deepEqual(c.signed, [5]);
});

test("lagging RPC and the taker of the nonce cannot be found: TransactionOutcomeUnknown, no rebuild", async () => {
  const c = fakeChain();
  c.behaviour.push((raw, hash, nonce) => {
    c.pool.set(hash, nonce);
    throw new Error("socket hang up");
  });
  c.client.getReceipt = async () => null; // a backend that never sees the receipt
  c.client.findNonceTx = async () => null;
  await assert.rejects(
    sendSafely({ label: "openRfq A", client: c.client, journal: memoryJournal(), opts: c.opts }),
    TransactionOutcomeUnknown,
  );
  assert.deepEqual(c.signed, [5]);
});

test("a lost broadcast whose nonce was provably taken by a foreign transaction is rebuilt once", async () => {
  const c = fakeChain();
  c.behaviour.push((raw, hash, nonce) => {
    c.addForeign(nonce, { mined: true }); // a sharer of the key wins the nonce; our bytes are rejected...
    throw new Error("socket hang up"); // ...but we never hear about it
  });
  await sendSafely({ label: "deploy", client: c.client, journal: memoryJournal(), opts: c.opts });
  assert.deepEqual(c.signed, [5, 6]);
  assert.deepEqual(ours(c), ["ours-6"]);
});

test("resume: a journaled transaction whose nonce another transaction took is superseded, then rebuilt", async () => {
  const c = fakeChain();
  c.addForeign(5, { mined: true });
  const j = memoryJournal({ fund: { hash: "ours-5", nonce: 5, raw: "raw-5", status: "signed" } });
  await sendSafely({ label: "fund", client: c.client, journal: j, opts: c.opts });
  assert.deepEqual(c.signed, [6]);
  assert.deepEqual(ours(c), ["ours-6"]);
  assert.equal(j.get("fund").hash, "ours-6");
});

test("resume: a failed read is TransactionOutcomeUnknown (no send, no cleanup trigger)", async () => {
  const c = fakeChain();
  c.client.getReceipt = async () => {
    throw new Error("ECONNRESET");
  };
  const j = memoryJournal({ fund: { hash: "ours-5", nonce: 5, raw: "raw-5", status: "signed" } });
  await assert.rejects(sendSafely({ label: "fund", client: c.client, journal: j, opts: c.opts }), TransactionOutcomeUnknown);
  assert.deepEqual(c.broadcasts, []);
  assert.deepEqual(c.signed, []);
});

test("flaky receipt reads while waiting are tolerated", async () => {
  const c = fakeChain();
  const real = c.client.getReceipt;
  let n = 0;
  c.client.getReceipt = async (h) => {
    if (n++ < 3) throw new Error("socket hang up");
    return real(h);
  };
  const r = await sendSafely({ label: "x", client: c.client, journal: memoryJournal(), opts: c.opts });
  assert.equal(r.status, "success");
  assert.deepEqual(c.signed, [5]);
});

test("resume from the journal: a mined operation is not sent again", async () => {
  const c = fakeChain();
  c.mined.set("ours-5", { status: "success", transactionHash: "ours-5" });
  c.latest = 6;
  const j = memoryJournal({ deploy: { hash: "ours-5", nonce: 5, raw: "raw-5", status: "signed" } });
  const r = await sendSafely({ label: "deploy", client: c.client, journal: j, opts: c.opts });
  assert.equal(r.transactionHash, "ours-5");
  assert.deepEqual(c.signed, []);
  assert.deepEqual(c.broadcasts, []);
  assert.equal(j.get("deploy").status, "mined");
});

test("resume from the journal: an unknown signed transaction is re-broadcast with the same bytes", async () => {
  const c = fakeChain();
  const j = memoryJournal({ fund: { hash: "ours-5", nonce: 5, raw: "raw-5", status: "signed" } });
  await sendSafely({ label: "fund", client: c.client, journal: j, opts: c.opts });
  assert.deepEqual(c.signed, []);
  assert.deepEqual(c.broadcasts, ["raw-5"]);
  assert.deepEqual(ours(c), ["ours-5"]);
});

test("dry run and fatal errors", async () => {
  const c = fakeChain();
  await assert.rejects(sendSafely({ label: "x", client: c.client, journal: memoryJournal(), opts: { dryRun: true } }), /dry-run/);
  assert.deepEqual(c.signed, []);
  c.behaviour.push(() => Promise.reject(new Error("insufficient funds for gas * price + value")));
  await assert.rejects(sendSafely({ label: "x", client: c.client, journal: memoryJournal(), opts: c.opts }), /insufficient funds/);
  assert.equal(c.broadcasts.length, 1);
});

test("classifySendError", () => {
  assert.equal(classifySendError(new Error("nonce too low")), "nonce-too-low");
  assert.equal(classifySendError({ details: "already known" }), "already-known");
  assert.equal(classifySendError({ shortMessage: "replacement transaction underpriced" }), "replacement-underpriced");
  assert.equal(classifySendError(new Error("HTTP request failed. Status: 502")), "unknown");
});

// ---------------------------------------------------------------------------------------------------------------
// M-02
// ---------------------------------------------------------------------------------------------------------------

const exp = { handle: "0xAbC1", contractAddress: "0xC0nTRaCT", account: "0xAcc0" };
const notEntitled = (o = {}) =>
  Object.assign(new Error("not entitled"), {
    name: "NotEntitledError",
    code: "NOT_ENTITLED",
    encryptedValue: "0xabc1",
    contractAddress: "0xc0ntract",
    account: "0xacc0",
    ...o,
  });

test("refusal: PASS only for NotEntitledError about the expected account, handle and contract", () => {
  assert.equal(classifyRefusal({ ok: false, error: notEntitled() }, exp).verdict, "PASS");
  assert.equal(classifyRefusal({ ok: false, error: notEntitled({ account: "0xother" }) }, exp).verdict, "FAIL");
  assert.equal(classifyRefusal({ ok: false, error: notEntitled({ encryptedValue: "0xdead" }) }, exp).verdict, "FAIL");
  assert.equal(classifyRefusal({ ok: false, error: notEntitled({ contractAddress: "0xtoken" }) }, exp).verdict, "FAIL");
  assert.equal(classifyRefusal({ ok: false, error: notEntitled({ account: undefined }) }, exp).verdict, "INCONCLUSIVE");
  assert.equal(classifyRefusal({ ok: false, error: notEntitled({ encryptedValue: "" }) }, exp).verdict, "INCONCLUSIVE");
  assert.equal(classifyRefusal({ ok: true, value: 5n }, exp).verdict, "FAIL");
  assert.equal(classifyRefusal({ ok: true, value: undefined }, exp).verdict, "INCONCLUSIVE");
});

test("refusal: timeouts, RPC, relayer and SDK errors are INCONCLUSIVE, never PASS", () => {
  const cases = [
    new Error("The request took too long to respond. timeout"),
    Object.assign(new Error("rate limited"), { name: "RpcRateLimitError", retryable: true }),
    Object.assign(new Error("Relayer request failed: 503"), { name: "RelayerRequestFailedError" }),
    new TypeError("fetch failed"),
    Object.assign(new Error("Decryption failed"), { name: "DecryptionFailedError" }),
    "a string error",
  ];
  for (const e of cases) assert.equal(classifyRefusal({ ok: false, error: e }, exp).verdict, "INCONCLUSIVE", String(e));
});

test("refusal: the on-chain ACL must agree", () => {
  const pass = { verdict: "PASS", reason: "" };
  assert.equal(combineRefusal(pass, false).verdict, "PASS");
  assert.equal(combineRefusal(pass, true).verdict, "FAIL");
  assert.equal(combineRefusal(pass, undefined).verdict, "INCONCLUSIVE");
  assert.equal(combineRefusal({ verdict: "INCONCLUSIVE", reason: "" }, false).verdict, "INCONCLUSIVE");
});

test("sanitize removes keys and RPC credentials", () => {
  const key = "0x" + "ab".repeat(32);
  const msg = `failed with key ${key} and ${key.slice(2)} at https://user:pw@rpc.example.org/v1/SECRETAPIKEY?x=1 done`;
  const out = sanitize(msg, [key]);
  assert.ok(!out.includes("ab".repeat(32)));
  assert.ok(!out.includes("SECRETAPIKEY") && !out.includes("pw@"));
  assert.ok(out.includes("https://rpc.example.org/<redacted>"));
});

// R3-M01: a rejection can describe bytes that another backend already received.
const rejected = { hash: "ours-5", nonce: 5, raw: "raw-5", status: "rejected", broadcastAttempted: true };

test("a rejected attempt with a used nonce requires the mined transaction hash before rebuilding", async () => {
  const c = fakeChain({ startNonce: 6 });
  const j = memoryJournal({ deploy: rejected });
  const send = () => sendSafely({ label: "deploy", client: c.client, journal: j, opts: c.opts });
  await assert.rejects(send(), /mined transaction was not found/);
  assert.deepEqual(c.signed, []);
  assert.deepEqual(c.broadcasts, []);
  c.addForeign(5, { mined: true });
  c.addForeign(6, { mined: false });
  await assert.rejects(send(), /pending nonce is ahead/);
  assert.equal(j.get("deploy").status, "superseded");
  assert.deepEqual(c.signed, []);
  c.tick();
  assert.equal((await send()).transactionHash, "ours-7");
  assert.deepEqual(c.signed, [7]);
});

test("a rejected attempt waits on its own mined hash even while the receipt lookup lags", async () => {
  const c = fakeChain({ startNonce: 6 });
  const real = c.client.getReceipt;
  let reads = 0;
  c.mined.set("ours-5", { transactionHash: "ours-5", status: "success", nonce: 5 });
  c.client.getReceipt = async (hash) => reads++ < 2 ? null : real(hash);
  const receipt = await sendSafely({ label: "deploy", client: c.client, journal: memoryJournal({ deploy: rejected }), opts: c.opts });
  assert.equal(receipt.transactionHash, "ours-5");
  assert.deepEqual(c.signed, []);
  assert.deepEqual(c.broadcasts, []);
});

test("a legacy rejection without raw bytes cannot sign replacement bytes at a free nonce", async () => {
  const c = fakeChain();
  const journal = memoryJournal({ deploy: { ...rejected, raw: undefined } });
  await assert.rejects(sendSafely({ label: "deploy", client: c.client, journal, opts: c.opts }), /original signed bytes are unavailable/);
  assert.deepEqual(c.signed, []);
  assert.deepEqual(c.broadcasts, []);
});

test("receipt identity is checked before a rejected attempt is marked mined", async () => {
  const c = fakeChain();
  c.client.getReceipt = async () => ({ transactionHash: "foreign-5", status: "success" });
  const journal = memoryJournal({ deploy: rejected });
  await assert.rejects(sendSafely({ label: "deploy", client: c.client, journal, opts: c.opts }), { code: "MISMATCH" });
  assert.deepEqual(journal.get("deploy"), rejected);
  assert.deepEqual(c.signed, []);
});

test("assessed revokes cannot replay an attempted rejection or queue behind a pending nonce", async () => {
  const c = fakeChain();
  const opts = { ...c.opts, assessedRevoke: true };
  await assert.rejects(sendSafely({ label: "stale revoke", client: c.client, journal: memoryJournal(), opts: { ...opts, snapshotNonce: 4 } }), /nonce changed since/);
  const journal = memoryJournal({ revoke: rejected });
  await assert.rejects(sendSafely({ label: "revoke", client: c.client, journal, opts }), /fresh permission assessment/);
  c.addForeign(5, { mined: false });
  await assert.rejects(sendSafely({ label: "fresh revoke", client: c.client, journal, opts }), /latest and pending nonce differ/);
  assert.deepEqual(c.signed, []);
  assert.deepEqual(c.broadcasts, []);
});

// R3-L01: real transaction decoding with an injected signer result. The fixture is never signed or broadcast.
const sender = `0x${"11".repeat(20)}`;
const destination = `0x${"22".repeat(20)}`;
const quoteAbi = parseAbi(["function submitQuote(uint256 id, bytes32 handle, bytes proof)"]);
const quoteArgs = [5n, `0x${"aa".repeat(32)}`, "0xabcd"];
const quoteData = (args) => encodeFunctionData({ abi: quoteAbi, functionName: "submitQuote", args });
const quoteOperation = {
  from: sender, to: destination, chainId: 97, value: 0n,
  data: quoteData(quoteArgs), abi: quoteAbi, functionName: "submitQuote", args: quoteArgs, randomizedArgs: [1, 2],
};
function rawEntry(fields = {}) {
  const raw = serializeTransaction({ chainId: 97, nonce: 5, to: destination, data: quoteOperation.data, maxFeePerGas: 2n, maxPriorityFeePerGas: 1n, gas: 30_000n, type: "eip1559", ...fields });
  return { raw, hash: keccak256(raw), nonce: 5 };
}

test("signed bytes bind hash, nonce, value, chain, sender, destination and stable calldata", async () => {
  const check = (entry, signer = sender) => verifySignedOperation(entry, quoteOperation, async () => signer);
  const good = rawEntry();
  await check(good);
  await check(rawEntry({ data: quoteData([5n, `0x${"bb".repeat(32)}`, "0x5678"]) }));
  await assert.rejects(check({ ...good, hash: `0x${"00".repeat(32)}` }), /different hash/);
  const variants = { nonce: { nonce: 6 }, value: { value: 1n }, chain: { chainId: 56 }, destination: { to: sender }, calldata: { data: quoteData([6n, ...quoteArgs.slice(1)]) } };
  for (const [field, mutation] of Object.entries(variants)) await assert.rejects(check(rawEntry(mutation)), new RegExp(`different ${field}`));
  await assert.rejects(check(good, destination), /different sender/);
  await assert.rejects(check(rawEntry({ data: `${quoteOperation.data}00` })), /different calldata/);
});

test("deployment verification includes constructor args and raw-less receipts corroborate calldata", async () => {
  const abi = parseAbi(["constructor(address operator)"]);
  const data = (operator) => encodeDeployData({ abi, bytecode: "0x60006000", args: [operator] });
  const deploy = { from: sender, chainId: 97, value: 0n, data: data(sender) };
  await verifySignedOperation(rawEntry({ to: undefined, data: data(sender) }), deploy, async () => sender);
  await assert.rejects(verifySignedOperation(rawEntry({ to: undefined, data: data(destination) }), deploy, async () => sender), /different calldata/);
  const { hash, nonce } = rawEntry();
  const tx = { hash, nonce, from: sender, to: destination, value: 0n, input: quoteOperation.data };
  assert.doesNotThrow(() => verifyMinedOperation({ hash, nonce }, quoteOperation, tx));
  assert.throws(() => verifyMinedOperation({ hash, nonce }, quoteOperation, { ...tx, input: quoteData([6n, ...quoteArgs.slice(1)]) }), /different calldata/);
  assert.throws(() => verifyMinedOperation({ hash, nonce }, quoteOperation, null), TransactionOutcomeUnknown);
});
