import type { Metadata, Viewport } from "next";
import { Fraunces, IBM_Plex_Mono, IBM_Plex_Sans } from "next/font/google";
import { headers } from "next/headers";
import type { ReactNode } from "react";
import { SiteFooter } from "@/components/site-footer";
import { SiteHeader } from "@/components/site-header";
import { SITE_URL } from "@/lib/config";
import { Providers } from "./providers";
import "./globals.css";

const fraunces = Fraunces({ subsets: ["latin"], variable: "--font-fraunces", axes: ["opsz", "SOFT"], display: "swap" });
const plexSans = IBM_Plex_Sans({ subsets: ["latin"], weight: ["400", "500", "600"], variable: "--font-plex-sans", display: "swap" });
const plexMono = IBM_Plex_Mono({ subsets: ["latin"], weight: ["400", "500", "600"], variable: "--font-plex-mono", display: "swap" });

const DESCRIPTION =
  "Give an AI agent a spending allowance whose caps and spending stay encrypted on-chain. Enforced with Zama FHE on BNB Smart Chain testnet.";

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  title: { default: "Stipend: encrypted allowances for AI agents", template: "%s · Stipend" },
  description: DESCRIPTION,
  openGraph: { type: "website", siteName: "Stipend", title: "Stipend: encrypted allowances for AI agents", description: DESCRIPTION, url: "/" },
  twitter: { card: "summary_large_image", title: "Stipend: encrypted allowances for AI agents", description: DESCRIPTION },
};

export const viewport: Viewport = { themeColor: "#f4f1ea", width: "device-width", initialScale: 1 };

export default async function RootLayout({ children }: { children: ReactNode }) {
  // Reading request headers renders every page per request, so Next.js can put the CSP nonce (set by proxy.ts) on its
  // scripts.
  await headers();
  return (
    <html lang="en" className={`${fraunces.variable} ${plexSans.variable} ${plexMono.variable}`}>
      <body>
        <a href="#main" className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-50 focus:rounded-md focus:bg-ink focus:px-3 focus:py-2 focus:text-paper">
          Skip to content
        </a>
        <Providers>
          <SiteHeader />
          <main id="main">{children}</main>
          <SiteFooter />
        </Providers>
      </body>
    </html>
  );
}
