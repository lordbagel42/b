---
name: diagnosing-channels
description: "Diagnoses how b receives and answers on each channel in production: Slack, WhatsApp, iMessage and RCS (Photon), SMS (Telnyx), email and webhook events, the website and b's pages, MCP and the eve HTTP API, workers, and routines. Covers where each channel's code lives, how its conversations are identified, what it logs and stores, its known failure modes, and how to reproduce safely. Use when a message got no reply, the wrong reply, a late reply, a broken card, or a page or link misbehaved."
---

# Diagnosing channels

Every channel ends in the same place: an eve session (`wrun_…`) with turns, model steps and tool calls. Find that session, read it as one timeline, then look at the channel-specific evidence below for what happened before the agent got the message and after it replied.

```sh
node scripts/prod.mjs sessions --since 24h --app <app>
node scripts/prod.mjs session <wrun_…> --since 2h
```

The reading-production skill explains the timeline, Axiom and the logs. A message that never produced a session never reached the agent: look at the channel's own logs, its delivery route in Axiom (`['b-logs'] | where ['proxy.path'] startswith "/eve/v1/<route>"`), and the gating rules below.

## Slack (`app` slack, place `slack:<team>:<channel>`)

- Code: `agent/channels/slack.ts`, served at `/eve/v1/slack` through Vercel Connect (`slack/b`). Rendering and live steps: `agent/lib/cards/steps-card.ts`, `steps-stream.ts`, `slack-markdown.ts`. eve's Slack channel is patched (`patches/eve.patch`, listed in `docs/development.md`).
- Sessions: top-level DMs with the owner share one long-lived session (it runs for days; use `--since`), and each thread is its own session. The inbound text is a `<slack_message>` block with `<sender>`, `<thread>` (channel and `ts`) and `<content>`.
- Who gets an answer: only allowlisted people (`repliesAllowed` in `agent/lib/owner.ts`); others get a canned reply and no session. A per-user daily cap applies (`b_slack_spend`, `agent/lib/models/quota.ts`). In threads b already serves, the reply gate (`agent/lib/slack/reply-gate.ts`, on only with `B_REPLY_GATE=1`) can skip a message; it logs `[reply-gate] skip|reply <thread> <ts>: <reason>`. "leave" mutes a thread (`b_slack_thread_control`). `[slack] no reply …` means too many bot messages in a row.
- After the reply: `[slack] dropping completed text part …` means text with no real content was dropped; `[steps] …` warnings mean the live step list couldn't update. `b_slack_outbound` records what b posted and when the owner saw it.
- Reproduce: `pnpm simulate slack '<text>'` shows model selection and dispatch offline; `test/slack-*.test.ts` drive `accept` and the renderers with a mocked Slack and database.

## WhatsApp, iMessage and RCS (`app` whatsapp or imessage, place `photon:<space>`)

- Code: `agent/channels/whatsapp.ts` (named for WhatsApp, but it is Photon for every platform), served at `/eve/v1/photon`, plus `agent/lib/photon*.ts` for Photon's REST API (typing, read receipts, quoting, reactions, email). Env: `PHOTON_PROJECT_ID`, `PHOTON_API_KEY`, `PHOTON_WEBHOOK_SECRET`.
- RCS has no channel of its own: RCS texts from the owner's Android phone arrive through Photon as iMessage from their phone number (`agent/lib/owner.ts`, `agent/lib/outbound.ts`). Treat an "RCS" bug as an `imessage` session. Email reaches b through Photon too, but as an event (`app` events), and b replies to email only with `send_email`.
- Who gets an answer: only the owner's numbers (`B_OWNER_WHATSAPP`, `B_OWNER_IMESSAGE`); anyone else gets a canned reply.
- Delivery: no streaming. Each paragraph b writes is sent as its own text when it completes, narration included, so "b sent five texts" is usually five paragraphs. Logs: `photon_inbound {id,parent,type}` for every inbound message, `photon_attachment` for media (with sniffed type and wait), `photon_store_parent` for swipe-replies, `photon_reaction`, and errors `whatsapp send failed` and `photon post failed, retrying` (5xx retries). `photon_chat` maps each platform and handle to its thread. Chat SDK state lives in `chat_state_*` with key prefix `photon`.
- Reproduce: `test/photon-*.test.ts` cover replies, parents, reactions and voice notes with fixtures. To send through the real line, use `send_message` only with the owner's approval; it reaches a real phone.

## SMS (Telnyx)

Inbound SMS never starts a session: `/eve/v1/telnyx` (`agent/channels/telnyx.ts`, `agent/lib/voice/telnyx-hook.ts`) verifies the Telnyx signature or `?k=` token and forwards a summary to the owner's WhatsApp, logging `telnyx …`. Outbound SMS goes through the `send_message` tool (`agent/lib/outbound.ts`). A missing SMS forward is a webhook problem: check the route's requests in Axiom and `test/telnyx-hook.test.ts`.

## Email and webhooks (`app` events)

`/eve/v1/events/:source` (`agent/channels/events.ts`, bearer `B_EVENTS_TOKEN` or `?token=`) turns any webhook into a turn with event powers; the inbound text starts `[event · source: …]` or `[email · from: …]`. Nothing b writes in that session reaches anyone unless it calls a tool such as `send_message`. Atom device events use `/eve/v1/atom/events` (`agent/channels/atom-events.ts`).

## The website and b's pages

- `https://b.raygen.dev/` and `/robots.txt`: a static homepage from `agent/channels/home.ts` and `agent/lib/pages/home-page.ts` (its HTML lives in code, with a test in `test/home-page.test.ts`).
- `/eve/v1/p/:id`: interactive pages b publishes (`publish_page`), from `agent/channels/pages.ts`, `agent/lib/pages/pages.ts` and `page-app.ts`. Each is a `b_page` row (`session_id`, elements, expiry, taps, call display state); a tap or lookup is posted back into the page's session as a message (`pages` in `b_message`). `/eve/v1/f/:id/:name` serves hosted files from `b_file`.
- `/eve/v1/inspect`: the owner's board inspector, voice clips and 24-hour performance page, behind the `B_BOARD_INSPECTOR_KEY` cookie.
- Diagnose with request records: Axiom `['b-logs'] | where ['proxy.path'] startswith "/eve/v1/p/" | project _time, ['proxy.path'], ['proxy.statusCode']`, or `vercel logs requests -q 'requestPath:"/"'`, which includes status, cache result and user agent. For a page's content, read its `b_page` row with `node scripts/prod.mjs sql`.
- Change and check the look locally: `pnpm dev:local --no-ui` serves the homepage at `http://127.0.0.1:2000/`; open it with agent-browser and screenshot it.

## MCP, the eve HTTP API and evals (`app` mcp, oidc, local-dev, eval)

- `/eve/v1/mcp` (`agent/channels/mcp.ts`, bearer `B_MCP_TOKEN`) is how the owner's coding agents talk to b: in Amp, `import { agent_start, agent_get } from "b"` through code_exec runs a real owner turn in production. Use it to reproduce a bug end to end only with the owner's approval.
- `/eve/v1/*` session API (`agent/channels/eve.ts`) accepts `B_EVAL_TOKEN` (the owner, with tool stubs and agent info allowed), b's own project OIDC token from another environment (the owner's coding agent), and `localDev()` on localhost. `GET /eve/v1/session/<wrun_…>/stream?follow=false` with `B_EVAL_TOKEN` is the event source `prod.mjs session` reads.

## Workers (`app` worker and worker-report)

`agent/tools/workers.ts` starts a worker: a copy of b in its own session on `agent/channels/workers.ts`. When a worker's turn ends, `/eve/v1/workers/deliver` posts its report into the origin session as a `worker-report` message; reports from calls, MCP and events go to the owner's Slack DM instead. State: `b_worker` (status, `session_id`, `origin_session`), `b_worker_step`, `b_worker_input`, `b_worker_report`, and the Slack card tables. The origin's timeline lists its workers; run `session` on a worker's `session_id` for its own work. A report that never arrived usually shows as a worker stuck in `working` or `waiting`.

## Routines and schedules (`app` routine)

`agent/schedules/routines.ts` fires routines; each run is a fresh session on `agent/channels/routine-runs.ts` whose final reply is saved to Blob and never posted (only a log line; a routine that tells the owner something does it from its task with `send_message`). Code schedules through `agent/lib/routines/owner-run.ts` set `postReply` and their final reply goes to the owner's Slack DM, unless it is exactly "nothing open". `b_routine_run` records each run (`ok`, `note`, `delivery`, `delivery_error`, and `destination` for legacy rows), and `routine_run` log lines track them. Markdown schedules (`agent/schedules/*.md`) run as the app, without owner tools; owner work goes through `agent/lib/routines/owner-run.ts`.
