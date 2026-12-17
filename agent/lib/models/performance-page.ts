import type { Performance } from "./performance.js";

const labels = {
  slack: "First Slack reply",
  send: "Slack send only",
  turn: "Full turns",
  model: "Model calls",
  tool: "Tool calls",
  satellite: "Satellite activity",
};

function duration(ms: number | null) {
  if (ms === null) return "—";
  if (ms < 1000) return `${ms} ms`;
  return ms < 60000 ? `${(ms / 1000).toFixed(1)} s` : `${(ms / 60000).toFixed(1)} min`;
}

function report(data: Performance) {
  const keys = (Object.keys(labels) as (keyof Performance)[]).filter((k) => data[k]?.total);
  if (!keys.length) return "<p>No activity recorded in the last 24 hours.</p>";
  const rows = keys.map((key) => {
    const s = data[key]!;
    return `<tr><th scope="row">${labels[key]}</th><td>${s.total}</td>
      <td class="${s.failed ? "failed" : ""}">${s.failed}</td><td>${s.other}</td>
      <td>${s.timed}</td><td>${duration(s.median)}</td><td>${duration(s.p95)}</td></tr>`;
  });
  return `<p>${
    data.slack?.timed
      ? `First useful Slack reply: <strong>${duration(data.slack.p95)}</strong> at the 95th percentile across ${data.slack.timed} timed ${data.slack.timed === 1 ? "turn" : "turns"}.`
      : "No timed Slack replies yet."
  }</p>
    <table><thead><tr><th scope="col">Operation</th><th>Total</th><th>Failed</th><th>Other</th><th>Timed</th><th>Median</th><th>p95</th></tr></thead>
    <tbody>${rows.join("")}</tbody></table>
    <footer>
      <p>First reply runs from turn start until Slack accepts readable text. Send time is part of that wait. Typing indicators and reasoning don’t count.</p>
      <p>Median and p95 use timed successes only. Other includes cancellations, rejected calls and turns with no observed reply. Satellite activity can overlap with tool calls.</p>
    </footer>`;
}

export function performancePage(data: Performance | null) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <title>b · Performance</title><style>
    :root{color-scheme:dark;background:#08090a;color:#f2f3f5;font:16px/1.5 system-ui;font-variant-numeric:tabular-nums}
    ::selection{background:#d6ff3f;color:#08090a}
    body{margin:0} main{max-width:56rem;margin:auto;padding:8vh 5vw}
    header{display:flex;align-items:baseline;justify-content:space-between;gap:8px;flex-wrap:wrap}
    h1{font-size:2rem;letter-spacing:-.03em;margin:0} strong,b{color:#d6ff3f}
    header span,footer,thead{font-size:.875rem;color:#acb0b8} p{max-width:70ch;text-wrap:pretty}
    table{border-collapse:collapse;width:100%;margin:2rem 0}
    th,td{text-align:right;padding:.8rem 0;white-space:nowrap;font-weight:400}
    th:first-child{text-align:left} tbody th{font-weight:600} tr{border-bottom:1px solid #313338}
    .failed{color:#ff998e;font-weight:600}
    @media(max-width:44rem){
      main{padding:2rem 4vw} h1{font-size:1.5rem} table{font-size:.875rem;margin:1.5rem 0}
      table,thead,tbody{display:block}
      tr{display:grid;grid-template-columns:repeat(4,1fr) 1.45fr 1.45fr;column-gap:3px}
      th:first-child{grid-column:1/-1;padding:.7rem 0 0} thead th:first-child{position:absolute;clip-path:inset(50%)}
      th,td{padding:.35rem 0 .75rem}
      thead{font-size:.75rem}
    }
    </style></head><body><main><header><h1><b>b</b> · Performance</h1><span>Last 24 hours</span></header>
    ${data ? report(data) : "<p>Performance data is unavailable. Reload to try again.</p>"}
    </main></body></html>`;
}
