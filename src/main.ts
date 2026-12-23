import { LomiInterledgerAdapter } from "./adapter/interledger-adapter.js";
import { isPublicDeployment, loadConfigFromEnv } from "./config.js";
import { LomiFxRatesService } from "./fx/rates-service.js";
import { createSafePublicFetch } from "./http/safe-url.js";
import { startAdapterHttpServer } from "./http/server.js";
import { LomiLedgerStore } from "./ledger/store.js";
import { RhyzaAdminClient } from "./rhyza/admin-client.js";
import { RhyzaIdpClient } from "./rhyza/idp-client.js";
import { OpenPaymentsClient } from "./rhyza/open-payments-client.js";
import { createEmbeddedSandboxCluster } from "./testing/embedded-cluster.js";

async function main(): Promise<void> {
  const config = loadConfigFromEnv();

  if (config.embeddedTwin) {
    const cluster = await createEmbeddedSandboxCluster(config);
    const effectiveConfig = {
      ...config,
      moneyEnvironment: "test" as const,
      allowLiveLedger: false,
      rhyzaAdminUrl: cluster.nodeA.baseUrl,
      rhyzaOpenPaymentsUrl: config.publicBaseUrl
        ? `${config.publicBaseUrl}/op`
        : cluster.nodeA.baseUrl,
      rhyzaAuthUrl: cluster.nodeA.baseUrl,
      rhyzaIdpUrl: cluster.nodeA.baseUrl,
      rhyzaWebhookSecret:
        config.rhyzaWebhookSecret || "embedded-sandbox-webhook-hmac",
      allowUnsignedWebhooks: false,
    };

    const running = await startAdapterHttpServer({
      config: effectiveConfig,
      store: cluster.store,
      adapter: cluster.adapter,
      fxService: cluster.fxService,
      adminClient: cluster.lomiAdmin,
      idpClient: cluster.lomiIdp,
      openPaymentsUpstreamBaseUrl: cluster.nodeA.baseUrl,
      openingBalancesMinor: cluster.openingBalancesMinor,
      ensureDynamicOrgWallet: cluster.ensureDynamicOrgWallet,
      registerExternalSandboxPeer: cluster.registerExternalSandboxPeer,
      simulateCorridorRoundTrip: cluster.simulateCorridorRoundTrip,
    });

    await cluster.attachAdapterServer(running.baseUrl);

    console.log(
      `[lomi. interledger] listening on ${running.baseUrl} (mode=embedded_sandbox, environment=test, liveLedgerAllowed=false)`,
    );

    const shutdown = async () => {
      await running.close();
      await cluster.stop();
      process.exit(0);
    };
    process.once("SIGINT", () => void shutdown());
    process.once("SIGTERM", () => void shutdown());
    return;
  }

  const store = new LomiLedgerStore();
  const fxService = new LomiFxRatesService({
    usdToXof: config.fxUsdToXof,
    eurToXof: config.fxEurToXof,
    usdToKes: config.fxUsdToKes,
    spreadBps: config.fxSpreadBps,
    rateTtlSecs: config.fxRateTtlSecs,
  });
  const adminClient = new RhyzaAdminClient({
    baseUrl: config.rhyzaAdminUrl,
    hmacSecret: config.rhyzaAdminHmacSecret,
  });
  const idpClient = new RhyzaIdpClient({
    baseUrl: config.rhyzaIdpUrl,
    idpSecret: config.rhyzaIdpSecret,
  });
  const openPaymentsClient = new OpenPaymentsClient(
    isPublicDeployment(config)
      ? {
          fetchImpl: createSafePublicFetch({
            trustedInternalOrigins: new Set([
              new URL(config.rhyzaOpenPaymentsUrl).origin,
            ]),
          }),
        }
      : {},
  );

  const adapter = new LomiInterledgerAdapter({
    config,
    store,
    adminClient,
    idpClient,
    openPaymentsClient,
    fxService,
  });

  const running = await startAdapterHttpServer({
    config,
    store,
    adapter,
    fxService,
    adminClient,
    idpClient,
  });

  console.log(
    `[lomi. interledger] listening on ${running.baseUrl} (mode=external_rhyza, environment=${config.moneyEnvironment}, liveLedgerAllowed=${String(config.allowLiveLedger)})`,
  );

  const shutdown = async () => {
    await running.close();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
}

void main().catch((err: Error) => {
  console.error("[lomi. interledger] fatal startup error:", err);
  process.exit(1);
});
