import type { LomiFxRatesService } from "../fx/rates-service.js";
import type { JsonObject } from "../json.js";
import { INDEXED_ADDRESS_STATS } from "../ledger/address-index.js";
import type { LomiLedgerStore } from "../ledger/store.js";
import type { SandboxPeerRegistrationResult } from "../testing/embedded-cluster.js";
import type {
  CorridorTransaction,
  MerchantAccountRecord,
  ReconcileReport,
  WalletAddressBinding,
} from "../types.js";
import {
  definitionsHtml,
  escapeHtml,
  idHtml,
  shell,
  stepsHtml,
  type PageStep,
  type TagTone,
} from "./page-chrome.js";

function formatXof(amount: number): string {
  return `${amount.toLocaleString("en-US")} XOF`;
}

function formatMinor(amountMinor: number, currency: string): string {
  if (currency === "XOF") return formatXof(amountMinor);
  return `${(amountMinor / 100).toFixed(2)} ${currency}`;
}

function formatUtc(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  const day = d.getUTCDate();
  const mon = months[d.getUTCMonth()] ?? "";
  const yr = d.getUTCFullYear();
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${day} ${mon} ${yr}, ${hh}:${mm} UTC`;
}

function txTone(status: CorridorTransaction["status"]): TagTone {
  if (status === "completed") return "pass";
  if (
    status === "failed" ||
    status === "held_sanctions" ||
    status === "cancelled"
  )
    return "fail";
  return "lomi";
}

function fourBoxSteps(hasSettled: boolean): PageStep[] {
  return [
    {
      title: "1. Payer institution",
      tag: "GNAP",
      copy: "The buyer authorizes at their own bank or wallet. No new checkout is needed on the merchant side.",
      mark: "done",
      tone: "chain",
    },
    {
      title: "2. Rhyza",
      tag: "ILP v4",
      copy: "Rhyza quotes across currencies, routes STREAM packets over ILP, and sends a signed REST webhook.",
      mark: "done",
      tone: "chain",
    },
    {
      title: "3. lomi. adapter",
      tag: hasSettled ? "verified" : "ready",
      copy: "Verifies HMAC, deduplicates the event id, runs OFAC screening, and posts a single movement.",
      mark: "done",
      tone: "lomi",
    },
    {
      title: "4. XOF balance",
      tag: hasSettled ? "credited" : "test",
      copy: "Lands in the merchant's existing test XOF balance beside Wave and card sales.",
      mark: hasSettled ? "done" : "idle",
      tone: hasSettled ? "pass" : "mock",
    },
  ];
}

export function renderOverviewPage(input: {
  publicOrigin: string;
  publicOpBase?: string;
  embeddedTwin: boolean;
  accounts: MerchantAccountRecord[];
  bindings: WalletAddressBinding[];
  transactions: CorridorTransaction[];
}): string {
  const settledCount = input.transactions.filter(
    (t) => t.status === "completed",
  ).length;
  const firstBinding = input.bindings[0];
  const samplePath = firstBinding ? firstBinding.pathName : "djaouli";
  const opBase = (input.publicOpBase ?? `${input.publicOrigin}/op`).replace(
    /\/+$/,
    "",
  );
  const opParsed = new URL(opBase);
  const opPathPrefix = opParsed.pathname.replace(/\/+$/, "");

  const discoveryRows = input.bindings
    .map((b) => {
      const opUrl = `${opBase}/${encodeURIComponent(b.pathName)}`;
      const relHref = `${opPathPrefix}/${encodeURIComponent(b.pathName)}`;
      const pointer = `$${opParsed.host}${opPathPrefix}/${b.pathName}`;
      return `<li>
        <div class="step-head">
          <a href="${escapeHtml(relHref)}"><code>${escapeHtml(pointer)}</code></a>
          <span class="tag pass">${escapeHtml(b.assetCode)}</span>
        </div>
        <span class="step-copy">Collect code <code>${escapeHtml(b.collectCode)}</code> resolves to <a href="${escapeHtml(opUrl)}">${escapeHtml(opUrl)}</a> and <a href="${escapeHtml(relHref)}/jwks.json"><code>jwks.json</code></a>.</span>
      </li>`;
    })
    .join("");

  return shell(
    "Interledger sandbox",
    "overview",
    `
    <p class="kicker">Sandbox lab</p>
    <h1>Interledger on lomi.</h1>
    <p class="lede">lomi. holds merchant balances in CFA francs (XOF) and pays merchants out on the rails they already use. This lab runs Rhyza and Open Payments beside that ledger so a merchant's existing collect code is also a payment address, and an incoming payment from a peered institution lands as one normal credit in XOF.</p>

    <p class="kicker">Four-part payment path</p>
    ${stepsHtml(fourBoxSteps(settledCount > 0), "Payment path", "row")}
    <p class="note" style="margin-top:0.5rem;">Rhyza sits beside the server ledger, never on the merchant's phone, and stores only the bare <code>pathName</code> without merchant PII.</p>

    <p class="kicker">Walkthroughs on this host</p>
    <ul class="rows card">
      <li>
        <a href="/corridor">Two-peer corridor (East Africa KES and WAEMU XOF)</a>
        <span class="step-copy">Walk through an incoming KES collect into XOF and a reverse XOF outgoing send with GNAP IdP approval, FX ceil/floor math, and duplicate webhook protection.</span>
      </li>
      <li>
        <a href="/ledger">Sandbox accounts and recorded movements</a>
        <span class="step-copy">${input.accounts.length} test merchant accounts and ${input.transactions.length} corridor transactions recorded in memory.</span>
      </li>
      <li>
        <a href="/reconcile">Three-way reconciliation</a>
        <span class="step-copy">Checks Rhyza Admin API payment intents and outgoing payments against ledger credits, debits, and active holds.</span>
      </li>
    </ul>

    <p class="kicker">Open Payments and Rhyza endpoints</p>
    <ul class="rows card">
      ${discoveryRows}
      <li>
        <a href="/rates?base=XOF">Rhyza FX pull rates (<code>/rates?base=XOF</code>)</a>
        <span class="step-copy">Proactive background exchange rates for XOF against EUR (655.957 CFA peg), USD, and KES.</span>
      </li>
      <li>
        <a href="/op/${encodeURIComponent(samplePath)}/jwks.json">Wallet Ed25519 keyset (<code>/op/${escapeHtml(samplePath)}/jwks.json</code>)</a>
        <span class="step-copy">Public OKP Ed25519 JWK set used to verify RFC 9421 HTTP Message Signatures on Open Payments requests.</span>
      </li>
      <li>
        <a href="/?format=json">Machine-readable status (<code>/?format=json</code>)</a>
        <span class="step-copy">Mode: <code>${input.embeddedTwin ? "embedded_rhyza_sandbox" : "external_rhyza"}</code>. Mutating routes require <code>X-Lab-Key</code>.</span>
      </li>
    </ul>
    `,
  );
}

export function renderCorridorPage(input: {
  publicOrigin: string;
  fxService: LomiFxRatesService;
  store: LomiLedgerStore;
  banner?: { kind: "ok" | "err"; text: string };
  simulation?: JsonObject;
}): string {
  const bannerHtml = input.banner
    ? `<div class="banner ${input.banner.kind}">${escapeHtml(input.banner.text)}</div>`
    : "";

  const kesRates = input.fxService.getPullRates("XOF");
  const xofToKes = kesRates?.rates.KES ?? 0.226625;
  const xofToEur = kesRates?.rates.EUR ?? 0.001494;
  const xofToUsd = kesRates?.rates.USD ?? 0.00175;

  const djaouli = input.store.getAccount("acc_sandbox_djaouli");
  const balanceText = djaouli
    ? formatXof(djaouli.testBalanceMinor)
    : "50,000 XOF";
  const transactions = input.store.listTransactions();

  const simRaw = input.simulation
    ? `<details class="raw" open><summary>Latest live corridor run JSON</summary><pre>${escapeHtml(JSON.stringify(input.simulation, null, 2))}</pre></details>`
    : "";

  const steps: PageStep[] = [
    {
      title: "1. Collect QR resolved",
      tag: "Open Payments",
      copy: `Buyer wallet resolves ${input.publicOrigin}/op/djaouli and reads the incoming payment resource in XOF.`,
      mark: "done",
      tone: "chain",
    },
    {
      title: "2. Cross-currency quote",
      tag: "CEIL debit",
      copy: "Node B quotes KES against XOF via /rates. Sender debit is rounded up so collected funds always cover the XOF credit.",
      mark: "done",
      tone: "chain",
    },
    {
      title: "3. Webhook & OFAC screen",
      tag: "Idempotent",
      copy: "Rhyza fires payment_intent.completed. Adapter verifies HMAC, screens payer metadata, and blocks duplicate replays.",
      mark: "done",
      tone: "lomi",
    },
    {
      title: "4. Reverse send & hold",
      tag: "Two-phase",
      copy: "On outgoing XOF sends, payment.created places an atomic hold and checks the 650,000 XOF Starter cap before approving.",
      mark: transactions.length > 0 ? "done" : "idle",
      tone: transactions.length > 0 ? "pass" : "mock",
    },
  ];

  return shell(
    "Corridor walkthrough",
    "corridor",
    `
    ${bannerHtml}
    <p class="kicker">East Africa (KES) and WAEMU (XOF)</p>
    <h1>Two-peer corridor</h1>
    <p class="lede">Node A runs beside the lomi. test ledger in XOF and peers over ILP with Node B in KES. Incoming sales credit the merchant's existing XOF balance once; outgoing supplier payments place a two-phase hold on <code>payment.created</code>, verify GNAP consent through the IdP service, and commit the debit only on <code>payment.completed</code>.</p>

    <p class="kicker">How a corridor round-trip runs</p>
    ${stepsHtml(steps, "Corridor sequence")}

    <p class="kicker">Current sandbox state</p>
    ${definitionsHtml([
      {
        key: "Merchant address",
        value: `<a href="/op/djaouli"><code>${escapeHtml(input.publicOrigin)}/op/djaouli</code></a>`,
        html: true,
        tip: "One collect code maps to one bare pathName on Rhyza. Organization and account UUIDs stay in lomi.'s database.",
      },
      {
        key: "Djaouli test balance",
        value: balanceText,
        tip: "Credits land in isolated sandbox test balances. Live merchant accounts stay untouched while ALLOW_LIVE_LEDGER is false.",
      },
      {
        key: "Active FX pull rates (1 XOF)",
        value: `${xofToKes} KES · ${xofToUsd} USD · ${xofToEur} EUR`,
        tip: "EUR uses the fixed 655.957 F CFA peg. Corridor conversions apply spread bps and ceil payer debits.",
      },
      {
        key: "Recorded sandbox hops",
        value: `${transactions.length} transactions`,
      },
    ])}
    ${simRaw}

    <p class="kicker">Run a live sandbox round-trip</p>
    <div class="card">
      <p class="note">Executes a real two-node round-trip inside this lab (+10,000 XOF incoming collect from a Nairobi KES buyer, then a 1,000.00 KES outgoing supplier payment with IdP approval, followed by three-way reconciliation). Requires the operator lab key so public visits cannot mutate state.</p>
      <form method="post" action="/corridor/run">
        <label for="labKey">Operator lab key (<code>X-Lab-Key</code>)</label>
        <input id="labKey" name="labKey" type="password" autocomplete="off" placeholder="Enter LAB_API_KEY to trigger a new corridor hop" required>
        <button class="action" type="submit">Run KES &lt;-&gt; XOF corridor round-trip</button>
      </form>
    </div>
    `,
  );
}

export function renderLedgerPage(input: {
  publicOrigin: string;
  accounts: MerchantAccountRecord[];
  bindings: WalletAddressBinding[];
  transactions: CorridorTransaction[];
}): string {
  const bindingByAcc = new Map<string, WalletAddressBinding>();
  for (const b of input.bindings) bindingByAcc.set(b.accountId, b);

  const accountItems = input.accounts
    .map((acc) => {
      const b = bindingByAcc.get(acc.accountId);
      const pointer = b
        ? `$${new URL(input.publicOrigin).host}/op/${b.pathName}`
        : acc.collectCode;
      return `<li>
        <div class="step-head">
          <span class="step-title">${escapeHtml(acc.organizationName)}</span>
          <span class="tag ${acc.status === "active" ? "pass" : "fail"}">${escapeHtml(acc.status)}</span>
        </div>
        <span class="step-copy">Pointer <code>${escapeHtml(pointer)}</code> · Test balance: <strong>${escapeHtml(formatMinor(acc.testBalanceMinor, acc.currencyCode))}</strong> · KYC: <code>${escapeHtml(acc.kycStatus)}</code></span>
      </li>`;
    })
    .join("");

  const txList =
    input.transactions.length === 0
      ? `<p class="note">No corridor transactions yet. Run one from <a href="/corridor">/corridor</a> or <code>POST /sandbox/simulate-corridor</code>.</p>`
      : `<ul class="rows card">${input.transactions
          .slice()
          .reverse()
          .map((tx) => {
            const dirLabel =
              tx.kind === "incoming_collect" ? "Collect in" : "Send out";
            const sign = tx.kind === "incoming_collect" ? "+" : "-";
            return `<li>
              <div class="step-head">
                <a href="/ledger/${encodeURIComponent(tx.transactionId)}">${idHtml(tx.transactionId)}</a>
                <span class="tag ${txTone(tx.status)}">${escapeHtml(tx.status)}</span>
              </div>
              <span class="step-copy">${escapeHtml(dirLabel)} · <strong>${sign}${escapeHtml(formatMinor(tx.amountMinor, tx.currencyCode))}</strong> · Intent ${escapeHtml(tx.rhyzaPaymentIntentId)} · ${escapeHtml(formatUtc(tx.createdAt))}</span>
            </li>`;
          })
          .join("")}</ul>`;

  return shell(
    "Sandbox ledger",
    "ledger",
    `
    <p class="kicker">Merchant test balances</p>
    <h1>Ledger &amp; addresses</h1>
    <p class="lede">Each merchant organization keeps one balance per currency. Open Payments adds an address on the existing collect code without creating a second wallet.</p>

    <p class="kicker">Provisioned sandbox accounts</p>
    <ul class="rows card">${accountItems}</ul>

    <p class="kicker">Recorded corridor transactions</p>
    ${txList}
    `,
  );
}

export function renderTransactionDetailPage(input: {
  tx: CorridorTransaction;
}): string {
  const { tx } = input;
  const isIncoming = tx.kind === "incoming_collect";
  const steps: PageStep[] = isIncoming
    ? [
        {
          title: "Intent created",
          tag: "Rhyza",
          copy: `Payment intent ${tx.rhyzaPaymentIntentId} registered on ${tx.walletAddressUrl}.`,
          mark: "done",
          tone: "chain",
        },
        {
          title: "Webhook screened",
          tag: tx.status === "held_sanctions" ? "blocked" : "clean",
          copy:
            tx.status === "held_sanctions"
              ? `Quarantined before crediting: ${tx.failureReason ?? "watchlist match"}.`
              : "HMAC verified, event deduplicated, and OFAC screening passed.",
          mark: "done",
          tone: tx.status === "held_sanctions" ? "fail" : "lomi",
        },
        {
          title: "Test balance movement",
          tag: tx.status,
          copy:
            tx.status === "completed"
              ? `Credited ${formatMinor(tx.amountMinor, tx.currencyCode)} once to account ${tx.accountId}.`
              : "No credit posted to merchant balance.",
          mark: tx.status === "completed" ? "done" : "skip",
          tone: txTone(tx.status),
        },
      ]
    : [
        {
          title: "Quote & Starter cap",
          tag: "CEIL",
          copy: `Quoted ${formatMinor(tx.amountMinor, tx.currencyCode)} against ${tx.counterpartyAddress ?? "remote peer"}.`,
          mark: "done",
          tone: "lomi",
        },
        {
          title: "Two-phase hold",
          tag: tx.rhyzaPaymentId ? "approved" : "pending",
          copy: `Held funds on payment.created (${tx.rhyzaPaymentId ?? "pending"}) and signaled Rhyza Admin API.`,
          mark: "done",
          tone: "chain",
        },
        {
          title: "Settlement outcome",
          tag: tx.status,
          copy:
            tx.status === "completed"
              ? "Committed held XOF debit after receiving payment.completed."
              : `Hold released or cancelled: ${tx.failureReason ?? tx.status}.`,
          mark: tx.status === "completed" ? "done" : "skip",
          tone: txTone(tx.status),
        },
      ];

  return shell(
    `Transaction ${tx.transactionId.slice(0, 8)}`,
    "ledger",
    `
    <p class="kicker"><a href="/ledger">&larr; Back to ledger</a></p>
    <h1>${isIncoming ? "Incoming collect" : "Outgoing payment"}</h1>
    <p class="lede">Transaction ${idHtml(tx.transactionId)} (${escapeHtml(tx.status)}).</p>

    <p class="kicker">Lifecycle</p>
    ${stepsHtml(steps, "Transaction lifecycle")}

    <p class="kicker">Details</p>
    ${definitionsHtml([
      { key: "Transaction ID", value: idHtml(tx.transactionId), html: true },
      { key: "Organization", value: tx.organizationId },
      { key: "Account", value: tx.accountId },
      { key: "Environment", value: tx.environment },
      { key: "Amount", value: formatMinor(tx.amountMinor, tx.currencyCode) },
      { key: "Equivalent XOF", value: formatXof(tx.equivalentXof) },
      {
        key: "Rhyza Payment Intent",
        value: idHtml(tx.rhyzaPaymentIntentId),
        html: true,
      },
      {
        key: "Rhyza Payment ID",
        value: tx.rhyzaPaymentId ? idHtml(tx.rhyzaPaymentId) : "",
        html: Boolean(tx.rhyzaPaymentId),
      },
      { key: "Wallet address", value: tx.walletAddressUrl },
      { key: "Counterparty", value: tx.counterpartyAddress ?? "" },
      { key: "Note / reason", value: tx.failureReason ?? "" },
      { key: "Recorded at", value: formatUtc(tx.createdAt) },
    ])}

    <details class="raw">
      <summary>Raw transaction record</summary>
      <pre>${escapeHtml(JSON.stringify(tx, null, 2))}</pre>
    </details>
    `,
  );
}

export function renderReconcileHtmlPage(report: ReconcileReport): string {
  const statusLine = report.healthy
    ? `<p class="status-ok">Latest three-way check is clean (0 discrepancies).</p>`
    : `<p class="status-bad">${report.discrepancies.length} discrepancy(ies) detected.</p>`;

  const discrepancyBlock =
    report.discrepancies.length === 0
      ? `<p class="note">Every completed Rhyza payment intent has a matching ledger credit (or recorded sanctions hold), every completed outgoing payment has a committed debit, and account balances match <code>opening + credits - debits</code>.</p>`
      : `<ul class="rows card">${report.discrepancies
          .map(
            (d) =>
              `<li>${idHtml(d.referenceId)} <span class="tag fail">${escapeHtml(d.kind)}</span><span class="step-copy">${escapeHtml(d.detail)}</span></li>`,
          )
          .join("")}</ul>`;

  return shell(
    "Three-way reconcile",
    "reconcile",
    `
    <p class="kicker">Operational integrity</p>
    <h1>Three-way reconciliation</h1>
    <p class="lede">Compares Rhyza's Admin API state against the adapter's webhook journal and merchant test balances.</p>

    ${statusLine}
    ${definitionsHtml([
      { key: "Checked at", value: formatUtc(report.checkedAt) },
      { key: "Environment", value: report.environment },
      { key: "Accounts verified", value: String(report.accountsChecked) },
      {
        key: "Completed Rhyza intents",
        value: String(report.completedIntentsChecked),
      },
      {
        key: "Completed Rhyza payments",
        value: String(report.completedPaymentsChecked),
      },
      { key: "Active holds in flight", value: String(report.activeHoldsCount) },
      {
        key: "Sanctions quarantines",
        value: String(report.quarantinedCount),
        tip: "Incoming payments flagged by OFAC or watchlist screening are held off-ledger and never credited to the merchant balance.",
      },
    ])}

    <p class="kicker">Audit findings</p>
    ${discrepancyBlock}

    <details class="raw">
      <summary>Raw reconcile report JSON</summary>
      <pre>${escapeHtml(JSON.stringify(report, null, 2))}</pre>
    </details>
    `,
  );
}

export function renderPeeringPage(input: {
  publicOpBase: string;
  banner?: { kind: "ok" | "err"; text: string };
  registeredPeer?: SandboxPeerRegistrationResult & {
    theirOutgoingEndpoint: string;
    theirStaticIlpAddress: string;
    theirIncomingToken: string;
  };
}): string {
  const opBase = input.publicOpBase.replace(/\/+$/, "");
  const ilpUrl = `${opBase}/ilp`;
  const bannerHtml = input.banner
    ? `<div class="banner ${input.banner.kind}">${escapeHtml(input.banner.text)}</div>`
    : "";

  const activeToken =
    input.registeredPeer?.incomingAuthToken ?? "<YOUR_LOMI_PEER_TOKEN>";
  const activeAsset = input.registeredPeer?.assetCode ?? "USD";
  const activeScale = input.registeredPeer?.assetScale ?? 2;

  const rafikiGraphql = `mutation CreateLomiSandboxPeer {
  createPeer(input: {
    name: "lomi. WAEMU Sandbox"
    staticIlpAddress: "g.lomi"
    assetId: "<YOUR_${activeAsset}_ASSET_UUID>"
    http: {
      incoming: { authTokens: ["${input.registeredPeer?.theirIncomingToken ?? "<TOKEN_LOMI_SENDS_YOU>"}"] }
      outgoing: {
        endpoint: "${ilpUrl}"
        authToken: "${activeToken}"
      }
    }
  }) {
    code
    success
    message
    peer { id staticIlpAddress }
  }
}`;

  const rhyzaCurl = `curl -X POST http://localhost:3001/peers \\
  -H "Content-Type: application/json" \\
  -d '{
    "id": "peer-lomi-waemu",
    "name": "lomi. WAEMU Sandbox",
    "assetCode": "${activeAsset}",
    "assetScale": ${String(activeScale)},
    "ilpStaticAddress": "g.lomi",
    "http": {
      "incoming": { "authToken": "${input.registeredPeer?.theirIncomingToken ?? "<TOKEN_LOMI_SENDS_YOU>"}" },
      "outgoing": {
        "endpoint": "${ilpUrl}",
        "authToken": "${activeToken}"
      }
    }
  }'`;

  const verifyCurl = `# 1. Resolve a live lomi. Open Payments address & Ed25519 JWKS
curl -s ${opBase}/sost
curl -s ${opBase}/sost/jwks.json

# 2. Request a non-interactive GNAP grant
TOKEN=$(curl -s -X POST ${opBase}/ \\
  -H "Content-Type: application/json" \\
  -d '{"access_token":{"access":[{"type":"incoming-payment","actions":["create","read"]},{"type":"quote","actions":["create","read"]}]},"client":"https://peer.example/client"}' \\
  | sed -n 's/.*"value":"\\([^"]*\\)".*/\\1/p')

# 3. Create an Open Payments incoming-payment (returns ILP STREAM address + sharedSecret)
curl -s -X POST ${opBase}/incoming-payments \\
  -H "Content-Type: application/json" \\
  -H "Authorization: GNAP $TOKEN" \\
  -d '{"walletAddress":"${opBase}/sost","incomingAmount":{"value":"10000","assetCode":"XOF","assetScale":0}}'`;

  const registeredHtml = input.registeredPeer
    ? `
    <p class="kicker">Issued sandbox peer credentials</p>
    ${definitionsHtml([
      { key: "Peer ID on lomi.", value: input.registeredPeer.peerId },
      {
        key: "Settlement asset",
        value: `${input.registeredPeer.assetCode} (scale ${String(input.registeredPeer.assetScale)})`,
      },
      {
        key: "lomi. static ILP address",
        value: input.registeredPeer.lomiStaticIlpAddress,
      },
      { key: "lomi. ILP HTTP endpoint", value: ilpUrl },
      {
        key: "Outgoing Bearer token (send to lomi.)",
        value: `<code>${escapeHtml(input.registeredPeer.incomingAuthToken)}</code>`,
        html: true,
      },
      {
        key: "Seeded test liquidity",
        value: `${input.registeredPeer.seededLiquidityMinor.toLocaleString("en-US")} minor units`,
      },
    ])}`
    : "";

  return shell(
    "Self-serve peering",
    "peering",
    `
    ${bannerHtml}
    <p class="kicker">Rafiki &amp; Rhyza compatible</p>
    <h1>Self-serve sandbox peering</h1>
    <p class="lede">Connect any Rafiki or Rhyza staging node to <code>${escapeHtml(opBase)}</code> in under two minutes. No calls, setup fees, or manual ticket queue needed for sandbox testing.</p>

    <p class="kicker">Node parameters &amp; address coverage</p>
    ${definitionsHtml([
      {
        key: "Open Payments Auth & Resource base",
        value: `<code>${escapeHtml(opBase)}</code>`,
        html: true,
      },
      {
        key: "Static ILP address",
        value: "<code>g.lomi</code>",
        html: true,
      },
      {
        key: "ILP-over-HTTP packet endpoint",
        value: `<code>${escapeHtml(ilpUrl)}</code>`,
        html: true,
        tip: "Accepts binary OER ILP v4 Prepare (0x0c) packets with W3C/Interledger STREAM HMAC fulfillment, CCP peer.config probes, and JSON test packets.",
      },
      {
        key: "Supported bilateral assets",
        value: "XOF (scale 0) · USD (scale 2) · EUR (scale 2) · KES (scale 2)",
      },
      {
        key: "Indexed zero-PII address pool",
        value: `${INDEXED_ADDRESS_STATS.totalHandles.toLocaleString("en-US")} handles (${INDEXED_ADDRESS_STATS.organizations.toLocaleString("en-US")} orgs · ${INDEXED_ADDRESS_STATS.merchants.toLocaleString("en-US")} merchants · ${INDEXED_ADDRESS_STATS.customers.toLocaleString("en-US")} customers)`,
        tip: "Verified via salted 64-bit SHA-256 prefix index so real org_..., merch_..., slug, and cus_... handles resolve in their native currency with zero PII exposed.",
      },
      {
        key: "Named pilot addresses",
        value: `<a href="${escapeHtml(opBase)}/sost"><code>$open.lomi.africa/sost</code></a> · <a href="${escapeHtml(opBase)}/yamale"><code>$open.lomi.africa/yamale</code></a>`,
        html: true,
      },
    ])}

    ${registeredHtml}

    <p class="kicker">1. Generate instant sandbox peer credentials</p>
    <div class="card">
      <p class="note">Registers your staging node on lomi.'s sandbox cluster (<code>MONEY_ENVIRONMENT=test</code>), pre-funds test liquidity, and fills your token into the Rafiki and Rhyza snippets below. Also callable via JSON <code>POST /peers/register</code>.</p>
      <form method="post" action="/peering/register">
        <label for="peerName">Your institution / node name</label>
        <input id="peerName" name="peerName" type="text" placeholder="e.g. shujaapay-staging or paysys-sandbox" required>

        <label for="assetCode">Bilateral settlement asset</label>
        <select id="assetCode" name="assetCode">
          <option value="KES">KES (scale 2)</option>
          <option value="USD" selected>USD (scale 2)</option>
          <option value="EUR">EUR (scale 2)</option>
          <option value="XOF">XOF (scale 0)</option>
        </select>

        <label for="ilpStaticAddress">Your static ILP address</label>
        <input id="ilpStaticAddress" name="ilpStaticAddress" type="text" placeholder="e.g. g.partner.staging" required>

        <label for="outgoingEndpoint">Your ILP-over-HTTP incoming URL (for reverse hops from lomi.)</label>
        <input id="outgoingEndpoint" name="outgoingEndpoint" type="url" placeholder="https://ilp-staging.example.com" required>

        <label for="outgoingAuthToken">Bearer token lomi. should send to your endpoint (optional)</label>
        <input id="outgoingAuthToken" name="outgoingAuthToken" type="text" placeholder="Leave blank to auto-generate">

        <button class="action" type="submit" style="margin-top:0.85rem">Generate sandbox peer token</button>
      </form>
    </div>

    <p class="kicker">2A. Paste into Rafiki Admin GraphQL</p>
    <pre>${escapeHtml(rafikiGraphql)}</pre>

    <p class="kicker">2B. Or paste into Rhyza Admin REST API</p>
    <pre>${escapeHtml(rhyzaCurl)}</pre>

    <p class="kicker">3. Verify Open Payments discovery &amp; GNAP in 10 seconds</p>
    <pre>${escapeHtml(verifyCurl)}</pre>
    `,
  );
}

