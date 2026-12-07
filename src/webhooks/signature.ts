import { createHmac, timingSafeEqual } from "node:crypto";
import {
  parseJsonObject,
  readObjectField,
  readRequiredString,
} from "../json.js";
import type { RhyzaWebhookEnvelope, RhyzaWebhookType } from "../types.js";

const SUPPORTED_WEBHOOK_TYPES: ReadonlySet<RhyzaWebhookType> = new Set([
  "payment_intent.created",
  "payment_intent.completed",
  "payment.created",
  "payment.completed",
  "payment.failed",
  "grant.revoked",
]);

export function isRhyzaWebhookType(raw: string): raw is RhyzaWebhookType {
  // SAFETY: Membership check against the finite Set of Rhyza NotificationType literals.
  return SUPPORTED_WEBHOOK_TYPES.has(raw as RhyzaWebhookType);
}

export function signWebhookPayload(
  rawBody: string,
  secret: string,
  timestampSeconds = Math.floor(Date.now() / 1000),
): string {
  const digest = createHmac("sha256", secret)
    .update(`${timestampSeconds}.${rawBody}`, "utf8")
    .digest("hex");
  return `t=${timestampSeconds},v1=${digest}`;
}

export function verifyWebhookSignature(input: {
  rawBody: string;
  signatureHeader: string | undefined;
  secret: string;
  allowUnsigned: boolean;
  toleranceSeconds?: number;
  nowSeconds?: number;
}): boolean {
  const secret = input.secret.trim();
  if (secret.length === 0) {
    return input.allowUnsigned;
  }

  if (!input.signatureHeader || input.signatureHeader.trim().length === 0) {
    return false;
  }

  const parts = input.signatureHeader.split(",");
  let timestampStr = "";
  let providedHex = "";
  for (const part of parts) {
    const [k, v] = part.trim().split("=");
    if (k === "t" && v) timestampStr = v;
    if (k === "v1" && v) providedHex = v;
  }
  if (!timestampStr || !providedHex) return false;

  const ts = Number(timestampStr);
  if (!Number.isFinite(ts)) return false;

  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  const tolerance = input.toleranceSeconds ?? 300;
  if (Math.abs(now - ts) > tolerance) return false;

  const expectedHeader = signWebhookPayload(input.rawBody, secret, ts);
  const expectedHex = expectedHeader.split(",v1=")[1] ?? "";

  const actualBuf = Buffer.from(providedHex, "utf8");
  const expectedBuf = Buffer.from(expectedHex, "utf8");
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

export function parseRhyzaWebhookEnvelope(
  rawBody: string,
): RhyzaWebhookEnvelope {
  const obj = parseJsonObject(rawBody);
  const id = readRequiredString(obj, "id");
  const rawType = readRequiredString(obj, "type");
  if (!isRhyzaWebhookType(rawType)) {
    throw new Error(
      `Unsupported Rhyza webhook notification type: "${rawType}"`,
    );
  }
  const data = readObjectField(obj, "data") ?? {};
  return {
    id,
    type: rawType,
    data,
  };
}
