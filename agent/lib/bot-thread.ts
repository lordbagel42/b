// Whether b should listen in a Slack thread it has no session serving yet: a thread whose root b
// posted itself (a DM b sent, a routine's report), or one b has posted a reply into. The check
// needs b's own Slack user id, and that cannot be trusted to B_SLACK_BOT_USER_ID: the variable may
// be unset or wrong in the deployment (it was, when replies in b-started threads went unanswered),
// so the id is resolved here instead, from the env var when set and otherwise from Slack itself.
import type { SlackMessage } from "eve/channels/slack";

// The shape of `ctx.slack.request` in the Slack channel: one Slack Web API call, body in, reply out.
export type SlackRequest = (op: string, body: unknown) => Promise<unknown>;

// b's Slack user id from the environment, when one is configured there. Empty or whitespace-only
// counts as unset, so a blank value cannot shadow the auth.test lookup below.
export function configuredBotUserId(): string | undefined {
  const id = process.env.B_SLACK_BOT_USER_ID?.trim();
  return id || undefined;
}

// The auth.test result, cached for the life of the instance so resolving b's id costs at most one
// call. A failed call caches nothing: the next caller retries instead of staying deaf for good.
let cachedBotUserId: string | undefined;
let resolvingBotUserId: Promise<string | undefined> | null = null;

// b's Slack user id: the env var when set, otherwise auth.test, resolved once and then cached. The
// env var is read on every call so a corrected value wins over an id resolved earlier; only the
// auth.test result is cached. A failed or malformed auth.test yields undefined, uncached.
export async function botUserIdFor(request: SlackRequest): Promise<string | undefined> {
  const configured = configuredBotUserId();
  if (configured) return configured;
  if (cachedBotUserId) return cachedBotUserId;
  resolvingBotUserId ??= (async () => {
    try {
      const data = (await request("auth.test", {})) as { user_id?: unknown } | null;
      const id = typeof data?.user_id === "string" ? data.user_id.trim() : "";
      if (!id) return undefined;
      cachedBotUserId = id;
      return id;
    } catch {
      return undefined;
    } finally {
      resolvingBotUserId = null;
    }
  })();
  return resolvingBotUserId;
}

// True when a reply's thread root was posted by b, the check the Slack channel used to do inline:
// the raw event names b as the root's author (parent_user_id) and this message is a reply in that
// thread, not the root itself. The message's own threadTs/ts say the same thing when the raw
// event carries neither, so either shape counts.
export function rootPostedByBot(message: SlackMessage, botUserId: string): boolean {
  if (!botUserId) return false;
  const raw = (message.raw ?? {}) as { parent_user_id?: string; thread_ts?: string; ts?: string };
  if (raw.parent_user_id !== botUserId) return false;
  const threadTs = raw.thread_ts ?? (message.threadTs || undefined);
  const ts = raw.ts ?? message.ts;
  return !!threadTs && threadTs !== ts;
}

// True when b has posted anything in the thread this message belongs to, root included. One
// conversations.replies lookup decides it; a top-level message is in no thread, so it never
// triggers the lookup, and any failure along the way reads as "not followed" rather than breaking
// the receive path.
export async function botPostedInThread(
  request: SlackRequest,
  message: SlackMessage,
  botUserId: string,
): Promise<boolean> {
  if (!botUserId) return false;
  if (!message.threadTs || message.threadTs === message.ts) return false;
  try {
    const data = (await request("conversations.replies", {
      channel: message.channelId,
      ts: message.threadTs,
      limit: 200,
    })) as { messages?: { user?: string }[] } | null;
    return Array.isArray(data?.messages) && data.messages.some((m) => m?.user === botUserId);
  } catch {
    return false;
  }
}

// Whether b follows this message's thread: it started the thread (decided from the message alone,
// no network) or it has posted a reply in it (one lookup). Either way b already spoke there, so
// plain replies from other people are meant for b even without a mention.
export async function followsThread(request: SlackRequest, message: SlackMessage): Promise<boolean> {
  const botUserId = await botUserIdFor(request);
  if (!botUserId) return false;
  if (rootPostedByBot(message, botUserId)) return true;
  return botPostedInThread(request, message, botUserId);
}
