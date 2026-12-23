import { timingSafeEqual } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import {
  LomiInterledgerAdapter,
  WebhookUnauthorizedError,
} from "../adapter/interledger-adapter.js";
import {
  InterledgerDisabledError,
  isPublicDeployment,
  LiveLedgerBlockedError,
  type InterledgerConfig,
} from "../config.js";
import type { LomiFxRatesService } from "../fx/rates-service.js";
import {
  isJsonObject,
  parseJsonObject,
  readBooleanField,
  readNumberField,
  readObjectField,
  readRequiredString,
  readStringField,
  type JsonObject,
  type JsonValue,
} from "../json.js";
import { INDEXED_ADDRESS_STATS } from "../ledger/address-index.js";
import {
  AccountFrozenError,
  InsufficientAvailableBalanceError,
  type LomiLedgerStore,
  StarterPayoutCapExceededError,
} from "../ledger/store.js";
import { isLomiLedgerCurrency } from "../money.js";
import { reconcileCorridorState } from "../ops/reconcile.js";
import type { RhyzaAdminClient } from "../rhyza/admin-client.js";
import {
  buildConsentSecurityPolicy,
  type RhyzaIdpClient,
} from "../rhyza/idp-client.js";
import { OpenPaymentsClient } from "../rhyza/open-payments-client.js";
import type {
  SandboxPeerRegistrationInput,
  SandboxPeerRegistrationResult,
} from "../testing/embedded-cluster.js";
import type {
  KycStatus,
  MerchantAccountStatus,
  MoneyEnvironment,
} from "../types.js";
import {
  renderCorridorPage,
  renderLedgerPage,
  renderOverviewPage,
  renderPeeringPage,
  renderReconcileHtmlPage,
  renderTransactionDetailPage,
} from "./lab-pages.js";
import { prefersHtmlHeader } from "./page-chrome.js";
import { PublicUrlRejectedError, assertPublicHttpsUrl } from "./safe-url.js";

export interface RunningAdapterServer {
  server: Server;
  port: number;
  baseUrl: string;
  close: () => Promise<void>;
}

export interface AdapterHttpServerDeps {
  config: InterledgerConfig;
  store: LomiLedgerStore;
  adapter: LomiInterledgerAdapter;
  fxService: LomiFxRatesService;
  adminClient: RhyzaAdminClient;
  idpClient: RhyzaIdpClient;
  openPaymentsUpstreamBaseUrl?: string;
  openingBalancesMinor?: ReadonlyMap<string, number>;
  ensureDynamicOrgWallet?: (pathName: string) => Promise<boolean>;
  registerExternalSandboxPeer?: (
    input: SandboxPeerRegistrationInput,
  ) => Promise<SandboxPeerRegistrationResult>;
  simulateCorridorRoundTrip?: () => Promise<JsonObject>;
}

async function readRequestBuffer(
  req: IncomingMessage,
  maxBytes = 1_048_576,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buf.length;
    if (total > maxBytes) {
      throw new Error("Request payload exceeds 1 MB limit");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

interface IdempotencyEntry {
  status: "in_flight" | "completed";
  statusCode?: number;
  responseBody?: JsonValue;
}

function readHeader(req: IncomingMessage, name: string): string | undefined {
  const val = req.headers[name.toLowerCase()];
  if (Array.isArray(val)) return val.join(", ");
  return val;
}

async function readRequestBody(
  req: IncomingMessage,
  maxBytes = 1_048_576,
): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += buf.length;
    if (total > maxBytes) {
      throw new Error("Request payload exceeds 1 MB limit");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson<TPayload>(
  res: ServerResponse,
  statusCode: number,
  payload: TPayload,
  extraHeaders: ReadonlyArray<readonly [string, string]> = [],
): void {
  const body = JSON.stringify(payload);
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("content-length", String(Buffer.byteLength(body)));
  for (const [headerName, headerVal] of extraHeaders) {
    res.setHeader(headerName, headerVal);
  }
  res.statusCode = statusCode;
  res.end(body);
}

function sendHtml(
  res: ServerResponse,
  statusCode: number,
  html: string,
  extraHeaders: ReadonlyArray<readonly [string, string]> = [],
): void {
  res.setHeader("content-type", "text/html; charset=utf-8");
  res.setHeader("content-length", String(Buffer.byteLength(html)));
  for (const [headerName, headerVal] of extraHeaders) {
    res.setHeader(headerName, headerVal);
  }
  res.statusCode = statusCode;
  res.end(html);
}

function checkLabKeyValue(
  provided: string | undefined,
  config: InterledgerConfig,
): "ok" | "missing_server_key" | "unauthorized" {
  if (!config.labApiKey) {
    return isPublicDeployment(config) ? "missing_server_key" : "ok";
  }
  if (!provided) return "unauthorized";
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(config.labApiKey, "utf8");
  if (a.length !== b.length) return "unauthorized";
  return timingSafeEqual(a, b) ? "ok" : "unauthorized";
}

function checkLabKey(
  req: IncomingMessage,
  config: InterledgerConfig,
): "ok" | "missing_server_key" | "unauthorized" {
  return checkLabKeyValue(readHeader(req, "x-lab-key"), config);
}

function parseKycStatus(raw: string | undefined): KycStatus {
  if (
    raw === "not_submitted" ||
    raw === "starter_business" ||
    raw === "approved" ||
    raw === "rejected"
  ) {
    return raw;
  }
  return "starter_business";
}

function parseAccountStatus(raw: string | undefined): MerchantAccountStatus {
  return raw === "frozen" ? "frozen" : "active";
}

function parseEnvMode(
  raw: string | undefined,
  fallback: MoneyEnvironment,
): MoneyEnvironment {
  if (raw === "live") return "live";
  if (raw === "test") return "test";
  return fallback;
}

function sanitizeHostHeader(raw: string | undefined): string {
  const candidate = raw?.split(",")[0]?.trim() ?? "";
  if (!candidate || candidate.length > 255) return "localhost";
  try {
    const parsed = new URL(`http://${candidate}`);
    if (
      parsed.username.length > 0 ||
      parsed.password.length > 0 ||
      parsed.pathname !== "/" ||
      parsed.search.length > 0 ||
      parsed.hash.length > 0
    ) {
      return "localhost";
    }
    return parsed.host;
  } catch {
    return "localhost";
  }
}

export function createAdapterHttpServer(deps: AdapterHttpServerDeps): Server {
  const sendIdempotency = new Map<string, IdempotencyEntry>();
  const opDiscovery = new OpenPaymentsClient();
  const upstreamOpBase = (
    deps.openPaymentsUpstreamBaseUrl ?? deps.config.rhyzaOpenPaymentsUrl
  ).replace(/\/+$/, "");
  const upstreamOrigin = new URL(upstreamOpBase).origin;

  return createServer(async (req, res) => {
    try {
      const method = (req.method ?? "GET").toUpperCase();
      const forwardedHost =
        readHeader(req, "x-lomi-public-host") ??
        readHeader(req, "x-forwarded-host");
      const rawProto =
        readHeader(req, "x-forwarded-proto")
          ?.split(",")[0]
          ?.trim()
          .toLowerCase() ?? "http";
      const forwardedProto = rawProto === "https" ? "https" : "http";
      const hostHeader = sanitizeHostHeader(forwardedHost ?? req.headers.host);
      const safeReqTarget = `/${(req.url ?? "/").replace(/^\/+/, "")}`;
      const parsedUrl = new URL(
        safeReqTarget,
        `${forwardedProto}://${hostHeader}`,
      );
      const pathname = parsedUrl.pathname.replace(/\/+$/, "") || "/";
      const isOpenHost = hostHeader.toLowerCase().startsWith("open.");
      const publicOrigin = isOpenHost
        ? `${forwardedProto}://${hostHeader}`
        : deps.config.publicBaseUrl || `${forwardedProto}://${hostHeader}`;
      const publicOpBase = isOpenHost ? publicOrigin : `${publicOrigin}/op`;
      const wantsHtml = prefersHtmlHeader(
        readHeader(req, "accept"),
        parsedUrl.searchParams.get("format"),
      );

      const rewriteUpstreamUrls = (obj: JsonObject): JsonObject => {
        const serialized = JSON.stringify(obj)
          .split(`${upstreamOpBase}/gnap`)
          .join(publicOpBase)
          .split(upstreamOpBase)
          .join(publicOpBase);
        return parseJsonObject(serialized);
      };

      // 0. Public overview (`GET /` and `GET /walkthrough`)
      if (
        method === "GET" &&
        (pathname === "/" || pathname === "/walkthrough")
      ) {
        if (pathname === "/walkthrough" || wantsHtml) {
          sendHtml(
            res,
            200,
            renderOverviewPage({
              publicOrigin,
              publicOpBase,
              embeddedTwin: deps.config.embeddedTwin,
              accounts: deps.store.listAccounts(),
              bindings: deps.store.listBindings(),
              transactions: deps.store.listTransactions(),
            }),
          );
          return;
        }
        const bindings = deps.store.listBindings();
        sendJson(res, 200, {
          service: "@lomi./interledger",
          status: "ok",
          mode: deps.config.embeddedTwin
            ? "embedded_rhyza_sandbox"
            : "external_rhyza",
          environment: deps.config.moneyEnvironment,
          allowLiveLedger: deps.config.allowLiveLedger,
          supportedAssets: ["XOF", "EUR", "USD", "KES"],
          openPaymentsBaseUrl: publicOpBase,
          ilpOverHttpEndpoint: `${publicOpBase}/ilp`,
          peeringPortalUrl: `${publicOrigin}/peering`,
          indexedAddressPool: INDEXED_ADDRESS_STATS,
          openPaymentsDiscovery: bindings.map((b) => ({
            collectCode: b.collectCode,
            paymentPointer: `$${new URL(publicOpBase).host}${new URL(publicOpBase).pathname.replace(/\/+$/, "")}/${b.pathName}`,
            walletAddressUrl: `${publicOpBase}/${b.pathName}`,
            jwksUrl: `${publicOpBase}/${b.pathName}/jwks.json`,
          })),
          publicEndpoints: [
            "GET /health",
            "GET /ready",
            "GET /rates?base=XOF",
            `GET ${isOpenHost ? "" : "/op"}/:pathName`,
            `GET ${isOpenHost ? "" : "/op"}/:pathName/jwks.json`,
            `POST ${isOpenHost ? "/" : "/op"} (GNAP Grant Request)`,
            `POST ${isOpenHost ? "" : "/op"}/incoming-payments`,
            `GET ${isOpenHost ? "" : "/op"}/incoming-payments/:id`,
            `POST ${isOpenHost ? "" : "/op"}/quotes`,
            `GET ${isOpenHost ? "" : "/op"}/quotes/:id`,
            `POST ${isOpenHost ? "" : "/op"}/ilp (ILP-over-HTTP binary OER 0x0c + JSON)`,
          ],
        });
        return;
      }

      // 0b. Lab HTML UI pages & self-serve peering (`/peering`, `/peers/register`, `/corridor`, `/ledger`, `/reconcile`)
      if (method === "GET" && pathname === "/peering") {
        sendHtml(
          res,
          200,
          renderPeeringPage({
            publicOpBase: "https://open.lomi.africa",
          }),
        );
        return;
      }

      if (
        method === "POST" &&
        (pathname === "/peering/register" || pathname === "/peers/register")
      ) {
        if (!deps.registerExternalSandboxPeer) {
          if (pathname === "/peers/register") {
            sendJson(res, 400, {
              error:
                "Self-serve sandbox peering is only active in embedded sandbox mode",
            });
          } else {
            sendHtml(
              res,
              400,
              renderPeeringPage({
                publicOpBase: "https://open.lomi.africa",
                banner: {
                  kind: "err",
                  text: "Self-serve sandbox peering is disabled in external Rhyza mode.",
                },
              }),
            );
          }
          return;
        }

        const rawBody = await readRequestBody(req);
        const isForm = pathname === "/peering/register";
        let peerName = "";
        let rawAsset = "USD";
        let ilpStaticAddress = "";
        let outgoingEndpoint = "";
        let outgoingAuthToken = "";

        if (isForm) {
          const form = new URLSearchParams(rawBody);
          peerName = form.get("peerName")?.trim() ?? "";
          rawAsset = (form.get("assetCode")?.trim() ?? "USD").toUpperCase();
          ilpStaticAddress = form.get("ilpStaticAddress")?.trim() ?? "";
          outgoingEndpoint = form.get("outgoingEndpoint")?.trim() ?? "";
          outgoingAuthToken = form.get("outgoingAuthToken")?.trim() ?? "";
        } else {
          const bodyObj = parseJsonObject(rawBody);
          peerName = readStringField(bodyObj, "peerName")?.trim() ?? "";
          rawAsset = (
            readStringField(bodyObj, "assetCode")?.trim() ?? "USD"
          ).toUpperCase();
          ilpStaticAddress =
            readStringField(bodyObj, "ilpStaticAddress")?.trim() ?? "";
          outgoingEndpoint =
            readStringField(bodyObj, "outgoingEndpoint")?.trim() ?? "";
          outgoingAuthToken =
            readStringField(bodyObj, "outgoingAuthToken")?.trim() ?? "";
        }

        const validAsset: "XOF" | "EUR" | "USD" | "KES" =
          rawAsset === "XOF" ||
          rawAsset === "EUR" ||
          rawAsset === "USD" ||
          rawAsset === "KES"
            ? rawAsset
            : "USD";

        let hasValidPeerEndpoint = false;
        if (outgoingEndpoint.length > 0) {
          try {
            assertPublicHttpsUrl(outgoingEndpoint);
            hasValidPeerEndpoint = true;
          } catch {
            hasValidPeerEndpoint = false;
          }
        }

        if (
          !peerName ||
          !ilpStaticAddress ||
          !hasValidPeerEndpoint ||
          !/^[a-z0-9][a-z0-9._-]{1,80}$/i.test(ilpStaticAddress)
        ) {
          if (!isForm) {
            sendJson(res, 400, {
              error:
                "peerName, valid ilpStaticAddress, and public https outgoingEndpoint are required",
            });
          } else {
            sendHtml(
              res,
              400,
              renderPeeringPage({
                publicOpBase: "https://open.lomi.africa",
                banner: {
                  kind: "err",
                  text: "Please provide a valid peer name, static ILP address (e.g. g.partner.staging), and HTTPS ILP endpoint.",
                },
              }),
            );
          }
          return;
        }

        const reg = await deps.registerExternalSandboxPeer({
          peerName,
          assetCode: validAsset,
          ilpStaticAddress,
          outgoingEndpoint,
          outgoingAuthToken: outgoingAuthToken || undefined,
        });

        if (!isForm) {
          sendJson(
            res,
            201,
            {
              ...reg,
              lomiIlpHttpEndpoint: `${publicOpBase}/ilp`,
              openPaymentsBaseUrl: publicOpBase,
            },
            [["access-control-allow-origin", "*"]],
          );
          return;
        }

        sendHtml(
          res,
          201,
          renderPeeringPage({
            publicOpBase: "https://open.lomi.africa",
            banner: {
              kind: "ok",
              text: `Sandbox peer "${reg.peerName}" registered with ${reg.seededLiquidityMinor.toLocaleString("en-US")} minor units of ${reg.assetCode} test liquidity. Copy your Rafiki or Rhyza snippet below.`,
            },
            registeredPeer: {
              ...reg,
              theirOutgoingEndpoint: outgoingEndpoint,
              theirStaticIlpAddress: ilpStaticAddress,
              theirIncomingToken:
                outgoingAuthToken || "(auto-generated on lomi.)",
            },
          }),
        );
        return;
      }

      if (method === "GET" && pathname === "/corridor") {
        sendHtml(
          res,
          200,
          renderCorridorPage({
            publicOrigin,
            fxService: deps.fxService,
            store: deps.store,
          }),
        );
        return;
      }

      if (method === "POST" && pathname === "/corridor/run") {
        const formRaw = await readRequestBody(req);
        const params = new URLSearchParams(formRaw);
        const submittedKey = params.get("labKey")?.trim() ?? "";
        const keyCheck = checkLabKeyValue(submittedKey, deps.config);
        if (keyCheck !== "ok") {
          sendHtml(
            res,
            keyCheck === "missing_server_key" ? 503 : 401,
            renderCorridorPage({
              publicOrigin,
              fxService: deps.fxService,
              store: deps.store,
              banner: {
                kind: "err",
                text: "Invalid operator lab key. Public visitors can inspect the walkthrough and ledger without running a new transfer.",
              },
            }),
          );
          return;
        }
        if (!deps.simulateCorridorRoundTrip) {
          sendHtml(
            res,
            400,
            renderCorridorPage({
              publicOrigin,
              fxService: deps.fxService,
              store: deps.store,
              banner: {
                kind: "err",
                text: "Embedded corridor simulator is disabled in external Rhyza mode.",
              },
            }),
          );
          return;
        }
        const simulation = await deps.simulateCorridorRoundTrip();
        sendHtml(
          res,
          200,
          renderCorridorPage({
            publicOrigin,
            fxService: deps.fxService,
            store: deps.store,
            banner: {
              kind: "ok",
              text: "Corridor round-trip settled (+10,000 XOF incoming collect, 1,000.00 KES outgoing supplier payment, three-way reconcile clean).",
            },
            simulation,
          }),
        );
        return;
      }

      if (method === "GET" && pathname === "/ledger") {
        sendHtml(
          res,
          200,
          renderLedgerPage({
            publicOrigin,
            accounts: deps.store.listAccounts(),
            bindings: deps.store.listBindings(),
            transactions: deps.store.listTransactions(),
          }),
        );
        return;
      }

      const ledgerDetailMatch = /^\/ledger\/([^/]+)$/.exec(pathname);
      if (method === "GET" && ledgerDetailMatch?.[1]) {
        const tx = deps.store.getTransaction(
          decodeURIComponent(ledgerDetailMatch[1]),
        );
        if (!tx) {
          sendJson(res, 404, { error: "Transaction not found" });
          return;
        }
        sendHtml(res, 200, renderTransactionDetailPage({ tx }));
        return;
      }

      if (method === "GET" && pathname === "/reconcile") {
        const report = await reconcileCorridorState({
          store: deps.store,
          adminClient: deps.adminClient,
          environment: deps.config.moneyEnvironment,
          openingBalancesMinor: deps.openingBalancesMinor,
        });
        sendHtml(res, 200, renderReconcileHtmlPage(report));
        return;
      }

      // 1. Public health & readiness probes
      if (
        method === "GET" &&
        (pathname === "/health" || pathname === "/healthz")
      ) {
        sendJson(res, 200, {
          status: "ok",
          enabled: deps.config.enabled,
          embeddedTwin: deps.config.embeddedTwin,
          environment: deps.config.moneyEnvironment,
          timestamp: new Date().toISOString(),
        });
        return;
      }

      if (method === "GET" && pathname === "/ready") {
        sendJson(res, 200, {
          ready: deps.config.enabled,
          embeddedTwin: deps.config.embeddedTwin,
          environment: deps.config.moneyEnvironment,
          allowLiveLedger: deps.config.allowLiveLedger,
          accountsCount: deps.store.listAccounts().length,
          bindingsCount: deps.store.listBindings().length,
        });
        return;
      }

      // 2. Public Open Payments Auth, Resource & ILP-over-HTTP proxy (`/op/...` and root on `open.*`)
      if (method === "OPTIONS") {
        res.writeHead(204, {
          "access-control-allow-origin": "*",
          "access-control-allow-methods": "GET, POST, OPTIONS",
          "access-control-allow-headers":
            "Content-Type, Authorization, Signature, Signature-Input, Content-Digest",
        });
        res.end();
        return;
      }

      const opSubpath =
        pathname === "/op"
          ? "/"
          : pathname.startsWith("/op/")
            ? pathname.slice(3)
            : isOpenHost
              ? pathname
              : null;

      if (opSubpath !== null) {
        // 2a. GNAP Grant Request (`POST /op` or `POST /` on open.*)
        if (method === "POST" && opSubpath === "/") {
          const bodyStr = await readRequestBody(req);
          const upRes = await fetch(`${upstreamOpBase}/gnap`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: bodyStr,
          });
          const upJson = parseJsonObject(await upRes.text());
          const rewritten = rewriteUpstreamUrls(upJson);
          if (rewritten.interact && isJsonObject(rewritten.interact)) {
            const redir = readStringField(rewritten.interact, "redirect");
            if (redir) {
              const u = new URL(redir);
              rewritten.interact = {
                ...rewritten.interact,
                redirect: `${publicOrigin}/idp/consent${u.search}`,
              };
            }
          }
          sendJson(res, upRes.status, rewritten, [
            ["access-control-allow-origin", "*"],
          ]);
          return;
        }

        const gnapContMatch = /^\/continue\/([^/]+)$/.exec(opSubpath);
        if (method === "POST" && gnapContMatch?.[1]) {
          const bodyStr = await readRequestBody(req);
          const upRes = await fetch(
            `${upstreamOpBase}/gnap/continue/${encodeURIComponent(gnapContMatch[1])}`,
            {
              method: "POST",
              headers: {
                "content-type": "application/json",
                authorization: readHeader(req, "authorization") ?? "",
              },
              body: bodyStr,
            },
          );
          const upJson = parseJsonObject(await upRes.text());
          sendJson(res, upRes.status, rewriteUpstreamUrls(upJson), [
            ["access-control-allow-origin", "*"],
          ]);
          return;
        }

        // 2b. ILP-over-HTTP Peer Endpoint (`POST /op/ilp` or `POST /ilp` on open.*)
        if (method === "POST" && opSubpath === "/ilp") {
          const rawBuf = await readRequestBuffer(req);
          type IlpUpstreamHeaders = {
            "content-type": string;
            authorization: string;
            "x-ilp-fulfillment-hex"?: string;
          };
          const customPreimage = readHeader(req, "x-ilp-fulfillment-hex");
          const headers: IlpUpstreamHeaders = {
            "content-type":
              readHeader(req, "content-type") ?? "application/octet-stream",
            authorization: readHeader(req, "authorization") ?? "",
          };
          if (customPreimage) {
            headers["x-ilp-fulfillment-hex"] = customPreimage;
          }
          const upRes = await fetch(`${upstreamOpBase}/ilp`, {
            method: "POST",
            headers,
            body: new Uint8Array(rawBuf),
          });
          const respBuf = Buffer.from(await upRes.arrayBuffer());
          const ct =
            upRes.headers.get("content-type") ?? "application/octet-stream";
          res.writeHead(upRes.status, {
            "content-type": ct,
            "content-length": String(respBuf.length),
            "access-control-allow-origin": "*",
          });
          res.end(respBuf);
          return;
        }

        // 2c. Open Payments Incoming Payments (`POST` & `GET /incoming-payments`)
        if (method === "POST" && opSubpath === "/incoming-payments") {
          const rawStr = await readRequestBody(req);
          const parsedBody = parseJsonObject(rawStr);
          const wAddr = readStringField(parsedBody, "walletAddress");
          if (wAddr && deps.ensureDynamicOrgWallet) {
            const tail = wAddr.replace(/\/+$/, "").split("/").pop() ?? "";
            await deps.ensureDynamicOrgWallet(tail);
          }
          const upRes = await fetch(
            `${upstreamOpBase}/open-payments/incoming-payments`,
            {
              method: "POST",
              headers: {
                "content-type": "application/json",
                authorization: readHeader(req, "authorization") ?? "",
              },
              body: rawStr,
            },
          );
          const upJson = parseJsonObject(await upRes.text());
          sendJson(res, upRes.status, rewriteUpstreamUrls(upJson), [
            ["access-control-allow-origin", "*"],
          ]);
          return;
        }

        const opIncomingMatch = /^\/incoming-payments\/([^/]+)$/.exec(
          opSubpath,
        );
        if (method === "GET" && opIncomingMatch?.[1]) {
          const intentId = decodeURIComponent(opIncomingMatch[1]);
          const incoming = await opDiscovery.getPublicIncomingPayment(
            `${upstreamOpBase}/incoming-payments/${encodeURIComponent(intentId)}`,
          );
          const rewritten: JsonObject = parseJsonObject(
            JSON.stringify(incoming),
          );
          rewritten.id = `${publicOpBase}/incoming-payments/${intentId}`;
          rewritten.authServer = publicOpBase;
          if (incoming.walletAddress) {
            const tail = incoming.walletAddress.split("/").pop() ?? "";
            rewritten.walletAddress = `${publicOpBase}/${tail}`;
          }
          sendJson(res, 200, rewritten, [["access-control-allow-origin", "*"]]);
          return;
        }

        // 2d. Open Payments Quotes (`POST` & `GET /quotes`)
        if (method === "POST" && opSubpath === "/quotes") {
          const authHeader = readHeader(req, "authorization")?.trim() ?? "";
          if (!authHeader) {
            sendJson(
              res,
              401,
              {
                error: "invalid_token",
                message: "Valid GNAP access token required",
              },
              [["access-control-allow-origin", "*"]],
            );
            return;
          }

          const rawStr = await readRequestBody(req);
          const parsedBody = parseJsonObject(rawStr);
          const recStr = readRequiredString(parsedBody, "receiver").trim();
          if (recStr.includes("..")) {
            throw new PublicUrlRejectedError("Invalid receiver URL");
          }
          let parsedRec: URL;
          try {
            parsedRec = new URL(recStr);
          } catch {
            throw new PublicUrlRejectedError("Invalid receiver URL");
          }

          const hostOrigin = `${forwardedProto}://${hostHeader}`;
          const isSamePublicOrigin =
            parsedRec.origin === publicOrigin ||
            parsedRec.origin === hostOrigin;

          if (isSamePublicOrigin) {
            if (
              parsedRec.username.length > 0 ||
              parsedRec.password.length > 0 ||
              parsedRec.search.length > 0
            ) {
              throw new PublicUrlRejectedError("Invalid receiver URL");
            }
            const cleanRecPath = parsedRec.pathname.replace(/\/+$/, "");
            const localIntentMatch =
              /^\/(?:op\/)?incoming-payments\/([^/]+)$/.exec(cleanRecPath);
            if (!localIntentMatch?.[1]) {
              throw new PublicUrlRejectedError("Invalid receiver URL");
            }
            parsedBody.receiver = `${upstreamOpBase}/incoming-payments/${encodeURIComponent(decodeURIComponent(localIntentMatch[1]))}`;
          } else if (parsedRec.origin === upstreamOrigin) {
            throw new PublicUrlRejectedError("Invalid receiver URL");
          } else {
            assertPublicHttpsUrl(recStr);
          }

          const upRes = await fetch(`${upstreamOpBase}/open-payments/quotes`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: authHeader,
            },
            body: JSON.stringify(parsedBody),
          });
          const upJson = parseJsonObject(await upRes.text());
          const outQuote = rewriteUpstreamUrls(upJson);
          if (upRes.ok) outQuote.receiver = recStr;
          sendJson(res, upRes.status, outQuote, [
            ["access-control-allow-origin", "*"],
          ]);
          return;
        }

        const opQuoteMatch = /^\/quotes\/([^/]+)$/.exec(opSubpath);
        if (method === "GET" && opQuoteMatch?.[1]) {
          const upRes = await fetch(
            `${upstreamOpBase}/open-payments/quotes/${encodeURIComponent(opQuoteMatch[1])}`,
            {
              headers: {
                authorization: readHeader(req, "authorization") ?? "",
              },
            },
          );
          const upJson = parseJsonObject(await upRes.text());
          sendJson(res, upRes.status, rewriteUpstreamUrls(upJson), [
            ["access-control-allow-origin", "*"],
          ]);
          return;
        }

        // 2e. Wallet JWKS & Wallet Address Discovery (`GET /:pathName/jwks.json` & `GET /:pathName`)
        const opJwksMatch = /^\/([^/]+)\/jwks\.json$/.exec(opSubpath);
        if (method === "GET" && opJwksMatch?.[1]) {
          const pathName = decodeURIComponent(opJwksMatch[1]);
          if (deps.ensureDynamicOrgWallet) {
            await deps.ensureDynamicOrgWallet(pathName);
          }
          const keys = await opDiscovery.getWalletAddressJwks(
            `${upstreamOpBase}/${encodeURIComponent(pathName)}`,
          );
          sendJson(res, 200, { keys }, [["access-control-allow-origin", "*"]]);
          return;
        }

        const reservedRootPaths = new Set([
          "peering",
          "peers",
          "corridor",
          "ledger",
          "reconcile",
          "health",
          "healthz",
          "ready",
          "rates",
          "webhooks",
          "idp",
          "sandbox",
          "accounts",
          "collect",
          "send",
          "transactions",
          "ops",
        ]);
        const opWalletMatch = /^\/([^/]+)$/.exec(opSubpath);
        if (
          method === "GET" &&
          opWalletMatch?.[1] &&
          (!isOpenHost || !reservedRootPaths.has(opWalletMatch[1]))
        ) {
          const pathName = decodeURIComponent(opWalletMatch[1]);
          if (deps.ensureDynamicOrgWallet) {
            await deps.ensureDynamicOrgWallet(pathName);
          }
          const wallet = await opDiscovery.getWalletAddress(
            `${upstreamOpBase}/${encodeURIComponent(pathName)}`,
          );
          sendJson(
            res,
            200,
            {
              id: `${publicOpBase}/${pathName}`,
              publicName: wallet.publicName,
              assetCode: wallet.assetCode,
              assetScale: wallet.assetScale,
              resourceServer: publicOpBase,
              authServer: publicOpBase,
            },
            [["access-control-allow-origin", "*"]],
          );
          return;
        }
      }

      // 3. Rhyza FX Pull endpoint (`GET /rates?base=XOF&peerId=...`)
      if (method === "GET" && pathname === "/rates") {
        const base = parsedUrl.searchParams.get("base");
        const peerId = parsedUrl.searchParams.get("peerId") ?? undefined;
        if (!base || base.trim().length === 0) {
          sendJson(res, 400, {
            error: 'Missing mandatory query parameter: "base"',
          });
          return;
        }
        const ratesPayload = deps.fxService.getPullRates(base, peerId);
        if (!ratesPayload) {
          sendJson(res, 404, {
            error: `Rate not found for base asset "${base}"`,
          });
          return;
        }
        sendJson(res, 200, ratesPayload);
        return;
      }

      // 4. Rhyza Webhook listener (`POST /webhooks/rhyza` and `POST /webhooks`)
      if (
        method === "POST" &&
        (pathname === "/webhooks/rhyza" || pathname === "/webhooks")
      ) {
        const rawBody = await readRequestBody(req);
        const signatureHeader =
          readHeader(req, "x-rhyza-webhook-signature") ??
          readHeader(req, "x-webhook-signature");
        const result = await deps.adapter.handleWebhook({
          rawBody,
          signatureHeader,
        });
        sendJson(res, 200, result);
        return;
      }

      // 5. Open Payments IdP Consent screen & accept/reject endpoints (with anti-clickjacking CSP)
      const csp = buildConsentSecurityPolicy(deps.config.rhyzaAuthUrl);
      if (method === "GET" && pathname === "/idp/consent") {
        const interactId = parsedUrl.searchParams.get("interactId");
        if (!interactId) {
          sendJson(res, 400, { error: "Missing interactId query parameter" }, [
            ["content-security-policy", csp],
          ]);
          return;
        }
        const grant = await deps.idpClient.getGrant(interactId);
        sendJson(res, 200, { grant }, [["content-security-policy", csp]]);
        return;
      }

      // Operator/API endpoints below require X-Lab-Key (and fail closed with 503 on public hosts if unset)
      const authStatus = checkLabKey(req, deps.config);
      if (authStatus === "missing_server_key") {
        sendJson(res, 503, {
          error: "LAB_API_KEY must be configured on public deployments",
          code: "LAB_KEY_NOT_CONFIGURED",
        });
        return;
      }
      if (authStatus === "unauthorized") {
        sendJson(res, 401, {
          error: "Unauthorized: invalid or missing X-Lab-Key",
        });
        return;
      }

      const consentDecisionMatch =
        /^\/idp\/consent\/([^/]+)\/(accept|reject)$/.exec(pathname);
      if (
        method === "POST" &&
        consentDecisionMatch?.[1] &&
        consentDecisionMatch[2]
      ) {
        const grantId = decodeURIComponent(consentDecisionMatch[1]);
        const decision = consentDecisionMatch[2];
        if (decision === "accept") {
          await deps.idpClient.acceptInteraction(grantId);
        } else {
          await deps.idpClient.rejectInteraction(grantId);
        }
        sendJson(res, 202, { grantId, decision }, [
          ["content-security-policy", csp],
        ]);
        return;
      }

      // 6. Embedded sandbox round-trip simulator (`POST /sandbox/simulate-corridor`)
      if (method === "POST" && pathname === "/sandbox/simulate-corridor") {
        if (!deps.simulateCorridorRoundTrip) {
          sendJson(res, 400, {
            error:
              "Sandbox corridor simulator is only enabled when RHYZA_EMBEDDED_TWIN=true",
          });
          return;
        }
        const simulation = await deps.simulateCorridorRoundTrip();
        sendJson(res, 200, simulation);
        return;
      }

      // 7. Merchant account management (test ledger seeding & freeze sync)
      if (method === "GET" && pathname === "/accounts") {
        sendJson(res, 200, {
          accounts: deps.store.listAccounts(),
          bindings: deps.store.listBindings(),
        });
        return;
      }

      if (method === "POST" && pathname === "/accounts") {
        const body = parseJsonObject(await readRequestBody(req));
        const rawCurrency = (
          readStringField(body, "currencyCode") ?? "XOF"
        ).toUpperCase();
        if (!isLomiLedgerCurrency(rawCurrency)) {
          sendJson(res, 400, {
            error: `Unsupported ledger currency: ${rawCurrency}`,
          });
          return;
        }
        const account = deps.store.upsertMerchantAccount({
          accountId: readStringField(body, "accountId"),
          organizationId: readRequiredString(body, "organizationId"),
          organizationName: readRequiredString(body, "organizationName"),
          collectCode: readRequiredString(body, "collectCode"),
          currencyCode: rawCurrency,
          environment: parseEnvMode(
            readStringField(body, "environment"),
            deps.config.moneyEnvironment,
          ),
          status: parseAccountStatus(readStringField(body, "status")),
          kycStatus: parseKycStatus(readStringField(body, "kycStatus")),
          starterPayoutCapXof: readNumberField(body, "starterPayoutCapXof"),
          liveBalanceMinor: readNumberField(body, "liveBalanceMinor"),
          testBalanceMinor: readNumberField(body, "testBalanceMinor"),
          withdrawnTotalXof: readNumberField(body, "withdrawnTotalXof"),
        });
        sendJson(res, 201, { account });
        return;
      }

      const accountStatusMatch = /^\/accounts\/([^/]+)\/status$/.exec(pathname);
      if (method === "POST" && accountStatusMatch?.[1]) {
        const accountId = decodeURIComponent(accountStatusMatch[1]);
        const body = parseJsonObject(await readRequestBody(req));
        const status = parseAccountStatus(readRequiredString(body, "status"));
        const sync = await deps.adapter.syncMerchantAccountStatus(
          accountId,
          status,
        );
        sendJson(res, 200, {
          account: deps.store.getAccount(accountId),
          rhyzaSynced: sync.synced,
          syncError: sync.syncError,
        });
        return;
      }

      const accountGetMatch = /^\/accounts\/([^/]+)$/.exec(pathname);
      if (method === "GET" && accountGetMatch?.[1]) {
        const accountId = decodeURIComponent(accountGetMatch[1]);
        const account = deps.store.getAccount(accountId);
        if (!account) {
          sendJson(res, 404, { error: "Account not found" });
          return;
        }
        const binding = deps.store.getBindingByAccount(accountId);
        sendJson(res, 200, {
          account,
          binding: binding ?? null,
          availableBalanceMinor: deps.store.availableBalanceMinor(
            accountId,
            account.environment,
          ),
        });
        return;
      }

      // 8. Provision Open Payments Wallet Address on existing collect code
      if (method === "POST" && pathname === "/collect/address") {
        const body = parseJsonObject(await readRequestBody(req));
        const result = await deps.adapter.provisionMerchantAddress({
          accountId: readRequiredString(body, "accountId"),
          registerClientKey: readBooleanField(body, "registerClientKey"),
        });
        sendJson(res, 201, result);
        return;
      }

      // 9. Create incoming Open Payments collect intent / QR code
      if (method === "POST" && pathname === "/collect/intents") {
        const body = parseJsonObject(await readRequestBody(req));
        const result = await deps.adapter.createCollectIntent({
          accountId: readRequiredString(body, "accountId"),
          amountMinor: readNumberField(body, "amountMinor"),
          expiresInSeconds: readNumberField(body, "expiresInSeconds"),
          description: readStringField(body, "description"),
          metadata: readObjectField(body, "metadata"),
        });
        sendJson(res, 201, result);
        return;
      }

      // 10. Quote & Send outgoing Open Payments transfer (with Idempotency-Key support)
      if (method === "POST" && pathname === "/send") {
        const idempotencyKey = readHeader(req, "idempotency-key")?.trim();
        if (idempotencyKey) {
          const existing = sendIdempotency.get(idempotencyKey);
          if (existing?.status === "in_flight") {
            sendJson(res, 409, {
              error: "Idempotent request already in progress",
            });
            return;
          }
          if (
            existing?.status === "completed" &&
            existing.statusCode !== undefined &&
            existing.responseBody !== undefined
          ) {
            const replayPayload = isJsonObject(existing.responseBody)
              ? existing.responseBody
              : { result: existing.responseBody };
            sendJson(res, existing.statusCode, replayPayload, [
              ["idempotent-replayed", "true"],
            ]);
            return;
          }
          sendIdempotency.set(idempotencyKey, { status: "in_flight" });
        }

        try {
          const body = parseJsonObject(await readRequestBody(req));
          const result = await deps.adapter.sendOutgoingPayment({
            accountId: readRequiredString(body, "accountId"),
            destinationIncomingPaymentUrl: readRequiredString(
              body,
              "destinationIncomingPaymentUrl",
            ),
            debitAmountMinor: readNumberField(body, "debitAmountMinor"),
            receiveAmountMinor: readNumberField(body, "receiveAmountMinor"),
            counterpartyName: readStringField(body, "counterpartyName"),
            counterpartyCountry: readStringField(body, "counterpartyCountry"),
            grantIdToApprove: readStringField(body, "grantIdToApprove"),
            metadata: readObjectField(body, "metadata"),
          });
          const payloadJson = parseJsonObject(JSON.stringify(result));
          if (idempotencyKey) {
            sendIdempotency.set(idempotencyKey, {
              status: "completed",
              statusCode: 201,
              responseBody: payloadJson,
            });
          }
          sendJson(res, 201, payloadJson);
          return;
        } catch (err) {
          if (idempotencyKey) {
            sendIdempotency.delete(idempotencyKey);
          }
          throw err;
        }
      }

      // 11. Transactions & Reconcile endpoints
      if (method === "GET" && pathname === "/transactions") {
        sendJson(res, 200, {
          transactions: deps.store.listTransactions(),
          movements: deps.store.listMovements(),
          holds: deps.store.listHolds(),
        });
        return;
      }

      if (method === "GET" && pathname === "/ops/reconcile") {
        const report = await reconcileCorridorState({
          store: deps.store,
          adminClient: deps.adminClient,
          environment: deps.config.moneyEnvironment,
          openingBalancesMinor: deps.openingBalancesMinor,
        });
        sendJson(res, 200, report);
        return;
      }

      sendJson(res, 404, { error: `Route not found: ${method} ${pathname}` });
    } catch (err) {
      if (err instanceof WebhookUnauthorizedError) {
        sendJson(res, 401, { error: err.message, code: err.code });
        return;
      }
      if (
        err instanceof InterledgerDisabledError ||
        err instanceof LiveLedgerBlockedError
      ) {
        sendJson(res, 403, { error: err.message, code: err.code });
        return;
      }
      if (
        err instanceof StarterPayoutCapExceededError ||
        err instanceof InsufficientAvailableBalanceError ||
        err instanceof AccountFrozenError
      ) {
        const extra: JsonObject = { error: err.message, code: err.code };
        if (err instanceof StarterPayoutCapExceededError) {
          extra.capXof = err.capXof;
          extra.remainingXof = err.remainingXof;
        }
        sendJson(res, 400, extra);
        return;
      }
      if (err instanceof PublicUrlRejectedError) {
        sendJson(res, 400, { error: err.message, code: err.code });
        return;
      }
      const message = err instanceof Error ? err.message : "";
      const isNotFound =
        message.toLowerCase().includes("404") ||
        message.toLowerCase().includes("not found");
      if (isNotFound) {
        sendJson(res, 404, { error: "Resource not found" });
        return;
      }
      const isSafeValidationMessage =
        message === "Invalid JSON payload" ||
        message === "Expected a JSON object payload" ||
        message === "Request payload exceeds 1 MB limit" ||
        message.startsWith('Missing or empty string field "') ||
        message.startsWith("Wallet address ") ||
        message.startsWith("Invalid integer minor-unit amount:") ||
        message.startsWith(
          "Outgoing payment blocked by sanctions screening:",
        ) ||
        message.startsWith("Merchant account ") ||
        message.startsWith("Account ");
      sendJson(res, 400, {
        error: isSafeValidationMessage ? message : "Invalid request",
      });
    }
  });
}

export async function startAdapterHttpServer(
  deps: AdapterHttpServerDeps & { portOverride?: number },
): Promise<RunningAdapterServer> {
  const server = createAdapterHttpServer(deps);
  const listenPort = deps.portOverride ?? deps.config.port;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(listenPort, deps.config.host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  // SAFETY: HTTP TCP server bound to host:port always returns an AddressInfo object.
  const boundPort = (addr as AddressInfo).port;
  const connectHost =
    deps.config.host === "0.0.0.0" || deps.config.host === "::"
      ? "127.0.0.1"
      : deps.config.host;
  const baseUrl = `http://${connectHost}:${boundPort}`;

  return {
    server,
    port: boundPort,
    baseUrl,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
