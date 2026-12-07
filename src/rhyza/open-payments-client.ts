import {
  isJsonObject,
  parseJsonObject,
  readArrayField,
  readBooleanField,
  readNumberField,
  readObjectField,
  readRequiredString,
  readStringField,
  type JsonObject,
} from "../json.js";
import type {
  OpenPaymentsIlpMethod,
  OpenPaymentsIncomingPayment,
  OpenPaymentsWalletAddress,
  RhyzaAmount,
  RhyzaEd25519Jwk,
} from "../types.js";
import { resolvePaymentPointerOrUrl } from "../wallet-address.js";
import { signOpenPaymentsHttpRequest } from "./signing.js";

function parseAmount(obj: JsonObject): RhyzaAmount {
  return {
    value: String(obj.value ?? "0"),
    assetCode: readRequiredString(obj, "assetCode"),
    assetScale: readNumberField(obj, "assetScale") ?? 0,
  };
}

export interface OpenPaymentsSigningCredentials {
  keyId: string;
  privateKeyPem: string;
}

export interface OpenPaymentsClientOptions {
  signing?: OpenPaymentsSigningCredentials;
  fetchImpl?: typeof fetch;
}

/**
 * Public Open Payments Resource & Auth Server client (wallet address discovery,
 * JWKS retrieval, public incoming payment resolution, and RFC 9421 signed GNAP requests).
 */
export class OpenPaymentsClient {
  private readonly signing?: OpenPaymentsSigningCredentials;
  private readonly fetchImpl: typeof fetch;

  constructor(options: OpenPaymentsClientOptions = {}) {
    this.signing = options.signing;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async getWalletAddress(
    addressOrPointer: string,
  ): Promise<OpenPaymentsWalletAddress> {
    const url = resolvePaymentPointerOrUrl(addressOrPointer);
    const response = await this.fetchImpl(url, {
      method: "GET",
      headers: { accept: "application/json" },
    });
    if (!response.ok) {
      throw new Error(
        `Open Payments wallet address lookup failed (${response.status}): ${url}`,
      );
    }
    const body = parseJsonObject(await response.text());
    const result: OpenPaymentsWalletAddress = {
      id: readRequiredString(body, "id"),
      assetCode: readRequiredString(body, "assetCode"),
      assetScale: readNumberField(body, "assetScale") ?? 0,
      resourceServer: readRequiredString(body, "resourceServer"),
      authServer: readRequiredString(body, "authServer"),
    };
    const publicName = readStringField(body, "publicName");
    if (publicName) result.publicName = publicName;
    return result;
  }

  async getWalletAddressJwks(
    addressOrPointer: string,
  ): Promise<RhyzaEd25519Jwk[]> {
    const url = `${resolvePaymentPointerOrUrl(addressOrPointer).replace(/\/+$/, "")}/jwks.json`;
    const response = await this.fetchImpl(url, {
      method: "GET",
      headers: { accept: "application/json" },
    });
    if (!response.ok) {
      throw new Error(
        `Open Payments JWKS lookup failed (${response.status}): ${url}`,
      );
    }
    const body = parseJsonObject(await response.text());
    const items = readArrayField(body, "keys") ?? [];
    const keys: RhyzaEd25519Jwk[] = [];
    for (const item of items) {
      if (isJsonObject(item)) {
        const key: RhyzaEd25519Jwk = {
          kid: readRequiredString(item, "kid"),
          alg: "EdDSA",
          kty: "OKP",
          crv: "Ed25519",
          x: readRequiredString(item, "x"),
        };
        if (readStringField(item, "use") === "sig") {
          key.use = "sig";
        }
        keys.push(key);
      }
    }
    return keys;
  }

  async getPublicIncomingPayment(
    incomingPaymentUrl: string,
  ): Promise<OpenPaymentsIncomingPayment> {
    const response = await this.fetchImpl(incomingPaymentUrl, {
      method: "GET",
      headers: { accept: "application/json" },
    });
    if (!response.ok) {
      throw new Error(
        `Open Payments incoming payment lookup failed (${response.status}): ${incomingPaymentUrl}`,
      );
    }
    const body = parseJsonObject(await response.text());
    const receivedObj = readObjectField(body, "receivedAmount") ?? {
      value: "0",
      assetCode: "XOF",
      assetScale: 0,
    };
    const incomingObj = readObjectField(body, "incomingAmount");
    const metadataObj = readObjectField(body, "metadata");
    const rawMethods = readArrayField(body, "methods") ?? [];
    const methods: OpenPaymentsIlpMethod[] = [];
    for (const m of rawMethods) {
      if (isJsonObject(m) && readStringField(m, "type") === "ilp") {
        methods.push({
          type: "ilp",
          ilpAddress: readRequiredString(m, "ilpAddress"),
          sharedSecret: readRequiredString(m, "sharedSecret"),
        });
      }
    }

    const result: OpenPaymentsIncomingPayment = {
      id: readRequiredString(body, "id"),
      completed: readBooleanField(body, "completed") ?? false,
      receivedAmount: parseAmount(receivedObj),
      createdAt: readStringField(body, "createdAt") ?? new Date().toISOString(),
      methods,
    };
    const walletAddress = readStringField(body, "walletAddress");
    if (walletAddress) result.walletAddress = walletAddress;
    if (incomingObj) result.incomingAmount = parseAmount(incomingObj);
    const expiresAt = readStringField(body, "expiresAt");
    if (expiresAt) result.expiresAt = expiresAt;
    const authServer = readStringField(body, "authServer");
    if (authServer) result.authServer = authServer;
    if (metadataObj) result.metadata = metadataObj;

    return result;
  }

  async signedPost(input: {
    url: string;
    body: JsonObject;
    gnapAccessToken?: string;
  }): Promise<JsonObject> {
    if (!this.signing) {
      throw new Error(
        "OpenPaymentsClient requires signing credentials for signedPost",
      );
    }
    const bodyText = JSON.stringify(input.body);
    const authorization = input.gnapAccessToken
      ? `GNAP ${input.gnapAccessToken}`
      : undefined;
    const sigHeaders = signOpenPaymentsHttpRequest({
      method: "POST",
      targetUri: input.url,
      bodyText,
      authorization,
      keyId: this.signing.keyId,
      privateKeyPem: this.signing.privateKeyPem,
    });

    const headers = new Headers({
      accept: "application/json",
      "content-type": "application/json",
      "signature-input": sigHeaders["signature-input"],
      signature: sigHeaders.signature,
    });
    if (sigHeaders["content-digest"]) {
      headers.set("content-digest", sigHeaders["content-digest"]);
    }
    if (authorization) {
      headers.set("authorization", authorization);
    }

    const response = await this.fetchImpl(input.url, {
      method: "POST",
      headers,
      body: bodyText,
    });
    if (!response.ok) {
      const errText = await response.text();
      throw new Error(
        `Signed Open Payments POST ${input.url} failed (${response.status}): ${errText}`,
      );
    }
    return parseJsonObject(await response.text());
  }
}
