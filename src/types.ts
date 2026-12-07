import type { JsonObject } from "./json.js";

export type SupportedAssetCode = "XOF" | "USD" | "EUR" | "KES";
export type LomiLedgerCurrency = "XOF" | "USD" | "EUR";
export type MoneyEnvironment = "test" | "live";
export type KycStatus =
  | "not_submitted"
  | "starter_business"
  | "approved"
  | "rejected";
export type MerchantAccountStatus = "active" | "frozen";

export interface RhyzaAsset {
  code: string;
  scale: number;
}

export interface RhyzaAmount {
  value: string;
  assetCode: string;
  assetScale: number;
}

export interface RhyzaWebhookAmount {
  value: number | string;
  assetCode: string;
  assetScale: number;
}

export interface RhyzaEd25519Jwk {
  kid: string;
  alg: "EdDSA";
  kty: "OKP";
  crv: "Ed25519";
  x: string;
  use?: "sig";
}

export interface RhyzaWalletAddressCreateRequest {
  pathName: string;
  publicName: string;
  assetCode: string;
  isActive?: boolean;
}

export interface RhyzaWalletAddressCreateResponse {
  id: string;
  address: string;
}

export interface RhyzaPeerHttpConfig {
  outgoing: {
    endpoint: string;
    callbackEndpoint?: string;
    authToken: string;
  };
  incoming: {
    authToken: string;
  };
}

export interface RhyzaPeerCreateRequest {
  id: string;
  name: string;
  assetCode: string;
  assetScale: number;
  ilpStaticAddress: string;
  http: RhyzaPeerHttpConfig;
  isActive?: boolean;
}

export interface RhyzaFxRateSetRequest {
  sourceAssetCode: string;
  destinationAssetCode: string;
  rate: number;
  peerId?: string;
  rateTtlSecs: number;
}

export interface RhyzaLiquidityDepositRequest {
  peerId: string;
  assetCode: string;
  amount: string;
  amountScale: number;
}

export interface RhyzaPaymentIntentCreateRequest {
  id?: string;
  walletAddress: string;
  incomingAmount?: string;
  expiresAt?: string;
  metadata?: JsonObject;
}

export interface RhyzaPaymentIntentCreateResponse {
  id: string;
  openPaymentsUrl?: string;
}

export type RhyzaPaymentIntentState =
  | "PENDING"
  | "PROCESSING"
  | "COMPLETED"
  | "EXPIRED";

export interface RhyzaPaymentIntent {
  id: string;
  state: RhyzaPaymentIntentState;
  destination: string;
  walletAddress: string;
  incomingAmount?: RhyzaAmount;
  receivedAmount: RhyzaAmount;
  expiresAt?: string;
  destinationIlpAddress?: string;
  createdAt: string;
  metadata?: JsonObject;
}

export interface RhyzaQuoteCreateById {
  id?: string;
  walletAddress: string;
  paymentIntentId: string;
  debitAmount?: string;
  receiveAmount?: string;
}

export interface RhyzaQuoteCreateByUrl {
  id?: string;
  walletAddress: string;
  paymentIntentUrl: string;
  debitAmount?: string;
  receiveAmount?: string;
}

export type RhyzaQuoteCreateRequest =
  | RhyzaQuoteCreateById
  | RhyzaQuoteCreateByUrl;

export type RhyzaQuoteState = "PENDING" | "COMPLETED" | "FAILED";

export interface RhyzaQuote {
  id: string;
  paymentIntentId: string;
  senderWalletAddress: string;
  senderWalletAddressId: string;
  createdAt: string;
  state: RhyzaQuoteState;
  expiresAt?: string;
  debitAmount?: string;
  receiveAmount?: string;
  exchangeRate?: number;
  errorName?: string;
  message?: string;
}

export interface RhyzaPaymentCreateById {
  id?: string;
  walletAddress: string;
  paymentIntentId: string;
  quoteId?: string;
  debitAmount?: string;
  metadata?: JsonObject;
}

export interface RhyzaPaymentCreateByUrl {
  id?: string;
  walletAddress: string;
  paymentIntentUrl: string;
  quoteId?: string;
  debitAmount?: string;
  metadata?: JsonObject;
}

export type RhyzaPaymentCreateRequest =
  | RhyzaPaymentCreateById
  | RhyzaPaymentCreateByUrl;

export interface RhyzaPaymentCreateResponse {
  id: string;
  paymentIntentId: string;
}

export type RhyzaPaymentState =
  | "CREATED"
  | "APPROVED"
  | "COMPLETED"
  | "FAILED"
  | "CANCELLED";

export interface RhyzaPayment {
  id: string;
  state: RhyzaPaymentState;
  paymentIntentId: string;
  senderWalletAddress: string;
  quoteId?: string;
  debitAmount: RhyzaAmount;
  receiveAmount: RhyzaAmount | null;
  sentAmount: RhyzaAmount;
  createdAt: string;
  failReason?: string;
  metadata?: JsonObject;
}

export type RhyzaWebhookType =
  | "payment_intent.created"
  | "payment_intent.completed"
  | "payment.created"
  | "payment.completed"
  | "payment.failed"
  | "grant.revoked";

export interface RhyzaWebhookEnvelope {
  id: string;
  type: RhyzaWebhookType;
  data: JsonObject;
}

export interface RhyzaIdpGrantDetails {
  id: string;
  access?: JsonObject[];
  subject?: {
    sub_ids: JsonObject[];
  };
  state: string;
}

export interface OpenPaymentsWalletAddress {
  id: string;
  publicName?: string;
  assetCode: string;
  assetScale: number;
  resourceServer: string;
  authServer: string;
}

export interface OpenPaymentsIlpMethod {
  type: "ilp";
  ilpAddress: string;
  sharedSecret: string;
}

export interface OpenPaymentsIncomingPayment {
  id: string;
  walletAddress?: string;
  completed: boolean;
  incomingAmount?: RhyzaAmount;
  receivedAmount: RhyzaAmount;
  expiresAt?: string;
  createdAt: string;
  authServer?: string;
  methods: OpenPaymentsIlpMethod[];
  metadata?: JsonObject;
}

export interface MerchantAccountRecord {
  accountId: string;
  organizationId: string;
  organizationName: string;
  collectCode: string;
  currencyCode: LomiLedgerCurrency;
  environment: MoneyEnvironment;
  status: MerchantAccountStatus;
  kycStatus: KycStatus;
  starterPayoutCapXof?: number;
  liveBalanceMinor: number;
  testBalanceMinor: number;
  withdrawnTotalXof: number;
  createdAt: string;
  updatedAt: string;
}

export interface WalletAddressBinding {
  bindingId: string;
  organizationId: string;
  accountId: string;
  collectCode: string;
  pathName: string;
  rhyzaWalletAddressId: string;
  walletAddressUrl: string;
  paymentPointer: string;
  assetCode: LomiLedgerCurrency;
  assetScale: number;
  isActive: boolean;
  syncError?: string;
  createdAt: string;
  updatedAt: string;
}

export type LedgerEntryDirection = "credit" | "debit";

export interface LedgerMovement {
  movementId: string;
  organizationId: string;
  accountId: string;
  environment: MoneyEnvironment;
  direction: LedgerEntryDirection;
  amountMinor: number;
  currencyCode: LomiLedgerCurrency;
  creditedEquivalentXof: number;
  referenceType: "interledger_incoming" | "interledger_outgoing";
  referenceId: string;
  webhookNotificationId: string;
  balanceAfterMinor: number;
  createdAt: string;
}

export type LedgerHoldState = "held" | "committed" | "released";

export interface LedgerHold {
  holdId: string;
  organizationId: string;
  accountId: string;
  environment: MoneyEnvironment;
  paymentId: string;
  paymentIntentId: string;
  amountMinor: number;
  currencyCode: LomiLedgerCurrency;
  equivalentXof: number;
  state: LedgerHoldState;
  reason?: string;
  createdAt: string;
  updatedAt: string;
}

export type CorridorTransactionKind = "incoming_collect" | "outgoing_send";
export type CorridorTransactionStatus =
  | "pending"
  | "approved"
  | "completed"
  | "failed"
  | "cancelled"
  | "held_sanctions";

export interface CorridorTransaction {
  transactionId: string;
  organizationId: string;
  accountId: string;
  environment: MoneyEnvironment;
  kind: CorridorTransactionKind;
  status: CorridorTransactionStatus;
  rhyzaPaymentIntentId: string;
  rhyzaPaymentId?: string;
  rhyzaQuoteId?: string;
  walletAddressUrl: string;
  counterpartyAddress?: string;
  amountMinor: number;
  currencyCode: LomiLedgerCurrency;
  equivalentXof: number;
  exchangeRate?: number;
  failureReason?: string;
  metadata?: JsonObject;
  createdAt: string;
  updatedAt: string;
}

export type SanctionsDecision = "allow" | "review" | "block";

export interface SanctionsResult {
  decision: SanctionsDecision;
  reason?: string;
  matchedEntry?: string;
  overlapScore: number;
}

export interface ReconcileDiscrepancy {
  kind:
    | "ledger_balance_mismatch"
    | "completed_intent_missing_credit"
    | "completed_payment_missing_debit"
    | "orphan_active_hold"
    | "sanctions_quarantine";
  referenceId: string;
  detail: string;
}

export interface ReconcileReport {
  checkedAt: string;
  environment: MoneyEnvironment;
  healthy: boolean;
  accountsChecked: number;
  completedIntentsChecked: number;
  completedPaymentsChecked: number;
  activeHoldsCount: number;
  quarantinedCount: number;
  discrepancies: ReconcileDiscrepancy[];
}
