# b in your terminal

A design for four things raygen asked for, read out of the code as it is on 2026-12-11
(`origin/main` at `3cdc9d8`; this branch is cut from `2f7944b`, and the two commits in
between only touch credential pages and Amp's MCP connection, none of the files cited here).
raygen has since decided the CLI gets **a new transport of its
own** rather than riding the `mcp` channel, and confirmed the frontend is pi-tui with
extensibility as the point; sections 3 and 6 are those two decisions:

1. a CLI on the Mac to talk to b,
2. b as a coding agent that can run on the Mac when it has to,
3. a small website to read the same threads from anywhere,
4. session isolation, so "text b to turn the lights on" never poisons a coding session.

Every claim below cites the file and symbol I read it in. Where I am inferring rather
than reading, I say so. Section 11 lists what I could not determine.

---

## 0. The design at a glance

- **The transport is a new channel of b's own**, `agent/channels/cli.ts`, over
  authenticated HTTP plus SSE: five session routes, one session per address. Not MCP, and not the
  unaddressed eve HTTP session API.
- **The address is the client's.** The CLI mints `cli:<machine>:<ulid>` and keeps it in
  `<repo>/.b/session`; b maps it to an eve session with `from(address)`, so the same
  terminal (and the same repo) comes back to its own session after a restart.
- **A device token, minted by b, kept in the Mac's Keychain.** `b login` shows a code,
  raygen taps Approve in Slack, the token arrives once over TLS and is stored nowhere else.
  No shared secret in a file, nothing pasted into chat.
- **The frontend is pi-tui, and extensibility is a requirement, not a nicety.** A plugin
  system in two planes: view extensions live in the CLI's process (panes, commands,
  keybindings, renderers), loop extensions stay server-side in b, because b's loop is not
  local (section 6). `eve remote connect` is only a debugging fallback.
- **The Mac is a device, not a tunnel.** A `b local` daemon on the Mac *pulls* work from
  b (`claim`/`result`), the same way `openuse` already keeps an outbound socket.
  No cloudflared, no DNS record, no Access app, no inbound listener on the laptop.
- **The Mac daemon speaks the Satellite protocol.** `/v1/exec`, `/v1/files/*`, `/v1/fetch`
  with the same NDJSON frames, so `SatelliteSandbox` works on it unchanged.
- **Cloud stays the default.** A session's sandbox is chosen once, when eve first opens it;
  Vercel is the default, and a Mac sandbox is opt-in per session (`b code --local`), not a
  toggle mid-session. On-demand Mac access is a *tool* (`on_mac`), not a sandbox swap.
- **Sessions get a family.** `chat` | `voice` | `local` | `work` | `event`, derived from
  the caller's auth and stored on the transcript row.
- **Carryover only inside `chat`.** The "last 20 lines of their other conversation" block
  is already gated on a one-on-one heuristic; that heuristic becomes `family = 'chat'`.
- **Terminal sessions carry their own context** (machine, cwd, repo, branch) from the
  terminal itself, stored per session, and shown to b as the session's "where".
- **The website is a route on b**, not a second app: HTML plus JSON from `b_transcript`,
  listing threads and streaming one with `attachSession(id).stream()`.

---

## 1. What exists today

| Thing | Where | State |
| --- | --- | --- |
| eve's id-addressed session API (`/eve/v1/session`, `/stream`, `/cancel`, `/compact`, `/clear`, `/end`) | `agent/channels/eve.ts` (default eve channel; documented in `node_modules/eve/docs/channels/eve.mdx` § Routes) | exists, unused by b's own clients |
| A terminal UI that can attach to a deployment | `eve remote connect --url …` (`node_modules/eve/docs/guides/dev-tui.md` § Connect to a deployment) | exists, in the `eve` package |
| Typed client for that API | `eve/client` (`Client`, `client.sessions.create/attach`, `session.send/respond/stream`) | exists, unused by b |
| ACP over stdio for editors (Zed) | `eve acp` (`docs/protocols/acp.md`) | exists, but "gives the agent no access to the editor's host filesystem or terminal" |
| MCP server for coding agents | `agent/channels/mcp.ts` + `docs/channels/mcp.mdx` | exists, in use by Amp |
| Satellite daemon protocol (`/v1/exec`, `/v1/files/*`, `/v1/fetch`, `/v1/jobs`, `/v1/scan`) | `satellite/satellite.ts` `serve()` | exists, 3 machines |
| Satellite as an eve sandbox provider | `agent/lib/satellite-sandbox.ts` (`SatelliteSandbox`) | exists |
| Satellite reachability: Cloudflare tunnel + Access per machine | `agent/lib/satellites.ts` `approvePairing()`, `callSatellite()` | exists, per-machine CF resources |
| Outbound-socket device control | `agent/connections/openuse.ts` (relay holds one outbound WebSocket) | exists, different (MCP, no shell) |
| The `code` tool (fx in the session's sandbox) | `agent/tools/code.ts` | exists, workers + schedules only |
| Transcripts in Postgres (`b_transcript`) | `agent/lib/transcripts.ts` | exists |
| Cross-app carryover | `agent/memory/memory.ts` `elsewhere()` | exists, heuristic-gated |
| HTML served straight from b with a token | `agent/channels/pages.ts` (`GET /eve/v1/p/:id`) | exists |
| Device-authenticated JSON from b | `agent/channels/mc.ts` (`GET /eve/v1/mc`) | exists |

So three of the four asks are extensions of machinery that already works, and one (the
frontend) is mostly a packaging decision.

---

## 2. Sessions: how they're created and keyed

### 2.1 The shape

A channel maps a **platform conversation** to an **eve session**. The mechanism is
`from(address).send(message)`: an address is any string the channel chooses, and "a
message to a new ID starts a session; later messages to the same ID continue it"
(`docs/channels/custom.mdx` § Define a channel). The channel id namespaces the address, so
two channels can use the same string.

`from()` accepts an optional explicit `sessionId` (see
`agent/channels/voice-stream.ts:214`, `call.sessionId ??= delivery.sessionId`), and
`attachSession(sessionId)` talks to one exact session without a lookup. `resolveSession(address)`
goes the other way.

A session ID is opaque and server-assigned (`wrun_…`). "eve doesn't support caller-assigned
session IDs" (`docs/concepts/sessions-runs-and-streaming.md` § Identity by surface), and a
session ends after 30 idle days unless `limits.sessionTimeoutMs` is set; b sets no
`limits` (`agent/agent.ts` has no `limits` key), so the default applies.

### 2.2 Per channel, right now

| Channel (file) | Session address | Two messages share a session when | Set in |
| --- | --- | --- | --- |
| `slack` (`agent/channels/slack.ts`) | Slack thread (a DM is one conversation) | same Slack thread; a DM is one session for the whole DM | eve's `slackChannel` (`docs/channels/slack/index.mdx`: "Each thread is one session"); b's `accept()` decides who may join it |
| `whatsapp` (`agent/channels/whatsapp.ts`): also iMessage and email | Chat SDK thread id, stored in Postgres with key prefix `photon` | same WhatsApp chat / same iMessage chat / same email Space | `chatSdkChannel({ adapters: { photon }, state: createPostgresState({ keyPrefix: "photon" }) })`, `handleEmail()` |
| `telnyx` (SMS, `agent/channels/telnyx.ts`) | `` `${sender}:${ours}` `` | same phone-number pair | `POST /eve/v1/telnyx` handler |
| `voice` (phone + speaker, `agent/channels/voice.ts`) | `conversationKey()` = the ElevenLabs conversation id, else a hash of the system prompt (which carries `conv_…`), else a hash of user id + opening | same phone call | `conversationKey()` line 44, used at line 76 |
| `voice-stream` (`agent/channels/voice-stream.ts`) | `call.key`, one session per call | same call | line 148, `call.sessionId ??= delivery.sessionId` line 214 |
| `workers` (`agent/channels/workers.ts`) | the worker id b generates (`w-…`) | same worker; a new worker is a new session | `receive()` (line 60) does `from(target.id)`; `agent/tools/workers.ts` records `delivery.sessionId` |
| `reports` (`agent/channels/reports.ts`) | none of its own | it writes **into** the reporting conversation's session via `attachSession(report.sessionId)` | route `POST /eve/v1/reports/:id` |
| `pages` (`agent/channels/pages.ts`) | none of its own | a page tap answers or messages the session that created the page | `attachSession(page.sessionId)` |
| `events` (`agent/channels/events.ts`) | `source:${source}:${deliveryId or uuid}` | never; a retry with the same delivery id lands on the same conversation and is dropped | route handler |
| `mcp` (`agent/channels/mcp.ts`) | one session per `agent_start` invocation | never | `docs/channels/mcp.mdx`: "`agent_start` creates one eve session" |
| `eve` (HTTP, `agent/channels/eve.ts`) | the `sessionId` the client is given | whenever the client sends the same ID | `POST /eve/v1/session` |
| `cli` (to build: `agent/channels/cli.ts`) | `cli:<machine>:<ulid>`, **minted by the client** | same address; `b new` mints a new one | `from(address)` in the channel's routes (section 3.2) |

Two things fall out of that table.

**There is no single "the conversation" object.** b has one long-lived session per Slack
thread, per WhatsApp chat, per phone call, per worker. That is why raygen's sense that
"every session is sorta the same one now" is *perception*, produced by the carryover block
(section 7), not by shared state.

**A session ID is already addressable from anywhere.** Anything holding a `sessionId` can
`attachSession(id)` in-process, or `client.sessions.attach(id)` over HTTP. So the ask "is
there a session id I could address from a CLI" is already yes; what is missing is a
credential and a stable *address* the CLI can remember.

### 2.3 Where sessions and messages are stored

- **Session events** (`turn.started`, `content.completed`, `interaction.opened`, usage …)
  live in eve's World, addressed as `(sessionId, line, index)` and readable by
  `sessions.attach(sessionId).stream({ startIndex, follow })` (`docs/concepts/sessions-runs-and-streaming.md`
  § Positions and § Read a session in process). b's default world on Vercel is also what
  Vercel's Agent Runs view reads.
- **b's own copy** is `b_transcript` in Postgres, written from the memory provider's
  `turn.completed` hook (`agent/memory/memory.ts:360`, `appOf()` at line 116): one row per
  line with `session_id`, `place`, `app`, `author`, `role`, `text`, `created_at`.
- **Nothing lists sessions.** There is no "list my sessions" route in eve and none in b.
  `transcripts.recent()` (line 154) is the query that can: it groups `b_transcript` by
  `session_id` with app, place, first/last timestamps and the last line. That is the
  foundation for both the website and a `b sessions` command.

---

## 3. The transport: a channel of b's own

**Decision: a new channel, `agent/channels/cli.ts`, over authenticated HTTP + SSE.**
MCP is the wrong shape for a conversation: every `agent_start` opens a fresh session with
no streaming and a poll interval, so it can be a job submission but never a chat. The eve
HTTP session API is the right *mechanism* but the wrong *surface*: its routes are
unaddressed (the client holds a `sessionId`, nothing on b knows which terminal or repo that
is) and it has no place to put a device token or a sandbox choice.

A channel of b's own gets the contract Slack and WhatsApp already have: an address that
survives restarts, its own auth, its own events, and a place where per-terminal facts live.

### 3.1 Why HTTP + SSE, not a WebSocket

A socket needs a process to hold it. b is Vercel functions, so there is nothing on b to hold
an inbound socket, and eve's own stream contract is already built for that world: the stream
route sends `{"$eve":"stream.lease-ended"}` "when a renewable read ends. Reconnect from your
cursor", and every event carries `meta.position = {line, index}` which "stays stable across
reads" (`docs/concepts/sessions-runs-and-streaming.md` § Positions, § Stream a session). So
the CLI reads SSE, resumes from `?cursor=<line>.<index>`, and a reconnect costs one round
trip instead of a lost reply. A WebSocket buys nothing over that, and costs b its ability to
deploy as functions.

Bonus: it is the same wire shape `curl` and eve's own terminal UI speak, so the transport is
debuggable without the CLI.

### 3.2 The routes

All under `/eve/v1/cli/*`, which is where a custom channel's routes belong
(`docs/channels/custom.mdx` § Define a channel).

| Route | Body | Does |
| --- | --- | --- |
| `POST /eve/v1/cli/:address/messages` | `{ text, where: { machine, cwd, repo, branch, head }, sandbox?: "cloud" \| "mac", idempotencyKey }` | stores `where` in `b_local_session` for the address, then `from(address).send(text, { auth, idempotencyKey })`; answers `{ sessionId, deliveryId }` |
| `GET /eve/v1/cli/:address/events?cursor=<line>.<index>` | none | `resolveSession(address)`, then relays `attachSession(sessionId).stream({ startIndex, follow: true })` as SSE, one eve event per `data:` line |
| `POST /eve/v1/cli/:address/answers` | `{ answers: [{ interactionId, optionId?, text? }] }` | `from(address).respond(answers)`, for approvals and questions |
| `POST /eve/v1/cli/:address/cancel` | `{ turnId? }` | `cancel()`, for Esc |
| `POST /eve/v1/cli/:address/end` | `{}` | `end({ reason: "user asked for a new session" })`, for `/new` |
| `POST /eve/v1/cli/devices` | `{ label, platform }` | starts a device-token approval (3.4) |
| `GET /eve/v1/cli/devices/:deviceCode` | none | polls it; returns the token exactly once |

The address→session resolution is eve's continuation-token mechanism, the same one
`agent/channels/workers.ts` uses with `from(target.id)` and `agent/channels/voice.ts` with a
conversation id. The CLI generating the address instead of the server is what makes it
stable across launches and across machines.

### 3.3 What it carries

- **Tokens as they arrive.** `content.delta` lines relayed unchanged (text and reasoning
  parts, `partId` included so a client can coalesce), plus `content.completed` so a client
  that missed deltas can reconcile against the final value.
- **Tool calls as they happen.** `call.requested` (name, label, streamed input) and
  `call.settled` (outcome, duration). Nothing is filtered: a terminal should show what Slack
  shows, including `on_satellite`'s live log.
- **Approvals, questions and sign-ins.** `interaction.opened` / `interaction.settled`,
  answered through the `answers` route. The CLI sends `--no-approvals` by default (section 10).
- **The execution target.** The `messages` route takes `sandbox: "cloud" | "mac"` and uses it
  **only on the first message**, because the selector that picks a session's sandbox runs
  once and reads `session.auth` (`docs/sandbox/index.mdx` § Define an environment; section
  5.2). It does that by passing `auth: delegateAuth("local", { device: "mac" })` on the first
  send. Later messages ignore the field, because a session cannot move.
- **One principal per session.** `turnPolicy: "queue"` with `principal: "match"`
  (`docs/channels/index.mdx` § Overlapping messages), so nothing but the owner's terminal can
  steer a terminal session.

### 3.4 Auth: a device token that never touches a file or a chat

1. `b login` calls `POST /eve/v1/cli/devices` (unauthenticated but rate-limited, 10/minute/IP)
   with the machine name, and prints the `userCode` it gets back (10 minute expiry).
2. b DMs raygen an approval card carrying that code, reusing the pairing card and its button
   handler (`agent/lib/approval-card.ts`, `pairingClick` in `agent/channels/slack.ts`). On
   Approve, b mints `randomBytes(32)` and stores **only** its hash:
   `b_cli_device (id, label, platform, token_sha, created_at, last_used_at, revoked_at)`.
3. `b login` polls `GET /eve/v1/cli/devices/:deviceCode`, receives the token **once** in that
   response over TLS, and writes it to the macOS Keychain:

   ```sh
   security add-generic-password -s b-cli -a "$(hostname)" -w "$TOKEN" -U
   ```

   It is never written to a file, never echoed, and never sent to Slack. No part of it appears
   in a transcript, because the CLI channel's events are the session's, not the setup flow's.
4. Every request after that: `Authorization: Bearer <token>`, compared with `timingSafeEqual`
   against `sha256` of the stored value, the same shape as `checkSecret()` in
   `agent/lib/satellites.ts`. `b logout` sets `revoked_at`; a lost laptop is revoked from a
   Slack card without touching the others.

Why not one `B_LOCAL_TOKEN` env var: one secret covers every machine, lives in a file, and
cannot be revoked per device. Why not the Vercel OIDC path b already accepts
(`agent/channels/eve.ts` `vercelProject`): it ties the CLI to a `vercel link` on the Mac and
cannot tell a terminal from a schedule or a script. The pairing card is the flow b already
trusts for handing a machine its own credential.

---

## 4. Local execution on the Mac

### 4.1 What the Satellite path does today

`agent/lib/satellites.ts`:

- `approvePairing()` (line 156) creates, per machine, a Cloudflare tunnel, an Access app on
  `sat-<name>.raygen.dev`, and a proxied CNAME, then stores the tunnel/Access/DNS ids.
- `callSatellite()` (line 259) is `fetch("https://<hostname><path>")` with the machine's
  bearer secret **and** `cf-access-client-id/secret` headers.
- `satellite/satellite.ts` `serve()` is `Bun.serve({ hostname: "127.0.0.1", port: 8790 })`
  with a `timingSafeEqual` bearer check and the protocol: `GET /v1/info`, `POST /v1/exec`
  (NDJSON `{o,e,x}` frames), `/v1/files/{read,write,remove}`, `/v1/fetch`, `/v1/jobs*`,
  `/v1/scan`.

`agent/lib/satellite-sandbox.ts` turns that into an eve sandbox provider: `start()` calls
`/v1/exec` to `mkdir` a per-session workspace under `/var/lib/b-satellite/workspaces`, and
`connect()` maps `spawn`/`readFile`/`writeFiles`/`removePath` onto the same routes.

So the *protocol* is already device-shaped and good. The *reachability* is the problem for a
laptop: a tunnel gives you a public hostname per machine and a root shell behind one service
token, and it has to be provisioned and torn down in Cloudflare. On a MacBook that moves
between coffee shops, that is one exposed hostname per laptop plus a long-lived `cloudflared`
process, to solve a problem the Mac can solve by dialling out.

### 4.2 The smallest correct design: the Mac pulls

**The long-lived end of the connection must be the Mac.** b is a set of Vercel functions;
there is no process holding state to accept an inbound socket, and eve's HTTP channel is
request/response. The Mac has a process that can wait. So invert the direction, exactly as
`agent/connections/openuse.ts` already does for the Mac's desktop ("The Mac app holds one
outbound WebSocket to this relay, so nothing listens on their machine and no tunnel is
needed").

**Transport: long-poll, not WebSocket.** A WebSocket from the Mac would need something in b
holding it. A long-poll needs nothing: the Mac opens `POST /eve/v1/local/:device/claim`
with a 25-second hold; b answers the moment it has a command, or with `204` at the deadline
and the Mac claims again. One command costs one round trip on top of execution; an idle Mac
costs ~2.4 requests/minute. It survives proxies, sleep/wake, and network changes, which a
WebSocket on a laptop does not.

**Wire format: the Satellite protocol unchanged.** The claim answer is the same request the
Mac would have received inbound (`{path: "/v1/exec", body: {command, cwd, env}}`), and the
Mac posts the same NDJSON frames back to `POST /eve/v1/local/:device/result/:commandId`.
Then `SatelliteSandbox` runs on it with no changes at all, and so do `satellite_exec`'s
output parsing and `on_satellite`'s live log.

**Auth.** A per-device bearer secret (`randomBytes(32)`), encrypted at rest with
`B_SECRET_KEY` exactly as `satellites.ts` does with `encrypt()`/`checkSecret()`, sent as
`Authorization: Bearer`. The token is generated by `b local` on first run and printed once as
a pairing code the owner approves in Slack, reusing the `approvePairing` card flow
(`agent/lib/approval-card.ts`, `pairingClick` in `agent/channels/slack.ts`) minus the
Cloudflare half. Revoking is deleting a row.

**Lifecycle.** `b local` (a single small Node/Bun binary in the repo, `local/mac.ts`):

- `b local start` → registers/wakes, then loops `claim` → execute → `result`.
- `b local install` → a `launchd` plist (`~/Library/LaunchAgents/dev.raygen.b-local.plist`)
  so it starts at login and restarts on crash. `b local stop` unloads it.
- The daemon **refuses to run commands it didn't receive from b's own endpoint over TLS**,
  writes every command to `~/Library/Logs/b-local.log`, and has a hard kill switch
  (`b local panic`, or Cmd+Shift+Esc's equivalent: SIGTERM is enough).

**What this costs versus a tunnel:** one table, two routes, ~200 lines of Mac daemon, and a
`kind` column on the machine row. What it saves: a Cloudflare tunnel + Access app + DNS
record per laptop, an inbound listener on their machine, and a public hostname that has to
stay correct while the laptop's IP changes.

### 4.3 The tables and the naming

Extend the existing device table rather than adding a parallel one:

```sql
alter table satellite add column kind text not null default 'satellite'; -- 'satellite' | 'local'
alter table satellite add column last_seen_at timestamptz;               -- set by claim
create table if not exists local_command (
  id text primary key,            -- c<sha> so a retried claim can't run twice
  machine_id text not null references satellite (id),
  path text not null, body jsonb not null,
  claimed_at timestamptz, finished_at timestamptz, exit_code int,
  result jsonb, lease_until timestamptz not null
);
```

`callSatellite()` becomes `callDevice()`, which either `fetch`es (satellite) or enqueues and
awaits the result row (local). Everything above it (`satellite_exec`, `on_satellite`,
`SatelliteSandbox`) keeps calling the same function. That is the whole "on demand on the
Mac" story for tools.

I pick **one table with a `kind` column** over a second `local_machine` table because every
consumer of machines today (`agent/lib/atlas.ts` collectors, the mission-control fleet panel,
`rename_satellite`, the pairing card) would otherwise need a second branch.

---

## 5. `code` and where a session's shell lives

### 5.1 How coding works today

`agent/tools/code.ts` is a **workflow tool**. It does not code; it hands the job to fx:

- `start()` gets `ctx.getSandbox()`, resolves `code/<owner__repo>` inside it, installs fx at
  `~/.local/bin/fx` if missing, writes a `GIT_CONFIG_GLOBAL` with a credential helper that
  reads `GH_TOKEN` from the environment (so the token never lands on disk), clones the repo
  and checks out a detached `origin/HEAD` for a fresh job.
- The brief is written to `<run>/prompt.md` and piped into
  `fx ask --json --full-access --model …` under `setsid`, which keeps running if b's turn
  moves on. Exit status goes to `<run>/exit`, stdout JSON to `<run>/result.json`, and a
  webhook is curled when it finishes.
- `check()` polls every 5 minutes: the exit file, whether the process group is alive, the
  git state of the worktree, and the last 20 KB of the summary.
- The default export is `defineDynamic(ctx => …via === "worker" || isScheduleAuth(ctx) ? code : null)`:
  **b in its own conversation cannot code.** Coding happens in a worker's session, or on a
  schedule. `agent/channels/workers.ts` `task.ended` kills the fx process group on cancel.
- The Satellite helper subagent has *the same tool* (`agent/subagents/satellite/tools/code.ts`)
  where the "sandbox" is a Satellite.

So fx is not coupled to Vercel. It is coupled to **`ctx.getSandbox()`**, which is
`agent/sandbox.ts`:

```ts
export const environment = DefaultSandbox.environment({ prepare: installAgentBrowser });
export default defineSandbox(() => environment.open());
```

### 5.2 The branch point, precisely

The branch point is **that selector**, `defineSandbox(({ session }) => …)` in
`agent/sandbox.ts`, the same shape `agent/subagents/satellite/sandbox.ts` already uses to
pick `SatelliteSandbox` from the parent call's satellite binding. `ctx.getSandbox()` in
`code.ts`, in the built-in `bash`/`read_file`/`write_file`/`edit_file` tools, and in every
authored tool all resolve through it.

The constraint that decides the design: **the selector runs once per session.** "The
selector runs until it succeeds once. After that, later workflow steps and process restarts
resume the same sandbox without running the selector again"
(`docs/sandbox/index.mdx` § Define an environment). A session cannot be re-pointed at a
different machine mid-flight, and its files only exist where it started.

So:

- **A session is born somewhere.** Default: Vercel (`DefaultSandbox`). A session that starts
  from `b code` on the Mac is born on the Mac: `defineSandbox` looks at the session's auth
  attributes (`via: "local"`, `device: "mac"`), which the CLI channel sets on the first
  message (section 3.3), and returns
  `MacSandbox.environment().open({ machineId })`, which is `SatelliteSandbox` over the pull
  transport from section 4. Same provider, different transport.
- **"Use the Mac when it's needed" does not mean "move the session".** It means a tool call:
  `on_mac` (the local twin of `on_satellite`) starts a *subagent* whose sandbox is pinned to
  the Mac, or `mac_exec` runs one command there. Both go through `callDevice()`. That is the
  only correct way to reach the Mac from a Vercel-sandboxed session, and it is exactly how
  satellites work today.
- **Never silently fall back.** If the Mac daemon isn't running, a Mac-pinned session fails
  with `SandboxSessionGoneError` (the provider already has that class) and the CLI says
  "the Mac agent isn't running; `b local start`", rather than quietly coding in the cloud
  and confusing the worktree.

Cost of the cloud default, for the record: Vercel snapshots a sandbox whenever a session
stops, and `agent/lib/sandbox-archive.ts` has to sweep them (`MAX_AGE_MS = 2h`, `KEEP = 6`)
because they fill the plan's snapshot storage within hours. Long coding sessions are exactly
the workload that makes that sweep matter.

### 5.3 What the worker boundary means for the CLI

`code` is `defineDynamic`-gated to `via: "worker" || schedule`. If `b code` should code
*inside the terminal session* (so the user watches fx work, and steering is natural), that
gate needs a third branch: `via === "local"`. That is a one-line change with a real
consequence (a Mac-local session with full coding powers and no worker's report in between),
so it goes in its own PR and deserves raygen's sign-off.

---

## 6. The frontend: pi-tui, and an extension model to match it

Confirmed by raygen (2026-12-11): "yes, i mean the TUI for the pi coding agent". And the
property they want copied is not the look: "i like how extensible it is, it should be the
same for this". So this section is mostly about the extension model, with the rendering as
its substrate.

### 6.1 What pi's extensibility actually is

pi (`github.com/earendil-works/pi`, moved from `badlogic/pi-mono`, `pi.dev`, MIT) is a
TypeScript monorepo, and its frontend is `@earendil-works/pi-tui`: a retained-mode TUI
library with differential rendering, CSI 2026 synchronized output, `Editor` with
autocomplete, `Markdown`, `SelectList`, `ScrollView`, `Loader`, inline images, overlays, and
`TuiMainScreen`/`TuiAltScreen` renderers over a contract of
`render(width): readonly string[]`, optional `handleInput`, optional `handleMouse`,
`invalidate()`.

Its extensibility is **a real plugin system, not "it's a library you compose"**
(`packages/coding-agent/docs/extensions.md`):

- An extension is a TypeScript module whose default export is
  `function (pi: ExtensionAPI)`.
- Discovery: `~/.pi/agent/extensions/*.ts` (global) and `.pi/extensions/` (project-local,
  loaded only after the project is trusted), one level deep, or a subdirectory with a
  `package.json` carrying `pi.extensions`. Settings can also name `npm:`, `git:` and local
  paths, `pi install`/`pi list`/`pi remove` manage them, `-e ./file.ts` runs one for a single
  launch, and `/reload` hot-reloads discovered ones.
- What an extension can register:
  - **events**: `pi.on(name, handler)` over the whole lifecycle (`input`,
    `before_agent_start`, `context`, `context_with_system`, `tool_call`, `tool_result`,
    `turn_start`/`turn_end`, `agent_settled`, `session_*`, `model_select`,
    `resources_discover`, `project_trust`, provider hooks);
  - **tools**: `pi.registerTool({ name, parameters: Type.Object(...), execute })`, with
    dynamic loading and remote execution;
  - **commands**: `pi.registerCommand("stats", { description, getArgumentCompletions, handler })`,
    and collisions are kept as `/review:1`, `/review:2`;
  - **keybindings**: `pi.registerShortcut("ctrl+shift+p", { description, handler })`;
  - **rendering**: `registerMessageRenderer`, `registerEntryRenderer`,
    `registerToolRenderer`, `registerMarkdownTransformer`, all producing `pi-tui` components;
  - **UI**: `ctx.ui.select/confirm/input/editor/notify`, `ctx.ui.setStatus`, `setWidget`
    (above or below the editor), `setFooter`, `setHeader`, `setWorkingIndicator`,
    `onTerminalInput`, and `ctx.ui.custom(factory, { overlay: true })` for a full pane or a
    floating modal with its own keyboard handling;
  - **state and features**: `pi.appendEntry` / `pi.sendMessage` (durable entries and
    messages), `pi.events` (an extension bus), `registerMcpServer`, `registerProvider`,
    `registerVirtualModel`, `setActiveTools`.
- The trust line is one sentence in their docs: "An extension runs inside the Pi process with
  the same operating-system permissions. It can inspect prompts, tool calls, files,
  credentials, and session history, so load extensions only from sources you trust."

The power that shapes everything below: **because pi's agent loop lives in the same process,
an extension can block or rewrite a tool call** (`pi.on("tool_call")` returning
`{ block: true }`), change the context sent to the model, and see the raw session. That is
not a rendering feature. It is a hook into the loop.

### 6.2 Why b's version is two planes, not one

b's loop is on Vercel. A terminal process cannot intercept b's model request, cannot block a
tool call before it runs, and cannot see another session. So pi's single plugin surface
splits along the only line that is physically honest:

| pi capability | Where it lives for b today | What the CLI must add |
| --- | --- | --- |
| Add a tool the model can call | server: `agent/tools/*.ts` (`defineTool`, `defineDynamic` per-caller gating), `do_` abilities, an eve extension package mounted in `agent/extensions/` (b mounts `browser.ts` → `@eve/agent-browser`, `docs/extensions/index.md`) | a *local* tool plane, 6.4 |
| Block or gate a tool call | server: `ownerApproval` (`agent/lib/owner.ts`), per-tool `approval`, `defineDynamic` returning null to hide a tool | nothing: a local extension cannot do this, by design |
| Inject context | server: `agent/instructions/*.ts` (`defineDynamic`/`defineInstructions`), the memory provider (`agent/memory/memory.ts`); eve hooks cannot add context (`docs/guides/hooks.md`) | nothing |
| Observe the loop | server: `agent/hooks/` (b has none yet), `agent/instrumentation/*` | the CLI's own event stream, 6.3 |
| Slash commands, keybindings, panes, renderers, themes | nothing | 6.3 |
| Durable per-extension state | nothing | 6.3 (`~/.b/state/`) |
| MCP servers, model providers | server: connections (`agent/connections/*`) and the `mcp` channel | nothing: eve refuses client-provided MCP servers on the ACP path and the CLI has no such door either |

Two rules fall out, and they are the design:

1. **Anything that touches the model, tools, approvals or memory is server-side**, added the
   way b already adds things: a PR to `lordbagel42/b`, deployed, gated by `ownerApproval`.
   A local extension cannot reach it.
2. **Anything that touches the screen is local**, in the CLI's process, and can be as wild as
   pi's, because it can only draw and prompt.

### 6.3 The model I picked: `b` extensions on the view plane

An extension is a TypeScript module whose default export is `function (b: B)`, discovered and
distributed exactly the way pi does it (same directories, same manifest shape, same flags),
so raygen's muscle memory carries over:

```
~/.b/extensions/solar.ts                 global, loads without asking
~/.b/extensions/solar/index.ts           or a directory with index.ts
~/.b/extensions/solar/package.json       {"b": {"extensions": ["./src/index.ts"]}}
~/.b/extensions/solar/node_modules/      its own deps
<repo>/.b/extensions/*.ts                project-local, loads only after `b trust`
```

`b install npm:@acme/b-pane@1.2.3`, `git:github.com/acme/b-pane@v1`, `./local`, `b list`,
`b remove`, `b reload` (hot), `b -e ./scratch.ts` (one launch). Discovery one level deep,
manifest for anything bigger, `dependencies` installed and `devDependencies` not, host
packages never listed, same as pi's rules.

The API it gets (`@b/cli` types), deliberately shaped like pi's:

```ts
export default function (b: B) {
  // the render plane
  b.registerPane({ id: "solar", title: "Solar", placement: "aboveEditor", render })
  b.registerStatus("solar", "3.2 kW")
  b.registerRenderer("tool:code", (call, theme) => Component)   // a tool row, ours instead
  b.registerMarkdownTransformer((md) => md)

  // the input plane
  b.registerCommand("deploy", { description, getArgumentCompletions, handler })
  b.registerKeybinding("ctrl+shift+l", { description, handler })

  // the loop, as a client sees it
  b.on("turn.start" | "content.delta" | "tool.call" | "tool.result" | "turn.end"
     | "interaction.open" | "session.open" | "stream.reconnect", (event, ctx) => {})
  b.openScreen(factory, { overlay: true })     // pi's ctx.ui.custom(), same semantics
  b.ui.notify | select | confirm | input
  b.prompt("check the failing test", { reason })  // the only way to reach b
  b.state                                       // ~/.b/state/<name>.json, ours to keep
}
```

The mapping onto `pi-tui` is mechanical, which is the whole point of using it: `registerPane`
above/below the editor is `tui.setWidget(id, factory, { placement })`; `registerStatus` is
`ctx.ui.setStatus` (the footer's extension row); a full pane or modal is
`ctx.ui.custom(factory, { overlay: true })` with `handle.focus()`; `registerKeybinding` is
`tui.addInputListener` with `matchesKey`; `registerRenderer` replaces the row builder for a
given tool or message kind; `registerMarkdownTransformer` is display-only, exactly as pi
documents it. Slash commands go through the CLI's command table ahead of b's built-ins, and
collisions are namespaced `/solar:deploy` rather than pi's `/review:1` suffixes, because a
terminal that types what it sees is friendlier.

Nothing in that list is invented: every one has a named counterpart in pi's docs, which is
why the CLI can be extensible in one afternoon instead of designing a plugin ABI from zero.

### 6.4 Local tools: the one place the CLI reaches the model

An extension can also register a tool the model may call, with the sharpest possible limit:
it runs on the Mac, only while the daemon is up, and only in a session that is already
`family = 'local'`.

```ts
b.registerTool({ name: "xcode_build", description, schema, execute })
```

Mechanism: the CLI sends the extension tools' `{name, description, jsonSchema}` in the
`messages` body; the `cli` channel stores them on the `b_local_session` row and again on a
`b_local_tool` table; a `defineDynamic` in `agent/tools/local_tools.ts` exposes them as
`ext__<name>` only for sessions whose manifest lists them; a call is routed over the pull
transport (section 4) to the daemon, executed in the extension's process, and returned as
JSON. Timeouts are the tool's own; a call while the daemon is down fails with "the Mac agent
isn't running", never silently.

Why not host these server-side instead: because the point is *local*. A tool that reads the
Mac's Xcode, `sips`, `pmset`, a device on raygen's LAN, belongs here. Everything that is not local belongs
in `agent/tools/` as a normal b tool, where it is reviewed and deployed. Ship this after the
view plane: it is the only piece that widens a trust surface into the model, and it should
land once the CLI is already useful.

### 6.5 The trust boundary, stated plainly

- **Extensions are trusted code.** The CLI does not sandbox them, and should not pretend to:
  same stance as pi ("load only from sources you trust"), running as raygen's user with their
  files. The mitigation is *provenance*, not a jail: global extensions are things they
  installed, and project-local `.b/extensions` load only after `b trust` prints what the
  directory will load and asks once (pi's `project_trust`, same threat: a cloned repo carries
  code).
- **Three things they never get:**
  1. **The device token.** It lives in the Keychain and is read only inside the CLI's net
     layer. Extensions call `b.session.*`, never raw HTTP, so an extension cannot start a
     session of its own, read another session, or act as raygen on b.
  2. **Another session's events.** The extension sees the session this terminal is attached
     to, because that is all the CLI holds.
  3. **Unattributed prompts.** `b.prompt()` is the only door into b, it requires `reason`, the
     CLI prefixes the message `[extension: <name>]`, and it refuses unless the extension is
     enabled in `~/.b/extensions.json` for that repo. The tag rides the transcript, so it
     shows up in the thread and on the page (section 9.3).
- **What stays b's, always:** approvals, tool availability, memory writes, the credential
  store, outbound messages to other people, anything `ownerApproval`-gated. A local extension
  cannot approve, cannot write memory, cannot use a saved credential. If it wants those, it
  asks b with `b.prompt()`, and b decides.
- **Auditability is free:** the CLI channel is a channel, so those turns land in
  `b_transcript`, in hooks, and in the session stream like every other turn. There is no
  second, invisible path.

### 6.6 What "steal the pi frontend" costs now

- `@earendil-works/pi-tui` as a pinned dependency (MIT), wrapped in `cli/render.ts` and
  nowhere else, because its API already moved once in-repo (`new TUI(terminal)` versus
  `TuiMainScreen`/`TuiAltScreen`).
- ~600 to 900 lines for the base view: terminal, transcript, composer, tool rows, approvals,
  theme. ~250 lines for the extension loader, panes and command/keybinding registries.
  ~300 more for local tools (6.4).
- We do **not** fork `pi-coding-agent`: its extension *runtime* is not reused, its session
  format and agent loop are irrelevant here, and it is ~10k+ lines. What is reused is the
  shape (directory discovery, a factory function, `on`/`register*` names), so an extension
  written for pi reads as familiar without pretending to be compatible.

---

## 7. Context isolation

### 7.1 Exactly where the bleed can happen

`agent/memory/memory.ts` `recall()` (line ~258) runs on `turn.started` and assembles the
context: root notes, matching notes, people cards, and (when `oneOnOne`) the *elsewhere*
block. `elsewhere()` (line 241) is:

```ts
const lines = await transcripts.ownerElsewhere({ excludeSession: sessionId, hours: 12, lines: 20 }, signal);
```

`transcripts.ownerElsewhere()` (line 198) picks the owner's most recent **other** session in
the last 12 hours that had an owner line, no guest line, and whose `place` is not a Slack
channel: `AND NOT bool_or(place ~ '^slack:[^:]+:[CG]')`.

The gate is computed at `agent/memory/memory.ts:347`:

```ts
const space = ctx.conversation?.space?.id ?? "";
const oneOnOne = !!said && !isScheduleAuth(caller) && caller?.attributes.via !== "worker"
  && !/^slack:[^:]+:[CG]/.test(space);
```

Three concrete defects, in order of how much they hurt:

1. **The gate is a regex on a string that a new channel doesn't produce.** A new local
   channel reports no space (or its own), `space` is `""`, the regex doesn't match, so
   `oneOnOne` is **true**: a terminal session would receive "your owner's latest
   conversation on WhatsApp" as a pick-up-where-we-left-off block. That is the poisoning
   raygen is worried about, and it is one missing channel away from happening.
2. **The exclusion list is a Slack-shaped deny list.** `ownerElsewhere` only knows how to
   exclude Slack channels. A TUI session, once written to `b_transcript`, becomes a
   *candidate* ("the owner's latest conversation on terminal") for the next WhatsApp turn.
   The leak runs both ways.
3. **`related()` (line 129) excludes `app IN ('worker','worker-report','events','mcp','eval')`.**
   A `local` app would be searched for every turn on every surface: repo chatter and commit
   messages would start matching "the lights", which is the same poisoning by keyword.

There is also the *reverse* problem raygen named: b's own write of the record (the
`b_transcript` row and the memory capture) happens for every turn regardless of surface, so
without families a terminal session's 40-turn debugging conversation is "part of b's life"
for the phone the next morning.

### 7.2 The fix: a session family

Add one concept, computed once per turn and stored per line:

```ts
// agent/lib/family.ts
export type Family = "chat" | "voice" | "local" | "work" | "event";
export function familyOf(caller): Family
// chat:  slack DM/thread, whatsapp, imessage, sms
// voice: via === "voice" (call or speaker)
// local: via === "local" (terminal, Mac)
// work:  via === "worker" | "worker-report" | schedule | eval
// event: via === "events", or email (via === "events", email_space attribute)
```

Files that change:

| File | Change |
| --- | --- |
| `agent/lib/family.ts` (new) | `familyOf(caller)`; the one place the mapping lives |
| `agent/lib/transcripts.ts` | `b_transcript.family text`, backfilled from `app`/`place`; `saveTurn` takes `family`; `ownerElsewhere` becomes `WHERE family = 'chat'` (one line replaces the `place` regex); `related()` gains `AND family <> 'local'` unless the current session is `local` |
| `agent/memory/memory.ts:347` | `const oneOnOne = familyOf(caller) === "chat"`: deletes the regex |
| `agent/memory/memory.ts:365` | `app: appOf(...)` → `app` + `family: familyOf(...)` |
| `agent/lib/owner.ts` | `Delegate` gains `"local"`; `delegateAuth("local")` marks it so `appOf()` returns `"local"` and the memory provider knows which family it is |
| `agent/channels/cli.ts` (new) | `from(address)` where address is `cli:<machine>:<ulid>`; own bearer auth (3.4); stores the session's `where`; reports a space, `cli:<machine>`, so `ctx.conversation.space` is a real value and not `""` |

The backfill is mechanical: `app IN ('slack','whatsapp','imessage','sms')` → `chat`;
`app = 'voice'` → `voice`; `app IN ('worker','worker-report','mcp','eval','events')` → the
matching family; everything else `chat` (conservative: today's behaviour for existing rows).
It must run as `UPDATE … WHERE family IS NULL` so a later run can't clobber new rows.

### 7.3 Terminal sessions carry their own context

A terminal session is not "another chat", it is a session *about a directory*. So:

- The CLI sends `where` with every message (`{ machine, cwd, repo, branch, head }`), and
  the channel keeps the first one it sees for an address, so the fact survives a restart
  without depending on a per-turn field eve validates.
- `agent/channels/cli.ts` stores that first `where` on a `b_local_session`
  row keyed by session id, and the memory provider injects a small block (not the carryover
  block) for `family = 'local'` sessions:

  ```
  This is a terminal session on <machine>, in <repo> at <cwd>, branch <branch> @ <head>.
  Files are in this session's sandbox; there is no other checkout.
  ```

- The CLI keeps its session id in `<repo>/.b/session` (gitignored), so `b` in that repo
  resumes, `b new` starts a fresh one, and `b --here` uses the cwd it was run in.

That gives four isolated families with no cross-talk, and keeps the property raygen likes: chat
surfaces still feel continuous with each other, because carryover remains, just scoped
to `chat`.

---

## 8. What exists vs what must be built

| Capability | Exists | Must be built |
| --- | --- | --- |
| Session events with cursor positions | `sessions.attach(id).stream()`, `meta.position` | the SSE relay in `cli.ts` |
| Terminal UI against b | `eve remote connect` (debug fallback only) | `cli/` client on `pi-tui` (section 6) |
| A conversation transport for a terminal | eve's continuation-token mechanism (`from(address)`, `attachSession`) | `agent/channels/cli.ts`: the five session routes (3.2) |
| Streaming events to a CLI | eve's session stream and `meta.position` cursors | SSE relay with cursor reconnect in `cli.ts` |
| A device credential for the Mac | satellite pairing card; `encrypt()`/`checkSecret()` patterns | `b_cli_device`, `/eve/v1/cli/devices*`, Keychain write in `b login` |
| A `local` session family and its channel | family concept absent | `agent/lib/family.ts`, `agent/channels/cli.ts` addresses `cli:<machine>:<ulid>` |
| Session persistence per repo | nothing | `.b/session` file, `b new`/`b --here` |
| Listing conversations | `transcripts.recent()` | a route + `b sessions` |
| Reading one conversation | `attachSession(id).stream()` | a route + `b show <id>` |
| Mac command execution | Satellite protocol + `SatelliteSandbox` | claim/result routes, `local/mac.ts`, `kind` column |
| Cloudflare-free reachability | tunnels only | the pull transport (above) |
| Mac as an on-demand tool | `on_satellite`, `mac_exec` twin missing | `mac_exec` + `on_mac` over `callDevice()` |
| Mac as a session sandbox | `defineSandbox` selector | `local` branch in `agent/sandbox.ts`; `MacSandbox` = `SatelliteSandbox` + pull transport |
| fx coding in the terminal session | gated to worker/schedule | one-line gate change (`via === "local"`): needs sign-off |
| A website listing threads | `pages.ts` HTML precedent | `agent/channels/sessions.ts` (HTML + JSON), bearer auth |
| Approval/question UI in a terminal | `interaction.opened` events; `respond()` on an address | render and answer them in the CLI, off by default |
| Isolated carryover | heuristic at `memory.ts:347` | family column + three predicates |
| pi-tui rendering | published package (`@earendil-works/pi-tui`) | `cli/render.ts`, ~600 to 900 lines |
| A plugin system for the CLI | pi's model to copy (`docs/extensions.md`) | `B` API, discovery under `~/.b/extensions` and `.b/extensions`, `b install`, `b trust` |
| Tools the model can call from an extension | server tools (`agent/tools/*`, eve extensions) | `registerTool` + `ext__<name>` dynamic + the pull transport (6.4) |

---

## 9. Workstreams

Ordered so each lands independently. Sizes are my honest guesses, not estimates.

### 9.1 CLI (ask 1)

| # | PR | Depends on | Notes |
| --- | --- | --- | --- |
| 1.0 | `feat(cli): a device token`: `b_cli_device` table, `POST /eve/v1/cli/devices` + poll, the approval card, revoke; `Delegate` gains `"local"`, `delegateAuth("local")` | none | Testable by hand with curl before any session work |
| 1.1 | `feat(cli): the channel`: `agent/channels/cli.ts` with messages/events/answers/cancel/end over `from(address)` + `attachSession`, SSE with cursor reconnect | 1.0 | The transport. ~200 lines, and curl can drive a whole turn |
| 1.2 | `feat(cli): the session family and its where`: `agent/lib/family.ts`, `b_local_session` fed from the message's `where` | 1.0 | Isolation lands before there is anything to isolate (see 4.0) |
| 1.3 | `feat(cli): b`: `cli/` package: SSE reader, streaming render, tool rows, `interaction.opened` prompts, `/new /cancel /model`, `b --here`, `b show`, `b sessions`, `<repo>/.b/session` | 1.1, 1.2 | First useful CLI. ~400 lines |
| 1.4 | `feat(cli): install`: `curl … | sh`, Keychain write in `b login`, `b` on `PATH` | 1.3 | |
| 1.5 | `feat(cli): the pi-tui view`: `pi-tui` dependency, eve-event to component adapter, transcript, composer, tool rows, theme | 1.3 | Section 6.1, 6.6 |
| 1.6 | `feat(cli): extensions`: the `B` API, discovery in `~/.b/extensions` and `.b/extensions`, `b install/list/remove/reload`, `b trust`, panes, commands, keybindings, renderers, `~/.b/state` | 1.5 | Section 6.3. The extensibility raygen asked for |
| 1.7 | *(optional)* `feat(cli): local tools`: `registerTool`, the `ext__<name>` dynamic, execution over the pull transport | 1.6, 2.2 | Section 6.4. The only piece that widens the trust surface into the model |

### 9.2 Mac execution (ask 2)

| # | PR | Depends on | Notes |
| --- | --- | --- | --- |
| 2.0 | `feat(devices): kind on the machine table`: `kind`, `last_seen_at`; `getSatellite`/`listSatellites` return it; mission control and atlas read it | none | Schema only; nothing else branches yet |
| 2.1 | `feat(devices): a pull transport`: `POST /eve/v1/local/:device/claim`, `.../result`, `local_command` table with leases; `callDevice()` chooses tunnel or pull | 2.0 | The core of section 4 |
| 2.2 | `feat(local): the Mac agent`: `local/mac.ts`: claim loop, `/v1/exec` and `/v1/files/*` implemented locally, launchd plist, log file, `b local start|stop|install|panic` | 2.1 | ~200 lines; reuses the satellite's NDJSON frames verbatim |
| 2.3 | `feat(tools): mac_exec and on_mac`: the local twins of `satellite_exec`/`on_satellite`, same `ownerApproval` copy, `availableInSubagents: false` | 2.2 | Deltas are config, not code |
| 2.4 | `feat(sandbox): a Mac sandbox for local sessions`: `defineSandbox` picks `SatelliteSandbox` over the pull transport when the session is `family = 'local'` on that device | 2.2 | This is what makes `b code --local` real |
| 2.5 | `feat(code): let a local session code`: the `via === "local"` gate | 2.4 | **Needs raygen's sign-off.** Small diff, real consequence |

### 9.3 The website (ask 3)

| # | PR | Depends on | Notes |
| --- | --- | --- | --- |
| 3.0 | `feat(sessions): routes to list and read`: `GET /eve/v1/sessions` (JSON from `transcripts.recent()`), `GET /eve/v1/sessions/:id` (lines from `between()`, live tail from `attachSession(id).stream()`) behind the CLI device token (1.0) | 1.0 | ~120 lines, one channel file |
| 3.1 | `feat(sessions): a page`: server-rendered HTML, same styling as `pages.ts`, thread list, thread view, tool calls collapsed | 3.0 | No framework, no build step; it's a read-mostly page |
| 3.2 | `feat(sessions): reply from the page`: a textarea → `attachSession(id).send(..., { auth: delegateAuth("local") })` | 3.1 | Optional; makes it a client, not a viewer |

### 9.4 Isolation (ask 4)

| # | PR | Depends on | Notes |
| --- | --- | --- | --- |
| 4.0 | `fix(memory): carryover only inside chat`: `familyOf()`; `oneOnOne` becomes `family === 'chat'`; `ownerElsewhere` filters `family = 'chat'`; `related()` skips `local` | none | **Do this first, before the CLI exists.** It closes the leak before there is anything to leak |
| 4.1 | `feat(transcripts): family on every line`: column, backfill, `saveTurn` | 4.0 | |
| 4.2 | `feat(memory): where a local session is`: the `where` block from `b_local_session` | 1.2, 4.1 | |

Dependency picture: 4.0 lands alone today. 1.0 → 1.1 → 1.2 → 1.3 is the CLI spine, then 1.5 → 1.6 for the frontend and its extension model. 2.0 → 2.1 → 2.2
is the Mac spine, independent of the CLI until 2.4. 3.0 needs only 1.0. Every "optional"
row can be dropped without breaking the rest.

---

## 10. Risks and unknowns

- **The SSE relay is only as good as the function timeout.** eve's stream face is designed
  to be reconnected (`stream.lease-ended`, cursor-addressed positions), so a lease that ends
  mid-turn is recoverable, but a client that ignores the cursor will drop tokens. The CLI
  must treat `cursor` as its only state. Unmeasured: how long Vercel holds the response here,
  and therefore how many reconnects a long turn costs.
- **A replayed event must not become a replayed action.** `meta.position` makes ingestion
  idempotent, so the CLI keys rendered lines by `(line, index)` and never re-sends because it
  re-read. The `answers` route is the risk: a retried POST with no `idempotencyKey` could
  approve twice, so it requires one.
- **`eve remote connect` is now only a debugging aid.** I read that `vercelOidc()` admits
  same-project `service` callers and that `agent/channels/eve.ts` turns exactly those into
  `delegateAuth("mcp")`, so `eve remote connect --url https://b.raygen.dev` should attach,
  but I did not run it (no Vercel session in my sandbox, and it needs a TTY). It is worth one
  try on the Mac as a way to see a session without the CLI, not as the product.
- **A session's sandbox is fixed at first open.** Everything in section 5 depends on that
  being exactly as the docs say. If eve ever lets a selector re-run, the "escalate to the Mac
  mid-session" design becomes available and this doc's section 5.2 is unnecessarily strict.
- **Long-poll has a cost I haven't measured:** 2.4 idle requests/minute per Mac against
  Vercel function invocations, on raygen's bill. A 60-second backoff after five empty claims
  is the mitigation; the real number needs one day of measurement.
- **The Mac daemon is a root-ish shell on their laptop.** `b local` should run as the user,
  not root, and it will hit TCC prompts (Accessibility, Full Disk) the first time b touches
  something protected. That's a UX cliff worth designing for before shipping, not after.
- **`interaction.opened` in a terminal is security-sensitive**: a phone-only approval prompt
  that a terminal can answer means an approval can be granted at a keyboard someone walked
  away from. Recommend `--no-approvals` by default for the CLI, so approvals still go to
  Slack, and make answering them in the TUI an explicit flag.
- **The `b_transcript` backfill touches every row.** It must be idempotent
  (`WHERE family IS NULL`), must not rewrite `created_at`, and should run as a route like
  `report-title-backfill.ts` did, not in a migration that runs on deploy.
- **Extensions are trusted code, and the trust prompt is the only fence.** A `.b/extensions`
  folder in a cloned repo is attacker-controlled input; `b trust` must print exactly what
  will load and stay per-directory, and `b.prompt()` must stay the only door into the model.
  The moment an extension gets raw HTTP with the device token, the whole boundary in 6.5 is
  gone, so that rule belongs in code review, not in a comment.
- **pi-tui's version churn.** Its README in the current repo shows both `new TUI(terminal)`
  and the newer `TuiMainScreen`/`TuiAltScreen` interface, so the API moved at least once.
  Pin a version, wrap it in `cli/render.ts`, and don't import it anywhere else.

---

## 11. What I could not determine

1. **How much of pi's extension surface raygen actually wants.** Section 6.3 picks a first
   slice (panes, commands, keybindings, renderers, transformers, lifecycle events, state).
   pi also exposes provider registration, virtual models, MCP server registration,
   `setActiveTools`, session tree navigation and compaction overrides; none of those have a
   meaning for a remote loop, and I left them out rather than invent analogues. If they want
   one, it is its own PR.
2. **How long b can hold an SSE response** (`maxDuration` on this Vercel setup). The
   reconnect path is designed, not measured; if the cap is short, a 3-minute tool call may
   cost several reconnects. It changes nothing but the CLI's read loop.
3. **Whether `eve remote connect` reaches b today.** Code path says yes; I did not execute it.
   Now a debugging convenience only.
4. **Where b's session events physically live in production.** b sets no `world`, so it is
   eve's default for Vercel; Vercel's Agent Runs view reads the same store. I did not open
   the Vercel project to confirm retention or query it.
5. **Whether Vercel functions in this project can hold a persistent connection** (Fluid
   compute). I designed around "no", which is true for classic serverless; if it can, a
   WebSocket from the Mac becomes possible and is marginally lower latency than long-poll.
   It changes PR 2.1 only.
6. **How much a Mac sandbox costs in snapshot storage** versus Vercel's, i.e. whether
   defaulting `b code` to the Mac would actually save the plan limit raygen keeps hitting.
   Unmeasured.
