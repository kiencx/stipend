import { ContractFunctionExecutionError, ContractFunctionZeroDataError } from "viem";
import type { Hex, PublicClient } from "viem";
import { describe, expect, it } from "vitest";
import type { DecryptItem, FheClient } from "../src/fhe.js";
import { decryptAllowanceWith, getTripwireState } from "../src/reader.js";
import { D, OWNER, AGENT, randomHandle } from "./helpers.js";

const ZERO = `0x${"00".repeat(32)}` as Hex;

function fakes(tripwire: { enabled: boolean; armed: Hex } | Error, clear: Record<Hex, bigint>) {
  const handles = { perTxCap: randomHandle(), periodCap: randomHandle(), spentInPeriod: randomHandle(), lifetimeSpent: randomHandle() };
  const seen: DecryptItem[][] = [];
  const publicClient = {
    readContract: async ({ functionName }: { functionName: string }) => {
      if (functionName === "getAllowance") {
        return {
          owner: OWNER.address,
          agent: AGENT.address,
          periodStart: 1,
          expiry: 2,
          periodLength: 86_400,
          maxPaymentsPerPeriod: 3,
          paymentsInPeriod: 0,
          paused: false,
          revoked: false,
          allowlistEnabled: true,
          periodElapsed: false,
        };
      }
      if (functionName === "getEncryptedState") return [handles.perTxCap, handles.periodCap, handles.spentInPeriod, handles.lifetimeSpent];
      if (functionName === "getTripwireState") {
        if (tripwire instanceof Error) throw tripwire;
        return [tripwire.enabled, tripwire.armed];
      }
      throw new Error(`not mocked: ${functionName}`);
    },
  } as unknown as PublicClient;
  const values: Record<Hex, bigint> = {
    [handles.perTxCap]: 5_000_000n,
    [handles.periodCap]: 12_000_000n,
    [handles.spentInPeriod]: 4_000_000n,
    [handles.lifetimeSpent]: 9_000_000n,
    ...clear,
  };
  const fhe = {
    account: OWNER.address,
    decryptUint64: async (items: readonly DecryptItem[]) => {
      seen.push([...items]);
      return items.map((i) => values[i.handle]!);
    },
  } as unknown as FheClient;
  return { publicClient, fhe, seen };
}

describe("tripwire in the SDK", () => {
  it("reads whether it is on and its encrypted state", async () => {
    const armed = randomHandle();
    const { publicClient } = fakes({ enabled: true, armed }, {});
    expect(await getTripwireState(publicClient, D, 1n)).toEqual({ enabled: true, armed });
  });

  it("decrypts the state with the caps in one request and reports tripped", async () => {
    const armed = randomHandle();
    const { publicClient, fhe, seen } = fakes({ enabled: true, armed }, { [armed]: 0n });
    const r = await decryptAllowanceWith(fhe, publicClient, D, 1n);
    expect(r.tripwire).toEqual({ tripped: true });
    expect(r.perTxCap).toBe(5_000_000n);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toHaveLength(5);
    expect(seen[0]!.every((i) => i.contractAddress === D.stipend)).toBe(true);
  });

  it("reports armed as not tripped", async () => {
    const armed = randomHandle();
    const { publicClient, fhe } = fakes({ enabled: true, armed }, { [armed]: 1n });
    expect((await decryptAllowanceWith(fhe, publicClient, D, 1n)).tripwire).toEqual({ tripped: false });
  });

  it("leaves the tripwire out when it is off or was never turned on", async () => {
    for (const t of [
      { enabled: false, armed: randomHandle() },
      { enabled: false, armed: ZERO },
      { enabled: true, armed: ZERO },
    ]) {
      const { publicClient, fhe, seen } = fakes(t, {});
      const r = await decryptAllowanceWith(fhe, publicClient, D, 1n);
      expect(r.tripwire).toBeUndefined();
      expect(seen[0]).toHaveLength(4);
    }
  });

  it("reads an older deployment without getTripwireState as having no tripwire", async () => {
    // What viem throws when the function does not exist: the call returns no data.
    const missing = new ContractFunctionExecutionError(new ContractFunctionZeroDataError({ functionName: "getTripwireState" }), {
      abi: [],
      functionName: "getTripwireState",
    });
    const { publicClient, fhe, seen } = fakes(missing, {});
    const r = await decryptAllowanceWith(fhe, publicClient, D, 1n);
    expect(r.tripwire).toBeUndefined();
    expect(r.perTxCap).toBe(5_000_000n);
    expect(seen[0]).toHaveLength(4);
  });

  it("still fails on a network error reading the tripwire", async () => {
    const { publicClient, fhe } = fakes(new Error("fetch failed"), {});
    await expect(decryptAllowanceWith(fhe, publicClient, D, 1n)).rejects.toThrow("fetch failed");
  });
});
