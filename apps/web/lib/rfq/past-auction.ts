/**
 * Guest auction #32, the one in the demo video: read by role on /try while the visitor has no result of their own yet.
 * The permissions are read live from the chain, as for any auction; only the amounts are recorded here. They were disclosed
 * afterwards: the guest's by us (it was our own bid), the suppliers' by this site (docs/v4/EVIDENCE-AND-BENCHMARKS.md).
 */
import type { Hex } from "viem";
import type { RoleSeller } from "./role-view";

export const PAST_AUCTION: { readonly rfqId: string; readonly settleTx: Hex; readonly sellers: readonly RoleSeller[] } = {
  rfqId: "32",
  settleTx: "0x582fd06542963908e1f4868fd5a22237cb9de6ab273e82e983f4672a9881d1ab",
  sellers: [
    { address: "0x6c2f888D0c6E8191D0EecA1f96bFD9d50dE5D401", name: "Guest", you: false, price: 1_250_000n, payout: 1_250_000n },
    { address: "0x21789dc925Fb23f42998aBA55848F1a9B8b064f3", name: "AlphaFlow", you: false, price: 1_520_000n, payout: 0n },
    { address: "0x6bEfDc670E25466205104d1a6397370C9241e090", name: "Meridian", you: false, price: 1_370_000n, payout: 0n },
  ],
};
