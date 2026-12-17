import { cx } from "./ui";

/** Wordmark: a wax seal over a ledger line. */
export function Logo({ className }: { className?: string }) {
  return (
    <span className={cx("inline-flex items-center gap-2", className)}>
      <svg viewBox="0 0 32 32" className="size-7" aria-hidden>
        <rect x="3" y="20" width="26" height="2" rx="1" fill="#15171c" />
        <circle cx="16" cy="14" r="9.5" fill="#a8231b" />
        <circle cx="16" cy="14" r="6.6" fill="none" stroke="#f4f1ea" strokeOpacity="0.55" strokeWidth="1" />
        <path d="M13 14.2v-1.4a3 3 0 0 1 6 0v1.4" stroke="#f4f1ea" strokeWidth="1.5" fill="none" />
        <rect x="12" y="14" width="8" height="5.2" rx="1.1" fill="#f4f1ea" />
      </svg>
      <span className="font-display text-[22px] font-semibold tracking-tight text-ink">Stipend</span>
    </span>
  );
}
