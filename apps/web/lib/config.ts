// Public configuration shared by the client, the server and the CSP. No secrets here: everything in this file ends up
// in the browser bundle.
import { deployment } from "@stipend-protocol/sdk";

export { KEY_BUCKET_URL, RELAYER_URL, RPC_FALLBACK_URLS, RPC_URL, SEPOLIA_RPC_URL } from "./endpoints";

export const CHAIN_ID = 97;

export const EXPLORER_URL = "https://testnet.bscscan.com";
export const TBNB_FAUCET_URL = "https://www.bnbchain.org/en/testnet-faucet";
/** The public repository (NEXT_PUBLIC_REPO_URL overrides it, e.g. for a fork). */
export const REPO_URL = process.env.NEXT_PUBLIC_REPO_URL || "https://github.com/kiencx/stipend";
/** The deployed site, for absolute URLs in link previews (NEXT_PUBLIC_SITE_URL overrides it). */
export const SITE_URL = process.env.NEXT_PUBLIC_SITE_URL || "https://stipend-theta.vercel.app";

/** Stipend's contracts come from the SDK's generated deployment (contracts/deployments/97.json). The rest are Zama's
 *  published protocol addresses on chain 97 (docs.zama.org, "chains and RPC"). */
export const ADDRESSES = {
  stipend: deployment.stipend,
  rfq: deployment.rfq ?? "0xD8505C19d13F09D05fa44D1b838557B9fc85898D",
  rfqOwner: deployment.rfqOwner ?? "0x358aC78450594066376737E1bad32a22e772aB5B",
  /** The guest-bidding market: same StipendRFQ bytecode, owned by a dedicated demo-buyer wallet whose key the server
   *  holds (contracts/deployments/97-guest.json, scripts/guest-market-setup.mjs). */
  guestRfq: "0x337C2c18108630F3bD5CdA90CDDd7884dd61242C",
  guestRfqOwner: "0x2b3C0dFe036eeCDBCD36A6f3ebD010de340484F2",
  faucet: deployment.stipendFaucet,
  token: deployment.token,
  registry: "0x84c5B9669b1BA109D31096c64AFEF1473Ac4Db43",
  acl: "0x9Adac873Ae2f737AF011f0778305Cff0B220ac36",
  executor: "0x24f6bBCd97E2FE90E43cb9C32B89A9828d8Ece08",
  inputVerifier: "0xDd378841F0125656b97818d9d371e1027Df4c424",
  kmsVerifier: "0x1F7CAD0c05fDED5F988683AdfDB4F242b310cdcB",
} as const;

export const TOKEN_SYMBOL = "cUSDCMock";
export const TOKEN_DECIMALS = 6;

/** Gas the console suggests forwarding to a demo agent: about 18 payments at 0.12 gwei. */
export const DEMO_AGENT_GAS = "0.002";

export const txUrl = (hash: string) => `${EXPLORER_URL}/tx/${hash}`;
export const addressUrl = (address: string) => `${EXPLORER_URL}/address/${address}`;
