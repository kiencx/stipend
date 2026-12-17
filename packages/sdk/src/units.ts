import { formatUnits, parseUnits } from "viem";
import { TOKEN_DECIMALS } from "./chain.js";

/** "1.5" -> 1_500_000n (cUSDCMock base units). */
export function toBaseUnits(amount: string | number): bigint {
  return parseUnits(String(amount), TOKEN_DECIMALS);
}

/** 1_500_000n -> "1.5". */
export function fromBaseUnits(units: bigint): string {
  return formatUnits(units, TOKEN_DECIMALS);
}
