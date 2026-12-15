// Read-only views of production for developers: any conversation as one timeline, calls with
// their audio, grouped errors, deployments, and ad hoc SQL. Database reads run in a read-only
// transaction. See .agents/skills/reading-production/SKILL.md.
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";

const PROJECT = "prj_hryHLzSn6mRbsQVKPFrPHR51G0Fc";
const TEAM = "team_sQqIIVtfELXBYG1ZY4aHqpDb";
const BASE = process.env.B_URL ?? "https://b.raygen.dev";
const USAGE = `usage: node scripts/prod.mjs <command>
  sessions [--since 24h] [--app slack]          recent conversations on every channel
  session [latest|<wrun_…>] [--app slack]       one conversation as a timeline
          [--since 2h] [--full] [--no-logs] [--json]   (--since: only its last 2h)
  calls [--since 48h]                           recent voice recordings
  call [latest|<recording>|<wrun_…>]            a call: the session timeline plus clips
          [--audio DIR] [--full] [--no-logs] [--json]
  errors [--since 1h]                           warnings and errors, grouped (last day only)
  deploys [--limit 5]                           recent production deployments
  sql "<select …>"                              any read-only query`;

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const value = args[i + 1];
  const bare = value === undefined || value.startsWith("--");
  args.splice(i, bare ? 1 : 2);
  return bare ? true : value;
};

async function vercel(path) {
  if (!process.env.VERCEL_TOKEN) throw new Error("Set VERCEL_TOKEN (or POSTGRES_URL for database-only commands)");
  const response = await fetch(`https://api.vercel.com${path}${path.includes("?") ? "&" : "?"}teamId=${TEAM}`, {
    headers: { authorization: `Bearer ${process.env.VERCEL_TOKEN}` },
  });
  if (!response.ok) throw new Error(`Vercel ${path}: ${response.status}`);
  return response.json();
}

// The list endpoint never decrypts; reading one variable by ID does (not for "sensitive" ones).
async function databaseUrl() {
  if (process.env.POSTGRES_URL) return process.env.POSTGRES_URL;
  const { envs } = await vercel(`/v10/projects/${PROJECT}/env`);
  const env = envs.find((e) => e.key === "POSTGRES_URL" && e.target.includes("production"));
  return (await vercel(`/v1/projects/${PROJECT}/env/${env.id}`)).value;
}

async function readOnly(run) {
  // pg treats sslmode=require as verify-full, which Neon's pooler certificate chain fails here.
  const url = new URL(await databaseUrl());
  url.searchParams.delete("sslmode");
  const client = new pg.Client({ connectionString: url.href, ssl: { rejectUnauthorized: false }, statement_timeout: 20_000 });
  await client.connect();
  try {
    await client.query("begin read only");
    return await run((text, values) => client.query(text, values).then((r) => r.rows));
  } finally {
    await client.query("rollback").catch(() => {});
    await client.end();
  }
}

const hours = (value) => {
  const match = /^(\d+)([hd])$/.exec(value);
  if (!match) throw new Error(`--since takes hours or days, like 48h or 7d`);
  return Number(match[1]) * (match[2] === "d" ? 24 : 1);
};

const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const oneLine = (text) =>
  String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
// What the person actually said: channels wrap it in <content> under a header; the rest
// (routines, worker reports, call ends) lead with a bracketed header line worth keeping.
function said(text, max) {
  const content = /<content>\n?([\s\S]*?)\n?<\/content>/.exec(text ?? "");
  return clip(oneLine(content ? content[1] : text), max);
}

// ---------------------------------------------------------------- Vercel runtime logs

// Vercel keeps runtime logs for about a day. Older windows return nothing, not an error.
function vercelLogs(from, to, query) {
  const result = spawnSync(
    "pnpm",
    [
      "dlx",
      "vercel@69.1.0",
      "logs",
      "--token",
      process.env.VERCEL_TOKEN ?? "",
      "--scope",
      TEAM,
      "-p",
      PROJECT,
      "--since",
      from.toISOString(),
      "--until",
      to.toISOString(),
      "-n",
      "10000",
      "--json",
      ...(query ? ["-q", query] : []),
    ],
    { encoding: "utf8", maxBuffer: 512 * 1024 * 1024, timeout: 180_000 },
  );
  if (result.status !== 0) return { error: (result.stderr || String(result.error)).trim().split("\n").slice(-3).join(" ") };
  const records = [];
  for (const line of result.stdout.split("\n")) {
    if (!line.startsWith("{")) continue;
    const { type, data } = JSON.parse(line);
    // Node's own deprecation and SSL-mode notices arrive on stderr as errors on every cold start.
    if (type === "log" && !/^\(node:\d+\) (\[\w+\] )?\w*Warning:/.test(data.message ?? "")) records.push(data);
  }
  return { records };
}

// Records use "warn"; the CLI's help says "warning".
const loud = (level) => ["warn", "warning", "error", "fatal"].includes(level);
const LOGGED = /^(model_select|model_call|model_fallback|model_ttft|pre_model|memory_recall|memory_fill|ability_phrase|sign_in|learn) /;

function brief(message) {
  const match = LOGGED.exec(message);
  if (!match) return clip(oneLine(message), 240);
  try {
    const data = JSON.parse(message.slice(match[0].length));
    const pick = {
      model_select: () => `model=${data.model} resolver=${data.ms}ms dispatch=${data.dispatch}ms`,
      model_call: () => `${data.model} ${data.outcome} ${data.durationMs}ms in=${data.inputTokens} out=${data.outputTokens}`,
      pre_model: () => `${data.ms}ms ${JSON.stringify(data.marks ?? {})}`,
      memory_recall: () => `${data.totalMs}ms`,
    }[match[1]];
    return `${match[1]} ${pick ? pick() : clip(JSON.stringify(data), 200)}`;
  } catch {
    return clip(oneLine(message), 240);
  }
}

// ---------------------------------------------------------------- eve's session stream

// Every fact eve recorded for a session: deliveries, turns, model and tool calls, text, usage.
// B_EVAL_TOKEN acts as the owner (agent/channels/eve.ts). Sessions older than about five days return 410.
async function eveFacts(session) {
  if (!process.env.B_EVAL_TOKEN) return { error: "B_EVAL_TOKEN unset, so eve's session stream was skipped" };
  const response = await fetch(`${BASE}/eve/v1/session/${session}/stream?follow=false`, {
    headers: { authorization: `Bearer ${process.env.B_EVAL_TOKEN}` },
    signal: AbortSignal.timeout(60_000),
  });
  if (response.status === 404 || response.status === 410)
    return { error: "eve no longer has this session's events (older sessions expire); text below is from b_transcript" };
  if (!response.ok) return { error: `eve session stream: ${response.status}` };
  const facts = [];
  for (const line of (await response.text()).split("\n")) {
    if (!line.startsWith('{"at"')) continue;
    const { at, facts: batch } = JSON.parse(line);
    for (const fact of batch) facts.push({ at: new Date(at), ...fact });
  }
  return { facts };
}

function factEvents(facts, max) {
  const events = [];
  const started = new Map(); // runId / callId / turnId -> { at, label }
  const stats = { turns: 0, models: {}, tools: 0, failedTools: 0, inputTokens: 0, outputTokens: 0, channels: new Set(), firstText: [] };
  let turnStart;
  let firstTextSeen = false;
  for (const { at, type, data } of facts) {
    const add = (what, text) => events.push({ at, what, text });
    switch (type) {
      case "session.started":
        add("eve", `session started on ${data.runtime?.build?.gitSha?.slice(0, 7) ?? "?"} (eve ${data.runtime?.eveVersion ?? "?"})`);
        break;
      case "delivery.admitted":
        stats.channels.add(data.source?.channel);
        break;
      case "delivery.consumed": {
        const text = (data.parts ?? []).map((p) => (p.kind === "text" ? p.text : `[${p.kind}]`)).join(" ");
        add("IN", `${data.turnId}: "${said(text, max)}"`);
        break;
      }
      case "turn.started":
        stats.turns++;
        turnStart = at;
        firstTextSeen = false;
        started.set(data.turnId, at);
        break;
      case "turn.settled": {
        const ms = started.has(data.turnId) ? at - started.get(data.turnId) : null;
        add("turn", `${data.turnId} ${data.outcome} in ${ms}ms`);
        break;
      }
      case "delivery.settled":
        if (data.outcome !== "handled") add("eve", `delivery ${data.outcome}`);
        break;
      case "model.started":
        stats.models[data.modelId] = (stats.models[data.modelId] ?? 0) + 1;
        started.set(data.runId, { at, label: data.modelId, attempt: data.attempt });
        break;
      case "model.settled": {
        const s = started.get(data.runId);
        const failed =
          data.outcome !== "completed" ? ` ${data.outcome.toUpperCase()}${data.error ? ` ${oneLine(data.error.message)}` : ""}` : "";
        add(
          "model",
          `${s?.label ?? "?"} ${data.finishReason ?? ""} ${s ? at - s.at : "?"}ms${s?.attempt ? ` attempt ${s.attempt}` : ""}${failed}`,
        );
        break;
      }
      case "usage.recorded":
        stats.inputTokens += data.usage?.inputTokens ?? 0;
        stats.outputTokens += data.usage?.outputTokens ?? 0;
        break;
      case "call.requested":
        stats.tools++;
        started.set(data.callId, { at, label: data.capability?.name ?? "?" });
        add("tool", `${data.capability?.name} ${clip(JSON.stringify(data.input ?? {}), Math.min(max, 160))}`);
        break;
      case "call.settled": {
        const s = started.get(data.callId);
        const ok = data.outcome === "completed";
        if (!ok) stats.failedTools++;
        const why = ok ? "" : ` ${clip(oneLine(data.error?.message ?? data.output), max)}`;
        add(ok ? "tool" : "FAILED", `${s?.label ?? "?"} ${data.outcome} in ${s ? at - s.at : "?"}ms${why}`);
        break;
      }
      case "content.completed":
        if (data.kind !== "text") break;
        if (!firstTextSeen && turnStart) stats.firstText.push(at - turnStart);
        firstTextSeen = true;
        add(data.phase === "reply" ? "OUT" : "says", `"${clip(oneLine(data.value), max)}"`);
        break;
      case "context.started":
        add("eve", `${data.kind} started at ${data.trigger?.inputTokens ?? "?"} input tokens`);
        break;
      case "context.settled":
      case "session.ended":
        add("eve", `${type.replace(".", " ")} ${data.kind ?? ""} ${data.outcome ?? ""}`.replace(/\s+/g, " "));
        break;
      default:
        if (!/\.(requested|started)$/.test(type)) add("eve", `${type} ${clip(JSON.stringify(data), Math.min(max, 200))}`);
    }
  }
  return { events, stats };
}

// ---------------------------------------------------------------- audio

function wav(pcm, rate, channels = 1) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2 * channels, 28);
  header.writeUInt16LE(2 * channels, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

// Clips are archived when written, not when spoken: a caller's clip after transcription
// finishes, b's when its audio goes to the line. Place the caller's clip to end there and
// b's to start there (after any of b's audio still playing), caller left, b right.
function mixCall(clips, rate) {
  const start = clips[0].at;
  let playingUntil = 0;
  const placed = clips.map((c) => {
    const ms = c.pcm.length / 2 / (rate / 1000);
    const at = c.at - start;
    const begin = c.side === "user" ? at - ms : Math.max(at, playingUntil);
    if (c.side !== "user") playingUntil = begin + ms;
    return { c, begin };
  });
  const shift = Math.max(0, -Math.min(...placed.map((p) => p.begin)));
  const end = Math.max(...placed.map((p) => p.begin + shift + p.c.pcm.length / 2 / (rate / 1000)));
  const out = Buffer.alloc(Math.ceil((end * rate) / 1000) * 4);
  for (const { c, begin } of placed) {
    const offset = Math.round(((begin + shift) * rate) / 1000);
    const channel = c.side === "user" ? 0 : 1;
    for (let i = 0; i + 1 < c.pcm.length; i += 2) {
      const at = (offset + i / 2) * 4 + channel * 2;
      if (at + 1 < out.length) out.writeInt16LE(c.pcm.readInt16LE(i), at);
    }
  }
  return wav(out, rate, 2);
}

// ---------------------------------------------------------------- commands

async function sessions() {
  const since = hours(flag("--since") ?? "24h");
  const app = flag("--app");
  const rows = await readOnly((q) =>
    q(
      `select session_id, max(app) as app, min(created_at) as started, max(created_at) as last,
         count(*) filter (where role = 'user')::int as inbound, count(*) filter (where role = 'assistant')::int as outbound,
         (array_agg(text order by id) filter (where role = 'user'))[1] as first
       from b_transcript where created_at >= now() - $1 * interval '1 hour' and ($2::text is null or app = $2)
       group by session_id order by last desc limit 100`,
      [since, app ?? null],
    ),
  );
  for (const r of rows) {
    console.log(
      `${r.last.toISOString().slice(0, 19)}Z  ${r.session_id}  ${(r.app ?? "?").padEnd(13)} ${String(r.inbound).padStart(3)} in ${String(r.outbound).padStart(4)} out  ${said(r.first ?? "", 90)}`,
    );
  }
  if (!rows.length) console.log(`No conversations in the last ${since}h${app ? ` on ${app}` : ""}.`);
}

async function latestSession(q, app) {
  const [row] = await q(
    `select session_id from b_transcript where ($1::text is null or app = $1) and session_id is not null order by id desc limit 1`,
    [app ?? null],
  );
  if (!row) throw new Error(`No sessions${app ? ` on ${app}` : ""}.`);
  return row.session_id;
}

// One conversation from every source, on one clock. `voice` adds call clips and voice timings.
async function timeline(session, { app, audioDir, noLogs, asJson, full, recording, since }) {
  const max = full ? 100_000 : 160;
  const db = await readOnly(async (q) => {
    const id = session === "latest" ? await latestSession(q, app) : session;
    const transcript = await q(
      `select created_at as at, role, author, app, place, text from b_transcript where session_id = $1 order by id`,
      [id],
    );
    const clips = await q(
      `select position_in_call as position, recorded_at as at, device, rate, side, transcript, recording,
         ${audioDir ? "pcm" : "null as pcm"}, octet_length(pcm) * 500 / rate as ms
       from b_voice_archive where ${recording ? "recording = $1::uuid" : "session_id = $1 and recording = (select recording from b_voice_archive where session_id = $1 order by recorded_at desc limit 1)"}
       order by position_in_call`,
      [recording ?? id],
    );
    const times = [...transcript.map((t) => t.at), ...clips.map((c) => c.at)];
    if (!times.length) return { id, transcript, clips, perf: [], abilities: [], workers: [] };
    const from = new Date(Math.min(...times) - 15_000);
    const to = new Date(Math.max(...times) + 60_000);
    const perf = await q(
      `select kind, key, outcome, ms::int, at, label from b_performance
       where turn_key like $1 or (kind like 'voice\\_%' and $2::text is not null and label = $2 and at between $3 and $4)
       order by at, kind`,
      [`["${id}",%`, clips[0]?.device ?? null, from, to],
    );
    const abilities = await q(`select at, slug, kind, ok, note, detail from ability_run where at between $1 and $2 order by at`, [
      from,
      to,
    ]);
    const workers = await q(
      `select id, title, status, created_at as at, session_id, origin_session from b_worker where session_id = $1 or origin_session = $1 order by created_at`,
      [id],
    );
    return { id, transcript, clips, perf, abilities, workers, from, to };
  });

  const { id, transcript, clips, perf, abilities, workers } = db;
  if (!transcript.length && !clips.length)
    throw new Error(`Nothing stored for ${id}. Find one with: node scripts/prod.mjs sessions --since 7d`);
  const stream = await eveFacts(id);
  // A direct chat is one session for days; --since keeps the window before its last activity.
  const cutoff = since && db.to ? db.to - 60_000 - hours(since) * 3_600_000 : -Infinity;
  const fetched = noLogs ? { records: [] } : vercelLogs(new Date(Math.max(db.from, cutoff)), db.to);
  const events = [];
  const add = (at, what, text) => events.push({ at: at.getTime ? at.getTime() : at, what, text });

  const fromEve = stream.facts ? factEvents(stream.facts, max) : null;
  if (fromEve) events.push(...fromEve.events.map((e) => ({ ...e, at: e.at.getTime() })));
  else {
    // b_transcript stamps rows when the turn is saved, after its work. Put each message at the
    // start of the turn that saved it, from b's own turn timing.
    const turns = perf.filter((p) => p.kind === "turn" && p.ms != null).map((p) => ({ end: p.at.getTime(), start: p.at - p.ms }));
    for (const t of transcript) {
      const turn = turns.find((u) => Math.abs(u.end - t.at) < 3_000);
      const at = turn && t.role === "user" ? turn.start : t.at.getTime();
      add(at, t.role === "user" ? "IN" : "OUT", `"${said(t.text, max)}"`);
    }
  }

  for (const c of clips) {
    const text = c.side === "user" && !c.transcript ? "(no transcript: b asked them to repeat)" : JSON.stringify(c.transcript);
    add(c.at, c.side === "user" ? "CALLER" : "B", `${text}  [${(c.ms / 1000).toFixed(1)}s clip ${c.position}]`);
  }
  // voice_* samples share one key and clock per voice turn: print them as one line.
  const voiceTurns = new Map();
  for (const p of perf) {
    if (p.kind.startsWith("voice_")) {
      const turn = voiceTurns.get(p.key) ?? { at: p.at, parts: {} };
      turn.parts[p.kind.slice(6)] = p.ms;
      voiceTurns.set(p.key, turn);
    } else if (!fromEve || ["pre_model", "recall"].includes(p.kind)) {
      // eve's stream already times turns, models and tools; keep b's own setup phases.
      add(p.at, "timing", `${p.kind}${p.label ? ` ${p.label}` : ""} ${p.ms ?? "?"}ms${p.outcome === "completed" ? "" : ` ${p.outcome}`}`);
    }
  }
  for (const [key, { at, parts }] of voiceTurns) {
    const order = ["queue", "stt_wait", "to_speech", "tts", "first_audio"];
    add(at, "voice", `turn ${key.split(":").at(-1)} ${order.map((k) => `${k}=${parts[k]}`).join(" ")}`);
  }
  // ability_run has no session column: rows in this window can belong to another conversation.
  for (const a of abilities) {
    const phrase = a.detail?.phrase ? ` phrase=${JSON.stringify(a.detail.phrase)}` : "";
    const argsText = a.detail?.args ? ` args=${JSON.stringify(a.detail.args)}` : "";
    const note = a.note && a.kind !== "run" ? ` (${clip(a.note, 120)})` : "";
    add(a.at, "ability", `${a.kind} ${a.slug}${a.ok ? "" : " FAILED"}${phrase}${argsText}${note}`);
  }
  for (const w of workers) {
    add(w.at, "worker", `${w.id} ${w.status} "${clip(w.title ?? "", 80)}"${w.session_id === id ? " (this session is the worker)" : ""}`);
  }
  const logLines = (fetched.records ?? []).filter((r) => {
    const m = r.message ?? "";
    return (m.includes(id) && LOGGED.test(m)) || loud(r.level) || (clips.length && r.requestPath?.includes("/voice/") && m.trim());
  });
  for (const r of logLines) add(new Date(r.timestamp), r.level === "info" ? "log" : r.level.toUpperCase(), brief(r.message ?? ""));
  events.sort((a, b) => a.at - b.at);
  if (cutoff > -Infinity) events.splice(0, events.findIndex((e) => e.at >= cutoff) >>> 0);

  const start = events[0]?.at ?? Date.now();
  const selects = logLines.filter((r) => r.message?.startsWith("model_select "));
  const voices = [...voiceTurns.values()].map((t) => t.parts.first_audio).filter((n) => n != null);
  const summary = {
    session: id,
    app: transcript.find((t) => t.app)?.app ?? null,
    place: transcript[0]?.place ?? null,
    started: new Date(start).toISOString(),
    seconds: Math.round(((events.at(-1)?.at ?? start) - start) / 1000),
    ...(fromEve
      ? {
          turns: fromEve.stats.turns,
          models: fromEve.stats.models,
          toolCalls: fromEve.stats.tools,
          failedToolCalls: fromEve.stats.failedTools,
          tokens: { input: fromEve.stats.inputTokens, output: fromEve.stats.outputTokens },
          firstTextMs: fromEve.stats.firstText,
        }
      : { inbound: transcript.filter((t) => t.role === "user").length, eve: stream.error }),
    ...(clips.length
      ? {
          recording: clips[0].recording,
          device: clips[0].device,
          untranscribedClips: clips.filter((c) => c.side === "user" && !c.transcript).length,
          firstAudioMs: voices,
        }
      : {}),
    ...(workers.length ? { workers: workers.length } : {}),
    modelSelects:
      fetched.error || noLogs
        ? "logs not read"
        : { total: selects.length, dispatch: selects.filter((r) => r.message.includes('"model":"dispatch"')).length },
    warnings: logLines.filter((r) => r.level !== "info").length,
    ...(fetched.error ? { logError: fetched.error } : {}),
    ...(fromEve && stream.error ? { eve: stream.error } : {}),
  };

  if (audioDir && clips.length) {
    mkdirSync(audioDir, { recursive: true });
    for (const c of clips) writeFileSync(join(audioDir, `${String(c.position).padStart(2, "0")}-${c.side}.wav`), wav(c.pcm, c.rate));
    writeFileSync(join(audioDir, "call.wav"), mixCall(clips, clips[0].rate));
    summary.audio = join(audioDir, "call.wav");
  }

  if (asJson) {
    console.log(JSON.stringify({ summary, events: events.map((e) => ({ ...e, at: new Date(e.at).toISOString() })) }, null, 2));
    return;
  }
  console.log(JSON.stringify(summary, null, 2));
  console.log();
  for (const e of events) {
    const offset = (e.at - start) / 1000;
    console.log(`+${offset.toFixed(2).padStart(7)}s  ${e.what.padEnd(7)} ${e.text}`);
  }
  console.log(
    `\nSpans: code_exec get_agent_run_trace({ runId: "${id}", teamId: "${TEAM}", projectId: "${PROJECT}", period: "7d" }) from "vercel", or ['b-traces'] in Axiom where ['attributes.custom']['vercel.session_id'] == "${id}"`,
  );
}

async function session() {
  const app = flag("--app");
  const options = { app, since: flag("--since"), noLogs: flag("--no-logs"), asJson: flag("--json"), full: flag("--full") };
  await timeline(args[0] ?? "latest", options);
}

async function calls() {
  const since = hours(flag("--since") ?? "48h");
  const rows = await readOnly((q) =>
    q(
      `select recording, device, min(recorded_at) as started, max(recorded_at) as ended, count(*)::int as clips,
         count(*) filter (where side = 'user')::int as heard, count(*) filter (where side = 'user' and transcript = '')::int as unheard,
         max(session_id) as session
       from b_voice_archive where recorded_at >= now() - $1 * interval '1 hour'
       group by recording, device order by started desc`,
      [since],
    ),
  );
  for (const r of rows) {
    const seconds = Math.round((r.ended - r.started) / 1000);
    console.log(
      `${r.started.toISOString().slice(0, 19)}Z  ${r.recording}  ${r.device.padEnd(7)} ${String(seconds).padStart(4)}s  ` +
        `${r.clips} clips (${r.heard} heard, ${r.unheard} untranscribed)  ${r.session ?? "no session"}`,
    );
  }
  if (!rows.length) console.log(`No recordings in the last ${since}h.`);
}

async function call() {
  const target = args[0] ?? "latest";
  const found = await readOnly(async (q) => {
    const [row] = await q(
      target === "latest"
        ? `select recording, session_id from b_voice_archive order by recorded_at desc limit 1`
        : target.startsWith("wrun_")
          ? `select recording, session_id from b_voice_archive where session_id = $1 order by recorded_at desc limit 1`
          : `select recording, max(session_id) as session_id from b_voice_archive where recording = $1::uuid group by recording`,
      target === "latest" ? [] : [target],
    );
    return row;
  });
  if (!found) throw new Error(`No recording for ${target}. Clips expire after 30 days; try node scripts/prod.mjs calls --since 30d.`);
  if (!found.session_id) throw new Error(`Recording ${found.recording} has no session (the call never reached a turn).`);
  await timeline(found.session_id, {
    recording: found.recording,
    audioDir: flag("--audio"),
    noLogs: flag("--no-logs"),
    asJson: flag("--json"),
    full: flag("--full"),
  });
}

async function errors() {
  const since = hours(flag("--since") ?? "1h");
  const to = new Date();
  const fetched = vercelLogs(new Date(to - since * 3_600_000), to);
  if (fetched.error) throw new Error(fetched.error);
  const groups = new Map();
  for (const r of fetched.records.filter((r) => loud(r.level))) {
    // Group by shape: numbers, IDs and quoted values vary between otherwise identical errors.
    const shape = oneLine(r.message)
      .replace(/\b(wrun|run|turn|call|dpl|gen|eve)[_-]\w+|[0-9a-f]{8}-[0-9a-f-]{27}|\b[0-9a-f]{16,}\b/gi, "<id>")
      .replace(/\d+/g, "N")
      .slice(0, 160);
    const g = groups.get(shape) ?? {
      count: 0,
      level: r.level,
      first: r.timestamp,
      last: r.timestamp,
      path: r.requestPath,
      example: r.message,
    };
    g.count++;
    g.first = r.timestamp < g.first ? r.timestamp : g.first;
    if (r.timestamp > g.last) Object.assign(g, { last: r.timestamp, example: r.message, path: r.requestPath });
    groups.set(shape, g);
  }
  const sorted = [...groups.values()].sort((a, b) => b.count - a.count);
  for (const g of sorted) {
    console.log(`${String(g.count).padStart(5)}× ${g.level.padEnd(5)} last ${g.last.slice(11, 19)}Z  ${g.path ?? ""}`);
    console.log(`        ${clip(oneLine(g.example), 300)}`);
  }
  console.log(
    sorted.length ? `\n${sorted.length} kinds of warning or error in the last ${since}h.` : `No warnings or errors in the last ${since}h.`,
  );
}

async function deploys() {
  const limit = Number(flag("--limit") ?? 5);
  const { deployments } = await vercel(`/v6/deployments?projectId=${PROJECT}&target=production&limit=${limit}`);
  for (const d of deployments) {
    const meta = d.meta ?? {};
    const commit = meta.githubCommitSha
      ? `${meta.githubCommitSha.slice(0, 7)} ${clip(oneLine(meta.githubCommitMessage), 70)}`
      : "(no git commit)";
    console.log(`${new Date(d.created).toISOString().slice(0, 16)}Z  ${d.state.padEnd(8)} ${d.uid}  ${commit}`);
  }
}

async function sql() {
  if (!args[0]) throw new Error(USAGE);
  const rows = await readOnly((q) => q(args[0]));
  console.log(JSON.stringify(rows, null, 2));
}

const command = args.shift();
const commands = { sessions, session, calls, call, errors, deploys, sql };
if (!commands[command]) {
  console.error(USAGE);
  process.exit(2);
}
try {
  await commands[command]();
} catch (error) {
  console.error(error.message ?? error);
  process.exit(1);
}
