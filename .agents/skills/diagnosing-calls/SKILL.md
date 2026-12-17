---
name: diagnosing-calls
description: "Listens back to and diagnoses b's phone, speaker, and huddle calls from production: transcripts, the audio itself, per-turn latency, whether instant dispatch fired, model and tool timings, and warnings, on one timeline. Use when someone says a call was slow, misheard them, didn't do what they asked, or felt off, or when testing a voice change against real call audio."
---

# Diagnosing calls

Start every call investigation with the call timeline. It merges the clip archive with the call's session timeline (see the reading-production skill for the shared line types) in a few seconds:

```sh
node scripts/prod.mjs calls --since 24h              # pick the call: time, recording, device, length, run ID
node scripts/prod.mjs call latest --audio /tmp/call  # or a recording UUID or a wrun_… run ID
```

It needs `VERCEL_TOKEN` and `B_EVAL_TOKEN` (both set in orbs). `--json` gives the same data structured; `--no-logs` skips the Vercel log fetch.

## Read the timeline before forming a theory

Each line is an offset from the first event. Answer these from it, in order, before reading any code:

1. Did b hear the right words? `CALLER` lines are Fish's transcripts of each clip, and `IN` lines are what reached the agent (the text inside `<content>`). "(no transcript…)" means STT failed and b asked them to repeat. A `CALLER` line with no `IN` after it was dropped as noise or as the caller just listening. A transcript that doesn't fit the conversation (like "100%." between two light commands) is a mishearing: listen to that clip.
2. Did instant dispatch fire? A command with a saved phrase should show `model b/dispatch` steps, `log model_select model=dispatch` and `ability dispatch <slug> phrase=…`. A real model (`deepseek/…`) for a saved command means dispatch missed; compare the `ability_phrase` log line (the phrase b derived) with the saved rows in `ability_phrase`.
3. Where did the time go? A `voice turn N` line splits the delay the caller felt (`first_audio`, from the end of their speech to b's first audio bytes) into `queue` (waiting behind an earlier turn), `stt_wait` (Fish transcription after the endpoint), `to_speech` (the agent turn until its first sentence), and `tts` (Fish speech for that sentence). When `to_speech` dominates, the gap from `CALLER` to `IN` is the voice channel and session handoff, `timing pre_model` is b's setup, and the `model` and `tool` lines are the turn itself. A long gap after a `tool` line with no `model` line means the workflow stalled between steps.
4. Did b talk at the wrong moment? Compare `B` lines to the `tool … completed` line: a filler such as "One moment." sent after the tool finished is wasted time.
5. What warned? `[workflow-sdk] Event log read timed out` points at Vercel's workflow backend; `voice STT failed`/`voice TTS failed` at Fish.

## Listen

`--audio DIR` writes each clip as `NN-side.wav` and `call.wav`, a stereo mix with the caller on the left and b on the right, placed on the call's timeline. Convert to mp3 and pass it to view_media with an objective that names what you expect to hear, such as "say what the caller says at about 12 s; Fish transcribed it as '100%.'":

```sh
ffmpeg -loglevel error -y -i /tmp/call/call.wav /tmp/call/call.mp3
```

Placement is approximate: the archive stamps a caller's clip when transcription finishes and b's when its audio is sent, so caller clips can sit up to a second late. Use the `voice` timing lines, not the mix, for latency. view_media sometimes returns 503 or "fetch failed"; retry it once.

The audio is a private, personal conversation. Keep it under `/tmp` or `.amp/in/orb-backup/`, never in the repository, an artifact, a commit or a test fixture, unless the owner asks for that.

## Reproduce

`scripts/fake-call.mjs` phones b like the PBX bridge: it streams each audio file as the caller in real time, waits for b to finish answering, prints when b's first audio arrived after each utterance, and writes the call as a stereo WAV. The close code says why a call ended (1008 is a wrong `B_VOICE_TOKEN`).

Replay locally first. `pnpm dev:local --no-ui` (see the developing-on-eve skill) runs b with real Fish and models and a throwaway database, so a local call exercises endpointing, transcription, the turn and speech without touching the house:

```sh
B_VOICE_TOKEN=local node scripts/fake-call.mjs --url ws://127.0.0.1:2000 --out /tmp/replay.wav /tmp/call/02-user.wav /tmp/call/07-user.wav
```

The local session has no memory repo, saved phrases or Home Assistant, so it can't show instant dispatch or a real light change. Against production (the default `wss://b.raygen.dev`, with `B_VOICE_TOKEN` from the environment) every utterance is a real owner turn: a light command switches the lights, and b archives the call and runs its call-end turn. Ask the owner before placing a fake call to production, and say what the clips say.

Before claiming a voice fix works, show it on the same evidence that exposed the problem: replay the clip that failed, then run `node scripts/prod.mjs call latest` on the new call and compare the same timeline lines.

## Where the call code lives

- `agent/channels/voice-stream.ts`: the socket route. It only wires the files below together; each takes the connection's `Call`.
- `agent/lib/voice/voice-call.ts`: the `Call` (all state of one connection), the greeting, closing, and the end-of-call turn.
- `agent/lib/voice/voice-protocol.ts`: the token and query parameters, and the events each side sends.
- `agent/lib/voice/voice-endpoint.ts`: endpointing, talking over b, previews and drafts, and queueing the utterance (`flush`).
- `agent/lib/voice/voice-turn.ts`: the turn itself: the call header (`<content>` wraps the spoken words), sentence-by-sentence speech, filler, and the `voice_*` samples.
- `agent/lib/voice/voice-playback.ts`: sending speech (`say`) and cutting it off. `agent/lib/voice/voice-speculation.ts`: predictions and replies prepared ahead. `agent/lib/voice/voice-words.ts`: what counts as speech, an acknowledgement, a hang-up, and how long a pause ends an utterance.
- `agent/lib/voice/voice-audio.ts`: Fish STT (`transcribePcm`) and TTS (`speak`).
- `agent/lib/abilities/dispatch.ts`, `agent/lib/said.ts`, `agent/lib/abilities/abilities.ts` (`phraseOf`, `findPhrase`): instant dispatch.
- `agent/lib/voice/voice-archive.ts`: the clip archive the tool reads. `phone/bridge.py`, `speaker/b_speaker.py`, `huddle/`: the clients. `agent/channels/voice.ts`: `/eve/v1/voice/ended`, the sweep that wakes calls gone quiet and promises never sent.
