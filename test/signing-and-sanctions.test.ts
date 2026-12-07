import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SanctionsScreener } from "../src/compliance/sanctions.js";
import {
  generateOpenPaymentsKeyPair,
  signAdminRequest,
  signOpenPaymentsHttpRequest,
  verifyAdminRequestSignature,
  verifyOpenPaymentsHttpRequest,
} from "../src/rhyza/signing.js";
import {
  parseRhyzaWebhookEnvelope,
  signWebhookPayload,
  verifyWebhookSignature,
} from "../src/webhooks/signature.js";

describe("Admin API HMAC-SHA256 & Open Payments RFC 9421 Ed25519 signatures", () => {
  it("signs and verifies canonical JSON Admin API requests and rejects tampering or replay", () => {
    const now = 1_795_000_000_000;
    const headers = signAdminRequest({
      secret: "top-secret-hmac",
      method: "POST",
      pathname: "/wallet-addresses",
      body: { publicName: "Djaouli", pathName: "djaouli", assetCode: "XOF" },
      timestampMs: now,
    });

    // Different key order in raw JSON still verifies due to canonicalization
    const reorderedBody = JSON.stringify({
      assetCode: "XOF",
      pathName: "djaouli",
      publicName: "Djaouli",
    });

    assert.equal(
      verifyAdminRequestSignature({
        secret: "top-secret-hmac",
        method: "POST",
        pathname: "/wallet-addresses",
        rawBody: reorderedBody,
        timestampHeader: headers["x-rhyza-timestamp"],
        signatureHeader: headers["x-rhyza-signature"],
        nowMs: now + 5_000,
      }),
      true,
    );

    // Tampered assetCode fails
    assert.equal(
      verifyAdminRequestSignature({
        secret: "top-secret-hmac",
        method: "POST",
        pathname: "/wallet-addresses",
        rawBody: JSON.stringify({
          assetCode: "USD",
          pathName: "djaouli",
          publicName: "Djaouli",
        }),
        timestampHeader: headers["x-rhyza-timestamp"],
        signatureHeader: headers["x-rhyza-signature"],
        nowMs: now + 5_000,
      }),
      false,
    );

    // Replay outside 5-minute window fails
    assert.equal(
      verifyAdminRequestSignature({
        secret: "top-secret-hmac",
        method: "POST",
        pathname: "/wallet-addresses",
        rawBody: reorderedBody,
        timestampHeader: headers["x-rhyza-timestamp"],
        signatureHeader: headers["x-rhyza-signature"],
        nowMs: now + 600_000,
      }),
      false,
    );
  });

  it("generates Ed25519 JWKs and verifies RFC 9421 HTTP Message Signatures", () => {
    const kp = generateOpenPaymentsKeyPair("lomi-client-key-1");
    assert.equal(kp.publicJwk.kty, "OKP");
    assert.equal(kp.publicJwk.crv, "Ed25519");
    assert.equal(kp.publicJwk.alg, "EdDSA");

    const bodyText = JSON.stringify({
      walletAddress: "https://ilp.lomi.africa/djaouli",
      incomingAmount: { value: "10000", assetCode: "XOF", assetScale: 0 },
    });

    const sig = signOpenPaymentsHttpRequest({
      method: "POST",
      targetUri: "https://peer.example/incoming-payments",
      bodyText,
      authorization: "GNAP tok_abc123",
      keyId: kp.keyId,
      privateKeyPem: kp.privateKeyPem,
      createdUnix: 1_795_000_000,
    });

    assert.equal(
      verifyOpenPaymentsHttpRequest({
        method: "POST",
        targetUri: "https://peer.example/incoming-payments",
        bodyText,
        authorization: "GNAP tok_abc123",
        contentDigestHeader: sig["content-digest"],
        signatureInputHeader: sig["signature-input"],
        signatureHeader: sig.signature,
        publicJwk: kp.publicJwk,
      }),
      true,
    );

    // Tampered body fails Content-Digest check
    assert.equal(
      verifyOpenPaymentsHttpRequest({
        method: "POST",
        targetUri: "https://peer.example/incoming-payments",
        bodyText: `${bodyText} `,
        authorization: "GNAP tok_abc123",
        contentDigestHeader: sig["content-digest"],
        signatureInputHeader: sig["signature-input"],
        signatureHeader: sig.signature,
        publicJwk: kp.publicJwk,
      }),
      false,
    );
  });

  it("verifies Rhyza webhook HMAC signatures and parses supported NotificationType envelopes", () => {
    const raw = JSON.stringify({
      id: "notif-001",
      type: "payment_intent.completed",
      data: { id: "intent-001" },
    });
    const header = signWebhookPayload(raw, "whsec_test", 1_795_000_100);

    assert.equal(
      verifyWebhookSignature({
        rawBody: raw,
        signatureHeader: header,
        secret: "whsec_test",
        allowUnsigned: false,
        nowSeconds: 1_795_000_120,
      }),
      true,
    );
    assert.equal(
      verifyWebhookSignature({
        rawBody: raw,
        signatureHeader: undefined,
        secret: "whsec_test",
        allowUnsigned: true,
        nowSeconds: 1_795_000_120,
      }),
      false,
    );

    const parsed = parseRhyzaWebhookEnvelope(raw);
    assert.equal(parsed.type, "payment_intent.completed");
    assert.throws(
      () =>
        parseRhyzaWebhookEnvelope(
          JSON.stringify({ id: "1", type: "unknown.event", data: {} }),
        ),
      /Unsupported Rhyza webhook notification type/,
    );
  });
});

describe("Sanctions & OFAC Watchlist Screener", () => {
  const screener = new SanctionsScreener();

  it("allows clean WAEMU and East African counterparties", () => {
    const res = screener.screen({
      counterpartyName: "Djaouli Entertainment SARL",
      counterpartyCountry: "CI",
      walletAddressUrl: "https://shujaapay.co.ke/amina",
      metadata: { note: "Concert ticket" },
    });
    assert.equal(res.decision, "allow");
  });

  it("blocks OFAC-sanctioned country codes and domain TLDs", () => {
    assert.equal(
      screener.screen({ counterpartyCountry: "KP" }).decision,
      "block",
    );
    assert.equal(
      screener.screen({ walletAddressUrl: "https://wallet.bank.ir/alice" })
        .decision,
      "block",
    );
  });

  it("blocks exact, substring, and >=60% fuzzy token-overlap SDN matches", () => {
    assert.equal(
      screener.screen({ counterpartyName: "Lazarus Group" }).decision,
      "block",
    );
    assert.equal(
      screener.screen({
        metadata: { payerName: "Payment via Garantex Exchange Desk" },
      }).decision,
      "block",
    );
    // 3 of 4 significant tokens in "korea kwangson banking corp" -> 75% >= 60%
    const fuzzy = screener.screen({
      counterpartyName: "Kwangson Banking Korea Ltd",
    });
    assert.equal(fuzzy.decision, "block");
    assert.ok(fuzzy.overlapScore >= 0.6);
  });
});
