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

/**
 * Calls a Slack method and returns Slack's own answer, `ok: false` included: a refusal Slack sends
 * with an error status (a rate limit, a server error) comes back as `{ ok: false, error }` too.
 * Throws only when Slack can't be reached or doesn't answer in time.
 */
export async function slackRequest<T = Record<string, unknown>>(
  operation: string,
  body: Record<string, unknown> = {},
  options: SlackOptions = {},
): Promise<T & Envelope> {
  // Each attempt gets its own timeout: one shared with the retry would have run out during the wait.
  const signal = () => options.signal ?? AbortSignal.timeout(options.timeoutMs ?? 10_000);
  const send: typeof fetch = async (input, init) => {
    let response = await fetch(input, { ...init, signal: signal() });
    // chat.update allows about one edit a second per message, so a rate limit is waited out once.
    if (response.status === 429) {
      const seconds = Math.min(Number(response.headers.get("retry-after")) || 1, 5);
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
      response = await fetch(input, { ...init, signal: signal() });
    }
    if (response.ok) return response;
    // eve throws on an error status without the body, so hand it Slack's answer as an ordinary one.
    const answer = (await response.json().catch(() => null)) as Envelope | null;
    return Response.json(answer?.ok === false && answer.error ? answer : { ok: false, error: `http_${response.status}` });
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
