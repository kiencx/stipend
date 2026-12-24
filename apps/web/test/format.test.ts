import { describe, expect, it } from "vitest";
import { confidentialTokenAbi, stipendAbi, stipendFaucetAbi } from "@stipend-protocol/sdk";
import { CONTRACT_ERRORS, contractErrorMessage, currentPeriodPhrase, errorMessage, formatBnb, formatDate, formatDuration, formatMs, formatToken, parseTokenInput, perPeriodPhrase, periodLabel, relativeTime, shortHex, tokenInputError } from "@/lib/format";

describe("format", () => {
  it("formats token amounts with 2 to 6 decimals and grouping", () => {
    expect(formatToken(1_500_000n)).toBe("1.50");
    expect(formatToken(0n)).toBe("0.00");
    expect(formatToken(12_345_678_901n)).toBe("12,345.678901");
    expect(formatToken(10_000n)).toBe("0.01");
    expect(formatToken(1_234_500n)).toBe("1.2345");
  });

  it("parses user amounts strictly", () => {
    expect(parseTokenInput("5")).toBe(5_000_000n);
    expect(parseTokenInput(" 1.5 ")).toBe(1_500_000n);
    expect(parseTokenInput("1,000.25")).toBeUndefined();
    expect(parseTokenInput("0")).toBeUndefined();
    expect(parseTokenInput("-1")).toBeUndefined();
    expect(parseTokenInput("1.1234567")).toBeUndefined();
    expect(parseTokenInput("1e3")).toBeUndefined();
    expect(parseTokenInput("")).toBeUndefined();
    expect(parseTokenInput("18446744073709.551615")).toBe(0xffff_ffff_ffff_ffffn);
    expect(parseTokenInput("18446744073709.551616")).toBeUndefined();
  });

  it("says why an amount is refused: format, zero or too large", () => {
    expect(tokenInputError("5")).toBeUndefined();
    expect(tokenInputError("18446744073709.551615")).toBeUndefined();
    expect(tokenInputError("18446744073709.551616")).toBe("Too large: at most 18,446,744,073,709.551615.");
    expect(tokenInputError("99999999999999999999")).toMatch(/^Too large/);
    for (const bad of ["0", "abc", "1e3", "-1", "1.1234567", ""]) expect(tokenInputError(bad), bad).toBe("A positive amount, up to 6 decimals.");
  });

  it("reads a decimal comma, as typed on phone keypads without a dot key", () => {
    expect(parseTokenInput("1,10")).toBe(1_100_000n);
    expect(parseTokenInput("0,5")).toBe(500_000n);
    expect(parseTokenInput("0,125")).toBe(125_000n);
    expect(parseTokenInput("1,2345")).toBe(1_234_500n);
    expect(tokenInputError("1,10")).toBeUndefined();
    expect(parseTokenInput("0.5")).toBe(500_000n);
  });

  it("refuses a comma that may separate thousands instead of guessing", () => {
    for (const bad of ["1,000", "999,999", "1,000.25", "1.000,25", "1,000,000", "1,2,3"]) {
      expect(parseTokenInput(bad), bad).toBeUndefined();
      expect(tokenInputError(bad), bad).toBe("Write thousands without a separator, e.g. 1000. Decimals: 1.5 or 1,5.");
    }
    for (const bad of ["5,", ",", ",5", "1,1234567", "-1,5"]) expect(parseTokenInput(bad), bad).toBeUndefined();
  });

  it("formats durations, ms and relative times", () => {
    expect(formatDuration(59)).toBe("59s");
    expect(formatDuration(3720)).toBe("1h 2m");
    expect(formatDuration(90061)).toBe("1d 1h");
    expect(formatDuration(0)).toBe("0s");
    expect(formatMs(850)).toBe("850 ms");
    expect(formatMs(4210)).toBe("4.2 s");
    expect(formatMs(74_008)).toBe("74 s");
    expect(relativeTime(1000 + 3600, 1000)).toBe("in 1h");
    expect(relativeTime(1000 - 120, 1000)).toBe("2m ago");
    expect(relativeTime(1002, 1000)).toBe("now");
    expect(periodLabel(86400)).toBe("1 day");
    expect(periodLabel(5400)).toBe("1h 30m");
    expect(currentPeriodPhrase(86400)).toBe("today");
    expect(currentPeriodPhrase(3600)).toBe("this hour");
    expect(currentPeriodPhrase(7 * 86400)).toBe("this 7-day period");
    expect(currentPeriodPhrase(5400)).toBe("this 1h 30m period");
    expect(perPeriodPhrase(86400)).toBe("per day");
    expect(perPeriodPhrase(3600)).toBe("per hour");
    expect(perPeriodPhrase(30 * 86400)).toBe("per 30 days");
  });

  it("shows dates in UTC, labelled", () => {
    expect(formatDate(1_797_516_300)).toBe("17 Dec 2026, 14:05 UTC");
    expect(formatDate(1_797_516_300, { zone: false })).toBe("17 Dec 2026, 14:05");
  });

  it("formats tBNB and hex", () => {
    expect(formatBnb(2_000_000_000_000_000n)).toBe("0.002");
    expect(formatBnb(0n)).toBe("0");
    expect(formatBnb(1n)).toBe("<0.0001");
    expect(shortHex("0x21789dc925Fb23f42998aBA55848F1a9B8b064f3")).toBe("0x2178…64f3");
  });

  it("turns errors into short messages without stacks", () => {
    expect(errorMessage({ code: 4001, message: "User rejected the request." })).toBe("Request rejected in the wallet.");
    expect(errorMessage({ errorName: "PaymentLimitReached", message: "x" })).toBe(CONTRACT_ERRORS.PaymentLimitReached);
    expect(errorMessage({ errorName: "InvalidViewer", message: "x" })).toMatch(/cannot be a viewer/);
    expect(errorMessage({ errorName: "InvalidExpiry", message: "x" })).toMatch(/expiry is already in the past/);
    expect(errorMessage({ errorName: "SomethingNew", message: "x" })).toBe("The contract refused: SomethingNew.");
    expect(contractErrorMessage("toString")).toBe("The contract refused: toString.");
    expect(errorMessage(new Error("first line\nsecond line"))).toBe("first line");
  });

  it("has plain-language copy for every error the app decodes (the ABIs the SDK decodes reverts with)", () => {
    const abis = [stipendAbi, stipendFaucetAbi, confidentialTokenAbi] as readonly (readonly { type: string; name?: string }[])[];
    const names = [...new Set(abis.flatMap((a) => a.filter((x) => x.type === "error").map((x) => x.name!)))];
    expect(names.length).toBeGreaterThan(25);
    for (const n of names) expect(CONTRACT_ERRORS[n], n).toBeTruthy();
  });
});
