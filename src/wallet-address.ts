const PATH_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,62}$/;

/**
 * Enforces Rhyza's `assertValidWalletAddressPathName` rule plus lomi.'s anti-PII
 * normalization: single lowercase URL path segment, no slashes, no scheme, no `@`.
 */
export function assertValidCollectPathName(pathName: string): void {
  if (
    !pathName ||
    pathName.includes("/") ||
    pathName.includes("://") ||
    pathName.includes("\\")
  ) {
    throw new Error(
      'Wallet address pathName must be a single path segment without "/" or "://"',
    );
  }
  if (pathName.includes("@")) {
    throw new Error(
      "Wallet address pathName must not contain '@' or expose raw email addresses",
    );
  }
  if (!PATH_NAME_PATTERN.test(pathName)) {
    throw new Error(
      `Wallet address pathName "${pathName}" must match ${PATH_NAME_PATTERN.source} (lowercase alphanumeric, ".", "_", "-")`,
    );
  }
}

export function normalizeCollectCodeToPathName(collectCode: string): string {
  const normalized = collectCode.trim().toLowerCase();
  assertValidCollectPathName(normalized);
  return normalized;
}

export function buildWalletAddressUrl(
  openPaymentsBaseUrl: string,
  pathName: string,
): string {
  assertValidCollectPathName(pathName);
  const cleanBase = openPaymentsBaseUrl.trim().replace(/\/+$/, "");
  return `${cleanBase}/${pathName}`;
}

export function toPaymentPointer(walletAddressUrl: string): string {
  const parsed = new URL(walletAddressUrl);
  const path = parsed.pathname.replace(/\/+$/, "");
  if (!path || path === "/") {
    throw new Error(
      `Wallet address URL "${walletAddressUrl}" must contain a path segment`,
    );
  }
  return `$${parsed.host}${path}`;
}

export function resolvePaymentPointerOrUrl(addressOrPointer: string): string {
  const trimmed = addressOrPointer.trim();
  if (trimmed.startsWith("$")) {
    const withoutDollar = trimmed.slice(1);
    const isLocal =
      withoutDollar.startsWith("localhost") ||
      withoutDollar.startsWith("127.0.0.1");
    const protocol = isLocal ? "http" : "https";
    return `${protocol}://${withoutDollar}`;
  }
  if (!trimmed.includes("://")) {
    const isLocal =
      trimmed.startsWith("localhost") || trimmed.startsWith("127.0.0.1");
    const protocol = isLocal ? "http" : "https";
    return `${protocol}://${trimmed}`;
  }
  return trimmed;
}

export function extractPathNameFromAddress(addressOrPath: string): string {
  const trimmed = addressOrPath.trim();
  if (
    !trimmed.includes("/") &&
    !trimmed.includes("://") &&
    !trimmed.startsWith("$")
  ) {
    return trimmed.toLowerCase();
  }
  let url: URL;
  try {
    url = new URL(resolvePaymentPointerOrUrl(trimmed));
  } catch {
    throw new Error("Wallet address must be a valid URL or payment pointer");
  }
  const rawCleaned = url.pathname.replace(/^\/+|\/+$/g, "");
  const cleaned = rawCleaned.toLowerCase().startsWith("op/")
    ? rawCleaned.slice(3)
    : rawCleaned;
  if (!cleaned || cleaned.includes("/")) {
    throw new Error(
      `Wallet address "${addressOrPath}" must resolve to a single path segment`,
    );
  }
  return cleaned.toLowerCase();
}

/**
 * Encodes an Open Payments QR payload for a lomi. merchant's collect screen:
 * - Fixed-amount charge: encodes the Open Payments Incoming Payment URL so a scanning
 *   wallet immediately sees the exact amount, asset, and ILP STREAM details.
 * - Open/dynamic collect code: encodes the merchant's Open Payments Wallet Address URL.
 */
export function encodeCollectQrPayload(input: {
  walletAddressUrl: string;
  incomingPaymentUrl?: string;
}): string {
  if (input.incomingPaymentUrl && input.incomingPaymentUrl.trim().length > 0) {
    return input.incomingPaymentUrl.trim();
  }
  return input.walletAddressUrl.trim();
}
