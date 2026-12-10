# Why "call me" took so long, and the tool that fixes it

Owner's report: a big delay between asking "call me on my phone" and the phone actually ringing.
Here is what the record says, worst part first.

## 1. For most of that day the capability did not exist

- **2026-12-09 19:38** — he asked for a call. There was no call tool at all: `agent/lib/telnyx.ts`
  was SMS-only, and the Telnyx channel is a text channel. Nothing could have rung.
- **2026-12-09 22:15** — the first real outbound call finally rang, once the PBX originate endpoint
  existed on VM 233 and `start_call` shipped. That is **~2h37m** from the ask to the first ring.
- Everything else measured since then is seconds. The honest shape of this complaint is "the feature
  did not exist yet", and no tool design fixes that. But the next three are real and are what I can fix.

## 2. The tool asked me to make choices he had already made

`start_call(to, flow, timeout_s)` makes every "call me" a decision: which flow (`ring`, `b-voice`,
`codex-voice`, `ha-voice`), how long to ring, then a *second* tool (`get_call`) to find out whether it
rang, and a *third* (`hang_up_call`) to end it. "Call me" always means the same thing — his phone,
b on the line — so the mode choice was pure cost paid in model turns, and each turn here is
2–5 seconds of thinking plus a tool round trip.

Measured from the traces, the per-turn cost is small and the turn count is what hurts:

| what | wall clock | tool calls |
| --- | --- | --- |
| one quick turn (00:29:25 run, turn 0) | 2.3s | 0 |
| a turn that did real work (turn 1) | 5.3s | 3 |
| a turn that also did unrelated work (00:42:08 run) | **5m42s** | **72** |
| text "you can try calling me" → call placed (00:50:53) | 10s | — |

The last row is the proof that the pipe is fine: once the path is one short turn, the phone is
ringing in ten seconds. The 5m42s row is the failure mode — a call request lands in a turn that is
already busy with a dozen other jobs, and the ring queues behind all of them.

## 3. Every call to his own phone waited on an approval tap

`start_call` is approval-gated for every target, including his own desk phone and his own cell. That
is a human round trip on a request he just made, and on 2026-12-09 it went wrong in the worse way:
an approval-gated call came back "ignored" with nothing placed, and I had to read state to work out
what happened. Approval belongs on calls to people who did not ask to be called. It does not belong
on "ring my phone, I am standing next to it".

## 4. Nothing told me to just do it

The instructions never mentioned the phone at all. With no rule, the cost of asking "which phone?"
looks free from the inside, and it is exactly what makes a five-second action a two-minute one.

## The fix: `call_me`

`agent/tools/call_me.ts`. One tool, one job.

- `call_me` with no arguments rings the desk phone. `"mobile"` rings his cell. A number or a SEP
  device name also works, for the rare case he means a specific phone.
- Flow is fixed at `b-voice` — the only thing "call me" ever meant — so there is no mode to pick.
- **No approval tap for his own phones** (the desk phone, his cell, and anything in
  `CALL_ME_NUMBERS`). Any other number keeps the `start_call`-style gate, because that is a call to
  someone who did not ask for it.
- It returns **while the phone is still ringing** (`{ringing: true, call_id}`), not when the call
  ends, so it never sits waiting on an answer. `get_call` and `hang_up_call` still work on its
  `call_id`.
- `agent/lib/pbx.ts` gained `desk` / `mobile` / `phone` aliases so the natural words work.
- `agent/instructions.md` gained a short `# Phones` section: when he says "call me", ring his phone
  that turn, say one line, and don't ask which phone.

Tests: `test/call_me.test.ts` covers the approval skip for his own phones, the gate on a stranger's
number, guests getting no tool at all, one request per call, `b-voice` as the flow, and returning
while ringing. `test/pbx.test.ts` still passes unchanged. 12/12 pass, `tsc` clean.

## Still open

- Calls placed from a delegate channel (events, MCP, voice) still can't be approved, so `call_me`
  to a stranger's number from those is refused by design. His own phones are not affected.
- The PBX has no push event for "answered", so "it's ringing" is still a polled second look. If the
  ring and the pickup ever need to be distinct, that needs a websocket or webhook on the PBX side.
