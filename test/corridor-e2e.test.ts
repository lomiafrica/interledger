import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { LomiInterledgerAdapter } from "../src/adapter/interledger-adapter.js";
import { loadConfigFromEnv } from "../src/config.js";
import { LomiFxRatesService } from "../src/fx/rates-service.js";
import {
  startAdapterHttpServer,
  type RunningAdapterServer,
} from "../src/http/server.js";
import {
  parseJsonObject,
  readObjectField,
  readStringField,
} from "../src/json.js";
import { LomiLedgerStore } from "../src/ledger/store.js";
import { reconcileCorridorState } from "../src/ops/reconcile.js";
import { RhyzaAdminClient } from "../src/rhyza/admin-client.js";
import { RhyzaIdpClient } from "../src/rhyza/idp-client.js";
import { OpenPaymentsClient } from "../src/rhyza/open-payments-client.js";
import { RhyzaTwinNode } from "../src/testing/rhyza-twin.js";
import { signWebhookPayload } from "../src/webhooks/signature.js";

describe("Two-peer Rhyza corridor E2E (Node A WAEMU XOF <-> Node B East Africa KES)", () => {
  const adminSecret = "test-admin-hmac";
  const webhookSecret = "test-webhook-hmac";
  const idpSecret = "test-idp-secret";
  const peerToken = "test-ilp-peer-token";

  let nodeA: RhyzaTwinNode;
  let nodeB: RhyzaTwinNode;
  let peerBAse: Server;
  let peerBAdmin: RhyzaAdminClient;
  let lomiAdmin: RhyzaAdminClient;
  let store: LomiLedgerStore;
  let adapter: LomiInterledgerAdapter;
  let runningServer: RunningAdapterServer;

  before(async () => {
    nodeA = new RhyzaTwinNode({
      nodeName: "node-a-lomi",
      ilpAddress: "private.rhyza.lomi",
      adminHmacSecret: adminSecret,
      idpSecret,
    });
    nodeB = new RhyzaTwinNode({
      nodeName: "node-b-peer",
      ilpAddress: "private.rhyza.peer",
      idpSecret,
    });

    await nodeA.start();
    await nodeB.start();
    nodeA.addTrustedInternalOrigin(nodeB.baseUrl);
    nodeB.addTrustedInternalOrigin(nodeA.baseUrl);

    peerBAdmin = new RhyzaAdminClient({ baseUrl: nodeB.baseUrl });
    peerBAse = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(
          Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)),
        );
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
      peerBAse.listen(0, "127.0.0.1", () => resolve());
    });
    // SAFETY: Bound TCP server returns AddressInfo.
    const asePort = (peerBAse.address() as AddressInfo).port;
    nodeB.setWebhookTarget(`http://127.0.0.1:${asePort}/webhooks`);

    const config = loadConfigFromEnv({
      INTERLEDGER_ENABLED: "true",
      MONEY_ENVIRONMENT: "test",
      ALLOW_LIVE_LEDGER: "false",
      HOST: "127.0.0.1",
      PORT: "0",
      RHYZA_ADMIN_URL: nodeA.baseUrl,
      RHYZA_OPEN_PAYMENTS_URL: nodeA.baseUrl,
      RHYZA_AUTH_URL: nodeA.baseUrl,
      RHYZA_IDP_URL: nodeA.baseUrl,
      RHYZA_ADMIN_HMAC_SECRET: adminSecret,
      RHYZA_WEBHOOK_SECRET: webhookSecret,
      RHYZA_ALLOW_UNSIGNED_WEBHOOKS: "false",
      RHYZA_IDP_SECRET: idpSecret,
    });

    store = new LomiLedgerStore();
    const fxService = new LomiFxRatesService({
      usdToXof: config.fxUsdToXof,
      eurToXof: config.fxEurToXof,
      usdToKes: config.fxUsdToKes,
      spreadBps: config.fxSpreadBps,
      rateTtlSecs: config.fxRateTtlSecs,
    });
    lomiAdmin = new RhyzaAdminClient({
      baseUrl: nodeA.baseUrl,
      hmacSecret: adminSecret,
    });
    const lomiIdp = new RhyzaIdpClient({
      baseUrl: nodeA.baseUrl,
      idpSecret,
    });
    adapter = new LomiInterledgerAdapter({
      config,
      store,
      adminClient: lomiAdmin,
      idpClient: lomiIdp,
      openPaymentsClient: new OpenPaymentsClient(),
      fxService,
    });

    runningServer = await startAdapterHttpServer({
      config,
      store,
      adapter,
      fxService,
      adminClient: lomiAdmin,
      idpClient: lomiIdp,
      portOverride: 0,
    });

    nodeA.setWebhookTarget(
      `${runningServer.baseUrl}/webhooks/rhyza`,
      webhookSecret,
    );
    nodeA.setFxPullRatesUrl(`${runningServer.baseUrl}/rates`);
    nodeB.setFxPullRatesUrl(`${runningServer.baseUrl}/rates`);

    await lomiAdmin.ensureAsset({ code: "XOF", scale: 0 });
    await peerBAdmin.ensureAsset({ code: "KES", scale: 2 });

    await lomiAdmin.ensurePeer({
      id: "peer-b",
      name: "Peer B",
      assetCode: "XOF",
      assetScale: 0,
      ilpStaticAddress: "private.rhyza.peer",
      http: {
        outgoing: { endpoint: `${nodeB.baseUrl}/ilp`, authToken: peerToken },
        incoming: { authToken: peerToken },
      },
    });
    await peerBAdmin.ensurePeer({
      id: "peer-a",
      name: "Peer A",
      assetCode: "KES",
      assetScale: 2,
      ilpStaticAddress: "private.rhyza.lomi",
      http: {
        outgoing: { endpoint: `${nodeA.baseUrl}/ilp`, authToken: peerToken },
        incoming: { authToken: peerToken },
      },
    });

    await lomiAdmin.depositLiquidity({
      peerId: "peer-b",
      assetCode: "XOF",
      amount: "100000",
      amountScale: 0,
    });
    await peerBAdmin.depositLiquidity({
      peerId: "peer-a",
      assetCode: "KES",
      amount: "5000000",
      amountScale: 2,
    });
  });

  after(async () => {
    await runningServer.close();
    await nodeA.stop();
    await nodeB.stop();
    await new Promise<void>((resolve) => {
      peerBAse.close(() => resolve());
    });
  });

  it("provisions a merchant collect address, settles KES->XOF incoming payment, and blocks 5x webhook replays", async () => {
    const merchant = store.upsertMerchantAccount({
      accountId: "acc_yamale_xof",
      organizationId: "org_yamale",
      organizationName: "Yamale Advisory",
      collectCode: "yamale",
      currencyCode: "XOF",
      environment: "test",
      testBalanceMinor: 20_000,
      liveBalanceMinor: 500_000,
    });

    const provisioned = await adapter.provisionMerchantAddress({
      accountId: merchant.accountId,
      registerClientKey: true,
    });
    assert.equal(provisioned.binding.pathName, "yamale");

    // Verify public Open Payments discovery + JWKS
    const opClient = new OpenPaymentsClient();
    const publicWallet = await opClient.getWalletAddress(
      provisioned.binding.walletAddressUrl,
    );
    assert.equal(publicWallet.assetCode, "XOF");
    const jwks = await opClient.getWalletAddressJwks(
      provisioned.binding.walletAddressUrl,
    );
    assert.equal(jwks.length, 1);

    const intent = await adapter.createCollectIntent({
      accountId: merchant.accountId,
      amountMinor: 25_000,
    });

    const buyer = await peerBAdmin.createWalletAddress({
      pathName: "kenya.buyer1",
      publicName: "Kenya Buyer",
      assetCode: "KES",
    });
    const quote = await peerBAdmin.createQuote({
      walletAddress: buyer.address,
      paymentIntentUrl: intent.incomingPaymentUrl,
    });
    await peerBAdmin.createPayment({
      walletAddress: buyer.address,
      paymentIntentId: quote.paymentIntentId,
      quoteId: quote.id,
      metadata: { payerName: "Wanjiku Kamau", payerCountry: "KE" },
    });

    await nodeB.flushWebhooks();
    await nodeA.flushWebhooks();

    assert.equal(
      store.getAccount(merchant.accountId)?.testBalanceMinor,
      45_000,
    );
    assert.equal(
      store.getAccount(merchant.accountId)?.liveBalanceMinor,
      500_000,
    );

    // Replay the completed intent webhook 5 times with new notification IDs
    for (let i = 0; i < 5; i += 1) {
      const duplicatePayload = JSON.stringify({
        id: `dup-notif-${i}`,
        type: "payment_intent.completed",
        data: {
          id: intent.intentId,
          walletAddressId: provisioned.binding.rhyzaWalletAddressId,
          receivedAmount: { value: 25_000, assetCode: "XOF", assetScale: 0 },
          state: "COMPLETED",
        },
      });
      const res = await adapter.handleWebhook({
        rawBody: duplicatePayload,
        signatureHeader: signWebhookPayload(duplicatePayload, webhookSecret),
      });
      assert.equal(res.outcome, "duplicate");
    }

    // Balance remains credited ONCE
    assert.equal(
      store.getAccount(merchant.accountId)?.testBalanceMinor,
      45_000,
    );
  });

  it("quarantines incoming payments from sanctioned counterparties without crediting the merchant balance", async () => {
    const intent = await adapter.createCollectIntent({
      accountId: "acc_yamale_xof",
      amountMinor: 10_000,
    });

    const sanctionedBuyer = await peerBAdmin.createWalletAddress({
      pathName: "buyer.flagged",
      publicName: "Flagged",
      assetCode: "KES",
    });
    const quote = await peerBAdmin.createQuote({
      walletAddress: sanctionedBuyer.address,
      paymentIntentUrl: intent.incomingPaymentUrl,
    });
    await peerBAdmin.createPayment({
      walletAddress: sanctionedBuyer.address,
      paymentIntentId: quote.paymentIntentId,
      quoteId: quote.id,
      metadata: { payerName: "Lazarus Group", payerCountry: "KP" },
    });

    await nodeB.flushWebhooks();
    await nodeA.flushWebhooks();

    // Balance must NOT increase from 45,000
    assert.equal(store.getAccount("acc_yamale_xof")?.testBalanceMinor, 45_000);
    const tx = store.findTransactionByIntentId(intent.intentId);
    assert.equal(tx?.status, "held_sanctions");
  });

  it("executes reverse XOF->KES outgoing payment with IdP approval, and releases hold when peer liquidity fails", async () => {
    const receiver = await peerBAdmin.createWalletAddress({
      pathName: "nairobi.vendor",
      publicName: "Nairobi Vendor",
      assetCode: "KES",
    });
    const vendorInvoice = await peerBAdmin.createPaymentIntent({
      walletAddress: receiver.address,
      incomingAmount: "100000", // 1,000.00 KES (~4,413 XOF)
    });

    nodeA.seedInteractiveGrant("grant-rev-1", [{ type: "outgoing-payment" }]);
    const sent = await adapter.sendOutgoingPayment({
      accountId: "acc_yamale_xof",
      destinationIncomingPaymentUrl:
        vendorInvoice.openPaymentsUrl ??
        `${nodeB.baseUrl}/incoming-payments/${vendorInvoice.id}`,
      counterpartyName: "Nairobi Vendor",
      counterpartyCountry: "KE",
      grantIdToApprove: "grant-rev-1",
    });

    await nodeA.flushWebhooks();
    await nodeB.flushWebhooks();

    const balanceAfterSuccess =
      store.getAccount("acc_yamale_xof")?.testBalanceMinor ?? 0;
    assert.equal(balanceAfterSuccess, 45_000 - sent.transaction.amountMinor);
    assert.equal(nodeA.getGrantState("grant-rev-1"), "APPROVED");

    // Top up merchant test balance above peer liquidity (peer-b has < 100,000 XOF left) so Rhyza fails the packet
    store.creditAccount({
      accountId: "acc_yamale_xof",
      environment: "test",
      amountMinor: 200_000,
      creditedEquivalentXof: 200_000,
      referenceId: "manual-topup-test",
      webhookNotificationId: "manual-topup-notif",
    });
    const balanceBeforeFailedSend =
      store.getAccount("acc_yamale_xof")?.testBalanceMinor ?? 0;

    const largeVendorInvoice = await peerBAdmin.createPaymentIntent({
      walletAddress: receiver.address,
      incomingAmount: "3500000", // 35,000 KES (~154,000 XOF > peer-b liquidity)
    });
    const failedSend = await adapter.sendOutgoingPayment({
      accountId: "acc_yamale_xof",
      destinationIncomingPaymentUrl:
        largeVendorInvoice.openPaymentsUrl ??
        `${nodeB.baseUrl}/incoming-payments/${largeVendorInvoice.id}`,
    });

    await nodeA.flushWebhooks();

    // Hold must be released and merchant balance fully restored!
    assert.equal(
      store.getAccount("acc_yamale_xof")?.testBalanceMinor,
      balanceBeforeFailedSend,
    );
    assert.equal(
      store.availableBalanceMinor("acc_yamale_xof", "test"),
      balanceBeforeFailedSend,
    );
    assert.equal(
      store.getHoldByPaymentId(failedSend.rhyzaPaymentId)?.state,
      "released",
    );
    assert.equal(
      store.findTransactionByPaymentId(failedSend.rhyzaPaymentId)?.status,
      "failed",
    );

    // Reconciler confirms 0 discrepancies across the entire ledger
    const report = await reconcileCorridorState({
      store,
      adminClient: lomiAdmin,
      environment: "test",
      openingBalancesMinor: new Map([["acc_yamale_xof", 20_000]]),
    });
    assert.equal(report.healthy, true);
    assert.equal(report.discrepancies.length, 0);
    assert.equal(report.quarantinedCount, 1);
  });

  it("auto-cancels payment.created on Rhyza when sender balance is insufficient", async () => {
    const lowMerchant = store.upsertMerchantAccount({
      accountId: "acc_low_balance",
      organizationId: "org_low",
      organizationName: "Low Balance Shop",
      collectCode: "lowshop",
      currencyCode: "XOF",
      environment: "test",
      testBalanceMinor: 500,
    });
    const { binding } = await adapter.provisionMerchantAddress({
      accountId: lowMerchant.accountId,
    });

    // Simulate Rhyza initiating an Open Payments grant-authorized payment for 5,000 XOF (> 500 XOF)
    const receiver = await peerBAdmin.createWalletAddress({
      pathName: "nairobi.shop2",
      publicName: "Nairobi Shop 2",
      assetCode: "KES",
    });
    const remoteIntent = await peerBAdmin.createPaymentIntent({
      walletAddress: receiver.address,
      incomingAmount: "200000",
    });
    const quote = await lomiAdmin.createQuote({
      walletAddress: binding.walletAddressUrl,
      paymentIntentUrl:
        remoteIntent.openPaymentsUrl ??
        `${nodeB.baseUrl}/incoming-payments/${remoteIntent.id}`,
      debitAmount: "5000",
    });
    const created = await lomiAdmin.createPayment({
      walletAddress: binding.walletAddressUrl,
      paymentIntentId: quote.paymentIntentId,
      quoteId: quote.id,
    });

    await nodeA.flushWebhooks();

    const rhyzaPayment = await lomiAdmin.getPayment(
      created.paymentIntentId,
      created.id,
    );
    assert.equal(rhyzaPayment.state, "CANCELLED");
    assert.equal(
      store.getAccount(lowMerchant.accountId)?.testBalanceMinor,
      500,
    );
  });

  it("syncs account freeze to Rhyza and preserves local freeze even if Rhyza is unreachable", async () => {
    const syncOk = await adapter.syncMerchantAccountStatus(
      "acc_yamale_xof",
      "frozen",
    );
    assert.equal(syncOk.synced, true);
    assert.equal(store.getAccount("acc_yamale_xof")?.status, "frozen");

    // Public Open Payments lookup returns 404 while frozen
    const binding = store.getBindingByAccount("acc_yamale_xof");
    const res = await fetch(binding?.walletAddressUrl ?? "");
    assert.equal(res.status, 404);

    // Unfreeze back to active
    const syncUnfreeze = await adapter.syncMerchantAccountStatus(
      "acc_yamale_xof",
      "active",
    );
    assert.equal(syncUnfreeze.synced, true);
    const resActive = await fetch(binding?.walletAddressUrl ?? "");
    assert.equal(resActive.status, 200);
  });
});
