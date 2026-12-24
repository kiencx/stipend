// Validation of the "create allowance" form. Pure (unit tested in test/allowance-form.test.ts).
import { getAddress, isAddress, isAddressEqual, parseEther, zeroAddress } from "viem";
import type { Address } from "viem";
import { normalizeDecimal, parseTokenInput, tokenInputError } from "./format";

export interface AllowanceFormInput {
  readonly agent: string;
  readonly perTxCap: string;
  readonly periodCap: string;
  readonly periodSeconds: number;
  /** Days until the allowance stops paying. */
  readonly expiresInDays: string;
  readonly maxPayments: string;
  /** tBNB forwarded to the agent for gas ("" or "0" for none). */
  readonly gasForAgent: string;
}

export interface AllowanceParams {
  readonly agent: Address;
  readonly perTxCap: bigint;
  readonly periodCap: bigint;
  readonly periodSeconds: number;
  readonly expiresAt: number;
  readonly maxPaymentsPerPeriod: number;
  readonly gasForAgent: bigint;
}

export type FieldErrors = Partial<Record<keyof AllowanceFormInput, string>>;

export type AllowanceFormResult =
  | { readonly ok: true; readonly params: AllowanceParams; readonly warnings: string[] }
  | { readonly ok: false; readonly errors: FieldErrors; readonly warnings: string[] };

export interface AllowanceFormContext {
  readonly owner: Address | undefined;
  /** Addresses that cannot be the agent (Stipend, the token). */
  readonly forbidden: readonly Address[];
  readonly nowSeconds: number;
  /** Operator expiry, when known. */
  readonly operatorUntil: number | undefined;
}

/** Shortest expiry the form accepts: the allowance must still be in the future when the transaction is mined. */
export const MIN_EXPIRY_SECONDS = 300;

export function validateAllowanceForm(input: AllowanceFormInput, ctx: AllowanceFormContext): AllowanceFormResult {
  const errors: FieldErrors = {};
  const warnings: string[] = [];

  let agent: Address | undefined;
  const a = input.agent.trim();
  if (!isAddress(a, { strict: false })) errors.agent = "Enter the agent's 0x address, or generate a demo agent.";
  else {
    agent = getAddress(a);
    if (isAddressEqual(agent, zeroAddress)) errors.agent = "The zero address cannot be an agent.";
    else if (ctx.owner && isAddressEqual(agent, ctx.owner)) errors.agent = "The agent must be another address than your wallet.";
    else if (ctx.forbidden.some((f) => isAddressEqual(f, agent!))) errors.agent = "That is a contract address, not an agent.";
  }

  const perTx = parseTokenInput(input.perTxCap);
  if (perTx === undefined) errors.perTxCap = tokenInputError(input.perTxCap);
  const period = parseTokenInput(input.periodCap);
  if (period === undefined) errors.periodCap = tokenInputError(input.periodCap);
  if (perTx !== undefined && period !== undefined && perTx > period) {
    warnings.push("The per-payment cap is above the period budget: the budget will be the effective limit.");
  }

  if (!Number.isInteger(input.periodSeconds) || input.periodSeconds <= 0 || input.periodSeconds >= 2 ** 32) {
    errors.periodSeconds = "Choose a period length.";
  }

  // Plain decimals only, like the caps (a decimal comma is fine): no exponents ("1e1"), hex or signs.
  const d = normalizeDecimal(input.expiresInDays) ?? "";
  const days = /^(\d+(\.\d+)?|\.\d+)$/.test(d) ? Number(d) : NaN;
  const expirySeconds = Math.round(days * 86400);
  if (!Number.isFinite(days)) errors.expiresInDays = "A number of days, e.g. 2 or 0.5.";
  else if (expirySeconds < MIN_EXPIRY_SECONDS || days > 365) errors.expiresInDays = "From 5 minutes (0.0035 days) to 365 days.";
  const expiresAt = ctx.nowSeconds + expirySeconds;
  if (!errors.expiresInDays && ctx.operatorUntil !== undefined && expiresAt > ctx.operatorUntil) {
    warnings.push("This allowance outlives your operator authorization: payments stop when the authorization expires unless you renew it.");
  }

  const m = input.maxPayments.trim();
  const maxPayments = /^\d+$/.test(m) ? Number(m) : NaN;
  if (!Number.isInteger(maxPayments) || maxPayments < 1 || maxPayments > 65535) errors.maxPayments = "A whole number from 1 to 65535.";
  else if (maxPayments > 50) warnings.push("A high payment count lets an agent probe its caps faster (each attempt is one comparison).");

  let gas = 0n;
  const g = normalizeDecimal(input.gasForAgent);
  if (g !== "" && g !== "0") {
    if (g === undefined || !/^\d+(\.\d{1,18})?$/.test(g)) errors.gasForAgent = "An amount of tBNB, e.g. 0.002.";
    else {
      gas = parseEther(g);
      if (gas > parseEther("0.05")) errors.gasForAgent = "Keep it small: at most 0.05 tBNB.";
    }
  }

  if (Object.keys(errors).length > 0 || !agent || perTx === undefined || period === undefined) return { ok: false, errors, warnings };
  return {
    ok: true,
    params: { agent, perTxCap: perTx, periodCap: period, periodSeconds: input.periodSeconds, expiresAt, maxPaymentsPerPeriod: maxPayments, gasForAgent: gas },
    warnings,
  };
}
