import { timingSafeEqual } from "node:crypto";
import {
  isJsonObject,
  parseJsonObject,
  readArrayField,
  readObjectField,
  readRequiredString,
  readStringField,
  type JsonObject,
} from "../json.js";
import type { RhyzaIdpGrantDetails } from "../types.js";

export interface RhyzaIdpClientOptions {
  baseUrl: string;
  idpSecret: string;
  fetchImpl?: typeof fetch;
}

/**
 * Builds a strict Content-Security-Policy header for Open Payments consent pages,
 * blocking iframe framing / clickjacking as required by Rhyza's IdP integration spec.
 */
export function buildConsentSecurityPolicy(allowedAuthOrigin?: string): string {
  const formAction = allowedAuthOrigin
    ? `'self' ${allowedAuthOrigin}`
    : "'self'";
  return [
    "default-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    `form-action ${formAction}`,
  ].join("; ");
}

export function verifyIdpSecretHeader(
  providedSecret: string | undefined,
  expectedSecret: string,
): boolean {
  if (!expectedSecret) return true;
  if (!providedSecret) return false;
  const providedBuf = Buffer.from(providedSecret, "utf8");
  const expectedBuf = Buffer.from(expectedSecret, "utf8");
  if (providedBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(providedBuf, expectedBuf);
}

/**
 * Client for Rhyza's private Identity Provider Interaction Service API
 * (`packages/idp-interaction-service`, port 3004).
 */
export class RhyzaIdpClient {
  private readonly baseUrl: string;
  private readonly idpSecret: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: RhyzaIdpClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.idpSecret = options.idpSecret;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private headers(): Headers {
    const out = new Headers({ accept: "application/json" });
    if (this.idpSecret.length > 0) {
      out.set("x-idp-secret", this.idpSecret);
    }
    return out;
  }

  async getGrant(grantId: string): Promise<RhyzaIdpGrantDetails> {
    const response = await this.fetchImpl(
      `${this.baseUrl}/grant/${encodeURIComponent(grantId)}`,
      {
        method: "GET",
        headers: this.headers(),
      },
    );
    if (!response.ok) {
      throw new Error(
        `Rhyza IdP getGrant(${grantId}) failed with HTTP ${response.status}`,
      );
    }

    const parsed = parseJsonObject(await response.text());
    const accessList = readArrayField(parsed, "access");
    const subjectObj = readObjectField(parsed, "subject");
    const subIds = subjectObj
      ? readArrayField(subjectObj, "sub_ids")
      : undefined;

    const details: RhyzaIdpGrantDetails = {
      id: readRequiredString(parsed, "id"),
      state: readStringField(parsed, "state") ?? "PENDING",
    };

    if (accessList) {
      const typedAccess: JsonObject[] = [];
      for (const item of accessList) {
        if (isJsonObject(item)) typedAccess.push(item);
      }
      details.access = typedAccess;
    }
    if (subIds) {
      const typedSubIds: JsonObject[] = [];
      for (const item of subIds) {
        if (isJsonObject(item)) typedSubIds.push(item);
      }
      details.subject = { sub_ids: typedSubIds };
    }

    return details;
  }

  async acceptInteraction(grantId: string): Promise<void> {
    const response = await this.fetchImpl(
      `${this.baseUrl}/interaction/${encodeURIComponent(grantId)}/accept`,
      {
        method: "POST",
        headers: this.headers(),
      },
    );
    if (!response.ok) {
      throw new Error(
        `Rhyza IdP acceptInteraction(${grantId}) failed with HTTP ${response.status}`,
      );
    }
  }

  async rejectInteraction(grantId: string): Promise<void> {
    const response = await this.fetchImpl(
      `${this.baseUrl}/interaction/${encodeURIComponent(grantId)}/reject`,
      {
        method: "POST",
        headers: this.headers(),
      },
    );
    if (!response.ok) {
      throw new Error(
        `Rhyza IdP rejectInteraction(${grantId}) failed with HTTP ${response.status}`,
      );
    }
  }
}
