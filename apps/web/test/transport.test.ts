// Retried raw sends: "already known" / "nonce too low" for the SAME signed transaction is success, with the hash
// computed locally; anything else is still an error.
import { describe, expect, it } from "vitest";
import { createWalletClient, custom, keccak256, parseEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { bscTestnet } from "viem/chains";
import { idempotentSends } from "@/lib/transport";

const KEY = `0x${"42".repeat(32)}` as const;
const RAW = `0x02f8${"ab".repeat(40)}` as const;

function node(answer: (method: string, params: unknown[]) => unknown) {
  const calls: string[] = [];
  const transport = idempotentSends(
    custom({
      async request({ method, params }: { method: string; params: unknown[] }) {
        calls.push(method);
        return answer(method, params);
      },
    }),
  );
  return { transport, calls };
}

const rpcError = (message: string) => Object.assign(new Error(message), { code: -32000, details: message });

describe("idempotent raw sends", () => {
  it('returns the locally computed hash when the node says "already known"', async () => {
    const { transport } = node((m) => {
      if (m === "eth_sendRawTransaction") throw rpcError("already known");
      return null;
    });
    const t = transport({ chain: bscTestnet });
    await expect(t.request({ method: "eth_sendRawTransaction", params: [RAW] } as never)).resolves.toBe(keccak256(RAW));
  });

  it('"nonce too low" is success only if the chain has that exact transaction', async () => {
    const found = node((m) => {
      if (m === "eth_sendRawTransaction") throw rpcError("nonce too low");
      if (m === "eth_getTransactionByHash") return { hash: keccak256(RAW) };
      return null;
    });
    await expect(found.transport({ chain: bscTestnet }).request({ method: "eth_sendRawTransaction", params: [RAW] } as never)).resolves.toBe(
      keccak256(RAW),
    );
    const other = node((m) => {
      if (m === "eth_sendRawTransaction") throw rpcError("nonce too low");
      return null; // another transaction used the nonce
    });
    await expect(other.transport({ chain: bscTestnet }).request({ method: "eth_sendRawTransaction", params: [RAW] } as never)).rejects.toThrow(
      "nonce too low",
    );
  });

  it("leaves other errors and other methods alone", async () => {
    const { transport } = node((m) => {
      if (m === "eth_sendRawTransaction") throw rpcError("insufficient funds for gas * price + value");
      if (m === "eth_call") throw rpcError("already known");
      return null;
    });
    const t = transport({ chain: bscTestnet });
    await expect(t.request({ method: "eth_sendRawTransaction", params: [RAW] } as never)).rejects.toThrow("insufficient funds");
    await expect(t.request({ method: "eth_call", params: [] } as never)).rejects.toThrow("already known");
  });

  it("a local-key wallet client gets the real transaction hash back after an already-known answer", async () => {
    let sent: `0x${string}` | undefined;
    const { transport } = node((m, params) => {
      if (m === "eth_chainId") return "0x61";
      if (m === "eth_getTransactionCount") return "0x5";
      if (m === "eth_estimateGas") return "0x5208";
      if (m === "eth_sendRawTransaction") {
        sent = params[0] as `0x${string}`;
        throw rpcError("already known");
      }
      return null;
    });
    const w = createWalletClient({ account: privateKeyToAccount(KEY), chain: bscTestnet, transport });
    const hash = await w.sendTransaction({ to: "0x0000000000000000000000000000000000000001", value: parseEther("0.001"), gas: 21_000n, gasPrice: 120_000_000n });
    expect(hash).toBe(keccak256(sent!));
  });
});
