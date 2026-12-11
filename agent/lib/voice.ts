// The voice b speaks with on the phone and the room speaker, kept in Postgres so the owner can
// change it with set_voice and hear it on the next sentence, with no deploy. This file does not
// import voice-audio.ts: callers supply the built-in fallback, so the two stay acyclic, and a
// missing or broken row can never silence a call.
import { db as open } from "./db.js";

export type Voice = { model: string; voiceId: string };

/** How long a lookup (even a missing row) is trusted before the DB is asked again. */
export const VOICE_TTL_MS = 60_000;

const SCHEMA = `create table if not exists b_voice (id int primary key default 1 check (id = 1), model text not null, voice_id text not null, updated_at timestamptz not null default now());`;

type Query = (text: string, values?: unknown[]) => Promise<{ rows: unknown[] }>;

type Row = { model: string; voice_id: string; updated_at?: Date | string };

export function createVoiceStore(query: Query, now: () => number = Date.now) {
  let cached: { voice: Voice | null; at: number } | undefined;

  async function clear() {
    cached = undefined;
  }

  async function current(): Promise<Voice | null> {
    if (cached && now() - cached.at < VOICE_TTL_MS) return cached.voice;
    let voice: Voice | null;
    try {
      const { rows } = await query(`select model, voice_id from b_voice where id = 1`);
      const row = rows[0] as Row | undefined;
      voice = row?.model && row?.voice_id ? { model: row.model, voiceId: row.voice_id } : null;
    } catch (error) {
      // A DB blip must not silence the phone: cache the null for the TTL and warn once per read,
      // so a call does not warn (or hit the DB) on every sentence.
      console.warn("voice lookup failed, using the built-in default voice for now", error);
      voice = null;
    }
    cached = { voice, at: now() };
    return voice;
  }

  async function set(voice: Voice) {
    const model = voice.model?.trim() ?? "";
    if (!model) throw new Error("model must not be empty");
    const voiceId = voice.voiceId?.trim() ?? "";
    if (!voiceId) throw new Error("voiceId must not be empty");
    const { rows } = await query(
      `insert into b_voice (id, model, voice_id, updated_at) values (1, $1, $2, now()) on conflict (id) do update set model = excluded.model, voice_id = excluded.voice_id, updated_at = now() returning model, voice_id, updated_at`,
      [model, voiceId],
    );
    await clear();
    const row = rows[0] as Row | undefined;
    return {
      model: row?.model ?? model,
      voiceId: row?.voice_id ?? voiceId,
      updatedAt: row?.updated_at ? (row.updated_at instanceof Date ? row.updated_at : new Date(row.updated_at)) : new Date(now()),
    };
  }

  return { current, set, clear };
}

let live: ReturnType<typeof createVoiceStore> | undefined;
let opening: Promise<ReturnType<typeof createVoiceStore>> | undefined;

async function store() {
  if (live) return live;
  opening ??= (async () => {
    const pool = await open("voice", SCHEMA);
    live = createVoiceStore((text, values) => pool.query(text, values as string[]));
    return live;
  })();
  try {
    return await opening;
  } catch (error) {
    // A failed open must not poison every later call in this process.
    opening = undefined;
    throw error;
  }
}

/** The configured voice, or null for the built-in default. Never throws. */
export async function currentVoice(): Promise<Voice | null> {
  try {
    return await (await store()).current();
  } catch (error) {
    console.warn("voice lookup failed, using the built-in default voice for now", error);
    return null;
  }
}

/** Saves the voice and clears the cache, so the next sentence uses it. May throw, callers surface it. */
export async function setVoice(voice: Voice) {
  return (await store()).set(voice);
}

/** Drops the cached lookup. Never throws, and does not open the DB just to clear a cache it never built. */
export async function clearVoiceCache(): Promise<void> {
  try {
    if (live) await live.clear();
    else if (opening) await (await opening).clear();
  } catch {
    // Nothing to clear, and clearing must never break the fallback path that calls it.
  }
}
