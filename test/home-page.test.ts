// Tests the public homepage b serves at https://b.raygen.dev/ (agent/channels/home.ts + lib/home-page.ts).
// Three things have to hold: the page says what it is meant to say and asks for the email, it previews
// properly when shared, and it claims only `/` and `/robots.txt` so the agent's /eve/v1 routes are
// never shadowed.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  HOME_CACHE_CONTROL,
  HOME_DESCRIPTION,
  HOME_HTML,
  HOME_PATHS,
  headResponse,
  pageResponse,
  ROBOTS_TXT,
} from "../agent/lib/home-page.ts";

test("the homepage states the message and the one call to action", () => {
  const html = HOME_HTML;
  assert.match(html, /This is the future of/);
  assert.match(html, /engineer personal agents\./);
  assert.match(html, /href="mailto:me@raygen\.dev/);
  assert.match(html, /Email me@raygen\.dev/);
});

test("the homepage previews properly: title, description, og and twitter tags", () => {
  assert.match(HOME_HTML, /<title>[^<]+<\/title>/);
  assert.match(HOME_HTML, new RegExp(`<meta name="description" content="${HOME_DESCRIPTION.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}">`));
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

test("the homepage is indexable", () => {
  assert.match(HOME_HTML, /<meta name="robots" content="index,follow">/);
  assert.doesNotMatch(HOME_HTML, /noindex/);
  assert.match(HOME_HTML, /<link rel="canonical" href="https:\/\/b\.raygen\.dev\/">/);
});

test("the homepage claims only / and /robots.txt, never an /eve route", () => {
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
