import Link from "next/link";
import { ADDRESSES, REPO_URL } from "@/lib/config";
import { AddressLink, ExternalLink } from "./ui";

export function SiteFooter() {
  return (
    <footer className="mt-10 border-t border-line">
      <div className="mx-auto grid max-w-6xl gap-8 px-4 py-10 text-sm text-muted sm:px-6 md:grid-cols-3">
        <div>
          <p className="font-display text-lg text-ink">Stipend</p>
          <p className="mt-1 max-w-xs">Sealed bids and encrypted budgets for AI agents. BNB Smart Chain testnet (chain 97) and the Zama Protocol.</p>
        </div>
        <div className="space-y-1">
          <p className="font-medium text-ink">Contracts</p>
          <p>
            Stipend <AddressLink address={ADDRESSES.stipend} />
          </p>
          <p>
            StipendRFQ <AddressLink address={ADDRESSES.rfq} />
          </p>
          <p>
            Faucet <AddressLink address={ADDRESSES.faucet} />
          </p>
          <p>
            cUSDCMock <AddressLink address={ADDRESSES.token} />
          </p>
        </div>
        <div className="space-y-1">
          <p className="font-medium text-ink">Project</p>
          <p>
            <Link href="/docs" className="underline decoration-line-2 underline-offset-4 hover:decoration-ink">
              Docs, threat model and limits
            </Link>
          </p>
          <p>
            <Link href="/app" className="underline decoration-line-2 underline-offset-4 hover:decoration-ink">
              Owner console
            </Link>
            , for your own wallet
          </p>
          <p>
            <ExternalLink href={REPO_URL}>Source on GitHub</ExternalLink>
          </p>
          <p>Testnet only. Not audited. Not financial software.</p>
        </div>
      </div>
    </footer>
  );
}
