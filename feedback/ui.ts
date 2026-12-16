// Server-rendered pages. Every value from a report goes through `esc`.
import { CONTACT, KINDS, PRODUCTS, STATUSES, copyText, score, stepList, type Bug, type Report } from "./reports.ts";

const SUBMIT_URL = "https://feedback-leaderboard.vercel.dev/submit";
const CHANNEL_URL = "https://hackclub.enterprise.slack.com/archives/C0BT7DDU420";

export const esc = (value: unknown) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const STATUS_HINT: Record<string, string> = {
  draft: "Filed by an agent. Read it, fix anything unclear, then mark it ready or reject it.",
  ready: "Approved. Copy it into the submit form or a Slack thread, then mark it submitted.",
  submitted: "Waiting for a Vercel engineer to verify it.",
  verified: "Vercel verified it: 1 point.",
  fixed: "Vercel landed a fix: 3 points in total.",
  rejected: "Not worth sending.",
  duplicate: "Someone reported it first, so it does not score.",
};

const CSS = `
:root{color-scheme:dark;--bg:#000;--fg:#ededed;--mute:#8f8f8f;--line:#1f1f1f;--card:#0a0a0a;--accent:#fff;--ok:#3fb950;--warn:#d29922}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.55 Geist,system-ui,sans-serif}
a{color:inherit}main{max-width:1040px;margin:0 auto;padding:32px 24px 80px}
header{display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid var(--line);padding:16px 24px}
header a{text-decoration:none;font-weight:600}header nav{display:flex;gap:16px;align-items:center;color:var(--mute);font-size:14px}
h1{font-size:44px;letter-spacing:-.04em;line-height:1.05;margin:24px 0 8px}h2{font-size:15px;color:var(--mute);font-weight:500;margin:32px 0 8px}
.mono,.tabs,.tag{font-family:"Geist Mono",ui-monospace,monospace}
.stats{display:grid;grid-template-columns:repeat(4,1fr);gap:1px;background:var(--line);border:1px solid var(--line);border-radius:12px;overflow:hidden;margin:24px 0}
.stats div{background:var(--card);padding:16px}.stats b{display:block;font-size:28px;letter-spacing:-.02em}.stats span{color:var(--mute);font-size:13px}
.tabs{display:flex;flex-wrap:wrap;gap:4px 20px;font-size:14px;margin:24px 0 8px}.tabs a{text-decoration:none;color:var(--mute);padding-bottom:6px}
.tabs a.on{color:var(--fg);border-bottom:2px solid var(--fg)}
table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:14px 8px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--mute);font-weight:400;font-size:13px}td a{text-decoration:none}td a:hover{text-decoration:underline}
.tag{font-size:12px;border:1px solid var(--line);border-radius:999px;padding:2px 8px;white-space:nowrap;color:var(--mute)}
.s-draft,.s-open{color:var(--warn);border-color:#4d3b12}.s-ready,.s-fixing{color:#58a6ff;border-color:#1f3a5f}.s-verified,.s-fixed{color:var(--ok);border-color:#1f4d2a}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:20px;margin:16px 0}
.hint{color:var(--mute);font-size:14px}.note{border-left:2px solid var(--warn);padding-left:12px}
dl{display:grid;grid-template-columns:140px 1fr;gap:10px 16px;margin:0}dt{color:var(--mute)}dd{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}
ol{margin:0;padding-left:20px}
label{display:block;font-size:13px;color:var(--mute);margin:14px 0 6px}
input,select,textarea{width:100%;background:#000;color:var(--fg);border:1px solid #333;border-radius:8px;padding:9px 11px;font:inherit}
textarea{min-height:88px;font-family:"Geist Mono",ui-monospace,monospace;font-size:13px}
.row{display:grid;grid-template-columns:1fr 1fr;gap:0 16px}
button,.btn{display:inline-block;background:var(--accent);color:#000;border:0;border-radius:999px;padding:9px 18px;font:inherit;font-weight:500;cursor:pointer;text-decoration:none}
.btn.ghost,button.ghost{background:transparent;color:var(--fg);border:1px solid #333}.actions{display:flex;gap:10px;flex-wrap:wrap;margin-top:16px}
pre{white-space:pre-wrap;background:#000;border:1px solid var(--line);border-radius:8px;padding:14px;font-size:13px;margin:0}
.errors{color:#ff7b72}
@media (max-width:700px){.stats{grid-template-columns:repeat(2,1fr)}.row{grid-template-columns:1fr}dl{grid-template-columns:1fr}dt{margin-top:8px}h1{font-size:34px}.hide-sm{display:none}}
`;

export function layout(title: string, body: string, user?: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Geist:wght@400;500;600&family=Geist+Mono&display=swap" rel="stylesheet">
<style>${CSS}</style></head><body>
<header><a href="/">▲ Vercel feedback</a><nav>${
    user
      ? `<a href="/new">New report</a><a href="/bugs">Bugs</a><span class="hide-sm">${esc(user)}</span><a href="/auth/signout">Sign out</a>`
      : ""
  }</nav></header><main>${body}</main></body></html>`;
}

export function listPage(all: Report[], filter: { status: string; product: string }) {
  const s = score(all);
  const shown = all.filter((r) => (!filter.status || r.status === filter.status) && (!filter.product || r.product === filter.product));
  const link = (status: string, product: string) => `/?${new URLSearchParams({ ...(status && { status }), ...(product && { product }) })}`;
  const tab = (label: string, active: boolean, href: string) => `<a class="${active ? "on" : ""}" href="${href}">${esc(label)}</a>`;
  const statusTabs = ["", ...STATUSES]
    .map((st) =>
      tab(`${st || "all"} (${all.filter((r) => !st || r.status === st).length})`, filter.status === st, link(st, filter.product)),
    )
    .join("");
  const productTabs = ["", ...PRODUCTS].map((p) => tab(p || "every product", filter.product === p, link(filter.status, p))).join("");
  const rows = shown
    .map(
      (
        r,
      ) => `<tr><td class="mono hint">#${r.id}</td><td><a href="/r/${r.id}">${esc(r.title)}</a><div class="hint">${esc(r.kind)} · from ${esc(r.source)} · ${esc(r.created_at.slice(0, 10))}</div></td>
<td><span class="tag">${esc(r.product)}</span></td><td><span class="tag s-${esc(r.status)}">${esc(r.status)}</span></td></tr>`,
    )
    .join("");
  return `<h1>Feedback<br>for Vercel</h1>
<p class="hint">Reports that b and Amp threads filed while working with Vercel's AI tools. Review each draft, then send the good ones to the
<a href="${SUBMIT_URL}">leaderboard</a>.</p>
<div class="stats"><div><b>${s.drafts}</b><span>drafts to review</span></div><div><b>${s.ready}</b><span>ready to send</span></div>
<div><b style="color:${s.waiting >= 5 ? "var(--warn)" : "inherit"}">${s.waiting}/5</b><span>waiting at Vercel</span></div><div><b>${s.points}</b><span>points earned</span></div></div>
${s.waiting >= 5 ? `<p class="note hint">Vercel only reviews 5 waiting reports per person at once. Hold new ones until some are verified.</p>` : ""}
<nav class="tabs">${statusTabs}</nav><nav class="tabs">${productTabs}</nav>
${rows ? `<table><thead><tr><th>#</th><th>Report</th><th>Product</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table>` : `<p class="hint">No reports here yet.</p>`}`;
}

function fieldsForm(r: Partial<Report>) {
  const select = (name: string, options: readonly string[], value = "") =>
    `<select name="${name}">${options.map((o) => `<option${o === value ? " selected" : ""}>${o}</option>`).join("")}</select>`;
  const area = (name: string, label: string, rows = 4) =>
    `<label for="${name}">${label}</label><textarea id="${name}" name="${name}" rows="${rows}">${esc(r[name as keyof Report])}</textarea>`;
  return `<div class="row"><div><label>Product</label>${select("product", PRODUCTS, r.product)}</div><div><label>Kind</label>${select("kind", KINDS, r.kind)}</div></div>
<label for="title">Title</label><input id="title" name="title" value="${esc(r.title)}">
${area("summary", "Summary: what is wrong and why it matters", 3)}${area("steps", "Steps to reproduce, one per line", 5)}
${area("expected", "Expected (or, for an idea, what you'd want)", 2)}${area("actual", "Actual (or, for an idea, what happens today)", 3)}
${area("environment", "Environment: versions, model IDs, OS, region", 2)}${area("evidence", "Evidence: error text, request or trace IDs, links", 4)}`;
}

export function reportPage(r: Report, errors: string[] = []) {
  const steps = stepList(r.steps);
  const idea = r.kind === "idea";
  const errorList = errors.length ? `<ul class="errors">${errors.map((e) => `<li>${esc(e)}</li>`).join("")}</ul>` : "";
  return `<p class="hint"><a href="/">← All reports</a></p>
<h1 style="font-size:32px">${esc(r.title)}</h1>
<p><span class="tag">${esc(r.product)}</span> <span class="tag">${esc(r.kind)}</span> <span class="tag s-${esc(r.status)}">${esc(r.status)}</span>
<span class="hint"> #${r.id} · from ${esc(r.source)}${r.source_ref ? ` (${linkify(r.source_ref)})` : ""} · ${esc(r.created_at.slice(0, 10))}</span></p>
<p class="hint">${esc(STATUS_HINT[r.status])}</p>
<div class="card"><p style="margin-top:0">${esc(r.summary)}</p><dl>
${steps.length ? `<dt>Steps</dt><dd><ol>${steps.map((s) => `<li>${esc(s)}</li>`).join("")}</ol></dd>` : ""}
<dt>${idea ? "What I'd want" : "Expected"}</dt><dd>${esc(r.expected)}</dd><dt>${idea ? "Today" : "Actual"}</dt><dd>${esc(r.actual)}</dd>
<dt>Environment</dt><dd>${esc(r.environment)}</dd>${r.evidence ? `<dt>Evidence</dt><dd>${linkify(r.evidence)}</dd>` : ""}</dl></div>

<h2>Send it to Vercel</h2>
<div class="card"><pre id="copy">${esc(copyText(r))}</pre><div class="actions">
<button type="button" onclick="navigator.clipboard.writeText(document.getElementById('copy').innerText).then(()=>{this.textContent='Copied'})">Copy report</button>
<a class="btn ghost" href="${SUBMIT_URL}" target="_blank" rel="noopener">Open submit form</a>
<a class="btn ghost" href="${CHANNEL_URL}" target="_blank" rel="noopener">Open Slack channel</a></div>
<p class="hint">In Slack, start a thread in #mitochondria-is-the-powerhouse-of-the-vercell and tag ${esc(CONTACT[r.product] ?? "@harpreet")}.</p></div>

<h2>Review</h2>
<form class="card" method="post" action="/r/${r.id}/review">
<div class="row"><div><label>Status</label><select name="status">${STATUSES.map((s) => `<option${s === r.status ? " selected" : ""}>${s}</option>`).join("")}</select></div>
<div><label>Leaderboard or Slack link</label><input name="vercel_url" value="${esc(r.vercel_url)}" placeholder="https://..."></div></div>
<label>Note to self</label><textarea name="review_note" rows="2">${esc(r.review_note)}</textarea>
<div class="actions"><button>Save review</button></div></form>

<h2>Edit report</h2>
<form class="card" method="post" action="/r/${r.id}">${errorList}${fieldsForm(r)}<div class="actions"><button>Save changes</button></div></form>`;
}

export function newPage(values: Partial<Report> = {}, errors: string[] = []) {
  const errorList = errors.length ? `<ul class="errors">${errors.map((e) => `<li>${esc(e)}</li>`).join("")}</ul>` : "";
  return `<p class="hint"><a href="/">← All reports</a></p><h1 style="font-size:32px">New report</h1>
<form class="card" method="post" action="/new">${errorList}${fieldsForm({ product: "fx", kind: "bug", ...values })}<div class="actions"><button>Save draft</button></div></form>`;
}

export function bugsPage(bugs: Bug[], values: Record<string, string> = {}, errors: string[] = []) {
  const area = (name: string, label: string, rows = 3) =>
    `<label for="${name}">${label}</label><textarea id="${name}" name="${name}" rows="${rows}">${esc(values[name])}</textarea>`;
  const errorList = errors.length ? `<ul class="errors">${errors.map((e) => `<li>${esc(e)}</li>`).join("")}</ul>` : "";
  const rows = bugs
    .map(
      (
        b,
      ) => `<details class="card" id="bug-${b.id}"><summary><b>#${b.id} ${esc(b.title)}</b> <span class="tag s-${esc(b.status)}">${esc(b.status)}</span>
<span class="hint"> from ${esc(b.source)} · ${esc(b.created_at.slice(0, 10))}</span></summary>
<p class="hint">${
        b.thread_url
          ? `Fixing in ${linkify(b.thread_url)}`
          : b.forward_error
            ? `Not sent to Amp yet (${esc(b.forward_error)}); retrying every 5 minutes.`
            : b.forwarded_at
              ? "Sent to Amp; a thread is starting."
              : "Sending to Amp…"
      }</p><dl><dt>What happened</dt><dd>${esc(b.summary)}</dd><dt>Steps</dt><dd>${esc(b.steps)}</dd>
<dt>Expected</dt><dd>${esc(b.expected)}</dd><dt>Actual</dt><dd>${esc(b.actual)}</dd>${b.evidence ? `<dt>Evidence</dt><dd>${linkify(b.evidence)}</dd>` : ""}</dl></details>`,
    )
    .join("");
  return `<p class="hint"><a href="/">← All reports</a></p><h1 style="font-size:32px">Inbox bugs</h1>
<p class="hint">Problems with this inbox, b's feedback tool, or the Amp skill. Each report starts an Amp thread that fixes it and asks you before shipping.</p>
<form class="card" method="post" action="/bugs">${errorList}<label for="title">Title</label><input id="title" name="title" value="${esc(values.title)}">
${area("summary", "What happened")}${area("steps", "Steps to see it, one per line")}${area("expected", "Expected", 2)}${area("actual", "Actual", 2)}
${area("evidence", "Evidence: error text, report numbers, links", 2)}<div class="actions"><button>Report bug</button></div></form>
${rows || `<p class="hint">No bugs reported.</p>`}`;
}

export function loginPage(message = "") {
  return `<h1>Vercel feedback</h1><p class="hint">Reports b and Amp threads filed about Vercel's AI tools, for raygen to review.</p>
${message ? `<p class="note hint">${esc(message)}</p>` : ""}<p><a class="btn" href="/auth/signin">Sign in with Amp</a></p>`;
}

// Finds links in the raw text, so quotes and trailing punctuation stay outside them, then escapes every piece.
function linkify(text: string) {
  return text
    .split(/(https?:\/\/[^\s<>"']*[^\s<>"'.,;:!?)\]])/)
    .map((part, i) => (i % 2 ? `<a href="${esc(part)}" target="_blank" rel="noopener">${esc(part)}</a>` : esc(part)))
    .join("");
}
