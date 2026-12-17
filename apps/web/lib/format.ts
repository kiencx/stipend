// Formatting and parsing helpers. Pure functions (unit tested in test/format.test.ts).
import { formatUnits, parseUnits } from "viem";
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

/** Parses a user-typed token amount. Returns undefined when it is not a positive amount with at most 6 decimals that
 *  fits a uint64. */
export function parseTokenInput(input: string): bigint | undefined {
  const t = input.trim().replace(/,/g, "");
  if (!/^\d+(\.\d{1,6})?$/.test(t)) return undefined;
  const v = parseUnits(t, TOKEN_DECIMALS);
  if (v <= 0n || v > 0xffff_ffff_ffff_ffffn) return undefined;
  return v;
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

/** A short, user-facing message for an error, without stack traces or amounts. */
export function errorMessage(e: unknown): string {
  if (!e) return "Unknown error";
  const err = e as { shortMessage?: string; message?: string; name?: string; code?: unknown; errorName?: string };
  if (err.code === 4001 || /user (rejected|denied)/i.test(err.message ?? "")) return "Request rejected in the wallet.";
  if (err.errorName) return `The contract refused: ${err.errorName}.`;
  const msg = err.shortMessage ?? err.message ?? String(e);
  return msg.split("\n")[0]!.slice(0, 240);
}
