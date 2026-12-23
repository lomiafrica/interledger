import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { LomiInterledgerAdapter } from "../adapter/interledger-adapter.js";
import type { InterledgerConfig } from "../config.js";
import { LomiFxRatesService } from "../fx/rates-service.js";
import {
  assertPublicHttpsUrl,
  createSafePublicFetch,
} from "../http/safe-url.js";
import {
  parseJsonObject,
  readObjectField,
  readStringField,
  type JsonObject,
} from "../json.js";
import { lookupIndexedLomiHandle } from "../ledger/address-index.js";
import { LomiLedgerStore } from "../ledger/store.js";
import { reconcileCorridorState } from "../ops/reconcile.js";
import { RhyzaAdminClient } from "../rhyza/admin-client.js";
import { RhyzaIdpClient } from "../rhyza/idp-client.js";
import { OpenPaymentsClient } from "../rhyza/open-payments-client.js";
import { RhyzaTwinNode } from "./rhyza-twin.js";

export interface SandboxPeerRegistrationInput {
  peerName: string;
  assetCode: "XOF" | "EUR" | "USD" | "KES";
  ilpStaticAddress: string;
  outgoingEndpoint: string;
  outgoingAuthToken?: string;
}

export interface SandboxPeerRegistrationResult {
  peerId: string;
  peerName: string;
  assetCode: "XOF" | "EUR" | "USD" | "KES";
  assetScale: number;
  lomiStaticIlpAddress: string;
  incomingAuthToken: string;
  seededLiquidityMinor: number;
}

export interface EmbeddedSandboxCluster {
  nodeA: RhyzaTwinNode;
  nodeB: RhyzaTwinNode;
  peerBAdmin: RhyzaAdminClient;
  lomiAdmin: RhyzaAdminClient;
  lomiIdp: RhyzaIdpClient;
  store: LomiLedgerStore;
  fxService: LomiFxRatesService;
  adapter: LomiInterledgerAdapter;
  openingBalancesMinor: Map<string, number>;
  attachAdapterServer: (adapterBaseUrl: string) => Promise<void>;
  ensureDynamicOrgWallet: (pathName: string) => Promise<boolean>;
  registerExternalSandboxPeer: (
    input: SandboxPeerRegistrationInput,
  ) => Promise<SandboxPeerRegistrationResult>;
  simulateCorridorRoundTrip: () => Promise<JsonObject>;
  stop: () => Promise<void>;
}

const SANDBOX_PEER_TOKEN = "sandbox-ilp-corridor-token";
const MAX_DYNAMIC_ORG_WALLETS = 600;
const MAX_REGISTERED_SANDBOX_PEERS = 100;

/**
 * Boots an in-process two-peer Rhyza sandbox (`Node A WAEMU XOF <-> Node B East Africa KES`)
 * inside a single container (~45 MB RAM) so a sleeping Railway lab service can demonstrate
 * and test the full Open Payments + ILP + webhook + 3-way reconcile lifecycle without
 * running 20 idle Kafka/MongoDB containers.
 */
export async function createEmbeddedSandboxCluster(
  baseConfig: InterledgerConfig,
): Promise<EmbeddedSandboxCluster> {
  const adminHmacSecret =
    baseConfig.rhyzaAdminHmacSecret || "embedded-sandbox-admin-hmac";
  const webhookSecret =
    baseConfig.rhyzaWebhookSecret || "embedded-sandbox-webhook-hmac";
  const idpSecret = baseConfig.rhyzaIdpSecret || "embedded-sandbox-idp-secret";

  const nodeA = new RhyzaTwinNode({
    nodeName: "lomi-waemu-sandbox-a",
    ilpAddress: "g.lomi",
    adminHmacSecret,
    idpSecret,
  });
  const nodeB = new RhyzaTwinNode({
    nodeName: "peer-kenya-sandbox-b",
    ilpAddress: "private.rhyza.peer",
    idpSecret,
  });

  await nodeA.start();
  await nodeB.start();
  nodeA.addTrustedInternalOrigin(nodeB.baseUrl);
  nodeB.addTrustedInternalOrigin(nodeA.baseUrl);

  const peerBAdmin = new RhyzaAdminClient({ baseUrl: nodeB.baseUrl });
  const peerBAseServer: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    if (req.method === "POST" && raw.length > 0) {
      const body = parseJsonObject(raw);
      const dataObj = readObjectField(body, "data");
      if (readStringField(body, "type") === "payment.created" && dataObj) {
        const paymentId = readStringField(dataObj, "id") ?? "";
        const intentId = readStringField(dataObj, "paymentIntentId") ?? "";
        if (paymentId && intentId) {
          await peerBAdmin.approvePayment(intentId, paymentId);
        }
      }
    }
    res.writeHead(200);
    res.end("ok");
  });

  await new Promise<void>((resolve) => {
    peerBAseServer.listen(0, "127.0.0.1", () => resolve());
  });
  // SAFETY: Bound TCP server returns AddressInfo.
  const asePort = (peerBAseServer.address() as AddressInfo).port;
  nodeB.setWebhookTarget(`http://127.0.0.1:${asePort}/webhooks`);

  const effectiveOpenPaymentsUrl = baseConfig.publicBaseUrl
    ? `${baseConfig.publicBaseUrl}/op`
    : nodeA.baseUrl;

  const runtimeConfig: InterledgerConfig = {
    ...baseConfig,
    moneyEnvironment: "test",
    allowLiveLedger: false,
    rhyzaAdminUrl: nodeA.baseUrl,
    rhyzaOpenPaymentsUrl: effectiveOpenPaymentsUrl,
    rhyzaAuthUrl: nodeA.baseUrl,
    rhyzaIdpUrl: nodeA.baseUrl,
    rhyzaAdminHmacSecret: adminHmacSecret,
    rhyzaWebhookSecret: webhookSecret,
    allowUnsignedWebhooks: false,
    rhyzaIdpSecret: idpSecret,
  };

  const store = new LomiLedgerStore();
  const fxService = new LomiFxRatesService({
    usdToXof: runtimeConfig.fxUsdToXof,
    eurToXof: runtimeConfig.fxEurToXof,
    usdToKes: runtimeConfig.fxUsdToKes,
    spreadBps: runtimeConfig.fxSpreadBps,
    rateTtlSecs: runtimeConfig.fxRateTtlSecs,
  });
  const lomiAdmin = new RhyzaAdminClient({
    baseUrl: nodeA.baseUrl,
    hmacSecret: adminHmacSecret,
  });
  const lomiIdp = new RhyzaIdpClient({
    baseUrl: nodeA.baseUrl,
    idpSecret,
  });
  const adapter = new LomiInterledgerAdapter({
    config: runtimeConfig,
    store,
    adminClient: lomiAdmin,
    idpClient: lomiIdp,
    openPaymentsClient: new OpenPaymentsClient({
      fetchImpl: createSafePublicFetch({
        trustedInternalOrigins: new Set([nodeA.baseUrl, nodeB.baseUrl]),
      }),
    }),
    fxService,
  });

  const openingBalancesMinor = new Map<string, number>();

  const attachAdapterServer = async (
    localAdapterBaseUrl: string,
  ): Promise<void> => {
    nodeA.setWebhookTarget(
      `${localAdapterBaseUrl}/webhooks/rhyza`,
      webhookSecret,
    );
    nodeA.setFxPullRatesUrl(`${localAdapterBaseUrl}/rates`);
    nodeB.setFxPullRatesUrl(`${localAdapterBaseUrl}/rates`);

    await lomiAdmin.ensureAsset({ code: "XOF", scale: 0 });
    await lomiAdmin.ensureAsset({ code: "EUR", scale: 2 });
    await lomiAdmin.ensureAsset({ code: "USD", scale: 2 });
    await lomiAdmin.ensureAsset({ code: "KES", scale: 2 });
    await peerBAdmin.ensureAsset({ code: "KES", scale: 2 });

    await lomiAdmin.ensurePeer({
      id: "peer-kenya-b",
      name: "East Africa Sandbox Peer",
      assetCode: "XOF",
      assetScale: 0,
      ilpStaticAddress: "private.rhyza.peer",
      http: {
        outgoing: {
          endpoint: `${nodeB.baseUrl}/ilp`,
          authToken: SANDBOX_PEER_TOKEN,
        },
        incoming: { authToken: SANDBOX_PEER_TOKEN },
      },
    });
    await lomiAdmin.ensurePeer({
      id: "peer-external-open-sandbox",
      name: "External Open Payments Sandbox Peer",
      assetCode: "XOF",
      assetScale: 0,
      ilpStaticAddress: "g.lomi.external",
      http: {
        outgoing: {
          endpoint: `${nodeB.baseUrl}/ilp`,
          authToken: baseConfig.publicSandboxPeerToken,
        },
        incoming: { authToken: baseConfig.publicSandboxPeerToken },
      },
    });
    await peerBAdmin.ensurePeer({
      id: "peer-lomi-a",
      name: "lomi. WAEMU Sandbox",
      assetCode: "KES",
      assetScale: 2,
      ilpStaticAddress: "private.rhyza.lomi",
      http: {
        outgoing: {
          endpoint: `${nodeA.baseUrl}/ilp`,
          authToken: SANDBOX_PEER_TOKEN,
        },
        incoming: { authToken: SANDBOX_PEER_TOKEN },
      },
    });

    await lomiAdmin.depositLiquidity({
      peerId: "peer-kenya-b",
      assetCode: "XOF",
      amount: "25000000",
      amountScale: 0,
    });
    await lomiAdmin.depositLiquidity({
      peerId: "peer-external-open-sandbox",
      assetCode: "XOF",
      amount: "25000000",
      amountScale: 0,
    });
    await peerBAdmin.depositLiquidity({
      peerId: "peer-lomi-a",
      assetCode: "KES",
      amount: "50000000",
      amountScale: 2,
    });

    // Seed consented pilot & first-party sandbox merchant accounts (strictly test mode)
    const seededAccounts = [
      {
        accountId: "acc_sandbox_djaouli",
        organizationId: "org_sandbox_djaouli",
        organizationName: "Djaouli Sandbox (Abidjan)",
        collectCode: "djaouli",
        testBalanceMinor: 50_000,
      },
      {
        accountId: "acc_sandbox_yamale",
        organizationId: "org_sandbox_yamale",
        organizationName: "Yamale Advisory Sandbox (Dakar)",
        collectCode: "yamale",
        testBalanceMinor: 100_000,
      },
      {
        accountId: "acc_sandbox_sost",
        organizationId: "org_sandbox_sost",
        organizationName: "SOST Cote d'Ivoire / Alto Cafe Sandbox (Abidjan)",
        collectCode: "sost",
        testBalanceMinor: 75_000,
      },
      {
        accountId: "acc_sandbox_feed",
        organizationId: "org_sandbox_feed",
        organizationName: "The African Ledger · Feed Sandbox",
        collectCode: "african-ledger",
        testBalanceMinor: 60_000,
      },
    ] as const;

    for (const seed of seededAccounts) {
      const acc = store.upsertMerchantAccount({
        accountId: seed.accountId,
        organizationId: seed.organizationId,
        organizationName: seed.organizationName,
        collectCode: seed.collectCode,
        currencyCode: "XOF",
        environment: "test",
        testBalanceMinor: seed.testBalanceMinor,
        liveBalanceMinor: 0,
      });
      openingBalancesMinor.set(acc.accountId, seed.testBalanceMinor);
      await adapter.provisionMerchantAddress({
        accountId: acc.accountId,
        registerClientKey: true,
      });
    }
  };

  let dynamicOrgCount = 0;
  const ensureDynamicOrgWallet = async (rawCode: string): Promise<boolean> => {
    const normalized = rawCode.trim().toLowerCase();
    const matched = lookupIndexedLomiHandle(normalized);
    if (!matched) return false;
    const accountId = `acc_sandbox_${normalized}`;
    if (store.getAccount(accountId)) return true;
    if (dynamicOrgCount >= MAX_DYNAMIC_ORG_WALLETS) return false;

    dynamicOrgCount += 1;
    const acc = store.upsertMerchantAccount({
      accountId,
      organizationId: normalized,
      organizationName: matched.publicLabel,
      collectCode: normalized,
      currencyCode: matched.currencyCode,
      environment: "test",
      testBalanceMinor: 0,
      liveBalanceMinor: 0,
    });
    openingBalancesMinor.set(acc.accountId, 0);
    await adapter.provisionMerchantAddress({
      accountId: acc.accountId,
      registerClientKey: true,
    });
    return true;
  };

  let registeredPeerCount = 0;
  const registerExternalSandboxPeer = async (
    input: SandboxPeerRegistrationInput,
  ): Promise<SandboxPeerRegistrationResult> => {
    assertPublicHttpsUrl(input.outgoingEndpoint);
    if (registeredPeerCount >= MAX_REGISTERED_SANDBOX_PEERS) {
      throw new Error("Sandbox peer registration capacity reached");
    }
    const cleanName = input.peerName.trim().slice(0, 64) || "external-peer";
    const slug = cleanName
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 28);
    const peerId = `peer-${slug || "ext"}-${randomBytes(3).toString("hex")}`;
    const assetScale = input.assetCode === "XOF" ? 0 : 2;
    const incomingAuthToken = `lomi_peer_${randomBytes(18).toString("base64url")}`;
    const outgoingToken =
      input.outgoingAuthToken?.trim() ||
      `peer_out_${randomBytes(12).toString("base64url")}`;
    const seededLiquidityMinor =
      input.assetCode === "XOF" ? 25_000_000 : 5_000_000;

    registeredPeerCount += 1;
    await lomiAdmin.ensurePeer({
      id: peerId,
      name: cleanName,
      assetCode: input.assetCode,
      assetScale,
      ilpStaticAddress: input.ilpStaticAddress.trim(),
      http: {
        outgoing: {
          endpoint: input.outgoingEndpoint.trim(),
          authToken: outgoingToken,
        },
        incoming: {
          authToken: incomingAuthToken,
        },
      },
    });
    await lomiAdmin.depositLiquidity({
      peerId,
      assetCode: input.assetCode,
      amount: String(seededLiquidityMinor),
      amountScale: assetScale,
    });

    return {
      peerId,
      peerName: cleanName,
      assetCode: input.assetCode,
      assetScale,
      lomiStaticIlpAddress: "g.lomi",
      incomingAuthToken,
      seededLiquidityMinor,
    };
  };

  let simCounter = 0;
  const simulateCorridorRoundTrip = async (): Promise<JsonObject> => {
    simCounter += 1;
    const beforeBalance =
      store.getAccount("acc_sandbox_djaouli")?.testBalanceMinor ?? 0;

    // 1. Incoming KES -> XOF collect on `djaouli`
    const collect = await adapter.createCollectIntent({
      accountId: "acc_sandbox_djaouli",
      amountMinor: 10_000,
      description: `Sandbox corridor collect #${simCounter}`,
    });
    // Resolve against internal Node A URL so Node B inside the container can reach it directly
    const internalIntentUrl = `${nodeA.baseUrl}/incoming-payments/${collect.intentId}`;

    const buyer = await peerBAdmin.createWalletAddress({
      pathName: `sandbox.buyer.${simCounter}`,
      publicName: `Sandbox Buyer ${simCounter}`,
      assetCode: "KES",
    });
    const buyerQuote = await peerBAdmin.createQuote({
      walletAddress: buyer.address,
      paymentIntentUrl: internalIntentUrl,
    });
    const buyerPayment = await peerBAdmin.createPayment({
      walletAddress: buyer.address,
      paymentIntentId: buyerQuote.paymentIntentId,
      quoteId: buyerQuote.id,
      metadata: { payerName: "Amina Sandbox", payerCountry: "KE" },
    });

    await nodeB.flushWebhooks();
    await nodeA.flushWebhooks();

    // 2. Outgoing XOF -> KES send from `djaouli` with IdP approval
    const supplier = await peerBAdmin.createWalletAddress({
      pathName: `sandbox.supplier.${simCounter}`,
      publicName: `Sandbox Supplier ${simCounter}`,
      assetCode: "KES",
    });
    const supplierInvoice = await peerBAdmin.createPaymentIntent({
      walletAddress: supplier.address,
      incomingAmount: "100000", // 1,000.00 KES
    });

    const grantId = `sandbox-grant-${simCounter}`;
    nodeA.seedInteractiveGrant(grantId, [{ type: "outgoing-payment" }]);
    const sent = await adapter.sendOutgoingPayment({
      accountId: "acc_sandbox_djaouli",
      destinationIncomingPaymentUrl:
        supplierInvoice.openPaymentsUrl ??
        `${nodeB.baseUrl}/incoming-payments/${supplierInvoice.id}`,
      counterpartyName: "Sandbox Supplier",
      counterpartyCountry: "KE",
      grantIdToApprove: grantId,
    });

    await nodeA.flushWebhooks();
    await nodeB.flushWebhooks();

    const afterBalance =
      store.getAccount("acc_sandbox_djaouli")?.testBalanceMinor ?? 0;
    const report = await reconcileCorridorState({
      store,
      adminClient: lomiAdmin,
      environment: "test",
      openingBalancesMinor,
    });

    return parseJsonObject(
      JSON.stringify({
        simulationRun: simCounter,
        corridor: "East Africa (KES) <-> WAEMU (XOF)",
        incomingCollectXof: 10_000,
        buyerPaymentId: buyerPayment.id,
        outgoingDebitXof: sent.transaction.amountMinor,
        outgoingSupplierKesMinor: 100_000,
        lomiPaymentId: sent.rhyzaPaymentId,
        idpGrantApproved: nodeA.getGrantState(grantId) === "APPROVED",
        balanceBeforeXof: beforeBalance,
        balanceAfterXof: afterBalance,
        reconcile: report,
      }),
    );
  };

  const stop = async (): Promise<void> => {
    await nodeA.stop();
    await nodeB.stop();
    await new Promise<void>((resolve) => {
      peerBAseServer.close(() => resolve());
    });
  };

  return {
    nodeA,
    nodeB,
    peerBAdmin,
    lomiAdmin,
    lomiIdp,
    store,
    fxService,
    adapter,
    openingBalancesMinor,
    attachAdapterServer,
    ensureDynamicOrgWallet,
    registerExternalSandboxPeer,
    simulateCorridorRoundTrip,
    stop,
  };
}
