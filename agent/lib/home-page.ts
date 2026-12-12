// The public homepage at https://b.raygen.dev/, served by agent/channels/home.ts in place of eve's
// default "eve" landing page.
//
// It replaces exactly two paths, `/` and `/robots.txt`, and nothing else: the agent's own API lives
// under /eve/v1/* (Slack, WhatsApp, voice, reports, events) and must not be shadowed, redirected or
// rewritten. HOME_PATHS is exported so test/home-page.test.ts can assert that.
//
// One page, no build step, no external requests: plain HTML and CSS in a string. Everything a
// visitor sees is here. Keep it public: no phone numbers, no host names, no internal tools.

export const HOME_PATHS = ["/", "/robots.txt"] as const;

export const HOME_TITLE = "b · the future of engineer personal agents";

export const HOME_DESCRIPTION =
  "b is a personal agent for engineers. It reads your repos, runs your tools and ships the change, then tells you what it did. Email me@raygen.dev to learn more.";

// The b mark: a lowercase b, drawn as a stem and a bowl, in the accent colour.
const MARK = `<svg class="mark" viewBox="0 0 32 32" aria-hidden="true"><path d="M9.5 5.5v21M9.5 17.2c0-3.2 2.6-5.7 5.9-5.7s5.9 2.5 5.9 5.7-2.6 5.7-5.9 5.7-5.9-2.5-5.9-5.7Z"/></svg>`;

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
<meta property="og:title" content="This is the future of engineer personal agents.">
<meta property="og:description" content="${HOME_DESCRIPTION}">
<meta name="twitter:card" content="summary">
<meta name="twitter:title" content="This is the future of engineer personal agents.">
<meta name="twitter:description" content="${HOME_DESCRIPTION}">
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%2308090a'/%3E%3Cpath d='M11 6.5v19M11 17.4c0-2.9 2.4-5.2 5.4-5.2s5.4 2.3 5.4 5.2-2.4 5.2-5.4 5.2-5.4-2.3-5.4-5.2Z' fill='none' stroke='%23d6ff3f' stroke-width='2.4' stroke-linecap='round'/%3E%3C/svg%3E" type="image/svg+xml">
<style>
  :root {
    color-scheme: dark;
    --bg: #08090a;
    --fg: #f4f5f7;
    --dim: #b6bac0;
    --mute: #8a8f97;
    --faint: #7b8089;
    --line: rgba(255, 255, 255, 0.09);
    --accent: #d6ff3f;
  }
  * { box-sizing: border-box; }
  html { -webkit-text-size-adjust: 100%; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--fg);
    font: 16px/1.6 ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, "Helvetica Neue", Arial, sans-serif;
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
    min-height: 100dvh;
    display: flex;
    flex-direction: column;
    overflow-x: hidden;
  }
  ::selection { background: var(--accent); color: #08090a; }
  .mono {
    font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, "JetBrains Mono", "Cascadia Code", Consolas, monospace;
    font-feature-settings: "ss01";
  }

  /* A slow glow behind the top of the page, and a hairline grid that fades out. Pure decoration. */
  .glow {
    position: fixed; inset: -30% 0 auto; height: 70vh; pointer-events: none; z-index: 0;
    background:
      radial-gradient(60% 55% at 50% 0%, rgba(214, 255, 63, 0.10), transparent 70%),
      radial-gradient(45% 45% at 78% 8%, rgba(90, 120, 255, 0.09), transparent 70%);
    filter: blur(10px);
    animation: drift 18s ease-in-out infinite alternate;
  }
  .grid {
    position: fixed; inset: 0; pointer-events: none; z-index: 0;
    background-image:
      linear-gradient(to right, var(--line) 1px, transparent 1px),
      linear-gradient(to bottom, var(--line) 1px, transparent 1px);
    background-size: 64px 64px;
    opacity: 0.35;
    mask-image: radial-gradient(120% 80% at 50% 0%, #000 0%, transparent 70%);
    -webkit-mask-image: radial-gradient(120% 80% at 50% 0%, #000 0%, transparent 70%);
  }
  @keyframes drift {
    from { transform: translate3d(-2%, 0, 0) scale(1); }
    to { transform: translate3d(2%, 2%, 0) scale(1.05); }
  }
  @media (prefers-reduced-motion: reduce) {
    .glow { animation: none; }
  }

  header, main, footer { position: relative; z-index: 1; width: 100%; }
  .wrap { width: 100%; max-width: 1080px; margin: 0 auto; padding: 0 28px; }

  header { padding: 30px 0 0; }
  header .wrap { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
  .brand {
    display: inline-flex; align-items: center; justify-content: center;
    width: 30px; height: 30px; border-radius: 9px;
    border: 1px solid rgba(214, 255, 63, 0.28); background: rgba(214, 255, 63, 0.07);
    text-decoration: none; transition: border-color .18s, background .18s;
  }
  .brand:hover, .brand:focus-visible { border-color: var(--accent); background: rgba(214, 255, 63, 0.13); }
  .mark { width: 17px; height: 17px; fill: none; stroke: var(--accent); stroke-width: 3; stroke-linecap: round; }
  .nav-mail {
    font-size: 13px; color: var(--mute); text-decoration: none; padding-bottom: 2px;
    border-bottom: 1px solid var(--line); transition: color .18s, border-color .18s;
  }
  .nav-mail:hover, .nav-mail:focus-visible { color: var(--fg); border-color: var(--fg); }

  main { flex: 1 0 auto; padding: 12vh 0 0; }
  @media (max-width: 720px) { main { padding: 8vh 0 0; } }

  .eyebrow {
    display: inline-flex; align-items: center; gap: 9px; margin: 0 0 26px;
    font-size: 12px; letter-spacing: 0.14em; text-transform: uppercase; color: var(--mute);
  }
  .dot { width: 6px; height: 6px; border-radius: 50%; background: var(--accent); box-shadow: 0 0 0 4px rgba(214, 255, 63, 0.12); }

  h1 {
    margin: 0; max-width: 22ch;
    font-size: clamp(2.5rem, 6.4vw, 4.75rem);
    line-height: 1.03; letter-spacing: -0.035em; font-weight: 600;
    text-wrap: balance;
  }
  h1 .second { display: block; color: var(--dim); }

  .lede {
    margin: 30px 0 0; max-width: 62ch;
    font-size: clamp(1.02rem, 1.5vw, 1.18rem); line-height: 1.62; color: var(--dim);
  }
  .lede b { color: var(--fg); font-weight: 500; }

  .cta { margin: 42px 0 0; display: flex; flex-wrap: wrap; align-items: center; gap: 16px 18px; }
  .button {
    display: inline-flex; align-items: center; gap: 10px;
    padding: 15px 24px; border-radius: 999px;
    background: var(--fg); color: #08090a; text-decoration: none;
    font-size: 15px; font-weight: 600; letter-spacing: -0.01em;
    transition: transform .16s ease, background .16s ease;
  }
  .button:hover, .button:focus-visible { background: var(--accent); transform: translateY(-1px); }
  .button .arrow { transition: transform .16s ease; }
  .button:hover .arrow, .button:focus-visible .arrow { transform: translateX(3px); }
  .hint { margin: 0; font-size: 12.5px; color: var(--faint); letter-spacing: 0.04em; }

  .points {
    position: relative; z-index: 1;
    margin: 13vh 0 0; border-top: 1px solid var(--line);
  }
  .points .wrap { display: grid; grid-template-columns: repeat(3, 1fr); gap: 0; padding-top: 34px; padding-bottom: 46px; }
  .point { padding: 0 30px; border-left: 1px solid var(--line); }
  .point:first-child { padding-left: 0; border-left: 0; }
  .point:last-child { padding-right: 0; }
  .point h2 {
    margin: 0 0 9px; font-size: 12px; font-weight: 500; letter-spacing: 0.14em; text-transform: uppercase;
    color: var(--accent); font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, monospace;
  }
  .point p { margin: 0; font-size: 14.5px; line-height: 1.6; color: var(--mute); }
  /* On a phone the page is shorter than the screen, so let the content flow instead of stretching
     the hero down to a footer that is already at the bottom. */
  @media (max-width: 760px) {
    main { flex: 0 0 auto; }
    .points { margin-top: 8vh; }
    .points .wrap { grid-template-columns: 1fr; gap: 26px; }
    .point, .point:first-child, .point:last-child { padding: 0 0 0 16px; border-left: 1px solid var(--line); }
  }

  footer { border-top: 1px solid var(--line); margin-top: auto; }
  footer .wrap {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 20px;
    padding-top: 22px; padding-bottom: 26px; font-size: 12.5px; color: var(--faint);
  }
  footer a { color: var(--mute); text-decoration: none; border-bottom: 1px solid var(--line); }
  footer a:hover, footer a:focus-visible { color: var(--fg); border-color: var(--fg); }
  :focus-visible { outline: 2px solid var(--accent); outline-offset: 3px; border-radius: 4px; }
</style>
</head>
<body>
<div class="glow" aria-hidden="true"></div>
<div class="grid" aria-hidden="true"></div>

<header>
  <div class="wrap">
    <a class="brand" href="/" aria-label="b, home">${MARK}</a>
    <a class="nav-mail mono" href="mailto:me@raygen.dev">me@raygen.dev</a>
  </div>
</header>

<main>
  <div class="wrap">
    <p class="eyebrow mono"><span class="dot" aria-hidden="true"></span>personal agent, for engineers</p>
    <h1>This is the future of<br><span class="second">engineer personal agents.</span></h1>
    <p class="lede">
      b reads your repos, runs your tools, and <b>ships the change</b>, then tells you exactly what it
      did. It lives where your work already happens: Slack, a text, a phone call, your own machines.
    </p>
    <div class="cta">
      <a class="button" href="mailto:me@raygen.dev?subject=b%20personal%20agent">Email me@raygen.dev <span class="arrow" aria-hidden="true">→</span></a>
      <p class="hint mono">no forms. just email.</p>
    </div>
  </div>
</main>

<section class="points">
  <div class="wrap">
    <div class="point">
      <h2>it acts</h2>
      <p>Shells, browsers, deploys, hardware. If a tool can do the job, b can call it, and it shows its work instead of asking you to trust it.</p>
    </div>
    <div class="point">
      <h2>it remembers</h2>
      <p>Notes that outlive a conversation, so you stop re-explaining your setup every morning and it stops asking the same question twice.</p>
    </div>
    <div class="point">
      <h2>it's honest</h2>
      <p>Short replies, no theatre. When it's wrong it says so in five words, and when it doesn't know something it goes and finds out.</p>
    </div>
  </div>
</section>

<footer>
  <div class="wrap">
    <span>b is a personal agent by <a href="mailto:me@raygen.dev">raygen</a>. it runs on Vercel.</span>
    <span class="mono">no cookies, no tracking</span>
  </div>
</footer>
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
