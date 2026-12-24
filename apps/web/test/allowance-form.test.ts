import { describe, expect, it } from "vitest";
import { MIN_EXPIRY_SECONDS, validateAllowanceForm } from "@/lib/allowance-form";
import type { AllowanceFormInput } from "@/lib/allowance-form";

const OWNER = "0x358aC78450594066376737E1bad32a22e772aB5B" as const;
const AGENT = "0x2443eC1e086c674Ef28AA891a0e3a0Af5DB57b79";
const STIPEND = "0xCB6695B2083ac9A6be7Deac0e5F04c3be2987A30" as const;
const NOW = 1_800_000_000;
const base: AllowanceFormInput = { agent: AGENT, perTxCap: "5", periodCap: "12", periodSeconds: 86400, expiresInDays: "2", maxPayments: "10", gasForAgent: "0.002" };
const ctx = { owner: OWNER, forbidden: [STIPEND], nowSeconds: NOW, operatorUntil: undefined };

describe("validateAllowanceForm", () => {
  it("accepts the console defaults and converts units", () => {
    const r = validateAllowanceForm(base, ctx);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.params).toEqual({
      agent: AGENT,
      perTxCap: 5_000_000n,
      periodCap: 12_000_000n,
      periodSeconds: 86400,
      expiresAt: NOW + 2 * 86400,
      maxPaymentsPerPeriod: 10,
      gasForAgent: 2_000_000_000_000_000n,
    });
    expect(r.warnings).toEqual([]);
  });

  it("rejects the owner, the zero address, contracts and malformed agents", () => {
    for (const agent of [OWNER, "0x0000000000000000000000000000000000000000", STIPEND, "0x123", ""]) {
      const r = validateAllowanceForm({ ...base, agent }, ctx);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.errors.agent).toBeTruthy();
    }
  });

  it("rejects bad amounts, counts, expiry and gas", () => {
    const bad = (patch: Partial<AllowanceFormInput>, field: keyof AllowanceFormInput) => {
      const r = validateAllowanceForm({ ...base, ...patch }, ctx);
      expect(r.ok, JSON.stringify(patch)).toBe(false);
      if (!r.ok) expect(r.errors[field], JSON.stringify(patch)).toBeTruthy();
    };
    bad({ perTxCap: "0" }, "perTxCap");
    bad({ periodCap: "abc" }, "periodCap");
    bad({ maxPayments: "0" }, "maxPayments");
    bad({ maxPayments: "65536" }, "maxPayments");
    bad({ maxPayments: "2.5" }, "maxPayments");
    bad({ expiresInDays: "0" }, "expiresInDays");
    bad({ expiresInDays: "400" }, "expiresInDays");
    bad({ gasForAgent: "1" }, "gasForAgent");
    bad({ gasForAgent: "-1" }, "gasForAgent");
    bad({ periodSeconds: 0 }, "periodSeconds");
  });

  it("rejects exponent notation everywhere, like the caps", () => {
    const err = (patch: Partial<AllowanceFormInput>, field: keyof AllowanceFormInput) => {
      const r = validateAllowanceForm({ ...base, ...patch }, ctx);
      return r.ok ? undefined : r.errors[field];
    };
    expect(err({ perTxCap: "1e3" }, "perTxCap")).toBeTruthy();
    expect(err({ expiresInDays: "1e1" }, "expiresInDays")).toBe("A number of days, e.g. 2 or 0.5.");
    expect(err({ expiresInDays: "0x2" }, "expiresInDays")).toBeTruthy();
    expect(err({ maxPayments: "1e1" }, "maxPayments")).toBeTruthy();
    expect(err({ maxPayments: "0x10" }, "maxPayments")).toBeTruthy();
    expect(err({ maxPayments: " 12 " }, "maxPayments")).toBeUndefined();
    expect(err({ expiresInDays: ".5" }, "expiresInDays")).toBeUndefined();
  });

  it("says an amount above the uint64 range is too large, not malformed", () => {
    const r = validateAllowanceForm({ ...base, perTxCap: "18446744073709.551616", periodCap: "1e3" }, ctx);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.perTxCap).toMatch(/^Too large/);
    expect(r.errors.periodCap).toBe("A positive amount, up to 6 decimals.");
  });

  it("requires an expiry of at least 5 minutes", () => {
    const at = (expiresInDays: string) => validateAllowanceForm({ ...base, expiresInDays }, ctx);
    const tooSoon = at("0.003"); // 259 s
    expect(tooSoon.ok).toBe(false);
    if (!tooSoon.ok) expect(tooSoon.errors.expiresInDays).toBe("From 5 minutes (0.0035 days) to 365 days.");
    const ok = at("0.0035");
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.params.expiresAt - NOW).toBeGreaterThanOrEqual(MIN_EXPIRY_SECONDS);
    expect(at("365").ok).toBe(true);
    expect(at("365.5").ok).toBe(false);
  });

  it("warns (without blocking) about weak settings", () => {
    const r = validateAllowanceForm({ ...base, perTxCap: "20", maxPayments: "100" }, { ...ctx, operatorUntil: NOW + 86400 });
    expect(r.ok).toBe(true);
    expect(r.warnings).toHaveLength(3);
  });

  it("treats empty gas as none", () => {
    const r = validateAllowanceForm({ ...base, gasForAgent: "" }, ctx);
    expect(r.ok && r.params.gasForAgent).toBe(0n);
  });

  it("accepts decimal commas in the caps, days and gas", () => {
    const dot = validateAllowanceForm({ ...base, perTxCap: "1.5", periodCap: "12.25", expiresInDays: "0.5", gasForAgent: "0.002" }, ctx);
    const comma = validateAllowanceForm({ ...base, perTxCap: "1,5", periodCap: "12,25", expiresInDays: "0,5", gasForAgent: "0,002" }, ctx);
    expect(dot.ok).toBe(true);
    expect(comma).toEqual(dot);
    const thousands = validateAllowanceForm({ ...base, expiresInDays: "1,000", gasForAgent: "1,000" }, ctx);
    expect(!thousands.ok && Object.keys(thousands.errors).sort()).toEqual(["expiresInDays", "gasForAgent"]);
  });
});
