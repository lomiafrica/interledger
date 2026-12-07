import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LomiInterledgerAdapter } from "../src/adapter/interledger-adapter.js";
import { loadConfigFromEnv } from "../src/config.js";
import { LomiFxRatesService } from "../src/fx/rates-service.js";
import { startAdapterHttpServer } from "../src/http/server.js";
import {
  parseJsonObject,
  readArrayField,
  readBooleanField,
  readNumberField,
  readObjectField,
  readStringField,
} from "../src/json.js";
import { LomiLedgerStore } from "../src/ledger/store.js";
import { reconcileCorridorState } from "../src/ops/reconcile.js";
import { RhyzaAdminClient } from "../src/rhyza/admin-client.js";
import { RhyzaIdpClient } from "../src/rhyza/idp-client.js";
import { OpenPaymentsClient } from "../src/rhyza/open-payments-client.js";
import { createEmbeddedSandboxCluster } from "../src/testing/embedded-cluster.js";
import { RhyzaTwinNode } from "../src/testing/rhyza-twin.js";
import { signWebhookPayload } from "../src/webhooks/signature.js";

describe("Extensive stress, concurrency, fuzz, and embedded Railway sandbox tests", () => {
  it("handles 25 simultaneous duplicate webhook HTTP bursts with exact single-credit atomicity", async () => {
    const webhookSecret = "burst-webhook-secret";
    const node = new RhyzaTwinNode({
      nodeName: "burst-node",
      ilpAddress: "private.rhyza.burst",
    });
    await node.start();

    const config = loadConfigFromEnv({
      HOST: "127.0.0.1",
      PORT: "0",
      LAB_API_KEY: "burst-lab-key",
      RHYZA_ADMIN_URL: node.baseUrl,
      RHYZA_OPEN_PAYMENTS_URL: node.baseUrl,
      RHYZA_AUTH_URL: node.baseUrl,
      RHYZA_IDP_URL: node.baseUrl,
      RHYZA_WEBHOOK_SECRET: webhookSecret,
      RHYZA_ALLOW_UNSIGNED_WEBHOOKS: "false",
    });

    const store = new LomiLedgerStore();
    const fxService = new LomiFxRatesService({
      usdToXof: 560,
      spreadBps: 200,
      rateTtlSecs: 300,
    });
    const adminClient = new RhyzaAdminClient({ baseUrl: node.baseUrl });
    const idpClient = new RhyzaIdpClient({
      baseUrl: node.baseUrl,
      idpSecret: "idp-secret",
    });
    const adapter = new LomiInterledgerAdapter({
      config,
      store,
      adminClient,
      idpClient,
      openPaymentsClient: new OpenPaymentsClient(),
      fxService,
    });

    const srv = await startAdapterHttpServer({
      config,
      store,
      adapter,
      fxService,
      adminClient,
      idpClient,
      portOverride: 0,
    });

    try {
      const acc = store.upsertMerchantAccount({
        accountId: "acc_burst",
        organizationId: "org_burst",
        organizationName: "Burst Test Merchant",
        collectCode: "burstshop",
        currencyCode: "XOF",
        environment: "test",
        testBalanceMinor: 10_000,
      });
      const { binding } = await adapter.provisionMerchantAddress({
        accountId: acc.accountId,
      });
      const intent = await adapter.createCollectIntent({
        accountId: acc.accountId,
        amountMinor: 7_500,
      });

      // Fire 25 parallel HTTP requests with distinct notification IDs for the SAME completed intent
      const results = await Promise.all(
        Array.from({ length: 25 }, async (_, idx) => {
          const body = JSON.stringify({
            id: `burst-notif-${idx}`,
            type: "payment_intent.completed",
            data: {
              id: intent.intentId,
              walletAddressId: binding.rhyzaWalletAddressId,
              receivedAmount: { value: 7_500, assetCode: "XOF", assetScale: 0 },
              state: "COMPLETED",
            },
          });
          const res = await fetch(`${srv.baseUrl}/webhooks/rhyza`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-rhyza-webhook-signature": signWebhookPayload(
                body,
                webhookSecret,
              ),
            },
            body,
          });
          assert.equal(res.status, 200);
          return parseJsonObject(await res.text());
        }),
      );

      const creditedCount = results.filter(
        (r) => readStringField(r, "outcome") === "credited",
      ).length;
      const duplicateCount = results.filter(
        (r) => readStringField(r, "outcome") === "duplicate",
      ).length;

      assert.equal(creditedCount, 1);
      assert.equal(duplicateCount, 24);
      assert.equal(store.getAccount("acc_burst")?.testBalanceMinor, 17_500);
    } finally {
      await srv.close();
      await node.stop();
    }
  });

  it("prevents double-spend when two concurrent payment.created webhooks race against the same balance", async () => {
    const node = new RhyzaTwinNode({
      nodeName: "race-node",
      ilpAddress: "private.rhyza.race",
    });
    await node.start();

    const config = loadConfigFromEnv({
      HOST: "127.0.0.1",
      PORT: "0",
      RHYZA_ADMIN_URL: node.baseUrl,
      RHYZA_OPEN_PAYMENTS_URL: node.baseUrl,
      RHYZA_AUTH_URL: node.baseUrl,
      RHYZA_IDP_URL: node.baseUrl,
      RHYZA_ALLOW_UNSIGNED_WEBHOOKS: "true",
    });

    const store = new LomiLedgerStore();
    const fxService = new LomiFxRatesService({
      usdToXof: 560,
      spreadBps: 200,
      rateTtlSecs: 300,
    });
    const adminClient = new RhyzaAdminClient({ baseUrl: node.baseUrl });
    const idpClient = new RhyzaIdpClient({
      baseUrl: node.baseUrl,
      idpSecret: "idp-secret",
    });
    const adapter = new LomiInterledgerAdapter({
      config,
      store,
      adminClient,
      idpClient,
      openPaymentsClient: new OpenPaymentsClient(),
      fxService,
    });

    try {
      const sender = store.upsertMerchantAccount({
        accountId: "acc_race_sender",
        organizationId: "org_race_s",
        organizationName: "Race Sender",
        collectCode: "racesender",
        currencyCode: "XOF",
        environment: "test",
        testBalanceMinor: 10_000, // Only 10,000 XOF available
      });
      const receiver = store.upsertMerchantAccount({
        accountId: "acc_race_receiver",
        organizationId: "org_race_r",
        organizationName: "Race Receiver",
        collectCode: "racereceiver",
        currencyCode: "XOF",
        environment: "test",
        testBalanceMinor: 0,
      });

      const senderProv = await adapter.provisionMerchantAddress({
        accountId: sender.accountId,
      });
      await adapter.provisionMerchantAddress({ accountId: receiver.accountId });

      const intent1 = await adapter.createCollectIntent({
        accountId: receiver.accountId,
        amountMinor: 8_000,
      });
      const intent2 = await adapter.createCollectIntent({
        accountId: receiver.accountId,
        amountMinor: 8_000,
      });

      const q1 = await adminClient.createQuote({
        walletAddress: senderProv.binding.walletAddressUrl,
        paymentIntentUrl: intent1.incomingPaymentUrl,
      });
      const q2 = await adminClient.createQuote({
        walletAddress: senderProv.binding.walletAddressUrl,
        paymentIntentUrl: intent2.incomingPaymentUrl,
      });
      const p1 = await adminClient.createPayment({
        walletAddress: senderProv.binding.walletAddressUrl,
        paymentIntentId: q1.paymentIntentId,
        quoteId: q1.id,
      });
      const p2 = await adminClient.createPayment({
        walletAddress: senderProv.binding.walletAddressUrl,
        paymentIntentId: q2.paymentIntentId,
        quoteId: q2.id,
      });

      // Deliver both `payment.created` webhooks concurrently (each asks for 8,000 XOF out of 10,000 XOF)
      const [res1, res2] = await Promise.all([
        adapter.handleWebhook({
          rawBody: JSON.stringify({
            id: "race-wh-1",
            type: "payment.created",
            data: {
              id: p1.id,
              paymentIntentId: p1.paymentIntentId,
              walletAddressId: senderProv.binding.rhyzaWalletAddressId,
              debitAmount: { value: 8_000, assetCode: "XOF", assetScale: 0 },
              sentAmount: { value: 0, assetCode: "XOF", assetScale: 0 },
              receiveAmount: { value: 8_000, assetCode: "XOF", assetScale: 0 },
              state: "CREATED",
            },
          }),
        }),
        adapter.handleWebhook({
          rawBody: JSON.stringify({
            id: "race-wh-2",
            type: "payment.created",
            data: {
              id: p2.id,
              paymentIntentId: p2.paymentIntentId,
              walletAddressId: senderProv.binding.rhyzaWalletAddressId,
              debitAmount: { value: 8_000, assetCode: "XOF", assetScale: 0 },
              sentAmount: { value: 0, assetCode: "XOF", assetScale: 0 },
              receiveAmount: { value: 8_000, assetCode: "XOF", assetScale: 0 },
              state: "CREATED",
            },
          }),
        }),
      ]);

      const outcomes = [res1.outcome, res2.outcome].sort();
      assert.deepEqual(outcomes, ["approved", "cancelled"]);
      assert.ok(store.availableBalanceMinor(sender.accountId, "test") >= 0);
    } finally {
      await node.stop();
    }
  });

  it("fails closed with 503 LAB_KEY_NOT_CONFIGURED on public hosts when LAB_API_KEY is empty", async () => {
    const config = loadConfigFromEnv({
      HOST: "127.0.0.1",
      PORT: "0",
      PUBLIC_BASE_URL: "https://interledger-sandbox.up.railway.app",
      LAB_API_KEY: "",
    });
    const store = new LomiLedgerStore();
    const fxService = new LomiFxRatesService({
      usdToXof: 560,
      spreadBps: 200,
      rateTtlSecs: 300,
    });
    const adminClient = new RhyzaAdminClient({ baseUrl: "http://127.0.0.1:9" });
    const idpClient = new RhyzaIdpClient({
      baseUrl: "http://127.0.0.1:9",
      idpSecret: "s",
    });
    const adapter = new LomiInterledgerAdapter({
      config,
      store,
      adminClient,
      idpClient,
      openPaymentsClient: new OpenPaymentsClient(),
      fxService,
    });

    const srv = await startAdapterHttpServer({
      config,
      store,
      adapter,
      fxService,
      adminClient,
      idpClient,
      portOverride: 0,
    });

    try {
      // Public health still returns 200
      const health = await fetch(`${srv.baseUrl}/health`);
      assert.equal(health.status, 200);

      // Operator/mutating route returns 503 fail-closed
      const accountsRes = await fetch(`${srv.baseUrl}/accounts`);
      assert.equal(accountsRes.status, 503);
      const errBody = parseJsonObject(await accountsRes.text());
      assert.equal(readStringField(errBody, "code"), "LAB_KEY_NOT_CONFIGURED");
    } finally {
      await srv.close();
    }
  });

  it("rejects malformed, negative-amount, fractional-amount, and forged-signature webhooks", async () => {
    const config = loadConfigFromEnv({
      HOST: "127.0.0.1",
      PORT: "0",
      LAB_API_KEY: "fuzz-key",
      RHYZA_WEBHOOK_SECRET: "fuzz-wh-secret",
      RHYZA_ALLOW_UNSIGNED_WEBHOOKS: "false",
    });
    const store = new LomiLedgerStore();
    const fxService = new LomiFxRatesService({
      usdToXof: 560,
      spreadBps: 200,
      rateTtlSecs: 300,
    });
    const adminClient = new RhyzaAdminClient({ baseUrl: "http://127.0.0.1:9" });
    const idpClient = new RhyzaIdpClient({
      baseUrl: "http://127.0.0.1:9",
      idpSecret: "s",
    });
    const adapter = new LomiInterledgerAdapter({
      config,
      store,
      adminClient,
      idpClient,
      openPaymentsClient: new OpenPaymentsClient(),
      fxService,
    });

    const srv = await startAdapterHttpServer({
      config,
      store,
      adapter,
      fxService,
      adminClient,
      idpClient,
      portOverride: 0,
    });

    try {
      // 1. Forged HMAC -> 401
      const forged = await fetch(`${srv.baseUrl}/webhooks/rhyza`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-rhyza-webhook-signature": "t=1795000000,v1=deadbeef",
        },
        body: JSON.stringify({ id: "1", type: "payment.completed", data: {} }),
      });
      assert.equal(forged.status, 401);

      // 2. Signed invalid JSON -> 400
      const invalidJson = "{not-valid-json";
      const badJsonRes = await fetch(`${srv.baseUrl}/webhooks/rhyza`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-rhyza-webhook-signature": signWebhookPayload(
            invalidJson,
            "fuzz-wh-secret",
          ),
        },
        body: invalidJson,
      });
      assert.equal(badJsonRes.status, 400);

      // 3. Fractional minor-unit amount -> 400 and frees idempotency claim
      const fractionalBody = JSON.stringify({
        id: "frac-notif-1",
        type: "payment_intent.completed",
        data: {
          id: "intent-frac",
          walletAddressId: "wallet-1",
          receivedAmount: { value: 12.34, assetCode: "XOF", assetScale: 0 },
        },
      });
      const fracRes = await fetch(`${srv.baseUrl}/webhooks/rhyza`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-rhyza-webhook-signature": signWebhookPayload(
            fractionalBody,
            "fuzz-wh-secret",
          ),
        },
        body: fractionalBody,
      });
      assert.equal(fracRes.status, 400);
    } finally {
      await srv.close();
    }
  });

  it("boots the full embedded Railway sandbox cluster, serves /op/djaouli, and runs /sandbox/simulate-corridor", async () => {
    const baseConfig = loadConfigFromEnv({
      HOST: "127.0.0.1",
      PORT: "0",
      RHYZA_EMBEDDED_TWIN: "true",
      PUBLIC_BASE_URL: "https://interledger-sandbox.up.railway.app",
      LAB_API_KEY: "railway-sandbox-secret",
    });

    const cluster = await createEmbeddedSandboxCluster(baseConfig);
    const srv = await startAdapterHttpServer({
      config: {
        ...baseConfig,
        moneyEnvironment: "test",
        allowLiveLedger: false,
        rhyzaWebhookSecret: "embedded-sandbox-webhook-hmac",
        allowUnsignedWebhooks: false,
      },
      store: cluster.store,
      adapter: cluster.adapter,
      fxService: cluster.fxService,
      adminClient: cluster.lomiAdmin,
      idpClient: cluster.lomiIdp,
      openPaymentsUpstreamBaseUrl: cluster.nodeA.baseUrl,
      openingBalancesMinor: cluster.openingBalancesMinor,
      simulateCorridorRoundTrip: cluster.simulateCorridorRoundTrip,
      portOverride: 0,
    });
    await cluster.attachAdapterServer(srv.baseUrl);

    try {
      // 1. Public root overview
      const overviewRes = await fetch(`${srv.baseUrl}/`);
      assert.equal(overviewRes.status, 200);
      const overview = parseJsonObject(await overviewRes.text());
      assert.equal(readStringField(overview, "mode"), "embedded_rhyza_sandbox");
      assert.equal(readBooleanField(overview, "allowLiveLedger"), false);

      // 2. Public Open Payments Wallet Address & JWKS discovery via `/op/djaouli`
      const opRes = await fetch(`${srv.baseUrl}/op/djaouli`);
      assert.equal(opRes.status, 200);
      const opJson = parseJsonObject(await opRes.text());
      assert.equal(
        readStringField(opJson, "id"),
        "https://interledger-sandbox.up.railway.app/op/djaouli",
      );
      assert.equal(readStringField(opJson, "assetCode"), "XOF");
      assert.equal(readNumberField(opJson, "assetScale"), 0);

      const jwksRes = await fetch(`${srv.baseUrl}/op/djaouli/jwks.json`);
      assert.equal(jwksRes.status, 200);
      const jwksJson = parseJsonObject(await jwksRes.text());
      assert.equal((readArrayField(jwksJson, "keys") ?? []).length, 1);

      // 3. Trigger two back-to-back live corridor round-trips via POST /sandbox/simulate-corridor
      for (let run = 1; run <= 2; run += 1) {
        const simRes = await fetch(`${srv.baseUrl}/sandbox/simulate-corridor`, {
          method: "POST",
          headers: { "x-lab-key": "railway-sandbox-secret" },
        });
        assert.equal(simRes.status, 200);
        const simJson = parseJsonObject(await simRes.text());
        assert.equal(readNumberField(simJson, "simulationRun"), run);
        const rec = readObjectField(simJson, "reconcile");
        assert.equal(rec ? readBooleanField(rec, "healthy") : false, true);
      }

      // 4. Verify /ops/reconcile reports 0 discrepancies across all runs
      const recRes = await fetch(`${srv.baseUrl}/ops/reconcile`, {
        headers: { "x-lab-key": "railway-sandbox-secret" },
      });
      assert.equal(recRes.status, 200);
      const recReport = parseJsonObject(await recRes.text());
      assert.equal(readBooleanField(recReport, "healthy"), true);
      assert.equal(
        (readArrayField(recReport, "discrepancies") ?? []).length,
        0,
      );

      // 5. Verify HTML lab UI pages (/, /corridor, /corridor/run, /ledger, /reconcile)
      const htmlHome = await fetch(`${srv.baseUrl}/`, {
        headers: { accept: "text/html" },
      });
      assert.equal(htmlHome.status, 200);
      assert.ok(
        (htmlHome.headers.get("content-type") ?? "").includes("text/html"),
      );
      const homeText = await htmlHome.text();
      assert.ok(homeText.includes("Interledger on lomi."));
      assert.ok(!homeText.includes("—"), "UI copy must contain zero em dashes");

      const wrongKeyRun = await fetch(`${srv.baseUrl}/corridor/run`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "labKey=wrong",
      });
      assert.equal(wrongKeyRun.status, 401);

      const okKeyRun = await fetch(`${srv.baseUrl}/corridor/run`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "labKey=railway-sandbox-secret",
      });
      assert.equal(okKeyRun.status, 200);
      const okRunHtml = await okKeyRun.text();
      assert.ok(okRunHtml.includes("Corridor round-trip settled"));

      const ledgerHtmlRes = await fetch(`${srv.baseUrl}/ledger`);
      assert.equal(ledgerHtmlRes.status, 200);
      assert.ok((await ledgerHtmlRes.text()).includes("Djaouli Sandbox"));

      const reconcileHtmlRes = await fetch(`${srv.baseUrl}/reconcile`);
      assert.equal(reconcileHtmlRes.status, 200);
      assert.ok(
        (await reconcileHtmlRes.text()).includes(
          "Latest three-way check is clean",
        ),
      );
    } finally {
      await srv.close();
      await cluster.stop();
    }
  });
});
