"use client";
import { txUrl } from "@/lib/config";
import { PAST_AUCTION } from "@/lib/rfq/past-auction";
import { ExternalLink } from "../ui";
import { RoleView } from "./role-view";

/** A finished auction by role, for a visitor whose own one has no result yet. `waiting`: it is under way. */
export function PastAuction({ waiting = false }: { waiting?: boolean }) {
  return (
    <div data-testid="past-auction">
      <RoleView
        rfqId={PAST_AUCTION.rfqId}
        sellers={PAST_AUCTION.sellers}
        title={waiting ? "While you wait: a finished auction" : "See a finished auction as each side"}
        intro={
          <>
            <ExternalLink href={txUrl(PAST_AUCTION.settleTx)}>Auction #{PAST_AUCTION.rfqId}</ExternalLink>, from our demo video, read by different wallets.{" "}
            {waiting ? "You see yours the same way once it settles." : "After your bid you see your own auction this way."}
          </>
        }
        amounts="the amounts shown for them were disclosed after that auction."
      />
    </div>
  );
}
