// Configuration from the environment. Everything is required except the RPC URL and the origin list: the server refuses
// to start without a hard price limit and the merchants it may pay.
import { getAddress, isAddress, isHex } from "viem";
import type { Address, Hex } from "viem";
import { DEFAULT_RPC_URL, toBaseUnits } from "@stipend/sdk";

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
