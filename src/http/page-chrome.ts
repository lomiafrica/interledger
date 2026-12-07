export type TagTone = "pass" | "fail" | "mock" | "lomi" | "chain";

export interface PageStep {
  title: string;
  tag: string;
  copy: string;
  mark: "done" | "idle" | "skip";
  tone?: TagTone;
}

export interface DefinitionRow {
  key: string;
  value: string;
  html?: boolean;
  tip?: string;
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function prefersHtmlHeader(
  acceptHeader: string | undefined,
  formatParam: string | null,
): boolean {
  if (formatParam === "json") return false;
  if (formatParam === "html") return true;
  return (acceptHeader ?? "").includes("text/html");
}

function chromeCss(): string {
  return `
    :root { color-scheme: light; --side: 1.1rem; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
      background: #f7f7f4;
      color: #121317;
      line-height: 1.5;
    }
    main { max-width: 40rem; margin: 0 auto; padding: 1.4rem var(--side) 2.5rem; }
    .nav {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      margin-bottom: 1.15rem;
      padding-bottom: 0.75rem;
      border-bottom: 1px solid #e6e6e1;
      font-size: 0.82rem;
    }
    .brand { font-weight: 700; text-decoration: none; letter-spacing: -0.02em; }
    .nav-links { display: flex; flex-wrap: wrap; gap: 0.9rem; }
    .nav-links a { color: #5c5e66; text-decoration: none; }
    .nav-links a:hover, .nav-links a.active { color: #121317; text-decoration: underline; }
    .kicker {
      font-size: 0.7rem;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      color: #6b6d73;
      margin: 1.1rem 0 0.32rem;
    }
    .kicker:first-child { margin-top: 0; }
    h1 { font-size: 1.28rem; letter-spacing: -0.02em; margin: 0 0 0.35rem; }
    p { margin: 0 0 0.7rem; }
    .lede { color: #5c5e66; font-size: 0.9rem; }
    .note { color: #5c5e66; font-size: 0.8rem; }
    code { font-size: 0.78rem; background: #ecece7; padding: 0.06rem 0.28rem; border-radius: 3px; }
    a { color: #121317; }
    dd a { color: #1d6fd6; }
    .card {
      padding: 0.85rem 1rem;
      background: #fff;
      border: 1px solid #e6e6e1;
      border-radius: 4px;
    }
    label { display: block; margin: 0.75rem 0 0.25rem; font-size: 0.8rem; color: #5c5e66; }
    label:first-child { margin-top: 0; }
    input, select {
      width: 100%;
      height: 2.5rem;
      padding: 0 0.7rem;
      border: 1px solid #d6d6d0;
      border-radius: 4px;
      background: #fff;
      color: #121317;
      font-size: 0.85rem;
    }
      background: #fff;
      font: inherit;
      color: inherit;
    }
    button.action {
      margin-top: 0.9rem;
      width: 100%;
      height: 2.75rem;
      border: 0;
      border-radius: 4px;
      background: #121317;
      color: #fff;
      font: inherit;
      font-weight: 600;
      cursor: pointer;
    }
    button.action:hover { background: #23252c; }
    .path { list-style: none; margin: 0; }
    .path li { padding: 0.5rem 0; border-top: 1px solid #ecece7; }
    .path li:first-child { border-top: 0; padding-top: 0; }
    .path li:last-child { padding-bottom: 0; }
    .path.row {
      display: flex;
      gap: 0;
      padding: 0;
    }
    .path.row li {
      flex: 1;
      min-width: 0;
      padding: 0.75rem 0.68rem;
      border-top: 0;
      border-left: 1px solid #ecece7;
    }
    .path.row li:first-child { border-left: 0; padding-top: 0.75rem; }
    .path.row li.done { background: #f3faf6; }
    .path.row .step-copy { display: none; }
    @media (max-width: 560px) {
      .path.row { flex-direction: column; }
      .path.row li { border-left: 0; border-top: 1px solid #ecece7; }
      .path.row li:first-child { border-top: 0; }
    }
    .step-head {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 0.6rem;
    }
    .step-title { font-size: 0.86rem; font-weight: 600; }
    .step-copy { display: block; margin-top: 0.1rem; color: #6b6d73; font-size: 0.78rem; }
    .path li.skip .step-title, .path li.skip .step-copy { color: #8a8c93; }
    .tag {
      flex: none;
      font-size: 0.65rem;
      letter-spacing: 0.04em;
      text-transform: uppercase;
      font-weight: 600;
      color: #6b6d73;
    }
    .tag.pass { color: #1f7a58; }
    .tag.fail { color: #c43818; }
    .tag.mock { color: #8a8c93; }
    .tag.lomi { color: #c45a12; }
    .tag.chain { color: #1d6fd6; }
    .status-ok { color: #1f7a58; font-weight: 600; }
    .status-bad { color: #c43818; font-weight: 600; }
    .status-wait { color: #c45a12; font-weight: 600; }
    dl { margin: 0; font-size: 0.86rem; }
    dl div {
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      gap: 1rem;
      padding: 0.34rem 0;
      border-top: 1px solid #ecece7;
    }
    dl div:first-child { border-top: 0; padding-top: 0; }
    dt { color: #6b6d73; display: flex; align-items: center; gap: 0.35rem; flex: none; }
    dd { margin: 0; text-align: right; word-break: break-all; }
    .tip {
      position: relative;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 0.95rem;
      height: 0.95rem;
      border: 1px solid #c9cac4;
      border-radius: 99px;
      background: #fff;
      color: #5c5e66;
      font: 700 0.62rem/1 ui-sans-serif, system-ui, sans-serif;
      cursor: help;
    }
    .tip-bubble {
      display: none;
      position: absolute;
      left: 0;
      top: calc(100% + 0.4rem);
      z-index: 2;
      width: 16.5rem;
      padding: 0.55rem 0.65rem;
      background: #121317;
      color: #f7f7f4;
      font-size: 0.75rem;
      font-weight: 400;
      line-height: 1.4;
      border-radius: 4px;
      text-align: left;
    }
    .tip:hover .tip-bubble, .tip:focus .tip-bubble { display: block; }
    pre {
      margin: 0;
      padding: 0.75rem;
      background: #fff;
      border: 1px solid #e6e6e1;
      border-radius: 4px;
      font-size: 0.72rem;
      line-height: 1.42;
      overflow: auto;
      color: #3d3f46;
    }
    details.raw { margin-top: 0.6rem; }
    details.raw summary { cursor: pointer; color: #6b6d73; font-size: 0.78rem; }
    .rows { list-style: none; margin: 0; }
    .rows li { padding: 0.6rem 0; border-top: 1px solid #ecece7; }
    .rows li:first-child { border-top: 0; padding-top: 0; }
    .rows li:last-child { padding-bottom: 0; }
    .trace-id {
      font-variant-numeric: tabular-nums;
      letter-spacing: 0.01em;
      color: #1d6fd6;
    }
    .banner {
      padding: 0.65rem 0.85rem;
      border-radius: 4px;
      font-size: 0.83rem;
      margin-bottom: 0.9rem;
    }
    .banner.ok { background: #f3faf6; border: 1px solid #cbe8d8; color: #175c41; }
    .banner.err { background: #fdf3f1; border: 1px solid #f1c8c0; color: #9e2a10; }
    footer {
      margin-top: 2rem;
      padding-top: 0.85rem;
      border-top: 1px solid #e6e6e1;
      color: #6b6d73;
      font-size: 0.76rem;
    }
  `;
}

export function idHtml(value: string): string {
  return `<span class="trace-id">${escapeHtml(value)}</span>`;
}

export function infoTip(label: string, text: string): string {
  return `<span class="tip" tabindex="0" role="note" aria-label="${escapeHtml(label)}">i<span class="tip-bubble">${escapeHtml(text)}</span></span>`;
}

export function stepsHtml(
  steps: ReadonlyArray<PageStep>,
  label: string,
  className = "",
): string {
  const items = steps
    .map((step) => {
      const tone = step.tone ? ` ${step.tone}` : "";
      return `<li class="${step.mark}"><div class="step-head"><span class="step-title">${escapeHtml(step.title)}</span><span class="tag${tone}">${escapeHtml(step.tag)}</span></div><span class="step-copy">${escapeHtml(step.copy)}</span></li>`;
    })
    .join("");
  const extra = className ? ` ${className}` : "";
  return `<ol class="path card${extra}" aria-label="${escapeHtml(label)}">${items}</ol>`;
}

export function definitionsHtml(rows: ReadonlyArray<DefinitionRow>): string {
  const list = rows
    .filter((row) => row.value !== "")
    .map((row) => {
      const tip = row.tip ? infoTip(row.key, row.tip) : "";
      const val = row.html ? row.value : escapeHtml(row.value);
      return `<div><dt>${escapeHtml(row.key)}${tip}</dt><dd>${val}</dd></div>`;
    })
    .join("");
  return `<dl class="card">${list}</dl>`;
}

export type ActiveTab =
  | "overview"
  | "peering"
  | "corridor"
  | "ledger"
  | "reconcile";

export function shell(title: string, active: ActiveTab, body: string): string {
  const linkClass = (tab: ActiveTab) =>
    active === tab ? ' class="active"' : "";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)} | lomi.</title>
  <style>${chromeCss()}</style>
</head>
<body>
  <main>
    <nav class="nav" aria-label="Lab navigation">
      <a class="brand" href="/">lomi. · interledger</a>
      <div class="nav-links">
        <a href="/"${linkClass("overview")}>Overview</a>
        <a href="/peering"${linkClass("peering")}>Peering</a>
        <a href="/corridor"${linkClass("corridor")}>Corridor</a>
        <a href="/ledger"${linkClass("ledger")}>Ledger</a>
        <a href="/reconcile"${linkClass("reconcile")}>Reconcile</a>
      </div>
    </nav>
    ${body}
    <footer>
      Sandbox environment only (<code>MONEY_ENVIRONMENT=test</code>, live balances locked off). Operated by lomi. (LOMI.AFRICA S.A.R.L.).
    </footer>
  </main>
</body>
</html>`;
}
