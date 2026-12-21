// The three tools, as plain functions over an agent port (the SDK agent in production, a fake in tests). They never
// return the agent key or an invoice secret (see redact.ts) and never raise the configured price limit.
import type { Address, Hex } from "viem";
import { ALLOWANCE_HEADER, PAYMENT_HEADER, fromBaseUnits, invoicePrice, parseInvoice, toBaseUnits, withoutSecret } from "@stipend-protocol/sdk";
import type { AllowanceInfo, FetchWithPayEvent, IssuedInvoice, PaymentProof, PaymentResult, StipendAgent } from "@stipend-protocol/sdk";
import type { McpConfig } from "./config.js";
import { SecretRegistry } from "./redact.js";

/** What the tools need from an agent. `createStipendAgent` provides all but `gasBalance`. */

/** HTTP 429, or 403 from a firewall in front of the site: tell the model to wait instead of retrying at once. */
export function rateLimitNote(status: number): string | undefined {
  return status === 429 || status === 403
    ? `HTTP ${status}: the site is rate limiting or blocking requests from this client. Wait about a minute before calling it again.`
    : undefined;
}
export interface AgentPort {
  readonly address: Address;
  readonly allowanceId: bigint;
  pay: StipendAgent["pay"];
  fetchWithPay: StipendAgent["fetchWithPay"];
  decryptReceipt: StipendAgent["decryptReceipt"];
  getAllowance(): Promise<AllowanceInfo>;
  gasBalance(): Promise<bigint>;
}

export interface SessionPayment {
  readonly txHash: Hex;
  readonly price: string;
  readonly payTo: Address;
  readonly invoiceId: Hex;
  readonly resource: string | undefined;
  outcome: string;
}

/** A tool result: `ok: false` becomes an MCP error result. */
export interface ToolOutput {
  readonly ok: boolean;
  readonly data: Record<string, unknown>;
}

const MAX_BODY_CHARS = 20_000;
const tokens = (units: bigint) => fromBaseUnits(units);

function parseLimit(raw: string | undefined, hard: bigint): bigint {
  if (raw === undefined || raw === "") return hard;
  if (!/^\d+(\.\d{1,6})?$/.test(raw.trim())) throw new ToolInputError("max_price must be a token amount such as 1.50");
  const v = toBaseUnits(raw.trim());
  return v < hard ? v : hard; // can only tighten the configured limit
}

export class ToolInputError extends Error {}

/** Loopback, private, link-local and similar hosts (IP literals and `localhost`). Reached only when listed in
 *  STIPEND_ALLOWED_ORIGINS. A public hostname that RESOLVES to a private address is not detected (no DNS lookup here):
 *  set STIPEND_ALLOWED_ORIGINS to rule that out. */
export function isPrivateHost(hostname: string): boolean {
  // "localhost." and "127.0.0.1." name the same host as without the trailing dot (absolute DNS names).
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (h === "localhost" || h.endsWith(".localhost") || h === "0.0.0.0" || h === "::" || h === "::1") return true;
  const v4 = h.match(/^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (h.includes(":")) return /^(fc|fd|fe8|fe9|fea|feb)/.test(h) || h.startsWith("::ffff:");
  return false;
}

/** A payment's proof and the resource it may be presented to (origin + path). */
interface Held {
  readonly proof: PaymentProof;
  bound: URL | undefined;
}

const sameResource = (a: URL, b: URL) => a.origin === b.origin && a.pathname === b.pathname;

export function createTools(agent: AgentPort, config: McpConfig, secrets = new SecretRegistry()) {
  secrets.add(config.agentKey);
  const held = new Map<string, Held>();
  const session: SessionPayment[] = [];

  /** Keeps a proof for `resume_tx`. An existing binding is never replaced. */
  function hold(proof: PaymentProof, bound: URL | undefined): void {
    secrets.add(proof.secret);
    const k = proof.txHash.toLowerCase();
    if (!held.has(k)) held.set(k, { proof, bound });
  }

  function checkUrl(raw: string): URL {
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      throw new ToolInputError("url must be an absolute http(s) URL");
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") throw new ToolInputError("url must be http or https");
    // Normalise an absolute DNS name ("merchant.example.") so the origin checks and a proof's binding see one host.
    if (u.hostname.endsWith(".")) u.hostname = u.hostname.replace(/\.+$/, "");
    if (config.allowedOrigins) {
      if (!config.allowedOrigins.includes(u.origin)) throw new ToolInputError(`origin ${u.origin} is not in STIPEND_ALLOWED_ORIGINS`);
    } else if (isPrivateHost(u.hostname)) {
      throw new ToolInputError(`${u.hostname} is a local or private address; list its origin in STIPEND_ALLOWED_ORIGINS to allow it`);
    }
    return u;
  }

  function remember(p: PaymentResult, bound: URL | undefined, price: bigint): SessionPayment {
    hold(p.proof, bound);
    const entry: SessionPayment = { txHash: p.txHash, price: tokens(price), payTo: p.payTo, invoiceId: p.invoiceId, resource: bound?.href, outcome: "paid, not yet delivered" };
    session.push(entry);
    return entry;
  }

  async function readBody(res: Response): Promise<unknown> {
    const text = await res.text();
    const clipped = text.length > MAX_BODY_CHARS ? `${text.slice(0, MAX_BODY_CHARS)}… [truncated]` : text;
    try {
      return JSON.parse(clipped) as unknown;
    } catch {
      return clipped;
    }
  }

  function failure(e: unknown, extra: Record<string, unknown> = {}, bound?: URL): ToolOutput {
    const err = e as { code?: string; message?: string; reason?: string; txHash?: Hex; errorName?: string; price?: bigint; maxPrice?: bigint; proof?: PaymentProof; status?: number };
    if (e instanceof ToolInputError) return { ok: false, data: { error: "invalid_input", message: e.message, ...extra } };
    const data: Record<string, unknown> = { error: err.code ?? "error", message: (err.message ?? String(e)).split("\n")[0]!.slice(0, 300), ...extra };
    if (err.code === "price_limit" && err.price !== undefined && err.maxPrice !== undefined) {
      Object.assign(data, { price: tokens(err.price), maxPrice: tokens(err.maxPrice), paid: false });
    }
    if (err.errorName) data.contractError = err.errorName;
    if (err.reason) data.reason = err.reason;
    if (err.txHash) data.txHash = err.txHash;
    if (err.proof) {
      // The payment went through (or may still): keep the proof here, give the model a handle to resume with.
      hold(err.proof, bound);
      data.paid = true;
      data.resume = { tool: "stipend_fetch", resume_tx: err.proof.txHash, note: "present this payment again without paying twice" };
    }
    if (err.code === "payment_delivery" && err.status !== undefined) {
      const note = rateLimitNote(err.status);
      if (note) data.note = `${note} Then resume with resume_tx; do not pay again.`;
    }
    return { ok: false, data };
  }

  /** stipend_fetch: GET/POST a URL; on HTTP 402 pay the invoice from the allowance (within the limits) and retry. */
  async function fetchTool(input: { url: string; method?: string | undefined; headers?: Record<string, string> | undefined; body?: string | undefined; max_price?: string | undefined; resume_tx?: string | undefined }): Promise<ToolOutput> {
    let payment: SessionPayment | undefined;
    let quoted: Record<string, unknown> | undefined;
    let target: URL | undefined;
    try {
      const url = checkUrl(input.url);
      target = url;
      const maxPrice = parseLimit(input.max_price, config.maxPrice);
      const headers = new Headers();
      for (const [k, v] of Object.entries(input.headers ?? {})) {
        if (k.toLowerCase() === PAYMENT_HEADER || k.toLowerCase() === ALLOWANCE_HEADER) continue;
        headers.set(k, v);
      }
      const method = (input.method ?? "GET").toUpperCase();
      if (!/^(GET|POST|PUT|PATCH|DELETE|HEAD)$/.test(method)) throw new ToolInputError("unsupported method");
      // Redirects are returned, not followed: a 3xx must not carry the request (or a proof) to another origin. The SDK
      // also refuses redirects on every request that carries a proof.
      const init: RequestInit = { method, headers, redirect: "manual", ...(input.body !== undefined && method !== "GET" && method !== "HEAD" ? { body: input.body } : {}) };
      let resume: PaymentProof | undefined;
      if (input.resume_tx) {
        const h = held.get(input.resume_tx.toLowerCase());
        if (!h) throw new ToolInputError("resume_tx is not a payment made in this session");
        if (h.bound) {
          if (!sameResource(url, h.bound)) throw new ToolInputError(`this payment can only be presented to ${h.bound.origin}${h.bound.pathname}`);
        } else if (!config.allowedOrigins) {
          throw new ToolInputError("this payment is not bound to a URL; pass resource_url to stipend_pay, or set STIPEND_ALLOWED_ORIGINS to present it");
        } else {
          h.bound = url; // first presentation binds it
        }
        resume = h.proof;
      }
      const onEvent = (e: FetchWithPayEvent) => {
        if (e.type === "payment_required") quoted = { price: tokens(invoicePrice(e.invoice)), payTo: e.invoice.payTo, invoiceId: e.invoice.invoiceId, expiresAt: e.invoice.expiresAt };
        if (e.type === "paid") payment = remember(e.payment, url, quoted?.price ? toBaseUnits(quoted.price as string) : 0n);
      };
      const res = await agent.fetchWithPay(url.href, init, { maxPrice, onEvent, ...(resume ? { resume } : {}) });
      const body = await readBody(res);
      const resumed = resume ? session.find((s) => s.txHash.toLowerCase() === resume.txHash.toLowerCase()) : undefined;
      const paid = payment ?? resumed;
      if (paid) paid.outcome = res.ok ? "delivered" : `merchant answered HTTP ${res.status}`;
      const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
      return {
        ok: res.ok,
        data: {
          status: res.status,
          ...(location !== null ? { redirect: { location, followed: false, note: "redirects are not followed; call stipend_fetch on the new URL if it is expected" } } : {}),
          contentType: res.headers.get("content-type"),
          body,
          payment: paid ? { txHash: paid.txHash, price: paid.price, payTo: paid.payTo, invoiceId: paid.invoiceId } : null,
          ...(quoted && !paid ? { invoice: quoted } : {}),
          ...(rateLimitNote(res.status) ? { note: rateLimitNote(res.status) } : {}),
        },
      };
    } catch (e) {
      if (payment) payment.outcome = `error: ${(e as { code?: string }).code ?? "failed"}`;
      return failure(e, { ...(quoted ? { invoice: quoted } : {}), ...(payment ? { payment: { txHash: payment.txHash, price: payment.price, payTo: payment.payTo } } : {}) }, target);
    }
  }

  /** stipend_pay: pay an x402-style Stipend invoice obtained elsewhere; optionally present the payment to a URL. */
  async function payTool(input: { invoice: unknown; resource_url?: string | undefined; max_price?: string | undefined }): Promise<ToolOutput> {
    let raw = input.invoice;
    if (typeof raw === "string") {
      try {
        raw = JSON.parse(raw) as unknown;
      } catch {
        return { ok: false, data: { error: "invalid_input", message: "invoice must be the JSON invoice object of a 402 response" } };
      }
    }
    if (raw && typeof raw === "object" && "invoice" in raw && typeof (raw as { invoice: unknown }).invoice === "object") raw = (raw as { invoice: unknown }).invoice;
    if (raw && typeof raw === "object") secrets.add((raw as { secret?: string }).secret);
    let entry: SessionPayment | undefined;
    // Outside the try: a payment whose delivery fails must stay bound to this resource when failure() holds its proof.
    let resource: URL | undefined;
    try {
      resource = input.resource_url ? checkUrl(input.resource_url) : undefined;
      const maxPrice = parseLimit(input.max_price, config.maxPrice);
      const invoice: IssuedInvoice = parseInvoice(raw);
      const p = await agent.pay(invoice, { maxPrice });
      entry = remember(p, resource, invoicePrice(invoice));
      // The agent may decrypt its own receipt: the price if the contract accepted, 0 if a cap refused it.
      let receipt: string;
      try {
        const v = await agent.decryptReceipt(p.transferred, { timeoutMs: 60_000 });
        receipt = v === 0n ? "refused: the contract moved 0 (over a cap, budget used up, or owner balance short)" : `accepted: ${tokens(v)} moved to the merchant`;
        entry.outcome = v === 0n ? "refused by the allowance (0 moved)" : "paid";
      } catch (e) {
        receipt = `unknown (receipt not decrypted: ${(e as { code?: string }).code ?? "error"})`;
      }
      const out: Record<string, unknown> = {
        paid: true,
        txHash: p.txHash,
        price: entry.price,
        payTo: p.payTo,
        invoiceId: p.invoiceId,
        paymentIndex: p.paymentIndex,
        receipt,
        invoice: withoutSecret(invoice),
      };
      if (resource) {
        const res = await agent.fetchWithPay(resource.href, { redirect: "manual" }, { maxPrice, resume: p.proof });
        out.delivery = { status: res.status, body: await readBody(res) };
        entry.outcome = res.ok ? "delivered" : `merchant answered HTTP ${res.status}`;
        return { ok: res.ok, data: out };
      }
      out.next = {
        tool: "stipend_fetch",
        resume_tx: p.txHash,
        note: config.allowedOrigins
          ? "present this payment to the merchant's resource URL; the first URL it is presented to becomes the only one allowed"
          : "this payment can only be presented through stipend_pay's resource_url, or after STIPEND_ALLOWED_ORIGINS is set",
      };
      return { ok: true, data: out };
    } catch (e) {
      return failure(e, entry ? { payment: { txHash: entry.txHash, price: entry.price } } : {}, resource);
    }
  }

  /** stipend_status: public facts about the allowance and this session. The caps are encrypted: not even the agent can
   *  read them. */
  async function statusTool(): Promise<ToolOutput> {
    try {
      const [a, gas] = await Promise.all([agent.getAllowance(), agent.gasBalance()]);
      const now = Math.floor(Date.now() / 1000);
      const status = a.revoked ? "revoked" : now >= a.expiry ? "expired" : a.paused ? "paused" : "active";
      const used = a.periodElapsed ? 0 : a.paymentsInPeriod;
      return {
        ok: true,
        data: {
          agent: agent.address,
          gasBalanceTbnb: (Number(gas) / 1e18).toFixed(6),
          allowance: {
            id: agent.allowanceId.toString(),
            status,
            owner: a.owner,
            paymentsThisPeriod: `${used} of ${a.maxPaymentsPerPeriod}`,
            periodSeconds: a.periodLength,
            expiresAt: new Date(a.expiry * 1000).toISOString(),
            merchantAllowlist: a.allowlistEnabled,
            caps: "encrypted on chain; this agent cannot decrypt them. A payment over a cap moves 0.",
          },
          guardrails: { maxPricePerPayment: tokens(config.maxPrice), expectedPayTo: config.expectedPayTo, allowedOrigins: config.allowedOrigins ?? "any" },
          sessionPayments: session,
        },
      };
    } catch (e) {
      return failure(e);
    }
  }

  return { fetchTool, payTool, statusTool, secrets, session };
}

export type Tools = ReturnType<typeof createTools>;
