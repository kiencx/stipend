// Content blocks shared by the landing page and the docs. Wording follows contracts/README.md ("Who can decrypt
// what", Threat model); keep them in sync.
import { ADDRESSES } from "@/lib/config";
import { AddressLink, SealGlyph, TxLink, cx } from "./ui";

type Cell = { kind: "yes" | "no" | "partial" | "public"; text: string };
const Y = (text = "Yes"): Cell => ({ kind: "yes", text });
const N = (text = "No"): Cell => ({ kind: "no", text });
const P = (text: string): Cell => ({ kind: "partial", text });
const PUB: Cell = { kind: "public", text: "Public" };

const ROWS: { data: string; cells: [Cell, Cell, Cell, Cell, Cell] }[] = [
  {
    data: "Per-payment cap, period budget",
    cells: [Y(), P("Cannot decrypt (enforced by the ACL). Can only infer by paying"), N(), Y("Yes: caps current when added, and every later cap"), N()],
  },
  {
    data: "Spent in period, lifetime spent",
    cells: [Y(), P("No ACL access, but not secret from it: it can sum its own receipts"), N("No (it knows its own receipts)"), Y("Yes, from when it was added"), N()],
  },
  {
    data: "One payment's amount",
    cells: [Y(), Y("Yes, its own payments"), Y("Yes, what it received"), Y("Yes, for payments made while it is a viewer"), N()],
  },
  { data: "Whether a payment succeeded", cells: [Y(), Y(), Y(), Y(), N("No*")] },
  { data: "Addresses, timing, payment count, invoice ids, handles", cells: [PUB, PUB, PUB, PUB, PUB] },
];

const ROLES = ["Owner", "Agent", "Merchant", "Viewer", "Outsider"];

const CELL_STYLE: Record<Cell["kind"], string> = {
  yes: "text-moss",
  no: "text-muted",
  partial: "text-brass",
  public: "text-ink-2",
};
const CELL_MARK: Record<Cell["kind"], string> = { yes: "●", no: "○", partial: "◐", public: "◌" };

export function WhoDecryptsTable({ compact }: { compact?: boolean }) {
  return (
    <div className="rounded-[var(--radius-card)] border border-line bg-card">
      <p className="flex items-center justify-between gap-2 border-b border-line px-4 py-2 text-[12px] text-muted lg:hidden" data-testid="scroll-cue">
        <span>The table is wider than the screen: scroll sideways for all five roles.</span>
        <span aria-hidden className="font-mono">→</span>
      </p>
      <div className="overflow-x-auto">
      <table className="w-full min-w-[720px] border-collapse text-left text-[13px]">
        <caption className="sr-only">Who can decrypt what in Stipend</caption>
        <thead>
          <tr className="border-b border-line bg-paper-2/60">
            <th scope="col" className="sticky left-0 z-[1] bg-paper-2 px-4 py-3 font-medium text-ink-2">
              Data
            </th>
            {ROLES.map((r) => (
              <th key={r} scope="col" className="px-3 py-3 font-medium text-ink-2">
                {r}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {ROWS.map((row) => (
            <tr key={row.data} className="border-b border-line/70 last:border-0 align-top">
              <th scope="row" className="sticky left-0 z-[1] max-w-40 bg-card px-4 py-3 font-medium text-ink shadow-[1px_0_0_var(--color-line)] sm:max-w-none">
                {row.data}
              </th>
              {row.cells.map((c, i) => (
                <td key={i} className={cx("px-3 py-3", CELL_STYLE[c.kind])}>
                  <span aria-hidden className="mr-1">
                    {CELL_MARK[c.kind]}
                  </span>
                  {compact && c.text.length > 40 ? `${c.text.split(".")[0]}.` : c.text}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      </div>
      <p className="border-t border-line px-4 py-2 text-[12px] text-muted">
        ● can decrypt &nbsp; ◐ partly, see note &nbsp; ○ cannot &nbsp; ◌ public to everyone. User decryption needs the account AND the decryption
        context (the contract) on the handle&apos;s ACL.
        <br />* The table is what the protocol enforces. Anyone who can decrypt a value can also publish it: a merchant can disclose the
        receipts it decrypted (amounts and paid/refused). This demo&apos;s merchant does exactly that on its public Merchant page.
      </p>
    </div>
  );
}

export function ContractList() {
  const items: [string, string, string][] = [
    ["Stipend (policy contract, v3)", ADDRESSES.stipend, "Non-upgradeable, no admin. Holds encrypted caps and spending; checks them with FHE."],
    ["StipendRFQ (sealed procurement, v4 reference)", ADDRESSES.rfq, "Owner-bound sealed-bid RFQ escrow over Stipend v3. Compares up to 3 encrypted quotes and pays the winner inside FHE."],
    ["StipendRFQ, guest market", ADDRESSES.guestRfq, "The same contract code with a demo buyer as owner: where visitors bid as a supplier."],
    ["StipendFaucet", ADDRESSES.faucet, "One transaction: mint USDCMock, wrap into your cUSDCMock balance. Once per 24 h."],
    ["cUSDCMock (ERC-7984, legacy)", ADDRESSES.token, "The confidential test token Stipend pays with. 6 decimals."],
    ["Zama ACL", ADDRESSES.acl, "Who may use or decrypt each ciphertext handle."],
    ["Zama KMS verifier", ADDRESSES.kmsVerifier, "Verifies decryption results signed by the KMS."],
  ];
  return (
    <ul className="divide-y divide-line rounded-[var(--radius-card)] border border-line bg-card">
      {items.map(([name, addr, note]) => (
        <li key={addr} className="px-4 py-3">
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
            <p className="text-sm font-medium text-ink">{name}</p>
            <span className="break-all text-[12px]">
              <AddressLink address={addr} full />
            </span>
          </div>
          <p className="mt-0.5 text-[12px] text-muted">{note}</p>
        </li>
      ))}
    </ul>
  );
}

/** RFQ #11 on chain 97 (22 Dec 2026): the real ciphertext handles anyone can read with `getEncryptedRfq(11)`. */
export const SEALED_RFQ = {
  rfqId: 11,
  settleTx: "0xad9f660ad4f56781bb75814a1ddda70cfae3bcb47353a053630e028350d78c18",
  bids: [
    ["AlphaFlow Research", "0xf98a1f80aa811d6c445396331190d6d8c570a743910000000000000000610500"],
    ["Meridian Onchain Desk", "0x68a473d64047ed2021ef915e48f6f2cfe1a28513b00000000000000000610500"],
    ["Keystone Liquidity Labs", "0x143cf0b37ff64ebe8d48a5df59ed323ef48e24e3760000000000000000610500"],
  ],
  payouts: [
    "0xdaf34dc4843766d54727973a8faf2f5062d39eb762ff00000000000000610500",
    "0xacc6a0211b9b6060098cdd16264d541cfdf429fe1fff00000000000000610500",
    "0xa79666cc3c165f7777443ff8e93ac3c30f886a6aa9ff00000000000000610500",
  ],
} as const;

function Sealed({ handle }: { handle: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md bg-ink px-2 py-1 font-mono text-[12px] text-night-text" title={handle}>
      <SealGlyph className="size-3.5 text-seal-2" />
      {`${handle.slice(0, 6)}…${handle.slice(38, 42)}`}
      <span className="sr-only"> (encrypted)</span>
    </span>
  );
}

/** The hero visual: a settled auction as everybody else sees it. Real data, not an illustration. */
export function AuctionSlip() {
  return (
    <div className="relative mx-auto w-full max-w-md">
      <div className="absolute -inset-3 -z-10 rotate-2 rounded-[18px] bg-ink/90" aria-hidden />
      <div className="relative overflow-hidden rounded-[16px] border border-line-2 bg-card p-6 shadow-[var(--shadow-lift)]">
        <p className="font-display text-2xl text-ink">What the chain shows</p>
        <p className="mt-1 text-[13px] text-muted">Auction #{SEALED_RFQ.rfqId} between our three demo suppliers, on BSC testnet</p>
        <table className="mt-5 w-full text-left text-[13px]">
          <thead className="text-muted">
            <tr>
              <th scope="col" className="pb-2 font-normal">Supplier</th>
              <th scope="col" className="pb-2 font-normal">Bid</th>
              <th scope="col" className="pb-2 font-normal">Paid</th>
            </tr>
          </thead>
          <tbody>
            {SEALED_RFQ.bids.map(([name, bid], i) => (
              <tr key={name} className="border-t border-line">
                <th scope="row" className="py-3 pr-2 font-medium text-ink">{name}</th>
                <td className="py-3 pr-2"><Sealed handle={bid} /></td>
                <td className="py-3"><Sealed handle={SEALED_RFQ.payouts[i]!} /></td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="border-t border-line pt-4 text-[13px] leading-relaxed text-ink-2">
          One of the three was paid; the other two received an encrypted zero. The chain does not say which.
          Our demo suppliers publish their bids afterwards.{" "}
          <TxLink hash={SEALED_RFQ.settleTx} label="See the settlement" />
        </p>
      </div>
    </div>
  );
}

const RFQ_ROLES = ["Owner", "AI agent", "Winning supplier", "Losing supplier", "Public"];
const RFQ_ROWS: { data: string; cells: [Cell, Cell, Cell, Cell, Cell] }[] = [
  { data: "Spending limits and amount spent", cells: [Y(), N(), N(), N(), N()] },
  { data: "Each supplier's bid", cells: [P("Only the winning price, as what it paid"), N(), Y("Its own"), Y("Its own"), N()] },
  { data: "Which supplier won", cells: [Y("Yes, after settlement"), P("Not on chain, but it sees who delivers"), Y("That it won"), Y("That it was paid 0"), N()] },
  { data: "A supplier's payout", cells: [P("The total paid"), N(), Y("Its own"), Y("Its own (zero)"), N()] },
  { data: "Addresses, timing, who was invited and who bid", cells: [PUB, PUB, PUB, PUB, PUB] },
];

/** Who can decrypt what in a sealed purchase. Follows docs/v4/ARCHITECTURE.md (ACL matrix); keep them in sync. */
export function SealedPurchaseTable() {
  return (
    <div className="overflow-hidden rounded-[var(--radius-card)] border border-line bg-card">
      <p className="flex items-center justify-between gap-2 border-b border-line px-4 py-2 text-[12px] text-muted lg:hidden">
        <span>Scroll sideways for all five roles.</span>
        <span aria-hidden className="font-mono">→</span>
      </p>
      <div className="overflow-x-auto" tabIndex={0} role="region" aria-label="Who can decrypt what, scrollable">
      <table className="w-full min-w-[720px] border-collapse text-left text-[13px]">
        <caption className="sr-only">Who can decrypt what in a sealed purchase</caption>
        <thead>
          <tr className="border-b border-line bg-paper-2/60">
            <th scope="col" className="px-4 py-3 font-medium text-ink-2">Data</th>
            {RFQ_ROLES.map((r) => (
              <th key={r} scope="col" className="px-3 py-3 font-medium text-ink-2">{r}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {RFQ_ROWS.map((row) => (
            <tr key={row.data} className="border-b border-line/70 align-top last:border-0">
              <th scope="row" className="px-4 py-3 font-medium text-ink">{row.data}</th>
              {row.cells.map((c, i) => (
                <td key={i} className={cx("px-3 py-3", CELL_STYLE[c.kind])}>
                  <span aria-hidden className="mr-1">{CELL_MARK[c.kind]}</span>
                  {c.text}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      </div>
      <p className="border-t border-line px-4 py-3 text-[13px] leading-relaxed text-muted">
        For first-price auctions, the default. Viewers the owner adds can also decrypt the limits, the spending and the total paid.
      </p>
    </div>
  );
}

/** The pay() logic, shown as code. */
export const PAY_SNIPPET = `amount      = FHE.fromExternal(encAmount, proof)    // encrypted price
room        = periodCap - min(spentInPeriod, periodCap)
approved    = FHE.select(amount <= perTxCap && amount <= room, amount, 0)
transferred = token.confidentialTransferFrom(owner, merchant, approved)
spentInPeriod += transferred                              // still encrypted`;
