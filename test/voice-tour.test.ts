// Offline check of the voice tour script builder, its Postgres queue, and the voice_tour owner gate.
// Fake query only: no Postgres, no PBX, no gateway speech call, and no Fish title lookup.
import assert from "node:assert/strict";
import { test } from "node:test";

import { TTS_MODEL, TTS_VOICE } from "../agent/lib/voice-audio.ts";
import { TOUR_MODEL, TOUR_SENTENCE, TOUR_VOICES, buildTour, createTourQueue, tourText, type TourLine } from "../agent/lib/voice-tour.ts";
import voiceTourTool from "../agent/tools/voice_tour.ts";

test("buildTour numbers and names the voices, with the current voice last", () => {
  const lines = buildTour({ voices: TOUR_VOICES, current: { model: "custom/model", voiceId: "current-voice" } });
  assert.deepEqual(
    lines.map((l) => l.intro),
    ["voice one, Sarah", "voice two, Polo", "voice three, Selene", "voice four, Adrian", "voice five, Ethan", "and last, the one you have now"],
  );
  assert.equal(lines[0]!.model, TOUR_MODEL);
  assert.deepEqual(lines.at(-1), { intro: "and last, the one you have now", model: "custom/model", voiceId: "current-voice" });
  assert.equal(tourText(lines[0]!), `voice one, Sarah. ${TOUR_SENTENCE}`);
  assert.equal(tourText(lines.at(-1)!), `and last, the one you have now. ${TOUR_SENTENCE}`);
});

test("buildTour falls back to the built-in voice when none is configured", () => {
  const lines = buildTour({ voices: [{ label: "Sarah", voiceId: TOUR_VOICES[0]!.voiceId }], current: null });
  assert.deepEqual(lines.at(-1), { intro: "and last, the one you have now", model: TTS_MODEL, voiceId: TTS_VOICE });
});

test("buildTour does not duplicate the current voice when it is already in the list", () => {
  const lines = buildTour({
    voices: TOUR_VOICES,
    current: { model: TOUR_MODEL, voiceId: TOUR_VOICES[1]!.voiceId },
  });
  assert.equal(lines.length, 5);
  assert.deepEqual(
    lines.map((l) => l.intro),
    ["voice one, Sarah", "voice two, Polo", "voice three, Selene", "voice four, Adrian", "voice five, Ethan"],
  );
});

test("buildTour carries a custom sentence on every line, and announces unnamed voices by number", () => {
  const lines = buildTour({ voices: [{ voiceId: "abc" }], sentence: "custom line here", current: { model: "m", voiceId: "v" } });
  assert.equal(lines[0]!.intro, "voice 1");
  assert.equal(tourText(lines[0]!), "voice 1. custom line here");
  assert.equal(tourText(lines.at(-1)!), "and last, the one you have now. custom line here");
});

function fakeTourDb() {
  let queued: TourLine[] | null = null;
  const query = async (text: string, values?: unknown[]) => {
    if (text.startsWith("insert into b_voice_tour")) {
      queued = JSON.parse(values![0] as string) as TourLine[];
      return { rows: [] };
    }
    if (text.startsWith("delete from b_voice_tour")) {
      const lines = queued;
      queued = null;
      return { rows: lines ? [{ lines }] : [] };
    }
    return { rows: [] };
  };
  return { query };
}

test("the tour queue returns what was queued once, and nothing the second time", async () => {
  const fake = fakeTourDb();
  const queue = createTourQueue(fake.query);
  assert.equal(await queue.takeTour(), null);

  const lines = buildTour({ voices: TOUR_VOICES, current: { model: "custom/model", voiceId: "current-voice" } });
  await queue.queueTour(lines, "session-1");
  assert.deepEqual(await queue.takeTour(), lines);
  assert.equal(await queue.takeTour(), null);

  // A custom sentence rides along in the stored lines, so it survives the queue.
  const custom = buildTour({ voices: TOUR_VOICES, sentence: "custom line here", current: null });
  await queue.queueTour(custom, "session-1");
  assert.deepEqual(await queue.takeTour(), custom);
});

test("TOUR_VOICES is five entries with 32-hex ids and a description each", () => {
  assert.equal(TOUR_VOICES.length, 5);
  assert.deepEqual(
    TOUR_VOICES.map((v) => v.label),
    ["Sarah", "Polo", "Selene", "Adrian", "Ethan"],
  );
  for (const voice of TOUR_VOICES) {
    assert.match(voice.voiceId, /^[0-9a-f]{32}$/);
    assert.ok(voice.description.trim());
  }
  assert.equal(TOUR_MODEL, "fish-audio/s3-pro");
  assert.equal(TOUR_SENTENCE, "hey, it's b. i can hear you fine, so what's up?");
});

// eve keeps the defineDynamic callback on its sentinel under this cross-instance symbol, with no
// public evaluator export (the same trick test/model-select.test.ts uses for the model resolver),
// so drive that resolver with a fake ctx and assert on what it returns.
const resolveTool = (voiceTourTool as unknown as Record<symbol, (ctx: never) => unknown>)[Symbol.for("eve.dynamic")];

const ctxFor = (role: string) =>
  ({
    session: { auth: { current: { attributes: { role } } } },
  }) as never;

test("voice_tour is owner-only: null for a guest, a tool for the owner", async () => {
  assert.equal(typeof resolveTool, "function");
  assert.equal(await resolveTool(ctxFor("guest")), null);
  assert.ok(await resolveTool(ctxFor("owner")));
});
