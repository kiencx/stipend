// A minimal x402-style merchant on plain Node `http`. The payment logic is the SDK's framework-agnostic gate
// (`merchant.requirePayment`), so the same product can move to a Next.js route handler with `gate.handle(request, ...)`.
//
// Logs show method, path, status and invoice ids. Never a price paid or a decrypted amount.
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { StipendMerchant, VerifiedPayment } from "@stipend-protocol/sdk";

export interface Product {
  /** Path of the protected endpoint, e.g. "/api/data". */
  readonly path: string;
  /** Price in token base units (cUSDCMock: 6 decimals). */
  readonly price: bigint;
  readonly description: string;
  /** The goods. Called only after the payment is verified. */
  readonly data: (payment: VerifiedPayment) => unknown;
}

export interface MerchantServerOptions {
  readonly merchant: StipendMerchant;
  readonly products: readonly Product[];
  readonly log?: (line: string) => void;
}

export function createMerchantServer(options: MerchantServerOptions): Server {
  const log = options.log ?? ((l: string) => console.log(l));
  const gates = new Map(
    options.products.map((p) => [
      p.path,
      { product: p, gate: options.merchant.requirePayment({ price: p.price, resource: p.path, description: p.description }) },
    ]),
  );

  return createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    const done = (status: number, body: unknown) => {
      res.statusCode = status;
      res.setHeader("content-type", "application/json");
      res.setHeader("cache-control", "no-store");
      res.end(JSON.stringify(body));
    };
    if (req.method !== "GET") return done(405, { error: "method_not_allowed" });
    if (path === "/health") return done(200, { ok: true, payTo: options.merchant.payTo });
    const entry = gates.get(path);
    if (!entry) return done(404, { error: "not_found" });

    entry.gate.node(req, res).then(
      (payment) => {
        if (!payment) {
          log(`GET ${path} -> ${res.statusCode}${res.statusCode === 402 ? " (invoice issued)" : ""}`);
          return;
        }
        log(`GET ${path} -> 200 (paid: invoice ${payment.invoice.invoiceId.slice(0, 10)}…, allowance ${payment.allowanceId}, tx ${payment.txHash.slice(0, 10)}…)`);
        done(200, {
          data: entry.product.data(payment),
          receipt: { txHash: payment.txHash, invoiceId: payment.invoice.invoiceId, allowanceId: payment.allowanceId.toString() },
        });
      },
      (e: unknown) => {
        log(`GET ${path} -> 500 (${(e as Error)?.name ?? "error"})`);
        if (!res.headersSent) done(500, { error: "internal_error" });
      },
    );
  });
}
