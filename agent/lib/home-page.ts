// The public homepage at https://b.raygen.dev/, served by agent/channels/home.ts in place of eve's
// default "eve" landing page.
//
// It replaces exactly two paths, `/` and `/robots.txt`, and nothing else: the agent's own API lives
// under /eve/v1/* (Slack, WhatsApp, voice, reports, events) and must not be shadowed, redirected or
// rewritten. HOME_PATHS is exported so test/home-page.test.ts can assert that.
//
// A headline and one example played out: the first time b works a request out step by step, the next
// time it replays the saved steps with no model call (agent.ts dispatch). The demo is plain HTML that
// reads correctly with scripts off or reduced motion; a small inline script only animates it. No
// external requests (system fonts only) and no build step. Keep it public: no phone numbers, no host
// names, no internal tools.

export const HOME_PATHS = ["/", "/robots.txt"] as const;

export const HOME_TITLE = "Ask once. b remembers how.";

export const HOME_DESCRIPTION = "A personal agent that learns your routines and replays them with no model call.";

export const HOME_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${HOME_TITLE}</title>
<meta name="description" content="${HOME_DESCRIPTION}">
<meta name="robots" content="index,follow">
<meta name="color-scheme" content="dark">
<link rel="canonical" href="https://b.raygen.dev/">
<meta property="og:type" content="website">
<meta property="og:url" content="https://b.raygen.dev/">
<meta property="og:site_name" content="b">
<meta property="og:title" content="${HOME_TITLE}">
<meta property="og:description" content="${HOME_DESCRIPTION}">
<meta name="twitter:card" content="summary">
<meta name="twitter:title" content="${HOME_TITLE}">
<meta name="twitter:description" content="${HOME_DESCRIPTION}">
<style>
  :root {
    color-scheme: dark;
    --bg: #08090a;
    --panel: #0e1012;
    --line: #1d2024;
    --fg: #f2f3f5;
    --dim: #8d939b;
    --accent: #d6ff3f;
    --mono: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace;
    background: var(--bg);
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100dvh;
    display: flex;
    flex-direction: column;
    color: var(--fg);
    font: 16px/1.5 ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, "Helvetica Neue", Arial, sans-serif;
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
  }
  main {
    flex: 1 1 auto;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 24px;
    padding: 64px 24px 48px;
    text-align: center;
  }
  h1 {
    margin: 0;
    max-width: 22ch;
    font-size: 4rem;
    line-height: 1.06;
    letter-spacing: -0.03em;
    font-weight: 500;
    text-wrap: balance;
  }
  p {
    margin: 0;
    max-width: 52ch;
    font-size: 1.25rem;
    text-wrap: balance;
  }
  .lead { color: #c9cdd2; }

  .demo {
    position: relative;
    width: 100%;
    max-width: 900px;
    margin-top: 24px;
    display: grid;
    grid-template-columns: 1fr 168px 1fr;
    align-items: stretch;
    text-align: left;
  }
  .demo::before {
    content: "";
    position: absolute;
    inset: -10% -6% -10% 40%;
    background: radial-gradient(closest-side, rgba(214, 255, 63, 0.09), transparent);
    pointer-events: none;
  }
  .run {
    position: relative;
    display: flex;
    flex-direction: column;
    gap: 14px;
    padding: 20px;
    border: 1px solid var(--line);
    border-radius: 14px;
    background: var(--panel);
    transition: border-color .5s ease, box-shadow .5s ease;
  }
  .head {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    font-size: 0.875rem;
    color: var(--dim);
  }
  .head b { color: var(--fg); font-weight: 500; }
  .ask {
    align-self: flex-end;
    max-width: 90%;
    padding: 8px 12px;
    border-radius: 12px 12px 2px 12px;
    background: #1b1e22;
    font-size: 0.95rem;
  }
  .steps {
    flex: 1 1 auto;
    margin: 0;
    padding: 0;
    list-style: none;
    font: 0.8125rem/1.5 var(--mono);
    color: var(--dim);
  }
  .steps li { padding: 3px 0 3px 20px; position: relative; }
  .steps li::before { content: "✓"; position: absolute; left: 0; color: #5d636b; }
  .next .steps li { color: var(--fg); }
  .next .steps li::before { content: "↺"; color: var(--accent); }
  .answer { font-size: 0.95rem; }
  .stats {
    display: flex;
    gap: 28px;
    padding-top: 14px;
    border-top: 1px solid var(--line);
  }
  .stats div { display: flex; flex-direction: column; }
  .stats b {
    font: 500 2rem/1.1 var(--mono);
    letter-spacing: -0.02em;
    font-variant-numeric: tabular-nums;
  }
  .stats span { font-size: 0.8125rem; color: var(--dim); }
  .next .stats b { color: var(--accent); }
  .link {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 0 24px;
    font: 0.75rem/1.2 var(--mono);
    color: var(--accent);
    text-align: center;
  }
  .link i { font-style: normal; font-size: 1.25rem; }
  .mail {
    margin-top: 8px;
    font-size: 1rem;
    color: var(--dim);
  }
  a {
    display: inline-block;
    padding-block: 10px;
    color: var(--accent);
    text-decoration: underline;
    text-decoration-thickness: 1px;
    text-underline-offset: 4px;
    text-decoration-color: rgba(214, 255, 63, 0.35);
    transition: text-decoration-color .18s ease;
  }
  a:hover, a:focus-visible { text-decoration-color: var(--accent); }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 4px; }
  footer {
    padding: 0 24px 26px;
    text-align: center;
    font-size: 0.875rem;
    letter-spacing: 0.06em;
    color: var(--dim);
  }

  /* Animation, added by the script only when motion is welcome. */
  .play [data-at] { opacity: 0; transform: translateY(6px); transition: opacity .35s ease, transform .35s ease; }
  .play [data-at].on { opacity: 1; transform: none; }
  .play .next.done { border-color: rgba(214, 255, 63, 0.45); box-shadow: 0 0 0 4px rgba(214, 255, 63, 0.06); }
  .play .demo.fade { opacity: 0; transition: opacity .5s ease; }
  .demo { transition: opacity .5s ease; }

  @media (max-width: 760px) {
    main { padding-top: 48px; }
    h1 { font-size: 2.5rem; }
    p { font-size: 1.125rem; }
    .demo { grid-template-columns: 1fr; grid-template-rows: auto 56px auto; }
    .demo::before { inset: 45% -10% -10% -10%; }
    .link { flex-direction: row; }
    .link i { transform: rotate(90deg); }
  }
</style>
</head>
<body>
<main>
  <h1>${HOME_TITLE}</h1>
  <p class="lead">Most agents think through every request from scratch, every time. b saves the steps that worked, so the work you repeat gets faster and cheaper the more you use it.</p>

  <div class="demo" role="img" aria-label="The first time, b takes 34 seconds and 9 model calls to find pull requests waiting on your review. The next day the same question replays the saved steps in 1.2 seconds with 0 model calls.">
    <div class="run first" aria-hidden="true">
      <div class="head"><b>Monday</b><span>first time</span></div>
      <p class="ask" data-at="0">Which pull requests need my review?</p>
      <ol class="steps">
        <li data-at="500">searched open pull requests</li>
        <li data-at="1150">kept the ones waiting on you</li>
        <li data-at="1800">checked each build</li>
        <li data-at="2450">sorted by how long they’ve waited</li>
      </ol>
      <p class="answer" data-at="3000">4 are waiting on you, oldest first.</p>
      <div class="stats">
        <div><b data-count="34" data-from="400" data-for="2600" data-unit="s">34s</b><span>to answer</span></div>
        <div><b data-count="9" data-from="400" data-for="2600">9</b><span>model calls</span></div>
      </div>
    </div>
    <div class="link" data-at="3400" aria-hidden="true"><i>→</i><span>saved the steps</span></div>
    <div class="run next" aria-hidden="true">
      <div class="head"><b>Tuesday</b><span>every time after</span></div>
      <p class="ask" data-at="4300">Which pull requests need my review?</p>
      <ol class="steps">
        <li data-at="4900">replayed Monday’s steps</li>
      </ol>
      <p class="answer" data-at="5350">4 are waiting on you, oldest first.</p>
      <div class="stats">
        <div><b data-count="1.2" data-from="4900" data-for="450" data-unit="s">1.2s</b><span>to answer</span></div>
        <div><b>0</b><span>model calls</span></div>
      </div>
    </div>
  </div>

  <p class="mail">Learn more at <a href="mailto:me@raygen.dev">me@raygen.dev</a></p>
</main>
<footer>b · raygen</footer>
<script>
(function () {
  if (!window.matchMedia || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  var demo = document.querySelector(".demo");
  var next = demo.querySelector(".next");
  var shown = demo.querySelectorAll("[data-at]");
  var counters = demo.querySelectorAll("[data-count]");
  var LOOP = 10500;
  document.body.classList.add("play");

  function show(el) { el.classList.add("on"); }
  function format(el, value) {
    var target = el.getAttribute("data-count");
    var places = target.indexOf(".") < 0 ? 0 : target.split(".")[1].length;
    return value.toFixed(places) + (el.getAttribute("data-unit") || "");
  }
  function count(el, start) {
    var target = parseFloat(el.getAttribute("data-count"));
    var from = start + parseFloat(el.getAttribute("data-from"));
    var length = parseFloat(el.getAttribute("data-for"));
    function tick(now) {
      var t = Math.min(1, Math.max(0, (now - from) / length));
      el.textContent = format(el, target * t);
      if (t < 1) requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
  }
  function run() {
    var start = performance.now();
    demo.classList.remove("fade");
    next.classList.remove("done");
    shown.forEach(function (el) {
      el.classList.remove("on");
      setTimeout(function () { show(el); }, parseFloat(el.getAttribute("data-at")));
    });
    counters.forEach(function (el) { el.textContent = format(el, 0); count(el, start); });
    setTimeout(function () { next.classList.add("done"); }, 5350);
    setTimeout(function () { demo.classList.add("fade"); }, LOOP - 500);
    setTimeout(run, LOOP);
  }
  run();
})();
</script>
</body>
</html>
`;

export const ROBOTS_TXT = `# b, a personal agent at https://b.raygen.dev/
User-agent: *
Allow: /
Disallow: /eve/

# The agent's API under /eve/v1 is not for crawlers.
`;

export const HOME_CACHE_CONTROL = "public, max-age=300";

// A handler for one of the page's routes. HEAD gets the same headers with no body, which is what a
// client asking for headers alone expects. No other path is served here.
export function pageResponse(body: string, contentType: string): Response {
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": contentType,
      "cache-control": HOME_CACHE_CONTROL,
      "x-content-type-options": "nosniff",
    },
  });
}

export function headResponse(contentType: string): Response {
  return new Response(null, {
    status: 200,
    headers: {
      "content-type": contentType,
      "cache-control": HOME_CACHE_CONTROL,
      "x-content-type-options": "nosniff",
    },
  });
}
