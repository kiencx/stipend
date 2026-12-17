// Derived, public status of an allowance. Pure (unit tested).
export interface AllowancePublic {
  readonly periodStart: number;
  readonly expiry: number;
  readonly periodLength: number;
  readonly maxPaymentsPerPeriod: number;
  readonly paymentsInPeriod: number;
  readonly paused: boolean;
  readonly revoked: boolean;
  readonly periodElapsed: boolean;
}

export type StatusKey = "active" | "paused" | "revoked" | "expired";

export function allowanceStatus(a: AllowancePublic, nowSeconds: number): { key: StatusKey; label: string } {
  if (a.revoked) return { key: "revoked", label: "Revoked" };
  if (nowSeconds >= a.expiry) return { key: "expired", label: "Expired" };
  if (a.paused) return { key: "paused", label: "Paused" };
  return { key: "active", label: "Active" };
}

/** Payments used in the CURRENT period and when it ends. After a period ends on chain nothing is written until the next
 *  payment, so the stored counter describes the last period: report 0 and the aligned current period instead. */
export function currentPeriod(a: AllowancePublic, nowSeconds: number): { used: number; endsAt: number } {
  if (a.periodLength <= 0) return { used: a.paymentsInPeriod, endsAt: a.expiry };
  let start = a.periodStart;
  let used = a.paymentsInPeriod;
  if (nowSeconds >= start + a.periodLength) {
    const elapsed = Math.floor((nowSeconds - start) / a.periodLength);
    start += elapsed * a.periodLength;
    used = 0;
  }
  return { used, endsAt: Math.min(start + a.periodLength, a.expiry) };
}
