import { describe, expect, it } from "vitest";
import type { Address, Hex } from "viem";
import { DecryptionError, NotEntitledError } from "@stipend-protocol/sdk";
import { ADDRESSES } from "@/lib/config";
import type { RfqHandles } from "@/lib/rfq/role-view";
import { readTargets, tryRead } from "@/lib/rfq/try-read";

const h = (c: string) => `0x${c.repeat(64)}` as Hex;
const [ALPHA, YOU, LATE] = ["a", "b", "c"].map((c) => `0x${c.repeat(40)}` as Address) as [Address, Address, Address];
const handles: RfqHandles = { limits: { perPayment: h("e"), perPeriod: h("f") }, sellers: [ALPHA, YOU, LATE], quotes: [h("1"), h("2"), h("0")], received: h("d"), isWinner: [], payouts: [] };
const names = [{ address: ALPHA, name: "Alpha" }];

describe("readTargets", () => {
  it("puts the visitor's bid first, then the rivals that bid and the buyer's limit, each with the contract that holds it", () => {
    expect(readTargets(handles, YOU.toUpperCase().replace("0X", "0x") as Address, names).map((t) => [t.key, t.label, t.own, t.handle, t.contractAddress])).toEqual([
      ["bid-1", "Your bid", true, h("2"), ADDRESSES.guestRfq],
      ["bid-0", "Bid of Alpha", false, h("1"), ADDRESSES.guestRfq],
      ["limit", "Most the buyer may pay", false, h("e"), ADDRESSES.stipend],
    ]);
  });
});

describe("tryRead", () => {
  const target = readTargets(handles, YOU, names)[0]!;
  const fails = (e: unknown) => tryRead({ decryptUint64: () => Promise.reject(e) }, target);
  it("returns the number when the key may open it", async () => {
    expect(await tryRead({ decryptUint64: async () => [7n] }, target)).toEqual({ kind: "opened", units: 7n });
  });
  it("calls only an access-list refusal a refusal", async () => {
    expect(await fails(new NotEntitledError(YOU))).toEqual({ kind: "refused" });
    for (const e of [new DecryptionError("decryption timed out"), new Error("network"), null]) expect(await fails(e)).toEqual({ kind: "unanswered" });
  });
});
