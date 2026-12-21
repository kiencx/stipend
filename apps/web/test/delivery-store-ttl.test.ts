import { afterEach, describe, expect, it, vi } from "vitest";
import { RECORD_TTL_SECONDS, createKvRestDeliveryStore } from "../lib/server/delivery-store";

type Cmd = readonly (string | number)[];

function fakeKv() {
  const data = new Map<string, string>();
  const calls: Cmd[] = [];
  const run = (c: Cmd): unknown => {
    calls.push(c);
    const [op, key, value, ...rest] = c;
    if (op === "SET") {
      if (rest.includes("NX") && data.has(String(key))) return null;
      data.set(String(key), String(value));
      return "OK";
    }
    if (op === "GET") return data.get(String(key)) ?? null;
    return 1;
  };
  const fetchImpl = vi.fn(async (url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as Cmd | Cmd[];
    const result = url.endsWith("/pipeline")
      ? (body as Cmd[]).map((c) => ({ result: run(c) }))
      : { result: run(body as Cmd) };
    return new Response(JSON.stringify(result), { status: 200 });
  });
  return { calls, fetchImpl };
}

const record = {
  chainId: 97,
  rfqAddress: "0xD8505C19d13F09D05fa44D1b838557B9fc85898D",
  rfqId: "6",
  seller: "0x6bEfDc670E25466205104d1a6397370C9241e090",
  reportHash: "0x" + "ab".repeat(32),
  deliveredAt: "2026-12-21T04:00:00.000Z",
} as unknown as Parameters<ReturnType<typeof createKvRestDeliveryStore>["putRecordIfAbsent"]>[0];

afterEach(() => vi.unstubAllGlobals());

describe("KV delivery archive lifetime", () => {
  it("keeps reports for 120 days, through the judging period", () => {
    expect(RECORD_TTL_SECONDS).toBe(120 * 86_400);
  });

  it("stores a new report and its index with the full lifetime", async () => {
    const kv = fakeKv();
    vi.stubGlobal("fetch", kv.fetchImpl);
    const store = createKvRestDeliveryStore("https://kv.example", "t");
    const res = await store.putRecordIfAbsent(record);
    expect(res.outcome).toBe("created");
    const set = kv.calls.find((c) => c[0] === "SET")!;
    expect(set.slice(3)).toEqual(["NX", "EX", RECORD_TTL_SECONDS]);
    expect(kv.calls.filter((c) => c[0] === "EXPIRE").map((c) => c[2])).toEqual([RECORD_TTL_SECONDS]);
  });

  it("refreshes the lifetime of the report and its index when the same report is filed again", async () => {
    const kv = fakeKv();
    vi.stubGlobal("fetch", kv.fetchImpl);
    const store = createKvRestDeliveryStore("https://kv.example", "t");
    await store.putRecordIfAbsent(record);
    kv.calls.length = 0;
    const res = await store.putRecordIfAbsent(record);
    expect(res.outcome).toBe("duplicate_same_hash");
    const expires = kv.calls.filter((c) => c[0] === "EXPIRE");
    expect(expires).toHaveLength(2);
    expect(expires[0][1]).toMatch(/^stipend:v4:delivery:/);
    expect(expires[1][1]).toMatch(/^stipend:v4:delivery-idx:/);
    expect(expires.every((c) => c[2] === RECORD_TTL_SECONDS)).toBe(true);
  });

  it("does not refresh a conflicting report", async () => {
    const kv = fakeKv();
    vi.stubGlobal("fetch", kv.fetchImpl);
    const store = createKvRestDeliveryStore("https://kv.example", "t");
    await store.putRecordIfAbsent(record);
    kv.calls.length = 0;
    const res = await store.putRecordIfAbsent({ ...record, reportHash: `0x${"cd".repeat(32)}` });
    expect(res.outcome).toBe("conflict");
    expect(kv.calls.some((c) => c[0] === "EXPIRE")).toBe(false);
  });
});
