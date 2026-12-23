import assert from "node:assert/strict";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { loadConfigFromEnv } from "../src/config.js";
import {
  PublicUrlRejectedError,
  createSafePublicFetch,
  isPublicIpAddress,
} from "../src/http/safe-url.js";
import {
  startAdapterHttpServer,
  type RunningAdapterServer,
} from "../src/http/server.js";
import {
  parseJsonObject,
  readObjectField,
  readStringField,
} from "../src/json.js";
import {
  createEmbeddedSandboxCluster,
  type EmbeddedSandboxCluster,
} from "../src/testing/embedded-cluster.js";
import { RhyzaTwinNode } from "../src/testing/rhyza-twin.js";

describe("Open Payments SSRF, redirect, parser-leak, peer-endpoint, and GNAP scope hardening", () => {
  let cluster: EmbeddedSandboxCluster;
  let running: RunningAdapterServer;
  let canaryServer: Server;
  let canaryBaseUrl = "";
  let canaryHits = 0;

  before(async () => {
    canaryServer = createServer((req, res) => {
      canaryHits += 1;
      if (req.url === "/redirect-to-secret") {
        res.writeHead(302, { location: `${canaryBaseUrl}/short` });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("s3cr3t-value-01");
    });
    await new Promise<void>((resolve) => {
      canaryServer.listen(0, "127.0.0.1", () => resolve());
    });
    const canaryPort = (canaryServer.address() as AddressInfo).port;
    canaryBaseUrl = `http://127.0.0.1:${canaryPort}`;

    const baseCfg = loadConfigFromEnv({
      INTERLEDGER_ENABLED: "true",
      RHYZA_EMBEDDED_TWIN: "true",
      MONEY_ENVIRONMENT: "test",
      ALLOW_LIVE_LEDGER: "false",
      PUBLIC_BASE_URL: "https://interledger.lomi.africa",
      PUBLIC_SANDBOX_PEER_TOKEN: "test-external-peer-secret",
      LAB_API_KEY: "test-operator-lab-key",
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
    await new Promise<void>((resolve) => {
      canaryServer.close(() => resolve());
    });
  });

  async function requestQuoteToken(): Promise<string> {
    const gnapRes = await fetch(`${running.baseUrl}/op`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        access_token: {
          access: [{ type: "quote", actions: ["create", "read"] }],
        },
      }),
    });
    assert.equal(gnapRes.status, 200);
    const gnapJson = parseJsonObject(await gnapRes.text());
    const atObj = readObjectField(gnapJson, "access_token");
    const token = atObj ? readStringField(atObj, "value") : undefined;
    assert.ok(token && token.length > 0);
    return token;
  }

  it("blocks loopback SSRF in POST /op/quotes without connecting or leaking target body", async () => {
    canaryHits = 0;
    const token = await requestQuoteToken();

    const quoteRes = await fetch(`${running.baseUrl}/op/quotes`, {
      method: "POST",
      headers: {
        authorization: `GNAP ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        walletAddress: "https://interledger.lomi.africa/op/sost",
        receiver: `${canaryBaseUrl}/short`,
      }),
    });

    const rawText = await quoteRes.text();
    assert.equal(quoteRes.status, 400);
    assert.equal(canaryHits, 0, "Loopback canary must never be contacted");
    assert.ok(
      !rawText.includes("s3cr3t-value-01"),
      "Response body must never leak in error output",
    );
    assert.ok(!rawText.includes("Unexpected token"));
  });

  it("rejects non-HTTPS schemes, RFC1918, IMDS, CGNAT, IPv6 internal ranges, and internal hostnames on POST /op/quotes", async () => {
    const token = await requestQuoteToken();
    const forbiddenReceivers = [
      "http://example.com/incoming-payments/1",
      "https://localhost/incoming-payments/1",
      "https://sub.localhost/incoming-payments/1",
      "https://127.0.0.1/incoming-payments/1",
      "https://0.0.0.0/incoming-payments/1",
      "https://10.0.0.5/incoming-payments/1",
      "https://172.16.10.4/incoming-payments/1",
      "https://192.168.1.20/incoming-payments/1",
      "https://169.254.169.254/latest/meta-data/",
      "https://100.64.0.10/incoming-payments/1",
      "https://100.100.100.200/latest/meta-data/",
      "https://[::1]/incoming-payments/1",
      "https://[::ffff:127.0.0.1]/incoming-payments/1",
      "https://[fc00::1]/incoming-payments/1",
      "https://[fd12:ae4b::1]/incoming-payments/1",
      "https://[fe80::1]/incoming-payments/1",
      "https://[2002:7f00:1::1]/incoming-payments/1",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://service.railway.internal/incoming-payments/1",
      "https://redis/incoming-payments/1",
      "file:///etc/passwd",
      "gopher://127.0.0.1:6379/_INFO",
    ];

    for (const receiver of forbiddenReceivers) {
      const res = await fetch(`${running.baseUrl}/op/quotes`, {
        method: "POST",
        headers: {
          authorization: `GNAP ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          walletAddress: "https://interledger.lomi.africa/op/sost",
          receiver,
        }),
      });
      assert.equal(
        res.status,
        400,
        `Expected 400 for forbidden receiver ${receiver}, got ${res.status}`,
      );
    }
  });

  it("quotes valid local incoming payments (201) and returns 404 for unknown local incoming payments", async () => {
    const gnapRes = await fetch(`${running.baseUrl}/op`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        access_token: {
          access: [
            { type: "incoming-payment", actions: ["create", "read"] },
            { type: "quote", actions: ["create", "read"] },
          ],
        },
      }),
    });
    assert.equal(gnapRes.status, 200);
    const gnapJson = parseJsonObject(await gnapRes.text());
    const token =
      readStringField(
        readObjectField(gnapJson, "access_token") ?? {},
        "value",
      ) ?? "";

    const incRes = await fetch(`${running.baseUrl}/op/incoming-payments`, {
      method: "POST",
      headers: {
        authorization: `GNAP ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        walletAddress: "https://interledger.lomi.africa/op/sost",
        incomingAmount: { value: "15000", assetCode: "XOF", assetScale: 0 },
      }),
    });
    assert.equal(incRes.status, 201);
    const incJson = parseJsonObject(await incRes.text());
    const incomingId = readStringField(incJson, "id") ?? "";
    assert.ok(
      incomingId.startsWith(
        "https://interledger.lomi.africa/op/incoming-payments/",
      ),
    );

    const okQuoteRes = await fetch(`${running.baseUrl}/op/quotes`, {
      method: "POST",
      headers: {
        authorization: `GNAP ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        walletAddress: "https://interledger.lomi.africa/op/yamale",
        receiver: incomingId,
      }),
    });
    assert.equal(okQuoteRes.status, 201);
    const okQuoteJson = parseJsonObject(await okQuoteRes.text());
    const receiveAmount = readObjectField(okQuoteJson, "receiveAmount") ?? {};
    assert.equal(readStringField(receiveAmount, "value"), "15000");

    const missingQuoteRes = await fetch(`${running.baseUrl}/op/quotes`, {
      method: "POST",
      headers: {
        authorization: `GNAP ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        walletAddress: "https://interledger.lomi.africa/op/yamale",
        receiver:
          "https://interledger.lomi.africa/op/incoming-payments/00000000-0000-0000-0000-000000000000",
      }),
    });
    assert.equal(missingQuoteRes.status, 404);
  });

  it("rejects non-HTTPS and private/loopback outgoingEndpoint URLs in self-serve peer registration", async () => {
    const badEndpoints = [
      "http://ilp-staging.partner.example/ilp",
      "https://127.0.0.1:4000/ilp",
      "https://169.254.169.254/ilp",
      "https://10.0.0.8/ilp",
      "https://localhost:4000/ilp",
      "https://peer.railway.internal/ilp",
    ];

    for (const outgoingEndpoint of badEndpoints) {
      const jsonRes = await fetch(`${running.baseUrl}/peers/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          peerName: "bad-peer",
          assetCode: "USD",
          ilpStaticAddress: "g.bad.peer",
          outgoingEndpoint,
        }),
      });
      assert.equal(
        jsonRes.status,
        400,
        `Expected 400 for /peers/register endpoint ${outgoingEndpoint}`,
      );

      const formRes = await fetch(`${running.baseUrl}/peering/register`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          peerName: "bad-peer",
          assetCode: "USD",
          ilpStaticAddress: "g.bad.peer",
          outgoingEndpoint,
        }).toString(),
      });
      assert.equal(
        formRes.status,
        400,
        `Expected 400 for /peering/register endpoint ${outgoingEndpoint}`,
      );
    }
  });

  it("enforces GNAP access token scopes and blocks unapproved continuation tokens on resource routes", async () => {
    // 1. Continuation token from interactive outgoing-payment request must not work on /op/quotes
    const interactiveRes = await fetch(`${running.baseUrl}/op`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        access_token: {
          access: [{ type: "outgoing-payment", actions: ["create"] }],
        },
      }),
    });
    assert.equal(interactiveRes.status, 200);
    const interactiveJson = parseJsonObject(await interactiveRes.text());
    const contObj = readObjectField(interactiveJson, "continue") ?? {};
    const contAtObj = readObjectField(contObj, "access_token") ?? {};
    const contToken = readStringField(contAtObj, "value") ?? "";
    assert.ok(contToken.startsWith("gnap_cont_"));

    const contAbuseRes = await fetch(`${running.baseUrl}/op/quotes`, {
      method: "POST",
      headers: {
        authorization: `GNAP ${contToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        walletAddress: "https://interledger.lomi.africa/op/sost",
        receiver:
          "https://interledger.lomi.africa/op/incoming-payments/00000000-0000-0000-0000-000000000000",
      }),
    });
    assert.equal(contAbuseRes.status, 401);

    // 2. incoming-payment-only token must be rejected on POST /op/quotes
    const incOnlyGrant = await fetch(`${running.baseUrl}/op`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        access_token: {
          access: [{ type: "incoming-payment", actions: ["create"] }],
        },
      }),
    });
    const incOnlyJson = parseJsonObject(await incOnlyGrant.text());
    const incOnlyToken =
      readStringField(
        readObjectField(incOnlyJson, "access_token") ?? {},
        "value",
      ) ?? "";

    const wrongScopeRes = await fetch(`${running.baseUrl}/op/quotes`, {
      method: "POST",
      headers: {
        authorization: `GNAP ${incOnlyToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        walletAddress: "https://interledger.lomi.africa/op/sost",
        receiver:
          "https://interledger.lomi.africa/op/incoming-payments/00000000-0000-0000-0000-000000000000",
      }),
    });
    assert.equal(wrongScopeRes.status, 403);
  });

  it("never echoes non-JSON input snippets when JSON parsing fails", async () => {
    const res = await fetch(`${running.baseUrl}/op`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "s3cr3t-value-01",
    });
    const text = await res.text();
    assert.equal(res.status, 400);
    assert.ok(!text.includes("s3cr3t-value-01"));
  });

  it("returns 401 without fetching when Authorization token is missing on POST /op/quotes", async () => {
    canaryHits = 0;
    const res = await fetch(`${running.baseUrl}/op/quotes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        walletAddress: "https://interledger.lomi.africa/op/sost",
        receiver: `${canaryBaseUrl}/short`,
      }),
    });
    assert.equal(res.status, 401);
    assert.equal(canaryHits, 0);
  });

  it("rejects DNS rebinding to private/loopback IPs before opening a socket and validates IPv4/IPv6 ranges", async () => {
    assert.equal(isPublicIpAddress("8.8.8.8"), true);
    assert.equal(isPublicIpAddress("1.1.1.1"), true);
    assert.equal(isPublicIpAddress("2606:4700:4700::1111"), true);
    assert.equal(isPublicIpAddress("::ffff:93.184.216.34"), true);

    assert.equal(isPublicIpAddress("0.0.0.0"), false);
    assert.equal(isPublicIpAddress("127.0.0.1"), false);
    assert.equal(isPublicIpAddress("10.255.0.1"), false);
    assert.equal(isPublicIpAddress("100.64.0.13"), false);
    assert.equal(isPublicIpAddress("100.100.100.200"), false);
    assert.equal(isPublicIpAddress("169.254.169.254"), false);
    assert.equal(isPublicIpAddress("172.31.255.255"), false);
    assert.equal(isPublicIpAddress("192.168.0.1"), false);
    assert.equal(isPublicIpAddress("224.0.0.1"), false);
    assert.equal(isPublicIpAddress("255.255.255.255"), false);
    assert.equal(isPublicIpAddress("::"), false);
    assert.equal(isPublicIpAddress("::1"), false);
    assert.equal(isPublicIpAddress("::ffff:127.0.0.1"), false);
    assert.equal(isPublicIpAddress("::ffff:169.254.169.254"), false);
    assert.equal(isPublicIpAddress("64:ff9b::1"), false);
    assert.equal(isPublicIpAddress("fc00::1"), false);
    assert.equal(isPublicIpAddress("fd12:ae4b:7686::1"), false);
    assert.equal(isPublicIpAddress("fe80::1"), false);
    assert.equal(isPublicIpAddress("fe80::1%eth0"), false);
    assert.equal(isPublicIpAddress("2001::1"), false);
    assert.equal(isPublicIpAddress("2001:db8::1"), false);
    assert.equal(isPublicIpAddress("2002:7f00:1::1"), false);
    assert.equal(isPublicIpAddress("3fff::1"), false);

    const rebindFetch = createSafePublicFetch({
      dnsLookup: async (host) => {
        if (host === "rebind-loopback.partner.example") {
          return [{ address: "127.0.0.1", family: 4 }];
        }
        return [
          { address: "93.184.216.34", family: 4 },
          { address: "10.0.0.9", family: 4 },
        ];
      },
    });

    await assert.rejects(
      () => rebindFetch("https://rebind-loopback.partner.example/ip/1"),
      PublicUrlRejectedError,
    );
    await assert.rejects(
      () => rebindFetch("https://mixed-rr.partner.example/ip/1"),
      PublicUrlRejectedError,
    );
  });

  it("refuses 3xx redirects and never leaks remote non-JSON bodies on public HTTPS receivers", async () => {
    canaryHits = 0;
    const twin = new RhyzaTwinNode({
      nodeName: "isolated-quote-twin",
      ilpAddress: "g.lomi.test",
      publicFetchImpl: createSafePublicFetch({
        dnsLookup: async (host) => {
          if (host === "rebind.partner.example") {
            return [{ address: "127.0.0.1", family: 4 }];
          }
          return [{ address: "93.184.216.34", family: 4 }];
        },
      }),
    });
    await twin.start();

    const nonJsonTwin = new RhyzaTwinNode({
      nodeName: "nonjson-quote-twin",
      ilpAddress: "g.lomi.nonjson",
      publicFetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/redirect")) {
          return Response.redirect(`${canaryBaseUrl}/short`, 302);
        }
        return new Response("s3cr3t-value-01-very-secret", {
          status: 200,
          headers: { "content-type": "text/plain" },
        });
      },
    });
    await nonJsonTwin.start();

    try {
      // 1. DNS rebinding to 127.0.0.1 returns 400
      const g1 = await fetch(`${twin.baseUrl}/gnap`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          access_token: { access: [{ type: "quote", actions: ["create"] }] },
        }),
      });
      const tok1 =
        readStringField(
          readObjectField(parseJsonObject(await g1.text()), "access_token") ??
            {},
          "value",
        ) ?? "";

      const rebindRes = await fetch(`${twin.baseUrl}/open-payments/quotes`, {
        method: "POST",
        headers: {
          authorization: `GNAP ${tok1}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          walletAddress: `${twin.baseUrl}/sost`,
          receiver: "https://rebind.partner.example/incoming-payments/1",
        }),
      });
      assert.equal(rebindRes.status, 400);

      // 2. Remote 200 non-JSON and 302 redirect return fixed 502 without following redirect or echoing body
      const g2 = await fetch(`${nonJsonTwin.baseUrl}/gnap`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          access_token: { access: [{ type: "quote", actions: ["create"] }] },
        }),
      });
      const tok2 =
        readStringField(
          readObjectField(parseJsonObject(await g2.text()), "access_token") ??
            {},
          "value",
        ) ?? "";

      const nonJsonRes = await fetch(
        `${nonJsonTwin.baseUrl}/open-payments/quotes`,
        {
          method: "POST",
          headers: {
            authorization: `GNAP ${tok2}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            walletAddress: `${nonJsonTwin.baseUrl}/sost`,
            receiver: "https://public.partner.example/non-json",
          }),
        },
      );
      const nonJsonErrText = await nonJsonRes.text();
      assert.equal(nonJsonRes.status, 502);
      assert.ok(!nonJsonErrText.includes("s3cr3t-value-01"));

      const redirRes = await fetch(
        `${nonJsonTwin.baseUrl}/open-payments/quotes`,
        {
          method: "POST",
          headers: {
            authorization: `GNAP ${tok2}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            walletAddress: `${nonJsonTwin.baseUrl}/sost`,
            receiver: "https://public.partner.example/redirect",
          }),
        },
      );
      assert.equal(redirRes.status, 502);
      assert.equal(canaryHits, 0);
    } finally {
      await twin.stop();
      await nonJsonTwin.stop();
    }
  });

  it("handles malformed request URLs and Host headers without crashing, hides internal upstream URLs on 404, and blocks proxy-boundary bypasses", async () => {
    // C1: Raw scheme-relative request target `GET //[::1` & out-of-range forwarded host port must not crash server
    const rawMalformedStatus = await new Promise<number>((resolve, reject) => {
      const r = httpRequest(
        {
          host: "127.0.0.1",
          port: running.port,
          method: "GET",
          path: "//[::1",
        },
        (resp) => {
          resp.resume();
          resp.on("end", () => resolve(resp.statusCode ?? 0));
        },
      );
      r.on("error", reject);
      r.end();
    });
    assert.ok(
      rawMalformedStatus === 400 ||
        rawMalformedStatus === 401 ||
        rawMalformedStatus === 404,
    );

    const malformedHostRes = await fetch(`${running.baseUrl}/health`, {
      headers: { "x-lomi-public-host": "localhost:99999" },
    });
    assert.equal(malformedHostRes.status, 200);

    // W1: Public 404s must never leak internal upstream loopback URL/port
    for (const checkPath of [
      "/op/incoming-payments/does-not-exist",
      "/op/cus_notarealhandle999",
      "/op/cus_notarealhandle999/jwks.json",
    ]) {
      const notFoundRes = await fetch(`${running.baseUrl}${checkPath}`);
      const notFoundBody = await notFoundRes.text();
      assert.equal(notFoundRes.status, 404);
      assert.ok(
        !notFoundBody.includes("127.0.0.1") &&
          !notFoundBody.includes(String(cluster.nodeA.baseUrl)),
        `Internal upstream URL leaked in ${checkPath}: ${notFoundBody}`,
      );
    }

    // C2: Proxy boundary blocks dot-segment traversal AND blocks direct nodeA loopback port oracle (400, not 404)
    const token = await requestQuoteToken();
    const traversalRes = await fetch(`${running.baseUrl}/op/quotes`, {
      method: "POST",
      headers: {
        authorization: `GNAP ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        walletAddress: "https://interledger.lomi.africa/op/sost",
        receiver: "https://interledger.lomi.africa/op/../assets",
      }),
    });
    assert.equal(traversalRes.status, 400);

    const nodeAPortProbeRes = await fetch(`${running.baseUrl}/op/quotes`, {
      method: "POST",
      headers: {
        authorization: `GNAP ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        walletAddress: "https://interledger.lomi.africa/op/sost",
        receiver: `${cluster.nodeA.baseUrl}/incoming-payments/00000000-0000-0000-0000-000000000000`,
      }),
    });
    assert.equal(nodeAPortProbeRes.status, 400);

    // W3: Fractional minor-unit amounts and malformed walletAddress return 400 (not 500)
    const fullGrantRes = await fetch(`${running.baseUrl}/op`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        access_token: {
          access: [
            { type: "incoming-payment", actions: ["create"] },
            { type: "quote", actions: ["create"] },
          ],
        },
      }),
    });
    const fullToken =
      readStringField(
        readObjectField(
          parseJsonObject(await fullGrantRes.text()),
          "access_token",
        ) ?? {},
        "value",
      ) ?? "";

    const badAmountRes = await fetch(
      `${running.baseUrl}/op/incoming-payments`,
      {
        method: "POST",
        headers: {
          authorization: `GNAP ${fullToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          walletAddress: "https://interledger.lomi.africa/op/sost",
          incomingAmount: { value: "12.34", assetCode: "XOF", assetScale: 0 },
        }),
      },
    );
    assert.equal(badAmountRes.status, 400);

    const badWalletRes = await fetch(`${running.baseUrl}/op/quotes`, {
      method: "POST",
      headers: {
        authorization: `GNAP ${fullToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        walletAddress: "http://[::1",
        receiver:
          "https://interledger.lomi.africa/op/incoming-payments/00000000-0000-0000-0000-000000000000",
      }),
    });
    assert.equal(badWalletRes.status, 400);

    // W4: Seeded interactive grant without continuation token cannot be exchanged via /op/continue/:id
    cluster.nodeA.seedInteractiveGrant("seeded-no-cont-1", [
      { type: "outgoing-payment" },
    ]);
    await cluster.lomiIdp.acceptInteraction("seeded-no-cont-1");
    const contBypassRes = await fetch(
      `${running.baseUrl}/op/continue/seeded-no-cont-1`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      },
    );
    assert.equal(contBypassRes.status, 401);

    // W5: Empty JSON object {} from remote HTTPS endpoint is rejected as invalid incoming payment (502)
    const emptyJsonTwin = new RhyzaTwinNode({
      nodeName: "empty-json-twin",
      ilpAddress: "g.lomi.emptyjson",
      publicFetchImpl: async () =>
        new Response("{}", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    await emptyJsonTwin.start();
    try {
      const g = await fetch(`${emptyJsonTwin.baseUrl}/gnap`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          access_token: { access: [{ type: "quote", actions: ["create"] }] },
        }),
      });
      const tok =
        readStringField(
          readObjectField(parseJsonObject(await g.text()), "access_token") ??
            {},
          "value",
        ) ?? "";
      const emptyObjQuote = await fetch(
        `${emptyJsonTwin.baseUrl}/open-payments/quotes`,
        {
          method: "POST",
          headers: {
            authorization: `GNAP ${tok}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            walletAddress: `${emptyJsonTwin.baseUrl}/sost`,
            receiver: "https://public.partner.example/empty-object",
          }),
        },
      );
      assert.equal(emptyObjQuote.status, 502);
    } finally {
      await emptyJsonTwin.stop();
    }
  });
});
