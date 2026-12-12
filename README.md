# b

b is a personal assistant built on [eve](https://eve.dev). You can start work in chat or over the phone, leave it running in a worker, and get the result back in the conversation. Satellites run jobs on paired machines.

## Verify a checkout without live accounts

Use Node 26 and pnpm 12.0.0, matching [CI](.github/actions/setup/action.yml). In a clean shell:

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
PHOTON_PROJECT_ID=ci-placeholder PHOTON_API_KEY=ci-placeholder \
  POSTGRES_URL=postgres://ci:ci@127.0.0.1:5432/ci pnpm build
```

The placeholders are for [build-time module evaluation](.github/workflows/build.yml) only. To run a single test use `pnpm exec tsx --test test/model-fallback.test.ts`. `pnpm dev` opens the interactive agent. Unlike the unit tests, dev and evals can use configured services.

## Where to change behavior

- **A message or reply:** [channels](agent/channels) route incoming events and deliver replies. [agent.ts](agent/agent.ts) checks instant dispatch before choosing a model. [Instrumentation](agent/instrumentation) measures recall, time before the first model call and provider calls separately.
- **A learned shortcut:** [memory capture](agent/memory/memory.ts) records phrases and queues [learning](agent/lib/learn.ts). [Abilities](agent/lib/abilities.ts) live in the separate memory Git repository. Postgres holds phrase mappings and run history. [Replay](agent/tools/ability.ts) executes saved calls.
- **Long-term memory:** [recall](agent/lib/recall.ts) combines keyword search and embeddings. The [dream schedule](agent/schedules/dream.md) uses a [reader](agent/tools/dream.ts) to consolidate transcripts into notes. `dream/notes.md` in the memory repository holds the cursor.
- **Background work:** the [worker tool](agent/tools/workers.ts) starts and steers sessions. The [workers channel](agent/channels/workers.ts) returns reports to their origin. [Routines](agent/schedules/routines.ts) start fresh sessions and [deliver results](agent/channels/routine-runs.ts) to the original chat.
- **Devices:** [Satellite jobs](agent/lib/satellite-job.ts) run on the [daemon](satellite/satellite.ts). The [phone bridge](phone/bridge.py) and [speaker](speaker/b_speaker.py) talk to [voice streaming](agent/channels/voice-stream.ts). [Mission Control](missioncontrol/mc.py) runs separately. Building the Eve app does not update these clients.

## Framework changes

Start with `node_modules/eve/docs/README.md` for the installed APIs. This repository [patches Eve](patches/eve.patch), including Slack and sign-in handling. When upgrading Eve, check the patch against the new version and verify a frozen install. The lockfile also references the patch through Board and Connect.
