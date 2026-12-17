// Voice notes on WhatsApp and iMessage: finding one in a message, the line b is shown instead of it,
// and reading the words out of the audio. No network: the transcription model is injected.
import assert from "node:assert/strict";
import { test } from "node:test";

const { audioNote, describeAudio, transcribeAudio } = await import("../agent/lib/photon/photon-voice.ts");
const { cleanTranscript } = await import("../agent/lib/voice/voice-audio.ts");

const NOTE = "pho_att_01k2m3n4p5q6r7s8t9v0w1x2y";
const bytes = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x00, 0x02]);

test("a voice note is found by its part, with the length Photon reports", () => {
  const note = audioNote(
    { type: "voice", attachmentId: NOTE, metadata: { voice: { durationMs: 4200 } } },
    [{ attachmentId: NOTE, kind: "audio", mimeType: "audio/ogg" }],
  );
  assert.deepEqual({ kind: note?.kind, seconds: note?.seconds, attachmentId: note?.attachmentId, transcript: note?.transcript }, {
    kind: "voice",
    seconds: 4,
    attachmentId: NOTE,
    transcript: undefined,
  });
});

test("a transcript the sender's platform made is carried through", () => {
  const note = audioNote({ type: "voice", attachmentId: NOTE, metadata: { voice: { transcript: "  book the dentist ", durationMs: 3000 } } });
  assert.equal(note?.transcript, "book the dentist");
  assert.equal(describeAudio(note!, note?.transcript), '[voice note, 3s: "book the dentist"]');
  // An empty or whitespace transcript is not a transcript.
  assert.equal(audioNote({ type: "voice", attachmentId: NOTE, metadata: { voice: { transcript: "   " } } })?.transcript, undefined);
});

test("a voice part nested in a group is found too, and a video's whisper is not audio", () => {
  const grouped = audioNote({ type: "group", parts: [{ type: "text", text: "listen" }, { type: "voice", attachmentId: NOTE }] });
  assert.equal(grouped?.kind, "voice");
  // A group with nothing audio in it is not a voice note.
  assert.equal(audioNote({ type: "group", parts: [{ type: "text", text: "just words" }] }), undefined);
  // Nor is a message with no audio at all.
  assert.equal(audioNote({ type: "text", text: "no audio here" }, [{ kind: "audio", mimeType: "image/png", name: "cat.png" }]), undefined);
  assert.equal(audioNote(undefined), undefined);
  // A malformed tree ends instead of recursing forever.
  assert.equal(audioNote({ type: "group", parts: [{ type: "group", parts: [{ type: "group", parts: [{ type: "group" }] }] }] }), undefined);
});

test("audio with no voice part is still read: WhatsApp sometimes sends the file alone", () => {
  for (const file of [
    { kind: "audio" as const, mimeType: "audio/ogg", name: "note.ogg" },
    { kind: "audio" as const, name: "PTT-20261211-WA0001.opus" },
    { kind: "audio" as const, mimeType: "application/octet-stream", name: "note.m4a" },
  ]) {
    const note = audioNote({ type: "attachment", attachmentId: NOTE }, [file]);
    assert.equal(note?.kind, "audio");
    assert.equal(note?.name, file.name);
  }
});

test("the line says what it is, how long, and what it said, or that b couldn't tell", () => {
  const voice = { kind: "voice" as const };
  assert.equal(describeAudio(voice, "hey, is the deploy done?"), '[voice note: "hey, is the deploy done?"]');
  assert.equal(describeAudio({ ...voice, seconds: 12 }, "spaced\nout   words"), '[voice note, 12s: "spaced out words"]');
  assert.equal(describeAudio(voice), "[voice note: b couldn't make out the words]");
  assert.equal(describeAudio({ kind: "audio", name: "song.mp3" }, undefined), '[audio file "song.mp3": b couldn\'t make out the words]');
});

test("reading the words sends the file itself, cleaned of the model's labels", async () => {
  const seen: { audio: unknown; model: string }[] = [];
  const text = await transcribeAudio(bytes, {
    transcribe: (async (call: { model: string; audio: unknown }) => {
      seen.push(call);
      return { text: "<|speaker:0|> [composed] hey b, the printer is stuck" };
    }) as never,
  });
  assert.equal(text, "hey b, the printer is stuck");
  assert.deepEqual(seen.map((call) => call.model), ["fish-audio/transcribe-2-pro"]);
  assert.equal(seen[0]!.audio, bytes);
});

test("an empty file, an oversized file, and a model that hears nothing all read as nothing", async () => {
  let called = 0;
  const transcribe = (async () => {
    called += 1;
    return { text: "  " };
  }) as never;
  assert.equal(await transcribeAudio(new Uint8Array(), { transcribe }), undefined);
  assert.equal(await transcribeAudio(null, { transcribe }), undefined);
  assert.equal(await transcribeAudio(new Uint8Array(21 * 1024 * 1024), { transcribe }), undefined);
  assert.equal(called, 0, "nothing that can't be a voice note reaches the model");
  assert.equal(await transcribeAudio(bytes, { transcribe }), undefined);
});

test("a model that fails is a note b couldn't read, not a broken turn", async () => {
  const transcribe = (async () => {
    throw new Error("gateway said no");
  }) as never;
  assert.equal(await transcribeAudio(bytes, { transcribe }), undefined);
});

test("the model's own labels come off a transcript", () => {
  assert.equal(cleanTranscript("<|speaker:0|> [composed] hi there"), "hi there");
  assert.equal(cleanTranscript("a\n\nb"), "a b");
});
