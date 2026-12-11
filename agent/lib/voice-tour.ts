// A voice tour: the owner hears candidate Fish voices one after another on a single phone call,
// with the voice currently configured last, and nothing is switched. voice_tour queues the script
// in Postgres, the PBX call opens the phone line, and the voice channel speaks the lines in order.
//
// Fish has no fixed built-in voice set of its own: `voice` is a Fish voice-library model id. The
// five presets below are the ones Vercel's AI Gateway model page lists for the Fish models, each
// verified against Fish's public API (title and author).
import { db as open } from "./db.js";
import { TTS_MODEL, TTS_VOICE } from "./voice-audio.js";
import type { Voice } from "./voice.js";

/** The five Fish presets from the AI Gateway model page, verified against Fish's public API. */
export const TOUR_VOICES = [
  { label: "Sarah", voiceId: "933563129e564b19a115bedd57b7406a", description: "engaged, Fish Official, the gateway's default" },
  { label: "Polo", voiceId: "f48d143a59a946ab87c0130fd081f349", description: "the popular user voice, no official description" },
  { label: "Selene", voiceId: "b347db033a6549378b48d00acb0d06cd", description: "meditative female, Fish Official" },
  { label: "Adrian", voiceId: "bf322df2096a46f18c579d0baa36f41d", description: "steady narrator, Fish Official" },
  { label: "Ethan", voiceId: "536d3a5e000945adb7038665781a4aca", description: "curious explainer, Fish Official" },
];

export const TOUR_MODEL = "fish-audio/s3-pro";

export const TOUR_SENTENCE = "hey, it's b. i can hear you fine, so what's up?";

/** One spoken line of a tour: announce it with `intro`, then say the sentence, as one utterance. */
export type TourLine = {
  intro: string;
  model: string;
  voiceId: string;
  // Set only for a custom sentence, so a custom sentence survives the queue. Default-tour lines
  // omit it and consumers fall back to TOUR_SENTENCE.
  text?: string;
};

/** A voice to tour. `label` missing means announce it by number alone ("voice 2"). */
export type TourVoice = { label?: string; voiceId: string; model?: string; description?: string };

const NUMBER_WORDS = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];

function numberWord(n: number): string {
  return NUMBER_WORDS[n - 1] ?? String(n);
}

/** The one utterance for a line: the intro, then the sentence, spoken in a single call. */
export function tourText(line: TourLine): string {
  return `${line.intro}. ${line.text ?? TOUR_SENTENCE}`;
}

/**
 * The tour script: one line per voice, intros numbered and named ("voice one, Sarah"), then the
 * current configured voice last, unless it is already in the list (same model and voice id).
 * With no current voice, the built-in constants go last instead.
 */
export function buildTour({ voices, sentence, current }: { voices: readonly TourVoice[]; sentence?: string; current?: Voice | null }): TourLine[] {
  const said = sentence?.trim() || TOUR_SENTENCE;
  const custom = said !== TOUR_SENTENCE ? { text: said } : {};
  const lines: TourLine[] = voices.map((voice, i) => ({
    intro: voice.label?.trim() ? `voice ${numberWord(i + 1)}, ${voice.label.trim()}` : `voice ${i + 1}`,
    model: voice.model?.trim() || TOUR_MODEL,
    voiceId: voice.voiceId,
    ...custom,
  }));
  const configured: Voice = current?.model && current?.voiceId ? current : { model: TTS_MODEL, voiceId: TTS_VOICE };
  if (!lines.some((line) => line.model === configured.model && line.voiceId === configured.voiceId)) {
    lines.push({ intro: "and last, the one you have now", model: configured.model, voiceId: configured.voiceId, ...custom });
  }
  return lines;
}

const SCHEMA = `create table if not exists b_voice_tour (id bigserial primary key, lines jsonb not null, session_id text, created_at timestamptz not null default now());`;

type Query = (text: string, values?: unknown[]) => Promise<{ rows: unknown[] }>;

function tourLines(value: unknown): TourLine[] | null {
  let raw: unknown = value;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(raw) || !raw.length) return null;
  const lines: TourLine[] = [];
  for (const item of raw) {
    const line = item as Partial<TourLine> | null;
    if (!line || typeof line.intro !== "string" || typeof line.model !== "string" || typeof line.voiceId !== "string") return null;
    lines.push({ intro: line.intro, model: line.model, voiceId: line.voiceId, ...(typeof line.text === "string" && line.text ? { text: line.text } : {}) });
  }
  return lines;
}

export function createTourQueue(query: Query) {
  async function queueTour(lines: readonly TourLine[], sessionId?: string | null) {
    await query(`insert into b_voice_tour (lines, session_id) values ($1, $2)`, [JSON.stringify(lines), sessionId ?? null]);
  }

  async function takeTour(): Promise<TourLine[] | null> {
    try {
      const { rows } = await query(
        `delete from b_voice_tour where id = (select id from b_voice_tour where created_at > now() - interval '2 minutes' order by id desc limit 1 for update skip locked) returning lines, session_id`,
      );
      const row = rows[0] as { lines: unknown } | undefined;
      return row ? tourLines(row.lines) : null;
    } catch (error) {
      // No tour is better than a broken greeting: the caller falls back to the usual opening.
      console.warn("voice tour lookup failed, no tour queued", error);
      return null;
    }
  }

  return { queueTour, takeTour };
}

let live: ReturnType<typeof createTourQueue> | undefined;
let opening: Promise<ReturnType<typeof createTourQueue>> | undefined;

async function store() {
  if (live) return live;
  opening ??= (async () => {
    const pool = await open("voice-tour", SCHEMA);
    live = createTourQueue((text, values) => pool.query(text, values as string[]));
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

/** Queues a tour script for the next phone line to open. May throw, callers surface it. */
export async function queueTour(lines: readonly TourLine[], sessionId?: string | null) {
  return (await store()).queueTour(lines, sessionId);
}

/** The newest tour script from the last two minutes, taken once. Never throws. */
export async function takeTour(): Promise<TourLine[] | null> {
  try {
    return await (await store()).takeTour();
  } catch (error) {
    console.warn("voice tour lookup failed, no tour queued", error);
    return null;
  }
}
