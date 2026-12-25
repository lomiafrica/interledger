import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { loadConfigFromEnv } from "../src/config.js";
import {
  startAdapterHttpServer,
  type RunningAdapterServer,
} from "../src/http/server.js";
import {
  deserializeIlpFulfillOrReject,
  deriveStandardStreamPacketFulfillment,
  encodeIlpPrepare,
} from "../src/ilp/oer-packet.js";
import {
  isJsonObject,
  parseJsonObject,
  readObjectField,
  readStringField,
} from "../src/json.js";
import { INDEXED_ADDRESS_STATS } from "../src/ledger/address-index.js";
import {
  createEmbeddedSandboxCluster,
  type EmbeddedSandboxCluster,
} from "../src/testing/embedded-cluster.js";

describe("External Open Payments, STREAM ILP-over-HTTP peering & 19,579-account zero-PII address index", () => {
  let cluster: EmbeddedSandboxCluster;
  let running: RunningAdapterServer;

  before(async () => {
    const baseCfg = loadConfigFromEnv({
      INTERLEDGER_ENABLED: "true",
      RHYZA_EMBEDDED_TWIN: "true",
      MONEY_ENVIRONMENT: "test",
      ALLOW_LIVE_LEDGER: "false",
      PUBLIC_BASE_URL: "https://interledger.lomi.africa",
      PUBLIC_SANDBOX_PEER_TOKEN: "test-external-peer-secret",
      HOST: "127.0.0.1",
      PORT: "0",
    });
    cluster = await createEmbeddedSandboxCluster(baseCfg);
    running = await startAdapterHttpServer({
      config: {
        ...baseCfg,
        rhyzaAdminUrl: cluster.nodeA.baseUrl,
        rhyzaOpenPaymentsUrl: "https://interledger.lomi.africa/op",
        rhyzaAuthUrl: cluster.nodeA.baseUrl,
        rhyzaIdpUrl: cluster.nodeA.baseUrl,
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
      ensureDynamicOrgWallet: cluster.ensureDynamicOrgWallet,
      registerExternalSandboxPeer: cluster.registerExternalSandboxPeer,
      simulateCorridorRoundTrip: cluster.simulateCorridorRoundTrip,
    });
    await cluster.attachAdapterServer(running.baseUrl);
  });

  after(async () => {
    await running.close();
    await cluster.stop();
  });

  it("resolves named pilots plus real SHA-256-indexed org, slug, merchant, and end-customer handles while rejecting fake handles", async () => {
    assert.ok(INDEXED_ADDRESS_STATS.totalHandles > 15_000);
    assert.ok(INDEXED_ADDRESS_STATS.customers > 10_000);

    const opHeaders = {
      "x-lomi-public-host": "interledger.lomi.africa",
      "x-forwarded-proto": "https",
      accept: "application/json",
    };

    for (const code of [
      "sost",
      "yamale",
      "african-ledger",
      "org_9cvmgej9hewv7y",
      "cxx",
      "merch_8297z52klyqyzn",
      "cus_k79ttxnuv2ahtt",
    ]) {
      const wRes = await fetch(`${running.baseUrl}/op/${code}`, {
        headers: opHeaders,
      });
      assert.equal(wRes.status, 200, `Expected 200 for ${code}`);
      const wJson = parseJsonObject(await wRes.text());
      assert.equal(wJson.id, `https://interledger.lomi.africa/op/${code}`);
      assert.equal(wJson.resourceServer, "https://interledger.lomi.africa/op");
      assert.equal(wJson.authServer, "https://interledger.lomi.africa/op");

      const jwksRes = await fetch(`${running.baseUrl}/op/${code}/jwks.json`, {
        headers: opHeaders,
      });
      assert.equal(jwksRes.status, 200);
      const jwksJson = parseJsonObject(await jwksRes.text());
      assert.ok(Array.isArray(jwksJson.keys) && jwksJson.keys.length > 0);
    }

    // Un-indexed fake customer handle must return 404
    const fakeRes = await fetch(`${running.baseUrl}/op/cus_notarealhandle999`, {
      headers: opHeaders,
    });
    assert.equal(fakeRes.status, 404);
  });

  it("supports self-serve peer registration (/peers/register) and settles standard W3C STREAM HMAC ILP Prepare packets", async () => {
    const opHeaders = {
      "x-lomi-public-host": "interledger.lomi.africa",
      "x-forwarded-proto": "https",
    };

    // 1. Self-register an external Rafiki/Rhyza staging peer in 1 call
    const peerRegRes = await fetch(`${running.baseUrl}/peers/register`, {
      method: "POST",
      headers: { ...opHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        peerName: "partner-rafiki-staging",
        assetCode: "KES",
        ilpStaticAddress: "g.partner.staging",
        outgoingEndpoint: "https://ilp-staging.partner.example/ilp",
      }),
    });
    assert.equal(peerRegRes.status, 201);
    const peerRegJson = parseJsonObject(await peerRegRes.text());
    const issuedPeerToken =
      readStringField(peerRegJson, "incomingAuthToken") ?? "";
    assert.ok(issuedPeerToken.startsWith("lomi_peer_"));

    // 2. Request GNAP grant on POST https://interledger.lomi.africa/op
    const gnapRes = await fetch(`${running.baseUrl}/op`, {
      method: "POST",
      headers: { ...opHeaders, "content-type": "application/json" },
      body: JSON.stringify({
        access_token: {
          access: [
            { type: "incoming-payment", actions: ["create", "read"] },
            { type: "quote", actions: ["create", "read"] },
          ],
        },
        client: "https://peer.example/client",
      }),
    });
    assert.equal(gnapRes.status, 200);
    const gnapJson = parseJsonObject(await gnapRes.text());
    const atObj = readObjectField(gnapJson, "access_token");
    const gnapToken = atObj ? readStringField(atObj, "value") : "";

    const sostBefore =
      cluster.store.getAccount("acc_sandbox_sost")?.testBalanceMinor ?? 0;

    // 3. Create incoming-payment on $interledger.lomi.africa/op/sost
    const incRes = await fetch(`${running.baseUrl}/op/incoming-payments`, {
      method: "POST",
      headers: {
        ...opHeaders,
        "content-type": "application/json",
        authorization: `GNAP ${gnapToken}`,
      },
      body: JSON.stringify({
        walletAddress: "https://interledger.lomi.africa/op/sost",
        incomingAmount: { value: "25000", assetCode: "XOF", assetScale: 0 },
      }),
    });
    assert.equal(incRes.status, 201);
    const incJson = parseJsonObject(await incRes.text());
    const methods = Array.isArray(incJson.methods) ? incJson.methods : [];
    const ilpMethod = methods[0];
    if (!isJsonObject(ilpMethod)) {
      throw new TypeError("Expected an ILP method object");
    }
    const ilpDestination = `${String(ilpMethod.ilpAddress)}.streamtag1`;
    const sharedSecretB64 = String(ilpMethod.sharedSecret);

    // 4. Compute genuine W3C/Interledger STREAM packet fulfillment & executionCondition (exact Rafiki behavior!)
    const streamPayload = Buffer.from(
      "encrypted-ilp-stream-frame-bytes",
      "utf8",
    );
    const streamFulfillment = deriveStandardStreamPacketFulfillment(
      sharedSecretB64,
      streamPayload,
    );
    const streamCondition = createHash("sha256")
      .update(streamFulfillment)
      .digest();

    const prepareBuf = encodeIlpPrepare({
      amount: 25_000n,
      expiresAt: new Date(Date.now() + 60_000),
      executionCondition: streamCondition,
      destination: ilpDestination,
      data: streamPayload,
    });

    const ilpRes = await fetch(`${running.baseUrl}/op/ilp`, {
      method: "POST",
      headers: {
        ...opHeaders,
        "content-type": "application/octet-stream",
        authorization: `Bearer ${issuedPeerToken}`,
      },
      body: new Uint8Array(prepareBuf),
    });
    assert.equal(ilpRes.status, 200);
    const decoded = deserializeIlpFulfillOrReject(
      Buffer.from(await ilpRes.arrayBuffer()),
    );
    assert.equal(decoded.kind, "fulfill");
    if (decoded.kind === "fulfill") {
      assert.deepEqual(decoded.packet.fulfillment, streamFulfillment);
    }

    const sostAfter =
      cluster.store.getAccount("acc_sandbox_sost")?.testBalanceMinor ?? 0;
    assert.equal(sostAfter, sostBefore + 25_000);
  });
});
