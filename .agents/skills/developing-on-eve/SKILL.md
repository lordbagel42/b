---
name: developing-on-eve
description: "Develops and tests b on the eve framework: running b locally with real models and a throwaway database, talking to it, reading local traces, running evals and offline simulations, testing channels and tools with fixtures, reading eve's session events and docs, and inspecting the deployed agent. Use when building or changing b's channels, tools, instructions, schedules or eve integration, or when a change needs to be tried before it ships."
---

# Developing on eve

b is an eve app: `agent/` holds its definition (`agent.ts`, `instructions*`, `channels/`, `tools/`, `schedules/`, `skills/`, `subagents/`, `instrumentation/`, `hooks/`, `connections/`), and eve compiles and runs it. Read the installed docs, not memory: `node_modules/eve/docs/README.md` maps each task to its page, and `docs/API-INDEX.md` lists every `eve/*` export. b patches eve (`patches/eve.patch`); `docs/development.md` lists what each patched file must keep doing.

## Pick the cheapest check that exercises the change

1. Unit tests: `pnpm exec tsx --test test/<name>.test.ts`. Tests import the module under test after setting `process.env`, and mock `pg.Pool.prototype.query` and `globalThis.fetch` with `t.mock.method`; copy the nearest existing test (`test/slack-channel.test.ts`, `test/voice-stream.test.ts`, `test/photon-reply.test.ts`). `pnpm test` runs them all with only placeholder env.
2. Offline turns: `pnpm simulate slack '<text>'`, `simulate routine <name>`, `simulate worker --scenario <name>`, `simulate voice --scenario <name>` print a JSON trace of model selection, dispatch and state changes with the network denied (`scripts/simulate.mjs`).
3. A local b with real models: `pnpm dev:local` (below).
4. Evals: `pnpm eval --url http://127.0.0.1:2000 [evalId]` against the local server, or `EVE_EVAL_AUTH_TOKEN=$B_EVAL_TOKEN pnpm eval --url https://b.raygen.dev` against production as the owner with stubbed tools (`evals/*.eval.ts`, stubs in `evals/fixtures.ts`).
5. Before committing: `pnpm verify` (typecheck, tests, a local eve build, as CI runs it), `pnpm lint`, and `pnpm format <changed files>`. Pass only the files you changed to `pnpm format`; on a whole doc it reflows unrelated lines.

Pushing to `main` deploys b to production through Vercel, so pushing is a release; follow the repository's approval rules for it.

## Run b locally

```sh
pnpm dev:local                 # the eve TUI: type to b
pnpm dev:local --no-ui         # just the server on http://127.0.0.1:2000
```

`scripts/dev.mjs` starts an in-process Postgres with pgvector (PGlite, kept in `.eve/pglite`; `B_DEV_DB=memory://` starts empty), mints a development Vercel OIDC token from `VERCEL_TOKEN` so AI Gateway serves real models, Fish speech and transcription, fills placeholders for Photon, and runs `eve dev` with any extra arguments. It reads and writes no production data. b's tables create themselves on first use.

What works locally: turns with real models and tools that need no account, the website, pages, the voice socket (`B_VOICE_TOKEN=local node scripts/fake-call.mjs --url ws://127.0.0.1:2000 <audio>`), evals and the session API. What doesn't: memory (`B_MEMORY_REPO` unset; point it at a disposable repo to test memory), Slack and Photon delivery (they need their webhooks; test those with fixtures), Home Assistant and other owner connections, and the Daytona sandbox. Never point a local run at production's `POSTGRES_URL`.

Talk to the local server from another shell, and read what happened:

```sh
node_modules/.bin/eve remote connect -u http://127.0.0.1:2000 --print "reply with just pong"
node_modules/.bin/eve traces list          # local traces, newest first
node_modules/.bin/eve traces show [trace]  # span tree with models, tokens, cost and errored spans
```

Local session IDs look like `session_01…`. The same session API serves `POST /eve/v1/session` and `GET /eve/v1/session/<id>/stream?follow=false` on localhost without auth.

## eve's session events

A session's stream is a list of facts, which `node scripts/prod.mjs session` turns into a timeline (see the reading-production skill). The ones that matter:

- `delivery.admitted` (channel and principal), `delivery.consumed` (the text parts the turn received), `delivery.settled` (`handled` or not).
- `turn.started` / `turn.settled` (outcome and reply part IDs).
- `model.requested`, `model.started` (`modelId`, attempt), `model.settled` (`finishReason`, outcome), `usage.recorded` (tokens).
- `call.requested` (tool name, label, input), `call.started`, `call.settled` (outcome, output, or `error.code` and `error.message`).
- `content.completed` with `phase` `narration` (text written before a tool call) or `reply`.
- `context.started` / `context.settled` (compaction, with the token count that triggered it), `session.started` (eve version and the deployed commit), `session.ended`.

Instrumentation in `agent/instrumentation/` receives the same events (`defineInstrumentation`); `performance.ts` there writes `b_performance`, `model-calls.ts` logs `model_call`, and `pre-model.ts` logs `pre_model`. Read `node_modules/eve/docs/observability/` before adding one.

## The deployed agent

```sh
node_modules/.bin/eve remote info -u https://b.raygen.dev -H "Authorization: Bearer $B_EVAL_TOKEN" --json   # what is deployed: tools, channels, model routing
node scripts/prod.mjs deploys                                                                                # which commits are live
```

`eve info` prints the local app's compiled shape (instructions, skill, tool, subagent and schedule counts, the session routes); set `PHOTON_PROJECT_ID`, `PHOTON_API_KEY` and `POSTGRES_URL` to placeholders first, because some channel modules refuse to load without them. `eve remote connect -u https://b.raygen.dev` with `B_EVAL_TOKEN` opens a real owner session in production; ask before using it.

## Where to change behavior

The README's "Where to change behavior" section maps features to files (channels, instant dispatch in `agent/agent.ts` and `agent/lib/abilities/dispatch.ts`, memory, workers, routines, devices). Keep database and network imports inside the functions that use them: the workflow bundle can't include Node builtins at module scope, and it keeps cold starts small. A table belongs to the module that creates it (`docs/development.md`); change that module and keep its DDL idempotent. When a change targets a channel, the diagnosing-channels skill lists its tables, logs and tests.
