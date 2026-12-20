// Content blocks shared by the landing page and the docs. Wording follows contracts/README.md ("Who can decrypt
// what", Threat model); keep them in sync.
import { ADDRESSES } from "@/lib/config";
import { AddressLink, SealGlyph, cx } from "./ui";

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

/** The hero visual: an allowance as everybody else sees it. Illustrative values, labelled as such. */
export function AllowanceSlip() {
  const rows: [string, string, boolean][] = [
    ["Agent", "0x2443…7b79", false],
    ["Per payment", "0x8f3a…c91e", true],
    ["Budget / day", "0x51d0…07aa", true],
    ["Spent today", "0xc6e2…9b13", true],
    ["Payments today", "3 of 10", false],
    ["Expires", "in 6 d 23 h", false],
  ];
  return (
    <div className="relative mx-auto w-full max-w-md">
      <div className="absolute -inset-3 -z-10 rotate-2 rounded-[18px] bg-ink/90" aria-hidden />
      <div className="ledger-rule relative overflow-hidden rounded-[16px] border border-line-2 bg-card p-6 shadow-[var(--shadow-lift)]">
        <div className="flex items-start justify-between">
          <div>
            <p className="font-mono text-[11px] uppercase tracking-[0.18em] text-muted">Example allowance · chain 97</p>
            <p className="mt-1 font-display text-2xl text-ink">What a seller sees</p>
          </div>
          <div className="grid size-16 rotate-[-12deg] place-items-center rounded-full border-2 border-seal/70 text-center font-mono text-[9px] font-semibold uppercase leading-tight tracking-wider text-seal">
            FHE
            <br />
            sealed
          </div>
        </div>
        <dl className="mt-5 space-y-2.5">
          {rows.map(([k, v, sealed]) => (
            <div key={k} className="flex items-center justify-between gap-4">
              <dt className="text-[13px] text-muted">{k}</dt>
              <dd>
                {sealed ? (
                  <span className="inline-flex items-center gap-1.5 rounded-md bg-ink px-2 py-1 font-mono text-[12px] text-night-text">
                    <SealGlyph className="size-3.5 text-seal-2" />
                    {v}
                  </span>
                ) : (
                  <span className="font-mono text-[13px] text-ink">{v}</span>
                )}
              </dd>
            </div>
          ))}
        </dl>
        <p className="mt-5 border-t border-dashed border-line-2 pt-3 text-[12px] text-muted">
          Illustration. Ciphertext handles only: the contract compares the agent&apos;s encrypted amount with these caps without decrypting
          anything. Real ones are in the Leak Lab.
        </p>
      </div>
    </div>
  );
}

/** The pay() logic, shown as code. */
export const PAY_SNIPPET = `amount      = FHE.fromExternal(encAmount, proof)    // encrypted price
room        = periodCap - min(spentInPeriod, periodCap)
approved    = FHE.select(amount <= perTxCap && amount <= room, amount, 0)
transferred = token.confidentialTransferFrom(owner, merchant, approved)
spentInPeriod += transferred                              // still encrypted`;
