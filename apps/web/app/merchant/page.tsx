import type { Metadata } from "next";
import { after } from "next/server";
import { MerchantView } from "@/components/merchant/merchant-view";
import { Eyebrow } from "@/components/ui";
import { getLedgerForPage } from "@/lib/server/ledger";
import type { Ledger } from "@/lib/server-types";

export const metadata: Metadata = { title: "Merchant view" };
/** A decryption still running after the render finishes in the background (`after`), bounded at 45 s. */
export const maxDuration = 60;

/** How long the render waits for the ledger. Usually well under a second (seed, caches, one live chunk); past this the
 *  page renders without it and fetches it from /api/merchant/ledger, as before. */
const RENDER_WAIT_MS = 1_500;

/** The ledger rendered into the page's HTML, so the receipts are there on the first paint (no second request and no
 *  second cold start). Undefined when it is not ready in time or not available; the client then fetches it. */
async function initialLedger(): Promise<Ledger | undefined> {
  try {
    const build = getLedgerForPage();
    after(() => build.then((r) => r.background).catch(() => undefined));
    const t0 = performance.now();
    const r = await Promise.race([build, new Promise<undefined>((resolve) => setTimeout(resolve, RENDER_WAIT_MS))]);
    // Timing only (no amounts): how long the render waited, and the instance's age (start-up time on a cold start).
    console.info(`GET /merchant ledger ${r ? "rendered" : "deferred"} after ${Math.round(performance.now() - t0)} ms (instance up ${Math.round(process.uptime() * 1000)} ms)`);
    return r?.ledger;
  } catch {
    return undefined; // e.g. merchant not configured: the client shows the API's answer
  }
}

export default async function MerchantPage() {
  const initial = await initialLedger();
  return (
    <div className="mx-auto max-w-6xl px-4 py-10 sm:px-6">
      <Eyebrow>Demo merchant · x402-style API</Eyebrow>
      <h1 className="mt-2 font-display text-4xl font-medium tracking-tight">The seller sees what it was paid, not your budget.</h1>
      <p className="mt-3 max-w-2xl text-[15px] text-ink-2">
        The demo merchant sells two data endpoints for encrypted Stipend payments. It can decrypt each amount it received, so it knows whether to
        deliver, but it cannot decrypt the buyer&apos;s caps, budget or spending elsewhere. Like any seller it could still probe the caps by
        raising its quotes until payments come back as 0, which is why allowances limit the number of payments per period.
      </p>
      <div className="mt-8">
        <MerchantView initial={initial} />
      </div>
    </div>
  );
}
