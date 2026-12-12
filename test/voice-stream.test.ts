import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";

process.env.B_VOICE_TOKEN = "offline";
const audio = `
  export const SAMPLE_RATE = 8000;
  export const level = frame => frame[0];
  export const speak = async text => Buffer.from(text);
  export const transcribePcm = async pcm => 'test utterance ' + pcm.length;
`;
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.endsWith("/voice-audio.js")) return { url: "data:text/javascript," + encodeURIComponent(audio), shortCircuit: true };
    return next(specifier, context);
  },
});
const { default: voice } = await import("../agent/channels/voice-stream.ts");

function connect(query: string) {
  const turns: { text: string; options: any }[] = [];
  const sent: (string | Buffer)[] = [];
  const from = () => ({
    send: async (text: string, options: any) => {
      turns.push({ text, options });
      return { sessionId: "test", stream: () => [] };
    },
  });
  const peer = { send: (frame: string | Buffer) => sent.push(frame) };
  const socket = (voice.routes[0] as any).handler(new Request(`https://example.org/?token=offline${query}`), { from });
  socket.open(peer);
  return {
    turns,
    sent,
    pcm: (length: number, value = 1) => socket.message(peer, { uint8Array: () => new Uint8Array(length).fill(value) }),
    end: () => socket.message(peer, { rawData: '{"type":"end"}' }),
  };
}

test("speaker completes once per end marker even across the audio cap", async () => {
  const speaker = connect("&device=speaker&rate=16000");
  speaker.pcm(639990);
  speaker.pcm(50);
  speaker.pcm(32000);
  await setImmediate();
  assert.deepEqual(speaker.sent, []);
  speaker.end();
  speaker.pcm(640000);
  speaker.end();
  await setImmediate();
  assert.deepEqual(
    speaker.turns.map((t) => t.options.answerText),
    ["test utterance 640000"],
  );
  assert.equal(speaker.sent.filter((frame) => JSON.parse(String(frame)).state === "end").length, 2);
});
