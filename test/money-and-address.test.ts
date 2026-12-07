import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CFA_PER_EUR_PEG } from "../src/config.js";
import {
  assetScaleFor,
  computeCorridorQuote,
  majorToMinorUnits,
  toEquivalentXof,
  toRhyzaAmount,
} from "../src/money.js";
import {
  assertValidCollectPathName,
  buildWalletAddressUrl,
  encodeCollectQrPayload,
  extractPathNameFromAddress,
  normalizeCollectCodeToPathName,
  resolvePaymentPointerOrUrl,
  toPaymentPointer,
} from "../src/wallet-address.js";

describe("money invariants and FX ceil/floor rules", () => {
  it("uses zero decimals for XOF and two decimals for USD/EUR/KES", () => {
    assert.equal(assetScaleFor("XOF"), 0);
    assert.equal(assetScaleFor("USD"), 2);
    assert.equal(assetScaleFor("EUR"), 2);
    assert.equal(assetScaleFor("KES"), 2);
    assert.deepEqual(toRhyzaAmount(15_000, "XOF"), {
      value: "15000",
      assetCode: "XOF",
      assetScale: 0,
    });
    assert.equal(majorToMinorUnits(25.5, 2), 2550);
  });

  it("ceils sender debit when fixing destination receive amount so lomi. never loses at the peg", () => {
    // Merchant expects 10,000 XOF; EUR/XOF = 655.957 with 200 bps spread
    const quote = computeCorridorQuote({
      sourceAssetCode: "EUR",
      sourceAssetScale: 2,
      destinationAssetCode: "XOF",
      destinationAssetScale: 0,
      midMarketRateMajor: CFA_PER_EUR_PEG,
      spreadBps: 200,
      fixedReceiveMinor: 10_000,
    });

    // 10000 / (655.957 * 0.98) = 15.5560... EUR -> CEIL to 1556 EUR cents (15.56 EUR)
    assert.equal(quote.receiveAmountMinor, 10_000);
    assert.equal(quote.debitAmountMinor, 1556);
    const collectedEffectiveXof =
      (quote.debitAmountMinor / 100) * quote.effectiveRateMajor;
    assert.ok(
      collectedEffectiveXof >= quote.receiveAmountMinor,
      "Collected value must strictly cover credited XOF",
    );
  });

  it("floors receiver credit when fixing sender debit amount", () => {
    const quote = computeCorridorQuote({
      sourceAssetCode: "USD",
      sourceAssetScale: 2,
      destinationAssetCode: "XOF",
      destinationAssetScale: 0,
      midMarketRateMajor: 560,
      spreadBps: 200,
      fixedDebitMinor: 1033, // $10.33 * (560 * 0.98) = 5669.104 -> FLOOR to 5669 XOF
    });

    assert.equal(quote.debitAmountMinor, 1033);
    assert.equal(quote.receiveAmountMinor, 5669);
  });

  it("computes XOF equivalence with ceil for caps and floor for credits", () => {
    const ceilXof = toEquivalentXof({
      amountMinor: 1001, // 10.01 EUR * 655.957 = 6566.12957 -> 6567
      assetCode: "EUR",
      assetScale: 2,
      usdToXof: 560,
      rounding: "ceil",
    });
    const floorXof = toEquivalentXof({
      amountMinor: 1001,
      assetCode: "EUR",
      assetScale: 2,
      usdToXof: 560,
      rounding: "floor",
    });

    assert.equal(ceilXof, 6567);
    assert.equal(floorXof, 6566);
  });
});

describe("wallet address and collect code mapping", () => {
  it("normalizes collect codes into valid Rhyza bare pathNames and payment pointers", () => {
    const pathName = normalizeCollectCodeToPathName("  Djaouli.CI_01  ");
    assert.equal(pathName, "djaouli.ci_01");

    const url = buildWalletAddressUrl("https://ilp.lomi.africa/", pathName);
    assert.equal(url, "https://ilp.lomi.africa/djaouli.ci_01");
    assert.equal(toPaymentPointer(url), "$ilp.lomi.africa/djaouli.ci_01");
    assert.equal(
      resolvePaymentPointerOrUrl("$ilp.lomi.africa/djaouli.ci_01"),
      "https://ilp.lomi.africa/djaouli.ci_01",
    );
    assert.equal(extractPathNameFromAddress(url), "djaouli.ci_01");
  });

  it("rejects slashes, schemes, and PII email addresses in pathName", () => {
    assert.throws(
      () => assertValidCollectPathName("a/b"),
      /single path segment/,
    );
    assert.throws(
      () => assertValidCollectPathName("https://ilp.lomi.africa/a"),
      /single path segment/,
    );
    assert.throws(
      () => assertValidCollectPathName("owner@djaoulient.com"),
      /must not contain '@'/,
    );
    assert.throws(() => assertValidCollectPathName(""), /single path segment/);
  });

  it("encodes fixed-amount incoming payment URLs and falls back to wallet address URL for dynamic QR", () => {
    assert.equal(
      encodeCollectQrPayload({
        walletAddressUrl: "https://ilp.lomi.africa/djaouli",
      }),
      "https://ilp.lomi.africa/djaouli",
    );
    assert.equal(
      encodeCollectQrPayload({
        walletAddressUrl: "https://ilp.lomi.africa/djaouli",
        incomingPaymentUrl: "https://ilp.lomi.africa/incoming-payments/999",
      }),
      "https://ilp.lomi.africa/incoming-payments/999",
    );
  });
});
