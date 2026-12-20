// Small UI primitives. Server-compatible (no hooks) unless noted.
import type { ButtonHTMLAttributes, ComponentProps, ReactNode } from "react";
import { addressUrl, txUrl } from "@/lib/config";
import { shortHex } from "@/lib/format";

export function cx(...c: (string | false | null | undefined)[]): string {
  return c.filter(Boolean).join(" ");
}

type Variant = "ink" | "seal" | "outline" | "ghost" | "quiet";
const VARIANTS: Record<Variant, string> = {
  // Disabled: a solid muted surface with dark text (8.7:1), not a faded colour with white text.
  ink: "bg-ink text-paper hover:bg-ink-2 disabled:border disabled:border-line-2 disabled:bg-paper-2 disabled:text-ink-2",
  seal: "bg-seal text-white hover:bg-seal-2 disabled:border disabled:border-line-2 disabled:bg-paper-2 disabled:text-ink-2",
  outline: "border border-line-2 bg-card text-ink hover:border-ink disabled:text-muted",
  ghost: "text-ink hover:bg-paper-2 disabled:text-muted",
  quiet: "text-seal-ink underline decoration-seal/40 underline-offset-4 hover:decoration-seal disabled:text-muted",
};

export function Button({
  variant = "ink",
  size = "md",
  className,
  busy,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: "sm" | "md" | "lg"; busy?: boolean }) {
  const sizes = { sm: "h-8 px-3 text-[13px]", md: "h-10 px-4 text-sm", lg: "h-12 px-6 text-[15px]" };
  return (
    <button
      type="button"
      {...rest}
      aria-busy={busy || undefined}
      className={cx(
        "inline-flex select-none items-center justify-center gap-2 rounded-full font-medium transition-colors disabled:cursor-not-allowed",
        variant !== "quiet" && sizes[size],
        VARIANTS[variant],
        className,
      )}
    >
      {busy && <Spinner className="size-3.5" />}
      {children}
    </button>
  );
}

export function Spinner({ className }: { className?: string }) {
  return (
    <svg className={cx("animate-spin", className ?? "size-4")} viewBox="0 0 24 24" fill="none" aria-hidden>
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.25" strokeWidth="3" />
      <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

export function Card({ className, children, ...rest }: ComponentProps<"section">) {
  return (
    <section {...rest} className={cx("rounded-[var(--radius-card)] border border-line bg-card shadow-[var(--shadow-card)]", className)}>
      {children}
    </section>
  );
}

type Tone = "neutral" | "seal" | "moss" | "brass" | "ink";
const TONES: Record<Tone, string> = {
  neutral: "border-line-2 bg-paper text-ink-2",
  seal: "border-seal/25 bg-seal-wash text-seal-ink",
  moss: "border-moss/25 bg-moss-wash text-moss",
  brass: "border-brass/25 bg-brass-wash text-brass",
  ink: "border-ink bg-ink text-paper",
};

export function Badge({
  tone = "neutral",
  children,
  className,
  ...rest
}: { tone?: Tone; children: ReactNode } & Omit<ComponentProps<"span">, "children">) {
  return (
    <span
      {...rest}
      className={cx("inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold uppercase tracking-[0.08em]", TONES[tone], className)}
    >
      {children}
    </span>
  );
}

export function Eyebrow({ children, className }: { children: ReactNode; className?: string }) {
  return <p className={cx("font-mono text-[11px] font-medium uppercase tracking-[0.18em] text-seal", className)}>{children}</p>;
}

export function ExternalLink({ href, children, className }: { href: string; children: ReactNode; className?: string }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className={cx("underline decoration-line-2 underline-offset-4 hover:decoration-ink", className)}>
      {children}
      <span aria-hidden className="ml-0.5 text-[0.8em]">↗</span>
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}

export function AddressLink({ address, label, full }: { address: string; label?: string; full?: boolean }) {
  return (
    <a
      href={addressUrl(address)}
      target="_blank"
      rel="noopener noreferrer"
      className="font-mono text-[0.92em] underline decoration-line-2 underline-offset-4 hover:decoration-ink"
      title={address}
    >
      {label ?? (full ? address : shortHex(address))}
      <span className="sr-only"> on BscScan (opens in a new tab)</span>
    </a>
  );
}

export function TxLink({ hash, label }: { hash: string; label?: string }) {
  return (
    <a
      href={txUrl(hash)}
      target="_blank"
      rel="noopener noreferrer"
      className="font-mono text-[0.92em] underline decoration-line-2 underline-offset-4 hover:decoration-ink"
      title={hash}
    >
      {label ?? shortHex(hash, 8, 6)}
      <span aria-hidden className="ml-0.5 text-[0.8em]">↗</span>
      <span className="sr-only"> on BscScan (opens in a new tab)</span>
    </a>
  );
}

export function Field({
  label,
  hint,
  error,
  htmlFor,
  children,
  className,
}: {
  label: string;
  hint?: ReactNode;
  error?: string | undefined;
  htmlFor: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <div className={cx("flex flex-col gap-1.5", className)}>
      <label htmlFor={htmlFor} className="text-[13px] font-medium text-ink-2">
        {label}
      </label>
      {children}
      {error ? (
        <p id={`${htmlFor}-error`} role="alert" className="text-[12px] text-seal-ink [overflow-wrap:anywhere]">
          {error}
        </p>
      ) : hint ? (
        <p id={`${htmlFor}-hint`} className="text-[12px] text-muted">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

export const inputClass =
  "h-10 w-full rounded-lg border border-line-2 bg-white px-3 text-sm text-ink placeholder:text-muted/70 focus:border-ink focus:outline-none focus-visible:outline-2 focus-visible:outline-seal aria-[invalid=true]:border-seal";

/** Lock-and-seal glyph used to mark encrypted values. */
export function SealGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 20 20" className={cx("shrink-0", className ?? "size-3.5")} aria-hidden>
      <path
        d="M10 1.8l1.6 1.2 2-.2.8 1.8 1.8.8-.2 2 1.2 1.6-1.2 1.6.2 2-1.8.8-.8 1.8-2-.2L10 18.2l-1.6-1.2-2 .2-.8-1.8-1.8-.8.2-2L2.8 10 4 8.4l-.2-2 1.8-.8.8-1.8 2 .2z"
        fill="currentColor"
      />
      <path d="M7.4 9.2V8a2.6 2.6 0 0 1 5.2 0v1.2" stroke="#fff" strokeWidth="1.3" fill="none" />
      <rect x="6.6" y="9.1" width="6.8" height="4.8" rx="1" fill="#fff" />
    </svg>
  );
}
