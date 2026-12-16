import { defineChannel, GET, HEAD } from "eve/channels";

import { HOME_HTML, pageResponse, headResponse, ROBOTS_TXT } from "../lib/pages/home-page.js";

// The public homepage at https://b.raygen.dev/ and its robots file, in place of eve's default landing
// page. eve routes `GET /` and `HEAD /` through a framework default channel named `home`; authoring
// this file replaces it, which is why the homepage needs no rewrite or redirect in vercel.json.
//
// Only these two exact paths are claimed. The agent's own routes under /eve/v1/* (Slack, WhatsApp,
// voice, events, reports, sign-in callbacks) are untouched: no redirect, no auth change, no catch-all.
const HTML = "text/html; charset=utf-8";
const TEXT = "text/plain; charset=utf-8";

export default defineChannel({
  routes: [
    GET("/", async () => pageResponse(HOME_HTML, HTML)),
    HEAD("/", async () => headResponse(HTML)),

    GET("/robots.txt", async () => pageResponse(ROBOTS_TXT, TEXT)),
    HEAD("/robots.txt", async () => headResponse(TEXT)),
  ],
});
