// Browser adapter. Detail versions change independently of the form revision so a
// spoken explanation never replaces the caller's draft, selection or scroll position.
export const displayStyle = `
.reopen{color:var(--accent);background:none;text-align:left;padding:10px 0;border:none;margin:0 0 12px}
.reopen::after{content:' ↗'}
dialog{width:min(100%,600px);max-width:100%;max-height:92dvh;margin:auto auto 0;border:1px solid var(--line);border-radius:24px 24px 0 0;
  background:var(--surface);color:var(--fg);padding:20px 18px calc(26px + env(safe-area-inset-bottom));overscroll-behavior:contain}
dialog::backdrop{background:#0009}body:has(dialog[open]){overflow:hidden}
dialog header{display:flex;align-items:center;gap:14px;margin-bottom:18px}
dialog h2{font-size:24px;letter-spacing:-.03em;line-height:1.15;margin:0;flex:1}
dialog button{padding:0 4px;min-height:44px;width:auto;border:none;background:none;color:var(--accent);margin:0}
dialog p{margin:14px 0 0;white-space:pre-line}dialog .regions{color:var(--accent);font-weight:600}
.diagram{position:relative;overflow:hidden;border-radius:12px;margin:auto;width:fit-content;max-width:100%}
.diagram img{display:block;max-width:100%;max-height:52dvh}
.diagram i{position:absolute;border:3px solid var(--accent);border-radius:10px;background:#d6ff3f33;box-shadow:0 0 0 2px #182000,inset 0 0 0 1px #182000}
button[data-picked]::before{content:'✓  '}
@media(min-width:720px){dialog{margin:auto;border-radius:24px;padding:28px}}
@media(prefers-reduced-motion:no-preference){
  dialog[open]{animation:reveal .24s cubic-bezier(.2,.8,.2,1)}
  @keyframes reveal{from{transform:translateY(18px);opacity:.65}}
  .diagram i{transition:left .3s ease-out,top .3s ease-out,width .3s ease-out,height .3s ease-out}
}`;

export const detailPanel = `<button class="reopen" type="button" hidden></button>
<dialog aria-labelledby="detail-title"><header><h2 id="detail-title"></h2>
<button type="button" autofocus>Done</button></header>
<div class="diagram" hidden><img referrerpolicy="no-referrer" alt=""></div>
<div aria-live="polite" aria-atomic="true"><p class="regions"></p><p class="explanation"></p></div></dialog>`;

export const displayScript = `
function detail(main, data) {
  const dialog = main.querySelector('dialog');
  if (!dialog || !data || dialog.dataset.version === data.version) return;
  const open = main.querySelector('.reopen');
  const diagram = dialog.querySelector('.diagram');
  const image = diagram.querySelector('img');
  const same = open.textContent === data.title && image.getAttribute('src') === (data.image || null);
  dialog.dataset.version = data.version;
  dialog.querySelector('h2').textContent = open.textContent = data.title;
  open.hidden = false;
  open.onclick = () => dialog.showModal();
  dialog.querySelector('button').onclick = () => dialog.close();
  dialog.onclick = e => {
    const r = dialog.getBoundingClientRect();
    if (e.target === dialog && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom)) dialog.close();
  };
  if (!same) diagram.hidden = true;
  if (data.image) {
    image.alt = data.alt;
    image.onload = () => { diagram.hidden = false; };
    image.onerror = () => { diagram.hidden = true; };
    if (image.getAttribute('src') !== data.image) image.src = data.image;
    if (image.complete && image.naturalWidth) diagram.hidden = false;
  } else image.removeAttribute('src');
  const marks = Array.from(diagram.querySelectorAll('i'));
  data.highlights.forEach((h, index) => {
    const mark = marks[index] || document.createElement('i');
    if (!marks[index]) diagram.append(mark);
    Object.assign(mark.style, {left:h.x+'%',top:h.y+'%',width:h.width+'%',height:h.height+'%'});
  });
  marks.slice(data.highlights.length).forEach(mark => mark.remove());
  const labels = dialog.querySelector('.regions');
  labels.textContent = data.highlights.map(h => h.label).join(' · ');
  labels.hidden = !data.highlights.length;
  dialog.querySelector('.explanation').textContent = data.text;
  if (!same && !dialog.open) dialog.showModal();
}
function mount(main) {
  const live = main.querySelector('[data-call]');
  if (live?.dataset.detail) detail(main, JSON.parse(live.dataset.detail));
}
async function follow() {
  const live = document.querySelector('[data-call]');
  if (!live) return;
  const main = live.closest('main');
  if (!document.hidden && !main.hasAttribute('aria-busy')) {
    try {
      const url = new URL(location.href);
      const revision = live.value;
      url.searchParams.set('screen', revision);
      url.searchParams.set('detail', main.querySelector('dialog')?.dataset.version || '');
      const res = await fetch(url, {signal: AbortSignal.timeout(6000)});
      if (res.status !== 204 && (res.ok || res.status === 410)) {
        const json = res.headers.get('content-type')?.includes('application/json');
        const data = json ? await res.json() : await res.text();
        if (main.isConnected && live.value === revision && !main.hasAttribute('aria-busy')) {
          if (json) detail(main,data); else show(data,main);
        }
      }
    } catch { /* Retry when connectivity returns. */ }
  }
  setTimeout(follow, 600);
}
let previews = Promise.resolve();
document.addEventListener('change', ({target}) => {
  if (target.type !== 'radio' || !target.checked) return;
  const revision = target.form.querySelector('[data-call]').value;
  const body = new URLSearchParams({revision, focus:target.name.slice(2), option:target.value});
  const main = target.closest('main');
  previews = previews.then(async () => {
    await main.committing;
    if (main.isConnected && target.checked) await fetch(location.href, {method:'POST', body, signal:AbortSignal.timeout(3000)});
  }).catch(() => {});
});
mount(document.querySelector('main'));
setTimeout(follow, 600);
`;
