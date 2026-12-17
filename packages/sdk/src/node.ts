/**
 * Node entry: an FHE client with the `node()` relayer, and a file-backed invoice store.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { node } from "@zama-fhe/sdk/node";
import { createZamaFhe } from "./fhe.js";
import type { CreateZamaFheOptions, FheClient } from "./fhe.js";
import { MemoryInvoiceStore } from "./store.js";
import type { InvoiceRecord } from "./store.js";

export { node };

export function createNodeFhe(
  options: Omit<CreateZamaFheOptions, "relayer"> & { readonly relayerOptions?: Parameters<typeof node>[0] },
): FheClient {
  const { relayerOptions, ...rest } = options;
  return createZamaFhe({ ...rest, relayer: node(relayerOptions) });
}

/**
 * Invoice store kept in memory and journaled to a JSON-lines file: each change appends one line (no full rewrite per
 * request); the file is compacted on load and when it grows past 4x the live records. One process per file (not for
 * serverless or several instances: use a shared store with an atomic `transition` there). Single use holds across
 * retries and restarts: a settled invoice stays settled until pruned after expiry, and an unknown invoice is never
 * delivered. Records left in `verifying` by a crash are reopened on load (nothing was delivered for them).
 *
 * The file holds invoice terms (including the merchant's own prices) and tx hashes; never a secret or a decrypted
 * receipt.
 */
export class FileInvoiceStore extends MemoryInvoiceStore {
  readonly path: string;
  #lines = 0;

  constructor(path: string) {
    super();
    this.path = path;
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path)) {
      const lines = readFileSync(path, "utf8").split("\n").filter((l) => l.trim());
      lines.forEach((line, i) => {
        let e: { id: string; r?: InvoiceRecord };
        try {
          e = JSON.parse(line) as { id: string; r?: InvoiceRecord };
          if (typeof e?.id !== "string") throw new Error("journal entry without id");
        } catch (err) {
          // A crash during appendFileSync can leave the LAST line torn. That change was never acknowledged (the request
          // that made it failed), so dropping it is safe; the compaction below rewrites the file without it. A bad line
          // anywhere else is corruption: refuse to start rather than forget a settled invoice.
          if (i === lines.length - 1) return;
          throw new Error(`invoice journal ${path} is corrupt at line ${i + 1}`, { cause: err });
        }
        if (e.r) this.records.set(e.id, e.r);
        else this.records.delete(e.id);
      });
      for (const [id, r] of this.records) {
        if (r.state === "verifying") {
          const { paidByAllowanceId: _p, txHash: _t, ...rest } = r;
          this.records.set(id, { ...rest, state: "open", updatedAt: Date.now() });
        }
      }
    }
    this.#compact();
  }

  #compact(): void {
    const tmp = `${this.path}.tmp`;
    const body = [...this.records].map(([id, r]) => JSON.stringify({ id, r })).join("\n");
    writeFileSync(tmp, body ? `${body}\n` : "");
    renameSync(tmp, this.path);
    this.#lines = this.records.size;
  }

  protected override onChange(id: string, record: InvoiceRecord | undefined): void {
    appendFileSync(this.path, `${JSON.stringify(record ? { id, r: record } : { id })}\n`);
    if (++this.#lines > 1000 && this.#lines > 4 * this.records.size) this.#compact();
  }
}
