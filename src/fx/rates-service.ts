import { CFA_PER_EUR_PEG } from "../config.js";
import type { RhyzaAdminClient } from "../rhyza/admin-client.js";
import type { SupportedAssetCode } from "../types.js";

export interface FxServiceConfig {
  usdToXof: number;
  eurToXof?: number;
  usdToKes?: number;
  spreadBps: number;
  rateTtlSecs: number;
  peerSpreadOverridesBps?: ReadonlyMap<string, number>;
}

export interface RhyzaPullRatesResponse {
  base: string;
  rates: Record<string, number>;
}

const SUPPORTED_ASSETS: ReadonlyArray<SupportedAssetCode> = [
  "XOF",
  "USD",
  "EUR",
  "KES",
];

/**
 * Implements both Rhyza exchange-rate models (`rhyza.dev/integration`):
 * 1. Pull model (`GET /rates?base=XOF&peerId=...`) queried proactively by Rhyza before cache expiry
 * 2. Push model (`POST /rates` on Rhyza Admin API) with `rateTtlSecs`
 *
 * All USD/EUR/KES <-> XOF rates preserve the 1 EUR = 655.957 XOF CFA peg and apply corridor spread.
 */
export class LomiFxRatesService {
  private readonly usdToXof: number;
  private readonly eurToXof: number;
  private readonly usdToKes: number;
  private readonly spreadBps: number;
  private readonly rateTtlSecs: number;
  private readonly peerSpreadOverridesBps: ReadonlyMap<string, number>;

  constructor(config: FxServiceConfig) {
    this.usdToXof = config.usdToXof;
    this.eurToXof = config.eurToXof ?? CFA_PER_EUR_PEG;
    this.usdToKes = config.usdToKes ?? 129.5;
    this.spreadBps = config.spreadBps;
    this.rateTtlSecs = config.rateTtlSecs;
    this.peerSpreadOverridesBps = config.peerSpreadOverridesBps ?? new Map();
  }

  private valueInXofPerMajorUnit(assetCode: string): number | null {
    const code = assetCode.trim().toUpperCase();
    if (code === "XOF") return 1;
    if (code === "EUR") return this.eurToXof;
    if (code === "USD") return this.usdToXof;
    if (code === "KES") return this.usdToXof / this.usdToKes;
    return null;
  }

  midMarketRate(sourceAsset: string, destinationAsset: string): number {
    const srcXof = this.valueInXofPerMajorUnit(sourceAsset);
    const dstXof = this.valueInXofPerMajorUnit(destinationAsset);
    if (srcXof === null || dstXof === null) {
      throw new Error(
        `Unsupported FX pair ${sourceAsset} -> ${destinationAsset}`,
      );
    }
    if (sourceAsset.toUpperCase() === destinationAsset.toUpperCase()) {
      return 1;
    }
    return srcXof / dstXof;
  }

  effectiveRate(
    sourceAsset: string,
    destinationAsset: string,
    peerId?: string,
  ): number {
    const src = sourceAsset.trim().toUpperCase();
    const dst = destinationAsset.trim().toUpperCase();
    if (src === dst) return 1;

    // EUR <-> XOF uses the fixed CFA franc peg unless a cross-corridor spread is configured.
    const mid = this.midMarketRate(src, dst);
    const bps =
      peerId && this.peerSpreadOverridesBps.has(peerId)
        ? (this.peerSpreadOverridesBps.get(peerId) ?? this.spreadBps)
        : this.spreadBps;
    const factor = Math.max(0.0001, 1 - bps / 10_000);
    return Number((mid * factor).toFixed(8));
  }

  getPullRates(
    baseAsset: string,
    peerId?: string,
  ): RhyzaPullRatesResponse | null {
    const base = baseAsset.trim().toUpperCase();
    if (this.valueInXofPerMajorUnit(base) === null) {
      return null;
    }

    const rates: Record<string, number> = {};
    for (const target of SUPPORTED_ASSETS) {
      if (target === base) continue;
      rates[target] = this.effectiveRate(base, target, peerId);
    }

    return {
      base,
      rates,
    };
  }

  async pushAllRatesToRhyza(
    adminClient: RhyzaAdminClient,
    pairs: ReadonlyArray<{
      source: SupportedAssetCode;
      destination: SupportedAssetCode;
    }>,
    peerId?: string,
  ): Promise<number> {
    let pushed = 0;
    for (const pair of pairs) {
      if (pair.source === pair.destination) continue;
      const rate = this.effectiveRate(pair.source, pair.destination, peerId);
      await adminClient.setExchangeRate({
        sourceAssetCode: pair.source,
        destinationAssetCode: pair.destination,
        rate,
        peerId,
        rateTtlSecs: this.rateTtlSecs,
      });
      pushed += 1;
    }
    return pushed;
  }
}
