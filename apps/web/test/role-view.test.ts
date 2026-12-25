import { describe, expect, it } from "vitest";
import type { Address, Hex, PublicClient } from "viem";
import { ADDRESSES } from "@/lib/config";
import { canRead, permissionKey, readPermissions, readRfqHandles, rolesOf, rowsOf } from "@/lib/rfq/role-view";
import type { RfqHandles, RoleSeller } from "@/lib/rfq/role-view";

const h = (c: string) => `0x${c.repeat(64)}` as Hex;
const ZERO = h("0");
const [YOU, ALPHA, MERIDIAN, OUT] = ["1", "2", "3", "4"].map((c) => `0x${c.repeat(40)}` as Address) as [Address, Address, Address, Address];
const handles: RfqHandles = { limits: { perPayment: h("e"), perPeriod: h("f") }, sellers: [YOU, ALPHA, MERIDIAN], quotes: [h("a"), h("b"), h("c")], received: h("d"), isWinner: [h("1"), h("2"), h("3")], payouts: [h("4"), h("5"), h("6")] };
const seller = (address: Address, name: string, price: bigint | null, payout: bigint | null): RoleSeller => ({ address, name, you: address === YOU, price, payout });
const won = [seller(YOU, "You", 110n, 110n), seller(ALPHA, "Alpha", 151n, 0n), seller(MERIDIAN, "Meridian", 170n, 0n)];
const lost = [seller(YOU, "You", 160n, 0n), seller(ALPHA, "Alpha", 151n, 151n), seller(MERIDIAN, "Meridian", 170n, 0n)];
const valueOf = (sellers: RoleSeller[], key: string, at = handles) => rowsOf(at, sellers).find((r) => r.key === key)?.value;

/** The grants StipendRFQ makes (docs/qa/sealed-rfq-hardening/ACL-MATRIX.md), as read on chain for auctions 12 and 13. */
const granted = new Set([
  ...[handles.limits.perPayment, handles.limits.perPeriod, handles.received, ...handles.isWinner].map((x) => permissionKey(x, ADDRESSES.guestRfqOwner)),
  ...handles.sellers.flatMap((s, i) => [permissionKey(handles.quotes[i]!, s), permissionKey(handles.payouts[i]!, s)]),
]);

describe("rolesOf", () => {
  it("puts the visitor in the seat it had", () => {
    expect(rolesOf(won, OUT).map((r) => [r.tab, r.address])).toEqual([["Buyer", ADDRESSES.guestRfqOwner], ["Winner (you)", YOU], ["Losing seller", ALPHA], ["Outsider", OUT]]);
    expect(rolesOf(lost, OUT).map((r) => [r.tab, r.address])).toEqual([["Buyer", ADDRESSES.guestRfqOwner], ["Winner", ALPHA], ["Losing seller (you)", YOU], ["Outsider", OUT]]);
  });
  it("names no winner when nobody was paid or nobody is known to be", () => {
    for (const payout of [0n, null]) expect(rolesOf(lost.map((s) => ({ ...s, payout })), OUT).map((r) => r.id)).toEqual(["buyer", "loser", "outsider"]);
  });
  it("still shows both sides when the visitor's bid was late", () => {
    expect(rolesOf(lost.slice(1), OUT).map((r) => r.who)).toEqual(["The demo buyer", "Alpha", "Meridian", "A wallet that took no part"]);
  });
});

describe("rowsOf", () => {
  it("lists every ciphertext and derives what the buyer paid", () => {
    expect(rowsOf(handles, won)).toHaveLength(10);
    expect(valueOf(won, "received")).toEqual({ kind: "amount", units: 110n });
    expect(valueOf(lost, "received")).toEqual({ kind: "amount", units: 151n });
    expect(valueOf(lost, "winner")).toEqual({ kind: "text", text: "Alpha" });
  });
  it("a refused payment is 0, and the flags still mark the lowest bid; a tie goes to the earlier seat", () => {
    const none = [seller(YOU, "You", 151n, 0n), seller(ALPHA, "Alpha", 151n, 0n), seller(MERIDIAN, "Meridian", 170n, 0n)];
    expect(valueOf(none, "received")).toEqual({ kind: "amount", units: 0n });
    expect(valueOf(none, "winner")).toEqual({ kind: "text", text: "You" });
  });
  it("leaves what the page does not know empty instead of guessing", () => {
    const unknown = [seller(YOU, "You", 160n, 0n), seller(ALPHA, "Alpha", null, null), seller(MERIDIAN, "Meridian", null, null)];
    for (const key of ["bid-1", "payout-1", "received", "winner"]) expect(valueOf(unknown, key)).toBeNull();
    for (const row of rowsOf(handles, [])) expect(row.value).toBeNull();
  });
  it("never states the buyer's limits, not even to the buyer", () => {
    for (const key of ["limit-payment", "limit-period"]) expect(valueOf(won, key)).toBeNull();
  });
  it("a seller that did not bid has no rows", () => {
    const silent = { ...handles, quotes: [ZERO, h("b"), h("c")], isWinner: [ZERO, h("2"), h("3")], payouts: [ZERO, h("5"), h("6")] };
    const rows = rowsOf(silent, lost.slice(1));
    expect(rows.map((r) => r.key)).toEqual(["limit-payment", "limit-period", "bid-1", "bid-2", "payout-1", "payout-2", "received", "winner"]);
    expect(rows.at(-1)!.handles).toEqual([h("2"), h("3")]);
  });
});

describe("readRfqHandles", () => {
  it("reads the limits of the allowance the auction is bound to", async () => {
    const client = {
      readContract: async (p: { address: Address; functionName: string; args: [bigint] }) => {
        if (p.functionName === "getRfq") return [2, 1, 1, 3, h("9"), handles.sellers];
        if (p.functionName === "getEncryptedRfq") return [handles.quotes, handles.received, handles.isWinner, handles.payouts];
        if (p.functionName === "getRfqBinding") return [19n, 1n, 1, []];
        expect(p).toMatchObject({ address: ADDRESSES.stipend, functionName: "getEncryptedState", args: [19n] });
        return [h("e"), h("f"), h("7"), h("8")];
      },
    } as unknown as PublicClient;
    expect(await readRfqHandles(client, 30n)).toEqual(handles);
  });
});

describe("permissions", () => {
  const readable = (account: Address) => rowsOf(handles, won).filter((r) => canRead(granted, r, account)).map((r) => r.key);
  it("each reader opens exactly what the contract granted", () => {
    expect(readable(ADDRESSES.guestRfqOwner)).toEqual(["limit-payment", "limit-period", "received", "winner"]);
    expect(readable(YOU)).toEqual(["bid-0", "payout-0"]);
    expect(readable(ALPHA)).toEqual(["bid-1", "payout-1"]);
    expect(readable(OUT)).toEqual([]);
  });
  it("needs every flag to know who won", () => {
    const partial = new Set([permissionKey(h("1"), OUT)]);
    expect(canRead(partial, rowsOf(handles, won).find((r) => r.key === "winner")!, OUT)).toBe(false);
  });
  it("asks the ACL about each pair, and a failed read is an error, never a refusal", async () => {
    const seen: string[] = [];
    const client = {
      multicall: async (p: { allowFailure: boolean; contracts: { address: Address; args: [Hex, Address] }[] }) => {
        expect(p.allowFailure).toBe(false);
        return p.contracts.map((c) => (seen.push(`${c.address} ${c.args.join(" ")}`), c.args[1] === YOU));
      },
    } as unknown as PublicClient;
    const allowed = await readPermissions(client, [h("a"), h("b")], [YOU, OUT]);
    expect(seen).toHaveLength(4);
    expect(seen.every((s) => s.startsWith(ADDRESSES.acl))).toBe(true);
    expect([...allowed]).toEqual([permissionKey(h("a"), YOU), permissionKey(h("b"), YOU)]);
    await expect(readPermissions({ multicall: async () => { throw new Error("rpc"); } } as unknown as PublicClient, [h("a")], [YOU])).rejects.toThrow("rpc");
  });
});
