// The public homepage at https://b.raygen.dev/, served by agent/channels/home.ts in place of eve's
// default "eve" landing page.
//
// It replaces exactly two paths, `/` and `/robots.txt`, and nothing else: the agent's own API lives
// under /eve/v1/* (Slack, WhatsApp, voice, reports, events) and must not be shadowed, redirected or
// rewritten. HOME_PATHS is exported so test/home-page.test.ts can assert that.
//
// Five scenes, each a headline and one example played out across two cards: replaying learned steps
// with no model call (agent.ts dispatch), running commands on a paired machine, phone calls, one
// conversation across apps, and background workers. A small inline script shows a different scene on
// each load and animates it; with scripts off the replay scene shows, and with reduced motion the
// chosen scene shows finished. The only
// external request is Amp's feedback widget (hidden until a page is opened with ?amp); fonts are
// system fonts and there is no build step. Keep it public: no phone numbers, no host names, no
// internal tools.

export const HOME_PATHS = ["/", "/robots.txt"] as const;

export const HOME_TITLE = "Ask once. b remembers how.";

// Amp feedback widget for the raygen/b project, allowed on https://b.raygen.dev only.
export const AMP_WIDGET_SRC = "https://ampcode.com/w/pw_wPaV2WTdrBsTJiVJ6NLQJbKZ2R0hctfx5ChgYBHBVQo.js";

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
<script src="${AMP_WIDGET_SRC}" async></script>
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
  .next .steps li::before { content: "✓"; color: var(--accent); }
  .next .steps.replay li::before { content: "↺"; }
  .next .steps.cmd li::before { content: "$"; }
  .scene { display: flex; flex-direction: column; align-items: center; gap: 24px; width: 100%; }
  .scene[hidden] { display: none; }
  .say {
    align-self: flex-start;
    max-width: 90%;
    padding: 8px 12px;
    border-radius: 12px 12px 12px 2px;
    border: 1px solid var(--line);
    font-size: 0.95rem;
  }
  .ask, .say { text-wrap: wrap; }
  .call { align-self: center; font: 0.75rem/1.2 var(--mono); color: var(--dim); }
  .steps em { display: block; font-style: normal; color: var(--dim); }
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
  .source {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    margin-top: -24px;
    font: 0.8125rem/1.2 var(--mono);
    color: var(--dim);
    text-decoration: none;
    transition: color .18s ease;
  }
  .source:hover, .source:focus-visible { color: var(--fg); }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 4px; }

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
  <div class="scene" data-scene="replay">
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
        <p class="say" data-at="3000">4 are waiting on you, oldest first.</p>
        <div class="stats">
          <div><b data-count="34" data-from="400" data-for="2600" data-unit="s">34s</b><span>to answer</span></div>
          <div><b data-count="9" data-from="400" data-for="2600">9</b><span>model calls</span></div>
        </div>
      </div>
      <div class="link" data-at="3400" aria-hidden="true"><i>→</i><span>saved the steps</span></div>
      <div class="run next" aria-hidden="true">
        <div class="head"><b>Tuesday</b><span>every time after</span></div>
        <p class="ask" data-at="4300">Which pull requests need my review?</p>
        <ol class="steps replay">
          <li data-at="4900">replayed Monday’s steps</li>
        </ol>
        <p class="say" data-at="5350">4 are waiting on you, oldest first.</p>
        <div class="stats">
          <div><b data-count="1.2" data-from="4900" data-for="450" data-unit="s">1.2s</b><span>to answer</span></div>
          <div><b>0</b><span>model calls</span></div>
        </div>
      </div>
    </div>
  </div>

  <div class="scene" data-scene="machines" hidden>
    <h1>Your machines, in the chat.</h1>
    <p class="lead">Pair a computer with b and it can run commands, check on services and move files there. You ask in plain words from wherever you are.</p>
    <div class="demo" role="img" aria-label="From Slack you ask b to clear space on the build server. b runs three commands on that machine, frees 41 gigabytes and reports back.">
      <div class="run first" aria-hidden="true">
        <div class="head"><b>Slack</b><span>from your phone</span></div>
        <p class="ask" data-at="0">The build server is out of disk again. Can you clear it?</p>
        <p class="say" data-at="700">On it.</p>
        <p class="say" data-at="5200">Freed 41 GB. It’s at 52% now, and builds are running again.</p>
      </div>
      <div class="link" data-at="1300" aria-hidden="true"><i>→</i><span>ran on your machine</span></div>
      <div class="run next" aria-hidden="true">
        <div class="head"><b>build server</b><span>paired machine</span></div>
        <ol class="steps cmd">
          <li data-at="1900">df -h /<em>98% full</em></li>
          <li data-at="2900">docker system prune -f<em>reclaimed 41 GB</em></li>
          <li data-at="4000">df -h /<em>52% full</em></li>
        </ol>
        <div class="stats">
          <div><b data-count="41" data-from="2900" data-for="900" data-unit=" GB">41 GB</b><span>freed</span></div>
          <div><b>0</b><span>terminals opened</span></div>
        </div>
      </div>
    </div>
  </div>

  <div class="scene" data-scene="voice" hidden>
    <h1>Call b. It picks up.</h1>
    <p class="lead">Talk to b on the phone like a person. It answers out loud, and anything it starts keeps going after you hang up.</p>
    <div class="demo" role="img" aria-label="On a phone call you ask b what is blocking the release and tell it to text you what it finds. Twelve minutes later b messages that it found the failing test and opened a fix.">
      <div class="run first" aria-hidden="true">
        <div class="head"><b>Phone call</b><span>on your drive in</span></div>
        <p class="ask" data-at="0">Is anything blocking today’s release?</p>
        <p class="say" data-at="1100">One check is failing on the payments service. Want me to look into it?</p>
        <p class="ask" data-at="2300">Yes. Text me what you find.</p>
        <p class="call" data-at="3000">call ended · 0:41</p>
      </div>
      <div class="link" data-at="3600" aria-hidden="true"><i>→</i><span>kept working</span></div>
      <div class="run next" aria-hidden="true">
        <div class="head"><b>Messages</b><span>12 minutes later</span></div>
        <ol class="steps">
          <li data-at="4200">read the failing check</li>
          <li data-at="4700">found a test that depends on today’s date</li>
          <li data-at="5200">wrote a fix and ran the suite</li>
        </ol>
        <p class="say" data-at="5900">Found it: a test broke on the new month. I opened a fix for you to review.</p>
      </div>
    </div>
  </div>

  <div class="scene" data-scene="context" hidden>
    <h1>One conversation, everywhere.</h1>
    <p class="lead">b follows you between Slack, WhatsApp, iMessage, and the phone. Pick up on one what you started on another, without repeating yourself.</p>
    <div class="demo" role="img" aria-label="On WhatsApp you ask b which pull request broke last night's deploy. Later in Slack you ask it to write that up for the team, and b already knows which one you mean.">
      <div class="run first" aria-hidden="true">
        <div class="head"><b>WhatsApp</b><span>8:40 am, on the train</span></div>
        <p class="ask" data-at="0">Which PR broke the deploy last night?</p>
        <p class="say" data-at="1000">#412, the cache change. It’s already reverted.</p>
      </div>
      <div class="link" data-at="2000" aria-hidden="true"><i>→</i><span>same conversation</span></div>
      <div class="run next" aria-hidden="true">
        <div class="head"><b>Slack</b><span>9:15 am, at your desk</span></div>
        <p class="ask" data-at="2900">Write that up for the team.</p>
        <p class="say" data-at="3900">Posted in #eng: what #412 broke, the revert, and the follow-up fix.</p>
      </div>
    </div>
  </div>

  <div class="scene" data-scene="background" hidden>
    <h1>Hand it off. Get it back done.</h1>
    <p class="lead">b runs long jobs in the background and reports back in the same thread when they finish. You never babysit a task.</p>
    <div class="demo" role="img" aria-label="In Slack you ask b to upgrade the app's framework. b works in the background for 26 minutes, then replies in the same thread with a pull request ready for review.">
      <div class="run first" aria-hidden="true">
        <div class="head"><b>Slack</b><span>2:05 pm</span></div>
        <p class="ask" data-at="0">Upgrade us to the new framework version and fix whatever breaks.</p>
        <p class="say" data-at="900">On it. I’ll reply here when it’s ready.</p>
      </div>
      <div class="link" data-at="1700" aria-hidden="true"><i>→</i><span>worked in the background</span></div>
      <div class="run next" aria-hidden="true">
        <div class="head"><b>Same thread</b><span>2:31 pm</span></div>
        <ol class="steps">
          <li data-at="2400">upgraded 14 packages</li>
          <li data-at="3000">fixed 3 breaking changes</li>
          <li data-at="3600">all 212 tests pass</li>
        </ol>
        <p class="say" data-at="4300">Ready for review: pull request #418.</p>
        <div class="stats">
          <div><b data-count="26" data-from="2400" data-for="1900" data-unit=" min">26 min</b><span>of work</span></div>
          <div><b>0</b><span>check-ins needed</span></div>
        </div>
      </div>
    </div>
  </div>

  <p class="mail">Learn more at <a href="mailto:me@raygen.dev">me@raygen.dev</a></p>
  <a class="source" href="https://github.com/lordbagel42/b"><svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z"/></svg>lordbagel42/b</a>
</main>
<script>
(function () {
  // Show a different scene on every load. Without scripts the replay scene stays.
  var scenes = document.querySelectorAll(".scene");
  var last = -1;
  try { last = parseInt(localStorage.getItem("b-scene") || "-1", 10); } catch (e) {}
  var pick = Math.floor(Math.random() * (scenes.length - 1));
  if (last >= 0 && pick >= last) pick += 1;
  else if (last < 0) pick = Math.floor(Math.random() * scenes.length);
  try { localStorage.setItem("b-scene", String(pick)); } catch (e) {}
  scenes.forEach(function (s, i) { s.hidden = i !== pick; });
  var scene = scenes[pick];

  if (!window.matchMedia || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  var demo = scene.querySelector(".demo");
  var next = demo.querySelector(".next");
  var shown = demo.querySelectorAll("[data-at]");
  var counters = demo.querySelectorAll("[data-count]");
  var end = 0;
  shown.forEach(function (el) { end = Math.max(end, parseFloat(el.getAttribute("data-at"))); });
  var LOOP = end + 5000;
  document.body.classList.add("play");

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
      setTimeout(function () { el.classList.add("on"); }, parseFloat(el.getAttribute("data-at")));
    });
    counters.forEach(function (el) { el.textContent = format(el, 0); count(el, start); });
    setTimeout(function () { next.classList.add("done"); }, end + 400);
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
