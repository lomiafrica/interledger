import {
  isJsonObject,
  isJsonString,
  type JsonObject,
  type JsonValue,
} from "../json.js";
import type { SanctionsResult } from "../types.js";

export const DEFAULT_OFAC_BLOCKED_COUNTRIES: ReadonlySet<string> = new Set([
  "KP",
  "IR",
  "SY",
  "CU",
]);

export const DEFAULT_OFAC_BLOCKED_TLDS: ReadonlyArray<string> = [
  ".kp",
  ".ir",
  ".sy",
  ".cu",
];

export const DEFAULT_WATCHLIST_NAMES: ReadonlyArray<string> = [
  "lazarus group",
  "korea kwangson banking corp",
  "bank melli iran",
  "islamic revolutionary guard",
  "syrian commercial bank",
  "cubametales",
  "garantex exchange",
  "tornado cash",
  "sanctioned test entity",
];

function normalizeText(raw: string): string {
  return raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function significantTokens(normalized: string): string[] {
  if (!normalized) return [];
  const out: string[] = [];
  for (const part of normalized.split(" ")) {
    if (part.length >= 3) out.push(part);
  }
  return out;
}

function collectStringsFromMetadata(
  value: JsonValue | undefined,
  bucket: string[],
): void {
  if (value === undefined || value === null) return;
  if (isJsonString(value)) {
    bucket.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStringsFromMetadata(item, bucket);
    return;
  }
  if (isJsonObject(value)) {
    for (const key of Object.keys(value)) {
      collectStringsFromMetadata(value[key], bucket);
    }
  }
}

export interface SanctionsScreenerOptions {
  watchlistNames?: ReadonlyArray<string>;
  blockedCountries?: ReadonlySet<string>;
  blockedHosts?: ReadonlySet<string>;
  fuzzyTokenThreshold?: number;
}

/**
 * Deterministic sanctions & jurisdiction screener executed before any incoming
 * Interledger credit posts to a merchant balance or any outgoing payment is approved:
 * 1. Jurisdiction / sanctioned TLD / blocked host check
 * 2. Exact normalized match
 * 3. Contiguous phrase substring match
 * 4. Multi-token overlap match (>= 60% token overlap by default)
 */
export class SanctionsScreener {
  private readonly watchlist: ReadonlyArray<{
    raw: string;
    normalized: string;
    tokens: string[];
  }>;
  private readonly blockedCountries: ReadonlySet<string>;
  private readonly blockedHosts: ReadonlySet<string>;
  private readonly fuzzyTokenThreshold: number;

  constructor(options: SanctionsScreenerOptions = {}) {
    const names = options.watchlistNames ?? DEFAULT_WATCHLIST_NAMES;
    this.watchlist = names.map((raw) => {
      const normalized = normalizeText(raw);
      return { raw, normalized, tokens: significantTokens(normalized) };
    });
    this.blockedCountries =
      options.blockedCountries ?? DEFAULT_OFAC_BLOCKED_COUNTRIES;
    this.blockedHosts = options.blockedHosts ?? new Set<string>();
    this.fuzzyTokenThreshold = options.fuzzyTokenThreshold ?? 0.6;
  }

  screen(input: {
    counterpartyName?: string;
    counterpartyCountry?: string;
    walletAddressUrl?: string;
    metadata?: JsonObject;
  }): SanctionsResult {
    if (input.counterpartyCountry) {
      const cc = input.counterpartyCountry.trim().toUpperCase();
      if (this.blockedCountries.has(cc)) {
        return {
          decision: "block",
          reason: `Sanctioned jurisdiction (${cc})`,
          matchedEntry: cc,
          overlapScore: 1,
        };
      }
    }

    if (input.walletAddressUrl) {
      try {
        const candidateUrl = input.walletAddressUrl.startsWith("$")
          ? `https://${input.walletAddressUrl.slice(1)}`
          : input.walletAddressUrl.includes("://")
            ? input.walletAddressUrl
            : `https://${input.walletAddressUrl}`;
        const host = new URL(candidateUrl).hostname.toLowerCase();
        if (this.blockedHosts.has(host)) {
          return {
            decision: "block",
            reason: `Blocked counterparty host (${host})`,
            matchedEntry: host,
            overlapScore: 1,
          };
        }
        for (const tld of DEFAULT_OFAC_BLOCKED_TLDS) {
          if (host.endsWith(tld)) {
            return {
              decision: "block",
              reason: `Sanctioned domain TLD (${tld})`,
              matchedEntry: host,
              overlapScore: 1,
            };
          }
        }
      } catch {
        // Non-URL string still undergoes text watchlist checks below.
      }
    }

    const candidates: string[] = [];
    if (input.counterpartyName) candidates.push(input.counterpartyName);
    if (input.walletAddressUrl) candidates.push(input.walletAddressUrl);
    if (input.metadata) {
      const countryMeta = input.metadata.payerCountry ?? input.metadata.country;
      if (isJsonString(countryMeta)) {
        const cc = countryMeta.trim().toUpperCase();
        if (this.blockedCountries.has(cc)) {
          return {
            decision: "block",
            reason: `Sanctioned metadata jurisdiction (${cc})`,
            matchedEntry: cc,
            overlapScore: 1,
          };
        }
      }
      collectStringsFromMetadata(input.metadata, candidates);
    }

    let highestOverlap = 0;
    let highestEntry: string | undefined;

    for (const candidate of candidates) {
      const normCandidate = normalizeText(candidate);
      if (!normCandidate) continue;
      const candidateTokenSet = new Set(significantTokens(normCandidate));

      for (const watch of this.watchlist) {
        if (!watch.normalized) continue;

        if (normCandidate === watch.normalized) {
          return {
            decision: "block",
            reason: "Exact sanctions watchlist match",
            matchedEntry: watch.raw,
            overlapScore: 1,
          };
        }

        if (
          watch.normalized.length >= 5 &&
          normCandidate.includes(watch.normalized)
        ) {
          return {
            decision: "block",
            reason: "Substring sanctions watchlist match",
            matchedEntry: watch.raw,
            overlapScore: 0.95,
          };
        }

        if (watch.tokens.length >= 2 && candidateTokenSet.size > 0) {
          let hits = 0;
          for (const token of watch.tokens) {
            if (candidateTokenSet.has(token)) hits += 1;
          }
          const score = hits / watch.tokens.length;
          if (score > highestOverlap) {
            highestOverlap = score;
            highestEntry = watch.raw;
          }
          if (score >= this.fuzzyTokenThreshold) {
            return {
              decision: "block",
              reason: `Fuzzy sanctions token overlap (${Math.round(score * 100)}%)`,
              matchedEntry: watch.raw,
              overlapScore: score,
            };
          }
        }
      }
    }

    return {
      decision: "allow",
      matchedEntry: highestEntry,
      overlapScore: highestOverlap,
    };
  }
}
