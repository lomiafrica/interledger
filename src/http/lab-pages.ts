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
      title: "1. Payer",
      tag: "GNAP",
      copy: "",
      mark: "done",
      tone: "chain",
    },
    {
      title: "2. Rhyza",
      tag: "ILP v4",
      copy: "",
      mark: "done",
      tone: "chain",
    },
    {
      title: "3. Adapter",
      tag: hasSettled ? "verified" : "ready",
      copy: "",
      mark: "done",
      tone: "lomi",
    },
    {
      title: "4. XOF ledger",
      tag: hasSettled ? "credited" : "test",
      copy: "",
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
      const relHref = `${opPathPrefix}/${encodeURIComponent(b.pathName)}`;
      const pointer = `$${opParsed.host}${opPathPrefix}/${b.pathName}`;
      return `<li>
        <div class="step-head">
          <a href="${escapeHtml(relHref)}"><code>${escapeHtml(pointer)}</code></a>
          <span class="tag pass">${escapeHtml(b.assetCode)}</span>
        </div>
        <span class="step-copy"><code>${escapeHtml(b.collectCode)}</code> · <a href="${escapeHtml(relHref)}/jwks.json">jwks.json</a></span>
      </li>`;
    })
    .join("");

  return shell(
    "Interledger sandbox",
    "overview",
    `
    <h1>Interledger on lomi.</h1>
    <p class="lede">Open Payments and ILP sandbox (test XOF ledger).</p>

    ${stepsHtml(fourBoxSteps(settledCount > 0), "Payment path", "row")}

    <p class="kicker">Lab</p>
    <ul class="rows card">
      <li>
        <div class="step-head">
          <a href="/corridor">Corridor</a>
          <span class="tag">KES / XOF</span>
        </div>
      </li>
      <li>
        <div class="step-head">
          <a href="/ledger">Ledger</a>
          <span class="tag">${input.accounts.length} accounts · ${input.transactions.length} tx</span>
        </div>
      </li>
      <li>
        <div class="step-head">
          <a href="/reconcile">Reconcile</a>
          <span class="tag">3-way check</span>
        </div>
      </li>
      <li>
        <div class="step-head">
          <a href="/peering">Peering</a>
          <span class="tag">Self-serve</span>
        </div>
      </li>
    </ul>

    <p class="kicker">Endpoints</p>
    <ul class="rows card">
      ${discoveryRows}
      <li>
        <div class="step-head">
          <a href="/rates?base=XOF"><code>/rates?base=XOF</code></a>
          <span class="tag">FX</span>
        </div>
      </li>
      <li>
        <div class="step-head">
          <a href="/op/${encodeURIComponent(samplePath)}/jwks.json"><code>/op/${escapeHtml(samplePath)}/jwks.json</code></a>
          <span class="tag">JWKS</span>
        </div>
      </li>
      <li>
        <div class="step-head">
          <a href="/?format=json"><code>/?format=json</code></a>
          <span class="tag">${input.embeddedTwin ? "embedded" : "external"}</span>
        </div>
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
    ? `<details class="raw" open><summary>Run JSON</summary><pre>${escapeHtml(JSON.stringify(input.simulation, null, 2))}</pre></details>`
    : "";

  const steps: PageStep[] = [
    {
      title: "1. Resolve",
      tag: "Open Payments",
      copy: "/op/djaouli",
      mark: "done",
      tone: "chain",
    },
    {
      title: "2. Quote",
      tag: "CEIL debit",
      copy: "KES/XOF via /rates",
      mark: "done",
      tone: "chain",
    },
    {
      title: "3. Screen",
      tag: "Idempotent",
      copy: "HMAC + OFAC",
      mark: "done",
      tone: "lomi",
    },
    {
      title: "4. Hold",
      tag: "Two-phase",
      copy: "650,000 XOF Starter cap",
      mark: transactions.length > 0 ? "done" : "idle",
      tone: transactions.length > 0 ? "pass" : "mock",
    },
  ];

  return shell(
    "Corridor",
    "corridor",
    `
    ${bannerHtml}
    <h1>Corridor</h1>
    <p class="lede">KES &harr; XOF sandbox round-trip.</p>

    ${stepsHtml(steps, "Corridor sequence")}

    <p class="kicker">State</p>
    ${definitionsHtml([
      {
        key: "Address",
        value: `<a href="/op/djaouli"><code>${escapeHtml(input.publicOrigin)}/op/djaouli</code></a>`,
        html: true,
      },
      {
        key: "Djaouli balance",
        value: balanceText,
      },
      {
        key: "FX (1 XOF)",
        value: `${xofToKes} KES · ${xofToUsd} USD · ${xofToEur} EUR`,
      },
      {
        key: "Transactions",
        value: String(transactions.length),
      },
    ])}
    ${simRaw}

    <p class="kicker">Run simulation</p>
    <div class="card">
      <form method="post" action="/corridor/run">
        <label for="labKey">Lab key (<code>X-Lab-Key</code>)</label>
        <input id="labKey" name="labKey" type="password" autocomplete="off" placeholder="LAB_API_KEY" required>
        <button class="action" type="submit">Run round-trip (+10,000 XOF / 1,000 KES)</button>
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
        <span class="step-copy"><code>${escapeHtml(pointer)}</code> · <strong>${escapeHtml(formatMinor(acc.testBalanceMinor, acc.currencyCode))}</strong> · ${escapeHtml(acc.kycStatus)}</span>
      </li>`;
    })
    .join("");

  const txList =
    input.transactions.length === 0
      ? `<p class="note">No transactions yet. <a href="/corridor">Run corridor</a>.</p>`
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
              <span class="step-copy">${escapeHtml(dirLabel)} · <strong>${sign}${escapeHtml(formatMinor(tx.amountMinor, tx.currencyCode))}</strong> · ${escapeHtml(formatUtc(tx.createdAt))}</span>
            </li>`;
          })
          .join("")}</ul>`;

  return shell(
    "Ledger",
    "ledger",
    `
    <h1>Ledger</h1>

    <p class="kicker">Accounts</p>
    <ul class="rows card">${accountItems}</ul>

    <p class="kicker">Transactions</p>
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
          title: "Intent",
          tag: "Rhyza",
          copy: "",
          mark: "done",
          tone: "chain",
        },
        {
          title: "Screen",
          tag: tx.status === "held_sanctions" ? "blocked" : "clean",
          copy: tx.failureReason ?? "",
          mark: "done",
          tone: tx.status === "held_sanctions" ? "fail" : "lomi",
        },
        {
          title: "Ledger",
          tag: tx.status,
          copy:
            tx.status === "completed"
              ? formatMinor(tx.amountMinor, tx.currencyCode)
              : "Not credited",
          mark: tx.status === "completed" ? "done" : "skip",
          tone: txTone(tx.status),
        },
      ]
    : [
        {
          title: "Quote",
          tag: "CEIL",
          copy: formatMinor(tx.amountMinor, tx.currencyCode),
          mark: "done",
          tone: "lomi",
        },
        {
          title: "Hold",
          tag: tx.rhyzaPaymentId ? "approved" : "pending",
          copy: "",
          mark: "done",
          tone: "chain",
        },
        {
          title: "Settlement",
          tag: tx.status,
          copy: tx.failureReason ?? "",
          mark: tx.status === "completed" ? "done" : "skip",
          tone: txTone(tx.status),
        },
      ];

  return shell(
    `Transaction ${tx.transactionId.slice(0, 8)}`,
    "ledger",
    `
    <p class="kicker"><a href="/ledger">&larr; Ledger</a></p>
    <h1>${isIncoming ? "Incoming collect" : "Outgoing payment"}</h1>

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
      { key: "Reason", value: tx.failureReason ?? "" },
      { key: "Recorded at", value: formatUtc(tx.createdAt) },
    ])}

    <details class="raw">
      <summary>Raw JSON</summary>
      <pre>${escapeHtml(JSON.stringify(tx, null, 2))}</pre>
    </details>
    `,
  );
}

export function renderReconcileHtmlPage(report: ReconcileReport): string {
  const statusLine = report.healthy
    ? `<p class="status-ok">Latest three-way check is clean (0 discrepancies).</p>`
    : `<p class="status-bad">${report.discrepancies.length} discrepancy(ies).</p>`;

  const discrepancyBlock =
    report.discrepancies.length === 0
      ? ""
      : `<p class="kicker">Findings</p><ul class="rows card">${report.discrepancies
          .map(
            (d) =>
              `<li>${idHtml(d.referenceId)} <span class="tag fail">${escapeHtml(d.kind)}</span><span class="step-copy">${escapeHtml(d.detail)}</span></li>`,
          )
          .join("")}</ul>`;

  return shell(
    "Reconcile",
    "reconcile",
    `
    <h1>Reconcile</h1>
    ${statusLine}

    ${definitionsHtml([
      { key: "Checked", value: formatUtc(report.checkedAt) },
      { key: "Environment", value: report.environment },
      { key: "Accounts", value: String(report.accountsChecked) },
      { key: "Intents", value: String(report.completedIntentsChecked) },
      { key: "Payments", value: String(report.completedPaymentsChecked) },
      { key: "Active holds", value: String(report.activeHoldsCount) },
      { key: "Quarantined", value: String(report.quarantinedCount) },
    ])}

    ${discrepancyBlock}

    <details class="raw">
      <summary>Raw JSON</summary>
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
  const opParsed = new URL(opBase);
  const pointerBase = `$${opParsed.host}${opParsed.pathname.replace(/\/+$/, "")}`;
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

  const verifyCurl = `curl -s ${opBase}/sost
curl -s ${opBase}/sost/jwks.json

TOKEN=$(curl -s -X POST ${opBase} \\
  -H "Content-Type: application/json" \\
  -d '{"access_token":{"access":[{"type":"incoming-payment","actions":["create","read"]},{"type":"quote","actions":["create","read"]}]},"client":"https://peer.example/client"}' \\
  | sed -n 's/.*"value":"\\([^"]*\\)".*/\\1/p')

curl -s -X POST ${opBase}/incoming-payments \\
  -H "Content-Type: application/json" \\
  -H "Authorization: GNAP $TOKEN" \\
  -d '{"walletAddress":"${opBase}/sost","incomingAmount":{"value":"10000","assetCode":"XOF","assetScale":0}}'`;

  const registeredHtml = input.registeredPeer
    ? `
    <p class="kicker">Peer credentials</p>
    ${definitionsHtml([
      { key: "Peer ID", value: input.registeredPeer.peerId },
      {
        key: "Asset",
        value: `${input.registeredPeer.assetCode} (scale ${String(input.registeredPeer.assetScale)})`,
      },
      {
        key: "ILP address",
        value: input.registeredPeer.lomiStaticIlpAddress,
      },
      { key: "ILP endpoint", value: ilpUrl },
      {
        key: "Bearer token",
        value: `<code>${escapeHtml(input.registeredPeer.incomingAuthToken)}</code>`,
        html: true,
      },
      {
        key: "Test liquidity",
        value: `${input.registeredPeer.seededLiquidityMinor.toLocaleString("en-US")} minor`,
      },
    ])}`
    : "";

  return shell(
    "Peering",
    "peering",
    `
    ${bannerHtml}
    <h1>Peering</h1>
    <p class="lede">Sandbox node details for Rafiki and Rhyza.</p>

    <p class="kicker">Node</p>
    ${definitionsHtml([
      {
        key: "Open Payments",
        value: `<code>${escapeHtml(opBase)}</code>`,
        html: true,
      },
      {
        key: "ILP address",
        value: "<code>g.lomi</code>",
        html: true,
      },
      {
        key: "ILP endpoint",
        value: `<code>${escapeHtml(ilpUrl)}</code>`,
        html: true,
      },
      {
        key: "Assets",
        value: "XOF · USD · EUR · KES",
      },
      {
        key: "Address pool",
        value: `${INDEXED_ADDRESS_STATS.totalHandles.toLocaleString("en-US")} (${INDEXED_ADDRESS_STATS.organizations.toLocaleString("en-US")} orgs · ${INDEXED_ADDRESS_STATS.merchants.toLocaleString("en-US")} merchants · ${INDEXED_ADDRESS_STATS.customers.toLocaleString("en-US")} customers)`,
      },
      {
        key: "Samples",
        value: `<a href="${escapeHtml(opBase)}/sost"><code>${escapeHtml(pointerBase)}/sost</code></a> · <a href="${escapeHtml(opBase)}/yamale"><code>${escapeHtml(pointerBase)}/yamale</code></a>`,
        html: true,
      },
    ])}

    ${registeredHtml}

    <p class="kicker">Register peer</p>
    <div class="card">
      <form method="post" action="/peering/register">
        <label for="peerName">Name</label>
        <input id="peerName" name="peerName" type="text" placeholder="partner-staging" required>

        <label for="assetCode">Asset</label>
        <select id="assetCode" name="assetCode">
          <option value="KES">KES (scale 2)</option>
          <option value="USD" selected>USD (scale 2)</option>
          <option value="EUR">EUR (scale 2)</option>
          <option value="XOF">XOF (scale 0)</option>
        </select>

        <label for="ilpStaticAddress">Static ILP address</label>
        <input id="ilpStaticAddress" name="ilpStaticAddress" type="text" placeholder="g.partner.staging" required>

        <label for="outgoingEndpoint">ILP incoming URL</label>
        <input id="outgoingEndpoint" name="outgoingEndpoint" type="url" placeholder="https://ilp-staging.example.com" required>

        <label for="outgoingAuthToken">Outgoing Bearer token (optional)</label>
        <input id="outgoingAuthToken" name="outgoingAuthToken" type="text" placeholder="Auto-generated if blank">

        <button class="action" type="submit" style="margin-top:0.85rem">Generate token</button>
      </form>
    </div>

    <p class="kicker">Rafiki GraphQL</p>
    <pre>${escapeHtml(rafikiGraphql)}</pre>

    <p class="kicker">Rhyza REST</p>
    <pre>${escapeHtml(rhyzaCurl)}</pre>

    <p class="kicker">Verify</p>
    <pre>${escapeHtml(verifyCurl)}</pre>
    `,
  );
}
