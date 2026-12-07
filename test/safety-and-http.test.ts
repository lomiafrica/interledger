import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { LomiInterledgerAdapter } from "../src/adapter/interledger-adapter.js";
import {
  InterledgerDisabledError,
  LiveLedgerBlockedError,
  loadConfigFromEnv,
} from "../src/config.js";
import { LomiFxRatesService } from "../src/fx/rates-service.js";
import { startAdapterHttpServer } from "../src/http/server.js";
import {
  parseJsonObject,
  readNumberField,
  readObjectField,
  readStringField,
} from "../src/json.js";
import {
  LomiLedgerStore,
  StarterPayoutCapExceededError,
} from "../src/ledger/store.js";
import { RhyzaAdminClient } from "../src/rhyza/admin-client.js";
import { RhyzaIdpClient } from "../src/rhyza/idp-client.js";
import { OpenPaymentsClient } from "../src/rhyza/open-payments-client.js";
import { RhyzaTwinNode } from "../src/testing/rhyza-twin.js";

describe("Safety gates, Starter 650,000 XOF cap, and HTTP server contracts", () => {
  it("blocks all operations when INTERLEDGER_ENABLED=false", async () => {
    const config = loadConfigFromEnv({ INTERLEDGER_ENABLED: "false" });
    const store = new LomiLedgerStore();
    const adapter = new LomiInterledgerAdapter({
      config,
      store,
      adminClient: new RhyzaAdminClient({ baseUrl: "http://127.0.0.1:9" }),
      idpClient: new RhyzaIdpClient({
        baseUrl: "http://127.0.0.1:9",
        idpSecret: "s",
      }),
      openPaymentsClient: new OpenPaymentsClient(),
      fxService: new LomiFxRatesService({
        usdToXof: 560,
        spreadBps: 200,
        rateTtlSecs: 300,
      }),
    });

    await assert.rejects(
      () => adapter.provisionMerchantAddress({ accountId: "any" }),
      InterledgerDisabledError,
    );
  });

  it("refuses live merchant ledger movements unless MONEY_ENVIRONMENT=live, ALLOW_LIVE_LEDGER=true, and org is allowlisted", async () => {
    const store = new LomiLedgerStore();
    const liveAcc = store.upsertMerchantAccount({
      accountId: "acc_live_1",
      organizationId: "org_live_1",
      organizationName: "Live Org",
      collectCode: "liveorg",
      currencyCode: "XOF",
      environment: "live",
      liveBalanceMinor: 1_000_000,
    });

    // 1. Blocked when MONEY_ENVIRONMENT=test
    const testConfig = loadConfigFromEnv({
      MONEY_ENVIRONMENT: "test",
      ALLOW_LIVE_LEDGER: "true",
      LIVE_ORG_ALLOWLIST: "org_live_1",
    });
    const adapterInTest = new LomiInterledgerAdapter({
      config: testConfig,
      store,
      adminClient: new RhyzaAdminClient({ baseUrl: "http://127.0.0.1:9" }),
      idpClient: new RhyzaIdpClient({
        baseUrl: "http://127.0.0.1:9",
        idpSecret: "s",
      }),
      openPaymentsClient: new OpenPaymentsClient(),
      fxService: new LomiFxRatesService({
        usdToXof: 560,
        spreadBps: 200,
        rateTtlSecs: 300,
      }),
    });
    await assert.rejects(
      () =>
        adapterInTest.provisionMerchantAddress({
          accountId: liveAcc.accountId,
        }),
      LiveLedgerBlockedError,
    );

    // 2. Blocked when ALLOW_LIVE_LEDGER=false
    const noLiveFlagConfig = loadConfigFromEnv({
      MONEY_ENVIRONMENT: "live",
      ALLOW_LIVE_LEDGER: "false",
      LIVE_ORG_ALLOWLIST: "org_live_1",
    });
    const adapterNoFlag = new LomiInterledgerAdapter({
      config: noLiveFlagConfig,
      store,
      adminClient: new RhyzaAdminClient({ baseUrl: "http://127.0.0.1:9" }),
      idpClient: new RhyzaIdpClient({
        baseUrl: "http://127.0.0.1:9",
        idpSecret: "s",
      }),
      openPaymentsClient: new OpenPaymentsClient(),
      fxService: new LomiFxRatesService({
        usdToXof: 560,
        spreadBps: 200,
        rateTtlSecs: 300,
      }),
    });
    await assert.rejects(
      () =>
        adapterNoFlag.provisionMerchantAddress({
          accountId: liveAcc.accountId,
        }),
      LiveLedgerBlockedError,
    );

    // 3. Blocked when organization is not in LIVE_ORG_ALLOWLIST
    const notAllowlistedConfig = loadConfigFromEnv({
      MONEY_ENVIRONMENT: "live",
      ALLOW_LIVE_LEDGER: "true",
      LIVE_ORG_ALLOWLIST: "other_org",
    });
    const adapterUnlisted = new LomiInterledgerAdapter({
      config: notAllowlistedConfig,
      store,
      adminClient: new RhyzaAdminClient({ baseUrl: "http://127.0.0.1:9" }),
      idpClient: new RhyzaIdpClient({
        baseUrl: "http://127.0.0.1:9",
        idpSecret: "s",
      }),
      openPaymentsClient: new OpenPaymentsClient(),
      fxService: new LomiFxRatesService({
        usdToXof: 560,
        spreadBps: 200,
        rateTtlSecs: 300,
      }),
    });
    await assert.rejects(
      () =>
        adapterUnlisted.provisionMerchantAddress({
          accountId: liveAcc.accountId,
        }),
      LiveLedgerBlockedError,
    );
  });

  it("enforces the 650,000 F CFA Starter outgoing cap, supports custom org overrides, and lifts cap on full KYB", () => {
    const store = new LomiLedgerStore();
    const starterAcc = store.upsertMerchantAccount({
      accountId: "acc_starter",
      organizationId: "org_starter",
      organizationName: "Starter Merchant",
      collectCode: "starter",
      currencyCode: "XOF",
      environment: "live",
      kycStatus: "starter_business",
      liveBalanceMinor: 5_000_000,
      withdrawnTotalXof: 600_000,
    });

    // Only 50,000 XOF remaining against 650,000 XOF cap -> 60,000 XOF fails
    assert.throws(
      () =>
        store.placeOutgoingHold({
          accountId: starterAcc.accountId,
          environment: "live",
          paymentId: "pay-over-cap",
          paymentIntentId: "int-1",
          amountMinor: 60_000,
          equivalentXof: 60_000,
        }),
      (err: Error) =>
        err instanceof StarterPayoutCapExceededError &&
        err.capXof === 650_000 &&
        err.remainingXof === 50_000,
    );

    // Custom starterPayoutCapXof override (e.g. 1,500,000 F CFA) allows 60,000 XOF
    store.upsertMerchantAccount({
      ...starterAcc,
      starterPayoutCapXof: 1_500_000,
    });
    const hold = store.placeOutgoingHold({
      accountId: starterAcc.accountId,
      environment: "live",
      paymentId: "pay-override-ok",
      paymentIntentId: "int-2",
      amountMinor: 60_000,
      equivalentXof: 60_000,
    });
    assert.equal(hold.state, "held");

    // Approved full KYB removes the Starter cap completely
    const approvedAcc = store.upsertMerchantAccount({
      accountId: "acc_approved",
      organizationId: "org_approved",
      organizationName: "Approved KYB Merchant",
      collectCode: "approved",
      currencyCode: "XOF",
      environment: "live",
      kycStatus: "approved",
      liveBalanceMinor: 5_000_000,
      withdrawnTotalXof: 2_000_000,
    });
    const bigHold = store.placeOutgoingHold({
      accountId: approvedAcc.accountId,
      environment: "live",
      paymentId: "pay-kyb-ok",
      paymentIntentId: "int-3",
      amountMinor: 2_000_000,
      equivalentXof: 2_000_000,
    });
    assert.equal(bigHold.state, "held");
  });

  it("enforces X-Lab-Key, serves /rates, sets CSP on /idp/consent, and replays Idempotency-Key on POST /send", async () => {
    const node = new RhyzaTwinNode({
      nodeName: "http-contract-node",
      ilpAddress: "private.rhyza.http",
      idpSecret: "idp-sec",
    });
    await node.start();

    const config = loadConfigFromEnv({
      HOST: "127.0.0.1",
      PORT: "0",
      LAB_API_KEY: "strict-lab-secret",
      RHYZA_ADMIN_URL: node.baseUrl,
      RHYZA_OPEN_PAYMENTS_URL: node.baseUrl,
      RHYZA_AUTH_URL: node.baseUrl,
      RHYZA_IDP_URL: node.baseUrl,
      RHYZA_IDP_SECRET: "idp-sec",
      RHYZA_ALLOW_UNSIGNED_WEBHOOKS: "true",
    });

    const store = new LomiLedgerStore();
    const fxService = new LomiFxRatesService({
      usdToXof: 560,
      eurToXof: 655.957,
      usdToKes: 129.5,
      spreadBps: 200,
      rateTtlSecs: 300,
    });
    const adminClient = new RhyzaAdminClient({ baseUrl: node.baseUrl });
    const idpClient = new RhyzaIdpClient({
      baseUrl: node.baseUrl,
      idpSecret: "idp-sec",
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
    node.setWebhookTarget(`${srv.baseUrl}/webhooks/rhyza`);

    try {
      // 1. Missing X-Lab-Key returns 401 on protected routes
      const unauth = await fetch(`${srv.baseUrl}/accounts`);
      assert.equal(unauth.status, 401);

      // 2. Public /rates endpoint returns Rhyza pull JSON
      const ratesRes = await fetch(`${srv.baseUrl}/rates?base=XOF`);
      assert.equal(ratesRes.status, 200);
      const ratesJson = parseJsonObject(await ratesRes.text());
      assert.equal(readStringField(ratesJson, "base"), "XOF");
      assert.ok(
        (readNumberField(readObjectField(ratesJson, "rates") ?? {}, "USD") ??
          0) > 0,
      );

      // 3. /idp/consent sets anti-clickjacking frame-ancestors 'none' CSP
      node.seedInteractiveGrant("grant-csp-1", [{ type: "outgoing-payment" }]);
      const consentRes = await fetch(
        `${srv.baseUrl}/idp/consent?interactId=grant-csp-1`,
      );
      assert.equal(consentRes.status, 200);
      const cspHeader = consentRes.headers.get("content-security-policy") ?? "";
      assert.ok(cspHeader.includes("frame-ancestors 'none'"));

      // 4. Create sender & receiver accounts via HTTP and test Idempotency-Key on POST /send
      const headers = {
        "content-type": "application/json",
        "x-lab-key": "strict-lab-secret",
      };
      await fetch(`${srv.baseUrl}/accounts`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          accountId: "acc_sender",
          organizationId: "org_s",
          organizationName: "Sender Co",
          collectCode: "senderco",
          currencyCode: "XOF",
          testBalanceMinor: 50_000,
        }),
      });
      await fetch(`${srv.baseUrl}/accounts`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          accountId: "acc_receiver",
          organizationId: "org_r",
          organizationName: "Receiver Co",
          collectCode: "receiverco",
          currencyCode: "XOF",
          testBalanceMinor: 0,
        }),
      });

      const intentRes = await fetch(`${srv.baseUrl}/collect/intents`, {
        method: "POST",
        headers,
        body: JSON.stringify({ accountId: "acc_receiver", amountMinor: 5_000 }),
      });
      const intentBody = parseJsonObject(await intentRes.text());
      const incomingPaymentUrl =
        readStringField(intentBody, "incomingPaymentUrl") ?? "";

      const sendHeaders = { ...headers, "idempotency-key": "idem-send-001" };
      const firstSend = await fetch(`${srv.baseUrl}/send`, {
        method: "POST",
        headers: sendHeaders,
        body: JSON.stringify({
          accountId: "acc_sender",
          destinationIncomingPaymentUrl: incomingPaymentUrl,
        }),
      });
      assert.equal(firstSend.status, 201);
      const firstBody = parseJsonObject(await firstSend.text());

      const secondSend = await fetch(`${srv.baseUrl}/send`, {
        method: "POST",
        headers: sendHeaders,
        body: JSON.stringify({
          accountId: "acc_sender",
          destinationIncomingPaymentUrl: incomingPaymentUrl,
        }),
      });
      assert.equal(secondSend.status, 201);
      assert.equal(secondSend.headers.get("idempotent-replayed"), "true");
      const secondBody = parseJsonObject(await secondSend.text());
      assert.equal(
        readStringField(firstBody, "rhyzaPaymentId"),
        readStringField(secondBody, "rhyzaPaymentId"),
      );

      await node.flushWebhooks();
      assert.equal(store.getAccount("acc_sender")?.testBalanceMinor, 45_000);
      assert.equal(store.getAccount("acc_receiver")?.testBalanceMinor, 5_000);
    } finally {
      await srv.close();
      await node.stop();
    }
  });
});
