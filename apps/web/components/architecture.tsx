// Architecture diagram (inline SVG, no external assets).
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
      <text x={lx} y={ly} fontFamily="var(--font-plex-mono)" fontSize="11.5" fill={seal ? "#7a1712" : "#3a3d45"}>
        {label}
      </text>
    </g>
  );
  return (
    <figure className="overflow-x-auto rounded-[var(--radius-card)] border border-line bg-paper-2/40 p-4">
      <svg viewBox="0 0 900 470" className="min-w-[720px]" role="img" aria-labelledby="arch-title arch-desc">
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
        {box(360, 160, 220, 152, "Stipend.sol", "chain 97 · no proxy, no admin\nencrypted caps & spending\nFHE checks, never reverts on\nencrypted values", true)}
        {box(660, 160, 220, 92, "cUSDCMock", "ERC-7984 (legacy)\nfunds stay in owner's wallet")}
        {box(660, 340, 220, 112, "Zama protocol", "relayer · KMS · coprocessors\nACL decides who decrypts\n(input proofs, user decryption)")}
        {arrow("M270 66 C 330 66, 360 120, 400 160", "createAllowance(enc caps)", 300, 92, true)}
        {arrow("M270 236 L 358 236", "pay(enc amount)", 278, 228, true)}
        {arrow("M580 206 L 658 206", "transferFrom", 590, 198)}
        {arrow("M145 282 L 145 358", "", 0, 0)}
        <text x="152" y="318" fontFamily="var(--font-plex-mono)" fontSize="11.5" fill="#3a3d45">
          402 invoice ↔ proof
        </text>
        {arrow("M270 406 L 658 406", "decrypt receipt (merchant key)", 380, 398)}
        {arrow("M470 312 C 470 360, 560 380, 658 380", "ACL grants", 520, 352)}
      </svg>
      <figcaption className="mt-2 text-[12px] text-muted">
        Red arrows carry ciphertexts. Nothing in the path decrypts a cap; only the merchant&apos;s own receipt is decrypted, by the merchant.
      </figcaption>
    </figure>
  );
}
