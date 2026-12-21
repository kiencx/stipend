// Architecture diagram (inline SVG, no external assets).

/** Edge label: sits in the gap beside its line (never on a card), with a halo in the figure's background colour so a
 *  line passing nearby never strikes through the text. */
function Label({ x, y, seal = false, children }: { x: number; y: number; seal?: boolean; children: string }) {
  return (
    <text
      x={x}
      y={y}
      fontFamily="var(--font-plex-mono)"
      fontSize="11.5"
      fill={seal ? "#7a1712" : "#3a3d45"}
      stroke="#f1eee6"
      strokeWidth="4"
      strokeLinejoin="round"
      paintOrder="stroke"
    >
      {children}
    </text>
  );
}

export function ArchitectureDiagram() {
  const box = (x: number, y: number, w: number, h: number, title: string, sub: string, dark = false) => (
    <g>
      <rect x={x} y={y} width={w} height={h} rx="12" fill={dark ? "#15171c" : "#fffdf8"} stroke={dark ? "#15171c" : "#c7bda8"} />
      <text x={x + 16} y={y + 28} fontFamily="var(--font-plex-sans)" fontSize="15" fontWeight="600" fill={dark ? "#f4f1ea" : "#15171c"}>
        {title}
      </text>
      {sub.split("\n").map((line, i) => (
        <text key={i} x={x + 16} y={y + 50 + i * 17} fontFamily="var(--font-plex-sans)" fontSize="12.5" fill={dark ? "#a39e92" : "#5f5c55"}>
          {line}
        </text>
      ))}
    </g>
  );
  const arrow = (d: string, label: string, lx: number, ly: number, seal = false) => (
    <g>
      <path d={d} fill="none" stroke={seal ? "#a8231b" : "#3a3d45"} strokeWidth="1.6" markerEnd={seal ? "url(#arrow-seal)" : "url(#arrow)"} />
      <Label x={lx} y={ly} seal={seal}>
        {label}
      </Label>
    </g>
  );
  return (
    <figure className="overflow-x-auto rounded-[var(--radius-card)] border border-line bg-paper-2/40 p-4">
      <svg viewBox="0 0 1000 470" className="min-w-[800px]" role="img" aria-labelledby="arch-title arch-desc">
        <title id="arch-title">Stipend architecture</title>
        <desc id="arch-desc">
          The owner&apos;s browser encrypts caps and creates an allowance on the Stipend contract. The agent gets an HTTP 402 invoice from the
          merchant API, encrypts the price and calls pay on Stipend, which calls confidentialTransferFrom on the token. The merchant API verifies
          the payment on chain and decrypts its receipt through the Zama relayer.
        </desc>
        <defs>
          <marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0 0L10 5L0 10z" fill="#3a3d45" />
          </marker>
          <marker id="arrow-seal" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M0 0L10 5L0 10z" fill="#a8231b" />
          </marker>
        </defs>
        {box(20, 20, 250, 92, "Owner (browser)", "wallet · encrypts caps\ndecrypts spending")}
        {box(20, 190, 250, 92, "Agent", "own key · encrypts the price\nfetchWithPay (x402-style)")}
        {box(20, 360, 250, 92, "Merchant API", "Next.js route handler\nsigned invoices · verifies payment")}
        {box(410, 160, 220, 152, "Stipend.sol", "chain 97 · no proxy, no admin\nencrypted caps & spending\nFHE checks, never reverts on\nencrypted values", true)}
        {box(760, 160, 220, 92, "cUSDCMock", "ERC-7984 (legacy)\nfunds stay in owner's wallet")}
        {box(760, 340, 220, 112, "Zama protocol", "relayer · KMS · coprocessors\nACL decides who decrypts\n(input proofs, user decryption)")}
        {arrow("M270 66 C 370 66, 430 100, 460 158", "createAllowance(enc caps)", 284, 54, true)}
        {arrow("M270 236 L 408 236", "pay(enc amount)", 284, 226, true)}
        {arrow("M630 206 L 758 206", "transferFrom", 650, 196)}
        {arrow("M145 282 L 145 358", "", 0, 0)}
        <Label x={156} y={324}>
          402 invoice ↔ proof
        </Label>
        {arrow("M270 406 L 758 406", "decrypt receipt (merchant key)", 300, 396)}
        {arrow("M520 312 C 520 360, 640 380, 758 380", "ACL grants", 446, 350)}
      </svg>
      <figcaption className="mt-2 text-[12px] text-muted">
        Red arrows carry ciphertexts. Nothing in the path decrypts a cap; only the merchant&apos;s own receipt is decrypted, by the merchant.
      </figcaption>
    </figure>
  );
}
