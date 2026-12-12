// The public homepage at https://b.raygen.dev/, served by agent/channels/home.ts in place of eve's
// default "eve" landing page.
//
// It replaces exactly two paths, `/` and `/robots.txt`, and nothing else: the agent's own API lives
// under /eve/v1/* (Slack, WhatsApp, voice, reports, events) and must not be shadowed, redirected or
// rewritten. HOME_PATHS is exported so test/home-page.test.ts can assert that.
//
// One sentence on a page: the headline and one line asking for an email. No cards, no borders, no
// gradients, no icons, no external requests (system fonts only). Plain HTML and CSS in a string, so
// there is no build step either. Keep it public: no phone numbers, no host names, no internal tools.

export const HOME_PATHS = ["/", "/robots.txt"] as const;

export const HOME_TITLE = "b · the future of engineer personal agents";

export const HOME_DESCRIPTION =
  "a personal agent for engineers. email me@raygen.dev to learn more.";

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
<style>
  :root {
    color-scheme: dark;
    --bg: #08090a;
    --fg: #f2f3f5;
    --dim: #8d939b;
    --faint: #3f444b;
    --accent: #d6ff3f;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100dvh;
    display: flex;
    flex-direction: column;
    background: var(--bg);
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
    gap: clamp(26px, 4vh, 46px);
    padding: 14vh 24px;
    text-align: center;
  }
  h1 {
    margin: 0;
    max-width: 22ch;
    font-size: clamp(2.1rem, 6.2vw, 4.6rem);
    line-height: 1.06;
    letter-spacing: -0.03em;
    font-weight: 500;
    text-wrap: balance;
  }
  .mail {
    margin: 0;
    font-size: clamp(1rem, 1.4vw, 1.2rem);
    color: var(--dim);
  }
  a {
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
    font-size: 11.5px;
    letter-spacing: 0.06em;
    color: var(--faint);
  }
  @media (max-width: 760px) {
    main { padding: 10vh 22px; }
  }
</style>
</head>
<body>
<main>
  <h1>This is the future of engineer personal agents.</h1>
  <p class="mail">email <a href="mailto:me@raygen.dev">me@raygen.dev</a> to learn more.</p>
</main>
<footer>b · raygen</footer>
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
