// Retried raw sends: "already known" / "nonce too low" for the SAME signed transaction is success, with the hash
// computed locally; anything else is still an error.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createPublicClient, createWalletClient, custom, keccak256, parseEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { bscTestnet } from "viem/chains";
import { idempotentSends, logsTransport, splitLogRanges } from "@/lib/transport";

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

describe("log scans", () => {
  type Filter = { fromBlock: string; toBlock: string };
  const stops: (() => void)[] = [];
  afterEach(() => stops.splice(0).forEach((stop) => stop()));
  const blockOf = (blockNumber: number) => ({ address: `0x${"1".repeat(40)}`, blockHash: `0x${"2".repeat(64)}`, blockNumber: `0x${blockNumber.toString(16)}`, data: "0x", logIndex: "0x0", removed: false, topics: [], transactionHash: `0x${"3".repeat(64)}`, transactionIndex: "0x0" });
  /** A JSON-RPC node with one log in every thousandth block. It refuses wider ranges than `max`, and everything while `pruned()`. */
  async function rpc(max: number, pruned: () => boolean = () => false) {
    const ranges: [number, number][] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        const { id, params } = JSON.parse(body) as { id: number; params: [Filter] };
        const [from, to] = [Number(params[0].fromBlock), Number(params[0].toBlock)];
        ranges.push([from, to]);
        const error = pruned() ? { code: 4444, message: "pruned history unavailable" } : to - from + 1 > max ? { code: -32602, message: `exceed maximum block range ${max}` } : null;
        const hits = [];
        for (let b = Math.ceil(from / 1000) * 1000; b <= to; b += 1000) hits.push(blockOf(b));
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ jsonrpc: "2.0", id, ...(error ? { error } : { result: hits }) }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    stops.push(() => server.close());
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, ranges };
  }
  const scan = async (a: string, b: string) => (await createPublicClient({ chain: bscTestnet, transport: logsTransport(a, b) }).getLogs({ fromBlock: 1n, toBlock: 9000n })).map((l) => Number(l.blockNumber));
  const all = [1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000, 9000];

  it("stay on the first node while it answers", async () => {
    const [a, b] = [await rpc(9000), await rpc(5000)];
    expect(await scan(a.url, b.url)).toEqual(all);
    expect(b.ranges).toEqual([]);
  });

  it("read a range the first node has pruned from the second one, in pieces it accepts, with nothing lost or doubled", async () => {
    const [a, b] = [await rpc(9000, () => true), await rpc(5000)];
    expect(await scan(a.url, b.url)).toEqual(all);
    expect(b.ranges).toEqual([[1, 5000], [5001, 9000]]);
  });

  it("ask the first node once more before giving up, and then fail instead of returning a part", async () => {
    let n = 0;
    const [a, b] = [await rpc(9000, () => n++ === 0), await rpc(5000, () => true)];
    expect(await scan(a.url, b.url)).toEqual(all);
    const dead = await rpc(9000, () => true);
    await expect(scan(dead.url, b.url)).rejects.toThrow(/pruned history unavailable/);
  });

  it("leave other methods and open-ended ranges alone", async () => {
    const seen: unknown[] = [];
    const t = splitLogRanges(custom({ request: async (r) => (seen.push(r), []) }), 10n)({ chain: bscTestnet });
    await t.request({ method: "eth_getLogs", params: [{ fromBlock: "0x1", toBlock: "latest" }] } as never);
    await t.request({ method: "eth_blockNumber" } as never);
    expect(seen).toEqual([{ method: "eth_getLogs", params: [{ fromBlock: "0x1", toBlock: "latest" }] }, { method: "eth_blockNumber" }]);
  });
});
