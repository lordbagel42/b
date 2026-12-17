// Tests the public homepage b serves at https://b.raygen.dev/ (agent/channels/home.ts + lib/pages/home-page.ts).
// Four things have to hold: the page shows the replay example, a mailto link, and a GitHub link, it previews
// properly when shared, it claims only `/` and `/robots.txt` so the agent's /eve/v1 routes are never
// shadowed, and it loads nothing from anywhere else.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  AMP_WIDGET_SRC,
  HOME_CACHE_CONTROL,
  HOME_DESCRIPTION,
  HOME_HTML,
  HOME_PATHS,
  headResponse,
  pageResponse,
  ROBOTS_TXT,
} from "../agent/lib/pages/home-page.ts";

test("the page shows a request worked out once, then replayed with no model call, a contact link, and a GitHub link", () => {
  assert.match(HOME_HTML, /<h1>Ask once\. b remembers how\.<\/h1>/);
  assert.equal(HOME_HTML.match(/Which pull requests need my review\?/g)?.length, 2);
  assert.match(HOME_HTML, /replayed Monday’s steps/);
  // The final numbers are in the markup, so the page reads correctly with scripts off or reduced motion.
  assert.match(HOME_HTML, /data-count="9"[^>]*>9<\/b><span>model calls/);
  assert.match(HOME_HTML, /<b>0<\/b><span>model calls/);
  assert.match(HOME_HTML, /prefers-reduced-motion: reduce/);
  assert.equal(HOME_HTML.match(/<a /g)?.length, 2);
  assert.match(HOME_HTML, /<a href="mailto:me@raygen\.dev">me@raygen\.dev<\/a>/);
  assert.match(HOME_HTML, /<a class="source" href="https:\/\/github\.com\/lordbagel42\/b">/);
});

test("the page carries five feature scenes and shows the replay scene without scripts", () => {
  const scenes = [...HOME_HTML.matchAll(/<div class="scene" data-scene="(\w+)"( hidden)?>/g)];
  assert.deepEqual(
    scenes.map((m) => m[1]),
    ["replay", "machines", "voice", "context", "background"],
  );
  assert.deepEqual(
    scenes.map((m) => Boolean(m[2])),
    [false, true, true, true, true],
  );
});

test("the page previews properly: title, one-line description, og and twitter tags", () => {
  assert.match(HOME_HTML, /<title>[^<]+<\/title>/);
  assert.ok(HOME_DESCRIPTION.length <= 90, `description is ${HOME_DESCRIPTION.length} chars`);
  assert.ok(HOME_HTML.includes(`<meta name="description" content="${HOME_DESCRIPTION}">`));
  for (const tag of [
    'property="og:type"',
    'property="og:url"',
    'property="og:title"',
    'property="og:description"',
    'property="og:site_name"',
    'name="twitter:card"',
    'name="twitter:description"',
  ]) {
    assert.ok(HOME_HTML.includes(tag), `missing ${tag}`);
  }
});

test("the page is indexable", () => {
  assert.match(HOME_HTML, /<meta name="robots" content="index,follow">/);
  assert.doesNotMatch(HOME_HTML, /noindex/);
  assert.match(HOME_HTML, /<link rel="canonical" href="https:\/\/b\.raygen\.dev\/">/);
});

test("the page loads nothing from anywhere else but the Amp widget", () => {
  const urls = [...HOME_HTML.matchAll(/https?:\/\/[^"'\s)]+/g)].map((m) => m[0]);
  // The GitHub link is navigation, not a load.
  assert.deepEqual([...new Set(urls)], ["https://b.raygen.dev/", AMP_WIDGET_SRC, "https://github.com/lordbagel42/b"]);
});

test("the page claims only / and /robots.txt, never an /eve route", () => {
  assert.deepEqual([...HOME_PATHS], ["/", "/robots.txt"]);
  for (const path of HOME_PATHS) {
    assert.ok(path === "/" || path === "/robots.txt", `${path} is not one of the two page paths`);
    assert.ok(!path.startsWith("/eve"), `${path} would shadow the agent's own routes`);
  }
});

test("robots.txt invites crawlers to the page and keeps them out of the API", () => {
  assert.match(ROBOTS_TXT, /^User-agent: \*$/m);
  assert.match(ROBOTS_TXT, /^Allow: \/$/m);
  assert.match(ROBOTS_TXT, /^Disallow: \/eve\/$/m);
});

test("a GET returns the HTML and a HEAD returns the same headers with no body", async () => {
  const get = pageResponse(HOME_HTML, "text/html; charset=utf-8");
  assert.equal(get.status, 200);
  assert.equal(get.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(get.headers.get("cache-control"), HOME_CACHE_CONTROL);
  assert.equal(await get.text(), HOME_HTML);

  const head = headResponse("text/html; charset=utf-8");
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(head.body, null);
});

test("the page carries nothing private", () => {
  // It is a public page: no street or phone numbers, no host names, no internal tool or channel names.
  assert.doesNotMatch(HOME_HTML, /\+\d{7,}|\b\d{3}[-.]\d{3}[-.]\d{4}\b/);
  assert.doesNotMatch(HOME_HTML, /satellite|atom\.raygen|executor|hackclub|hack club/i);
});
