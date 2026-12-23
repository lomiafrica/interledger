import { randomBytes, randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import {
  PublicUrlRejectedError,
  RemoteResourceFetchError,
  createSafePublicFetch,
} from "../http/safe-url.js";
import {
  ILP_TYPE_PREPARE,
  decodeIlpPrepare,
  deriveSandboxStreamCredentials,
  deriveStandardStreamPacketFulfillment,
  encodeIlpFulfill,
  encodeIlpReject,
  verifyPreimageMatchesCondition,
} from "../ilp/oer-packet.js";
import {
  parseJsonObject,
  readBooleanField,
  readNumberField,
  readNumericTextOrNumber,
  readObjectField,
  readRequiredString,
  readStringField,
  type JsonObject,
} from "../json.js";
import { computeCorridorQuote, parseMinorUnits } from "../money.js";
import { verifyIdpSecretHeader } from "../rhyza/idp-client.js";
import { verifyAdminRequestSignature } from "../rhyza/signing.js";
import type {
  RhyzaAsset,
  RhyzaEd25519Jwk,
  RhyzaPaymentIntentState,
  RhyzaPaymentState,
  RhyzaPeerHttpConfig,
  RhyzaWebhookType,
} from "../types.js";
import {
  assertValidCollectPathName,
  extractPathNameFromAddress,
} from "../wallet-address.js";
import { signWebhookPayload } from "../webhooks/signature.js";

interface StoredWalletAddress {
  id: string;
  pathName: string;
  publicName: string;
  assetCode: string;
  assetScale: number;
  isActive: boolean;
  keys: Array<{ id: string; jwk: RhyzaEd25519Jwk; revoked: boolean }>;
}

interface StoredPeer {
  id: string;
  name: string;
  assetCode: string;
  assetScale: number;
  ilpStaticAddress: string;
  http: RhyzaPeerHttpConfig;
  isActive: boolean;
  liquidityMinor: number;
}

interface StoredIntent {
  id: string;
  walletAddressId: string;
  walletAddressUrl: string;
  assetCode: string;
  assetScale: number;
  incomingAmountMinor?: number;
  receivedAmountMinor: number;
  state: RhyzaPaymentIntentState;
  expiresAt?: string;
  metadata?: JsonObject;
  createdAt: string;
}

interface StoredQuote {
  id: string;
  paymentIntentId: string;
  paymentIntentUrl?: string;
  senderWalletAddressId: string;
  senderWalletAddressUrl: string;
  senderAssetCode: string;
  senderAssetScale: number;
  receiveAssetCode: string;
  receiveAssetScale: number;
  debitAmountMinor: number;
  receiveAmountMinor: number;
  exchangeRate: number;
  state: "COMPLETED";
  expiresAt: string;
  createdAt: string;
}

interface StoredPayment {
  id: string;
  paymentIntentId: string;
  paymentIntentRemoteUrl?: string;
  senderWalletAddressId: string;
  senderWalletAddressUrl: string;
  quoteId?: string;
  debitAmountMinor: number;
  sentAmountMinor: number;
  senderAssetCode: string;
  senderAssetScale: number;
  receiveAmountMinor: number;
  receiveAssetCode: string;
  receiveAssetScale: number;
  state: RhyzaPaymentState;
  failReason?: string;
  metadata?: JsonObject;
  createdAt: string;
}

interface StoredGrant {
  id: string;
  state: "PENDING" | "APPROVED" | "REJECTED" | "REVOKED";
  access: JsonObject[];
  createdAt: string;
}

export interface RhyzaTwinOptions {
  nodeName: string;
  ilpAddress: string;
  webhookUrl?: string;
  webhookSecret?: string;
  fxPullRatesUrl?: string;
  adminHmacSecret?: string;
  idpSecret?: string;
  host?: string;
  port?: number;
  publicFetchImpl?: typeof fetch;
  trustedInternalOrigins?: ReadonlyArray<string>;
}

function hasGnapAccess(
  accessList: ReadonlyArray<JsonObject>,
  requiredType: string,
  requiredAction: string,
): boolean {
  for (const item of accessList) {
    if (readStringField(item, "type") !== requiredType) continue;
    const rawActions = item.actions;
    if (rawActions === undefined) return true;
    if (
      Array.isArray(rawActions) &&
      rawActions.some((act) => act === requiredAction)
    ) {
      return true;
    }
  }
  return false;
}

const MAX_TWIN_RECORDS = 2_000;

function setBounded<TKey, TVal>(
  map: Map<TKey, TVal>,
  key: TKey,
  val: TVal,
  maxEntries = MAX_TWIN_RECORDS,
): void {
  if (!map.has(key) && map.size >= maxEntries) {
    const oldestKey = map.keys().next().value;
    if (oldestKey !== undefined) {
      map.delete(oldestKey);
    }
  }
  map.set(key, val);
}

function isClientInputValidationError(message: string): boolean {
  return (
    message === "Invalid JSON payload" ||
    message === "Expected a JSON object payload" ||
    message === "Request payload exceeds 1 MB limit" ||
    message.startsWith('Missing or empty string field "') ||
    message.startsWith("Wallet address ") ||
    message.startsWith("Invalid integer minor-unit amount:") ||
    message.startsWith("Minor unit amount ")
  );
}

function readHeader(req: IncomingMessage, name: string): string | undefined {
  const val = req.headers[name.toLowerCase()];
  if (Array.isArray(val)) return val.join(", ");
  return val;
}

async function readBodyBuffer(
  req: IncomingMessage,
  maxBytes = 1_048_576,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new Error("Request payload exceeds 1 MB limit");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function writeBinary(
  res: ServerResponse,
  status: number,
  payload: Uint8Array,
): void {
  res.writeHead(status, {
    "content-type": "application/octet-stream",
    "content-length": String(payload.byteLength),
  });
  res.end(Buffer.from(payload));
}

function writeJson<TPayload>(
  res: ServerResponse,
  status: number,
  payload?: TPayload,
): void {
  if (payload === undefined) {
    res.writeHead(status);
    res.end();
    return;
  }
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": String(Buffer.byteLength(body)),
  });
  res.end(body);
}

/**
 * Lightweight, spec-faithful HTTP implementation of a Rhyza instance
 * (`admin-api-service` + `open-payments-resource-service` + `idp-interaction-service` +
 * `ilp-connector-service` + `notifications-event-handler-service`).
 *
 * Allows full two-peer cross-currency Interledger corridor testing (Node A <-> Node B)
 * on localhost in milliseconds without spinning up 20 MongoDB/Kafka/gRPC containers.
 */
export class RhyzaTwinNode {
  readonly nodeName: string;
  readonly ilpAddress: string;
  private webhookUrl: string;
  private webhookSecret: string;
  private fxPullRatesUrl: string;
  private readonly adminHmacSecret: string;
  private readonly idpSecret: string;
  private readonly host: string;
  private readonly requestedPort: number;

  private server: Server | null = null;
  private boundPort = 0;

  private readonly assets = new Map<string, RhyzaAsset>();
  private readonly walletsById = new Map<string, StoredWalletAddress>();
  private readonly walletIdByPath = new Map<string, string>();
  private readonly peers = new Map<string, StoredPeer>();
  private readonly pushedRates = new Map<
    string,
    { rate: number; expiresAtMs: number }
  >();
  private readonly intents = new Map<string, StoredIntent>();
  private readonly quotes = new Map<string, StoredQuote>();
  private readonly payments = new Map<string, StoredPayment>();
  private readonly grants = new Map<string, StoredGrant>();
  private readonly gnapTokens = new Map<
    string,
    {
      id: string;
      grantId: string;
      access: JsonObject[];
      expiresAtMs: number;
      revoked: boolean;
    }
  >();
  private readonly gnapContinuationTokens = new Map<
    string,
    { grantId: string; expiresAtMs: number }
  >();
  private readonly continuationTokenByGrantId = new Map<string, string>();
  private readonly trustedInternalOrigins = new Set<string>();
  private readonly strictPublicFetch: typeof fetch;
  private readonly siblingAwareFetch: typeof fetch;
  private readonly webhookTasks = new Set<Promise<void>>();

  constructor(options: RhyzaTwinOptions) {
    this.nodeName = options.nodeName;
    this.ilpAddress = options.ilpAddress;
    this.webhookUrl = options.webhookUrl ?? "";
    this.webhookSecret = options.webhookSecret ?? "";
    this.fxPullRatesUrl = options.fxPullRatesUrl ?? "";
    this.adminHmacSecret = options.adminHmacSecret ?? "";
    this.idpSecret = options.idpSecret ?? "idp-secret";
    this.host = options.host ?? "127.0.0.1";
    this.requestedPort = options.port ?? 0;
    for (const origin of options.trustedInternalOrigins ?? []) {
      this.trustedInternalOrigins.add(origin.replace(/\/+$/, ""));
    }
    this.strictPublicFetch = options.publicFetchImpl ?? createSafePublicFetch();
    this.siblingAwareFetch =
      options.publicFetchImpl ??
      createSafePublicFetch({
        trustedInternalOrigins: this.trustedInternalOrigins,
      });
  }

  get baseUrl(): string {
    return `http://${this.host}:${this.boundPort}`;
  }

  addTrustedInternalOrigin(origin: string): void {
    this.trustedInternalOrigins.add(origin.replace(/\/+$/, ""));
  }

  setWebhookTarget(url: string, secret = ""): void {
    this.webhookUrl = url;
    this.webhookSecret = secret;
  }

  setFxPullRatesUrl(url: string): void {
    this.fxPullRatesUrl = url;
  }

  seedInteractiveGrant(
    grantId: string,
    access: JsonObject[] = [],
  ): StoredGrant {
    const grant: StoredGrant = {
      id: grantId,
      state: "PENDING",
      access,
      createdAt: new Date().toISOString(),
    };
    this.grants.set(grantId, grant);
    return { ...grant };
  }

  getGrantState(grantId: string): string | undefined {
    return this.grants.get(grantId)?.state;
  }

  async flushWebhooks(): Promise<void> {
    while (this.webhookTasks.size > 0) {
      await Promise.all(Array.from(this.webhookTasks));
    }
  }

  private enqueueWebhook(type: RhyzaWebhookType, data: JsonObject): void {
    if (!this.webhookUrl) return;
    const envelope = {
      id: randomUUID(),
      type,
      data,
    };
    const rawBody = JSON.stringify(envelope);

    const task = (async () => {
      const maxAttempts = 3;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        const headers = new Headers({
          "content-type": "application/json",
        });
        if (this.webhookSecret.length > 0) {
          headers.set(
            "x-rhyza-webhook-signature",
            signWebhookPayload(rawBody, this.webhookSecret),
          );
        }
        try {
          const response = await fetch(this.webhookUrl, {
            method: "POST",
            headers,
            body: rawBody,
          });
          if (response.ok) return;
          const retryable = response.status >= 500 || response.status === 429;
          if (!retryable || attempt === maxAttempts) return;
        } catch {
          if (attempt === maxAttempts) return;
        }
        await new Promise<void>((r) => {
          setTimeout(r, 25 * attempt);
        });
      }
    })();

    this.webhookTasks.add(task);
    void task.finally(() => {
      this.webhookTasks.delete(task);
    });
  }

  private async resolveRate(
    sourceAsset: string,
    destAsset: string,
    peerId?: string,
  ): Promise<number> {
    const src = sourceAsset.toUpperCase();
    const dst = destAsset.toUpperCase();
    if (src === dst) return 1;

    const peerKey = peerId ? `${src}:${dst}:${peerId}` : "";
    const globalKey = `${src}:${dst}:*`;
    const now = Date.now();

    if (peerKey) {
      const cachedPeer = this.pushedRates.get(peerKey);
      if (cachedPeer && cachedPeer.expiresAtMs > now) return cachedPeer.rate;
    }
    const cachedGlobal = this.pushedRates.get(globalKey);
    if (cachedGlobal && cachedGlobal.expiresAtMs > now)
      return cachedGlobal.rate;

    if (this.fxPullRatesUrl) {
      const pullUrl = new URL(this.fxPullRatesUrl);
      pullUrl.searchParams.set("base", src);
      if (peerId) pullUrl.searchParams.set("peerId", peerId);
      const res = await fetch(pullUrl.toString(), {
        headers: { accept: "application/json" },
      });
      if (res.ok) {
        const body = parseJsonObject(await res.text());
        const ratesObj = readObjectField(body, "rates");
        const pulled = ratesObj ? readNumberField(ratesObj, dst) : undefined;
        if (pulled !== undefined && pulled > 0) {
          return pulled;
        }
      }
    }

    throw new Error(
      `No FX rate configured on ${this.nodeName} for ${src} -> ${dst}`,
    );
  }

  async start(): Promise<void> {
    this.server = createServer(async (req, res) => {
      await this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      this.server?.once("error", reject);
      this.server?.listen(this.requestedPort, this.host, () => {
        this.server?.removeListener("error", reject);
        resolve();
      });
    });

    const addr = this.server.address();
    // SAFETY: Bound TCP server returns AddressInfo.
    this.boundPort = (addr as AddressInfo).port;
  }

  async stop(): Promise<void> {
    await this.flushWebhooks();
    if (!this.server) return;
    await new Promise<void>((resolve, reject) => {
      this.server?.close((err) => (err ? reject(err) : resolve()));
    });
    this.server = null;
  }

  private async handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    try {
      const method = (req.method ?? "GET").toUpperCase();
      const safeReqTarget = `/${(req.url ?? "/").replace(/^\/+/, "")}`;
      const url = new URL(safeReqTarget, this.baseUrl);
      const pathname = url.pathname.replace(/\/+$/, "") || "/";
      const rawBuffer =
        method === "POST" || method === "PUT"
          ? await readBodyBuffer(req)
          : Buffer.alloc(0);
      const rawBody =
        rawBuffer.length > 0 && rawBuffer[0] !== ILP_TYPE_PREPARE
          ? rawBuffer.toString("utf8")
          : "";

      // Optional HMAC check on Admin routes when configured
      const isAdminRoute =
        pathname === "/assets" ||
        pathname.startsWith("/wallet-addresses") ||
        pathname.startsWith("/peers") ||
        pathname === "/liquidity/deposit" ||
        pathname === "/rates" ||
        pathname.startsWith("/payment-intents") ||
        pathname === "/quotes" ||
        pathname.startsWith("/payments") ||
        pathname.startsWith("/grants");

      if (isAdminRoute && this.adminHmacSecret.length > 0) {
        const ok = verifyAdminRequestSignature({
          secret: this.adminHmacSecret,
          method,
          pathname,
          rawBody,
          timestampHeader: readHeader(req, "x-rhyza-timestamp"),
          signatureHeader: readHeader(req, "x-rhyza-signature"),
        });
        if (!ok) {
          writeJson(res, 401, { error: "Invalid Admin API HMAC signature" });
          return;
        }
      }

      // --- ASSETS ---
      if (method === "POST" && pathname === "/assets") {
        const body = parseJsonObject(rawBody);
        const code = readRequiredString(body, "code").toUpperCase();
        const scale = readNumberField(body, "scale") ?? 0;
        if (this.assets.has(code)) {
          writeJson(res, 409, { error: `Asset ${code} already exists` });
          return;
        }
        this.assets.set(code, { code, scale });
        writeJson(res, 201, { code });
        return;
      }

      if (method === "GET" && pathname === "/assets") {
        writeJson(res, 200, { assets: Array.from(this.assets.values()) });
        return;
      }

      // --- WALLET ADDRESSES (ADMIN) ---
      if (method === "POST" && pathname === "/wallet-addresses") {
        const body = parseJsonObject(rawBody);
        const pathName = readRequiredString(body, "pathName").toLowerCase();
        try {
          assertValidCollectPathName(pathName);
        } catch (err) {
          writeJson(res, 400, {
            error: err instanceof Error ? err.message : String(err),
          });
          return;
        }
        if (this.walletIdByPath.has(pathName)) {
          writeJson(res, 409, {
            error: `Wallet address ${pathName} already exists`,
          });
          return;
        }
        const assetCode = readRequiredString(body, "assetCode").toUpperCase();
        const asset = this.assets.get(assetCode);
        if (!asset) {
          writeJson(res, 400, {
            error: `Asset ${assetCode} must be created first`,
          });
          return;
        }
        const id = randomUUID();
        const wallet: StoredWalletAddress = {
          id,
          pathName,
          publicName: readRequiredString(body, "publicName"),
          assetCode,
          assetScale: asset.scale,
          isActive: readBooleanField(body, "isActive") ?? true,
          keys: [],
        };
        this.walletsById.set(id, wallet);
        this.walletIdByPath.set(pathName, id);
        writeJson(res, 201, { id, address: `${this.baseUrl}/${pathName}` });
        return;
      }

      const walletActionMatch =
        /^\/wallet-addresses\/([^/]+)\/(activate|deactivate)$/.exec(pathname);
      if (method === "POST" && walletActionMatch?.[1] && walletActionMatch[2]) {
        const wallet = this.walletsById.get(
          decodeURIComponent(walletActionMatch[1]),
        );
        if (!wallet) {
          writeJson(res, 404, { error: "Wallet address not found" });
          return;
        }
        const shouldActivate = walletActionMatch[2] === "activate";
        if (wallet.isActive === shouldActivate) {
          writeJson(res, 409, {
            error: "Wallet address already in requested state",
          });
          return;
        }
        wallet.isActive = shouldActivate;
        writeJson(res, 204);
        return;
      }

      const walletKeyAddMatch = /^\/wallet-addresses\/([^/]+)\/keys$/.exec(
        pathname,
      );
      if (method === "POST" && walletKeyAddMatch?.[1]) {
        const wallet = this.walletsById.get(
          decodeURIComponent(walletKeyAddMatch[1]),
        );
        if (!wallet) {
          writeJson(res, 404, { error: "Wallet address not found" });
          return;
        }
        const body = parseJsonObject(rawBody);
        const jwk: RhyzaEd25519Jwk = {
          kid: readRequiredString(body, "kid"),
          alg: "EdDSA",
          kty: "OKP",
          crv: "Ed25519",
          x: readRequiredString(body, "x"),
        };
        if (readStringField(body, "use") === "sig") jwk.use = "sig";
        const keyRecordId = randomUUID();
        wallet.keys.push({ id: keyRecordId, jwk, revoked: false });
        writeJson(res, 201, { id: keyRecordId });
        return;
      }

      const walletKeyRevokeMatch =
        /^\/wallet-addresses\/([^/]+)\/keys\/([^/]+)\/revoke$/.exec(pathname);
      if (
        method === "POST" &&
        walletKeyRevokeMatch?.[1] &&
        walletKeyRevokeMatch[2]
      ) {
        const wallet = this.walletsById.get(
          decodeURIComponent(walletKeyRevokeMatch[1]),
        );
        const keyEntry = wallet?.keys.find(
          (k) => k.id === decodeURIComponent(walletKeyRevokeMatch[2] ?? ""),
        );
        if (!keyEntry) {
          writeJson(res, 404, { error: "Key not found" });
          return;
        }
        keyEntry.revoked = true;
        writeJson(res, 204);
        return;
      }

      // --- PEERS & LIQUIDITY ---
      if (method === "POST" && pathname === "/peers") {
        const body = parseJsonObject(rawBody);
        const id = readRequiredString(body, "id");
        if (this.peers.has(id)) {
          writeJson(res, 409, { error: `Peer ${id} already exists` });
          return;
        }
        const httpObj = readObjectField(body, "http") ?? {};
        const outObj = readObjectField(httpObj, "outgoing") ?? {};
        const inObj = readObjectField(httpObj, "incoming") ?? {};
        const peer: StoredPeer = {
          id,
          name: readRequiredString(body, "name"),
          assetCode: readRequiredString(body, "assetCode").toUpperCase(),
          assetScale: readNumberField(body, "assetScale") ?? 0,
          ilpStaticAddress: readRequiredString(body, "ilpStaticAddress"),
          http: {
            outgoing: {
              endpoint: readRequiredString(outObj, "endpoint"),
              callbackEndpoint: readStringField(outObj, "callbackEndpoint"),
              authToken: readRequiredString(outObj, "authToken"),
            },
            incoming: {
              authToken: readRequiredString(inObj, "authToken"),
            },
          },
          isActive: readBooleanField(body, "isActive") ?? true,
          liquidityMinor: 0,
        };
        this.peers.set(id, peer);
        writeJson(res, 201, { id });
        return;
      }

      if (method === "POST" && pathname === "/liquidity/deposit") {
        const body = parseJsonObject(rawBody);
        const peerId = readRequiredString(body, "peerId");
        const peer = this.peers.get(peerId);
        if (!peer) {
          writeJson(res, 404, { error: `Peer ${peerId} not found` });
          return;
        }
        const amountRaw = readNumericTextOrNumber(body, "amount") ?? 0;
        peer.liquidityMinor += parseMinorUnits(amountRaw);
        writeJson(res, 200, { id: randomUUID() });
        return;
      }

      // --- RATES (PUSH) ---
      if (method === "POST" && pathname === "/rates") {
        const body = parseJsonObject(rawBody);
        const src = readRequiredString(body, "sourceAssetCode").toUpperCase();
        const dst = readRequiredString(
          body,
          "destinationAssetCode",
        ).toUpperCase();
        const rate = readNumberField(body, "rate") ?? 0;
        const ttl = readNumberField(body, "rateTtlSecs") ?? 0;
        const peerId = readStringField(body, "peerId");
        if (rate <= 0 || ttl <= 0) {
          writeJson(res, 400, {
            error: "rate and rateTtlSecs must be greater than 0",
          });
          return;
        }
        const key = peerId ? `${src}:${dst}:${peerId}` : `${src}:${dst}:*`;
        this.pushedRates.set(key, {
          rate,
          expiresAtMs: Date.now() + ttl * 1000,
        });
        writeJson(res, 204);
        return;
      }

      // --- PAYMENT INTENTS (ADMIN) ---
      if (method === "POST" && pathname === "/payment-intents") {
        const body = parseJsonObject(rawBody);
        const walletAddressInput = readRequiredString(body, "walletAddress");
        const pathName = extractPathNameFromAddress(walletAddressInput);
        const walletId = this.walletIdByPath.get(pathName);
        const wallet = walletId ? this.walletsById.get(walletId) : undefined;
        if (!wallet || !wallet.isActive) {
          writeJson(res, 404, {
            error: `Wallet address '${walletAddressInput}' not found`,
          });
          return;
        }
        const id = readStringField(body, "id") ?? randomUUID();
        const incomingRaw = readNumericTextOrNumber(body, "incomingAmount");
        const intent: StoredIntent = {
          id,
          walletAddressId: wallet.id,
          walletAddressUrl: `${this.baseUrl}/${wallet.pathName}`,
          assetCode: wallet.assetCode,
          assetScale: wallet.assetScale,
          incomingAmountMinor:
            incomingRaw !== undefined
              ? parseMinorUnits(incomingRaw)
              : undefined,
          receivedAmountMinor: 0,
          state: "PENDING",
          expiresAt: readStringField(body, "expiresAt"),
          metadata: readObjectField(body, "metadata"),
          createdAt: new Date().toISOString(),
        };
        this.intents.set(id, intent);

        const webhookData: JsonObject = {
          id: intent.id,
          walletAddressId: intent.walletAddressId,
          createdAt: intent.createdAt,
          receivedAmount: {
            value: 0,
            assetCode: intent.assetCode,
            assetScale: intent.assetScale,
          },
          state: intent.state,
        };
        if (intent.expiresAt) webhookData.expiresAt = intent.expiresAt;
        if (intent.incomingAmountMinor !== undefined) {
          webhookData.incomingAmount = {
            value: intent.incomingAmountMinor,
            assetCode: intent.assetCode,
            assetScale: intent.assetScale,
          };
        }
        if (intent.metadata) webhookData.metadata = intent.metadata;
        this.enqueueWebhook("payment_intent.created", webhookData);

        writeJson(res, 201, {
          id: intent.id,
          openPaymentsUrl: `${this.baseUrl}/incoming-payments/${intent.id}`,
        });
        return;
      }

      if (method === "GET" && pathname === "/payment-intents") {
        const result = Array.from(this.intents.values(), (i) =>
          this.formatAdminIntent(i),
        );
        writeJson(res, 200, {
          result,
          pagination: { hasNextPage: false, hasPreviousPage: false },
        });
        return;
      }

      const intentGetMatch = /^\/payment-intents\/([^/]+)$/.exec(pathname);
      if (method === "GET" && intentGetMatch?.[1]) {
        const intent = this.intents.get(decodeURIComponent(intentGetMatch[1]));
        if (!intent) {
          writeJson(res, 404, { error: "Payment intent not found" });
          return;
        }
        writeJson(res, 200, this.formatAdminIntent(intent));
        return;
      }

      const intentCompleteMatch = /^\/payment-intents\/([^/]+)\/complete$/.exec(
        pathname,
      );
      if (method === "POST" && intentCompleteMatch?.[1]) {
        const intent = this.intents.get(
          decodeURIComponent(intentCompleteMatch[1]),
        );
        if (!intent) {
          writeJson(res, 404, { error: "Payment intent not found" });
          return;
        }
        intent.state = "COMPLETED";
        writeJson(res, 200, { id: intent.id, state: intent.state });
        return;
      }

      // --- QUOTES (ADMIN) ---
      if (method === "POST" && pathname === "/quotes") {
        const body = parseJsonObject(rawBody);
        const walletAddressInput = readRequiredString(body, "walletAddress");
        const senderPath = extractPathNameFromAddress(walletAddressInput);
        const senderWalletId = this.walletIdByPath.get(senderPath);
        const senderWallet = senderWalletId
          ? this.walletsById.get(senderWalletId)
          : undefined;
        if (!senderWallet || !senderWallet.isActive) {
          writeJson(res, 404, {
            error: `Wallet address '${walletAddressInput}' not found`,
          });
          return;
        }

        const intentUrl = readStringField(body, "paymentIntentUrl");
        const directIntentId = readStringField(body, "paymentIntentId");

        let targetIntentId = directIntentId ?? "";
        let receiveAssetCode = senderWallet.assetCode;
        let receiveAssetScale = senderWallet.assetScale;
        let intentIncomingMinor: number | undefined;

        if (intentUrl) {
          let parsedIntentUrl: URL;
          try {
            parsedIntentUrl = new URL(intentUrl);
          } catch {
            writeJson(res, 400, { error: "Invalid paymentIntentUrl" });
            return;
          }
          const idFromPath = parsedIntentUrl.pathname.split("/").pop() ?? "";
          targetIntentId = idFromPath;

          if (parsedIntentUrl.origin === this.baseUrl) {
            const localIntent = this.intents.get(idFromPath);
            if (!localIntent) {
              writeJson(res, 404, { error: "Local payment intent not found" });
              return;
            }
            receiveAssetCode = localIntent.assetCode;
            receiveAssetScale = localIntent.assetScale;
            intentIncomingMinor = localIntent.incomingAmountMinor;
          } else {
            const remoteOutcome = await this.fetchRemoteIncomingPayment(
              intentUrl,
              true,
            );
            if (remoteOutcome.kind === "rejected_url") {
              writeJson(res, 400, {
                error:
                  "Invalid paymentIntentUrl: must be an https:// URL on a public host",
              });
              return;
            }
            if (remoteOutcome.kind === "not_found") {
              writeJson(res, 404, {
                error: "Remote incoming payment not found",
              });
              return;
            }
            if (remoteOutcome.kind === "unavailable") {
              writeJson(res, 502, {
                error:
                  "Unable to retrieve valid remote Open Payments incoming payment",
              });
              return;
            }
            if (remoteOutcome.assetCode) {
              receiveAssetCode = remoteOutcome.assetCode;
              receiveAssetScale = remoteOutcome.assetScale ?? 0;
            }
            if (remoteOutcome.incomingAmountMinor !== undefined) {
              intentIncomingMinor = remoteOutcome.incomingAmountMinor;
            }
          }
        } else if (directIntentId) {
          const localIntent = this.intents.get(directIntentId);
          if (!localIntent) {
            writeJson(res, 404, { error: "Payment intent not found" });
            return;
          }
          receiveAssetCode = localIntent.assetCode;
          receiveAssetScale = localIntent.assetScale;
          intentIncomingMinor = localIntent.incomingAmountMinor;
        }

        const firstPeer = Array.from(this.peers.values())[0];
        let rate: number;
        try {
          rate = await this.resolveRate(
            senderWallet.assetCode,
            receiveAssetCode,
            firstPeer?.id,
          );
        } catch {
          writeJson(res, 400, {
            error: "Unsupported quote currency pair",
          });
          return;
        }

        const rawDebit = readNumericTextOrNumber(body, "debitAmount");
        const rawReceive = readNumericTextOrNumber(body, "receiveAmount");
        const fixedDebitMinor =
          rawDebit !== undefined ? parseMinorUnits(rawDebit) : undefined;
        const fixedReceiveMinor =
          rawReceive !== undefined
            ? parseMinorUnits(rawReceive)
            : fixedDebitMinor === undefined
              ? intentIncomingMinor
              : undefined;

        const computed = computeCorridorQuote({
          sourceAssetCode: senderWallet.assetCode,
          sourceAssetScale: senderWallet.assetScale,
          destinationAssetCode: receiveAssetCode,
          destinationAssetScale: receiveAssetScale,
          midMarketRateMajor: rate,
          spreadBps: 0,
          fixedDebitMinor,
          fixedReceiveMinor,
        });

        const quoteId = readStringField(body, "id") ?? randomUUID();
        const now = new Date();
        const quote: StoredQuote = {
          id: quoteId,
          paymentIntentId: targetIntentId,
          paymentIntentUrl: intentUrl,
          senderWalletAddressId: senderWallet.id,
          senderWalletAddressUrl: `${this.baseUrl}/${senderWallet.pathName}`,
          senderAssetCode: senderWallet.assetCode,
          senderAssetScale: senderWallet.assetScale,
          receiveAssetCode,
          receiveAssetScale,
          debitAmountMinor: computed.debitAmountMinor,
          receiveAmountMinor: computed.receiveAmountMinor,
          exchangeRate: computed.effectiveRateMajor,
          state: "COMPLETED",
          createdAt: now.toISOString(),
          expiresAt: new Date(now.getTime() + 300_000).toISOString(),
        };
        this.quotes.set(quoteId, quote);

        writeJson(res, 201, this.formatQuote(quote));
        return;
      }

      const quoteGetMatch =
        /^\/payment-intents\/([^/]+)\/quotes\/([^/]+)$/.exec(pathname);
      if (method === "GET" && quoteGetMatch?.[2]) {
        const quote = this.quotes.get(decodeURIComponent(quoteGetMatch[2]));
        if (!quote) {
          writeJson(res, 404, { error: "Quote not found" });
          return;
        }
        writeJson(res, 200, this.formatQuote(quote));
        return;
      }

      // --- PAYMENTS (ADMIN) ---
      if (method === "POST" && pathname === "/payments") {
        const body = parseJsonObject(rawBody);
        const walletAddressInput = readRequiredString(body, "walletAddress");
        const senderPath = extractPathNameFromAddress(walletAddressInput);
        const senderWalletId = this.walletIdByPath.get(senderPath);
        const senderWallet = senderWalletId
          ? this.walletsById.get(senderWalletId)
          : undefined;
        if (!senderWallet || !senderWallet.isActive) {
          writeJson(res, 404, {
            error: `Wallet address '${walletAddressInput}' not found`,
          });
          return;
        }

        const quoteId = readStringField(body, "quoteId");
        const quote = quoteId ? this.quotes.get(quoteId) : undefined;
        const intentUrl =
          readStringField(body, "paymentIntentUrl") ?? quote?.paymentIntentUrl;
        const paymentIntentId =
          readStringField(body, "paymentIntentId") ??
          quote?.paymentIntentId ??
          randomUUID();
        const rawDebit = readNumericTextOrNumber(body, "debitAmount");
        const debitMinor =
          quote?.debitAmountMinor ??
          (rawDebit !== undefined ? parseMinorUnits(rawDebit) : 0);
        const receiveMinor = quote?.receiveAmountMinor ?? debitMinor;
        const receiveAssetCode =
          quote?.receiveAssetCode ?? senderWallet.assetCode;
        const receiveAssetScale =
          quote?.receiveAssetScale ?? senderWallet.assetScale;

        const paymentId = readStringField(body, "id") ?? randomUUID();
        const payment: StoredPayment = {
          id: paymentId,
          paymentIntentId,
          paymentIntentRemoteUrl: intentUrl,
          senderWalletAddressId: senderWallet.id,
          senderWalletAddressUrl: `${this.baseUrl}/${senderWallet.pathName}`,
          quoteId,
          debitAmountMinor: debitMinor,
          sentAmountMinor: 0,
          senderAssetCode: senderWallet.assetCode,
          senderAssetScale: senderWallet.assetScale,
          receiveAmountMinor: receiveMinor,
          receiveAssetCode,
          receiveAssetScale,
          state: "CREATED",
          metadata: readObjectField(body, "metadata"),
          createdAt: new Date().toISOString(),
        };
        this.payments.set(paymentId, payment);

        // Emit `payment.created` webhook so the FSP can hold funds and call approve/cancel.
        const createdWebhookData: JsonObject = {
          id: payment.id,
          paymentIntentId: payment.paymentIntentId,
          walletAddressId: payment.senderWalletAddressId,
          createdAt: payment.createdAt,
          debitAmount: {
            value: payment.debitAmountMinor,
            assetCode: payment.senderAssetCode,
            assetScale: payment.senderAssetScale,
          },
          sentAmount: {
            value: 0,
            assetCode: payment.senderAssetCode,
            assetScale: payment.senderAssetScale,
          },
          receiveAmount: {
            value: payment.receiveAmountMinor,
            assetCode: payment.receiveAssetCode,
            assetScale: payment.receiveAssetScale,
          },
          state: "CREATED",
        };
        if (payment.paymentIntentRemoteUrl) {
          createdWebhookData.paymentIntentRemoteUrl =
            payment.paymentIntentRemoteUrl;
        }
        if (payment.metadata) createdWebhookData.metadata = payment.metadata;
        this.enqueueWebhook("payment.created", createdWebhookData);

        writeJson(res, 201, {
          id: payment.id,
          paymentIntentId: payment.paymentIntentId,
        });
        return;
      }

      if (method === "GET" && pathname === "/payments") {
        const result = Array.from(this.payments.values(), (p) =>
          this.formatAdminPayment(p),
        );
        writeJson(res, 200, {
          result,
          pagination: { hasNextPage: false, hasPreviousPage: false },
        });
        return;
      }

      const paymentGetMatch =
        /^\/payment-intents\/([^/]+)\/payments\/([^/]+)$/.exec(pathname);
      if (method === "GET" && paymentGetMatch?.[2]) {
        const payment = this.payments.get(
          decodeURIComponent(paymentGetMatch[2]),
        );
        if (!payment) {
          writeJson(res, 404, { error: "Payment not found" });
          return;
        }
        writeJson(res, 200, this.formatAdminPayment(payment));
        return;
      }

      const paymentApproveMatch =
        /^\/payment-intents\/([^/]+)\/payments\/([^/]+)\/approve$/.exec(
          pathname,
        );
      if (method === "POST" && paymentApproveMatch?.[2]) {
        const payment = this.payments.get(
          decodeURIComponent(paymentApproveMatch[2]),
        );
        if (!payment) {
          writeJson(res, 404, { error: "Payment not found" });
          return;
        }
        await this.executeApprovedPayment(payment);
        writeJson(res, 200, { id: payment.id, state: payment.state });
        return;
      }

      const paymentCancelMatch =
        /^\/payment-intents\/([^/]+)\/payments\/([^/]+)\/cancel$/.exec(
          pathname,
        );
      if (method === "POST" && paymentCancelMatch?.[2]) {
        const payment = this.payments.get(
          decodeURIComponent(paymentCancelMatch[2]),
        );
        if (!payment) {
          writeJson(res, 404, { error: "Payment not found" });
          return;
        }
        const body = rawBody.trim().length > 0 ? parseJsonObject(rawBody) : {};
        payment.state = "CANCELLED";
        payment.failReason =
          readStringField(body, "reason") ?? "cancelled_by_ase";
        writeJson(res, 200, { id: payment.id });
        return;
      }

      // --- ILP CONNECTOR PACKET ENDPOINT (`/ilp`, binary OER ILP v4 Prepare 0x0c + JSON) ---
      if (method === "POST" && pathname === "/ilp") {
        const authHeader = readHeader(req, "authorization") ?? "";
        const bearer = authHeader.replace(/^Bearer\s+/i, "").trim();
        const matchingPeer = Array.from(this.peers.values()).find(
          (p) => p.isActive && p.http.incoming.authToken === bearer,
        );
        if (!matchingPeer) {
          if (rawBuffer.length > 0 && rawBuffer[0] === ILP_TYPE_PREPARE) {
            writeBinary(
              res,
              401,
              encodeIlpReject({
                code: "F00",
                triggeredBy: this.ilpAddress,
                message: "Unauthorized ILP peer token",
                data: Buffer.alloc(0),
              }),
            );
          } else {
            writeJson(res, 401, { error: "Unauthorized ILP peer packet" });
          }
          return;
        }

        if (rawBuffer.length > 0 && rawBuffer[0] === ILP_TYPE_PREPARE) {
          const prepare = decodeIlpPrepare(rawBuffer);
          if (prepare.expiresAt.getTime() <= Date.now()) {
            writeBinary(
              res,
              200,
              encodeIlpReject({
                code: "R00",
                triggeredBy: this.ilpAddress,
                message: "ILP Prepare packet expired",
                data: Buffer.alloc(0),
              }),
            );
            return;
          }

          // Respond cleanly to Rafiki / ILP connector `peer.config` CCP route probes
          if (prepare.destination === "peer.config") {
            const ccpReply = Buffer.from(
              JSON.stringify({ address: this.ilpAddress }),
              "utf8",
            );
            writeBinary(
              res,
              200,
              encodeIlpReject({
                code: "F02",
                triggeredBy: this.ilpAddress,
                message: "CCP peer.config acknowledged",
                data: ccpReply,
              }),
            );
            return;
          }

          const destSegments = prepare.destination.split(".");
          // Accept `g.lomi.<intentId>` or `private.rhyza.lomi.<intentId>` (with optional trailing STREAM connection tag)
          let intent: StoredIntent | undefined;
          for (let si = destSegments.length - 1; si >= 0; si -= 1) {
            const seg = destSegments[si] ?? "";
            const found = this.intents.get(seg);
            if (found) {
              intent = found;
              break;
            }
          }
          if (!intent || intent.state === "EXPIRED") {
            writeBinary(
              res,
              200,
              encodeIlpReject({
                code: "F02",
                triggeredBy: this.ilpAddress,
                message: "Unreachable destination incoming payment",
                data: Buffer.alloc(0),
              }),
            );
            return;
          }

          const derived = deriveSandboxStreamCredentials(
            this.idpSecret,
            this.ilpAddress,
            intent.id,
          );
          const stdStreamFulfillment = deriveStandardStreamPacketFulfillment(
            derived.sharedSecretBase64Url,
            prepare.data,
          );
          const customPreimageHex = readHeader(req, "x-ilp-fulfillment-hex");

          let matchedFulfillment: Buffer | null = null;
          if (
            verifyPreimageMatchesCondition(
              stdStreamFulfillment,
              prepare.executionCondition,
            )
          ) {
            matchedFulfillment = stdStreamFulfillment;
          } else if (
            customPreimageHex &&
            verifyPreimageMatchesCondition(
              Buffer.from(customPreimageHex, "hex"),
              prepare.executionCondition,
            )
          ) {
            matchedFulfillment = Buffer.from(customPreimageHex, "hex");
          } else if (
            verifyPreimageMatchesCondition(
              derived.fulfillment,
              prepare.executionCondition,
            )
          ) {
            matchedFulfillment = derived.fulfillment;
          }

          if (!matchedFulfillment) {
            writeBinary(
              res,
              200,
              encodeIlpReject({
                code: "F99",
                triggeredBy: this.ilpAddress,
                message:
                  "Execution condition does not match STREAM or sandbox fulfillment",
                data: Buffer.alloc(0),
              }),
            );
            return;
          }

          const addMinor = Number(prepare.amount);
          intent.receivedAmountMinor += Number.isSafeInteger(addMinor)
            ? addMinor
            : 0;
          intent.state = "COMPLETED";
          if (prepare.data.length > 0) {
            try {
              const metaObj = parseJsonObject(prepare.data.toString("utf8"));
              intent.metadata = { ...(intent.metadata ?? {}), ...metaObj };
            } catch {
              // Binary STREAM frames carry non-JSON octets; ignore safely.
            }
          }

          const completedIntentWebhook: JsonObject = {
            id: intent.id,
            walletAddressId: intent.walletAddressId,
            createdAt: intent.createdAt,
            receivedAmount: {
              value: intent.receivedAmountMinor,
              assetCode: intent.assetCode,
              assetScale: intent.assetScale,
            },
            state: "COMPLETED",
          };
          if (intent.expiresAt)
            completedIntentWebhook.expiresAt = intent.expiresAt;
          if (intent.incomingAmountMinor !== undefined) {
            completedIntentWebhook.incomingAmount = {
              value: intent.incomingAmountMinor,
              assetCode: intent.assetCode,
              assetScale: intent.assetScale,
            };
          }
          if (intent.metadata)
            completedIntentWebhook.metadata = intent.metadata;
          this.enqueueWebhook(
            "payment_intent.completed",
            completedIntentWebhook,
          );
          await this.flushWebhooks();

          writeBinary(
            res,
            200,
            encodeIlpFulfill({
              fulfillment: matchedFulfillment,
              data: Buffer.alloc(0),
            }),
          );
          return;
        }

        const packet = parseJsonObject(rawBody);
        const intentId = readRequiredString(packet, "paymentIntentId");
        const receiveMinor = parseMinorUnits(
          readNumericTextOrNumber(packet, "receiveAmountMinor") ?? 0,
        );
        const packetMeta = readObjectField(packet, "metadata");

        const intent = this.intents.get(intentId);
        if (!intent || intent.state === "EXPIRED") {
          writeJson(res, 404, {
            error: "Destination payment intent unavailable",
          });
          return;
        }

        intent.receivedAmountMinor += receiveMinor;
        intent.state = "COMPLETED";
        if (packetMeta) {
          intent.metadata = { ...(intent.metadata ?? {}), ...packetMeta };
        }

        const completedIntentWebhook: JsonObject = {
          id: intent.id,
          walletAddressId: intent.walletAddressId,
          createdAt: intent.createdAt,
          receivedAmount: {
            value: intent.receivedAmountMinor,
            assetCode: intent.assetCode,
            assetScale: intent.assetScale,
          },
          state: "COMPLETED",
        };
        if (intent.expiresAt)
          completedIntentWebhook.expiresAt = intent.expiresAt;
        if (intent.incomingAmountMinor !== undefined) {
          completedIntentWebhook.incomingAmount = {
            value: intent.incomingAmountMinor,
            assetCode: intent.assetCode,
            assetScale: intent.assetScale,
          };
        }
        if (intent.metadata) completedIntentWebhook.metadata = intent.metadata;
        this.enqueueWebhook("payment_intent.completed", completedIntentWebhook);
        await this.flushWebhooks();

        writeJson(res, 200, {
          fulfilled: true,
          receivedAmountMinor: intent.receivedAmountMinor,
        });
        return;
      }

      // --- IDP INTERACTION SERVICE (`/grant/:id`, `/interaction/:grantId/accept|reject`) ---
      const idpGrantMatch = /^\/grant\/([^/]+)$/.exec(pathname);
      if (method === "GET" && idpGrantMatch?.[1]) {
        if (
          !verifyIdpSecretHeader(
            readHeader(req, "x-idp-secret"),
            this.idpSecret,
          )
        ) {
          writeJson(res, 401);
          return;
        }
        const grant = this.grants.get(decodeURIComponent(idpGrantMatch[1]));
        if (!grant) {
          writeJson(res, 404);
          return;
        }
        writeJson(res, 200, {
          id: grant.id,
          access: grant.access,
          state: grant.state,
        });
        return;
      }

      const idpDecisionMatch = /^\/interaction\/([^/]+)\/(accept|reject)$/.exec(
        pathname,
      );
      if (method === "POST" && idpDecisionMatch?.[1] && idpDecisionMatch[2]) {
        if (
          !verifyIdpSecretHeader(
            readHeader(req, "x-idp-secret"),
            this.idpSecret,
          )
        ) {
          writeJson(res, 401);
          return;
        }
        const grant = this.grants.get(decodeURIComponent(idpDecisionMatch[1]));
        if (!grant) {
          writeJson(res, 404);
          return;
        }
        grant.state =
          idpDecisionMatch[2] === "accept" ? "APPROVED" : "REJECTED";
        writeJson(res, 202);
        return;
      }

      const grantRevokeMatch = /^\/grants\/([^/]+)\/revoke$/.exec(pathname);
      if (method === "POST" && grantRevokeMatch?.[1]) {
        const grantId = decodeURIComponent(grantRevokeMatch[1]);
        const existing = this.grants.get(grantId);
        if (existing) existing.state = "REVOKED";
        this.enqueueWebhook("grant.revoked", { id: grantId });
        writeJson(res, 200, { id: grantId, state: "REVOKED" });
        return;
      }

      // --- GNAP AUTHORIZATION SERVER (`POST /gnap`, `POST /gnap/continue/:id`) ---
      if (method === "POST" && pathname === "/gnap") {
        const body = parseJsonObject(rawBody);
        const atReq = readObjectField(body, "access_token") ?? {};
        const rawAccess = atReq.access;
        const accessList: JsonObject[] = Array.isArray(rawAccess)
          ? rawAccess.filter(
              (x): x is JsonObject =>
                typeof x === "object" && x !== null && !Array.isArray(x),
            )
          : [];
        if (accessList.length === 0) {
          writeJson(res, 400, {
            error: "invalid_request",
            error_description: "access_token.access is required",
          });
          return;
        }
        const needsInteraction = accessList.some(
          (item) => readStringField(item, "type") === "outgoing-payment",
        );
        const grantId = randomUUID();
        if (needsInteraction) {
          this.seedInteractiveGrant(grantId, accessList);
          const contToken = `gnap_cont_${randomBytes(16).toString("base64url")}`;
          setBounded(this.gnapContinuationTokens, contToken, {
            grantId,
            expiresAtMs: Date.now() + 900_000,
          });
          setBounded(this.continuationTokenByGrantId, grantId, contToken);
          writeJson(res, 200, {
            interact: {
              redirect: `${this.baseUrl}/idp/consent?interactId=${grantId}`,
              finish: randomBytes(12).toString("base64url"),
            },
            continue: {
              access_token: { value: contToken },
              uri: `${this.baseUrl}/gnap/continue/${grantId}`,
              wait: 5,
            },
          });
          return;
        }

        const grant: StoredGrant = {
          id: grantId,
          state: "APPROVED",
          access: accessList,
          createdAt: new Date().toISOString(),
        };
        setBounded(this.grants, grantId, grant);
        const tokenValue = `gnap_lomi_${randomBytes(18).toString("base64url")}`;
        const tokenId = randomUUID();
        setBounded(this.gnapTokens, tokenValue, {
          id: tokenId,
          grantId,
          access: accessList,
          expiresAtMs: Date.now() + 3_600_000,
          revoked: false,
        });
        writeJson(res, 200, {
          access_token: {
            value: tokenValue,
            manage: `${this.baseUrl}/gnap/token/${tokenId}`,
            expires_in: 3600,
            access: accessList,
          },
        });
        return;
      }

      const gnapContinueMatch = /^\/gnap\/continue\/([^/]+)$/.exec(pathname);
      if (method === "POST" && gnapContinueMatch?.[1]) {
        const grantId = decodeURIComponent(gnapContinueMatch[1]);
        const expectedCont = this.continuationTokenByGrantId.get(grantId);
        const authHeader = readHeader(req, "authorization") ?? "";
        const providedCont = authHeader.replace(/^GNAP\s+/i, "").trim();
        const contRec = expectedCont
          ? this.gnapContinuationTokens.get(providedCont)
          : undefined;
        if (
          !expectedCont ||
          providedCont !== expectedCont ||
          !contRec ||
          contRec.grantId !== grantId ||
          contRec.expiresAtMs <= Date.now()
        ) {
          writeJson(res, 401, { error: "invalid_continuation_token" });
          return;
        }
        const grant = this.grants.get(grantId);
        if (!grant) {
          writeJson(res, 404, { error: "unknown_request" });
          return;
        }
        if (grant.state !== "APPROVED") {
          writeJson(res, 400, { error: "request_denied", state: grant.state });
          return;
        }
        this.continuationTokenByGrantId.delete(grantId);
        this.gnapContinuationTokens.delete(providedCont);
        const tokenValue = `gnap_lomi_${randomBytes(18).toString("base64url")}`;
        const tokenId = randomUUID();
        setBounded(this.gnapTokens, tokenValue, {
          id: tokenId,
          grantId,
          access: grant.access,
          expiresAtMs: Date.now() + 3_600_000,
          revoked: false,
        });
        writeJson(res, 200, {
          access_token: {
            value: tokenValue,
            manage: `${this.baseUrl}/gnap/token/${tokenId}`,
            expires_in: 3600,
            access: grant.access,
          },
        });
        return;
      }

      // --- OPEN PAYMENTS PUBLIC RESOURCE SERVER (`POST /open-payments/incoming-payments`, `POST /open-payments/quotes`, `GET /open-payments/quotes/:id`) ---
      if (
        method === "POST" &&
        pathname === "/open-payments/incoming-payments"
      ) {
        const authHeader = readHeader(req, "authorization") ?? "";
        const gnapTok = authHeader.replace(/^GNAP\s+/i, "").trim();
        const tokRec = this.gnapTokens.get(gnapTok);
        if (!tokRec || tokRec.revoked || tokRec.expiresAtMs <= Date.now()) {
          writeJson(res, 401, {
            error: "invalid_token",
            message: "Valid GNAP access token required",
          });
          return;
        }
        if (!hasGnapAccess(tokRec.access, "incoming-payment", "create")) {
          writeJson(res, 403, {
            error: "insufficient_rights",
            message: "Access token does not grant incoming-payment create",
          });
          return;
        }
        const body = parseJsonObject(rawBody);
        const walletAddressInput = readRequiredString(body, "walletAddress");
        const pathName = extractPathNameFromAddress(walletAddressInput);
        const walletId = this.walletIdByPath.get(pathName);
        const wallet = walletId ? this.walletsById.get(walletId) : undefined;
        if (!wallet || !wallet.isActive) {
          writeJson(res, 404, {
            error: `Wallet address '${walletAddressInput}' not found`,
          });
          return;
        }
        const incObj = readObjectField(body, "incomingAmount");
        const incVal = incObj
          ? readNumericTextOrNumber(incObj, "value")
          : undefined;
        const id = randomUUID();
        const intent: StoredIntent = {
          id,
          walletAddressId: wallet.id,
          walletAddressUrl: `${this.baseUrl}/${wallet.pathName}`,
          assetCode: wallet.assetCode,
          assetScale: wallet.assetScale,
          incomingAmountMinor:
            incVal !== undefined ? parseMinorUnits(incVal) : undefined,
          receivedAmountMinor: 0,
          state: "PENDING",
          expiresAt: readStringField(body, "expiresAt"),
          metadata: readObjectField(body, "metadata"),
          createdAt: new Date().toISOString(),
        };
        setBounded(this.intents, id, intent);
        const derived = deriveSandboxStreamCredentials(
          this.idpSecret,
          this.ilpAddress,
          intent.id,
        );
        const payload: JsonObject = {
          id: `${this.baseUrl}/incoming-payments/${intent.id}`,
          walletAddress: intent.walletAddressUrl,
          completed: false,
          receivedAmount: {
            value: "0",
            assetCode: intent.assetCode,
            assetScale: intent.assetScale,
          },
          createdAt: intent.createdAt,
          authServer: this.baseUrl,
          methods: [
            {
              type: "ilp",
              ilpAddress: derived.ilpAddress,
              sharedSecret: derived.sharedSecretBase64Url,
              conditionHex: derived.executionCondition.toString("hex"),
            },
          ],
        };
        if (intent.incomingAmountMinor !== undefined) {
          payload.incomingAmount = {
            value: String(intent.incomingAmountMinor),
            assetCode: intent.assetCode,
            assetScale: intent.assetScale,
          };
        }
        if (intent.expiresAt) payload.expiresAt = intent.expiresAt;
        if (intent.metadata) payload.metadata = intent.metadata;
        writeJson(res, 201, payload);
        return;
      }

      if (method === "POST" && pathname === "/open-payments/quotes") {
        const authHeader = readHeader(req, "authorization") ?? "";
        const gnapTok = authHeader.replace(/^GNAP\s+/i, "").trim();
        const tokRec = this.gnapTokens.get(gnapTok);
        if (!tokRec || tokRec.revoked || tokRec.expiresAtMs <= Date.now()) {
          writeJson(res, 401, {
            error: "invalid_token",
            message: "Valid GNAP access token required",
          });
          return;
        }
        if (!hasGnapAccess(tokRec.access, "quote", "create")) {
          writeJson(res, 403, {
            error: "insufficient_rights",
            message: "Access token does not grant quote create",
          });
          return;
        }
        const body = parseJsonObject(rawBody);
        const walletAddressInput = readRequiredString(body, "walletAddress");
        const receiverUrl = readRequiredString(body, "receiver");
        const senderPath = extractPathNameFromAddress(walletAddressInput);
        const senderWalletId = this.walletIdByPath.get(senderPath);
        const senderWallet = senderWalletId
          ? this.walletsById.get(senderWalletId)
          : undefined;
        const senderAssetCode = senderWallet?.assetCode ?? "XOF";
        const senderAssetScale = senderWallet?.assetScale ?? 0;

        let parsedRec: URL;
        try {
          parsedRec = new URL(receiverUrl);
        } catch {
          writeJson(res, 400, {
            error:
              "Invalid receiver URL: must be an https:// URL on a public host",
          });
          return;
        }

        let recId = "";
        let receiveAssetCode = "XOF";
        let receiveAssetScale = 0;
        let intentIncomingMinor: number | undefined;

        if (parsedRec.origin === this.baseUrl) {
          const localMatch = /^\/incoming-payments\/([^/]+)$/.exec(
            parsedRec.pathname.replace(/\/+$/, ""),
          );
          recId = localMatch?.[1] ? decodeURIComponent(localMatch[1]) : "";
          const localIntent = recId ? this.intents.get(recId) : undefined;
          if (!localIntent) {
            writeJson(res, 404, {
              error: "Incoming payment not found",
            });
            return;
          }
          receiveAssetCode = localIntent.assetCode;
          receiveAssetScale = localIntent.assetScale;
          intentIncomingMinor = localIntent.incomingAmountMinor;
        } else {
          recId = parsedRec.pathname.split("/").pop() ?? "";
          const remoteOutcome = await this.fetchRemoteIncomingPayment(
            receiverUrl,
            false,
          );
          if (remoteOutcome.kind === "rejected_url") {
            writeJson(res, 400, {
              error:
                "Invalid receiver URL: must be an https:// URL on a public host",
            });
            return;
          }
          if (remoteOutcome.kind === "not_found") {
            writeJson(res, 404, {
              error: "Remote receiver incoming-payment not found",
            });
            return;
          }
          if (remoteOutcome.kind === "unavailable") {
            writeJson(res, 502, {
              error:
                "Unable to retrieve valid remote Open Payments incoming payment",
            });
            return;
          }
          if (remoteOutcome.assetCode) {
            receiveAssetCode = remoteOutcome.assetCode;
            receiveAssetScale = remoteOutcome.assetScale ?? 0;
          }
          if (remoteOutcome.incomingAmountMinor !== undefined) {
            intentIncomingMinor = remoteOutcome.incomingAmountMinor;
          }
        }

        const firstPeer = Array.from(this.peers.values())[0];
        let rate: number;
        try {
          rate = await this.resolveRate(
            senderAssetCode,
            receiveAssetCode,
            firstPeer?.id,
          );
        } catch {
          writeJson(res, 400, {
            error: "Unsupported quote currency pair",
          });
          return;
        }
        const debObj = readObjectField(body, "debitAmount");
        const recObj = readObjectField(body, "receiveAmount");
        const rawDebit = debObj
          ? readNumericTextOrNumber(debObj, "value")
          : undefined;
        const rawReceive = recObj
          ? readNumericTextOrNumber(recObj, "value")
          : undefined;
        const fixedDebitMinor =
          rawDebit !== undefined ? parseMinorUnits(rawDebit) : undefined;
        const fixedReceiveMinor =
          rawReceive !== undefined
            ? parseMinorUnits(rawReceive)
            : fixedDebitMinor === undefined
              ? (intentIncomingMinor ?? 10_000)
              : undefined;

        const computed = computeCorridorQuote({
          sourceAssetCode: senderAssetCode,
          sourceAssetScale: senderAssetScale,
          destinationAssetCode: receiveAssetCode,
          destinationAssetScale: receiveAssetScale,
          midMarketRateMajor: rate,
          spreadBps: 0,
          fixedDebitMinor,
          fixedReceiveMinor,
        });

        const quoteId = randomUUID();
        const now = new Date();
        const quote: StoredQuote = {
          id: quoteId,
          paymentIntentId: recId,
          paymentIntentUrl: receiverUrl,
          senderWalletAddressId: senderWallet?.id ?? "external",
          senderWalletAddressUrl: walletAddressInput,
          senderAssetCode,
          senderAssetScale,
          receiveAssetCode,
          receiveAssetScale,
          debitAmountMinor: computed.debitAmountMinor,
          receiveAmountMinor: computed.receiveAmountMinor,
          exchangeRate: computed.effectiveRateMajor,
          state: "COMPLETED",
          createdAt: now.toISOString(),
          expiresAt: new Date(now.getTime() + 300_000).toISOString(),
        };
        setBounded(this.quotes, quoteId, quote);
        writeJson(res, 201, {
          id: `${this.baseUrl}/quotes/${quote.id}`,
          walletAddress: walletAddressInput,
          receiver: receiverUrl,
          debitAmount: {
            value: String(quote.debitAmountMinor),
            assetCode: quote.senderAssetCode,
            assetScale: quote.senderAssetScale,
          },
          receiveAmount: {
            value: String(quote.receiveAmountMinor),
            assetCode: quote.receiveAssetCode,
            assetScale: quote.receiveAssetScale,
          },
          createdAt: quote.createdAt,
          expiresAt: quote.expiresAt,
        });
        return;
      }

      const opQuoteGetMatch = /^\/open-payments\/quotes\/([^/]+)$/.exec(
        pathname,
      );
      if (method === "GET" && opQuoteGetMatch?.[1]) {
        const authHeader = readHeader(req, "authorization") ?? "";
        const gnapTok = authHeader.replace(/^GNAP\s+/i, "").trim();
        const tokRec = this.gnapTokens.get(gnapTok);
        if (!tokRec || tokRec.revoked || tokRec.expiresAtMs <= Date.now()) {
          writeJson(res, 401, {
            error: "invalid_token",
            message: "Valid GNAP access token required",
          });
          return;
        }
        if (!hasGnapAccess(tokRec.access, "quote", "read")) {
          writeJson(res, 403, {
            error: "insufficient_rights",
            message: "Access token does not grant quote read",
          });
          return;
        }
        const q = this.quotes.get(decodeURIComponent(opQuoteGetMatch[1]));
        if (!q) {
          writeJson(res, 404, { error: "Quote not found" });
          return;
        }
        writeJson(res, 200, {
          id: `${this.baseUrl}/quotes/${q.id}`,
          walletAddress: q.senderWalletAddressUrl,
          receiver: q.paymentIntentUrl ?? "",
          debitAmount: {
            value: String(q.debitAmountMinor),
            assetCode: q.senderAssetCode,
            assetScale: q.senderAssetScale,
          },
          receiveAmount: {
            value: String(q.receiveAmountMinor),
            assetCode: q.receiveAssetCode,
            assetScale: q.receiveAssetScale,
          },
          createdAt: q.createdAt,
          expiresAt: q.expiresAt,
        });
        return;
      }

      // --- OPEN PAYMENTS RESOURCE SERVER (`GET /incoming-payments/:id`, `GET /:path`, `GET /:path/jwks.json`) ---
      const opIncomingGetMatch = /^\/incoming-payments\/([^/]+)$/.exec(
        pathname,
      );
      if (method === "GET" && opIncomingGetMatch?.[1]) {
        const intent = this.intents.get(
          decodeURIComponent(opIncomingGetMatch[1]),
        );
        if (!intent) {
          writeJson(res, 404, { error: "Incoming payment not found" });
          return;
        }
        const derived = deriveSandboxStreamCredentials(
          this.idpSecret,
          this.ilpAddress,
          intent.id,
        );
        const payload: JsonObject = {
          id: `${this.baseUrl}/incoming-payments/${intent.id}`,
          walletAddress: intent.walletAddressUrl,
          completed: intent.state === "COMPLETED",
          receivedAmount: {
            value: String(intent.receivedAmountMinor),
            assetCode: intent.assetCode,
            assetScale: intent.assetScale,
          },
          createdAt: intent.createdAt,
          authServer: this.baseUrl,
          methods: [
            {
              type: "ilp",
              ilpAddress: derived.ilpAddress,
              sharedSecret: derived.sharedSecretBase64Url,
              conditionHex: derived.executionCondition.toString("hex"),
            },
          ],
        };
        if (intent.incomingAmountMinor !== undefined) {
          payload.incomingAmount = {
            value: String(intent.incomingAmountMinor),
            assetCode: intent.assetCode,
            assetScale: intent.assetScale,
          };
        }
        if (intent.expiresAt) payload.expiresAt = intent.expiresAt;
        if (intent.metadata) payload.metadata = intent.metadata;
        writeJson(res, 200, payload);
        return;
      }

      const jwksMatch = /^\/([^/]+)\/jwks\.json$/.exec(pathname);
      if (method === "GET" && jwksMatch?.[1]) {
        const walletId = this.walletIdByPath.get(
          decodeURIComponent(jwksMatch[1]).toLowerCase(),
        );
        const wallet = walletId ? this.walletsById.get(walletId) : undefined;
        if (!wallet) {
          writeJson(res, 404, { error: "Wallet address not found" });
          return;
        }
        writeJson(res, 200, {
          keys: wallet.keys.filter((k) => !k.revoked).map((k) => k.jwk),
        });
        return;
      }

      const publicWalletMatch = /^\/([^/]+)$/.exec(pathname);
      if (method === "GET" && publicWalletMatch?.[1]) {
        const pathName = decodeURIComponent(publicWalletMatch[1]).toLowerCase();
        const walletId = this.walletIdByPath.get(pathName);
        const wallet = walletId ? this.walletsById.get(walletId) : undefined;
        if (!wallet || !wallet.isActive) {
          writeJson(res, 404, { error: "Wallet address not found" });
          return;
        }
        writeJson(res, 200, {
          id: `${this.baseUrl}/${wallet.pathName}`,
          publicName: wallet.publicName,
          assetCode: wallet.assetCode,
          assetScale: wallet.assetScale,
          resourceServer: this.baseUrl,
          authServer: this.baseUrl,
        });
        return;
      }

      writeJson(res, 404, {
        error: `RhyzaTwin route not found: ${method} ${pathname}`,
      });
    } catch (err) {
      if (err instanceof PublicUrlRejectedError) {
        writeJson(res, 400, {
          error: "URL must use https:// and resolve to a public host",
        });
        return;
      }
      if (err instanceof RemoteResourceFetchError) {
        writeJson(res, 502, {
          error: "Unable to retrieve remote Open Payments resource",
        });
        return;
      }
      const msg = err instanceof Error ? err.message : "";
      if (isClientInputValidationError(msg)) {
        writeJson(res, 400, { error: msg });
        return;
      }
      writeJson(res, 500, { error: "Internal sandbox server error" });
    }
  }

  private async fetchRemoteIncomingPayment(
    url: string,
    allowTrustedSiblings: boolean,
  ): Promise<
    | { kind: "rejected_url" }
    | { kind: "not_found" }
    | { kind: "unavailable" }
    | {
        kind: "ok";
        assetCode?: string;
        assetScale?: number;
        incomingAmountMinor?: number;
      }
  > {
    const fetcher = allowTrustedSiblings
      ? this.siblingAwareFetch
      : this.strictPublicFetch;

    let remoteRes: Response;
    try {
      remoteRes = await fetcher(url, {
        method: "GET",
        headers: { accept: "application/json" },
        redirect: "error",
      });
    } catch (err) {
      if (err instanceof PublicUrlRejectedError) {
        return { kind: "rejected_url" };
      }
      return { kind: "unavailable" };
    }

    if (remoteRes.status === 404) {
      return { kind: "not_found" };
    }
    if (!remoteRes.ok) {
      return { kind: "unavailable" };
    }

    try {
      const remoteBody = parseJsonObject(await remoteRes.text());
      const rObj =
        readObjectField(remoteBody, "incomingAmount") ??
        readObjectField(remoteBody, "receivedAmount");
      if (!rObj) {
        return { kind: "unavailable" };
      }
      const rawCode = readRequiredString(rObj, "assetCode")
        .trim()
        .toUpperCase();
      if (!/^[A-Z]{3,6}$/.test(rawCode)) {
        return { kind: "unavailable" };
      }
      const rawScale = readNumberField(rObj, "assetScale") ?? 0;
      if (!Number.isInteger(rawScale) || rawScale < 0 || rawScale > 18) {
        return { kind: "unavailable" };
      }
      let incomingAmountMinor: number | undefined;
      const incObj = readObjectField(remoteBody, "incomingAmount");
      if (incObj) {
        const v = readNumericTextOrNumber(incObj, "value");
        if (v !== undefined) {
          incomingAmountMinor = parseMinorUnits(v);
        }
      }
      return {
        kind: "ok",
        assetCode: rawCode,
        assetScale: rawScale,
        incomingAmountMinor,
      };
    } catch {
      return { kind: "unavailable" };
    }
  }

  private async executeApprovedPayment(payment: StoredPayment): Promise<void> {
    payment.state = "APPROVED";

    const isLocalIntent =
      !payment.paymentIntentRemoteUrl ||
      new URL(payment.paymentIntentRemoteUrl).origin === this.baseUrl;

    if (isLocalIntent) {
      const localIntent = this.intents.get(payment.paymentIntentId);
      if (!localIntent) {
        this.failPayment(payment, "local_intent_not_found");
        return;
      }
      localIntent.receivedAmountMinor += payment.receiveAmountMinor;
      localIntent.state = "COMPLETED";
      payment.sentAmountMinor = payment.debitAmountMinor;
      payment.state = "COMPLETED";

      const localIntentCompletedPayload: JsonObject = {
        id: localIntent.id,
        walletAddressId: localIntent.walletAddressId,
        createdAt: localIntent.createdAt,
        receivedAmount: {
          value: localIntent.receivedAmountMinor,
          assetCode: localIntent.assetCode,
          assetScale: localIntent.assetScale,
        },
        state: "COMPLETED",
      };
      if (localIntent.metadata) {
        localIntentCompletedPayload.metadata = localIntent.metadata;
      }
      this.enqueueWebhook(
        "payment_intent.completed",
        localIntentCompletedPayload,
      );
      this.emitPaymentCompletedWebhook(payment);
      return;
    }

    const activePeer = Array.from(this.peers.values()).find((p) => p.isActive);
    if (!activePeer) {
      this.failPayment(payment, "no_active_ilp_peer");
      return;
    }
    if (activePeer.liquidityMinor < payment.debitAmountMinor) {
      this.failPayment(payment, "insufficient_peer_liquidity");
      return;
    }

    const packetBody: JsonObject = {
      paymentIntentId: payment.paymentIntentId,
      receiveAmountMinor: payment.receiveAmountMinor,
      senderWalletAddress: payment.senderWalletAddressUrl,
    };
    if (payment.metadata) {
      packetBody.metadata = {
        ...payment.metadata,
        senderWalletAddress: payment.senderWalletAddressUrl,
      };
    } else {
      packetBody.metadata = {
        senderWalletAddress: payment.senderWalletAddressUrl,
      };
    }

    try {
      const response = await this.siblingAwareFetch(
        activePeer.http.outgoing.endpoint,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${activePeer.http.outgoing.authToken}`,
          },
          body: JSON.stringify(packetBody),
          redirect: "error",
        },
      );

      if (!response.ok) {
        this.failPayment(payment, `remote_ilp_rejected_${response.status}`);
        return;
      }

      activePeer.liquidityMinor -= payment.debitAmountMinor;
      payment.sentAmountMinor = payment.debitAmountMinor;
      payment.state = "COMPLETED";
      this.emitPaymentCompletedWebhook(payment);
    } catch {
      this.failPayment(payment, "ilp_network_error");
    }
  }

  private emitPaymentCompletedWebhook(payment: StoredPayment): void {
    const payload: JsonObject = {
      id: payment.id,
      paymentIntentId: payment.paymentIntentId,
      walletAddressId: payment.senderWalletAddressId,
      createdAt: payment.createdAt,
      debitAmount: {
        value: payment.debitAmountMinor,
        assetCode: payment.senderAssetCode,
        assetScale: payment.senderAssetScale,
      },
      sentAmount: {
        value: payment.sentAmountMinor,
        assetCode: payment.senderAssetCode,
        assetScale: payment.senderAssetScale,
      },
      receiveAmount: {
        value: payment.receiveAmountMinor,
        assetCode: payment.receiveAssetCode,
        assetScale: payment.receiveAssetScale,
      },
      state: "COMPLETED",
    };
    if (payment.metadata) payload.metadata = payment.metadata;
    this.enqueueWebhook("payment.completed", payload);
  }

  private failPayment(payment: StoredPayment, reason: string): void {
    payment.state = "FAILED";
    payment.failReason = reason;
    const payload: JsonObject = {
      id: payment.id,
      paymentIntentId: payment.paymentIntentId,
      walletAddressId: payment.senderWalletAddressId,
      createdAt: payment.createdAt,
      debitAmount: {
        value: payment.debitAmountMinor,
        assetCode: payment.senderAssetCode,
        assetScale: payment.senderAssetScale,
      },
      sentAmount: {
        value: 0,
        assetCode: payment.senderAssetCode,
        assetScale: payment.senderAssetScale,
      },
      receiveAmount: {
        value: payment.receiveAmountMinor,
        assetCode: payment.receiveAssetCode,
        assetScale: payment.receiveAssetScale,
      },
      state: "FAILED",
      failReason: reason,
    };
    if (payment.metadata) payload.metadata = payment.metadata;
    this.enqueueWebhook("payment.failed", payload);
  }

  private formatAdminIntent(intent: StoredIntent): JsonObject {
    const out: JsonObject = {
      id: intent.id,
      state: intent.state,
      destination: `${this.ilpAddress}.${intent.id}`,
      walletAddress: intent.walletAddressUrl,
      receivedAmount: {
        value: String(intent.receivedAmountMinor),
        assetCode: intent.assetCode,
        assetScale: intent.assetScale,
      },
      createdAt: intent.createdAt,
    };
    if (intent.incomingAmountMinor !== undefined) {
      out.incomingAmount = {
        value: String(intent.incomingAmountMinor),
        assetCode: intent.assetCode,
        assetScale: intent.assetScale,
      };
    }
    if (intent.expiresAt) out.expiresAt = intent.expiresAt;
    if (intent.metadata) out.metadata = intent.metadata;
    return out;
  }

  private formatQuote(quote: StoredQuote): JsonObject {
    return {
      id: quote.id,
      paymentIntentId: quote.paymentIntentId,
      senderWalletAddress: quote.senderWalletAddressUrl,
      senderWalletAddressId: quote.senderWalletAddressId,
      createdAt: quote.createdAt,
      expiresAt: quote.expiresAt,
      state: quote.state,
      debitAmount: String(quote.debitAmountMinor),
      receiveAmount: String(quote.receiveAmountMinor),
      exchangeRate: quote.exchangeRate,
    };
  }

  private formatAdminPayment(payment: StoredPayment): JsonObject {
    const out: JsonObject = {
      id: payment.id,
      state: payment.state,
      paymentIntentId: payment.paymentIntentId,
      senderWalletAddress: payment.senderWalletAddressUrl,
      debitAmount: {
        value: String(payment.debitAmountMinor),
        assetCode: payment.senderAssetCode,
        assetScale: payment.senderAssetScale,
      },
      receiveAmount: {
        value: String(payment.receiveAmountMinor),
        assetCode: payment.receiveAssetCode,
        assetScale: payment.receiveAssetScale,
      },
      sentAmount: {
        value: String(payment.sentAmountMinor),
        assetCode: payment.senderAssetCode,
        assetScale: payment.senderAssetScale,
      },
      createdAt: payment.createdAt,
    };
    if (payment.quoteId) out.quoteId = payment.quoteId;
    if (payment.failReason) out.failReason = payment.failReason;
    if (payment.metadata) out.metadata = payment.metadata;
    return out;
  }
}
