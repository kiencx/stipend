// Validation of the "create allowance" form. Pure (unit tested in test/allowance-form.test.ts).
import { getAddress, isAddress, isAddressEqual, parseEther, zeroAddress } from "viem";
import type { Address } from "viem";
import { parseTokenInput } from "./format";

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
  if (perTx === undefined) errors.perTxCap = "A positive amount, up to 6 decimals.";
  const period = parseTokenInput(input.periodCap);
  if (period === undefined) errors.periodCap = "A positive amount, up to 6 decimals.";
  if (perTx !== undefined && period !== undefined && perTx > period) {
    warnings.push("The per-payment cap is above the period budget: the budget will be the effective limit.");
  }

  if (!Number.isInteger(input.periodSeconds) || input.periodSeconds <= 0 || input.periodSeconds >= 2 ** 32) {
    errors.periodSeconds = "Choose a period length.";
  }

  const days = Number(input.expiresInDays);
  if (!Number.isFinite(days) || days <= 0 || days > 365) errors.expiresInDays = "Between a fraction of a day and 365 days.";
  const expiresAt = ctx.nowSeconds + Math.round(days * 86400);
  if (!errors.expiresInDays && ctx.operatorUntil !== undefined && expiresAt > ctx.operatorUntil) {
    warnings.push("This allowance outlives your operator authorization: payments stop when the authorization expires unless you renew it.");
  }

  const maxPayments = Number(input.maxPayments);
  if (!Number.isInteger(maxPayments) || maxPayments < 1 || maxPayments > 65535) errors.maxPayments = "A whole number from 1 to 65535.";
  else if (maxPayments > 50) warnings.push("A high payment count lets an agent probe its caps faster (each attempt is one comparison).");

  let gas = 0n;
  const g = input.gasForAgent.trim();
  if (g !== "" && g !== "0") {
    if (!/^\d+(\.\d{1,18})?$/.test(g)) errors.gasForAgent = "An amount of tBNB, e.g. 0.002.";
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
