# b

This is an [eve](https://eve.dev) agent bootstrapped with [`eve init`](https://eve.dev/docs/reference/cli#eve-init).

## Getting started

First, run the development server:

```bash
eve dev
```

The development TUI opens an interactive session where you can send messages to your agent.

Start by editing `agent/instructions.md` to define the agent's identity, purpose, tone, and response guidelines. Configure its model and runtime behavior in `agent/agent.ts`.

Add capabilities under `agent/`, including tools, connections, channels, skills, subagents, and schedules. eve reloads your changes as you work.

## Slack huddles

Huddles are a user feature: Slack's bot API can't start, join, or speak in one, so b joins as a real
account its owner made for it, calling the same undocumented `rooms.*` methods a Slack client calls
(the approach the reference self-bot [supernova-slack](https://github.com/aelithron/supernova-slack)
takes). Every value below is read from the environment when a huddle tool runs; none is committed.

| Variable | What it is |
| --- | --- |
| `SLACK_USER_TOKEN` | Required. User token of the account that joins huddles. What has been verified in the field for `rooms.*` is a browser-session token (`xoxc-…`, from `localStorage.localConfig_v2`); an app-install user token (`xoxp-…`) is what installing an app on that account gives you and is untested for these methods. |
| `SLACK_USER_COOKIE` | That account's `d` cookie from app.slack.com (`xoxd-…`). In practice the `rooms.*` calls authenticate with this cookie, not just the token. |
| `SLACK_USER_API_BASE` | Optional. The workspace host the undocumented calls go to, such as `https://hackclub.slack.com`. Defaults to the host `auth.test` reports. |

The account has to be a member of the channel it huddles in. Slack only lists a participant once its
media connects, which is the part that isn't wired yet (see below).

### What's wired

- `huddle_join` checks `rooms.canJoinHuddle`, allocates the huddle's meeting with `rooms.join`, and
  reports whether Slack lists the account in the huddle. The Chime attendee token it gets back stays
  server-side and never reaches the model.
- `huddle_leave` calls `rooms.leave`. Slack rejects a leave from a session that never had audio, and
  that comes back as "nothing to leave" rather than an error.
- `huddle_status` reports Slack's own `huddle_state` for the account (`users.profile.get`) plus the
  sessions this instance allocated.
- All three are owner-only, and with no user token they answer `configured: false` instead of
  failing: huddles being unconfigured never touches the rest of b.

### What's left

Audio, which is what actually makes b a participant. Slack only counts an account as in a huddle
once its audio connects to the huddle's Amazon Chime meeting: `rooms.join` alone leaves
`participants` empty and the room expires after a couple of minutes. That connection is a long-lived
media session (signaling WebSocket, WebRTC, Opus), so it can't live in a Vercel function. It belongs
on a long-lived host, such as one of b's Satellites, with `huddle_join` handing it the meeting and
attendee credentials. After that, speaking is feeding audio into that session (TTS) and hearing is
speech-to-text on what arrives. Until then `huddle_join` allocates a session and says plainly that
b is not in the huddle.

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
