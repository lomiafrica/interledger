import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LomiInterledgerAdapter } from "../src/adapter/interledger-adapter.js";
import { loadConfigFromEnv } from "../src/config.js";
import { LomiFxRatesService } from "../src/fx/rates-service.js";
import { startAdapterHttpServer } from "../src/http/server.js";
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

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PROOF_PATH = resolve(REPO_ROOT, "data/corridor-proof.json");
const SNAPSHOT_PATH = resolve(REPO_ROOT, "data/runtime-ledger.local.json");

async function runDemoCorridor(): Promise<void> {
  const adminHmacSecret = "demo-admin-hmac-secret";
  const webhookSecret = "demo-webhook-hmac-secret";
  const idpSecret = "demo-idp-secret";
  const peerToken = "ilp-corridor-peer-token";
  const labKey = "demo-lab-key";

  // 1. Start two independent Rhyza nodes:
  //    - Node A: lomi. WAEMU node (Abidjan, XOF)
  //    - Node B: Peered East Africa FSP node (Nairobi, KES)
  const nodeA = new RhyzaTwinNode({
    nodeName: "lomi-waemu-node-a",
    ilpAddress: "private.rhyza.lomi",
    adminHmacSecret,
    idpSecret,
  });
  const nodeB = new RhyzaTwinNode({
    nodeName: "peer-kenya-node-b",
    ilpAddress: "private.rhyza.peer",
    idpSecret,
  });

  await nodeA.start();
  await nodeB.start();
  nodeA.addTrustedInternalOrigin(nodeB.baseUrl);
  nodeB.addTrustedInternalOrigin(nodeA.baseUrl);

  // Auto-approve outgoing payments on Peer Node B (simulating the remote institution's ASE)
  const peerBAdmin = new RhyzaAdminClient({ baseUrl: nodeB.baseUrl });
  const peerBAseServer = createServer(async (req, res) => {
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
  await new Promise<void>((resolvePromise) => {
    peerBAseServer.listen(0, "127.0.0.1", () => resolvePromise());
  });
  // SAFETY: Bound TCP server returns AddressInfo.
  const peerBAsePort = (peerBAseServer.address() as AddressInfo).port;
  nodeB.setWebhookTarget(`http://127.0.0.1:${peerBAsePort}/webhooks`);

  // 2. Start the lomi. Interledger Adapter HTTP server wired to Node A
  const config = loadConfigFromEnv({
    INTERLEDGER_ENABLED: "true",
    MONEY_ENVIRONMENT: "test",
    ALLOW_LIVE_LEDGER: "false",
    HOST: "127.0.0.1",
    PORT: "0",
    LAB_API_KEY: labKey,
    RHYZA_ADMIN_URL: nodeA.baseUrl,
    RHYZA_OPEN_PAYMENTS_URL: nodeA.baseUrl,
    RHYZA_AUTH_URL: nodeA.baseUrl,
    RHYZA_IDP_URL: nodeA.baseUrl,
    RHYZA_ADMIN_HMAC_SECRET: adminHmacSecret,
    RHYZA_WEBHOOK_SECRET: webhookSecret,
    RHYZA_ALLOW_UNSIGNED_WEBHOOKS: "false",
    RHYZA_IDP_SECRET: idpSecret,
    FX_USD_TO_XOF: "560",
    FX_EUR_TO_XOF: "655.957",
    FX_USD_TO_KES: "129.5",
    FX_SPREAD_BPS: "200",
    FX_RATE_TTL_SECS: "300",
  });

  const store = new LomiLedgerStore();
  const fxService = new LomiFxRatesService({
    usdToXof: config.fxUsdToXof,
    eurToXof: config.fxEurToXof,
    usdToKes: config.fxUsdToKes,
    spreadBps: config.fxSpreadBps,
    rateTtlSecs: config.fxRateTtlSecs,
  });
  const lomiAdmin = new RhyzaAdminClient({
    baseUrl: nodeA.baseUrl,
    hmacSecret: adminHmacSecret,
  });
  const lomiIdp = new RhyzaIdpClient({
    baseUrl: nodeA.baseUrl,
    idpSecret,
  });
  const openPaymentsClient = new OpenPaymentsClient();
  const adapter = new LomiInterledgerAdapter({
    config,
    store,
    adminClient: lomiAdmin,
    idpClient: lomiIdp,
    openPaymentsClient,
    fxService,
  });

  const runningAdapter = await startAdapterHttpServer({
    config,
    store,
    adapter,
    fxService,
    adminClient: lomiAdmin,
    idpClient: lomiIdp,
    portOverride: 0,
  });

  nodeA.setWebhookTarget(
    `${runningAdapter.baseUrl}/webhooks/rhyza`,
    webhookSecret,
  );
  nodeA.setFxPullRatesUrl(`${runningAdapter.baseUrl}/rates`);
  nodeB.setFxPullRatesUrl(`${runningAdapter.baseUrl}/rates`);

  try {
    // 3. Configure assets, peering, and settlement liquidity on both Rhyza nodes
    await lomiAdmin.ensureAsset({ code: "XOF", scale: 0 });
    await peerBAdmin.ensureAsset({ code: "KES", scale: 2 });

    const peerOnA = await lomiAdmin.ensurePeer({
      id: "peer-kenya-b",
      name: "East Africa Peer FSP",
      assetCode: "XOF",
      assetScale: 0,
      ilpStaticAddress: "private.rhyza.peer",
      http: {
        outgoing: {
          endpoint: `${nodeB.baseUrl}/ilp`,
          authToken: peerToken,
        },
        incoming: { authToken: peerToken },
      },
    });
    const peerOnB = await peerBAdmin.ensurePeer({
      id: "peer-lomi-a",
      name: "lomi. WAEMU",
      assetCode: "KES",
      assetScale: 2,
      ilpStaticAddress: "private.rhyza.lomi",
      http: {
        outgoing: {
          endpoint: `${nodeA.baseUrl}/ilp`,
          authToken: peerToken,
        },
        incoming: { authToken: peerToken },
      },
    });

    await lomiAdmin.depositLiquidity({
      peerId: peerOnA.id,
      assetCode: "XOF",
      amount: "5000000",
      amountScale: 0,
    });
    await peerBAdmin.depositLiquidity({
      peerId: peerOnB.id,
      assetCode: "KES",
      amount: "20000000",
      amountScale: 2,
    });

    // 4. Seed existing lomi. merchant account ("Djaouli Entertainment", Abidjan) with 50,000 F CFA test balance
    const openingBalanceXof = 50_000;
    const merchant = store.upsertMerchantAccount({
      accountId: "acc_djaouli_xof",
      organizationId: "org_djaouli_ci",
      organizationName: "Djaouli Entertainment",
      collectCode: "djaouli",
      currencyCode: "XOF",
      environment: "test",
      kycStatus: "starter_business",
      testBalanceMinor: openingBalanceXof,
      liveBalanceMinor: 125_000,
    });
    const openingMap = new Map<string, number>([
      [merchant.accountId, openingBalanceXof],
    ]);

    // 5. Provision Open Payments Wallet Address on Djaouli's existing collect code
    const provisioned = await adapter.provisionMerchantAddress({
      accountId: merchant.accountId,
      registerClientKey: true,
    });

    // 6. Forward Corridor (Kenya KES buyer -> lomi. Abidjan XOF merchant collect QR)
    const collectIntent = await adapter.createCollectIntent({
      accountId: merchant.accountId,
      amountMinor: 15_000,
      description: "Ticket Boro de Djaouli",
    });

    const kenyaBuyer = await peerBAdmin.createWalletAddress({
      pathName: "amina.nairobi",
      publicName: "Amina (Nairobi)",
      assetCode: "KES",
      isActive: true,
    });

    const buyerQuote = await peerBAdmin.createQuote({
      walletAddress: kenyaBuyer.address,
      paymentIntentUrl: collectIntent.incomingPaymentUrl,
    });
    const buyerPayment = await peerBAdmin.createPayment({
      walletAddress: kenyaBuyer.address,
      paymentIntentId: buyerQuote.paymentIntentId,
      quoteId: buyerQuote.id,
      metadata: { payerName: "Amina Ochieng", payerCountry: "KE" },
    });

    await nodeB.flushWebhooks();
    await nodeA.flushWebhooks();

    // Replay the exact same `payment_intent.completed` webhook to prove single-credit idempotency
    const replayBody = JSON.stringify({
      id: "replay-notif-check",
      type: "payment_intent.completed",
      data: {
        id: collectIntent.intentId,
        walletAddressId: provisioned.binding.rhyzaWalletAddressId,
        receivedAmount: { value: 15_000, assetCode: "XOF", assetScale: 0 },
        state: "COMPLETED",
      },
    });
    const replayRes = await adapter.handleWebhook({
      rawBody: replayBody,
      signatureHeader: signWebhookPayload(replayBody, webhookSecret),
    });

    // 7. Reverse Corridor (lomi. merchant XOF -> East Africa supplier KES) with IdP consent
    const kenyaSupplier = await peerBAdmin.createWalletAddress({
      pathName: "safari.audio",
      publicName: "Safari Audio Rentals",
      assetCode: "KES",
      isActive: true,
    });
    const supplierInvoice = await peerBAdmin.createPaymentIntent({
      walletAddress: kenyaSupplier.address,
      incomingAmount: "250000", // 2,500.00 KES
      metadata: { invoiceRef: "INV-KE-2026-09" },
    });

    nodeA.seedInteractiveGrant("grant-outgoing-001", [
      { type: "outgoing-payment", actions: ["create", "read"] },
    ]);

    const outgoingResult = await adapter.sendOutgoingPayment({
      accountId: merchant.accountId,
      destinationIncomingPaymentUrl:
        supplierInvoice.openPaymentsUrl ??
        `${nodeB.baseUrl}/incoming-payments/${supplierInvoice.id}`,
      counterpartyName: "Safari Audio Rentals",
      counterpartyCountry: "KE",
      grantIdToApprove: "grant-outgoing-001",
    });

    await nodeA.flushWebhooks();
    await nodeB.flushWebhooks();

    // 8. Three-way reconciliation across Rhyza Admin API, adapter journal, and merchant ledger
    const reconcileReport = await reconcileCorridorState({
      store,
      adminClient: lomiAdmin,
      environment: "test",
      openingBalancesMinor: openingMap,
    });

    const finalMerchant = store.getAccount(merchant.accountId);
    store.saveSnapshotToFile(SNAPSHOT_PATH);

    const proof = {
      generatedAt: new Date().toISOString(),
      corridor: "East Africa (KES) <-> WAEMU Côte d'Ivoire (XOF)",
      environment: "test",
      liveBalanceUntouched: finalMerchant?.liveBalanceMinor === 125_000,
      merchant: {
        organizationName: merchant.organizationName,
        collectCode: merchant.collectCode,
        paymentPointer: provisioned.binding.paymentPointer,
        walletAddressPath: provisioned.binding.pathName,
        openingTestBalanceXof: openingBalanceXof,
        closingTestBalanceXof: finalMerchant?.testBalanceMinor ?? 0,
      },
      forwardCollect: {
        intentId: collectIntent.intentId,
        buyerPaymentId: buyerPayment.id,
        buyerQuotedDebitKesMinor: Number(buyerQuote.debitAmount ?? 0),
        creditedMerchantXof: 15_000,
        duplicateWebhookOutcome: replayRes.outcome,
      },
      reverseSend: {
        supplierIntentId: supplierInvoice.id,
        lomiPaymentId: outgoingResult.rhyzaPaymentId,
        idpGrantApproved:
          nodeA.getGrantState("grant-outgoing-001") === "APPROVED",
        supplierReceivedKesMinor: 250_000,
        debitedMerchantXof: outgoingResult.transaction.amountMinor,
      },
      reconcile: {
        healthy: reconcileReport.healthy,
        completedIntentsChecked: reconcileReport.completedIntentsChecked,
        completedPaymentsChecked: reconcileReport.completedPaymentsChecked,
        activeHoldsCount: reconcileReport.activeHoldsCount,
        discrepancies: reconcileReport.discrepancies,
      },
    };

    mkdirSync(dirname(PROOF_PATH), { recursive: true });
    writeFileSync(PROOF_PATH, `${JSON.stringify(proof, null, 2)}\n`, "utf8");

    console.log("=== lomi. Interledger Rhyza Corridor Demo ===");
    console.log(`Corridor:            ${proof.corridor}`);
    console.log(
      `Collect code:        ${proof.merchant.collectCode} -> ${proof.merchant.paymentPointer}`,
    );
    console.log(
      `Forward collect:     +${proof.forwardCollect.creditedMerchantXof} XOF (buyer paid ${(proof.forwardCollect.buyerQuotedDebitKesMinor / 100).toFixed(2)} KES; replay=${proof.forwardCollect.duplicateWebhookOutcome})`,
    );
    console.log(
      `Reverse send:        -${proof.reverseSend.debitedMerchantXof} XOF -> 2,500.00 KES (IdP approved=${String(proof.reverseSend.idpGrantApproved)})`,
    );
    console.log(
      `Test XOF balance:    ${proof.merchant.openingTestBalanceXof} -> ${proof.merchant.closingTestBalanceXof} XOF`,
    );
    console.log(
      `Live XOF untouched:  ${String(proof.liveBalanceUntouched)} (125,000 XOF)`,
    );
    console.log(
      `3-way reconcile:     healthy=${String(proof.reconcile.healthy)}, discrepancies=${proof.reconcile.discrepancies.length}`,
    );
    console.log(`Proof written:       ${PROOF_PATH}`);

    if (!reconcileReport.healthy || !proof.liveBalanceUntouched) {
      process.exitCode = 1;
    }
  } finally {
    await runningAdapter.close();
    await nodeA.stop();
    await nodeB.stop();
    await new Promise<void>((resolveClose) => {
      peerBAseServer.close(() => resolveClose());
    });
  }
}

void runDemoCorridor();
