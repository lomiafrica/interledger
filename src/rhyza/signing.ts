import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
} from "node:crypto";
import {
  canonicalJson,
  isJsonString,
  parseJsonText,
  type JsonValue,
} from "../json.js";
import type { RhyzaEd25519Jwk } from "../types.js";

export interface AdminSignatureHeaders {
  "x-rhyza-timestamp": string;
  "x-rhyza-signature": string;
}

/**
 * Signs an internal Rhyza Admin API request with HMAC-SHA256 over
 * `${timestampMs}.${METHOD}.${pathname}.${canonicalBody}` (mirroring the OpenConnect
 * middleware pattern so private Admin traffic is authenticated even across VPC hops).
 */
export function signAdminRequest(input: {
  secret: string;
  method: string;
  pathname: string;
  body?: JsonValue;
  timestampMs?: number;
}): AdminSignatureHeaders {
  const ts = String(input.timestampMs ?? Date.now());
  const method = input.method.toUpperCase();
  const bodyPart = input.body === undefined ? "" : canonicalJson(input.body);
  const payload = `${ts}.${method}.${input.pathname}.${bodyPart}`;
  const mac = createHmac("sha256", input.secret).update(payload).digest("hex");
  return {
    "x-rhyza-timestamp": ts,
    "x-rhyza-signature": `t=${ts},v1=${mac}`,
  };
}

export function verifyAdminRequestSignature(input: {
  secret: string;
  method: string;
  pathname: string;
  rawBody: string;
  timestampHeader: string | undefined;
  signatureHeader: string | undefined;
  toleranceMs?: number;
  nowMs?: number;
}): boolean {
  if (!input.timestampHeader || !input.signatureHeader) return false;
  const ts = Number(input.timestampHeader);
  if (!Number.isFinite(ts)) return false;

  const now = input.nowMs ?? Date.now();
  const tolerance = input.toleranceMs ?? 300_000;
  if (Math.abs(now - ts) > tolerance) return false;

  let bodyValue: JsonValue | undefined;
  if (input.rawBody.trim().length > 0) {
    try {
      bodyValue = parseJsonText(input.rawBody);
    } catch {
      return false;
    }
  }

  const expected = signAdminRequest({
    secret: input.secret,
    method: input.method,
    pathname: input.pathname,
    body: bodyValue,
    timestampMs: ts,
  })["x-rhyza-signature"];

  const actualBuf = Buffer.from(input.signatureHeader, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

export interface GeneratedOpenPaymentsKeyPair {
  keyId: string;
  publicJwk: RhyzaEd25519Jwk;
  privateKeyPem: string;
  publicKeyPem: string;
}

export function generateOpenPaymentsKeyPair(
  keyId: string,
): GeneratedOpenPaymentsKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const exported = publicKey.export({ format: "jwk" });
  const xCoord = isJsonString(exported.x) ? exported.x : "";
  if (!xCoord) {
    throw new Error("Failed to export Ed25519 public JWK coordinate");
  }

  return {
    keyId,
    publicJwk: {
      kid: keyId,
      alg: "EdDSA",
      kty: "OKP",
      crv: "Ed25519",
      x: xCoord,
      use: "sig",
    },
    privateKeyPem: privateKey
      .export({ format: "pem", type: "pkcs8" })
      .toString(),
    publicKeyPem: publicKey.export({ format: "pem", type: "spki" }).toString(),
  };
}

export interface HttpMessageSignatureHeaders {
  "content-digest"?: string;
  "signature-input": string;
  signature: string;
}

export function computeContentDigestSha512(bodyText: string): string {
  const digest = createHash("sha512").update(bodyText, "utf8").digest("base64");
  return `sha-512=:${digest}:`;
}

interface SignatureBaseResult {
  coveredComponents: string[];
  signatureParams: string;
  base: string;
}

function buildSignatureBase(input: {
  method: string;
  targetUri: string;
  authorization?: string;
  contentDigest?: string;
  keyId: string;
  createdUnix: number;
}): SignatureBaseResult {
  const components = ["@method", "@target-uri"];
  if (input.authorization) components.push("authorization");
  if (input.contentDigest) components.push("content-digest");

  const quotedComponents = components.map((c) => `"${c}"`).join(" ");
  const signatureParams = `(${quotedComponents});keyid="${input.keyId}";alg="ed25519";created=${input.createdUnix}`;

  const lines: string[] = [
    `"@method": ${input.method.toUpperCase()}`,
    `"@target-uri": ${input.targetUri}`,
  ];
  if (input.authorization) {
    lines.push(`"authorization": ${input.authorization}`);
  }
  if (input.contentDigest) {
    lines.push(`"content-digest": ${input.contentDigest}`);
  }
  lines.push(`"@signature-params": ${signatureParams}`);

  return {
    coveredComponents: components,
    signatureParams,
    base: lines.join("\n"),
  };
}

/**
 * Signs an Open Payments / GNAP HTTP request with Ed25519 (RFC 9421 profile).
 */
export function signOpenPaymentsHttpRequest(input: {
  method: string;
  targetUri: string;
  bodyText?: string;
  authorization?: string;
  keyId: string;
  privateKeyPem: string;
  createdUnix?: number;
}): HttpMessageSignatureHeaders {
  const createdUnix = input.createdUnix ?? Math.floor(Date.now() / 1000);
  const hasBody = input.bodyText !== undefined && input.bodyText.length > 0;
  const contentDigest = hasBody
    ? computeContentDigestSha512(input.bodyText ?? "")
    : undefined;

  const { signatureParams, base } = buildSignatureBase({
    method: input.method,
    targetUri: input.targetUri,
    authorization: input.authorization,
    contentDigest,
    keyId: input.keyId,
    createdUnix,
  });

  const privateKey = createPrivateKey(input.privateKeyPem);
  const sigBytes = cryptoSign(null, Buffer.from(base, "utf8"), privateKey);

  const headers: HttpMessageSignatureHeaders = {
    "signature-input": `sig1=${signatureParams}`,
    signature: `sig1=:${sigBytes.toString("base64")}:`,
  };
  if (contentDigest) {
    headers["content-digest"] = contentDigest;
  }
  return headers;
}

export function verifyOpenPaymentsHttpRequest(input: {
  method: string;
  targetUri: string;
  bodyText?: string;
  authorization?: string;
  contentDigestHeader?: string;
  signatureInputHeader: string;
  signatureHeader: string;
  publicJwk: RhyzaEd25519Jwk;
}): boolean {
  const hasBody = input.bodyText !== undefined && input.bodyText.length > 0;
  if (hasBody) {
    const expectedDigest = computeContentDigestSha512(input.bodyText ?? "");
    if (input.contentDigestHeader !== expectedDigest) return false;
  }

  const createdMatch = /created=(\d+)/.exec(input.signatureInputHeader);
  const keyIdMatch = /keyid="([^"]+)"/.exec(input.signatureInputHeader);
  const sigMatch = /^sig1=:([A-Za-z0-9+/=]+):$/.exec(
    input.signatureHeader.trim(),
  );
  if (!createdMatch?.[1] || !keyIdMatch?.[1] || !sigMatch?.[1]) return false;
  if (keyIdMatch[1] !== input.publicJwk.kid) return false;

  const { signatureParams, base } = buildSignatureBase({
    method: input.method,
    targetUri: input.targetUri,
    authorization: input.authorization,
    contentDigest: input.contentDigestHeader,
    keyId: keyIdMatch[1],
    createdUnix: Number(createdMatch[1]),
  });

  if (input.signatureInputHeader.trim() !== `sig1=${signatureParams}`) {
    return false;
  }

  const publicKey = createPublicKey({
    key: {
      kty: "OKP",
      crv: "Ed25519",
      x: input.publicJwk.x,
    },
    format: "jwk",
  });

  return cryptoVerify(
    null,
    Buffer.from(base, "utf8"),
    publicKey,
    Buffer.from(sigMatch[1], "base64"),
  );
}
