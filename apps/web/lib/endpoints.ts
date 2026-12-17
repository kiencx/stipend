// Network endpoints. No imports: also used by proxy.ts (CSP), which should stay small.

/** Chain-97 RPC used by the browser (reads, the agent's transactions) and the server. Also allowed in the CSP. */
export const RPC_URL = process.env.NEXT_PUBLIC_BSC_RPC_URL || "https://bsc-testnet-rpc.publicnode.com";
/** The `bscTestnet` FHE preset verifies the FHE public key against Zama's KMSGeneration contract on Sepolia. */
export const SEPOLIA_RPC_URL = "https://ethereum-sepolia-rpc.publicnode.com";
/** Zama's shared testnet relayer (no API key). */
export const RELAYER_URL = "https://relayer.testnet.zama.org";
/** Zama's public key bucket (FHE public key and CRS). The relayer's /v2/keyurl names it. */
export const KEY_BUCKET_URL = "https://zama-mpc-testnet-public-efd88e2b.s3.eu-west-1.amazonaws.com";
