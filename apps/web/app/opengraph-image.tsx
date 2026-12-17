// The link-preview image (1200x630): the Leak Lab's recorded result, 45.00 against 4.00.
import { ImageResponse } from "next/og";
import { outcome } from "@/lib/leak-lab/rules";
import { RECORDED_RUN } from "@/lib/leak-lab/recorded-run";
import { formatToken } from "@/lib/format";

export const alt = "Stipend: the same 4.00 item, bought with a public allowance for 45.00 and with an encrypted Stipend allowance for 4.00.";
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

export default function OpengraphImage() {
  const o = RECORDED_RUN ? outcome(RECORDED_RUN) : undefined;
  const pub = o ? formatToken(o.publicPaid) : "45.00";
  const st = o ? formatToken(o.stipendPaid) : "4.00";
  return new ImageResponse(
    (
      <div style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column", background: "#f4f1ea", color: "#15171c", padding: "56px 64px", fontFamily: "serif" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 18 }}>
          <div style={{ width: 44, height: 44, borderRadius: 22, background: "#a8231b" }} />
          <div style={{ fontSize: 40, fontWeight: 700 }}>Stipend</div>
          <div style={{ fontSize: 24, color: "#5f5c55", marginLeft: 12, fontFamily: "sans-serif" }}>encrypted spending allowances for AI agents</div>
        </div>
        <div style={{ fontSize: 50, marginTop: 34, lineHeight: 1.1, maxWidth: 1060 }}>A seller that can read your agent&apos;s budget charges up to it.</div>
        <div style={{ display: "flex", gap: 28, marginTop: 40 }}>
          <div style={{ flex: 1, display: "flex", flexDirection: "column", background: "#f6e4df", border: "2px solid #e3b5ae", borderRadius: 18, padding: "24px 30px" }}>
            <div style={{ fontSize: 22, color: "#7a1712", fontFamily: "sans-serif", letterSpacing: 2 }}>PUBLIC ALLOWANCE</div>
            <div style={{ fontSize: 96, color: "#7a1712", fontWeight: 700 }}>{pub}</div>
            <div style={{ fontSize: 24, color: "#3a3d45", fontFamily: "sans-serif" }}>paid for a 4.00 item</div>
          </div>
          <div style={{ flex: 1, display: "flex", flexDirection: "column", background: "#e1efe6", border: "2px solid #a9cdb8", borderRadius: 18, padding: "24px 30px" }}>
            <div style={{ fontSize: 22, color: "#1d6146", fontFamily: "sans-serif", letterSpacing: 2 }}>STIPEND, ENCRYPTED CAPS</div>
            <div style={{ fontSize: 96, color: "#1d6146", fontWeight: 700 }}>{st}</div>
            <div style={{ fontSize: 24, color: "#3a3d45", fontFamily: "sans-serif" }}>the list price</div>
          </div>
        </div>
        <div style={{ fontSize: 22, color: "#5f5c55", marginTop: "auto", fontFamily: "sans-serif" }}>
          Zama FHEVM on BNB Smart Chain testnet · recorded on chain 97, every transaction linked · Leak Lab
        </div>
      </div>
    ),
    size,
  );
}
