// The WhatsApp and iMessage chat b last talked to each person in, so send_message can reach
// them again. Photon only opens new chats by internal user IDs, which b never learns.
import { db as open } from "./db.js";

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

const norm = (handle: string) => handle.trim().toLowerCase();

export async function rememberChat(platform: string, handle: string, threadId: string) {
  await (await db()).query(
    `insert into photon_chat (platform, handle, thread_id) values ($1, $2, $3)
     on conflict (platform, handle) do update set thread_id = excluded.thread_id, updated_at = now()`,
    [platform, norm(handle), threadId],
  );
}

export async function chatFor(platform: string, handle: string): Promise<string | null> {
  const r = await (await db()).query(`select thread_id from photon_chat where platform = $1 and handle = $2`, [platform, norm(handle)]);
  return r.rows[0]?.thread_id ?? null;
}
