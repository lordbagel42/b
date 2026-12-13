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

// b's own bot id and app id, when the deployment pins them. Both are optional: auth.test answers the
// bot id, and the app id only matters for telling b's own posts from another app that somehow shares
// its user id, so a deployment that has the value can hand it over without a lookup.
export function configuredBotId(): string | undefined {
  const id = process.env.B_SLACK_BOT_ID?.trim();
  return id || undefined;
}

export function configuredAppId(): string | undefined {
  const id = process.env.B_SLACK_APP_ID?.trim();
  return id || undefined;
}

// The auth.test result, cached for the life of the instance so resolving b's identity costs at most
// one call: Slack answers b's user id and its bot id together. A failed call caches nothing, so the
// next caller retries instead of staying deaf for good.
export type OwnAuth = { userId?: string; botId?: string };
let cachedAuth: OwnAuth | undefined;
let resolvingAuth: Promise<OwnAuth> | null = null;

async function authTest(request: SlackRequest): Promise<OwnAuth> {
  if (cachedAuth) return cachedAuth;
  resolvingAuth ??= (async () => {
    try {
      const data = (await request("auth.test", {})) as { user_id?: unknown; bot_id?: unknown } | null;
      const userId = typeof data?.user_id === "string" ? data.user_id.trim() : "";
      const botId = typeof data?.bot_id === "string" ? data.bot_id.trim() : "";
      if (!userId) return {};
      cachedAuth = { userId, ...(botId && { botId }) };
      return cachedAuth;
    } catch {
      return {};
    } finally {
      resolvingAuth = null;
    }
  })();
  return resolvingAuth;
}

// b's Slack user id: the env var when set, otherwise auth.test, resolved once and then cached. The
// env var is read on every call so a corrected value wins over an id resolved earlier; only the
// auth.test result is cached. A failed or malformed auth.test yields undefined, uncached.
export async function botUserIdFor(request: SlackRequest): Promise<string | undefined> {
  const configured = configuredBotUserId();
  if (configured) return configured;
  const { userId } = await authTest(request);
  return userId || undefined;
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

// b's own bot id: B_SLACK_BOT_ID when set, otherwise auth.test's bot_id. Slack stamps it on every
// message b posts, and it is what tells b's own posts apart from another app's when the two share a
// user id (a second app for the same bot user is the case that matters here).
export async function botIdFor(request: SlackRequest): Promise<string | undefined> {
  const configured = configuredBotId();
  if (configured) return configured;
  const { botId } = await authTest(request);
  return botId || undefined;
}

// Who sent an inbound message, read from the raw event as well as from what eve normalized. A classic
// `bot_message` can carry a bot_id with no user at all, so the bot id is what identifies its author;
// eve's `author` is undefined for exactly those. `key` is the id a session is keyed on: the user id
// when there is one, otherwise `bot:<bot id>`.
export type SlackSender = {
  userId?: string;
  botId?: string;
  appId?: string;
  key: string;
  isBot: boolean;
};

export function slackSender(message: SlackMessage): SlackSender | undefined {
  const raw = (message.raw ?? {}) as { bot_id?: unknown; app_id?: unknown };
  const userId = message.author?.userId?.trim() || undefined;
  const botId = typeof raw.bot_id === "string" && raw.bot_id.trim() ? raw.bot_id.trim() : undefined;
  const appId = typeof raw.app_id === "string" && raw.app_id.trim() ? raw.app_id.trim() : undefined;
  const key = userId ?? (botId === undefined ? undefined : `bot:${botId}`);
  if (key === undefined) return undefined;
  return {
    ...(userId !== undefined && { userId }),
    ...(botId !== undefined && { botId }),
    ...(appId !== undefined && { appId }),
    key,
    isBot: message.author?.isBot === true || botId !== undefined,
  };
}

// True when a message is b's own post: its app id, else its bot id, and for a message with no bot id
// at all its user id. Comparing the bot id rather than the user id is what keeps another app that
// reuses b's bot user from being mistaken for b, and b's own posts can never be answered by b.
// Anything that cannot be resolved reads as "not b" here, because the channel drops a bot's own
// messages before this is ever asked.
export async function postedBySelf(request: SlackRequest, sender: SlackSender): Promise<boolean> {
  if (sender.appId !== undefined && sender.appId === configuredAppId()) return true;
  if (sender.botId !== undefined) {
    const ownBotId = await botIdFor(request);
    if (ownBotId !== undefined) return sender.botId === ownBotId;
    // Without a bot id to compare against, fall back to the user id: b's own posts carry both, so a
    // failed lookup must not make b answer itself.
  }
  if (sender.userId === undefined) return false;
  const ownUserId = await botUserIdFor(request);
  return ownUserId !== undefined && sender.userId === ownUserId;
}

// How many bot messages already sit at the end of the thread, b's own replies included, before this
// one arrived. Two agents with the same trigger rules answer each other forever, so the channel
// refuses a bot once a run this long is under it; a person speaking in between starts a new run.
export const BOT_REPLY_CAP = 2;

export async function trailingBotMessages(
  request: SlackRequest,
  message: SlackMessage,
  ownUserId: string | undefined,
): Promise<number | undefined> {
  if (!message.threadTs || message.threadTs === message.ts) return 0;
  try {
    const data = (await request("conversations.replies", {
      channel: message.channelId,
      ts: message.threadTs,
      // Bounded to the half hour before this message, like the reply gate's window, so a long thread
      // still counts its own tail rather than the first 200 messages ever posted in it.
      oldest: String(Number(message.ts) - 1_800),
      latest: message.ts,
      inclusive: false,
      limit: 200,
    })) as { messages?: { user?: string; bot_id?: string }[] } | null;
    const messages = data?.messages;
    if (!Array.isArray(messages)) return undefined;
    let run = 0;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const entry = messages[index];
      const botPosted = typeof entry?.bot_id === "string" && entry.bot_id.length > 0;
      const bPosted = ownUserId !== undefined && entry?.user === ownUserId;
      if (!botPosted && !bPosted) break;
      run += 1;
    }
    return run;
  } catch {
    return undefined;
  }
}
