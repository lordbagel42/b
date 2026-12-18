# Working on b

## Checks

After `pnpm install --frozen-lockfile`, run `pnpm verify` in a clean POSIX shell for the TypeScript, unit test and Eve build checks. The [offline examples](../README.md#simulate-a-turn-offline) need only installed dependencies and Node 24. The fixture database exercises the selected queries, not Postgres schema creation, concurrency or pgvector.

```sh
pnpm exec tsx --test test/simulate.test.ts
pnpm lint
pnpm format scripts/simulate.mjs test/simulate.test.ts
pnpm format:check scripts/simulate.mjs test/simulate.test.ts
```

Lint runs Oxlint. Pass paths to Prettier to avoid unrelated formatting changes. Both use pinned `pnpm dlx` tools and need registry access on a cold cache; neither runs inside `verify` or `simulate`.

[Python CI](../.github/workflows/python.yml) checks the standalone apps separately. To reproduce with Python 3.13 and uv:

```sh
python3 -m compileall -q phone speaker missioncontrol
uvx ty@0.0.16 check --ignore unresolved-import phone speaker missioncontrol
```

These checks don't start a client or import hardware drivers. Missing imports are ignored because CI does not install the audio and GUI stacks; check their compatibility on the target machine.

## Run b locally

`pnpm dev:local` runs b with real models (through AI Gateway, using a development token minted from `VERCEL_TOKEN`) and a throwaway Postgres with pgvector kept in `.eve/pglite`. Add `--no-ui` for just the server on port 2000, then talk to it with `node_modules/.bin/eve remote connect -u http://127.0.0.1:2000`, read its traces with `node_modules/.bin/eve traces show`, run `pnpm eval --url http://127.0.0.1:2000`, or phone it with `B_VOICE_TOKEN=local node scripts/fake-call.mjs --url ws://127.0.0.1:2000 <audio>`. Memory, Slack and Photon delivery and owner connections stay off locally.

## Debug production

`node scripts/prod.mjs` reads production without changing it. `sessions` lists recent conversations on every channel, `session <wrun_…>` prints one as a timeline from eve's session events, transcripts, timings and logs, `call latest --audio /tmp/call` adds a call's clips and a stereo recording, `errors` groups the last hour's warnings and errors, `deploys` shows what is live, and `sql "…"` runs a read-only query. It needs `VERCEL_TOKEN` and `B_EVAL_TOKEN`. Logs and spans from 2026-12-15 on are also in Axiom (`b-logs`, `b-traces`). Agents get the full workflow from the skills in [.agents/skills](../.agents/skills): `reading-production`, `diagnosing-channels`, `diagnosing-calls` and `developing-on-eve`.

## Runtime configuration

Keep real values out of tests, fixture traces and version control. Use separate development accounts and databases. A preview is not an isolation boundary for every table. Configure only the services you intend to run:

| Area                                   | Configuration and owner                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Data and models                        | `POSTGRES_URL` points to Postgres with pgvector for hybrid recall. `AI_GATEWAY_API_KEY` is for Gateway access outside managed authentication. `B_CONTEXT_BUDGET_TOKENS` controls compaction; `B_ULTRAFAST_OFF_UNTIL` temporarily disables the fast route. See [model selection](../agent/lib/models/model-selection.ts).                                                                                                                                    |
| Slack and owner                        | [Slack](../agent/channels/slack.ts) uses Vercel Connect. `B_OWNER_SLACK_ID` identifies the owner, **not** the app's `B_SLACK_BOT_USER_ID`. [Owner identity](../agent/lib/owner.ts) also reads `B_OWNER_WHATSAPP`, `B_OWNER_IMESSAGE` and `B_OWNER_SMS`.                                                                                                                                                                                                     |
| Messaging                              | `PHOTON_PROJECT_ID`, `PHOTON_API_KEY` and optionally `PHOTON_API_URL` configure Photon. `B_OUTBOUND_ALLOWLIST` covers additional WhatsApp/iMessage recipients, not Slack or SMS. Telnyx uses `TELNYX_API_KEY`, `TELNYX_NUMBER`, `TELNYX_PUBLIC_KEY` and `B_TELNYX_HOOK`.                                                                                                                                                                                    |
| Memory                                 | `B_MEMORY_REPO` is the separate GitHub owner/repo; `B_MEMORY_BRANCH` defaults to `main`. [Memory files](../agent/lib/memory/memory-repo.ts) use the project's GitHub app connection. Use a disposable repo for development.                                                                                                                                                                                                                                 |
| Voice                                  | `B_VOICE_TOKEN` must match the voice client. Set `B_VOICE_URL` on the bridge or `B_SPEAKER_URL` on the speaker **before** starting them; defaults point to a live service. Outbound calls use `PBX_CALLS_URL` and `PBX_CALLS_TOKEN`.                                                                                                                                                                                                                        |
| Paired machines and stored credentials | [Satellites](../agent/lib/satellites/satellites.ts) use Cloudflare settings (`CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_ZONE_ID`, `CLOUDFLARE_API_TOKEN`, `B_ACCESS_POLICY_ID`, `B_ACCESS_CLIENT_ID`, `B_ACCESS_CLIENT_SECRET`). `B_SECRET_KEY` is the hex satellite encryption key; `B_CREDENTIALS_KEY` is a separate base64-encoded 32-byte key for [credentials](../agent/lib/atlas/credentials.ts). Replacing keys without migrating ciphertext loses access. |

Find additional feature-specific reads with `rg -o 'process\.env\.[A-Z0-9_]+' agent | sort -u`. This lists source references, not environment values.

## Who owns a table?

Every module opens Postgres through [db.ts](../agent/lib/db.ts): one pool per process, and each module's schema runs once per process under its own key. The module that declares a table is the only place its schema lives. Change the owning module, not a reader. Keep DDL idempotent and compatible with older processes during a rollout: `create table if not exists` alone does not add a column to existing installations. Test migrations against a disposable Postgres instance, never the configured live database.

| State                         | Tables                                                                                                                                                                | Owner under `agent/lib/`                                                                                                                                                  |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Conversations                 | `b_transcript`, `b_message`                                                                                                                                           | `memory/transcripts.ts`, `messages.ts`                                                                                                                                    |
| Memory and recall             | `memory_bge_base_v15`, `memory_blob`, `b_recall_use`, `journal_flush`, `b_dream_progress`                                                                             | `memory/bge.ts`, `memory/note-cache.ts`, `memory/recall-use.ts`, `memory/journal.ts`, `memory/dream-progress.ts`. The notes themselves live in the memory Git repository. |
| Shortcuts and learning        | `ability_phrase`, `ability_run`, `b_learn`                                                                                                                            | `abilities/abilities.ts`, `abilities/learn-queue.ts`                                                                                                                      |
| Workers                       | `b_worker`, `b_worker_card`, `b_worker_step`, `b_worker_input`, `b_worker_report`                                                                                     | `workers/workers.ts`. Eve owns the sessions.                                                                                                                              |
| Routines and follow-up        | `b_routine`, `b_routine_run`, `b_routine_pause`, `b_routine_action`, `b_notification_policy`, `b_notice`, `b_notification_phone_cooldown`, `b_commitment_interaction` | `routines/routines.ts`, `routines/notifications.ts`, `routines/commitments.ts`. Eve owns schedule execution.                                                              |
| Calls                         | `b_call_end`, `b_unsent_promise`, `b_phone_opening`, `b_voice_archive`                                                                                                | `voice/call-ends.ts`, `voice/voice-archive.ts`                                                                                                                            |
| Slack and texting             | `b_slack_outbound`, `b_bug_reaction`, `b_slack_spend`, `photon_chat`, `b_file`; `b_slack_thread_control`                                                              | `slack/slack-outbound.ts`, `slack/bug-reaction.ts`, `models/quota.ts`, `photon/photon-chats.ts`, `photon/hosted-files.ts`; `channels/slack.ts`                            |
| Satellites and event sources  | `satellite`, `satellite_binding`, `satellite_activity`, `satellite_helper`, `satellite_trace`, `event_source`, `source_event`, `source_filter`                        | `satellites/satellites.ts`, `satellites/satellite-live.ts`, `satellites/sources.ts`                                                                                       |
| Atlas and credentials         | `atlas_thing`, `atlas_change`, `atlas_run`, `ha_event`, `b_credential`, `b_connect_token`                                                                             | `atlas/atlas.ts`, `atlas/home-events.ts`, `atlas/credentials.ts`, `connect-tokens.ts`                                                                                     |
| Pages, reports and operations | `b_page`, `b_page_request`, `b_report`, `b_self_improvement_report`, `b_performance`, `b_task_migrated`                                                               | `pages/pages.ts`, `reports.ts`, `models/performance.ts`, `mission-control/board.ts`                                                                                       |

Production also holds `memory_chunk` (the pre-BGE embedding index) and `b_repair` (the removed repair factory). No code reads either.

## Eve patch inventory

[pnpm-workspace.yaml](../pnpm-workspace.yaml) applies [one patch](../patches/eve.patch) to Eve (locked at 1.10.0). Multiple peer snapshots in the lockfile do not represent separate patches. Paths below are relative to Eve's `dist/src/`.

| Files                                                                           | Behavior to preserve on upgrade                                                                                                                                                                 |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `execution/catalog/catalog-tools.js`                                            | Catalog call schema requires a name and input object, including `{}` for a no-argument tool.                                                                                                    |
| `execution/hitl/intake.js`, `harness/hitl/sign-ins.js`                          | Steering with another message can withdraw a pending sign-in without treating it as a refusal; a later attempt can prompt again.                                                                |
| `execution/session/{entry,owner-boot,timeout-control,timeout,workflow-host}.js` | Direct personal chats have a three-hour idle limit and 24-hour absolute cap across handoffs. Other sessions retain the normal timeout. See [timer tests](../test/chat-session-timeout.test.ts). |
| `public/channels/slack/{api,interactions,slackChannel}.js`                      | Top-level DMs share a conversation while threads stay separate, including proactive sends to a DM without a thread; status updates and interaction routing respect DM context.                  |
| `public/channels/slack/{interactions,slackChannel}.js`, `slackChannel.d.ts`     | `onShortcut` gets the same `send` as `onEvent`, which the "Send to b" shortcut uses ([save-reaction](../agent/lib/slack/save-reaction.ts)).                                                     |
| `runtime/connections/authorization-callback-page.js`                            | The page a sign-in lands on is b's: dark, b's logo, and it says b confirms in the chat instead of asking the person to check.                                                                   |
| `public/channels/slack/{connections,defaults,sign-in-cancel}.js`                | Deliver sign-ins privately, settle or remove prompts, and distinguish cancellation from failed authorization.                                                                                   |

Before upgrading, compare `rg '^diff --git' patches/eve.patch` with this list. Drop a change only after confirming equivalent upstream behavior. Refresh the patch and lock together, reinstall frozen, then run `pnpm verify`. The install checks applicability; tests still need to cover the behavior.
