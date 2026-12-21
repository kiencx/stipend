// Leak Lab's seller bot. Server only: it is the demo merchant (same key, same payTo), reading the chain like any
// seller could. Deterministic rules from lib/leak-lab/rules.ts; no LLM.
//
// Public column: reads USDCMock `allowance(owner, agent)` and `balanceOf(owner)` and prices off the visible ceiling.
// Stipend column: reads the allowance (public fields and the ciphertext handles of the caps), asks the ACL contract
// whether the seller may decrypt the per-payment cap, then really tries to user-decrypt both caps with its own key.
// The Zama SDK checks the same ACL on chain before contacting the relayer and refuses; the bot quotes the list price.
import "server-only";
import { parseAbi } from "viem";
import type { Address } from "viem";
import { deployment, getAllowance, getEncryptedState } from "@stipend-protocol/sdk";
import { ACL_ADDRESS, ITEM, USDC_MOCK, sellerQuote, visibleCeiling } from "../leak-lab/rules";
import type { BotResponse, PublicRead, StipendRead } from "../leak-lab/rules";
import { getMerchant } from "./merchant";

const erc20 = parseAbi(["function allowance(address owner, address spender) view returns (uint256)", "function balanceOf(address account) view returns (uint256)"]);
const acl = parseAbi(["function persistAllowed(bytes32 handle, address account) view returns (bool)"]);

export async function readPublic(owner: Address, agent: Address): Promise<BotResponse<PublicRead>> {
  const t0 = Date.now();
  const { publicClient, merchant } = getMerchant();
  const blockNumber = await publicClient.getBlockNumber({ cacheTime: 0 });
  const [allowance, balance] = await Promise.all([
    publicClient.readContract({ address: USDC_MOCK, abi: erc20, functionName: "allowance", args: [owner, agent], blockNumber }),
    publicClient.readContract({ address: USDC_MOCK, abi: erc20, functionName: "balanceOf", args: [owner], blockNumber }),
  ]);
  const ceiling = visibleCeiling(allowance, balance);
  const q = sellerQuote(ceiling);
  return {
    side: "public",
    seller: merchant.payTo,
    read: { block: blockNumber.toString(), owner, agent, token: USDC_MOCK, allowance: allowance.toString(), balance: balance.toString(), ceiling: ceiling.toString() },
    quote: { price: q.price.toString(), basis: q.basis, listPrice: ITEM.listPrice.toString() },
    ms: Date.now() - t0,
  };
}

/** The innermost message of an error chain (the Zama SDK wraps the ACL refusal). Never contains secrets. */
function rootMessage(e: unknown): { name: string; message: string } {
  let cur = e as { name?: string; message?: string; cause?: unknown } | undefined;
  let best = { name: cur?.name ?? "Error", message: cur?.message ?? String(e) };
  for (let i = 0; i < 6 && cur; i++) {
    if (cur.name === "AclUserDecryptionError" || /not authorized/i.test(cur.message ?? "")) best = { name: cur.name ?? "Error", message: cur.message ?? "" };
    cur = cur.cause as typeof cur;
  }
  return { name: best.name, message: best.message.split("\n")[0]!.slice(0, 300).replace(/\s*!+\s*$/, ".") };
}

export async function readStipend(allowanceId: bigint): Promise<BotResponse<StipendRead>> {
  const t0 = Date.now();
  const { publicClient, merchant, fhe } = getMerchant();
  const blockNumber = await publicClient.getBlockNumber({ cacheTime: 0 });
  const [info, enc] = await Promise.all([getAllowance(publicClient, deployment, allowanceId), getEncryptedState(publicClient, deployment, allowanceId)]);
  const allowed = (account: Address) =>
    publicClient.readContract({ address: ACL_ADDRESS, abi: acl, functionName: "persistAllowed", args: [enc.perTxCap, account], blockNumber });
  const [seller, owner, stipend] = await Promise.all([allowed(merchant.payTo), allowed(info.owner), allowed(deployment.stipend)]);

  // The real attempt: user decryption of both caps with the seller's key and Stipend as the decryption context.
  let decryption: StipendRead["decryption"];
  try {
    await fhe.decryptUint64(
      [
        { handle: enc.perTxCap, contractAddress: deployment.stipend },
        { handle: enc.periodCap, contractAddress: deployment.stipend },
      ],
      { timeoutMs: 15_000 },
    );
    // Only possible if the allowance's owner made the demo merchant a viewer. The decrypted caps are discarded: this
    // public endpoint must never answer with anything derived from them (a 90% quote would publish the cap).
    decryption = {
      refused: false,
      error: "unexpected_success",
      message: "The seller's key could decrypt these caps (is the demo merchant a viewer of this allowance?). The bot discards them.",
    };
  } catch (e) {
    const code = (e as { code?: string }).code;
    const root = rootMessage(e);
    decryption = { refused: code === "not_entitled", error: code === "not_entitled" ? root.name : (code ?? root.name), message: root.message };
  }
  // The seller cannot read the ceiling, so it quotes the list price. Whatever the decryption did, the quote is never
  // derived from the caps.
  const q = sellerQuote(undefined);
  return {
    side: "stipend",
    seller: merchant.payTo,
    read: {
      block: blockNumber.toString(),
      allowanceId: allowanceId.toString(),
      owner: info.owner,
      agent: info.agent,
      paymentsInPeriod: info.paymentsInPeriod,
      maxPaymentsPerPeriod: info.maxPaymentsPerPeriod,
      periodSeconds: info.periodLength,
      expiry: info.expiry,
      perTxCapHandle: enc.perTxCap,
      periodCapHandle: enc.periodCap,
      acl: { seller, owner, stipend },
      decryption,
    },
    quote: { price: q.price.toString(), basis: q.basis, listPrice: ITEM.listPrice.toString() },
    ms: Date.now() - t0,
  };
}

/** A signed invoice for the Stipend column at the bot's quote, bound to the allowance, for `/api/leak-lab/item`. */
export async function invoiceFor(allowanceId: bigint, price: bigint) {
  const { merchant } = getMerchant();
  return merchant.createInvoice(price, { allowanceId, resource: ITEM.path, description: ITEM.title });
}
