# b

This is an [eve](https://eve.dev) agent bootstrapped with [`eve init`](https://eve.dev/docs/reference/cli#eve-init).

## Getting started

First, run the development server:

```bash
eve dev
```

The development TUI opens an interactive session where you can send messages to your agent.

Start by editing `agent/instructions.md` to define your agent's identity, purpose, tone, and response guidelines. Configure its model and runtime behavior in `agent/agent.ts`.

Add capabilities under `agent/`, including tools, connections, channels, skills, subagents, and schedules. eve reloads your changes as you work.

## The phone voice

Calls are answered by an ElevenLabs Conversational AI agent that streams each turn to
`agent/channels/voice.ts` (the Custom LLM route), so the thinking and tools are this app's while
ElevenLabs supplies ears, mouth and turn taking.

The **voice itself lives on ElevenLabs' side**, so changing how b sounds on a call is not a code
change. What is in the repo is the preset: `agent/lib/phone-voice.ts` records which voice, model and
delivery settings the agent should use, and one command pushes it.

```bash
pnpm voice --list          # the presets, and which one is the default
pnpm voice                 # apply the default
pnpm voice george          # apply another preset
pnpm voice --dry-run george  # show the request without sending it
```

It needs `ELEVENLABS_API_KEY` (a Conversational AI scoped key is enough) and prints what ElevenLabs
reports back, so a silent no-op shows up as a mismatch instead of a mystery. The agent ID is
`PHONE_AGENT_ID` in the same file; `--agent <id>` overrides it for a trial agent.

## Learn more

To learn more about eve, explore these resources:

- [eve documentation](https://eve.dev/docs) — learn about eve's features and authoring APIs.
- [eve on GitHub](https://github.com/vercel/eve) — view the source and contribute.

## Deploy on Vercel

Deploy your agent to [Vercel](https://vercel.com) from the project root:

```bash
eve deploy
```

`eve deploy` links a Vercel project if needed and deploys the agent to production. See the [eve deployment documentation](https://eve.dev/docs/guides/deployment/vercel) for authentication, environment variables, and deployment options.
