/**
 * HTTP layer of the hosted demo providers: `POST /api/providers/{id}/quote` and `/deliver`, `GET /api/providers/{id}`.
 * The same request validation and error mapping as the local provider servers (`handleProviderHttpRequest`), plus:
 * a bearer token (`STIPEND_PROVIDER_AUTH_TOKEN`; unset = every request refused), a per-seller KV lease around each
 * quote, and a 503 when the journal or the seller key is missing. Error bodies never carry keys, prices or RPC URLs.
 */
import "server-only";
import { constantTimeEquals, handleProviderHttpRequest } from "@stipend-protocol/mcp/providers";
import { readBoundedJsonBody } from "./delivery-service";
import {
  READ_ONLY_JOURNAL,
  ProviderConfigError,
  buildHostedProvider,
  hostedProfile,
  hostedProviderConfig,
  providerAuthToken,
} from "./demo-providers";
import type { ArchiveOutcome, HostedProviderDeps } from "./demo-providers";
import { ADDRESSES, CHAIN_ID } from "../config";
import { ProviderJournalUnavailableError, getProviderJournal } from "./provider-journal";
import { providerPriceReady } from "./provider-prices";
import type { ProviderJournalBackend } from "./provider-journal";

const MAX_BODY_BYTES = 8_192;
const HEADERS = { "cache-control": "no-store, private" } as const;

export interface ProviderRouteDeps extends HostedProviderDeps {
  readonly journal?: ProviderJournalBackend;
  readonly authToken?: string | null;
}

function json(status: number, body: unknown): Response {
  return Response.json(body, { status, headers: HEADERS });
}

function bearer(request: Request): string | null {
  const h = request.headers.get("authorization");
  if (!h) return null;
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m ? m[1]!.trim() : null;
}

export function providerProfileResponse(id: string): Response {
  const profile = hostedProfile(id);
  if (!profile) return json(404, { error: "not_found" });
  return json(200, { ...profile, chainId: CHAIN_ID, rfqAddress: ADDRESSES.rfq });
}

export async function providerPostResponse(
  id: string,
  path: "/quote" | "/deliver",
  request: Request,
  deps: ProviderRouteDeps = {},
): Promise<Response> {
  const cfg = hostedProviderConfig(id);
  if (!cfg) return json(404, { error: "not_found" });

  const expected = deps.authToken !== undefined ? deps.authToken : providerAuthToken();
  if (!expected) {
    return json(503, { error: "provider_unavailable", message: "Provider access is not configured on this deployment." });
  }
  const provided = bearer(request);
  if (!provided || !constantTimeEquals(provided, expected)) {
    return json(401, { error: "unauthorized", message: "Missing or invalid provider authorization token." });
  }

  const bodyRes = await readBoundedJsonBody(request, MAX_BODY_BYTES);
  if (!bodyRes.ok) return json(bodyRes.status, { error: bodyRes.error, message: bodyRes.message });
  const body = bodyRes.data;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json(400, { error: "invalid_request", message: "Request body must be a JSON object." });
  }
  const revHeader = request.headers.get("x-stipend-revision-token")?.trim();
  const archive: ArchiveOutcome = { stored: false };
  // The price key falls back to the effective provider token (see provider-prices.ts).
  const providerDeps: HostedProviderDeps = { ...deps, authToken: expected };

  try {
    if (path === "/deliver") {
      const provider = buildHostedProvider(cfg, READ_ONLY_JOURNAL, archive, providerDeps);
      const out = await handleProviderHttpRequest(provider, "/deliver", body as Record<string, unknown>);
      const outBody = out.status === 200 ? { ...(out.body as object), buyerArchive: archive } : out.body;
      return json(out.status, outBody);
    }

    if (!providerPriceReady(expected)) {
      // Never quote at a default price: a deployment without a usable price key does not quote at all.
      return json(503, { error: "provider_unavailable", message: "Provider pricing is not configured on this deployment." });
    }
    let journal: ProviderJournalBackend;
    try {
      journal = deps.journal ?? getProviderJournal();
    } catch (e) {
      if (e instanceof ProviderJournalUnavailableError) {
        return json(503, { error: "journal_unavailable", message: "Provider quote journal is not configured; refusing to quote." });
      }
      throw e;
    }
    const lease = await journal.acquire(CHAIN_ID, deps.rfqAddress ?? ADDRESSES.rfq, cfg.sellerAddress);
    if (!lease) {
      return json(409, { error: "provider_busy", message: "This provider is already handling a quote; retry in a few seconds." });
    }
    try {
      const provider = buildHostedProvider(cfg, lease.store, archive, providerDeps);
      const out = await handleProviderHttpRequest(
        provider,
        "/quote",
        body as Record<string, unknown>,
        revHeader ? revHeader : undefined,
      );
      return json(out.status, out.body);
    } finally {
      await lease.release();
    }
  } catch (e) {
    if (e instanceof ProviderConfigError) {
      return json(503, { error: "provider_unavailable", message: e.message });
    }
    if (e instanceof ProviderJournalUnavailableError) {
      return json(503, { error: "journal_unavailable", message: "Provider quote journal is unavailable; failing closed." });
    }
    return json(500, { error: "provider_error", message: "Unexpected provider error." });
  }
}
