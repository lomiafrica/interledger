import {
  isJsonObject,
  parseJsonObject,
  parseJsonText,
  readArrayField,
  readNumberField,
  readObjectField,
  readRequiredString,
  readStringField,
  type JsonObject,
  type JsonValue,
} from "../json.js";
import type {
  RhyzaAmount,
  RhyzaAsset,
  RhyzaEd25519Jwk,
  RhyzaFxRateSetRequest,
  RhyzaLiquidityDepositRequest,
  RhyzaPayment,
  RhyzaPaymentCreateRequest,
  RhyzaPaymentCreateResponse,
  RhyzaPaymentIntent,
  RhyzaPaymentIntentCreateRequest,
  RhyzaPaymentIntentCreateResponse,
  RhyzaPaymentIntentState,
  RhyzaPaymentState,
  RhyzaPeerCreateRequest,
  RhyzaQuote,
  RhyzaQuoteCreateRequest,
  RhyzaQuoteState,
  RhyzaWalletAddressCreateRequest,
  RhyzaWalletAddressCreateResponse,
} from "../types.js";
import { signAdminRequest } from "./signing.js";

export class RhyzaApiError extends Error {
  readonly status: number;
  readonly detail: string;

  constructor(status: number, detail: string, operation: string) {
    super(`Rhyza Admin API ${operation} failed (${status}): ${detail}`);
    this.name = "RhyzaApiError";
    this.status = status;
    this.detail = detail;
  }
}

export interface RhyzaAdminClientOptions {
  baseUrl: string;
  hmacSecret?: string;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  fetchImpl?: typeof fetch;
}

function parseAmountObject(record: JsonObject): RhyzaAmount {
  return {
    value: String(record.value ?? "0"),
    assetCode: readRequiredString(record, "assetCode"),
    assetScale: readNumberField(record, "assetScale") ?? 0,
  };
}

function parseIntentState(raw: string | undefined): RhyzaPaymentIntentState {
  if (
    raw === "PENDING" ||
    raw === "PROCESSING" ||
    raw === "COMPLETED" ||
    raw === "EXPIRED"
  ) {
    return raw;
  }
  return "PENDING";
}

function parseQuoteState(raw: string | undefined): RhyzaQuoteState {
  if (raw === "PENDING" || raw === "COMPLETED" || raw === "FAILED") {
    return raw;
  }
  return "COMPLETED";
}

function parsePaymentState(raw: string | undefined): RhyzaPaymentState {
  if (
    raw === "CREATED" ||
    raw === "APPROVED" ||
    raw === "COMPLETED" ||
    raw === "FAILED" ||
    raw === "CANCELLED"
  ) {
    return raw;
  }
  return "CREATED";
}

function parsePaymentIntent(body: JsonObject): RhyzaPaymentIntent {
  const receivedObj = readObjectField(body, "receivedAmount") ?? {
    value: "0",
    assetCode: "XOF",
    assetScale: 0,
  };
  const incomingObj = readObjectField(body, "incomingAmount");
  const metadataObj = readObjectField(body, "metadata");

  const intent: RhyzaPaymentIntent = {
    id: readRequiredString(body, "id"),
    state: parseIntentState(readStringField(body, "state")),
    destination: readStringField(body, "destination") ?? "",
    walletAddress: readRequiredString(body, "walletAddress"),
    receivedAmount: parseAmountObject(receivedObj),
    createdAt: readStringField(body, "createdAt") ?? new Date().toISOString(),
  };

  if (incomingObj) intent.incomingAmount = parseAmountObject(incomingObj);
  const expiresAt = readStringField(body, "expiresAt");
  if (expiresAt) intent.expiresAt = expiresAt;
  const destIlp = readStringField(body, "destinationIlpAddress");
  if (destIlp) intent.destinationIlpAddress = destIlp;
  if (metadataObj) intent.metadata = metadataObj;

  return intent;
}

function parseQuote(body: JsonObject): RhyzaQuote {
  const quote: RhyzaQuote = {
    id: readRequiredString(body, "id"),
    paymentIntentId: readRequiredString(body, "paymentIntentId"),
    senderWalletAddress: readRequiredString(body, "senderWalletAddress"),
    senderWalletAddressId: readStringField(body, "senderWalletAddressId") ?? "",
    createdAt: readStringField(body, "createdAt") ?? new Date().toISOString(),
    state: parseQuoteState(readStringField(body, "state")),
  };

  const expiresAt = readStringField(body, "expiresAt");
  if (expiresAt) quote.expiresAt = expiresAt;
  const debitAmount = readStringField(body, "debitAmount");
  if (debitAmount) quote.debitAmount = debitAmount;
  const receiveAmount = readStringField(body, "receiveAmount");
  if (receiveAmount) quote.receiveAmount = receiveAmount;
  const exchangeRate = readNumberField(body, "exchangeRate");
  if (exchangeRate !== undefined) quote.exchangeRate = exchangeRate;
  const errorName = readStringField(body, "errorName");
  if (errorName) quote.errorName = errorName;
  const message = readStringField(body, "message");
  if (message) quote.message = message;

  return quote;
}

function parsePayment(body: JsonObject): RhyzaPayment {
  const debitObj = readObjectField(body, "debitAmount") ?? {
    value: "0",
    assetCode: "XOF",
    assetScale: 0,
  };
  const sentObj = readObjectField(body, "sentAmount") ?? debitObj;
  const receiveObj = readObjectField(body, "receiveAmount");
  const metadataObj = readObjectField(body, "metadata");

  const payment: RhyzaPayment = {
    id: readRequiredString(body, "id"),
    state: parsePaymentState(readStringField(body, "state")),
    paymentIntentId: readRequiredString(body, "paymentIntentId"),
    senderWalletAddress: readRequiredString(body, "senderWalletAddress"),
    debitAmount: parseAmountObject(debitObj),
    receiveAmount: receiveObj ? parseAmountObject(receiveObj) : null,
    sentAmount: parseAmountObject(sentObj),
    createdAt: readStringField(body, "createdAt") ?? new Date().toISOString(),
  };

  const quoteId = readStringField(body, "quoteId");
  if (quoteId) payment.quoteId = quoteId;
  const failReason = readStringField(body, "failReason");
  if (failReason) payment.failReason = failReason;
  if (metadataObj) payment.metadata = metadataObj;

  return payment;
}

function toJsonPayload<T>(input: T): JsonObject {
  return parseJsonObject(JSON.stringify(input));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Typed client for Rhyza's private REST Admin API (`packages/admin-api-service`).
 */
export class RhyzaAdminClient {
  private readonly baseUrl: string;
  private readonly hmacSecret: string;
  private readonly maxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: RhyzaAdminClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.hmacSecret = options.hmacSecret?.trim() ?? "";
    this.maxRetries = options.maxRetries ?? 2;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? 100;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async request(
    operation: string,
    method: "GET" | "POST",
    pathname: string,
    body?: JsonValue,
  ): Promise<{ status: number; bodyText: string }> {
    const url = `${this.baseUrl}${pathname}`;
    const bodyText = body === undefined ? undefined : JSON.stringify(body);

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      const headers = new Headers({
        accept: "application/json",
      });
      if (bodyText !== undefined) {
        headers.set("content-type", "application/json");
      }
      if (this.hmacSecret.length > 0) {
        const sig = signAdminRequest({
          secret: this.hmacSecret,
          method,
          pathname,
          body,
        });
        headers.set("x-rhyza-timestamp", sig["x-rhyza-timestamp"]);
        headers.set("x-rhyza-signature", sig["x-rhyza-signature"]);
      }

      const response = await this.fetchImpl(url, {
        method,
        headers,
        body: bodyText,
      });

      const responseText = await response.text();
      const isTransient =
        response.status === 429 ||
        response.status === 502 ||
        response.status === 503 ||
        response.status === 504;

      if (isTransient && attempt < this.maxRetries) {
        await delay(this.retryBaseDelayMs * 2 ** attempt);
        continue;
      }

      if (!response.ok) {
        let detail = responseText || response.statusText;
        try {
          const errJson = parseJsonText(responseText);
          if (isJsonObject(errJson)) {
            detail = readStringField(errJson, "error") ?? detail;
          }
        } catch {
          // Keep raw response text.
        }
        throw new RhyzaApiError(response.status, detail, operation);
      }

      return { status: response.status, bodyText: responseText };
    }

    throw new RhyzaApiError(503, "Exhausted retries", operation);
  }

  async ensureAsset(
    asset: RhyzaAsset,
  ): Promise<{ code: string; created: boolean }> {
    try {
      const { bodyText } = await this.request(
        "createAsset",
        "POST",
        "/assets",
        {
          code: asset.code,
          scale: asset.scale,
        },
      );
      const parsed = parseJsonObject(bodyText);
      return {
        code: readStringField(parsed, "code") ?? asset.code,
        created: true,
      };
    } catch (err) {
      if (err instanceof RhyzaApiError && err.status === 409) {
        return { code: asset.code, created: false };
      }
      throw err;
    }
  }

  async listAssets(): Promise<RhyzaAsset[]> {
    const { bodyText } = await this.request("listAssets", "GET", "/assets");
    const parsed = parseJsonObject(bodyText);
    const items = readArrayField(parsed, "assets") ?? [];
    const assets: RhyzaAsset[] = [];
    for (const item of items) {
      if (isJsonObject(item)) {
        assets.push({
          code: readRequiredString(item, "code"),
          scale: readNumberField(item, "scale") ?? 0,
        });
      }
    }
    return assets;
  }

  async createWalletAddress(
    input: RhyzaWalletAddressCreateRequest,
  ): Promise<RhyzaWalletAddressCreateResponse> {
    const payload: JsonObject = {
      pathName: input.pathName,
      publicName: input.publicName,
      assetCode: input.assetCode,
      isActive: input.isActive ?? true,
    };
    const { bodyText } = await this.request(
      "createWalletAddress",
      "POST",
      "/wallet-addresses",
      payload,
    );
    const parsed = parseJsonObject(bodyText);
    return {
      id: readRequiredString(parsed, "id"),
      address: readRequiredString(parsed, "address"),
    };
  }

  async activateWalletAddress(walletAddressId: string): Promise<void> {
    try {
      await this.request(
        "activateWalletAddress",
        "POST",
        `/wallet-addresses/${encodeURIComponent(walletAddressId)}/activate`,
      );
    } catch (err) {
      if (err instanceof RhyzaApiError && err.status === 409) return;
      throw err;
    }
  }

  async deactivateWalletAddress(walletAddressId: string): Promise<void> {
    try {
      await this.request(
        "deactivateWalletAddress",
        "POST",
        `/wallet-addresses/${encodeURIComponent(walletAddressId)}/deactivate`,
      );
    } catch (err) {
      if (err instanceof RhyzaApiError && err.status === 409) return;
      throw err;
    }
  }

  async registerWalletAddressKey(
    walletAddressId: string,
    jwk: RhyzaEd25519Jwk,
  ): Promise<{ id: string }> {
    const { bodyText } = await this.request(
      "registerWalletAddressKey",
      "POST",
      `/wallet-addresses/${encodeURIComponent(walletAddressId)}/keys`,
      toJsonPayload(jwk),
    );
    const parsed = parseJsonObject(bodyText);
    return { id: readRequiredString(parsed, "id") };
  }

  async revokeWalletAddressKey(
    walletAddressId: string,
    keyId: string,
  ): Promise<void> {
    await this.request(
      "revokeWalletAddressKey",
      "POST",
      `/wallet-addresses/${encodeURIComponent(walletAddressId)}/keys/${encodeURIComponent(keyId)}/revoke`,
    );
  }

  async ensurePeer(
    input: RhyzaPeerCreateRequest,
  ): Promise<{ id: string; created: boolean }> {
    try {
      const { bodyText } = await this.request(
        "createPeer",
        "POST",
        "/peers",
        toJsonPayload(input),
      );
      const parsed = parseJsonObject(bodyText);
      return { id: readStringField(parsed, "id") ?? input.id, created: true };
    } catch (err) {
      if (err instanceof RhyzaApiError && err.status === 409) {
        return { id: input.id, created: false };
      }
      throw err;
    }
  }

  async depositLiquidity(
    input: RhyzaLiquidityDepositRequest,
  ): Promise<{ id: string }> {
    const { bodyText } = await this.request(
      "depositLiquidity",
      "POST",
      "/liquidity/deposit",
      toJsonPayload(input),
    );
    const parsed = parseJsonObject(bodyText);
    return { id: readRequiredString(parsed, "id") };
  }

  async setExchangeRate(input: RhyzaFxRateSetRequest): Promise<void> {
    await this.request(
      "setExchangeRate",
      "POST",
      "/rates",
      toJsonPayload(input),
    );
  }

  async createPaymentIntent(
    input: RhyzaPaymentIntentCreateRequest,
  ): Promise<RhyzaPaymentIntentCreateResponse> {
    const { bodyText } = await this.request(
      "createPaymentIntent",
      "POST",
      "/payment-intents",
      toJsonPayload(input),
    );
    const parsed = parseJsonObject(bodyText);
    const res: RhyzaPaymentIntentCreateResponse = {
      id: readRequiredString(parsed, "id"),
    };
    const openPaymentsUrl = readStringField(parsed, "openPaymentsUrl");
    if (openPaymentsUrl) res.openPaymentsUrl = openPaymentsUrl;
    return res;
  }

  async getPaymentIntent(intentId: string): Promise<RhyzaPaymentIntent> {
    const { bodyText } = await this.request(
      "getPaymentIntent",
      "GET",
      `/payment-intents/${encodeURIComponent(intentId)}`,
    );
    return parsePaymentIntent(parseJsonObject(bodyText));
  }

  async listPaymentIntents(): Promise<RhyzaPaymentIntent[]> {
    const { bodyText } = await this.request(
      "listPaymentIntents",
      "GET",
      "/payment-intents",
    );
    const parsed = parseJsonObject(bodyText);
    const items = readArrayField(parsed, "result") ?? [];
    const intents: RhyzaPaymentIntent[] = [];
    for (const item of items) {
      if (isJsonObject(item)) intents.push(parsePaymentIntent(item));
    }
    return intents;
  }

  async completePaymentIntent(
    intentId: string,
    reason?: string,
  ): Promise<{ id: string; state: string }> {
    const payload: JsonObject = {};
    if (reason) payload.reason = reason;
    const { bodyText } = await this.request(
      "completePaymentIntent",
      "POST",
      `/payment-intents/${encodeURIComponent(intentId)}/complete`,
      payload,
    );
    const parsed = parseJsonObject(bodyText);
    return {
      id: readRequiredString(parsed, "id"),
      state: readStringField(parsed, "state") ?? "COMPLETED",
    };
  }

  async createQuote(input: RhyzaQuoteCreateRequest): Promise<RhyzaQuote> {
    const { bodyText } = await this.request(
      "createQuote",
      "POST",
      "/quotes",
      toJsonPayload(input),
    );
    return parseQuote(parseJsonObject(bodyText));
  }

  async getQuote(intentId: string, quoteId: string): Promise<RhyzaQuote> {
    const { bodyText } = await this.request(
      "getQuote",
      "GET",
      `/payment-intents/${encodeURIComponent(intentId)}/quotes/${encodeURIComponent(quoteId)}`,
    );
    return parseQuote(parseJsonObject(bodyText));
  }

  async createPayment(
    input: RhyzaPaymentCreateRequest,
  ): Promise<RhyzaPaymentCreateResponse> {
    const { bodyText } = await this.request(
      "createPayment",
      "POST",
      "/payments",
      toJsonPayload(input),
    );
    const parsed = parseJsonObject(bodyText);
    return {
      id: readRequiredString(parsed, "id"),
      paymentIntentId: readRequiredString(parsed, "paymentIntentId"),
    };
  }

  async getPayment(intentId: string, paymentId: string): Promise<RhyzaPayment> {
    const { bodyText } = await this.request(
      "getPayment",
      "GET",
      `/payment-intents/${encodeURIComponent(intentId)}/payments/${encodeURIComponent(paymentId)}`,
    );
    return parsePayment(parseJsonObject(bodyText));
  }

  async listPayments(): Promise<RhyzaPayment[]> {
    const { bodyText } = await this.request("listPayments", "GET", "/payments");
    const parsed = parseJsonObject(bodyText);
    const items = readArrayField(parsed, "result") ?? [];
    const payments: RhyzaPayment[] = [];
    for (const item of items) {
      if (isJsonObject(item)) payments.push(parsePayment(item));
    }
    return payments;
  }

  async approvePayment(
    intentId: string,
    paymentId: string,
  ): Promise<{ id: string; state: string }> {
    const { bodyText } = await this.request(
      "approvePayment",
      "POST",
      `/payment-intents/${encodeURIComponent(intentId)}/payments/${encodeURIComponent(paymentId)}/approve`,
    );
    const parsed = parseJsonObject(bodyText);
    return {
      id: readRequiredString(parsed, "id"),
      state: readStringField(parsed, "state") ?? "APPROVED",
    };
  }

  async cancelPayment(
    intentId: string,
    paymentId: string,
    reason?: string,
  ): Promise<{ id: string }> {
    const payload: JsonObject = {};
    if (reason) payload.reason = reason;
    const { bodyText } = await this.request(
      "cancelPayment",
      "POST",
      `/payment-intents/${encodeURIComponent(intentId)}/payments/${encodeURIComponent(paymentId)}/cancel`,
      payload,
    );
    const parsed = parseJsonObject(bodyText);
    return { id: readRequiredString(parsed, "id") };
  }

  async revokeGrant(grantId: string): Promise<void> {
    await this.request(
      "revokeGrant",
      "POST",
      `/grants/${encodeURIComponent(grantId)}/revoke`,
    );
  }
}
