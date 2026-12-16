import { waitUntil } from "@vercel/functions";

// One archive per voice connection. Only the authenticated inspector reads it;
// neither the audio nor its transcript goes into a board or a file store.
const live = "recorded_at >= now() - interval '30 days'";
let nextCleanup = 0;

async function storage() {
  if (!process.env.POSTGRES_URL) throw new Error("Voice storage unavailable");
  const { db } = await import("../db.js");
  const pool = await db(
    "voice-archive",
    `create table if not exists b_voice_archive (
      id bigint generated always as identity primary key,
      recording uuid not null, position_in_call integer not null, recorded_at timestamptz not null,
      device text not null, rate integer not null, side text not null, session_id text,
      transcript text not null, pcm bytea not null, unique(recording, position_in_call)
    ); create index if not exists b_voice_archive_at on b_voice_archive(recorded_at);`,
  );
  // Sweep on activity, including in warm workers. Reads enforce expiry independently.
  if (Date.now() >= nextCleanup) {
    nextCleanup = Date.now() + 3_600_000;
    await pool.query(`delete from b_voice_archive where not (${live})`);
  }
  return pool;
}

export function createVoiceArchive(device: "phone" | "speaker" | "huddle", rate: number) {
  const recording = crypto.randomUUID();
  let position = 0;
  let closed = false;
  let pending = 0;
  let tail = Promise.resolve();
  return {
    write(side: "user" | "assistant", pcm: Uint8Array, text: string, sessionId?: string) {
      if (closed || !process.env.POSTGRES_URL || !pcm.length || pcm.length % 2) return;
      // Stay below the serverless response limit for each WAV. Bound queued audio
      // if Postgres stalls rather than applying backpressure to a live call.
      if (pcm.length > 4_000_000 || pending + pcm.length > 8_000_000) {
        console.warn("Voice archive capacity exceeded");
        return;
      }
      const bytes = Buffer.from(pcm);
      const at = new Date();
      const index = ++position;
      pending += bytes.length;
      tail = tail.then(async () => {
        try {
          const pool = await storage();
          await pool.query(
            `insert into b_voice_archive (recording, position_in_call, recorded_at, device, rate, side, session_id, transcript, pcm)
             values ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
            [recording, index, at, device, rate, side, sessionId, text, bytes],
          );
        } catch {
          console.warn("Voice archive write failed");
        } finally {
          pending -= bytes.length;
        }
      });
    },
    close() {
      if (closed) return;
      closed = true;
      if (pending) waitUntil(tail);
    },
  };
}

export async function listVoiceClips(recording: string | null, before: string | null) {
  const pool = await storage();
  const { rows } = await pool.query(
    `select id, recording, position_in_call as position, recorded_at as "recordedAt", device, rate, side,
       session_id as "sessionId", transcript, octet_length(pcm) * 500 / rate as "durationMs"
     from b_voice_archive where ${live} and ($1::uuid is null or recording = $1)
       and ($2::bigint is null or id < $2) order by id desc limit 101`,
    [recording, before],
  );
  return { clips: rows.slice(0, 100), nextBefore: rows.length > 100 ? rows[99].id : null };
}

export async function voiceWav(recording: string, position: number) {
  const pool = await storage();
  const { rows } = await pool.query<{ pcm: Buffer; rate: number }>(
    `select pcm, rate from b_voice_archive where recording = $1 and position_in_call = $2 and ${live}`,
    [recording, position],
  );
  if (!rows.length) return null;
  const { wavFromPcm } = await import("./voice-audio.js");
  return wavFromPcm(rows[0].pcm, rows[0].rate);
}

export async function deleteVoiceRecording(recording: string) {
  const pool = await storage();
  await pool.query("delete from b_voice_archive where recording = $1", [recording]);
}
