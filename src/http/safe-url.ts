import { lookup as dnsLookupCallback } from "node:dns";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { promisify } from "node:util";

const dnsLookupAsync = promisify(dnsLookupCallback);

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_RESPONSE_BYTES = 65_536;

const FORBIDDEN_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
  ".arpa",
  ".lan",
  ".corp",
  ".intranet",
] as const;

export interface ResolvedDnsRecord {
  address: string;
  family: 4 | 6;
}

export type PublicDnsLookupFn = (
  hostname: string,
) => Promise<ReadonlyArray<ResolvedDnsRecord>>;

export interface SafePublicFetchOptions {
  trustedInternalOrigins?: ReadonlySet<string>;
  dnsLookup?: PublicDnsLookupFn;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

export class PublicUrlRejectedError extends Error {
  readonly code = "UNSAFE_PUBLIC_URL";
  constructor(message = "URL must use https and resolve to a public host") {
    super(message);
    this.name = "PublicUrlRejectedError";
  }
}

export class RemoteResourceFetchError extends Error {
  readonly code = "REMOTE_RESOURCE_UNAVAILABLE";
  constructor(message = "Unable to retrieve remote Open Payments resource") {
    super(message);
    this.name = "RemoteResourceFetchError";
  }
}

function parseStrictIpv4Uint32(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let acc = 0;
  for (const part of parts) {
    if (!/^(?:0|[1-9][0-9]{0,2})$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    acc = ((acc << 8) | octet) >>> 0;
  }
  return acc;
}

function isPublicIpv4Uint32(v4: number): boolean {
  // 0.0.0.0/8 ("this" network)
  if ((v4 & 0xff000000) >>> 0 === 0x00000000) return false;
  // 10.0.0.0/8 (RFC 1918)
  if ((v4 & 0xff000000) >>> 0 === 0x0a000000) return false;
  // 100.64.0.0/10 (RFC 6598 CGNAT / cloud & container mesh / Alibaba IMDS)
  if ((v4 & 0xffc00000) >>> 0 === 0x64400000) return false;
  // 127.0.0.0/8 (Loopback)
  if ((v4 & 0xff000000) >>> 0 === 0x7f000000) return false;
  // 169.254.0.0/16 (Link-local / cloud IMDS)
  if ((v4 & 0xffff0000) >>> 0 === 0xa9fe0000) return false;
  // 172.16.0.0/12 (RFC 1918)
  if ((v4 & 0xfff00000) >>> 0 === 0xac100000) return false;
  // 192.0.0.0/24 (IETF Protocol Assignments)
  if ((v4 & 0xffffff00) >>> 0 === 0xc0000000) return false;
  // 192.0.2.0/24 (TEST-NET-1)
  if ((v4 & 0xffffff00) >>> 0 === 0xc0000200) return false;
  // 192.88.99.0/24 (Deprecated 6to4 relay anycast)
  if ((v4 & 0xffffff00) >>> 0 === 0xc0586300) return false;
  // 192.168.0.0/16 (RFC 1918)
  if ((v4 & 0xffff0000) >>> 0 === 0xc0a80000) return false;
  // 198.18.0.0/15 (Benchmarking)
  if ((v4 & 0xfffe0000) >>> 0 === 0xc6120000) return false;
  // 198.51.100.0/24 (TEST-NET-2)
  if ((v4 & 0xffffff00) >>> 0 === 0xc6336400) return false;
  // 203.0.113.0/24 (TEST-NET-3)
  if ((v4 & 0xffffff00) >>> 0 === 0xcb007100) return false;
  // 224.0.0.0/4 (Multicast) and 240.0.0.0/4 (Reserved + Broadcast)
  if ((v4 & 0xe0000000) >>> 0 === 0xe0000000) return false;

  return true;
}

function expandIpv6Groups(ip: string): number[] | null {
  if (ip.includes("%")) return null;

  let working = ip.toLowerCase();
  let embeddedV4Groups: [number, number] | null = null;

  const lastColon = working.lastIndexOf(":");
  if (lastColon !== -1 && working.slice(lastColon + 1).includes(".")) {
    const v4Part = working.slice(lastColon + 1);
    const v4Uint = parseStrictIpv4Uint32(v4Part);
    if (v4Uint === null) return null;
    embeddedV4Groups = [(v4Uint >>> 16) & 0xffff, v4Uint & 0xffff];
    working = `${working.slice(0, lastColon)}:0:0`;
  }

  const doubleColonParts = working.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (side.length === 0) return [];
    const tokens = side.split(":");
    const out: number[] = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
      out.push(Number.parseInt(tok, 16));
    }
    return out;
  };

  let groups: number[];
  if (doubleColonParts.length === 2) {
    const left = parseSide(doubleColonParts[0] ?? "");
    const right = parseSide(doubleColonParts[1] ?? "");
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  } else {
    const full = parseSide(working);
    if (!full || full.length !== 8) return null;
    groups = full;
  }

  if (groups.length !== 8) return null;
  if (embeddedV4Groups) {
    groups[6] = embeddedV4Groups[0];
    groups[7] = embeddedV4Groups[1];
  }
  return groups;
}

export function isPublicIpAddress(rawIp: string): boolean {
  const trimmed = rawIp.trim();
  const family = isIP(trimmed);
  if (family === 4) {
    const v4 = parseStrictIpv4Uint32(trimmed);
    return v4 !== null && isPublicIpv4Uint32(v4);
  }
  if (family === 6) {
    const g = expandIpv6Groups(trimmed);
    if (!g) return false;
    const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g;

    // IPv4-mapped IPv6 ::ffff:0:0/96 -> validate embedded IPv4
    if (
      g0 === 0 &&
      g1 === 0 &&
      g2 === 0 &&
      g3 === 0 &&
      g4 === 0 &&
      g5 === 0xffff
    ) {
      const embeddedV4 = ((g6 << 16) | g7) >>> 0;
      return isPublicIpv4Uint32(embeddedV4);
    }

    // Require Global Unicast 2000::/3 (rejects ::/128, ::1/128, 64:ff9b::/96, fc00::/7 ULA, fe80::/10 link-local, ff00::/8 multicast)
    if ((g0 & 0xe000) !== 0x2000) return false;

    // Reject IETF special-purpose 2001:0000::/23 (Teredo 2001::/32, Benchmarking 2001:2::/48, ORCHID)
    if (g0 === 0x2001 && g1 < 0x0200) return false;
    // Reject Documentation 2001:db8::/32
    if (g0 === 0x2001 && g1 === 0x0db8) return false;
    // Reject 6to4 2002::/16 (embeds arbitrary IPv4 addresses)
    if (g0 === 0x2002) return false;
    // Reject Documentation 3fff::/20 (RFC 9637)
    if (g0 === 0x3fff && (g1 & 0xf000) === 0x0000) return false;

    return true;
  }
  return false;
}

export function assertPublicHttpsUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new PublicUrlRejectedError("Malformed URL");
  }

  if (parsed.protocol !== "https:") {
    throw new PublicUrlRejectedError("URL must use https://");
  }

  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new PublicUrlRejectedError("URL must not embed credentials");
  }

  if (parsed.port.length > 0) {
    const portNum = Number(parsed.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new PublicUrlRejectedError("URL port is out of range");
    }
  }

  const rawHost = parsed.hostname.trim().toLowerCase();
  if (!rawHost) {
    throw new PublicUrlRejectedError("URL hostname is empty");
  }

  if (rawHost.startsWith("[") && rawHost.endsWith("]")) {
    const ipv6Literal = rawHost.slice(1, -1);
    if (!isPublicIpAddress(ipv6Literal)) {
      throw new PublicUrlRejectedError(
        "URL IPv6 literal is not a public routable address",
      );
    }
    return parsed;
  }

  const cleanHost = rawHost.replace(/\.+$/, "");
  if (!cleanHost) {
    throw new PublicUrlRejectedError("URL hostname is invalid");
  }

  if (isIP(cleanHost) === 4) {
    if (!isPublicIpAddress(cleanHost)) {
      throw new PublicUrlRejectedError(
        "URL IPv4 literal is not a public routable address",
      );
    }
    return parsed;
  }

  if (
    cleanHost === "localhost" ||
    !cleanHost.includes(".") ||
    FORBIDDEN_HOST_SUFFIXES.some((suffix) => cleanHost.endsWith(suffix))
  ) {
    throw new PublicUrlRejectedError("URL hostname is not a public domain");
  }

  return parsed;
}

const defaultDnsLookup: PublicDnsLookupFn = async (
  hostname: string,
): Promise<ReadonlyArray<ResolvedDnsRecord>> => {
  const records = await dnsLookupAsync(hostname, {
    all: true,
    verbatim: true,
  });
  return records
    .filter((rec) => rec.family === 4 || rec.family === 6)
    .map((rec) => ({
      address: rec.address,
      family: rec.family === 6 ? 6 : 4,
    }));
};

function normalizeHeaders(
  headers?: NonNullable<RequestInit["headers"]>,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  const h = new Headers(headers);
  h.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

export function createSafePublicFetch(
  options: SafePublicFetchOptions = {},
): typeof fetch {
  const lookupFn = options.dnsLookup ?? defaultDnsLookup;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  const trustedOrigins = options.trustedInternalOrigins;

  return async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const urlStr =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    let candidateOrigin = "";
    try {
      candidateOrigin = new URL(urlStr).origin;
    } catch {
      throw new PublicUrlRejectedError("Malformed URL");
    }

    if (trustedOrigins?.has(candidateOrigin)) {
      return fetch(input, { ...init, redirect: "error" });
    }

    const parsed = assertPublicHttpsUrl(urlStr);
    const rawHost = parsed.hostname.toLowerCase();
    const cleanHost =
      rawHost.startsWith("[") && rawHost.endsWith("]")
        ? rawHost.slice(1, -1)
        : rawHost.replace(/\.+$/, "");

    let pinnedAddress = "";
    let pinnedFamily: 4 | 6 = 4;

    const literalFamily = isIP(cleanHost);
    if (literalFamily === 4 || literalFamily === 6) {
      if (!isPublicIpAddress(cleanHost)) {
        throw new PublicUrlRejectedError(
          "Target IP is not a public routable address",
        );
      }
      pinnedAddress = cleanHost;
      pinnedFamily = literalFamily;
    } else {
      let resolved: ReadonlyArray<ResolvedDnsRecord>;
      try {
        resolved = await lookupFn(cleanHost);
      } catch {
        throw new RemoteResourceFetchError("DNS resolution failed");
      }
      if (resolved.length === 0) {
        throw new RemoteResourceFetchError(
          "DNS resolution returned no records",
        );
      }
      for (const rec of resolved) {
        if (!isPublicIpAddress(rec.address)) {
          throw new PublicUrlRejectedError(
            "Resolved hostname points to a non-public IP address",
          );
        }
      }
      const primary = resolved[0];
      if (!primary) {
        throw new RemoteResourceFetchError(
          "DNS resolution returned no records",
        );
      }
      pinnedAddress = primary.address;
      pinnedFamily = primary.family;
    }

    const method = (init?.method ?? "GET").toUpperCase();
    const reqHeaders = normalizeHeaders(init?.headers);
    let bodyBuf: Buffer | undefined;
    if (typeof init?.body === "string") {
      bodyBuf = Buffer.from(init.body, "utf8");
      if (!reqHeaders["content-length"]) {
        reqHeaders["content-length"] = String(bodyBuf.byteLength);
      }
    } else if (init?.body instanceof Uint8Array) {
      bodyBuf = Buffer.from(init.body);
      if (!reqHeaders["content-length"]) {
        reqHeaders["content-length"] = String(bodyBuf.byteLength);
      }
    }

    return new Promise<Response>((resolve, reject) => {
      let settled = false;
      const fail = (err: Error): void => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      const req = httpsRequest(
        {
          protocol: "https:",
          hostname: cleanHost,
          servername: literalFamily === 0 ? cleanHost : undefined,
          port: parsed.port ? Number(parsed.port) : 443,
          path: `${parsed.pathname}${parsed.search}`,
          method,
          headers: reqHeaders,
          agent: false,
          timeout: timeoutMs,
          lookup: (_host, lookupOpts, cb) => {
            const wantsAll =
              typeof lookupOpts === "object" &&
              lookupOpts !== null &&
              lookupOpts.all === true;
            if (wantsAll) {
              cb(null, [{ address: pinnedAddress, family: pinnedFamily }]);
            } else {
              cb(null, pinnedAddress, pinnedFamily);
            }
          },
        },
        (res) => {
          const status = res.statusCode ?? 502;
          if (status >= 300 && status < 400) {
            res.resume();
            fail(
              new RemoteResourceFetchError(
                "Redirects are refused for remote Open Payments URLs",
              ),
            );
            return;
          }

          const chunks: Buffer[] = [];
          let total = 0;
          res.on("data", (chunk: Buffer | string) => {
            const buf = Buffer.isBuffer(chunk)
              ? chunk
              : Buffer.from(String(chunk));
            total += buf.byteLength;
            if (total > maxBytes) {
              req.destroy();
              fail(
                new RemoteResourceFetchError(
                  "Remote Open Payments response exceeded maximum size",
                ),
              );
              return;
            }
            chunks.push(buf);
          });
          res.on("error", () => {
            fail(new RemoteResourceFetchError());
          });
          res.on("end", () => {
            if (settled) return;
            settled = true;
            const outHeaders = new Headers();
            for (const [k, v] of Object.entries(res.headers)) {
              if (Array.isArray(v)) {
                outHeaders.set(k, v.join(", "));
              } else if (typeof v === "string") {
                outHeaders.set(k, v);
              }
            }
            resolve(
              new Response(Buffer.concat(chunks), {
                status,
                headers: outHeaders,
              }),
            );
          });
        },
      );

      req.on("socket", (socket) => {
        socket.on("connect", () => {
          const remote = socket.remoteAddress;
          if (remote && !isPublicIpAddress(remote)) {
            req.destroy();
            fail(
              new PublicUrlRejectedError(
                "Connected socket address is not a public IP",
              ),
            );
          }
        });
      });

      req.on("timeout", () => {
        req.destroy();
        fail(new RemoteResourceFetchError("Remote request timed out"));
      });

      req.on("error", (err) => {
        if (err instanceof PublicUrlRejectedError) {
          fail(err);
          return;
        }
        fail(new RemoteResourceFetchError());
      });

      if (bodyBuf) {
        req.write(bodyBuf);
      }
      req.end();
    });
  };
}
