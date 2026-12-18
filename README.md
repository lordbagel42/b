# b

b is a personal assistant built on [eve](https://eve.dev). You can start work in chat or over the phone, leave it running in a worker, and get the result back in the conversation. Satellites run jobs on paired machines.

## Verify a checkout without live accounts

Use Node 24 and pnpm 12.0.0, matching [CI](.github/actions/setup/action.yml). In a clean shell:

```bash
pnpm install --frozen-lockfile
pnpm verify
```

`pnpm verify` runs typecheck, the full test suite and a local Eve build with Photon and Postgres placeholders, just like [CI](.github/workflows/check.yml). `pnpm test` starts with only `PATH` and those placeholders, even on Vercel. Set any other fixtures before importing the module under test. To run a single test in a clean shell use `pnpm exec tsx --test test/model-fallback.test.ts`. The hosted build still uses the project's deployment settings.

## Simulate a turn offline

```bash
pnpm simulate slack 'turn off the lights'
pnpm simulate routine morning-briefing
pnpm simulate worker --scenario cancel-failed
pnpm simulate voice --scenario missed-outbound
```

Each command prints a JSON trace, not a live preview. The [simulator](scripts/simulate.mjs) runs with network access denied, a fixed clock, fixture identities and an in-memory database. It exercises the agent's model resolver with a Slack-shaped owner turn, the routine scheduler, the worker tool or the phone opening handoff. It does not start Eve, contact a provider, post messages or operate a device.

The lights command uses a saved phrase and a successful **fixture** tool result. Try `pnpm simulate slack 'turn on the lights'` to see a miss: the trace shows the selected model and keyword matches from fixture notes, then stops before generation. A null reply means no reply was produced. The routine likewise stops after dispatching its turn; the worker and voice scenarios show successive snapshots of the command lease and pending openings.

See the [developer guide](docs/development.md) for formatting, linting, Python checks, environment variables, database ownership and the Eve patch inventory.

## How the code is laid out

[agent/](agent) is the eve app. eve discovers everything in it by folder:

| Folder                                                                                                           | What lives there                                                                                                                 |
| ---------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| [agent.ts](agent/agent.ts)                                                                                       | The model each step runs on: instant dispatch, then ultrafast or DeepSeek.                                                       |
| [channels/](agent/channels)                                                                                      | Every way a message or request reaches b: Slack, WhatsApp and iMessage (Photon), voice, webhooks, MCP, pages, workers, routines. |
| [tools/](agent/tools), [connections/](agent/connections), [subagents/](agent/subagents), [skills/](agent/skills) | What the model can call, the MCP servers it can reach, its helpers, and its how-to guides.                                       |
| [memory/](agent/memory)                                                                                          | The eve memory provider: recall before a turn, capture after it, and the memory tools.                                           |
| [instructions/](agent/instructions), [instructions.md](agent/instructions.md)                                    | The system prompt: fixed text plus per-turn parts (who is calling, the soul, the owner).                                         |
| [schedules/](agent/schedules)                                                                                    | Cron work: the dream, routines, sweeps, the atlas collector, curiosity, the audit.                                               |
| [hooks/](agent/hooks), [instrumentation/](agent/instrumentation), [extensions/](agent/extensions)                | Spend limits and commitments, timing, and the self-improvement and browser extensions.                                           |
| [lib/](agent/lib)                                                                                                | Everything the folders above share, grouped by subsystem.                                                                        |

[agent/lib/](agent/lib) has one folder per subsystem. Files at its top level are shared by all of them: the [Postgres pool](agent/lib/db.ts), [who the owner is](agent/lib/owner.ts), [where a message goes](agent/lib/outbound.ts), and [b's own URLs](agent/lib/public-url.ts).

| Folder                                        | Subsystem                                                                                        |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| [memory/](agent/lib/memory)                   | The notes repository, recall (keywords plus BGE), transcripts, the journal and the dream.        |
| [abilities/](agent/lib/abilities)             | Learned shortcuts: saving them, learning them from a turn, and instant dispatch.                 |
| [models/](agent/lib/models)                   | Model ids, the ultrafast choice and fallback, context budget, timing, per-user spend.            |
| [slack/](agent/lib/slack)                     | The Slack Web API helper, thread and reply decisions, reactions, formatting.                     |
| [cards/](agent/lib/cards)                     | Slack cards and the step list shown under a reply.                                               |
| [photon/](agent/lib/photon)                   | WhatsApp and iMessage through Photon, and files b hosts for them.                                |
| [voice/](agent/lib/voice)                     | The phone and speaker socket, speech, call endings, the PBX and Telnyx.                          |
| [workers/](agent/lib/workers)                 | Background jobs: their state, cards, delivery and the Daytona sandbox.                           |
| [routines/](agent/lib/routines)               | The owner's routines, owner runs for b's own schedules, notifications, commitments.              |
| [satellites/](agent/lib/satellites)           | Paired machines: pairing, exec and jobs, the live log, event-source listeners, the wall display. |
| [pages/](agent/lib/pages)                     | Pages b publishes: forms, apps, shortlists, the homepage.                                        |
| [atlas/](agent/lib/atlas)                     | The inventory of everything the owner has, its collectors, Home Assistant, the credential vault. |
| [mission-control/](agent/lib/mission-control) | The task board and the snapshot behind the Mission Control display.                              |

## Where to change behavior

- **A message or reply:** [channels](agent/channels) route incoming events and deliver replies. [agent.ts](agent/agent.ts) checks instant dispatch before choosing a model. [Instrumentation](agent/instrumentation) measures recall, time before the first model call and provider calls separately.
- **A learned shortcut:** [memory capture](agent/memory/memory.ts) records phrases and queues [learning](agent/lib/abilities/learn.ts). [Abilities](agent/lib/abilities/abilities.ts) live in the separate memory Git repository. Postgres holds phrase mappings and run history. [Replay](agent/tools/ability.ts) executes saved calls.
- **Long-term memory:** [recall](agent/lib/memory/recall.ts) combines keyword search and embeddings. The [dream schedule](agent/schedules/dream.md) uses a [reader](agent/tools/dream.ts) to consolidate transcripts into notes. It runs every two hours; Postgres (`b_dream_progress`) holds its cursor.
- **Local recall embeddings:** every app, including schedules, routines and workers, recalls notes with BGE-base-en-v1.5 running in the function, never a hosted embedding API. Each recall warms the worker and adds up to 32 missing passages to its 768-dimensional Postgres index; the [bge-index schedule](agent/schedules/bge-index.ts) backfills the rest. A cold worker, an index under 95% coverage, an error, an empty pick or the 400 ms timeout sends recall to keywords alone. Vercel builds always package BGE; set `B_MEMORY_EMBEDDING=bge` to package it for a local build.
- **Background work:** the [worker tool](agent/tools/workers.ts) starts and steers sessions. The [workers channel](agent/channels/workers.ts) returns reports to their origin. [Routines](agent/schedules/routines.ts) start a fresh session per run on the [routine-runs channel](agent/channels/routine-runs.ts). A routine's reply is only logged: the task itself messages the owner with `send_message` when there is something to say, and a failed run always DMs them.
- **The atlas and curiosity:** [collectors](agent/lib/atlas/collectors) record everything b can reach every 30 minutes: cloud accounts, Home Assistant, Executor apps, MCP tools, credential names and Satellite networks. The [atlas](agent/lib/atlas/atlas.ts) diffs each run and keeps b's notes on each thing. The [curiosity schedule](agent/schedules/curiosity.ts) picks something b can't use yet, learns it and DMs the owner. It runs as an owner turn on the routines channel through [owner-run](agent/lib/routines/owner-run.ts), because markdown schedules run as the app and can't see owner tools.
- **Fixing b itself:** the [self-improvement extension](agent/extensions/self-improvement.ts) (`@eve/self-improvement`, proposal mode) runs every morning on its own schedule. It reads Agent Runs, its own tool observations and every open [report_issue](agent/tools/report_issue.ts) record, reproduces one finding in Vercel Sandbox and opens a tested draft PR for the owner to merge. It DMs the owner each result and writes it back to the report. The [optimizer](agent/schedules/optimize.md) only measures and files reports. The [auditor](agent/schedules/audit.ts) checks b's notes about its own machinery against the real system and retires the false ones; it runs as an owner turn like curiosity does.
- **Home Assistant:** home commands get fast the same way as everything else: the model does one once, learning turns it into an ability, and its phrase then replays with no model call. The [home_assistant tool](agent/tools/home_assistant.ts) covers services, history, the [event index](agent/lib/atlas/home-events.ts), automations and traces. The [home schedule](agent/schedules/home.ts) checks the setup daily.
- **New event sources:** b connects itself to webhooks and event streams at runtime with the [event_sources tool](agent/tools/event_sources.ts): a webhook URL, or a listener it writes and [runs on a Satellite](agent/lib/satellites/source-listener.ts). Events post to the [sources channel](agent/channels/sources.ts), which stores the recent ones and delivers matches to conversations subscribed with `eve__subscribe`. The [event-sources skill](agent/skills/event-sources/SKILL.md) teaches the workflow.
- **Devices:** [Satellite jobs](agent/lib/satellites/satellite-job.ts) run on the [daemon](satellite/satellite.ts). The [phone bridge](phone/bridge.py) and [speaker](speaker/b_speaker.py) talk to [voice streaming](agent/channels/voice-stream.ts). [Mission Control](missioncontrol/mc.py) runs separately. Building the Eve app does not update these clients.

## Live voice and playback

Deploy the server before updating the speaker: the new client sends speech after local wake detection, then `end` to commit or `discard` to drop it. Older clients still send whole utterances. The speaker uses local Vosk endpointing and “Hey B” to interrupt.

Transcription and speech use Fish Audio through AI Gateway (`transcribe-2-pro` and `s3-pro`). Both currently list zero usage cost. Fish processes whole clips, so b starts transcription during a pause and discards the result if speech resumes. The speaker still waits for Vosk's `end` before acting. A timely transcript adjusts the phone and huddle silence window (460–1100 ms). Fish can synthesize two consecutive clauses at once. The server trims excess trailing silence, sends clips in order and cancels both on interruption. `voice_first_audio` measures from the endpoint to the first answer bytes sent, excluding silence detection, filler and device buffering.

Fish has no streaming transcription, so phone and speaker calls also upload the growing utterance during speech: first at 1.5 s, then every 800 ms up to 4 s. Each preview cancels the one before it. Previews never become the transcript for a turn.

When a preview or pause draft ends in a question, b sends it with the last two exchanges of the call to a separate DeepSeek Flash request and starts Fish on the predicted first sentence. This costs extra tokens even if the caller continues. The prediction has no tools or memory access. Only the normal agent turn can authorize playback: the final transcript must equal the predicted question, and b's first sentence must have the same words, ignoring case and punctuation. A prepared clip still in flight races a fresh Fish request, so it can only save time. A tool request, different wording or resumed speech discards the prediction. Huddles skip previews and prediction.

Use the phone and speaker bridges only for personal conversations. They automatically save active utterances and outgoing audio without a spoken notice. They cannot distinguish bystanders. Mixed huddle audio is excluded unless an authenticated bridge confirms all participants consented with `x-b-recording-consent: all` (the current bridge doesn't). These are clips, not a continuous recording: interrupted, discarded or untranscribed audio can be missing, and the bridge can clear speech after the server sends it. Storage failures don't block calls.

With the owner inspector cookie, `GET /eve/v1/inspect/voice` lists the newest 100 clips with transcripts and private WAV `audioUrl` paths. Filter with `?recording=<uuid>` and page with `before=<nextBefore>`. `DELETE /eve/v1/inspect/voice/<uuid>` removes saved clips, not the normal conversation history or future clips. Postgres clips expire from reads after 30 days; archive activity sweeps expired rows. The dream reader still studies conversation text, not raw recordings.

## Framework changes

Start with `node_modules/eve/docs/README.md` for the installed APIs. This repository [patches Eve](patches/eve.patch), including Slack and sign-in handling. When upgrading Eve, check the patch against the new version and verify a frozen install. The lockfile also references the patch through Board and Connect.
