// Phones b like the PBX bridge does: streams audio files as the caller, in real time, with
// silence between them, and records what b says back. Every utterance is a real owner turn
// on the target deployment, so a command acts on real devices. See .agents/skills/diagnosing-calls.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const USAGE = `usage: node scripts/fake-call.mjs [--url wss://…] [--device phone|speaker] [--wait 6] [--tail 12]
         [--out call.wav] <audio file>...
Each file is converted to 16-bit mono PCM with ffmpeg. B_VOICE_TOKEN must hold the deployment's token.`;

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const i = args.indexOf(name);
  if (i < 0) return fallback;
  const [, value] = args.splice(i, 2);
  return value;
};
const base = option("--url", process.env.B_VOICE_URL ?? "wss://b.raygen.dev");
const device = option("--device", "phone");
const waitMs = Number(option("--wait", "6")) * 1000;
const tailMs = Number(option("--tail", "12")) * 1000;
const out = option("--out", "/tmp/fake-call.wav");
if (!args.length || !process.env.B_VOICE_TOKEN) {
  console.error(USAGE);
  process.exit(2);
}

const rate = device === "speaker" ? 16000 : 8000;
const frameBytes = (rate / 50) * 2;
const pcmOf = (file) =>
  execFileSync("ffmpeg", ["-loglevel", "error", "-i", file, "-f", "s16le", "-ac", "1", "-ar", String(rate), "-"], {
    maxBuffer: 64 * 1024 * 1024,
  });
const utterances = args.map((file) => ({ file, pcm: pcmOf(file) }));

const url = new URL("/eve/v1/voice/stream", base);
url.searchParams.set("device", device);
url.searchParams.set("rate", String(rate));
const socket = new WebSocket(url, { headers: { authorization: `Bearer ${process.env.B_VOICE_TOKEN}` } });
socket.binaryType = "arraybuffer";

const started = performance.now();
const now = () => performance.now() - started;
const stamp = (ms = now()) => `+${(ms / 1000).toFixed(2).padStart(6)}s`;
const sent = []; // [ms, pcm] the caller's side
const heard = []; // [ms, pcm] b's side, by arrival
let lastHeard = -Infinity;
let pendingEnd; // when the current utterance ended, until b's first audio after it

socket.addEventListener("message", ({ data }) => {
  const at = now();
  if (typeof data === "string") {
    console.log(`${stamp(at)}  event   ${data}`);
    return;
  }
  const pcm = Buffer.from(data);
  if (pendingEnd !== undefined) {
    console.log(`${stamp(at)}  B       first audio ${Math.round(at - pendingEnd)}ms after the caller stopped`);
    pendingEnd = undefined;
  } else if (at - lastHeard > 1500) console.log(`${stamp(at)}  B       audio`);
  // The bridge plays audio as it arrives, queued behind what is still playing.
  const previous = heard.at(-1);
  const playFrom = previous ? Math.max(at, previous[0] + previous[1].length / 2 / (rate / 1000)) : at;
  heard.push([playFrom, pcm]);
  lastHeard = at;
});

const closed = new Promise((resolve) =>
  socket.addEventListener("close", ({ code, reason }) => {
    console.log(`${stamp()}  closed  ${code}${reason ? ` ${reason}` : ""}${code === 1008 ? " (check B_VOICE_TOKEN and --url)" : ""}`);
    resolve();
  }),
);
await new Promise((resolve, reject) => {
  socket.addEventListener("open", resolve, { once: true });
  socket.addEventListener("error", () => reject(new Error(`could not connect to ${url.origin}`)), { once: true });
});
console.log(`${stamp()}  open    ${url.origin} as ${device} at ${rate} Hz`);

// Stream at real time like AudioSocket: silence between utterances keeps the endpointer running.
const silence = Buffer.alloc(frameBytes);
let next = performance.now();
async function stream(pcm) {
  for (let i = 0; i < pcm.length && socket.readyState === WebSocket.OPEN; i += frameBytes) {
    const frame = pcm.subarray(i, i + frameBytes);
    socket.send(frame.length === frameBytes ? frame : Buffer.concat([frame, silence]).subarray(0, frameBytes));
    next += 20;
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, next - performance.now())));
  }
}
const quietFor = async (ms) => stream(Buffer.alloc(Math.round((ms / 1000) * rate) * 2));
// Let b greet first, then wait for its audio to stop before each utterance.
async function untilQuiet() {
  const deadline = now() + 30_000;
  do await quietFor(500);
  while (socket.readyState === WebSocket.OPEN && (now() - lastHeard < 1200 || pendingEnd !== undefined) && now() < deadline);
}

await quietFor(waitMs / 2);
await untilQuiet();
for (const { file, pcm } of utterances) {
  if (socket.readyState !== WebSocket.OPEN) break;
  console.log(`${stamp()}  CALLER  ${file} (${(pcm.length / 2 / rate).toFixed(1)}s)`);
  sent.push([now(), pcm]);
  await stream(pcm);
  pendingEnd = now();
  await quietFor(waitMs);
  await untilQuiet();
}
await quietFor(tailMs);
if (socket.readyState === WebSocket.OPEN) socket.close(1000, "fake caller hung up");
await closed;

const end = Math.max(now(), ...heard.map(([at, pcm]) => at + pcm.length / 2 / (rate / 1000)));
const mix = Buffer.alloc(Math.ceil((end * rate) / 1000) * 4);
for (const [side, clips] of [
  [0, sent],
  [1, heard],
]) {
  for (const [at, pcm] of clips) {
    const offset = Math.round((at * rate) / 1000);
    for (let i = 0; i + 1 < pcm.length && (offset + i / 2) * 4 + 3 < mix.length; i += 2) {
      mix.writeInt16LE(pcm.readInt16LE(i), (offset + i / 2) * 4 + side * 2);
    }
  }
}
const header = Buffer.alloc(44);
header.write("RIFF", 0);
header.writeUInt32LE(36 + mix.length, 4);
header.write("WAVEfmt ", 8);
header.writeUInt32LE(16, 16);
header.writeUInt16LE(1, 20);
header.writeUInt16LE(2, 22);
header.writeUInt32LE(rate, 24);
header.writeUInt32LE(rate * 4, 28);
header.writeUInt16LE(4, 32);
header.writeUInt16LE(16, 34);
header.write("data", 36);
header.writeUInt32LE(mix.length, 40);
writeFileSync(out, Buffer.concat([header, mix]));
console.log(`wrote ${out} (caller left, b right)`);
