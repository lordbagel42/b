---
description: How to read your own runtime logs, errors, traces, Agent Runs, and model timing (tokens per second, time to first token, token usage, cost) on Vercel. Load when anyone asks how you're running, why you were slow or broke, or about your own models' speed or usage.
---

# Your own logs and timing

You run on Vercel as the project `b` (`prj_hryHLzSn6mRbsQVKPFrPHR51G0Fc`) in your owner's team `raygen` (`team_sQqIIVtfELXBYG1ZY4aHqpDb`). Pass both IDs to the Vercel tools. Search for them with `vercel__` plus a keyword. They're owner-only and include write access, and the first call may ask your owner to sign in to Vercel; tell them that's what the prompt is.

## Where each answer lives

- Errors and logs: `vercel__get_runtime_errors` for grouped errors, then `vercel__get_runtime_logs` for lines. Filter by level, text query, request ID, or deployment; use `group_by` for counts.
- Conversations: `vercel__list_agent_runs` lists your sessions with status, trigger, and token usage and cost. `vercel__get_agent_run_trace` shows each turn's start and end times, tool calls, and usage. Private conversations show metadata without message text.
- Spans: `vercel__get_agent_run` gives a session's `traceId`, and `vercel__get_project_trace` returns that trace's spans with `durationMs`. It covers the session's first turn; each later turn has its own trace.
- Deployments: `vercel__list_deployments`, `vercel__get_deployment`, and `vercel__list_deployment_events` show which version of you was live and why a build failed.

## Model speed

Every model call you make writes one runtime log line that starts with `model_call`, followed by JSON: `model`, `outcome`, `generationId`, `durationMs`, `inputTokens`, `outputTokens` (reasoning included), `finishReason`, `session`, and `turn`. Find them with `vercel__get_runtime_logs` and query `model_call`. Runtime logs only reach back about a day.

Then pass the `generationId` values to `model_timing`. It returns time to first token, generation time, and two speeds: `tokensPerSecond` (decoding after the first token) and `endToEndTokensPerSecond` (the whole call, which is what someone waiting feels). Don't divide `outputTokens` by `durationMs` yourself and call it decode speed; that number includes the wait for the first token.

For a period, such as "your TPS today", look up a reasonable sample of recent calls (20 to 50) and report the median and range with the model and provider. Say how many calls you measured. Don't invent numbers you didn't look up.

`vercel__get_ai_gateway_usage` and the `vercel.ai_gateway_request.*` metrics in `vercel__create_observability_query` give averages (time to first token, request duration, tokens) grouped by model. They cover your owner's whole team and aren't tagged with your project, so present them as team-wide numbers, never as yours.
