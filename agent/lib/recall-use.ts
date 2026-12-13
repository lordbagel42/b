// which injected note lines a later turn actually used, so usage stays evidence instead of a guess.

import { db } from "./db.js";

const SCHEMA = `
SELECT pg_advisory_xact_lock(hashtext('b_recall_use'));
CREATE TABLE IF NOT EXISTS b_recall_use (
  id bigserial PRIMARY KEY,
  turn_id text,
  session_id text,
  path text,
  line int,
  snippet text,
  app text,
  injected_at timestamptz NOT NULL DEFAULT now(),
  used_at timestamptz,
  matched_by text
);
CREATE INDEX IF NOT EXISTS b_recall_use_path_line ON b_recall_use (path, line);
CREATE INDEX IF NOT EXISTS b_recall_use_turn ON b_recall_use (session_id, turn_id);
`;

// Rows are keyed by session and turn: recall runs in turn.started and the use check in turn.completed,
// and eve's operationId differs between those two phases of the same turn.
export async function recordInjected(input: {
  turnId?: string;
  sessionId: string;
  app?: string;
  chunks: { path: string; line: number; text: string }[];
}) {
  if (!input.chunks.length) return;
  try {
    const pool = await db("recall-use", SCHEMA);
    const values: unknown[] = [];
    const rows = input.chunks.map((chunk) => {
      values.push(input.turnId ?? null, input.sessionId, input.app ?? null, chunk.path, chunk.line, chunk.text.slice(0, 300));
      const n = values.length;
      return `($${n - 5}, $${n - 4}, $${n - 3}, $${n - 2}, $${n - 1}, $${n})`;
    });
    await pool.query(`INSERT INTO b_recall_use (turn_id, session_id, app, path, line, snippet) VALUES ${rows.join(", ")}`, values);
  } catch (error) {
    // a lost usage row must never cost the turn its recall, so this only logs once and moves on.
    console.error("recall injected recording failed", error);
  }
}

const STOP = new Set(
  "a an and are as at be been being by for from he her his i in is it its me my of on or our she that the their them these they this those to was we were you your".split(
    " ",
  ),
);

// normalise for matching, because markdown and casing in a turn must not hide a phrase b actually repeated.
function normalise(text: string) {
  return text
    .toLowerCase()
    .replace(/`/g, " ")
    .replace(/[*_~#>]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenText(text: string) {
  return normalise(text)
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function candidates(snippet: string) {
  const words = tokenText(snippet).split(" ").filter(Boolean);
  // the whole line is the longest candidate when it is too short to shingle, and four word shingles carry the rest.
  if (words.length < 4) {
    const whole = words.join(" ");
    return whole && !words.every((word) => STOP.has(word)) ? [whole] : [];
  }
  const shingles: string[] = [];
  for (let i = 0; i + 4 <= words.length; i++) {
    const shingle = words.slice(i, i + 4);
    if (shingle.every((word) => STOP.has(word))) continue;
    shingles.push(shingle.join(" "));
  }
  return shingles;
}

export async function recordUsed(input: { turnId: string; sessionId: string; text: string }) {
  try {
    const pool = await db("recall-use", SCHEMA);
    const { rows } = await pool.query(
      `SELECT id, path, line, snippet FROM b_recall_use
       WHERE turn_id = $1 AND session_id = $2 AND used_at IS NULL`,
      [input.turnId, input.sessionId],
    );
    if (!rows.length) return;
    const turnLight = normalise(input.text);
    const turnTokens = ` ${tokenText(input.text)} `;
    const matched: { id: unknown; by: string }[] = [];
    for (const row of rows) {
      const path = String(row.path ?? "");
      const line = Number(row.line);
      const shingles = candidates(String(row.snippet ?? ""));
      const shingleHit = shingles.some((shingle) => turnTokens.includes(` ${shingle} `));
      const citation = `${path.toLowerCase()}:${line}`;
      const pathHit = path && turnLight.includes(path.toLowerCase());
      if (turnLight.includes(citation) || (pathHit && shingleHit)) {
        matched.push({ id: row.id, by: "citation" });
      } else if (shingleHit) {
        matched.push({ id: row.id, by: "shingle" });
      }
    }
    if (!matched.length) return;
    await pool.query(
      `UPDATE b_recall_use SET used_at = now(), matched_by = u.by FROM unnest($1::bigint[], $2::text[]) AS u(id, by) WHERE b_recall_use.id = u.id`,
      [matched.map((m) => m.id), matched.map((m) => m.by)],
    );
  } catch (error) {
    console.error("recall used recording failed", error);
  }
}

export async function stats(input: { direction: "top" | "bottom"; limit?: number }) {
  try {
    const pool = await db("recall-use", SCHEMA);
    const limit = Math.min(50, Math.max(1, Math.floor(input.limit ?? 10)));
    const order =
      input.direction === "top"
        ? `(count(used_at)::double precision / nullif(count(*), 0)) DESC`
        : `(count(used_at)::double precision / nullif(count(*), 0)) ASC, count(*) DESC`;
    const { rows } = await pool.query(
      `SELECT path, line, snippet, count(*) AS injected, count(used_at) AS used
       FROM b_recall_use
       GROUP BY path, line, snippet
       HAVING count(*) >= 2
       ORDER BY ${order}
       LIMIT $1`,
      [limit],
    );
    return rows.map((row) => {
      const injected = Number(row.injected ?? 0);
      const used = Number(row.used ?? 0);
      return {
        path: String(row.path ?? ""),
        line: Number(row.line ?? 0),
        snippet: String(row.snippet ?? ""),
        injected,
        used,
        rate: injected ? Math.round((used / injected) * 100) / 100 : 0,
      };
    });
  } catch (error) {
    console.error("recall stats failed", error);
    return [];
  }
}

// rows injected for an older operation and never used simply stay used_at is null, so there is nothing extra to write here.
export async function reconcile(input: { turnId: string; sessionId: string; text: string }) {
  return recordUsed(input);
}
