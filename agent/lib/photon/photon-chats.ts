// The WhatsApp and iMessage chat b last talked to each person in, so send_message can reach
// them again. Photon only opens new chats by internal user IDs, which b never learns, so a chat
// has to exist first: the record here is every direct chat b has seen a message in.
import { db as open } from "../db.js";
import { normalizeHandle } from "../handles.js";

const db = () =>
  open(
    "photon-chats",
    `create table if not exists photon_chat (
      platform text not null,
      handle text not null,
      thread_id text not null,
      updated_at timestamptz not null default now(),
      primary key (platform, handle)
    );`,
  );

// One row per person, because the handle is stored in its canonical form: Photon spells the same
// number "+1 555 010 0001" or "15550100001" on different days, and both land on one row. Someone
// reachable both by number and by Apple ID is two rows, which is right: they are two chats.
export async function rememberChat(platform: string, handle: string, threadId: string) {
  const canonical = normalizeHandle(handle);
  // A message with no handle at all arrives named by Photon's own user id; that still identifies the
  // chat, even though nobody would ever type it.
  if (!canonical) return;
  await (await db()).query(
    `insert into photon_chat (platform, handle, thread_id) values ($1, $2, $3)
     on conflict (platform, handle) do update set thread_id = excluded.thread_id, updated_at = now()`,
    [platform, canonical, threadId],
  );
}

export async function chatFor(platform: string, handle: string): Promise<string | null> {
  const canonical = normalizeHandle(handle);
  if (!canonical) return null;
  const digits = canonical.replace(/\D/g, "");
  // Rows written before handles were canonicalised hold whatever Photon said at the time, so fall
  // back to the raw string and then to the number's digits. The table holds one row per chat b has
  // ever answered, so this stays a small scan.
  const r = await (await db()).query(
    `select thread_id from photon_chat
     where platform = $1
       and (handle = $2 or handle = $3 or ($4 <> '' and regexp_replace(handle, '[^0-9]', '', 'g') = $4))
     order by updated_at desc limit 1`,
    [platform, canonical, handle.trim().toLowerCase(), digits.length >= 7 ? digits : ""],
  );
  return r.rows[0]?.thread_id ?? null;
}
