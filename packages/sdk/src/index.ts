/**
 * @stipend/sdk: owner, agent and merchant clients for Stipend (encrypted spending allowances for AI agents) on BNB
 * Smart Chain testnet, chain 97, with the Zama Protocol.
 *
 * This entry is runtime-neutral. Get an FHE client from `@stipend/sdk/node` (`createNodeFhe`) or `@stipend/sdk/web`
 * (`createWebFhe`), or build one with {@link createZamaFhe} and the relayer of your choice.
 */
export {
  bscTestnet,
  deployment,
  DEFAULT_GAS_PRICE,
  DEFAULT_RPC_URL,
  STIPEND_CHAIN_ID,
  TOKEN_DECIMALS,
} from "./chain.js";
export type { StipendContext, StipendDeployment } from "./chain.js";
export * from "./errors.js";
export { createZamaFhe, decryptWithRetry, stipendFheChain } from "./fhe.js";
export type { CreateZamaFheOptions, DecryptItem, DecryptOptions, FheClient } from "./fhe.js";
export {
  ALLOWANCE_HEADER,
  PAYMENT_HEADER,
  STIPEND_SCHEME,
  assertPayable,
  decodePaymentHeader,
  encodePaymentHeader,
  invoiceIdOf,
  invoicePrice,
  newInvoiceSecret,
  parseInvoice,
  randomBytes32,
  secretMatches,
  withoutSecret,
} from "./invoice.js";
export type { Invoice, IssuedInvoice, PayabilityCheck, PaymentProof, PaymentRequiredBody } from "./invoice.js";
export { createStipendOwner, DEFAULT_OPERATOR_SECONDS, MAX_OPERATOR_SECONDS } from "./owner.js";
export type { CreateAllowanceParams, FaucetResult, MerchantEntry, StipendOwner, StipendOwnerOptions, TxResult } from "./owner.js";
export { createStipendAgent } from "./agent.js";
export type { FetchWithPayEvent, FetchWithPayOptions, PayEvent, PayOptions, PaymentResult, StipendAgent, StipendAgentOptions } from "./agent.js";
export { createStipendMerchant } from "./merchant.js";
export type {
  CreateInvoiceOptions,
  GateRequest,
  GateResult,
  NodeLikeRequest,
  NodeLikeResponse,
  PaymentGate,
  StipendMerchant,
  StipendMerchantOptions,
  VerifiedPayment,
  VerifyOptions,
} from "./merchant.js";
export { createSignedInvoiceCodec, SIGNED_INVOICE_VERSION } from "./signed-invoice.js";
export type { SignedInvoiceCodec, SignedInvoiceContext, SignedInvoiceTerms } from "./signed-invoice.js";
export { MemoryInvoiceStore } from "./store.js";
export type { InvoicePatch, InvoiceRecord, InvoiceState, InvoiceStore } from "./store.js";
export { decryptAllowanceWith, getAllowance, getEncryptedState, getTripwireState, listAllowanceIdsOf, listPaymentsFrom } from "./reader.js";
export type { AllowanceInfo, DecryptedAllowance, EncryptedAllowanceState, LogRange, PaymentRecord, TripwireState } from "./reader.js";
export { fromBaseUnits, toBaseUnits } from "./units.js";
export { confidentialTokenAbi, stipendAbi, stipendFaucetAbi } from "./generated/abis.js";
