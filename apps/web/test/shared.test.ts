import { describe, expect, it } from "vitest";
import { consoleLayout, decryptGranted, findViewerIds, isViewerOf, settledLayout, viewerScanIds } from "@/lib/shared";

const notEntitled = () => Object.assign(new Error("not allowed"), { code: "not_entitled" });

describe("shared with me", () => {
  it("scans ids newest first, capped", () => {
    expect(viewerScanIds(1n)).toEqual({ ids: [], truncated: false });
    expect(viewerScanIds(4n)).toEqual({ ids: [3n, 2n, 1n], truncated: false });
    expect(viewerScanIds(4n, 3)).toEqual({ ids: [3n, 2n, 1n], truncated: false });
    expect(viewerScanIds(6n, 2)).toEqual({ ids: [5n, 4n], truncated: true });
  });

  it("matches viewers case-insensitively", () => {
    const v = "0xAbCdEf0000000000000000000000000000000001";
    expect(isViewerOf([v], v.toLowerCase())).toBe(true);
    expect(isViewerOf([], v)).toBe(false);
    expect(isViewerOf(["0x0000000000000000000000000000000000000002"], v)).toBe(false);
  });

  it("puts shared allowances first only for a wallet that owns none", () => {
    expect(consoleLayout({ owned: 0, shared: 2 })).toBe("viewer");
    expect(consoleLayout({ owned: 1, shared: 2 })).toBe("owner");
    expect(consoleLayout({ owned: 0, shared: 0 })).toBe("owner");
    expect(consoleLayout({ owned: undefined, shared: 2 })).toBe("owner");
    expect(consoleLayout({ owned: 0, shared: undefined })).toBe("owner");
  });

  it("finds the ids listing the viewer, reading the lists in batches", async () => {
    const me = "0x00000000000000000000000000000000000000aa";
    const lists = new Map<bigint, string[]>([[5n, [me.toUpperCase().replace("0X", "0x")]], [2n, ["0x00000000000000000000000000000000000000bb", me]]]);
    const batches: bigint[][] = [];
    const hits = await findViewerIds([5n, 4n, 3n, 2n, 1n], me, async (ids) => {
      batches.push(ids);
      return ids.map((id) => lists.get(id) ?? []);
    }, 2);
    expect(hits).toEqual([5n, 2n]);
    expect(batches).toEqual([[5n, 4n], [3n, 2n], [1n]]);
  });

  it("fails the scan when one batch fails instead of skipping its ids", async () => {
    let n = 0;
    const read = async (ids: bigint[]) => {
      if (++n === 2) throw new Error("429 Too Many Requests");
      return ids.map(() => ["0x00000000000000000000000000000000000000aa"]);
    };
    await expect(findViewerIds([3n, 2n, 1n], "0x00000000000000000000000000000000000000aa", read, 1)).rejects.toThrow("429");
    await expect(findViewerIds([1n, 2n], "0xaa", async () => [[]], 2)).rejects.toThrow("wrong number");
  });

  it("settles the layout only once both lists are read", () => {
    expect(settledLayout({ owned: 0, shared: undefined, ownedPending: false, sharedPending: true })).toBeUndefined();
    expect(settledLayout({ owned: undefined, shared: 2, ownedPending: true, sharedPending: false })).toBeUndefined();
    expect(settledLayout({ owned: 0, shared: 2, ownedPending: false, sharedPending: false })).toBe("viewer");
    // A failed shared scan (no data) falls back to the owner layout.
    expect(settledLayout({ owned: 0, shared: undefined, ownedPending: false, sharedPending: false })).toBe("owner");
  });

  it("decrypts every handle in one request when all are granted, sharing duplicates", async () => {
    const calls: string[][] = [];
    const r = await decryptGranted({ a: "0x1", b: "0x2", c: "0x2" }, async (hs) => {
      calls.push(hs);
      return hs.map((h) => BigInt(h));
    });
    expect(r).toEqual({ a: 1n, b: 2n, c: 2n });
    expect(calls).toEqual([["0x1", "0x2"]]);
  });

  it("reports handles that were not granted as undefined instead of failing", async () => {
    const granted = new Set(["0x1", "0x3"]);
    const r = await decryptGranted({ a: "0x1", b: "0x2", c: "0x3" }, async (hs) => {
      if (hs.some((h) => !granted.has(h))) throw notEntitled();
      return hs.map((h) => BigInt(h));
    });
    expect(r).toEqual({ a: 1n, b: undefined, c: 3n });
  });

  it("rethrows other errors", async () => {
    await expect(decryptGranted({ a: "0x1" }, async () => Promise.reject(new Error("relayer down")))).rejects.toThrow("relayer down");
    let n = 0;
    await expect(
      decryptGranted({ a: "0x1", b: "0x2" }, async () => {
        n++;
        throw n === 1 ? notEntitled() : new Error("relayer down");
      }),
    ).rejects.toThrow("relayer down");
  });
});
