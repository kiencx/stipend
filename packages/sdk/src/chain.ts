import type { Address } from "viem";
import { bscTestnet } from "viem/chains";
import { bscTestnetDeployment } from "./generated/deployments.js";

export { bscTestnet };

/** BNB Smart Chain testnet. The only chain with a Stipend deployment. */
export const STIPEND_CHAIN_ID = 97;

/** Public chain-97 RPC used by the spike and smoke scripts. Any chain-97 RPC works. */
export const DEFAULT_RPC_URL = "https://bsc-testnet-rpc.publicnode.com";

/**
 * Gas price used for every transaction the SDK sends: 0.12 gwei, legacy pricing. Chain 97 has a zero base fee, and
 * tools that estimate EIP-1559 fees from it can price a transaction at 1 wei, which is never mined (deployment incident,
 * docs/deployment.md). Always passing an explicit price avoids that whatever the wallet or RPC does.
 */
export const DEFAULT_GAS_PRICE = 120_000_000n;

/** cUSDCMock has 6 decimals. */
export const TOKEN_DECIMALS = 6;

/** Addresses of one Stipend deployment. */
export interface StipendDeployment {
  readonly chainId: number;
  readonly stipend: Address;
  readonly stipendFaucet: Address;
  /** The confidential token Stipend pays with (cUSDCMock on chain 97). Decryption context of receipts. */
  readonly token: Address;
  /** First block to scan for Stipend events. */
  readonly stipendDeployBlock: bigint;
  /** Optional validated reference StipendRFQ deployment (bound to its original `rfqOwner`). */
  readonly rfq?: Address;
  /** First block to scan for reference StipendRFQ events. */
  readonly rfqDeployBlock?: bigint;
  /** Original owner of the reference StipendRFQ deployment (cannot be used as owner by other wallets). */
  readonly rfqOwner?: Address;
}

/** The current deployment on chain 97, generated from contracts/deployments/97.json. */
export const deployment: StipendDeployment = bscTestnetDeployment;

/** Options shared by every role. */
export interface StipendContext {
  /** Overrides the deployment (tests, forks). Defaults to {@link deployment}. */
  readonly deployment?: StipendDeployment;
  /** Gas price for transactions this role sends. Defaults to {@link DEFAULT_GAS_PRICE}. */
  readonly gasPrice?: bigint;
  /** Receipt wait timeout for transactions this role sends, in ms. Default 180 000. */
  readonly receiptTimeoutMs?: number;
}
