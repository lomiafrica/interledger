import { SanctionsScreener } from "../compliance/sanctions.js";
import {
  assertEnvironmentAllowed,
  assertInterledgerEnabled,
  type InterledgerConfig,
} from "../config.js";
import type { LomiFxRatesService } from "../fx/rates-service.js";
import {
  readNumberField,
  readNumericTextOrNumber,
  readObjectField,
  readRequiredString,
  readStringField,
  type JsonObject,
} from "../json.js";
import {
  AccountFrozenError,
  InsufficientAvailableBalanceError,
  LomiLedgerStore,
  StarterPayoutCapExceededError,
} from "../ledger/store.js";
import {
  assetScaleFor,
  computeCorridorQuote,
  parseMinorUnits,
  toEquivalentXof,
} from "../money.js";
import type { RhyzaAdminClient } from "../rhyza/admin-client.js";
import type { RhyzaIdpClient } from "../rhyza/idp-client.js";
import type { OpenPaymentsClient } from "../rhyza/open-payments-client.js";
import { generateOpenPaymentsKeyPair } from "../rhyza/signing.js";
import type {
  CorridorTransaction,
  MerchantAccountStatus,
  MoneyEnvironment,
  RhyzaEd25519Jwk,
  RhyzaQuote,
  WalletAddressBinding,
} from "../types.js";
import {
  buildWalletAddressUrl,
  encodeCollectQrPayload,
  normalizeCollectCodeToPathName,
  resolvePaymentPointerOrUrl,
  toPaymentPointer,
} from "../wallet-address.js";
import {
  parseRhyzaWebhookEnvelope,
  verifyWebhookSignature,
} from "../webhooks/signature.js";

export interface ProvisionAddressResult {
  binding: WalletAddressBinding;
  qrPayload: string;
  registeredKey?: RhyzaEd25519Jwk;
}

export interface CollectIntentResult {
  transaction: CorridorTransaction;
  intentId: string;
  walletAddressUrl: string;
  paymentPointer: string;
  incomingPaymentUrl: string;
  qrPayload: string;
}

export interface OutgoingSendResult {
  transaction: CorridorTransaction;
  quote: RhyzaQuote;
  rhyzaPaymentId: string;
  rhyzaPaymentIntentId: string;
}

export interface WebhookProcessResult {
  outcome:
    | "credited"
    | "approved"
    | "cancelled"
    | "committed_debit"
    | "released_hold"
    | "quarantined_sanctions"
    | "duplicate"
    | "recorded";
  notificationId: string;
  eventType: string;
  referenceId?: string;
  reason?: string;
}

export class WebhookUnauthorizedError extends Error {
  readonly code = "WEBHOOK_SIGNATURE_INVALID";
  constructor() {
    super("Invalid or missing Rhyza webhook signature");
    this.name = "WebhookUnauthorizedError";
  }
}

/**
 * Core lomi. Interledger Adapter sitting between Rhyza and the existing merchant ledger.
 * Implements the four required operations:
 * 1. Issue & manage an Open Payments address on an existing merchant collect code.
 * 2. Create fixed or dynamic Open Payments incoming payment intents / QR codes.
 * 3. Quote and send outgoing Open Payments transfers with Starter-cap & FX-ceil safety.
 * 4. Verify, deduplicate, sanctions-screen, and process Rhyza webhooks atomically.
 */
export class LomiInterledgerAdapter {
  private readonly config: InterledgerConfig;
  private readonly store: LomiLedgerStore;
  private readonly adminClient: RhyzaAdminClient;
  private readonly idpClient: RhyzaIdpClient;
  private readonly openPaymentsClient: OpenPaymentsClient;
  private readonly fxService: LomiFxRatesService;
  private readonly screener: SanctionsScreener;

  constructor(deps: {
    config: InterledgerConfig;
    store: LomiLedgerStore;
    adminClient: RhyzaAdminClient;
    idpClient: RhyzaIdpClient;
    openPaymentsClient: OpenPaymentsClient;
    fxService: LomiFxRatesService;
    screener?: SanctionsScreener;
  }) {
    this.config = deps.config;
    this.store = deps.store;
    this.adminClient = deps.adminClient;
    this.idpClient = deps.idpClient;
    this.openPaymentsClient = deps.openPaymentsClient;
    this.fxService = deps.fxService;
    this.screener = deps.screener ?? new SanctionsScreener();
  }

  async provisionMerchantAddress(input: {
    accountId: string;
    registerClientKey?: boolean;
  }): Promise<ProvisionAddressResult> {
    assertInterledgerEnabled(this.config);

    const account = this.store.getAccount(input.accountId);
    if (!account) {
      throw new Error(`Merchant account ${input.accountId} does not exist`);
    }
    assertEnvironmentAllowed(
      this.config,
      account.environment,
      account.organizationId,
    );

    const existing = this.store.getBindingByAccount(account.accountId);
    if (existing) {
      return {
        binding: existing,
        qrPayload: encodeCollectQrPayload({
          walletAddressUrl: existing.walletAddressUrl,
        }),
      };
    }

    const pathName = normalizeCollectCodeToPathName(account.collectCode);
    const scale = assetScaleFor(account.currencyCode);

    await this.adminClient.ensureAsset({
      code: account.currencyCode,
      scale,
    });

    const created = await this.adminClient.createWalletAddress({
      pathName,
      publicName: account.organizationName,
      assetCode: account.currencyCode,
      isActive: account.status === "active",
    });

    const walletAddressUrl = created.address.includes("://")
      ? created.address
      : buildWalletAddressUrl(this.config.rhyzaOpenPaymentsUrl, pathName);
    const paymentPointer = toPaymentPointer(walletAddressUrl);

    const binding = this.store.saveWalletBinding({
      organizationId: account.organizationId,
      accountId: account.accountId,
      collectCode: account.collectCode,
      pathName,
      rhyzaWalletAddressId: created.id,
      walletAddressUrl,
      paymentPointer,
      assetCode: account.currencyCode,
      assetScale: scale,
      isActive: account.status === "active",
    });

    let registeredKey: RhyzaEd25519Jwk | undefined;
    if (input.registerClientKey) {
      const generated = generateOpenPaymentsKeyPair(`lomi-${pathName}-1`);
      await this.adminClient.registerWalletAddressKey(
        created.id,
        generated.publicJwk,
      );
      registeredKey = generated.publicJwk;
    }

    const out: ProvisionAddressResult = {
      binding,
      qrPayload: encodeCollectQrPayload({ walletAddressUrl }),
    };
    if (registeredKey) out.registeredKey = registeredKey;
    return out;
  }

  /**
   * Synchronizes account freeze/unfreeze to Rhyza without rolling back lomi.'s own
   * account state if Rhyza is temporarily unreachable (records `syncError` for retry).
   */
  async syncMerchantAccountStatus(
    accountId: string,
    status: MerchantAccountStatus,
  ): Promise<{ synced: boolean; syncError?: string }> {
    this.store.setAccountStatus(accountId, status);
    const binding = this.store.getBindingByAccount(accountId);
    if (!binding) return { synced: true };

    try {
      if (status === "active") {
        await this.adminClient.activateWalletAddress(
          binding.rhyzaWalletAddressId,
        );
        this.store.updateBindingSyncState(binding.bindingId, {
          isActive: true,
          syncError: null,
        });
      } else {
        await this.adminClient.deactivateWalletAddress(
          binding.rhyzaWalletAddressId,
        );
        this.store.updateBindingSyncState(binding.bindingId, {
          isActive: false,
          syncError: null,
        });
      }
      return { synced: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.store.updateBindingSyncState(binding.bindingId, {
        syncError: message,
      });
      return { synced: false, syncError: message };
    }
  }

  async createCollectIntent(input: {
    accountId: string;
    amountMinor?: number;
    expiresInSeconds?: number;
    description?: string;
    metadata?: JsonObject;
  }): Promise<CollectIntentResult> {
    assertInterledgerEnabled(this.config);

    const account = this.store.getAccount(input.accountId);
    if (!account) throw new Error(`Account ${input.accountId} not found`);
    if (account.status === "frozen")
      throw new AccountFrozenError(account.accountId);
    assertEnvironmentAllowed(
      this.config,
      account.environment,
      account.organizationId,
    );

    const provisioned = await this.provisionMerchantAddress({
      accountId: account.accountId,
    });
    const { binding } = provisioned;

    const expiresAt = new Date(
      Date.now() + (input.expiresInSeconds ?? 3_600) * 1000,
    ).toISOString();

    const metadata: JsonObject = {
      ...(input.metadata ?? {}),
      lomiOrganizationId: account.organizationId,
      lomiAccountId: account.accountId,
      lomiCollectCode: account.collectCode,
    };
    if (input.description) metadata.description = input.description;

    const createdIntent = await this.adminClient.createPaymentIntent({
      walletAddress: binding.walletAddressUrl,
      incomingAmount:
        input.amountMinor !== undefined ? String(input.amountMinor) : undefined,
      expiresAt,
      metadata,
    });

    const incomingPaymentUrl =
      createdIntent.openPaymentsUrl ??
      `${this.config.rhyzaOpenPaymentsUrl}/incoming-payments/${createdIntent.id}`;

    const expectedMinor = input.amountMinor ?? 0;
    const equivalentXof = toEquivalentXof({
      amountMinor: expectedMinor,
      assetCode: account.currencyCode,
      assetScale: binding.assetScale,
      usdToXof: this.config.fxUsdToXof,
      eurToXof: this.config.fxEurToXof,
      usdToKes: this.config.fxUsdToKes,
      rounding: "floor",
    });

    const transaction = this.store.recordTransaction({
      organizationId: account.organizationId,
      accountId: account.accountId,
      environment: account.environment,
      kind: "incoming_collect",
      status: "pending",
      rhyzaPaymentIntentId: createdIntent.id,
      walletAddressUrl: binding.walletAddressUrl,
      amountMinor: expectedMinor,
      currencyCode: account.currencyCode,
      equivalentXof,
      metadata,
    });

    return {
      transaction,
      intentId: createdIntent.id,
      walletAddressUrl: binding.walletAddressUrl,
      paymentPointer: binding.paymentPointer,
      incomingPaymentUrl,
      qrPayload: encodeCollectQrPayload({
        walletAddressUrl: binding.walletAddressUrl,
        incomingPaymentUrl,
      }),
    };
  }

  async sendOutgoingPayment(input: {
    accountId: string;
    destinationIncomingPaymentUrl: string;
    debitAmountMinor?: number;
    receiveAmountMinor?: number;
    counterpartyName?: string;
    counterpartyCountry?: string;
    grantIdToApprove?: string;
    metadata?: JsonObject;
  }): Promise<OutgoingSendResult> {
    assertInterledgerEnabled(this.config);

    const account = this.store.getAccount(input.accountId);
    if (!account) throw new Error(`Account ${input.accountId} not found`);
    if (account.status === "frozen")
      throw new AccountFrozenError(account.accountId);
    assertEnvironmentAllowed(
      this.config,
      account.environment,
      account.organizationId,
    );

    const screening = this.screener.screen({
      counterpartyName: input.counterpartyName,
      counterpartyCountry: input.counterpartyCountry,
      walletAddressUrl: input.destinationIncomingPaymentUrl,
      metadata: input.metadata,
    });
    if (screening.decision === "block") {
      throw new Error(
        `Outgoing payment blocked by sanctions screening: ${screening.reason ?? "watchlist match"}`,
      );
    }

    const { binding } = await this.provisionMerchantAddress({
      accountId: account.accountId,
    });

    if (input.grantIdToApprove) {
      await this.idpClient.acceptInteraction(input.grantIdToApprove);
    }

    const resolvedUrl = resolvePaymentPointerOrUrl(
      input.destinationIncomingPaymentUrl,
    );

    // Pre-inspect public incoming payment when fixing receive amount so we can validate FX ceil math.
    let computedDebitMinor = input.debitAmountMinor;
    if (
      computedDebitMinor === undefined &&
      input.receiveAmountMinor === undefined
    ) {
      const remoteIntent =
        await this.openPaymentsClient.getPublicIncomingPayment(resolvedUrl);
      if (remoteIntent.incomingAmount) {
        const dstCode = remoteIntent.incomingAmount.assetCode;
        const dstScale = remoteIntent.incomingAmount.assetScale;
        const dstValue = parseMinorUnits(remoteIntent.incomingAmount.value);
        const midRate = this.fxService.midMarketRate(
          account.currencyCode,
          dstCode,
        );
        const localQuote = computeCorridorQuote({
          sourceAssetCode: account.currencyCode,
          sourceAssetScale: binding.assetScale,
          destinationAssetCode: dstCode,
          destinationAssetScale: dstScale,
          midMarketRateMajor: midRate,
          spreadBps: this.config.fxSpreadBps,
          fixedReceiveMinor: dstValue,
        });
        computedDebitMinor = localQuote.debitAmountMinor;
      }
    }

    const quote = await this.adminClient.createQuote({
      walletAddress: binding.walletAddressUrl,
      paymentIntentUrl: resolvedUrl,
      debitAmount:
        computedDebitMinor !== undefined
          ? String(computedDebitMinor)
          : undefined,
      receiveAmount:
        computedDebitMinor === undefined &&
        input.receiveAmountMinor !== undefined
          ? String(input.receiveAmountMinor)
          : undefined,
    });

    if (quote.state !== "COMPLETED" || !quote.debitAmount) {
      throw new Error(
        `Rhyza quote ${quote.id} did not complete (state=${quote.state}): ${quote.message ?? ""}`,
      );
    }

    const finalDebitMinor = parseMinorUnits(quote.debitAmount);
    const equivalentXof = toEquivalentXof({
      amountMinor: finalDebitMinor,
      assetCode: account.currencyCode,
      assetScale: binding.assetScale,
      usdToXof: this.config.fxUsdToXof,
      eurToXof: this.config.fxEurToXof,
      usdToKes: this.config.fxUsdToKes,
      rounding: "ceil",
    });

    // Enforce Starter cap & available balance before calling Rhyza createPayment.
    this.store.assertStarterOutgoingCap(
      account,
      account.environment,
      equivalentXof,
    );
    const available = this.store.availableBalanceMinor(
      account.accountId,
      account.environment,
    );
    if (available < finalDebitMinor) {
      throw new InsufficientAvailableBalanceError(
        available,
        finalDebitMinor,
        account.currencyCode,
      );
    }

    const metadata: JsonObject = {
      ...(input.metadata ?? {}),
      lomiOrganizationId: account.organizationId,
      lomiAccountId: account.accountId,
    };
    if (input.counterpartyName)
      metadata.counterpartyName = input.counterpartyName;
    if (input.counterpartyCountry)
      metadata.counterpartyCountry = input.counterpartyCountry;

    const createdPayment = await this.adminClient.createPayment({
      walletAddress: binding.walletAddressUrl,
      paymentIntentId: quote.paymentIntentId,
      quoteId: quote.id,
      metadata,
    });

    const transaction = this.store.recordTransaction({
      organizationId: account.organizationId,
      accountId: account.accountId,
      environment: account.environment,
      kind: "outgoing_send",
      status: "pending",
      rhyzaPaymentIntentId: createdPayment.paymentIntentId,
      rhyzaPaymentId: createdPayment.id,
      rhyzaQuoteId: quote.id,
      walletAddressUrl: binding.walletAddressUrl,
      counterpartyAddress: resolvedUrl,
      amountMinor: finalDebitMinor,
      currencyCode: account.currencyCode,
      equivalentXof,
      exchangeRate: quote.exchangeRate,
      metadata,
    });

    return {
      transaction,
      quote,
      rhyzaPaymentId: createdPayment.id,
      rhyzaPaymentIntentId: createdPayment.paymentIntentId,
    };
  }

  async handleWebhook(input: {
    rawBody: string;
    signatureHeader?: string;
    nowSeconds?: number;
  }): Promise<WebhookProcessResult> {
    assertInterledgerEnabled(this.config);

    const verified = verifyWebhookSignature({
      rawBody: input.rawBody,
      signatureHeader: input.signatureHeader,
      secret: this.config.rhyzaWebhookSecret,
      allowUnsigned: this.config.allowUnsignedWebhooks,
      nowSeconds: input.nowSeconds,
    });
    if (!verified) {
      throw new WebhookUnauthorizedError();
    }

    const envelope = parseRhyzaWebhookEnvelope(input.rawBody);
    const entityId = readStringField(envelope.data, "id") ?? envelope.id;
    const dedupeKey = `${envelope.type}:${entityId}`;

    // Also guard notification-id duplicates in case the same notification is retried.
    const claimedNotification = this.store.claimWebhookEvent(
      `notif:${envelope.id}`,
      envelope.id,
      { type: envelope.type, entityId },
    );
    if (!claimedNotification) {
      return {
        outcome: "duplicate",
        notificationId: envelope.id,
        eventType: envelope.type,
        referenceId: entityId,
      };
    }

    const claimedBusiness = this.store.claimWebhookEvent(
      dedupeKey,
      envelope.id,
      {
        type: envelope.type,
        entityId,
      },
    );
    if (!claimedBusiness) {
      return {
        outcome: "duplicate",
        notificationId: envelope.id,
        eventType: envelope.type,
        referenceId: entityId,
      };
    }

    try {
      switch (envelope.type) {
        case "payment_intent.created":
          return {
            outcome: "recorded",
            notificationId: envelope.id,
            eventType: envelope.type,
            referenceId: entityId,
          };

        case "payment_intent.completed":
          return await this.handlePaymentIntentCompleted(
            envelope.id,
            envelope.data,
          );

        case "payment.created":
          return await this.handlePaymentCreated(envelope.id, envelope.data);

        case "payment.completed":
          return await this.handlePaymentCompleted(envelope.id, envelope.data);

        case "payment.failed":
          return await this.handlePaymentFailed(envelope.id, envelope.data);

        case "grant.revoked":
          return {
            outcome: "recorded",
            notificationId: envelope.id,
            eventType: envelope.type,
            referenceId: entityId,
          };

        default: {
          const exhaustive: never = envelope.type;
          throw new Error(`Unhandled webhook type: ${String(exhaustive)}`);
        }
      }
    } catch (err) {
      // Free idempotency keys on transient failure so Rhyza's retry (+10s/+20s/+30s) can succeed.
      this.store.releaseWebhookClaim(`notif:${envelope.id}`);
      this.store.releaseWebhookClaim(dedupeKey);
      throw err;
    }
  }

  private async handlePaymentIntentCompleted(
    notificationId: string,
    data: JsonObject,
  ): Promise<WebhookProcessResult> {
    const intentId = readRequiredString(data, "id");
    const walletAddressId = readRequiredString(data, "walletAddressId");
    const receivedObj =
      readObjectField(data, "receivedAmount") ??
      readObjectField(data, "receiveAmount") ??
      readObjectField(data, "incomingAmount");
    if (!receivedObj) {
      throw new Error(
        `payment_intent.completed ${intentId} missing receivedAmount`,
      );
    }

    const rawAmount = readNumericTextOrNumber(receivedObj, "value");
    if (rawAmount === undefined) {
      throw new Error(
        `payment_intent.completed ${intentId} invalid receivedAmount.value`,
      );
    }
    const receivedMinor = parseMinorUnits(rawAmount);
    const receivedAssetCode = readRequiredString(
      receivedObj,
      "assetCode",
    ).toUpperCase();
    const receivedAssetScale =
      readNumberField(receivedObj, "assetScale") ??
      assetScaleFor(receivedAssetCode);
    const metadata = readObjectField(data, "metadata");

    const binding = this.store.getBindingByRhyzaWalletId(walletAddressId);
    if (!binding) {
      throw new Error(
        `Unknown Rhyza walletAddressId ${walletAddressId} on payment_intent.completed`,
      );
    }

    const account = this.store.getAccount(binding.accountId);
    if (!account) {
      throw new Error(
        `Account ${binding.accountId} missing for binding ${binding.bindingId}`,
      );
    }

    const env: MoneyEnvironment = account.environment;
    assertEnvironmentAllowed(this.config, env, account.organizationId);

    const existingTx = this.store.findTransactionByIntentId(intentId);

    // Screen metadata / payer details before posting any credit to the merchant ledger.
    const screening = this.screener.screen({
      counterpartyName: metadata
        ? readStringField(metadata, "payerName")
        : undefined,
      counterpartyCountry: metadata
        ? readStringField(metadata, "payerCountry")
        : undefined,
      walletAddressUrl: metadata
        ? readStringField(metadata, "senderWalletAddress")
        : undefined,
      metadata,
    });

    if (screening.decision === "block") {
      if (existingTx) {
        this.store.updateTransactionStatus(
          existingTx.transactionId,
          "held_sanctions",
          {
            amountMinor: receivedMinor,
            failureReason: screening.reason ?? "Blocked by sanctions screening",
          },
        );
      } else {
        this.store.recordTransaction({
          organizationId: account.organizationId,
          accountId: account.accountId,
          environment: env,
          kind: "incoming_collect",
          status: "held_sanctions",
          rhyzaPaymentIntentId: intentId,
          walletAddressUrl: binding.walletAddressUrl,
          amountMinor: receivedMinor,
          currencyCode: account.currencyCode,
          equivalentXof: 0,
          failureReason: screening.reason ?? "Blocked by sanctions screening",
          metadata,
        });
      }
      return {
        outcome: "quarantined_sanctions",
        notificationId,
        eventType: "payment_intent.completed",
        referenceId: intentId,
        reason: screening.reason,
      };
    }

    // Convert to the merchant's account currency if Rhyza settled a different asset (conservative floor).
    let creditMinor = receivedMinor;
    if (receivedAssetCode !== account.currencyCode) {
      const midRate = this.fxService.midMarketRate(
        receivedAssetCode,
        account.currencyCode,
      );
      const converted = computeCorridorQuote({
        sourceAssetCode: receivedAssetCode,
        sourceAssetScale: receivedAssetScale,
        destinationAssetCode: account.currencyCode,
        destinationAssetScale: binding.assetScale,
        midMarketRateMajor: midRate,
        spreadBps: this.config.fxSpreadBps,
        fixedDebitMinor: receivedMinor,
      });
      creditMinor = converted.receiveAmountMinor;
    }

    if (creditMinor <= 0) {
      return {
        outcome: "recorded",
        notificationId,
        eventType: "payment_intent.completed",
        referenceId: intentId,
        reason: "zero_credit_amount",
      };
    }

    const equivalentXof = toEquivalentXof({
      amountMinor: creditMinor,
      assetCode: account.currencyCode,
      assetScale: binding.assetScale,
      usdToXof: this.config.fxUsdToXof,
      eurToXof: this.config.fxEurToXof,
      usdToKes: this.config.fxUsdToKes,
      rounding: "floor",
    });

    this.store.creditAccount({
      accountId: account.accountId,
      environment: env,
      amountMinor: creditMinor,
      creditedEquivalentXof: equivalentXof,
      referenceId: intentId,
      webhookNotificationId: notificationId,
    });

    if (existingTx) {
      this.store.updateTransactionStatus(
        existingTx.transactionId,
        "completed",
        {
          amountMinor: creditMinor,
          equivalentXof,
        },
      );
    } else {
      this.store.recordTransaction({
        organizationId: account.organizationId,
        accountId: account.accountId,
        environment: env,
        kind: "incoming_collect",
        status: "completed",
        rhyzaPaymentIntentId: intentId,
        walletAddressUrl: binding.walletAddressUrl,
        amountMinor: creditMinor,
        currencyCode: account.currencyCode,
        equivalentXof,
        metadata,
      });
    }

    return {
      outcome: "credited",
      notificationId,
      eventType: "payment_intent.completed",
      referenceId: intentId,
    };
  }

  private async handlePaymentCreated(
    notificationId: string,
    data: JsonObject,
  ): Promise<WebhookProcessResult> {
    const paymentId = readRequiredString(data, "id");
    const paymentIntentId = readRequiredString(data, "paymentIntentId");
    const walletAddressId = readRequiredString(data, "walletAddressId");
    const debitObj = readObjectField(data, "debitAmount");
    if (!debitObj) {
      throw new Error(`payment.created ${paymentId} missing debitAmount`);
    }

    const rawDebit = readNumericTextOrNumber(debitObj, "value");
    if (rawDebit === undefined) {
      throw new Error(`payment.created ${paymentId} invalid debitAmount.value`);
    }
    const debitMinor = parseMinorUnits(rawDebit);
    const metadata = readObjectField(data, "metadata");
    const remoteIntentUrl = readStringField(data, "paymentIntentRemoteUrl");

    const binding = this.store.getBindingByRhyzaWalletId(walletAddressId);
    if (!binding) {
      await this.adminClient.cancelPayment(
        paymentIntentId,
        paymentId,
        "unknown_sender_wallet_address",
      );
      return {
        outcome: "cancelled",
        notificationId,
        eventType: "payment.created",
        referenceId: paymentId,
        reason: "unknown_sender_wallet_address",
      };
    }

    const account = this.store.getAccount(binding.accountId);
    if (!account) {
      await this.adminClient.cancelPayment(
        paymentIntentId,
        paymentId,
        "account_not_found",
      );
      return {
        outcome: "cancelled",
        notificationId,
        eventType: "payment.created",
        referenceId: paymentId,
        reason: "account_not_found",
      };
    }

    assertEnvironmentAllowed(
      this.config,
      account.environment,
      account.organizationId,
    );

    const existingTx = this.store.findTransactionByPaymentId(paymentId);

    // Sanctions check on remote destination URL & metadata before approving outgoing funds.
    const screening = this.screener.screen({
      counterpartyName: metadata
        ? readStringField(metadata, "counterpartyName")
        : undefined,
      counterpartyCountry: metadata
        ? readStringField(metadata, "counterpartyCountry")
        : undefined,
      walletAddressUrl: remoteIntentUrl,
      metadata,
    });
    if (screening.decision === "block") {
      const reason = screening.reason ?? "sanctions_blocked";
      await this.adminClient.cancelPayment(paymentIntentId, paymentId, reason);
      if (existingTx) {
        this.store.updateTransactionStatus(
          existingTx.transactionId,
          "held_sanctions",
          {
            failureReason: reason,
          },
        );
      }
      return {
        outcome: "cancelled",
        notificationId,
        eventType: "payment.created",
        referenceId: paymentId,
        reason,
      };
    }

    const equivalentXof = toEquivalentXof({
      amountMinor: debitMinor,
      assetCode: account.currencyCode,
      assetScale: binding.assetScale,
      usdToXof: this.config.fxUsdToXof,
      eurToXof: this.config.fxEurToXof,
      usdToKes: this.config.fxUsdToKes,
      rounding: "ceil",
    });

    try {
      this.store.placeOutgoingHold({
        accountId: account.accountId,
        environment: account.environment,
        paymentId,
        paymentIntentId,
        amountMinor: debitMinor,
        equivalentXof,
      });
    } catch (err) {
      const isBusinessRejection =
        err instanceof InsufficientAvailableBalanceError ||
        err instanceof StarterPayoutCapExceededError ||
        err instanceof AccountFrozenError;
      if (isBusinessRejection) {
        const reason = err.message;
        await this.adminClient.cancelPayment(
          paymentIntentId,
          paymentId,
          reason,
        );
        if (existingTx) {
          this.store.updateTransactionStatus(
            existingTx.transactionId,
            "cancelled",
            {
              failureReason: reason,
            },
          );
        }
        return {
          outcome: "cancelled",
          notificationId,
          eventType: "payment.created",
          referenceId: paymentId,
          reason,
        };
      }
      throw err;
    }

    await this.adminClient.approvePayment(paymentIntentId, paymentId);

    if (existingTx) {
      this.store.updateTransactionStatus(existingTx.transactionId, "approved");
    } else {
      this.store.recordTransaction({
        organizationId: account.organizationId,
        accountId: account.accountId,
        environment: account.environment,
        kind: "outgoing_send",
        status: "approved",
        rhyzaPaymentIntentId: paymentIntentId,
        rhyzaPaymentId: paymentId,
        walletAddressUrl: binding.walletAddressUrl,
        counterpartyAddress: remoteIntentUrl,
        amountMinor: debitMinor,
        currencyCode: account.currencyCode,
        equivalentXof,
        metadata,
      });
    }

    return {
      outcome: "approved",
      notificationId,
      eventType: "payment.created",
      referenceId: paymentId,
    };
  }

  private async handlePaymentCompleted(
    notificationId: string,
    data: JsonObject,
  ): Promise<WebhookProcessResult> {
    const paymentId = readRequiredString(data, "id");
    const sentObj =
      readObjectField(data, "sentAmount") ??
      readObjectField(data, "debitAmount");
    const sentRaw = sentObj
      ? readNumericTextOrNumber(sentObj, "value")
      : undefined;
    const settledMinor =
      sentRaw !== undefined ? parseMinorUnits(sentRaw) : undefined;

    this.store.commitHoldToDebit(paymentId, notificationId, settledMinor);

    const existingTx = this.store.findTransactionByPaymentId(paymentId);
    if (existingTx) {
      this.store.updateTransactionStatus(
        existingTx.transactionId,
        "completed",
        {
          amountMinor: settledMinor ?? existingTx.amountMinor,
        },
      );
    }

    return {
      outcome: "committed_debit",
      notificationId,
      eventType: "payment.completed",
      referenceId: paymentId,
    };
  }

  private async handlePaymentFailed(
    notificationId: string,
    data: JsonObject,
  ): Promise<WebhookProcessResult> {
    const paymentId = readRequiredString(data, "id");
    const failReason = readStringField(data, "failReason") ?? "payment_failed";

    this.store.releaseHold(paymentId, failReason);

    const existingTx = this.store.findTransactionByPaymentId(paymentId);
    if (existingTx) {
      this.store.updateTransactionStatus(existingTx.transactionId, "failed", {
        failureReason: failReason,
      });
    }

    return {
      outcome: "released_hold",
      notificationId,
      eventType: "payment.failed",
      referenceId: paymentId,
      reason: failReason,
    };
  }
}
