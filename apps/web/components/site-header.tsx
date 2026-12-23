"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ConnectButton } from "./connect-button";
import { FheStatusPill } from "./fhe-status";
import { Logo } from "./logo";
import { cx } from "./ui";

const NAV = [
  { href: "/try", label: "Bid live" },
  { href: "/procurement", label: "Procurement" },
  { href: "/leak-lab", label: "Leak Lab" },
  { href: "/docs", label: "Docs" },
];

/** The allowance on its own, with the visitor's wallet. Linked from the home page and the footer; these pages link to each other. */
const WALLET_PAGES = [
  { href: "/app", label: "Owner console" },
  { href: "/app/agent", label: "Demo agent" },
  { href: "/merchant", label: "Merchant" },
];

export function SiteHeader() {
  const path = usePathname();
  const active = (href: string) => (href === "/app" ? path === "/app" : path.startsWith(href));
  return (
    <>
      <header className="sticky top-0 z-20 border-b border-line/80 bg-paper/85 backdrop-blur supports-[backdrop-filter]:bg-paper/70">
        <div className="mx-auto flex h-16 max-w-6xl items-center gap-4 px-4 sm:px-6">
          <Link href="/" className="rounded-md" aria-label="Stipend home">
            <Logo />
          </Link>
          <nav aria-label="Main" className="ml-2 hidden items-center gap-0.5 lg:flex">
            {NAV.map((n) => (
              <Link
                key={n.href}
                href={n.href}
                aria-current={active(n.href) ? "page" : undefined}
                className={cx("whitespace-nowrap rounded-full px-2.5 py-1.5 text-[13px]", active(n.href) ? "bg-ink text-paper" : "text-ink-2 hover:bg-paper-2 hover:text-ink")}
              >
                {n.label}
              </Link>
            ))}
          </nav>
          <div className="ml-auto flex min-w-0 items-center gap-2 sm:gap-3">
            <FheStatusPill />
            {/* The public demos need no wallet, and every page that does asks for one itself: never suggest installing one here.
                Guests bid with a throwaway wallet, so /try has no connect button at all. */}
            {path !== "/try" && <ConnectButton align="right" suggestInstall={false} />}
          </div>
        </div>
        {/* Compact mobile nav scrolls smoothly sideways on narrow phones without overflowing the page. */}
        <nav aria-label="Main (compact)" className="flex justify-between gap-0.5 overflow-x-auto border-t border-line/60 px-2 py-2 sm:justify-start sm:gap-1 sm:px-3 lg:hidden">
          {NAV.map((n) => (
            <Link
              key={n.href}
              href={n.href}
              aria-current={active(n.href) ? "page" : undefined}
              className={cx("shrink-0 rounded-full px-1.5 py-1 text-[12px] text-ink-2 sm:px-3 sm:text-[13px]", active(n.href) ? "bg-ink text-paper" : "bg-paper-2")}
            >
              {n.label}
            </Link>
          ))}
        </nav>
      </header>
      {WALLET_PAGES.some((n) => active(n.href)) && (
        <nav aria-label="With your wallet" className="border-b border-line/60">
          <div className="mx-auto flex max-w-6xl items-center gap-4 overflow-x-auto px-4 text-[13px] sm:gap-6 sm:px-6">
            {WALLET_PAGES.map((n) => (
              <Link
                key={n.href}
                href={n.href}
                aria-current={active(n.href) ? "page" : undefined}
                className={cx("shrink-0 border-b-2 py-2.5", active(n.href) ? "border-seal font-medium text-ink" : "border-transparent text-ink-2 hover:text-ink")}
              >
                {n.label}
              </Link>
            ))}
          </div>
        </nav>
      )}
    </>
  );
}
