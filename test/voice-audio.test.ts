import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

const fish = `
  export const experimental_generateSpeech = async () => ({audio: {uint8Array: globalThis.fishWav}});
  export const experimental_resampleAudio = undefined, transcribe = undefined;
`;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "ai") return { url: "data:text/javascript," + encodeURIComponent(fish), shortCircuit: true };
    return next(specifier, context);
  },
});
const { speak, wavFromPcm } = await import("../agent/lib/voice/voice-audio.ts");

test("Fish playback shortens only excess trailing silence, retaining quiet endings and internal pauses", async () => {
  for (const rate of [8000, 16000]) {
    const frame = rate / 100;
    for (const padding of [5, 12, 37]) {
      const samples = new Int16Array((50 + padding) * frame);
      samples.fill(4000, 0, 10 * frame);
      samples.fill(100, 49 * frame, 50 * frame);
      Object.assign(globalThis, { fishWav: wavFromPcm(new Uint8Array(samples.buffer), rate) });
      const pcm = await speak("Two words.", rate);
      assert.equal(pcm.length, (50 + Math.min(12, padding)) * frame * 2);
      assert.deepEqual(pcm, new Uint8Array(samples.buffer, 0, pcm.length));
    }
  }
});
