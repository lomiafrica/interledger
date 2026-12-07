import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DEFAULT_STARTER_PAYOUT_CAP_XOF } from "../config.js";
import { parseJsonObject, type JsonObject } from "../json.js";
import type {
  CorridorTransaction,
  CorridorTransactionStatus,
  KycStatus,
  LedgerHold,
  LedgerMovement,
  LomiLedgerCurrency,
  MerchantAccountRecord,
  MerchantAccountStatus,
  MoneyEnvironment,
  WalletAddressBinding,
} from "../types.js";

export class StarterPayoutCapExceededError extends Error {
  readonly code = "PAYOUT_STARTER_LIMIT_EXCEEDED";
  readonly capXof: number;
  readonly remainingXof: number;

  constructor(capXof: number, remainingXof: number) {
    super(
      `Starter outgoing limit exceeded: ${remainingXof} F CFA remaining against ${capXof} F CFA cap until full KYB approval`,
    );
    this.name = "StarterPayoutCapExceededError";
    this.capXof = capXof;
    this.remainingXof = remainingXof;
  }
}

export class InsufficientAvailableBalanceError extends Error {
  readonly code = "INSUFFICIENT_AVAILABLE_BALANCE";
  constructor(availableMinor: number, requiredMinor: number, currency: string) {
    super(
      `Insufficient available ${currency} balance: available=${availableMinor}, required=${requiredMinor}`,
    );
    this.name = "InsufficientAvailableBalanceError";
  }
}

export class AccountFrozenError extends Error {
  readonly code = "ACCOUNT_FROZEN";
  constructor(accountId: string) {
    super(`Merchant account ${accountId} is frozen`);
    this.name = "AccountFrozenError";
  }
}

export interface ClaimedWebhookRecord {
  dedupeKey: string;
  notificationId: string;
  claimedAt: string;
  metadata: JsonObject;
}

export interface LedgerSnapshot {
  savedAt: string;
  accounts: MerchantAccountRecord[];
  bindings: WalletAddressBinding[];
  movements: LedgerMovement[];
  holds: LedgerHold[];
  transactions: CorridorTransaction[];
  claimedWebhooks: ClaimedWebhookRecord[];
}

/**
 * In-memory and JSON-snapshot sub-ledger store enforcing:
 * - Strict isolation between live and test balances
 * - 1-to-1 binding between opaque `collectCode` / `pathName` and Rhyza `walletAddressId`
 * - Dual-key inbound webhook deduplication (`claimWebhookEvent`)
 * - Two-phase outgoing holds (`payment.created` -> `payment.completed` / `payment.failed`)
 * - Cumulative starter-tier outgoing cap (`650,000 F CFA` default)
 */
export class LomiLedgerStore {
  private readonly accounts = new Map<string, MerchantAccountRecord>();
  private readonly bindingsById = new Map<string, WalletAddressBinding>();
  private readonly bindingIdByRhyzaWalletId = new Map<string, string>();
  private readonly bindingIdByPathName = new Map<string, string>();
  private readonly bindingIdByAccountId = new Map<string, string>();
  private readonly movements: LedgerMovement[] = [];
  private readonly holdsByPaymentId = new Map<string, LedgerHold>();
  private readonly transactionsById = new Map<string, CorridorTransaction>();
  private readonly transactionIdByIntentId = new Map<string, string>();
  private readonly transactionIdByPaymentId = new Map<string, string>();
  private readonly claimedWebhooks = new Map<string, ClaimedWebhookRecord>();

  upsertMerchantAccount(input: {
    accountId?: string;
    organizationId: string;
    organizationName: string;
    collectCode: string;
    currencyCode?: LomiLedgerCurrency;
    environment?: MoneyEnvironment;
    status?: MerchantAccountStatus;
    kycStatus?: KycStatus;
    starterPayoutCapXof?: number;
    liveBalanceMinor?: number;
    testBalanceMinor?: number;
    withdrawnTotalXof?: number;
  }): MerchantAccountRecord {
    const now = new Date().toISOString();
    const accountId = input.accountId ?? randomUUID();
    const existing = this.accounts.get(accountId);

    const record: MerchantAccountRecord = {
      accountId,
      organizationId: input.organizationId,
      organizationName: input.organizationName,
      collectCode: input.collectCode,
      currencyCode: input.currencyCode ?? existing?.currencyCode ?? "XOF",
      environment: input.environment ?? existing?.environment ?? "test",
      status: input.status ?? existing?.status ?? "active",
      kycStatus: input.kycStatus ?? existing?.kycStatus ?? "starter_business",
      starterPayoutCapXof:
        input.starterPayoutCapXof ?? existing?.starterPayoutCapXof,
      liveBalanceMinor:
        input.liveBalanceMinor ?? existing?.liveBalanceMinor ?? 0,
      testBalanceMinor:
        input.testBalanceMinor ?? existing?.testBalanceMinor ?? 0,
      withdrawnTotalXof:
        input.withdrawnTotalXof ?? existing?.withdrawnTotalXof ?? 0,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    this.accounts.set(accountId, record);
    return { ...record };
  }

  getAccount(accountId: string): MerchantAccountRecord | undefined {
    const found = this.accounts.get(accountId);
    return found ? { ...found } : undefined;
  }

  findAccountByOrgAndCurrency(
    organizationId: string,
    currencyCode: LomiLedgerCurrency,
  ): MerchantAccountRecord | undefined {
    for (const acc of this.accounts.values()) {
      if (
        acc.organizationId === organizationId &&
        acc.currencyCode === currencyCode
      ) {
        return { ...acc };
      }
    }
    return undefined;
  }

  listAccounts(): MerchantAccountRecord[] {
    return Array.from(this.accounts.values(), (a) => ({ ...a }));
  }

  setAccountStatus(
    accountId: string,
    status: MerchantAccountStatus,
  ): MerchantAccountRecord {
    const acc = this.accounts.get(accountId);
    if (!acc) throw new Error(`Account ${accountId} not found`);
    acc.status = status;
    acc.updatedAt = new Date().toISOString();
    return { ...acc };
  }

  saveWalletBinding(input: {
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
  }): WalletAddressBinding {
    const now = new Date().toISOString();
    const existingId = this.bindingIdByAccountId.get(input.accountId);
    const bindingId = existingId ?? randomUUID();
    const existing = existingId ? this.bindingsById.get(existingId) : undefined;

    const binding: WalletAddressBinding = {
      bindingId,
      organizationId: input.organizationId,
      accountId: input.accountId,
      collectCode: input.collectCode,
      pathName: input.pathName,
      rhyzaWalletAddressId: input.rhyzaWalletAddressId,
      walletAddressUrl: input.walletAddressUrl,
      paymentPointer: input.paymentPointer,
      assetCode: input.assetCode,
      assetScale: input.assetScale,
      isActive: input.isActive,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    this.bindingsById.set(bindingId, binding);
    this.bindingIdByAccountId.set(input.accountId, bindingId);
    this.bindingIdByPathName.set(input.pathName.toLowerCase(), bindingId);
    this.bindingIdByRhyzaWalletId.set(input.rhyzaWalletAddressId, bindingId);
    return { ...binding };
  }

  updateBindingSyncState(
    bindingId: string,
    update: { isActive?: boolean; syncError?: string | null },
  ): WalletAddressBinding {
    const binding = this.bindingsById.get(bindingId);
    if (!binding) throw new Error(`Wallet binding ${bindingId} not found`);
    if (update.isActive !== undefined) binding.isActive = update.isActive;
    if (update.syncError === null) {
      delete binding.syncError;
    } else if (update.syncError !== undefined) {
      binding.syncError = update.syncError;
    }
    binding.updatedAt = new Date().toISOString();
    return { ...binding };
  }

  getBindingByAccount(accountId: string): WalletAddressBinding | undefined {
    const id = this.bindingIdByAccountId.get(accountId);
    const found = id ? this.bindingsById.get(id) : undefined;
    return found ? { ...found } : undefined;
  }

  getBindingByRhyzaWalletId(
    rhyzaWalletAddressId: string,
  ): WalletAddressBinding | undefined {
    const id = this.bindingIdByRhyzaWalletId.get(rhyzaWalletAddressId);
    const found = id ? this.bindingsById.get(id) : undefined;
    return found ? { ...found } : undefined;
  }

  getBindingByPathName(pathName: string): WalletAddressBinding | undefined {
    const id = this.bindingIdByPathName.get(pathName.toLowerCase());
    const found = id ? this.bindingsById.get(id) : undefined;
    return found ? { ...found } : undefined;
  }

  listBindings(): WalletAddressBinding[] {
    return Array.from(this.bindingsById.values(), (b) => ({ ...b }));
  }

  /**
   * Mirrors `claim_inbound_provider_webhook_event('INTERLEDGER', dedupeKey, metadata)`.
   * Returns `true` the first time a key is claimed, `false` on any duplicate replay.
   */
  claimWebhookEvent(
    dedupeKey: string,
    notificationId: string,
    metadata: JsonObject,
  ): boolean {
    if (this.claimedWebhooks.has(dedupeKey)) {
      return false;
    }
    this.claimedWebhooks.set(dedupeKey, {
      dedupeKey,
      notificationId,
      claimedAt: new Date().toISOString(),
      metadata,
    });
    return true;
  }

  releaseWebhookClaim(dedupeKey: string): void {
    this.claimedWebhooks.delete(dedupeKey);
  }

  activeHeldMinorForAccount(
    accountId: string,
    environment: MoneyEnvironment,
  ): number {
    let total = 0;
    for (const hold of this.holdsByPaymentId.values()) {
      if (
        hold.accountId === accountId &&
        hold.environment === environment &&
        hold.state === "held"
      ) {
        total += hold.amountMinor;
      }
    }
    return total;
  }

  activeHeldXofForOrg(
    organizationId: string,
    environment: MoneyEnvironment,
  ): number {
    let total = 0;
    for (const hold of this.holdsByPaymentId.values()) {
      if (
        hold.organizationId === organizationId &&
        hold.environment === environment &&
        hold.state === "held"
      ) {
        total += hold.equivalentXof;
      }
    }
    return total;
  }

  availableBalanceMinor(
    accountId: string,
    environment: MoneyEnvironment,
  ): number {
    const acc = this.accounts.get(accountId);
    if (!acc) throw new Error(`Account ${accountId} not found`);
    const ledgerBalance =
      environment === "live" ? acc.liveBalanceMinor : acc.testBalanceMinor;
    return (
      ledgerBalance - this.activeHeldMinorForAccount(accountId, environment)
    );
  }

  /**
   * Enforces lomi.'s Starter outgoing limit (`650,000 F CFA` default across cumulative
   * live payouts/sends when `kycStatus !== 'approved'`; test mode is uncapped).
   */
  assertStarterOutgoingCap(
    account: MerchantAccountRecord,
    environment: MoneyEnvironment,
    requestedEquivalentXof: number,
  ): void {
    if (environment === "test") return;
    if (account.kycStatus === "approved") return;

    const capXof =
      account.starterPayoutCapXof ?? DEFAULT_STARTER_PAYOUT_CAP_XOF;
    const usedXof =
      account.withdrawnTotalXof +
      this.activeHeldXofForOrg(account.organizationId, "live");
    const remainingXof = Math.max(0, capXof - usedXof);

    if (requestedEquivalentXof > remainingXof) {
      throw new StarterPayoutCapExceededError(capXof, remainingXof);
    }
  }

  creditAccount(input: {
    accountId: string;
    environment: MoneyEnvironment;
    amountMinor: number;
    creditedEquivalentXof: number;
    referenceId: string;
    webhookNotificationId: string;
  }): LedgerMovement {
    const acc = this.accounts.get(input.accountId);
    if (!acc) throw new Error(`Account ${input.accountId} not found`);
    if (acc.status === "frozen") {
      throw new AccountFrozenError(acc.accountId);
    }
    if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) {
      throw new Error(
        `Credit amount must be a positive integer, got ${input.amountMinor}`,
      );
    }

    const now = new Date().toISOString();
    let balanceAfterMinor: number;
    if (input.environment === "live") {
      acc.liveBalanceMinor += input.amountMinor;
      balanceAfterMinor = acc.liveBalanceMinor;
    } else {
      acc.testBalanceMinor += input.amountMinor;
      balanceAfterMinor = acc.testBalanceMinor;
    }
    acc.updatedAt = now;

    const movement: LedgerMovement = {
      movementId: randomUUID(),
      organizationId: acc.organizationId,
      accountId: acc.accountId,
      environment: input.environment,
      direction: "credit",
      amountMinor: input.amountMinor,
      currencyCode: acc.currencyCode,
      creditedEquivalentXof: input.creditedEquivalentXof,
      referenceType: "interledger_incoming",
      referenceId: input.referenceId,
      webhookNotificationId: input.webhookNotificationId,
      balanceAfterMinor,
      createdAt: now,
    };

    this.movements.push(movement);
    return { ...movement };
  }

  placeOutgoingHold(input: {
    accountId: string;
    environment: MoneyEnvironment;
    paymentId: string;
    paymentIntentId: string;
    amountMinor: number;
    equivalentXof: number;
  }): LedgerHold {
    const existing = this.holdsByPaymentId.get(input.paymentId);
    if (existing) return { ...existing };

    const acc = this.accounts.get(input.accountId);
    if (!acc) throw new Error(`Account ${input.accountId} not found`);
    if (acc.status === "frozen") {
      throw new AccountFrozenError(acc.accountId);
    }
    if (!Number.isInteger(input.amountMinor) || input.amountMinor <= 0) {
      throw new Error(
        `Hold amount must be a positive integer, got ${input.amountMinor}`,
      );
    }

    this.assertStarterOutgoingCap(acc, input.environment, input.equivalentXof);

    const available = this.availableBalanceMinor(
      acc.accountId,
      input.environment,
    );
    if (available < input.amountMinor) {
      throw new InsufficientAvailableBalanceError(
        available,
        input.amountMinor,
        acc.currencyCode,
      );
    }

    const now = new Date().toISOString();
    const hold: LedgerHold = {
      holdId: randomUUID(),
      organizationId: acc.organizationId,
      accountId: acc.accountId,
      environment: input.environment,
      paymentId: input.paymentId,
      paymentIntentId: input.paymentIntentId,
      amountMinor: input.amountMinor,
      currencyCode: acc.currencyCode,
      equivalentXof: input.equivalentXof,
      state: "held",
      createdAt: now,
      updatedAt: now,
    };

    this.holdsByPaymentId.set(input.paymentId, hold);
    return { ...hold };
  }

  commitHoldToDebit(
    paymentId: string,
    webhookNotificationId: string,
    settledDebitMinor?: number,
  ): LedgerMovement {
    const hold = this.holdsByPaymentId.get(paymentId);
    if (!hold) {
      throw new Error(`No outgoing hold found for Rhyza payment ${paymentId}`);
    }
    if (hold.state === "committed") {
      const existing = this.movements.find(
        (m) =>
          m.referenceType === "interledger_outgoing" &&
          m.referenceId === paymentId,
      );
      if (existing) return { ...existing };
    }
    if (hold.state === "released") {
      throw new Error(
        `Cannot commit already-released hold for payment ${paymentId}`,
      );
    }

    const acc = this.accounts.get(hold.accountId);
    if (!acc) throw new Error(`Account ${hold.accountId} not found`);

    const debitMinor =
      settledDebitMinor !== undefined && settledDebitMinor > 0
        ? settledDebitMinor
        : hold.amountMinor;

    const now = new Date().toISOString();
    let balanceAfterMinor: number;
    if (hold.environment === "live") {
      acc.liveBalanceMinor -= debitMinor;
      acc.withdrawnTotalXof += hold.equivalentXof;
      balanceAfterMinor = acc.liveBalanceMinor;
    } else {
      acc.testBalanceMinor -= debitMinor;
      balanceAfterMinor = acc.testBalanceMinor;
    }
    acc.updatedAt = now;

    hold.state = "committed";
    hold.updatedAt = now;

    const movement: LedgerMovement = {
      movementId: randomUUID(),
      organizationId: acc.organizationId,
      accountId: acc.accountId,
      environment: hold.environment,
      direction: "debit",
      amountMinor: debitMinor,
      currencyCode: acc.currencyCode,
      creditedEquivalentXof: hold.equivalentXof,
      referenceType: "interledger_outgoing",
      referenceId: paymentId,
      webhookNotificationId,
      balanceAfterMinor,
      createdAt: now,
    };

    this.movements.push(movement);
    return { ...movement };
  }

  releaseHold(paymentId: string, reason?: string): LedgerHold | undefined {
    const hold = this.holdsByPaymentId.get(paymentId);
    if (!hold) return undefined;
    if (hold.state !== "held") return { ...hold };

    hold.state = "released";
    if (reason) hold.reason = reason;
    hold.updatedAt = new Date().toISOString();
    return { ...hold };
  }

  getHoldByPaymentId(paymentId: string): LedgerHold | undefined {
    const hold = this.holdsByPaymentId.get(paymentId);
    return hold ? { ...hold } : undefined;
  }

  listHolds(): LedgerHold[] {
    return Array.from(this.holdsByPaymentId.values(), (h) => ({ ...h }));
  }

  listMovements(): LedgerMovement[] {
    return this.movements.map((m) => ({ ...m }));
  }

  recordTransaction(input: {
    transactionId?: string;
    organizationId: string;
    accountId: string;
    environment: MoneyEnvironment;
    kind: "incoming_collect" | "outgoing_send";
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
  }): CorridorTransaction {
    const now = new Date().toISOString();
    const transactionId = input.transactionId ?? randomUUID();
    const tx: CorridorTransaction = {
      transactionId,
      organizationId: input.organizationId,
      accountId: input.accountId,
      environment: input.environment,
      kind: input.kind,
      status: input.status,
      rhyzaPaymentIntentId: input.rhyzaPaymentIntentId,
      walletAddressUrl: input.walletAddressUrl,
      amountMinor: input.amountMinor,
      currencyCode: input.currencyCode,
      equivalentXof: input.equivalentXof,
      createdAt: now,
      updatedAt: now,
    };
    if (input.rhyzaPaymentId) tx.rhyzaPaymentId = input.rhyzaPaymentId;
    if (input.rhyzaQuoteId) tx.rhyzaQuoteId = input.rhyzaQuoteId;
    if (input.counterpartyAddress)
      tx.counterpartyAddress = input.counterpartyAddress;
    if (input.exchangeRate !== undefined) tx.exchangeRate = input.exchangeRate;
    if (input.failureReason) tx.failureReason = input.failureReason;
    if (input.metadata) tx.metadata = input.metadata;

    this.transactionsById.set(transactionId, tx);
    if (input.kind === "incoming_collect") {
      this.transactionIdByIntentId.set(
        input.rhyzaPaymentIntentId,
        transactionId,
      );
    }
    if (input.rhyzaPaymentId) {
      this.transactionIdByPaymentId.set(input.rhyzaPaymentId, transactionId);
    }
    return { ...tx };
  }

  updateTransactionStatus(
    transactionId: string,
    status: CorridorTransactionStatus,
    extra: {
      amountMinor?: number;
      equivalentXof?: number;
      failureReason?: string;
      rhyzaPaymentId?: string;
    } = {},
  ): CorridorTransaction {
    const tx = this.transactionsById.get(transactionId);
    if (!tx) throw new Error(`Corridor transaction ${transactionId} not found`);
    tx.status = status;
    if (extra.amountMinor !== undefined) tx.amountMinor = extra.amountMinor;
    if (extra.equivalentXof !== undefined)
      tx.equivalentXof = extra.equivalentXof;
    if (extra.failureReason !== undefined)
      tx.failureReason = extra.failureReason;
    if (extra.rhyzaPaymentId !== undefined) {
      tx.rhyzaPaymentId = extra.rhyzaPaymentId;
      this.transactionIdByPaymentId.set(extra.rhyzaPaymentId, tx.transactionId);
    }
    tx.updatedAt = new Date().toISOString();
    return { ...tx };
  }

  findTransactionByIntentId(intentId: string): CorridorTransaction | undefined {
    const id = this.transactionIdByIntentId.get(intentId);
    const tx = id ? this.transactionsById.get(id) : undefined;
    return tx ? { ...tx } : undefined;
  }

  findTransactionByPaymentId(
    paymentId: string,
  ): CorridorTransaction | undefined {
    const id = this.transactionIdByPaymentId.get(paymentId);
    const tx = id ? this.transactionsById.get(id) : undefined;
    return tx ? { ...tx } : undefined;
  }

  getTransaction(transactionId: string): CorridorTransaction | undefined {
    const tx = this.transactionsById.get(transactionId);
    return tx ? { ...tx } : undefined;
  }

  listTransactions(): CorridorTransaction[] {
    return Array.from(this.transactionsById.values(), (t) => ({ ...t }));
  }

  exportSnapshot(): LedgerSnapshot {
    return {
      savedAt: new Date().toISOString(),
      accounts: this.listAccounts(),
      bindings: this.listBindings(),
      movements: this.listMovements(),
      holds: this.listHolds(),
      transactions: this.listTransactions(),
      claimedWebhooks: Array.from(this.claimedWebhooks.values(), (c) => ({
        ...c,
      })),
    };
  }

  saveSnapshotToFile(filePath: string): void {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(
      filePath,
      `${JSON.stringify(this.exportSnapshot(), null, 2)}\n`,
      "utf8",
    );
  }

  static loadSnapshotJson(filePath: string): JsonObject {
    const raw = readFileSync(filePath, "utf8");
    return parseJsonObject(raw);
  }
}
