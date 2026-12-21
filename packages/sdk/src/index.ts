/**
 * @stipend-protocol/sdk: owner, agent and merchant clients for Stipend (encrypted spending allowances for AI agents) on BNB
 * Smart Chain testnet, chain 97, with the Zama Protocol.
 *
 * This entry is runtime-neutral. Get an FHE client from `@stipend-protocol/sdk/node` (`createNodeFhe`) or `@stipend-protocol/sdk/web`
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
export { confidentialTokenAbi, stipendAbi, stipendFaucetAbi, stipendRfqAbi } from "./generated/abis.js";
export {
  stipendRfqBuildMetadata,
  stipendRfqBytecode,
  stipendRfqDeployedBytecode,
  stipendRfqImmutableSlots,
} from "./generated/rfq-bytecode.js";
export {
  RFQ_CONTRACT_ERRORS,
  RFQ_MAX_SELLERS,
  RFQ_MAX_SETTLEMENT_WINDOW,
  RFQ_MIN_PRICE,
  RFQ_MIN_SELLERS,
  RfqPricing,
  RfqStatus,
  ZAMA_BSC_TESTNET_COPROCESSOR_CONFIG,
  ZAMA_COPROCESSOR_CONFIG_SLOTS,
  ZERO_HANDLE,
  assertExpectedChain,
  assertVerifiedStipendRfq,
  assessAllowanceRebindImpact,
  assessRfqLifecycle,
  buildExpectedRfqRuntimeBytecode,
  createStipendRfqOperator,
  createStipendRfqOwner,
  createStipendRfqSeller,
  deployStipendRfq,
  getRfqContractState,
  getRfqRecord,
  hashRfqSpec,
  listRfqRecords,
  orderRefOf,
  parseRfqReceiptEvents,
  pricingCodeToMode,
  pricingModeToCode,
  recoverRfqTransaction,
  scanActiveRfqsForRebind,
  statusCodeToName,
  verifyRfqRuntimeBytecode,
  verifyStipendRfqDeployment,
} from "./rfq.js";
export type {
  ActiveRfqScanResult,
  ActiveRfqSummary,
  AllowanceBindKind,
  AllowanceRebindImpact,
  BoundAllowanceState,
  OpenRfqParams,
  OpenRfqResult,
  OwnerDecryptedRfqResult,
  PendingRfqTx,
  RfqContractState,
  RfqContractVerification,
  RfqEncryptedHandles,
  RfqEventSummary,
  RfqLifecycleAssessment,
  RfqPricingCode,
  RfqPricingMode,
  RfqPublicRecord,
  RfqSellerPublicState,
  RfqStatusCode,
  RfqStatusName,
  RfqTxResult,
  RfqVerificationReason,
  RfqVerificationStatus,
  SellerPayoutVerification,
  SettleRfqResult,
  StipendRfqOperator,
  StipendRfqOperatorOptions,
  StipendRfqOwner,
  StipendRfqOwnerOptions,
  StipendRfqSeller,
  StipendRfqSellerOptions,
  SubmitQuoteResult,
  TxReceiptRecovery,
  ZamaCoprocessorConfig,
} from "./rfq.js";
