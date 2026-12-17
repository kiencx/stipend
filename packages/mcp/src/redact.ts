// Output hygiene: nothing a tool returns may contain the agent key or an invoice secret. Secrets are removed
// structurally (any `secret` field, any X-PAYMENT header) and, as a last line, by value: every secret this process has
// seen is replaced in the final text.
export const REDACTED = "[redacted]";

export class SecretRegistry {
  readonly #values = new Set<string>();

  add(value: string | undefined): void {
    if (!value) return;
    const v = value.toLowerCase().replace(/^0x/, "");
    if (v.length >= 32) this.#values.add(v);
  }

  /** Replaces every known secret (with or without 0x, any case) in `text`. */
  scrub(text: string): string {
    let out = text;
    for (const v of this.#values) {
      out = out.replace(new RegExp(`(0x)?${v}`, "gi"), REDACTED);
    }
    return out;
  }
}

const SECRET_KEYS = /^(secret|privatekey|private_key|x-payment)$/i;

/** A deep copy without secret-bearing fields. */
export function stripSecrets(value: unknown, depth = 0): unknown {
  if (depth > 20 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((v) => stripSecrets(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_KEYS.test(k)) continue;
    out[k] = stripSecrets(v, depth + 1);
  }
  return out;
}

/** JSON for tool output: bigints as strings, secrets stripped and scrubbed. */
export function safeJson(value: unknown, secrets: SecretRegistry): string {
  const text = JSON.stringify(stripSecrets(value), (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v), 2);
  return secrets.scrub(text);
}
