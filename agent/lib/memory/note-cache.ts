// Note contents, kept in Postgres so an instance that has never served a turn doesn't re-read the
// whole memory repo from GitHub on its first one.
//
// A git blob sha names exact content: two versions of a note never share one, and the same sha is
// the same bytes forever. So a row here cannot be stale. Recall still reads the turn's tree listing
// and asks for the shas it saw there, so it always gets the version the listing pointed at; this is
// a cache of bytes, not a second copy of memory.
//
// Why: measured in production on 2026-12-13 (project b, iad1). readListed's ~56 blob fetches cost
// 501-647 ms in `folderRead` (plus 160-280 in `rootRead` and 186-582 in `peopleRead`, fetched in
// parallel) whenever the instance's own map is empty, and 0-1 ms when it isn't. Over 6 hours, 22 of
// 49 recall lines were the cold case, and on 12 of those the reads, not the ~300-900 ms query
// embedding, were the turn's critical path (e.g. 09:46:59Z: totalMs 838 with embed 322, folderRead
// 616). Same shape as journal_flush: a process-local map can't span instances, so it has to be a
// shared one. This drops a cold read to one query.

// A miss costs about 550 ms at GitHub anyway, so waiting longer than this can only make a turn
// slower than it already is. Both waits are capped; a slow Postgres just means a miss.
const READ_TIMEOUT_MS = 700;
const WRITE_TIMEOUT_MS = 300;

const SCHEMA = `create table if not exists memory_blob (
  sha text primary key,
  text text not null,
  saved_at timestamptz not null default now()
)`;

async function memoryPool() {
  const { db } = await import("../db.js");
  return db("memory-blob", SCHEMA);
}

/** Resolves with `work`, or with `fallback` once `ms` has passed, whichever is first. */
async function within<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The stored contents of these shas, in one query. Missing ones are simply absent from the map. */
export async function readBlobs(shas: string[]): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  if (!shas.length) return found;
  try {
    const pool = await memoryPool();
    const result = await within(
      pool.query<{ sha: string; text: string }>(`select sha, text from memory_blob where sha = any($1::text[])`, [shas]),
      READ_TIMEOUT_MS,
      null,
    );
    for (const row of result?.rows ?? []) found.set(row.sha, row.text);
  } catch {
    // No Postgres, or one that won't answer: GitHub still has every blob.
  }
  return found;
}

/** Keeps these contents for the next instance. One insert for the batch; a failure only costs a miss. */
export async function saveBlobs(entries: { sha: string; text: string }[]): Promise<void> {
  if (!entries.length) return;
  try {
    const pool = await memoryPool();
    await within(
      pool.query(
        `insert into memory_blob (sha, text) select * from unnest($1::text[], $2::text[]) on conflict (sha) do nothing`,
        [entries.map((entry) => entry.sha), entries.map((entry) => entry.text)],
      ),
      WRITE_TIMEOUT_MS,
      null,
    );
  } catch {
    // A cache that can't be written is a cache that misses next turn.
  }
}
