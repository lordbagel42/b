#!/usr/bin/env node
// Slack huddle <-> b's voice socket, run on a Satellite (install.sh).
//
// A huddle is an Amazon Chime meeting. b's huddle tool calls Slack's client API (rooms.join, with the
// user account's xoxc token and xoxd cookie) and posts the Chime meeting and attendee it gets back to
// POST /join here. This joins with the Chime SDK in headless Chromium, sends everyone's mixed audio to
// b's voice socket as 16 kHz PCM (device=huddle), and plays what b says back into the huddle. Chime's
// volume indicators say who is talking; that goes to b too, so only the owner's voice runs as the owner.
// Listens on 127.0.0.1 only: b reaches it through the Satellite's fetch proxy.
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import puppeteer from "puppeteer-core";

const PORT = Number(process.env.HUDDLE_PORT ?? 8791);
const B = (process.env.B_VOICE_URL ?? "wss://b.raygen.dev").replace(/\/$/, "");
const TOKEN = process.env.B_VOICE_TOKEN;
const HERE = dirname(fileURLToPath(import.meta.url));

let browser;
/** channel ID -> { page, ws, joinedAt } */
const huddles = new Map();

async function getBrowser() {
  if (browser?.connected) return browser;
  browser = await puppeteer.launch({
    executablePath: process.env.CHROMIUM ?? "/usr/bin/chromium",
    headless: true,
    args: ["--no-sandbox", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required", "--allow-file-access-from-files"],
  });
  return browser;
}

async function join_(channel, meeting, attendee) {
  if (huddles.has(channel)) await leave(channel);
  const page = await (await getBrowser()).newPage();
  page.on("console", (m) => m.type() === "error" && console.error(`[${channel}] page:`, m.text()));
  const ws = new WebSocket(`${B}/eve/v1/voice/stream?rate=16000&device=huddle&channel=${channel}&token=${encodeURIComponent(TOKEN)}`);
  ws.binaryType = "arraybuffer";
  const entry = { page, ws, joinedAt: Date.now() };
  huddles.set(channel, entry);

  // b -> page: what b says, and "clear" when someone talks over it.
  ws.onmessage = (event) => {
    if (typeof event.data === "string") {
      if (event.data.includes('"clear"')) page.evaluate(() => window.clearPlayback()).catch(() => {});
      return;
    }
    page.evaluate((b64) => window.playPcm(b64), Buffer.from(event.data).toString("base64")).catch(() => {});
  };
  ws.onclose = () => huddles.get(channel) === entry && leave(channel);

  // Page -> b: mixed huddle audio and who's talking.
  await page.exposeFunction("sendPcm", (b64) => ws.readyState === 1 && ws.send(Buffer.from(b64, "base64")));
  await page.exposeFunction("sendSpeaker", (id) => ws.readyState === 1 && ws.send(JSON.stringify({ type: "speaker", id })));
  await page.exposeFunction("ended", () => leave(channel));

  try {
    await page.goto(`file://${join(HERE, "page.html")}`);
    await page.evaluate((m, a) => window.joinHuddle(m, a), meeting, attendee);
  } catch (error) {
    await leave(channel);
    throw error;
  }
  console.log(`joined huddle in ${channel}`);
}

async function leave(channel) {
  const entry = huddles.get(channel);
  if (!entry) return false;
  huddles.delete(channel);
  await entry.page.evaluate(() => window.leaveHuddle()).catch(() => {});
  entry.ws.close();
  await entry.page.close().catch(() => {});
  console.log(`left huddle in ${channel}`);
  return true;
}

createServer(async (req, res) => {
  const reply = (status, body) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  try {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    if (req.url === "/status") {
      return reply(200, { huddles: [...huddles].map(([channel, h]) => ({ channel, minutes: Math.round((Date.now() - h.joinedAt) / 60_000) })) });
    }
    if (req.url === "/join" && req.method === "POST") {
      if (!TOKEN) return reply(500, { error: "B_VOICE_TOKEN isn't set on this Satellite" });
      const { channel, meeting, attendee } = body;
      if (!/^[CGD][A-Z0-9]+$/.test(channel ?? "") || !meeting || !attendee) return reply(400, { error: "need channel, meeting, attendee" });
      await join_(channel, meeting, attendee);
      return reply(200, { joined: channel });
    }
    if (req.url === "/leave" && req.method === "POST") return reply(200, { left: await leave(body.channel) });
    reply(404, { error: "not found" });
  } catch (error) {
    reply(500, { error: String(error?.message ?? error) });
  }
}).listen(PORT, "127.0.0.1", () => console.log(`huddle bridge on 127.0.0.1:${PORT}`));
