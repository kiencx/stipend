// Formatting and parsing helpers. Pure functions (unit tested in test/format.test.ts).
import { formatUnits, parseUnits } from "viem";
import { RFQ_CONTRACT_ERRORS } from "@stipend-protocol/sdk";
import { TOKEN_DECIMALS } from "./config";

/** "0x1234…abcd". */
export function shortHex(value: string, head = 6, tail = 4): string {
  if (value.length <= head + tail + 1) return value;
  return `${value.slice(0, head)}…${value.slice(-tail)}`;
}

/** Base units -> "1.50" (at least 2 decimals, at most 6, no trailing zeros beyond 2). */
export function formatToken(units: bigint): string {
  const s = formatUnits(units, TOKEN_DECIMALS);
  const [int, frac = ""] = s.split(".");
  const trimmed = frac.replace(/0+$/, "");
  const decimals = trimmed.length < 2 ? trimmed.padEnd(2, "0") : trimmed;
  return `${Number(int).toLocaleString("en-US")}.${decimals}`;
}

/** The largest token amount (base units) an encrypted uint64 can hold. */
export const MAX_TOKEN_UNITS = 0xffff_ffff_ffff_ffffn;

/**
 * Reads one comma as the decimal separator ("1,10" -> "1.10"): phone keypads in many regions have no dot key. Undefined
 * when the comma may be a thousands separator ("1,000", "1,000.25"): a comma is never stripped, so "0,5" cannot become 5.
 */
export function normalizeDecimal(input: string): string | undefined {
  const t = input.trim();
  if (!t.includes(",")) return t;
  if (t.includes(".") || t.indexOf(",") !== t.lastIndexOf(",") || /^[1-9]\d{0,2},\d{3}$/.test(t)) return undefined;
  return t.replace(",", ".");
}

function checkTokenInput(input: string): { value: bigint } | { error: string } {
  const t = normalizeDecimal(input);
  if (t === undefined) return { error: "Write thousands without a separator, e.g. 1000. Decimals: 1.5 or 1,5." };
  if (!/^\d+(\.\d{1,6})?$/.test(t)) return { error: "A positive amount, up to 6 decimals." };
  const v = parseUnits(t, TOKEN_DECIMALS);
  if (v <= 0n) return { error: "A positive amount, up to 6 decimals." };
  if (v > MAX_TOKEN_UNITS) return { error: `Too large: at most ${formatToken(MAX_TOKEN_UNITS)}.` };
  return { value: v };
}

/** Parses a user-typed token amount. Returns undefined when it is not a positive amount with at most 6 decimals that
 *  fits a uint64. */
export function parseTokenInput(input: string): bigint | undefined {
  const r = checkTokenInput(input);
  return "value" in r ? r.value : undefined;
}

/** Why {@link parseTokenInput} refuses `input` (wrong format, zero, or too large), or undefined when it is valid. */
export function tokenInputError(input: string): string | undefined {
  const r = checkTokenInput(input);
  return "error" in r ? r.error : undefined;
}

/** tBNB wei -> "0.0021". */
export function formatBnb(wei: bigint, digits = 4): string {
  const n = Number(formatUnits(wei, 18));
  if (n === 0) return "0";
  if (n < 10 ** -digits) return `<${(10 ** -digits).toFixed(digits)}`;
  return n.toFixed(digits).replace(/\.?0+$/, "");
}

/** 90061 -> "1d 1h"; 3720 -> "1h 2m"; 59 -> "59s". Two most significant units. */
export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  const units: [string, number][] = [
    ["d", 86400],
    ["h", 3600],
    ["m", 60],
    ["s", 1],
  ];
  const parts: string[] = [];
  let rest = s;
  for (const [label, size] of units) {
    const n = Math.floor(rest / size);
    if (n > 0 || (parts.length === 0 && size === 1)) parts.push(`${n}${label}`);
    rest -= n * size;
    if (parts.length === 2) break;
  }
  return parts.join(" ");
}

/** Period lengths offered by the console, with labels. */
export const PERIOD_CHOICES = [
  { seconds: 3600, label: "1 hour" },
  { seconds: 86400, label: "1 day" },
  { seconds: 7 * 86400, label: "7 days" },
  { seconds: 30 * 86400, label: "30 days" },
] as const;

export function periodLabel(seconds: number): string {
  return PERIOD_CHOICES.find((p) => p.seconds === seconds)?.label ?? formatDuration(seconds);
}

/** "today", "this hour", "this 7-day period": for "3 of 10 payments today". */
export function currentPeriodPhrase(seconds: number): string {
  if (seconds === 86400) return "today";
  if (seconds === 3600) return "this hour";
  if (seconds % 86400 === 0) return `this ${seconds / 86400}-day period`;
  return `this ${formatDuration(seconds)} period`;
}

/** "per day", "per hour", "per 7 days": for "at most 10 attempts per day" and "Budget per day". */
export function perPeriodPhrase(seconds: number): string {
  if (seconds === 86400) return "per day";
  if (seconds === 3600) return "per hour";
  return `per ${periodLabel(seconds)}`;
}

/** Milliseconds -> "4.2 s" / "850 ms". */
export function formatMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
}

/** Unix seconds -> "17 Dec 2026, 14:05 UTC". Every page shows times in UTC, labelled (`zone: false` drops the label,
 *  for table cells under a "(UTC)" heading). */
export function formatDate(unixSeconds: number, opts: { zone?: boolean } = {}): string {
  const s = new Date(unixSeconds * 1000).toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "UTC",
  });
  return opts.zone === false ? s : `${s} UTC`;
}

/** "in 3h 10m" / "2m ago". */
export function relativeTime(unixSeconds: number, nowSeconds = Math.floor(Date.now() / 1000)): string {
  const d = unixSeconds - nowSeconds;
  if (Math.abs(d) < 5) return "now";
  return d > 0 ? `in ${formatDuration(d)}` : `${formatDuration(-d)} ago`;
}

/** Plain-language messages for every custom error the app can decode (Stipend, StipendRFQ, and faucet ABIs). */
export const CONTRACT_ERRORS: Readonly<Record<string, string>> = {
  ...RFQ_CONTRACT_ERRORS,
  ZeroAddress: "An address is missing (the zero address cannot be used here).",
  UnknownAllowance: "There is no allowance with this id.",
  NotOwner: "Only the wallet that created this allowance can change it.",
  NotAgent: "This key is not the allowance's agent.",
  InvalidAgent: "The agent must be another address than your wallet and the Stipend contract.",
  InvalidPeriodLength: "The period length must be above zero.",
  InvalidExpiry: "The expiry is already in the past. Choose a later expiry and try again.",
  InvalidMaxPayments: "Max payments per period must be at least 1.",
  AllowanceRevoked: "The owner revoked this allowance.",
  AllowancePaused: "The owner paused this allowance.",
  AllowanceNotPaused: "This allowance is not paused.",
  TripwireNotEnabled: "The tripwire is off for this allowance. Turn it on first.",
  AllowanceExpired: "This allowance has expired.",
  InvalidMerchant: "That merchant address cannot be used (the zero address or the Stipend contract).",
  MerchantNotAllowed: "This merchant is not on the allowance's allowlist.",
  InvoiceAlreadyUsed: "This invoice was already used for a payment attempt from this allowance (each invoice works once).",
  PaymentLimitReached: "The allowance's public payment limit for this period is reached (maxPaymentsPerPeriod).",
  LengthMismatch: "The lists sent to the contract have different lengths.",
  InvalidViewer: "That address cannot be a viewer: it is your wallet, the agent, the Stipend contract or the token.",
  ViewerAlreadyAdded: "That address is already a viewer of this allowance.",
  ViewerNotFound: "That address is not a viewer of this allowance.",
  TooManyViewers: "This allowance already has the maximum of 3 viewers.",
  GasForwardFailed: "The tBNB for the agent's gas could not be sent to the agent address.",
  Reentrancy: "The contract refused a nested call.",
  HandleAlreadyHeld: "The encrypted input reuses a ciphertext handle the contract already holds. Encrypt it again and retry.",
  UntrustedTransferred: "The token did not return a fresh receipt for this payment.",
  // Also in the Stipend ABI (from the FHEVM library):
  SenderNotAllowedToUseHandle: "This wallet is not allowed to use that encrypted value.",
  ZamaProtocolUnsupported: "The encryption protocol is not available on this network.",
  // Test-funds faucet:
  TooSoon: "Test funds were already claimed in the last 24 hours. Try again later.",
  InvalidAmount: "The faucet amount is invalid.",
  ApproveFailed: "The faucet could not approve the test token for wrapping.",
  UnderlyingMismatch: "The faucet's test token does not match the encrypted token.",
};

/** The friendly message for a contract error name, or a generic one naming the error. */
export function contractErrorMessage(errorName: string): string {
  return Object.hasOwn(CONTRACT_ERRORS, errorName) ? CONTRACT_ERRORS[errorName]! : `The contract refused: ${errorName}.`;
}

/** A short, user-facing message for an error, without stack traces or amounts. */
export function errorMessage(e: unknown): string {
  if (!e) return "Unknown error";
  const err = e as { shortMessage?: string; message?: string; name?: string; code?: unknown; errorName?: string };
  if (err.code === 4001 || /user (rejected|denied)/i.test(err.message ?? "")) return "Request rejected in the wallet.";
  if (err.errorName) return contractErrorMessage(err.errorName);
  const msg = err.shortMessage ?? err.message ?? String(e);
  return msg.split("\n")[0]!.slice(0, 240);
}
