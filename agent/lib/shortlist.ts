import type { Shortlist } from "../tools/publish_shortlist.js";
import type { PageApp } from "./pages.js";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const domain = (url: string) => esc(new URL(url).hostname.replace(/^www\./, ""));
const heart = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21 3.6 12.7C-2 6.7 6 .1 12 6.6 18 .1 26 6.7 20.4 12.7Z"/></svg>`;
const arrow = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 19 19 5M6 5h13v13"/></svg>`;

export function shortlist({ title, brief, kind, market, items }: Shortlist): PageApp {
  const shopping = kind === "products";
  const date = new Date().toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
  const actions = items.map(({ brand, name, offers }, i) => ({
    id: `check-${i}`,
    request: shopping
      ? `Find a better deal for ${brand} ${name} in ${market}${offers[0].price ? ` than ${offers[0].price}` : ""}. Check the same variant and condition, shipping and stock. Include direct HTTPS links or say what you couldn't verify.`
      : `Check today's hours and availability for ${name}, ${brand}, ${market}. Include the local date and direct HTTPS sources. Don't book anything.`,
  }));
  const views = items.map((item, i) => {
    const name = esc(item.name);
    const save = `<button class="save" data-save="${i}" aria-label="Save ${name}" aria-pressed="false">${heart}</button>`;
    const sentiment = item.reviews.length ? item.sentiment : "Limited evidence";
    const verdict = `<span class="verdict" data-tone="${sentiment}">${sentiment}</span>`;
    const rated = item.reviews.find((r) => r.rating);
    const score = rated ? `<small>${esc(rated.rating)} · ${domain(rated.url)}</small>` : "";
    const photos = item.photos.map(
      (url, n) => `<img src="${esc(url)}" loading="lazy" alt="${name}, photo ${n + 1}" onerror="this.remove()">`,
    );
    const row = `<article><button class="pick">
      <span class="thumb">${photos[0] ?? ""}<span class="rank">${i + 1}</span></span>
      <span class="info"><small>${esc(item.brand)}</small><strong>${name}</strong>
      <b>${esc(item.offers[0].price) || (shopping ? "See price" : "View details")}</b>${verdict}${score}</span></button>${save}</article>`;
    const detail = `<section hidden>
      <header><button class="back"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m14 5-7 7 7 7"/></svg>Shortlist</button>${save}</header>
      <div class="gallery">${photos.join("")}</div>
      <small>${esc(item.brand)}</small><h1 tabindex="-1">${name}</h1><p>${esc(item.fit)}</p>
      <ul>${item.features.map((f) => `<li>${esc(f)}</li>`).join("")}</ul>
      ${item.offers.map((o) => `<button class="link" data-url="${esc(o.url)}"><span>${domain(o.url)}</span><b>${esc(o.price) || (shopping ? "See price" : "Visit")}</b>${arrow}</button>`).join("")}
      <button class="primary lookup" data-action="${actions[i].id}">${shopping ? "Find better deals" : "Check availability"}</button>
      <div role="status" class="answer"></div>
      <h2>Review summary</h2>${verdict} ${score}
      ${item.reviews.length ? `<p>${esc(item.summary)}</p>` : "<p>No review sources available.</p>"}
      <h3>Best for</h3><p>${esc(item.praise)}</p><h3>Watch for</h3><p>${esc(item.caveat)}</p>
      ${item.reviews.length ? `<details><summary>Review sources <span>${item.reviews.length}</span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></summary>${item.reviews.map((r) => `<div class="source"><p>${esc(r.finding)}</p><button class="link" data-url="${esc(r.url)}">${domain(r.url)} ${arrow}${r.rating ? `<b>${esc(r.rating)}</b>` : ""}</button></div>`).join("")}</details>` : ""}
      </section>`;
    return { row, detail };
  });
  return {
    type: "app",
    actions,
    preview: { description: brief, image: items[0].photos[0] },
    html: `<style>${styles}</style><main>
      <header><b><svg viewBox="0 0 24 18" aria-hidden="true"><path d="M0 10 6 1 12 10 18 1 24 10V17H0Z"/></svg> b</b>
      <button id="share">Share list ${arrow}</button></header>
      <h1>${esc(title)}</h1><p>${esc(brief)}</p><small>${esc(market)} · ${date}</small>
      <nav><button id="all" aria-pressed="true">All ${items.length}</button><button id="saved" aria-pressed="false">Saved</button>
      <select aria-label="Collection" hidden></select></nav>
      ${views.map((v) => v.row).join("")}<p id="empty" hidden>Tap a heart to add a pick to this collection.</p></main>
      ${views.map((v) => v.detail).join("")}
      <dialog aria-labelledby="save-title"><h2 id="save-title">Save to collection</h2><p id="item"></p><div id="folders"></div>
      <form><input aria-label="New collection" placeholder="New collection" maxlength="40" required><button type="button">Create</button></form>
      <small>Saved in this browser for this list.</small><button class="primary" id="done">Done</button></dialog>
      <div id="notice" role="status"></div><script>${script}</script>`,
  };
}

const styles = `
:root{--accent:#ffda91;--line:#303031;--mute:#bab8b4;accent-color:var(--accent);caret-color:var(--accent)}body{padding:8px 20px 40px;max-width:720px;margin:auto;overflow-wrap:anywhere}
::selection{background:#594424;color:white}button,summary,label{-webkit-tap-highlight-color:transparent}button:active,summary:active{opacity:.72}
[hidden]{display:none!important}button,input,select{color:inherit;border:0;min-height:44px;border-radius:10px;background:transparent;cursor:pointer;padding:0;font-weight:600}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}svg{width:20px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linejoin:round;stroke-linecap:round}
header,nav,.link,form,header b,#share,.back,summary{display:flex;align-items:center;gap:8px}header{justify-content:space-between;margin-bottom:8px}header b{font-size:22px}header b svg{width:26px;fill:var(--accent);stroke:none}
#share,.back,small{font-size:14px;color:var(--mute)}#share svg,.link svg{width:16px;flex:none}.back{margin-left:-6px;gap:4px}header .save{margin-right:-10px}
h1,h2,h3,p{margin:0}h1{font-size:clamp(34px,6vw,48px);line-height:1.04;letter-spacing:-.04em;text-wrap:balance}h2{font-size:23px;letter-spacing:-.025em;margin-bottom:10px}h3{font-size:16px;margin-top:18px}
p{margin:10px 0;color:#d1d4da;text-wrap:pretty}h3+p{margin-top:4px}nav{margin-top:18px;gap:18px}nav button{border-radius:0;border-bottom:2px solid transparent;color:var(--mute);white-space:nowrap}nav [aria-pressed=true]{color:var(--accent);border-color:currentColor}select{margin-left:auto;min-width:0;max-width:48%;font-size:14px}
article{display:flex;align-items:start;border-top:1px solid var(--line);padding:18px 0}.pick{flex:1;min-width:0;display:flex;align-items:center;gap:16px;text-align:left}
.thumb{position:relative;flex:none;width:clamp(98px,29vw,158px);aspect-ratio:1;background:#191a1c;border-radius:15px;overflow:hidden}.thumb img{width:100%;height:100%;object-fit:cover}.thumb:not(:has(img)){width:32px;background:none}
.rank{position:absolute;top:7px;left:7px;display:grid;place-items:center;width:25px;height:25px;background:#090a0cef;color:white;border-radius:50%;font-size:14px}.thumb:not(:has(img)) .rank{inset:0;background:#242629}article:first-of-type .rank{background:var(--accent);color:#08090a}
.info{display:grid;gap:4px;min-width:0}.info small{font-weight:450}.info strong{font-size:clamp(18px,3vw,24px);letter-spacing:-.025em;line-height:1.14}.info b{font-size:16px}.verdict{font-size:14px;color:#e4cb96;font-weight:550}.verdict[data-tone$=ositive]{color:#85e4ae}.verdict[data-tone=Negative]{color:#ff9999}
.save{display:grid;place-items:center;width:44px;color:var(--mute)}.save svg{width:23px}.save[aria-pressed=true] svg{color:var(--accent);fill:currentColor}
.gallery{display:flex;overflow-x:auto;scroll-snap-type:x mandatory;gap:8px;scrollbar-color:var(--mute) transparent;scrollbar-width:thin}.gallery:has(img){margin-bottom:18px}.gallery img{width:100%;flex:none;aspect-ratio:1.6;object-fit:cover;border-radius:16px;scroll-snap-align:start}.gallery:has(img+img) img{width:92%}
section h1{margin-top:4px;font-size:clamp(27px,7.5vw,40px);line-height:1.12}section p{margin:8px 0 0}section h2{margin:32px 0 8px;line-height:1.2}section h3{margin-top:20px}
ul{display:flex;flex-wrap:wrap;gap:6px;padding:0;margin:16px 0 20px;list-style:none}li{background:#1b1b1c;padding:5px 10px;font-size:14px;border-radius:8px}
.link,.primary{width:100%;padding:12px 0}.link{text-align:left;border-radius:0}.link b{margin-left:auto;text-align:right;font-variant-numeric:tabular-nums}section>.link{border-top:1px solid var(--line)}section>.link span{font-weight:450;color:var(--mute)}.primary{background:var(--accent);color:#211906;margin-top:12px}.primary:disabled{opacity:.65;cursor:wait}
.answer:not(:empty){margin-top:16px;white-space:pre-line}.answer button{color:var(--accent);text-decoration:underline;margin-right:8px}
details{border-block:1px solid var(--line);margin-top:24px}summary{padding:16px 0;cursor:pointer;font-weight:600;list-style:none}summary::-webkit-details-marker{display:none}summary span{font-size:14px;color:var(--mute);font-weight:400}summary svg{margin-left:auto;color:var(--mute)}details[open] summary svg{transform:rotate(180deg)}
.source{padding-bottom:8px}.source+.source{border-top:1px solid var(--line);padding-top:16px}.source p{margin:0;font-size:15px}.source .link{font-size:14px;font-weight:500;color:var(--accent);gap:4px;padding:8px 0}.source b{color:#f2f3f5}
dialog{background:#171718;color:inherit;border:1px solid var(--line);border-radius:20px;width:min(400px,92vw);padding:20px;max-height:88dvh}dialog::backdrop{background:#000b;backdrop-filter:blur(6px)}dialog label{display:flex;align-items:center;gap:12px;min-height:48px;cursor:pointer}#folders{border-block:1px solid var(--line);padding:4px 0}
input[type=checkbox]{appearance:none;min-height:20px;width:20px;height:20px;flex:none;margin:0;border:1.5px solid #898883;border-radius:6px;display:grid;place-items:center}input:checked{background:var(--accent);border-color:var(--accent)}input:checked:after{content:'';width:5px;height:10px;border:solid #211906;border-width:0 2px 2px 0;transform:translateY(-1px) rotate(45deg)}
form{margin:16px 0 8px}form input{min-width:0;flex:1;cursor:text;background:#101011;border:1px solid #39393a;padding:0 12px;font-weight:400}form input::placeholder{color:#aaa9a6}form button{color:var(--accent);background:#342d22;padding:0 14px;font-size:14px}dialog small{font-size:13px}
#item{display:flex;align-items:center;gap:12px;margin:16px 0}#item img{width:48px;height:48px;object-fit:cover;border-radius:10px}
#notice:not(:empty){position:fixed;bottom:16px;left:50%;transform:translateX(-50%);padding:12px 18px;background:#303236;border-radius:12px;width:max-content;max-width:90%}
@media(hover:hover){button:not(.primary):hover,summary:hover{color:var(--accent)}.primary:hover{background:#ffe6b6}form button:hover{background:#493b26}.source .link:hover{text-decoration:underline;text-underline-offset:3px}}
`;

const script = `
const $ = s => document.querySelector(s);
const rows = [...document.querySelectorAll('article')];
const screens = document.querySelectorAll('section');
const sheet = $('dialog'), filter = $('select');
let folders = [], current, position, timer;
function notify(message) {
  clearTimeout(timer);
  $('#notice').textContent = message;
  timer = setTimeout(() => $('#notice').textContent = '', 3500);
}
function refresh() {
  const saved = new Set(folders.flatMap(f => f.ids));
  const visible = folders[filter.value]?.ids ?? [...saved];
  $('#saved').textContent = 'Saved ' + saved.size;
  rows.forEach((row,i) => row.hidden = !filter.hidden && !visible.includes(i));
  $('#empty').hidden = rows.some(row => !row.hidden);
  document.querySelectorAll('[data-save]').forEach(btn => btn.setAttribute('aria-pressed',saved.has(+btn.dataset.save)));
}
function tab(saved) {
  filter.hidden = !saved;
  $('#all').setAttribute('aria-pressed',!saved);
  $('#saved').setAttribute('aria-pressed',saved);
  refresh();
}
$('#all').onclick = () => tab(false);
$('#saved').onclick = () => tab(true);
filter.onchange = refresh;
function collections() {
  const selected = filter.value;
  filter.replaceChildren(new Option('All saved',''));
  folders.forEach((folder,i) => filter.add(new Option(folder.name,i)));
  filter.value = selected;
  refresh();
}
function edit(i) {
  current = i;
  $('#item').textContent = screens[i].querySelector('h1').textContent;
  const photo = rows[i].querySelector('img');
  if (photo) $('#item').prepend(photo.cloneNode());
  $('#folders').replaceChildren();
  folders.forEach(folder => {
    const label = document.createElement('label'), check = document.createElement('input');
    check.type = 'checkbox';
    check.checked = folder.ids.includes(i);
    check.onchange = () => {
      folder.ids = check.checked ? [...folder.ids,i] : folder.ids.filter(id => id !== i);
      persist();
    };
    label.append(check,folder.name);
    $('#folders').append(label);
  });
  if (!sheet.open) sheet.showModal();
}
function persist() {
  collections();
  b.save(folders).catch(() => { $('#item').textContent = 'Could not save. Changes last only until reload.'; });
}
$('form button').onclick = () => {
  const input = $('form input'), name = input.value.trim();
  if (!name || folders.some(f => f.name.toLowerCase() === name.toLowerCase())) {
    input.setCustomValidity('Choose a new collection name.'); input.reportValidity(); return;
  }
  folders.push({name,ids:[current]});
  input.value = '';
  edit(current); persist();
};
$('form input').oninput = e => e.target.setCustomValidity('');
$('form input').onkeydown = e => {
  if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); $('form button').click(); }
};
$('#done').onclick = () => sheet.close();
sheet.onclose = () => { $('form').reset(); $('form input').setCustomValidity(''); };
document.querySelectorAll('[data-save]').forEach(btn => {
  btn.disabled = true;
  btn.onclick = () => edit(+btn.dataset.save);
});
b.load().catch(() => notify('Storage unavailable')).then(data => {
  folders = data || [{name:'Favorites',ids:[]}];
  collections();
  document.querySelectorAll('[data-save]').forEach(btn => btn.disabled = false);
});
rows.forEach((row,i) => {
  const pick = row.querySelector('.pick'), screen = screens[i];
  pick.onclick = () => {
    position = scrollY;
    $('main').hidden = true; screen.hidden = false;
    screen.querySelector('h1').focus({preventScroll:true}); scrollTo(0,0);
  };
  screen.querySelector('.back').onclick = () => {
    screen.hidden = true; $('main').hidden = false;
    (row.hidden ? $('#saved') : pick).focus({preventScroll:true}); scrollTo(0,position);
  };
});
function visit(url) { b.open(url).catch(e => { if (e.message !== 'Cancelled') notify(e.message); }); }
document.querySelectorAll('[data-url]').forEach(btn => btn.onclick = () => visit(btn.dataset.url));
$('#share').onclick = () => b.share().then(msg => { if (msg) notify(msg); }).catch(e => { if (e.message !== 'Cancelled') notify(e.message); });
document.querySelectorAll('.lookup').forEach(btn => btn.onclick = async () => {
  const out = btn.nextElementSibling, label = btn.textContent;
  btn.disabled = true; btn.textContent = 'Checking…';
  try {
    const text = await b.ask(btn.dataset.action);
    out.replaceChildren();
    for (const part of text.split(/(https:\\/\\/[^\\s<>"\\[\\]()]+)/g)) {
      if (!part.startsWith('https://') || !URL.canParse(part)) { out.append(part); continue; }
      const link = document.createElement('button');
      link.textContent = new URL(part).hostname;
      link.onclick = () => visit(part);
      out.append(link);
    }
  } catch (e) { if (e.message !== 'Cancelled') out.textContent = e.message; }
  finally { btn.disabled = false; btn.textContent = label; }
});
`;
