// The one way b calls the Slack Web API outside eve's own handlers: cards, DMs, reads and edits made
// from tools, schedules and other channels. Inside the Slack channel, use `ctx.slack.request`, which is
// the same eve call already bound to the channel's token. Everything goes through eve's
// `callSlackApi`, so bodies are form-encoded the way Slack's read methods require.
import { callSlackApi } from "eve/channels/slack";

/** The shape of `ctx.slack.request`, for code that runs both inside and outside the channel. */
export type SlackRequest = (operation: string, body: unknown) => Promise<unknown>;

export type SlackOptions = {
  /** A bearer token other than b's bot token, such as the owner's own user token. */
  token?: string;
  /** Cancels the call. Without one the call is abandoned after `timeoutMs`. */
  signal?: AbortSignal;
  /** Default 10 seconds. Ignored when `signal` is given. */
  timeoutMs?: number;
};

type Envelope = { ok?: boolean; error?: string; needed?: string; provided?: string };

async function botToken() {
  const { getToken } = await import("@vercel/connect");
  return getToken("slack/b", { subject: { type: "app" } });
}

/** Calls a Slack method and returns Slack's own answer, `ok: false` included. Throws only when Slack can't be reached. */
export async function slackRequest<T = Record<string, unknown>>(
  operation: string,
  body: Record<string, unknown> = {},
  options: SlackOptions = {},
): Promise<T & Envelope> {
  const signal = options.signal ?? AbortSignal.timeout(options.timeoutMs ?? 10_000);
  // chat.update allows about one edit a second per message, so a rate limit is waited out once.
  const send: typeof fetch = async (input, init) => {
    const response = await fetch(input, { ...init, signal });
    if (response.status !== 429) return response;
    const seconds = Math.min(Number(response.headers.get("retry-after")) || 1, 5);
    await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
    return fetch(input, { ...init, signal });
  };
  const response = await callSlackApi({ api: { fetch: send }, botToken: options.token ?? (await botToken()), operation, body });
  return response as T & Envelope;
}

/** Calls a Slack method and throws when Slack refuses, naming the missing scope when that is why. */
export async function slackApi<T = Record<string, unknown>>(
  operation: string,
  body: Record<string, unknown> = {},
  options: SlackOptions = {},
): Promise<T & Envelope> {
  const data = await slackRequest<T>(operation, body, options);
  if (data.ok !== true) {
    const scope = data.needed ? ` (missing scope: ${data.needed}; app currently has: ${data.provided ?? "unknown"})` : "";
    throw new Error(`Slack ${operation} failed: ${data.error ?? "unknown error"}${scope}`);
  }
  return data;
}
