// The ledger's cold-start data: the committed seed matches the deployment, holds the pinned receipts with their
// amounts, and carries amounts ONLY for receipts the page shows (the newest SHOWN and the pinned ones); the chunk plan
// covers every block exactly once.
import { describe, expect, it } from "vitest";
import { deployment } from "@stipend-protocol/sdk";
import { CHUNK, FINAL_MARGIN, PINNED_TXS, SHOWN, chunkPlan, loadSeed } from "@/lib/server/ledger";
import type { LedgerSeed } from "@/lib/server/ledger";
import seedJson from "@/lib/server/ledger-seed.json";

const seed = seedJson as LedgerSeed;

describe("ledger seed", () => {
  it("belongs to the current deployment and is ordered, complete and immutable data", () => {
    expect(seed.chainId).toBe(deployment.chainId);
    expect(seed.stipend.toLowerCase()).toBe(deployment.stipend.toLowerCase());
    expect(BigInt(seed.fromBlock)).toBe(deployment.stipendDeployBlock);
    expect(BigInt(seed.toBlock)).toBeGreaterThan(BigInt(seed.fromBlock));
    let prev = -1n;
    for (const p of seed.payments) {
      const b = BigInt(p.blockNumber);
      expect(b).toBeGreaterThanOrEqual(prev);
      expect(b).toBeLessThanOrEqual(BigInt(seed.toBlock));
      prev = b;
      expect(p.handle).toMatch(/^0x[0-9a-f]{64}$/);
      expect(p.txHash).toMatch(/^0x[0-9a-f]{64}$/);
      expect(p.timestamp).toBeGreaterThan(1_700_000_000);
    }
  });

  it("holds every pinned receipt with its amount", () => {
    for (const tx of PINNED_TXS) {
      const p = seed.payments.find((x) => x.txHash.toLowerCase() === tx.toLowerCase());
      expect(p, tx).toBeDefined();
      expect(p!.amount).toMatch(/^[0-9]+$/);
    }
  });

  it("decrypts only what the page shows: the newest SHOWN receipts and the pinned ones", () => {
    const shown = new Set([...seed.payments.slice(-SHOWN).map((p) => p.txHash), ...PINNED_TXS.map((t) => t.toLowerCase())]);
    for (const p of seed.payments) if (p.amount !== undefined) expect(shown.has(p.txHash.toLowerCase()), p.txHash).toBe(true);
  });

  it("is refused for another merchant", () => {
    expect(loadSeed(seed, "0x0000000000000000000000000000000000000001")).toBeNull();
    expect(loadSeed(seed, seed.payTo)?.logs).toHaveLength(seed.payments.length);
  });
});

describe("chunk plan", () => {
  it("covers from..head with aligned chunks; only those well below the head are closed", () => {
    const base = 1_000n;
    const head = base + 5n * CHUNK + 50n;
    const plan = chunkPlan(base, base + CHUNK + 7n, head);
    expect(plan[0]!.start).toBe(base + CHUNK);
    expect(plan.at(-1)!.end).toBe(head);
    for (let i = 1; i < plan.length; i++) expect(plan[i]!.start).toBe(plan[i - 1]!.end + 1n);
    for (const c of plan) {
      expect(c.end - c.start).toBeLessThan(CHUNK);
      expect(c.closed).toBe(c.end + FINAL_MARGIN <= head);
    }
    // The chunk that ended 50 blocks before the head's chunk began is not final yet.
    expect(plan.filter((c) => !c.closed)).toHaveLength(2);
    expect(chunkPlan(base, head + 1n, head)).toEqual([]);
    expect(chunkPlan(base, 0n, base + 10n)).toEqual([{ start: base, end: base + 10n, closed: false }]);
  });
});
