import { CFA_PER_EUR_PEG } from "./config.js";
import { isJsonNumber } from "./json.js";
import type {
  LomiLedgerCurrency,
  RhyzaAmount,
  SupportedAssetCode,
} from "./types.js";

export function assetScaleFor(assetCode: string): number {
  const normalized = assetCode.trim().toUpperCase();
  if (
    normalized === "XOF" ||
    normalized === "XAF" ||
    normalized === "JPY" ||
    normalized === "RWF"
  ) {
    return 0;
  }
  return 2;
}

export function isSupportedAssetCode(code: string): code is SupportedAssetCode {
  return code === "XOF" || code === "USD" || code === "EUR" || code === "KES";
}

export function isLomiLedgerCurrency(code: string): code is LomiLedgerCurrency {
  return code === "XOF" || code === "USD" || code === "EUR";
}

export function majorToMinorUnits(amountMajor: number, scale: number): number {
  if (!Number.isFinite(amountMajor) || amountMajor < 0) {
    throw new Error(`Invalid monetary amount: ${amountMajor}`);
  }
  const factor = 10 ** scale;
  return Math.round(amountMajor * factor);
}

export function minorToMajorUnits(amountMinor: number, scale: number): number {
  if (!Number.isFinite(amountMinor)) {
    throw new Error(`Invalid minor-unit amount: ${amountMinor}`);
  }
  const factor = 10 ** scale;
  return amountMinor / factor;
}

export function toRhyzaAmount(
  amountMinor: number,
  assetCode: string,
  scale = assetScaleFor(assetCode),
): RhyzaAmount {
  if (!Number.isInteger(amountMinor) || amountMinor < 0) {
    throw new Error(
      `Rhyza amount must be a non-negative integer in minor units, got ${amountMinor}`,
    );
  }
  return {
    value: String(amountMinor),
    assetCode: assetCode.toUpperCase(),
    assetScale: scale,
  };
}

export function parseMinorUnits(value: string | number): number {
  const numeric = isJsonNumber(value) ? value : Number(value);
  if (!Number.isFinite(numeric) || numeric < 0 || !Number.isInteger(numeric)) {
    throw new Error(`Invalid integer minor-unit amount: ${String(value)}`);
  }
  return numeric;
}

/**
 * Converts a minor-unit amount from `sourceAsset` into XOF minor units (integer francs),
 * rounding UP for debits/caps and DOWN for conservative credit accounting.
 */
export function toEquivalentXof(input: {
  amountMinor: number;
  assetCode: string;
  assetScale: number;
  usdToXof: number;
  eurToXof?: number;
  usdToKes?: number;
  rounding: "ceil" | "floor";
}): number {
  const code = input.assetCode.toUpperCase();
  const eurToXof = input.eurToXof ?? CFA_PER_EUR_PEG;
  const usdToKes = input.usdToKes ?? 129.5;
  const major = minorToMajorUnits(input.amountMinor, input.assetScale);

  let rawXof: number;
  if (code === "XOF") {
    rawXof = major;
  } else if (code === "EUR") {
    rawXof = major * eurToXof;
  } else if (code === "USD") {
    rawXof = major * input.usdToXof;
  } else if (code === "KES") {
    rawXof = (major / usdToKes) * input.usdToXof;
  } else {
    throw new Error(`Unsupported currency for XOF equivalence: ${code}`);
  }

  return input.rounding === "ceil"
    ? Math.ceil(rawXof - 1e-9)
    : Math.floor(rawXof + 1e-9);
}

export interface ComputedCorridorQuote {
  debitAmountMinor: number;
  receiveAmountMinor: number;
  effectiveRateMajor: number;
}

/**
 * Computes lomi.-compliant cross-currency quotes:
 * - Same currency: 1:1 with zero spread.
 * - Fixing `receiveAmountMinor`: payer `debitAmountMinor` is CEIL-rounded after spread so
 *   collected value strictly covers what is credited (never lose at the peg).
 * - Fixing `debitAmountMinor`: receiver `receiveAmountMinor` is FLOOR-rounded after spread so
 *   credited value never exceeds settled incoming value.
 */
export function computeCorridorQuote(input: {
  sourceAssetCode: string;
  sourceAssetScale: number;
  destinationAssetCode: string;
  destinationAssetScale: number;
  midMarketRateMajor: number;
  spreadBps: number;
  fixedDebitMinor?: number;
  fixedReceiveMinor?: number;
}): ComputedCorridorQuote {
  const src = input.sourceAssetCode.toUpperCase();
  const dst = input.destinationAssetCode.toUpperCase();

  if (
    input.fixedDebitMinor === undefined &&
    input.fixedReceiveMinor === undefined
  ) {
    throw new Error(
      "Quote requires either fixedDebitMinor or fixedReceiveMinor",
    );
  }
  if (
    input.midMarketRateMajor <= 0 ||
    !Number.isFinite(input.midMarketRateMajor)
  ) {
    throw new Error(`Invalid mid-market rate: ${input.midMarketRateMajor}`);
  }

  if (src === dst && input.sourceAssetScale === input.destinationAssetScale) {
    const exact = input.fixedDebitMinor ?? input.fixedReceiveMinor ?? 0;
    return {
      debitAmountMinor: exact,
      receiveAmountMinor: exact,
      effectiveRateMajor: 1,
    };
  }

  const spreadFactor = Math.max(0, 1 - input.spreadBps / 10_000);
  const effectiveRateMajor =
    src === dst ? 1 : input.midMarketRateMajor * spreadFactor;
  if (effectiveRateMajor <= 0) {
    throw new Error("Spread bps reduced effective exchange rate to zero");
  }

  const srcFactor = 10 ** input.sourceAssetScale;
  const dstFactor = 10 ** input.destinationAssetScale;

  if (input.fixedReceiveMinor !== undefined) {
    const receiveMajor = input.fixedReceiveMinor / dstFactor;
    const requiredSourceMajor = receiveMajor / effectiveRateMajor;
    const debitAmountMinor = Math.ceil(requiredSourceMajor * srcFactor - 1e-9);
    return {
      debitAmountMinor,
      receiveAmountMinor: input.fixedReceiveMinor,
      effectiveRateMajor,
    };
  }

  const debitMinor = input.fixedDebitMinor ?? 0;
  const debitMajor = debitMinor / srcFactor;
  const resultingDestMajor = debitMajor * effectiveRateMajor;
  const receiveAmountMinor = Math.floor(resultingDestMajor * dstFactor + 1e-9);
  return {
    debitAmountMinor: debitMinor,
    receiveAmountMinor,
    effectiveRateMajor,
  };
}
