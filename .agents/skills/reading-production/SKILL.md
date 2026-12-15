---
name: reading-production
description: "Reads b's live production state for debugging: any conversation as one timeline from eve's session events, Postgres and logs; grouped errors; deployments; Axiom traces and logs; Vercel runtime logs and agent runs; and the database, all read-only. Use when investigating a bug, slowness or odd behavior that happened in production on any channel, checking what is live, or answering a question about b's real data."
---

# Reading production

b runs on Vercel as project `prj_hryHLzSn6mRbsQVKPFrPHR51G0Fc` in team `team_sQqIIVtfELXBYG1ZY4aHqpDb` (`raygen`), at `https://b.raygen.dev`, with state in a Neon Postgres database. In an orb, `VERCEL_TOKEN` and `B_EVAL_TOKEN` are set and reach everything here. Everything in this skill only reads; production writes, deployments and env changes need the owner's approval, and so does sending b a message (it runs a real owner turn).

An eve session ID is also the Vercel agent run ID and Axiom's conversation ID (`wrun_…`). Logs, spans, database rows and eve's own event stream all carry it, so find it first and join on it.

## Start with the timeline

```sh
node scripts/prod.mjs sessions --since 24h [--app slack]   # find the conversation
node scripts/prod.mjs session <wrun_…|latest> [--app whatsapp] [--full]
node scripts/prod.mjs errors --since 1h                    # is anything broken right now?
node scripts/prod.mjs deploys                              # which commit is live
node scripts/prod.mjs sql "select …"                       # anything else, read-only
```

`--app` takes `b_transcript.app`: `slack`, `whatsapp`, `imessage`, `voice`, `mcp`, `routine`, `worker`, `worker-report`, `events`, `local-dev`, `oidc`. For channel-specific clues, load the diagnosing-channels skill; for calls, diagnosing-calls.

`session` prints a JSON summary and then every event on one clock:

- `IN`/`OUT`: what reached the agent and what it replied. `says` is narration written before a tool call. `IN` shows the text inside `<content>` when the channel wrapped it; `--full` shows whole messages and tool inputs.
- `model <id> <finishReason> <ms>`: one model step. `b/dispatch` means a saved phrase ran with no model call. The duration runs until the step settles, so a step that called tools includes the tool time; the `tool` line has the tool alone.
- `tool <name> <input>` when called, then `tool <name> completed in <ms>` or `FAILED <name> failed … <error>`.
- `turn turn_N completed in <ms>`, and `eve` lines for session start (with the deployed commit), compaction and session end.
- `timing pre_model|recall`: b's own setup before the first model call, from `b_performance`.
- `log`: b's structured log lines for this session. `WARN`/`ERROR` lines cover the whole deployment in that window, not only this session.
- `ability`: `ability_run` rows in the window (dispatch, run, skipped learning). That table has no session column, so these can belong to a concurrent conversation.
- `worker`: workers this session started.

The summary counts turns, models used, tool calls and failures, tokens, `firstTextMs` (turn start to the first text b produced, per turn), and `modelSelects.dispatch` against `total`.

Sources and their reach: eve's session stream keeps about five days (older sessions return 410), and those fall back to `b_transcript` text plus `b_performance` timing. Vercel runtime logs keep about one day. `b_performance` keeps 7 days, call clips 30 days, and `b_transcript` goes back to 2026-12-09. Axiom holds everything from 2026-12-15 on.

## Axiom: history, aggregates and spans

Vercel drains send every log line to dataset `b-logs` and every OTel span to `b-traces` (org `bagel-w3ue`). Query them with the Axiom MCP through code_exec: `import { queryDataset, getDatasetFields, checkMonitors } from "axiom"`, then `await queryDataset({ apl })`, which returns CSV. Use the MCP for every Axiom read; `AXIOM_B_DRAIN_TOKEN` in the environment is the drains' ingest-only token and can't query. Reach for Axiom when a question spans many sessions, needs history older than Vercel's one day of logs, or needs span-level detail; use `prod.mjs session` for one conversation.

Span shapes in `b-traces`:

- `invoke_agent b`: one turn. `['attributes.gen_ai.conversation.id']` is the session. Custom attributes live in a map, read as `['attributes.custom']['agent.channel.name']` (`slack`, `voice-stream`, `mcp`, `routine-runs`, `workers`, …), `agent.turn.id`, `agent.turn.outcome`, `agent.session.origin`, `vercel.session_id`, and `agent.channel.delivery.input` (the raw inbound payload).
- `agent.step`: one model step, with `['attributes.custom']['agent.model.id']` (`dispatch` for instant dispatch) and `gen_ai.usage.cost`. `chat <model>`: the provider call, with `attributes.gen_ai.input.messages` and `output.messages`.
- `execute_tool <name>` (abilities are `do_*`), `search_memory`, `upsert_memory`, and Vercel's `workflow.*`/`world.*` spans. Tool spans don't mark failures; use the session timeline for those.

`b-logs` has Vercel's fields (`level`: `info`/`warning`/`error`, `message`, `requestId`, `traceId`, `deploymentId`, `proxy.path`, `proxy.statusCode`, `proxy.method`) and b's structured lines in `message`.

Queries that work (APL `duration/1ms` gives milliseconds; `replace_regex` takes the text last; there is no `datetime_utc_to_local`):

```
['b-traces'] | where _time > ago(1d) | where ['attributes.gen_ai.conversation.id'] == "wrun_…" | project _time, name, ms=duration/1ms | order by _time asc
['b-traces'] | where _time > ago(1d) and name == "invoke_agent b" | summarize turns=count(), p50=percentile(duration/1ms, 50), p95=percentile(duration/1ms, 95) by channel=tostring(['attributes.custom']['agent.channel.name'])
['b-traces'] | where _time > ago(1d) and name == "agent.step" | summarize steps=count() by model=tostring(['attributes.custom']['agent.model.id'])
['b-traces'] | where _time > ago(1d) and ['status.code'] == "ERROR" | summarize n=count() by name, msg=substring(tostring(['status.message']), 0, 80)
['b-logs'] | where _time > ago(6h) and level in ("error", "warning") and not(message startswith "(node:") | extend shape=substring(replace_regex(@"[0-9a-f]{8,}|\d+", "N", message), 0, 100) | summarize n=count(), last=max(_time) by level, shape | order by n desc
['b-logs'] | where _time > ago(1d) and isnotempty(['proxy.path']) | summarize n=count(), errors=countif(['proxy.statusCode'] >= 500) by path=tostring(split(['proxy.path'], "?")[0]) | order by n desc
['b-logs'] | where message startswith "memory_recall " | extend j=parse_json(substring(message, 14)) | summarize p50=percentile(todouble(j.totalMs), 50)
```

The owner's dashboards (Mission Control, Models, Response-time anatomy, Tools/memory/routines, Platform) and 12 monitors are in Axiom; `checkMonitors` shows which are firing. Node's stderr warnings arrive as `error` level, so filter `message startswith "(node:"` out of error counts.

## Vercel: raw logs, spans and deployments

- Runtime logs: `pnpm dlx vercel@69.1.0 logs --token "$VERCEL_TOKEN" --scope team_sQqIIVtfELXBYG1ZY4aHqpDb -p prj_hryHLzSn6mRbsQVKPFrPHR51G0Fc --since 2h -n 2000 --json`, with `-q 'wrun_…'` for one session or `-q 'level:warn'`. Records use `warn` although the CLI's help says `warning`, and the CLI has no `--source` flag; filter in `-q`. `vercel logs requests -q 'requestPath:"/"'` gives edge requests with status and user agent, and `vercel logs function-invocations` gives durations and cold starts.
- Agent runs and spans: in code_exec, `import { list_agent_runs, get_agent_run_trace, get_agent_run, get_project_trace, get_runtime_errors } from "vercel"` with the team and project IDs. These exist only behind tool_search and code_exec.
- Deployments: `node scripts/prod.mjs deploys`, or `list_deployments`. Log lines carry `deploymentId`, and the session timeline's first `eve` line names the commit the session started on.

## Structured log lines

These start with a name and then JSON; most carry `session` and `turn`. `model_select` (the model the resolver chose; `dispatch` means a saved phrase), `model_call` (one provider call with `durationMs`, tokens and `generationId`), `model_ttft`, `model_fallback`, `pre_model` (setup phases), `memory_recall`, `memory_fill`, `ability_phrase` (the phrase dispatch looked up), `learn`, `sign_in`, `routine_run`, `journal_saved`, `photon_inbound`, `photon_attachment`, `photon_reaction`, `photon_store_parent`, `report_local`, `telnyx`. Slack's reply gate logs `[reply-gate] <action> <thread> <ts>: <reason>`. eve's own warnings start with `[eve:<area>]`, for example `[eve:harness.tool-loop] tool execution failed` or `[eve:execution.sandbox]`.

## Tables

`docs/development.md` ("Who owns a table?") maps every table to the module that writes it. `b_transcript` holds every conversation (`session_id`, `app`, `place`, `role`, `author`, `text`); `b_message` logs inbound messages and replies by channel; `b_performance` holds timings (`turn_key` = `["wrun_…","turn_N"]`); `ability_run` and `ability_phrase` hold instant dispatch and learning. Join on indexed columns and time windows: a correlated subquery over `b_performance` or `b_transcript` hits the 20-second statement timeout.

## Secrets

`GET /v10/projects/<project>/env` lists variables without values. `GET /v1/projects/<project>/env/<id>` returns an `encrypted` variable's value, which is how the scripts get `POSTGRES_URL`. `sensitive` variables such as `B_VOICE_TOKEN` and `B_BOARD_INSPECTOR_KEY` never come back, and `vercel env pull` doesn't write their real values; orbs have `B_VOICE_TOKEN`, `B_EVAL_TOKEN` and `B_MCP_TOKEN` as Amp secrets. Use values in commands without printing them.

## Confirming a cause

Find the cause in the failing case's own events or rows, not only in a fresh reproduction. To reproduce, prefer the developing-on-eve skill's local server and offline tools over production. An unpromoted debug build (`pnpm dlx vercel@69.1.0 deploy --prod --skip-domain -e 'DEBUG=workflow:*'`) runs with production's database and secrets, so its turns are real; it is a deployment, so ask first.
