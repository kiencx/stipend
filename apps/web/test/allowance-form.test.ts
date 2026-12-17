import { describe, expect, it } from "vitest";
import { validateAllowanceForm } from "@/lib/allowance-form";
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

  it("warns (without blocking) about weak settings", () => {
    const r = validateAllowanceForm({ ...base, perTxCap: "20", maxPayments: "100" }, { ...ctx, operatorUntil: NOW + 86400 });
    expect(r.ok).toBe(true);
    expect(r.warnings).toHaveLength(3);
  });

  it("treats empty gas as none", () => {
    const r = validateAllowanceForm({ ...base, gasForAgent: "" }, ctx);
    expect(r.ok && r.params.gasForAgent).toBe(0n);
  });
});
