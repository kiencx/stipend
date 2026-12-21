// Configuration from the environment. Everything is required except the RPC URL and the origin list: the server refuses
// to start without a hard price limit and the merchants it may pay.
import { readFileSync } from "node:fs";
import { getAddress, isAddress, isHex } from "viem";
import type { Address, Hex } from "viem";
import { DEFAULT_RPC_URL, toBaseUnits } from "@stipend-protocol/sdk";
import type { ConfiguredProcurementProvider, RfqMcpConfig } from "./rfq-tools.js";

export interface McpConfig {
  /** The agent's key. Never echoed, logged or returned. */
  readonly agentKey: Hex;
  readonly allowanceId: bigint;
  /** Hard client-side limit per payment, in token base units. A tool call can only lower it. */
  readonly maxPrice: bigint;
  /** Merchants (`payTo`) this agent may pay. Required: without it a site could relay another merchant's invoice. */
  readonly expectedPayTo: readonly Address[];
  /** When set, `stipend_fetch` only calls URLs with one of these origins. */
  readonly allowedOrigins: readonly string[] | undefined;
  readonly rpcUrl: string;
}

export class ConfigurationError extends Error {}

function required(env: Record<string, string | undefined>, name: string): string {
  const v = env[name]?.trim();
  if (!v) throw new ConfigurationError(`${name} is required`);
  return v;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): McpConfig {
  const agentKey = required(env, "STIPEND_AGENT_PRIVATE_KEY");
  if (!isHex(agentKey) || agentKey.length !== 66) throw new ConfigurationError("STIPEND_AGENT_PRIVATE_KEY must be 0x followed by 64 hex characters");

  const idRaw = required(env, "STIPEND_ALLOWANCE_ID");
  if (!/^[1-9][0-9]{0,30}$/.test(idRaw)) throw new ConfigurationError("STIPEND_ALLOWANCE_ID must be a positive integer");

  const priceRaw = required(env, "STIPEND_MAX_PRICE");
  if (!/^\d+(\.\d{1,6})?$/.test(priceRaw)) throw new ConfigurationError("STIPEND_MAX_PRICE must be a token amount such as 2.00 (at most 6 decimals)");
  const maxPrice = toBaseUnits(priceRaw);
  if (maxPrice <= 0n) throw new ConfigurationError("STIPEND_MAX_PRICE must be above 0");

  const payTo = required(env, "STIPEND_EXPECTED_PAY_TO")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (payTo.length === 0 || payTo.some((a) => !isAddress(a))) throw new ConfigurationError("STIPEND_EXPECTED_PAY_TO must be one or more comma-separated addresses");

  const originsRaw = env.STIPEND_ALLOWED_ORIGINS?.trim();
  let allowedOrigins: string[] | undefined;
  if (originsRaw) {
    allowedOrigins = originsRaw.split(",").map((s) => {
      let u: URL;
      try {
        u = new URL(s.trim());
      } catch {
        throw new ConfigurationError(`STIPEND_ALLOWED_ORIGINS: "${s.trim()}" is not a URL`);
      }
      return u.origin;
    });
  }

  return {
    agentKey,
    allowanceId: BigInt(idRaw),
    maxPrice,
    expectedPayTo: payTo.map((a) => getAddress(a)),
    allowedOrigins,
    rpcUrl: env.STIPEND_RPC_URL?.trim() || DEFAULT_RPC_URL,
  };
}

export interface RfqStandaloneConfig {
  /** Operator private key (never echoed, logged, or returned). */
  readonly operatorKey: Hex;
  readonly rpcUrl: string;
  readonly rfq: RfqMcpConfig;
}

const PROVIDER_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const FORBIDDEN_IDS = new Set(["__proto__", "constructor", "prototype"]);

function parseConfiguredProviders(rawJson: string): ConfiguredProcurementProvider[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson) as unknown;
  } catch {
    throw new ConfigurationError("STIPEND_RFQ_PROVIDERS_JSON must be valid JSON array");
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new ConfigurationError("STIPEND_RFQ_PROVIDERS_JSON must be a non-empty JSON array of providers");
  }
  const seenIds = new Set<string>();
  const seenSellers = new Set<string>();
  return parsed.map((item, idx) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new ConfigurationError(`provider[${idx}] must be an object`);
    }
    const r = item as Record<string, unknown>;
    const id = typeof r.id === "string" ? r.id.trim() : "";
    const name = typeof r.name === "string" ? r.name.trim() : "";
    const specialty = typeof r.specialty === "string" ? r.specialty.trim() : "";
    const serviceTitle = typeof r.serviceTitle === "string" ? r.serviceTitle.trim() : "";
    const sellerAddress = typeof r.sellerAddress === "string" ? r.sellerAddress.trim() : "";
    const endpointUrl = typeof r.endpointUrl === "string" ? r.endpointUrl.trim() : "";
    if (!id || !name || !serviceTitle) {
      throw new ConfigurationError(`provider[${idx}] requires id, name, and serviceTitle`);
    }
    if (!PROVIDER_ID_RE.test(id) || FORBIDDEN_IDS.has(id)) {
      throw new ConfigurationError(`provider[${idx}] id "${id}" contains disallowed characters`);
    }
    if (seenIds.has(id)) throw new ConfigurationError(`duplicate provider id "${id}"`);
    seenIds.add(id);
    if (!isAddress(sellerAddress)) {
      throw new ConfigurationError(`provider "${id}" has invalid sellerAddress`);
    }
    const checksummed = getAddress(sellerAddress);
    if (seenSellers.has(checksummed.toLowerCase())) {
      throw new ConfigurationError(`duplicate sellerAddress for provider "${id}"`);
    }
    seenSellers.add(checksummed.toLowerCase());
    let u: URL;
    try {
      u = new URL(endpointUrl);
    } catch {
      throw new ConfigurationError(`provider "${id}" has invalid endpointUrl`);
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      throw new ConfigurationError(`provider "${id}" endpointUrl must use http or https`);
    }
    let authToken: string | undefined;
    if (r.authToken !== undefined) {
      if (typeof r.authToken !== "string" || !r.authToken.trim()) {
        throw new ConfigurationError(`provider "${id}" authToken must be a non-empty string when specified`);
      }
      authToken = r.authToken.trim();
    }
    return {
      id,
      name,
      specialty: specialty || serviceTitle,
      serviceTitle,
      sellerAddress: checksummed,
      endpointUrl: u.origin + u.pathname.replace(/\/+$/, ""),
      demoLocalProvider: r.demoLocalProvider !== false,
      ...(authToken ? { authToken } : {}),
    };
  });
}

/** Loads optional Stipend V4 sealed-RFQ MCP config when `STIPEND_RFQ_ADDRESS` is provided. */
export function loadOptionalRfqConfig(env: Record<string, string | undefined> = process.env): RfqMcpConfig | undefined {
  const addrRaw = env.STIPEND_RFQ_ADDRESS?.trim();
  if (!addrRaw) return undefined;
  if (!isAddress(addrRaw)) throw new ConfigurationError("STIPEND_RFQ_ADDRESS must be a valid EVM address");

  let providersRaw = env.STIPEND_RFQ_PROVIDERS_JSON?.trim();
  const providersFile = env.STIPEND_RFQ_PROVIDERS_FILE?.trim();
  if (!providersRaw && providersFile) {
    try {
      providersRaw = readFileSync(providersFile, "utf8");
    } catch {
      throw new ConfigurationError(`Unable to read STIPEND_RFQ_PROVIDERS_FILE: ${providersFile}`);
    }
  }
  if (!providersRaw) {
    throw new ConfigurationError("STIPEND_RFQ_PROVIDERS_JSON or STIPEND_RFQ_PROVIDERS_FILE is required when STIPEND_RFQ_ADDRESS is set");
  }

  const explorerRaw = env.STIPEND_EXPLORER_URL?.trim();
  if (explorerRaw) {
    try {
      const u = new URL(explorerRaw);
      if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("scheme");
    } catch {
      throw new ConfigurationError("STIPEND_EXPLORER_URL must be an http(s) URL");
    }
  }

  return {
    rfqAddress: getAddress(addrRaw),
    providers: parseConfiguredProviders(providersRaw),
    ...(explorerRaw ? { explorerBaseUrl: explorerRaw } : {}),
    ...(env.STIPEND_RFQ_JOURNAL_PATH?.trim() ? { journalPath: env.STIPEND_RFQ_JOURNAL_PATH.trim() } : {}),
  };
}

/** Loads standalone RFQ-only operator MCP config (no V3 allowance guardrails required). */
export function loadRfqStandaloneConfig(env: Record<string, string | undefined> = process.env): RfqStandaloneConfig {
  const key = env.STIPEND_OPERATOR_PRIVATE_KEY?.trim() || env.STIPEND_AGENT_PRIVATE_KEY?.trim();
  if (!key) throw new ConfigurationError("STIPEND_OPERATOR_PRIVATE_KEY (or STIPEND_AGENT_PRIVATE_KEY) is required");
  if (!isHex(key) || key.length !== 66) {
    throw new ConfigurationError("STIPEND_OPERATOR_PRIVATE_KEY must be 0x followed by 64 hex characters");
  }
  const rfq = loadOptionalRfqConfig(env);
  if (!rfq) throw new ConfigurationError("STIPEND_RFQ_ADDRESS is required");
  return {
    operatorKey: key,
    rpcUrl: env.STIPEND_RPC_URL?.trim() || DEFAULT_RPC_URL,
    rfq,
  };
}
