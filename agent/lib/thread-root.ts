// The text a threaded message is a reply to, so a message carries its own subject with it.
//
// A Slack DM is one session, so a message arrives with a thread id but not with what that thread is
// about. On 2026-12-11 "ship #79" (one thread) and "ship it" (the thread announcing #80) landed in the
// same turn. Both thread ids were there, and b read the second as a repeat of the first, merged only
// #79, and left #80 sitting until raygen asked why they were ignored. The missing piece was the
// subject, not the id: this fetches the root message's text once per thread and lets the channel put
// it next to the message it belongs to.

export type ThreadRootRequest = (op: string, body: Record<string, string | number | boolean | undefined>) => Promise<unknown>;

export const ROOT_CHARS = 240;

const cache = new Map<string, { text: string; at: number }>();
const TTL_MS = 10 * 60 * 1000;
const MAX = 200;

/** Test hook: forget every cached root. */
export function clearThreadRootCache() {
  cache.clear();
}

export function clipRoot(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > ROOT_CHARS ? `${flat.slice(0, ROOT_CHARS)}…` : flat;
}

/**
 * Root text for a message that is a reply inside a thread, or null when the message is top level,
 * is itself the root, has no text, or Slack cannot be reached. Never throws: this is context, and a
 * missing subject is better than a dropped message.
 */
export async function threadRootText(input: {
  channelId: string;
  ts: string;
  threadTs?: string;
  request: ThreadRootRequest;
  now?: number;
}): Promise<string | null> {
  const { channelId, ts, threadTs, request } = input;
  if (!threadTs || threadTs === ts) return null;
  const now = input.now ?? Date.now();
  const key = `${channelId}:${threadTs}`;
  const hit = cache.get(key);
  if (hit && now - hit.at < TTL_MS) return hit.text;
  try {
    const data = (await request("conversations.replies", { channel: channelId, ts: threadTs, limit: 1 })) as {
      messages?: { ts?: string; text?: string }[];
    };
    const raw = data.messages?.find((m) => m.ts === threadTs)?.text ?? data.messages?.[0]?.text ?? "";
    const text = clipRoot(raw);
    if (!text) return null;
    if (cache.size >= MAX) cache.delete(cache.keys().next().value as string);
    cache.set(key, { text, at: now });
    return text;
  } catch {
    return null;
  }
}
