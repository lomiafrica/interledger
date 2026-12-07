import type { MoneyEnvironment } from "./types.js";

export const DEFAULT_STARTER_PAYOUT_CAP_XOF = 650_000;
export const CFA_PER_EUR_PEG = 655.957;

export interface InterledgerConfig {
  enabled: boolean;
  embeddedTwin: boolean;
  publicBaseUrl: string;
  moneyEnvironment: MoneyEnvironment;
  allowLiveLedger: boolean;
  liveOrgAllowlist: ReadonlySet<string>;
  host: string;
  port: number;
  labApiKey: string;
  publicSandboxPeerToken: string;
  rhyzaAdminUrl: string;
  rhyzaOpenPaymentsUrl: string;
  rhyzaAuthUrl: string;
  rhyzaIdpUrl: string;
  rhyzaAdminHmacSecret: string;
  rhyzaWebhookSecret: string;
  allowUnsignedWebhooks: boolean;
  rhyzaIdpSecret: string;
  fxUsdToXof: number;
  fxEurToXof: number;
  fxUsdToKes: number;
  fxSpreadBps: number;
  fxRateTtlSecs: number;
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim().length === 0) return fallback;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes")
    return true;
  if (normalized === "false" || normalized === "0" || normalized === "no")
    return false;
  return fallback;
}

function parsePositiveNumber(
  raw: string | undefined,
  fallback: number,
): number {
  if (raw === undefined || raw.trim().length === 0) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseMoneyEnvironment(raw: string | undefined): MoneyEnvironment {
  return raw?.trim().toLowerCase() === "live" ? "live" : "test";
}

export function loadConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): InterledgerConfig {
  const moneyEnvironment = parseMoneyEnvironment(env.MONEY_ENVIRONMENT);
  const allowlistRaw = env.LIVE_ORG_ALLOWLIST ?? "";
  const allowlist = new Set<string>();
  for (const item of allowlistRaw.split(",")) {
    const trimmed = item.trim();
    if (trimmed.length > 0) allowlist.add(trimmed);
  }

  return {
    enabled: parseBool(env.INTERLEDGER_ENABLED, true),
    embeddedTwin: parseBool(env.RHYZA_EMBEDDED_TWIN, false),
    publicBaseUrl: (env.PUBLIC_BASE_URL?.trim() || "").replace(/\/+$/, ""),
    moneyEnvironment,
    allowLiveLedger: parseBool(env.ALLOW_LIVE_LEDGER, false),
    liveOrgAllowlist: allowlist,
    host: env.HOST?.trim() || "127.0.0.1",
    port: Math.trunc(parsePositiveNumber(env.PORT, 3460)),
    labApiKey: env.LAB_API_KEY?.trim() ?? "",
    publicSandboxPeerToken:
      env.PUBLIC_SANDBOX_PEER_TOKEN?.trim() || "lomi-open-sandbox-peer-v1",
    rhyzaAdminUrl: (
      env.RHYZA_ADMIN_URL?.trim() || "http://127.0.0.1:3001"
    ).replace(/\/$/, ""),
    rhyzaOpenPaymentsUrl: (
      env.RHYZA_OPEN_PAYMENTS_URL?.trim() || "http://127.0.0.1:3002"
    ).replace(/\/$/, ""),
    rhyzaAuthUrl: (
      env.RHYZA_AUTH_URL?.trim() || "http://127.0.0.1:3003"
    ).replace(/\/$/, ""),
    rhyzaIdpUrl: (env.RHYZA_IDP_URL?.trim() || "http://127.0.0.1:3004").replace(
      /\/$/,
      "",
    ),
    rhyzaAdminHmacSecret: env.RHYZA_ADMIN_HMAC_SECRET?.trim() ?? "",
    rhyzaWebhookSecret: env.RHYZA_WEBHOOK_SECRET?.trim() ?? "",
    allowUnsignedWebhooks:
      moneyEnvironment === "live"
        ? false
        : parseBool(env.RHYZA_ALLOW_UNSIGNED_WEBHOOKS, true),
    rhyzaIdpSecret: env.RHYZA_IDP_SECRET?.trim() ?? "idp-secret",
    fxUsdToXof: parsePositiveNumber(env.FX_USD_TO_XOF, 560),
    fxEurToXof: parsePositiveNumber(env.FX_EUR_TO_XOF, CFA_PER_EUR_PEG),
    fxUsdToKes: parsePositiveNumber(env.FX_USD_TO_KES, 129.5),
    fxSpreadBps: Math.max(0, parsePositiveNumber(env.FX_SPREAD_BPS, 200)),
    fxRateTtlSecs: Math.trunc(parsePositiveNumber(env.FX_RATE_TTL_SECS, 300)),
  };
}

export class InterledgerDisabledError extends Error {
  readonly code = "INTERLEDGER_DISABLED";
  constructor() {
    super(
      "Interledger rail is disabled by feature flag (INTERLEDGER_ENABLED=false).",
    );
    this.name = "InterledgerDisabledError";
  }
}

export class LiveLedgerBlockedError extends Error {
  readonly code = "LIVE_LEDGER_BLOCKED";
  constructor(reason: string) {
    super(`Live merchant ledger movement refused: ${reason}`);
    this.name = "LiveLedgerBlockedError";
  }
}

export function isPublicDeployment(config: InterledgerConfig): boolean {
  if (config.host === "0.0.0.0" || config.host === "::") return true;
  if (!config.publicBaseUrl) return false;
  try {
    const parsed = new URL(config.publicBaseUrl);
    return (
      parsed.hostname !== "localhost" &&
      parsed.hostname !== "127.0.0.1" &&
      parsed.hostname !== "::1"
    );
  } catch {
    return true;
  }
}

export function assertInterledgerEnabled(config: InterledgerConfig): void {
  if (!config.enabled) {
    throw new InterledgerDisabledError();
  }
}

/**
 * Enforces the hard boundary between sandbox/test balances and live merchant funds.
 * Live account credits/debits are blocked unless MONEY_ENVIRONMENT=live,
 * ALLOW_LIVE_LEDGER=true, and the organization is explicitly allowlisted.
 */
export function assertEnvironmentAllowed(
  config: InterledgerConfig,
  requestedEnvironment: MoneyEnvironment,
  organizationId: string,
): void {
  assertInterledgerEnabled(config);
  if (requestedEnvironment === "test") return;

  if (config.moneyEnvironment !== "live") {
    throw new LiveLedgerBlockedError(
      "adapter is running in test mode (MONEY_ENVIRONMENT=test)",
    );
  }
  if (!config.allowLiveLedger) {
    throw new LiveLedgerBlockedError(
      "ALLOW_LIVE_LEDGER is false (live settlement requires licensed partner turn-on)",
    );
  }
  if (!config.liveOrgAllowlist.has(organizationId)) {
    throw new LiveLedgerBlockedError(
      `organization ${organizationId} is not in LIVE_ORG_ALLOWLIST`,
    );
  }
}
