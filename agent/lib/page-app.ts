import type { PageApp } from "./pages.js";

// A fresh port for each call keeps replies paired even when several views are loading.
const client = `<script>
(() => {
  function call(method, value) {
    return new Promise((resolve, reject) => {
      const {port1, port2} = new MessageChannel();
      port1.onmessage = ({data}) => {
        port1.close();
        if (data.error) reject(new Error(data.error));
        else resolve(data.value);
      };
      parent.postMessage({method, value}, '*', [port2]);
    });
  }
  window.b = {load: () => call('load'), save: v => call('save', v), ask: id => call('ask', id), open: url => call('open', url), share: () => call('share')};
})();
</script>`;

const host = `
const frame = document.querySelector('iframe');
const path = location.pathname.replace(/\\/$/, '');
const key = 'b:page:' + path;
const dialog = document.querySelector('dialog');
function approve(label, text) {
  if (dialog.open) throw new Error('Another confirmation is open.');
  dialog.querySelector('p').textContent = text;
  dialog.querySelector('button[value=yes]').textContent = label;
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise((resolve, reject) => {
    dialog.onclose = () => dialog.returnValue === 'yes' ? resolve() : reject(new Error('Cancelled'));
  });
}
async function lookup(id) {
  const action = actions.find(a => a.id === id);
  if (!action) throw new Error('Unknown lookup.');
  await approve('Ask b', action.request + ' Anyone with this link can read the answer.');
  const url = path + '/lookup/' + id;
  for (let i = 0; i < 48; i++) {
    if (i) await new Promise(resolve => setTimeout(resolve, Math.min(5000, 1000 * i)));
    const res = await fetch(url, {method:i ? 'GET' : 'POST', headers:{'X-Page-App':'1'}, cache:'no-store', signal:AbortSignal.timeout(15000)});
    if (!res.ok) throw new Error(res.status === 410 ? 'This page has closed.' : 'Could not reach b. Try again.');
    const {result} = await res.json();
    if (result !== null) return result;
  }
  throw new Error('No answer yet. Try again shortly.');
}
async function run({method, value}) {
  switch (method) {
    case 'load': return JSON.parse(localStorage.getItem(key));
    case 'save': {
      const json = JSON.stringify(value);
      if (!json || new TextEncoder().encode(json).length > 65536) throw new Error('Save up to 64 KiB.');
      localStorage.setItem(key, json);
      return;
    }
    case 'share': {
      const url = location.origin + path;
      if (navigator.share) return navigator.share({title:document.title, url});
      await approve('Copy link', 'Anyone with this link can view the page. Your saved collections stay in this browser.');
      await navigator.clipboard.writeText(url);
      return 'Link copied';
    }
    case 'open': {
      const url = new URL(value);
      if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Use a public HTTPS link.');
      await approve('Open link', 'Leave this app and open ' + url.host + '?');
      location.assign(url.href);
      return;
    }
    case 'ask': return lookup(value);
    default: throw new Error('Unknown app operation.');
  }
}
addEventListener('message', async e => {
  if (e.source !== frame.contentWindow || e.origin !== 'null' || !e.ports[0]) return;
  const port = e.ports[0];
  try { port.postMessage({value:await run(e.data)}); }
  catch (error) { port.postMessage({error:error.message}); }
  finally { port.close(); }
});
frame.src = frame.dataset.src;
`;

// Generated markup never runs on b's origin. A data document also keeps the bearer URL out of document.baseURI.
export function appResponse(title: string, app: PageApp) {
  const document = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src https: data:; base-uri 'none'; form-action 'none'">
<meta name="referrer" content="no-referrer"><style>:root{color-scheme:dark;background:#08090a;color:#f2f3f5;font:16px/1.5 system-ui;accent-color:#d6ff3f}*{box-sizing:border-box}body{margin:0}button,input,select,textarea{font:inherit}</style>
${client}</head><body>${app.html}</body></html>`;
  const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const name = escape(title);
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${name}</title>
<meta property="og:title" content="${name}">
${app.preview ? `<meta property="og:description" content="${escape(app.preview.description)}">` : ""}
${app.preview?.image ? `<meta property="og:image" content="${escape(app.preview.image)}">` : ""}
<style>
:root{color-scheme:dark;background:#08090a;color:#f2f3f5;font:16px/1.5 system-ui}body{margin:0}
iframe{display:block;width:100%;height:100dvh;border:0}dialog{background:#151619;border:1px solid #38393b;border-radius:18px;padding:22px;width:min(340px,75vw)}
dialog::backdrop{background:#000a}p{margin:0 0 22px;overflow-wrap:anywhere}form{display:flex;gap:10px}
button{flex:1;min-height:46px;border:0;border-radius:12px;font:inherit;font-weight:600;background:#303236;cursor:pointer}button[value=yes]{background:#d6ff3f;color:#08090a}
</style></head><body><iframe title="${name}" sandbox="allow-scripts" referrerpolicy="no-referrer" data-src="data:text/html;charset=utf-8;base64,${Buffer.from(document).toString("base64")}"></iframe>
<dialog aria-labelledby="question"><p id="question"></p><form method="dialog"><button value="no">Cancel</button><button value="yes"></button></form></dialog>
<noscript>Enable JavaScript to use this app.</noscript>
<script>const actions = ${JSON.stringify(app.actions).replaceAll("<", "\\u003c")};${host}</script></body></html>`,
    {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "content-security-policy":
          "default-src 'none'; frame-src data:; frame-ancestors 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src https: data:; base-uri 'none'; form-action 'none'",
      },
    },
  );
}
