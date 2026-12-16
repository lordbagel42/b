// The message b posts with a credential page's link: one line with the link and one with its state,
// "⏳ waiting" until the page is saved, replaced by a newer link, or expires, then edited to say which.
// Slack edits in place. An app that refuses the edit (Photon rejects it on WhatsApp) instead gets the
// end state as a new message in the same thread, so the confirmation still arrives.
import type { App } from "../outbound.js";
import { finishNotice, getNotice, type Notice } from "../pages/pages.js";

const text = (name: string, url: string | null, state: string) => `${url ? `Save ${name} for b here: ${url}\n` : `${name}\n`}${state}`;

export async function postNotice(app: App, threadId: string, name: string, url: string) {
  const { post } = await import("../outbound.js");
  const { messageId } = await post(app, threadId, text(name, url, `:hourglass_flowing_sand: waiting for you to save ${name}`));
  return messageId ? { app, threadId, messageId, name } : null;
}

const STATES = {
  saved: (n: string) => `:white_check_mark: saved ${n} at ${new Date().toISOString().slice(11, 16)} UTC`,
  replaced: (n: string) => `:fast_forward: replaced by a newer link for ${n}`,
  expired: (n: string) => `:hourglass: this link expired before ${n} was saved; ask b for a new one`,
};

/**
 * The deliveries resolveNotice makes, each replaceable so a test can stub the adapters.
 * `finish` claims the notice (false means its end state was already shown), `edit` rewrites the
 * posted message, and `post` sends the end state as a new message when the edit fails.
 */
export type NoticeDelivery = {
  finish?: (pageId: string) => Promise<boolean>;
  edit?: (notice: Notice, body: string) => Promise<void>;
  post?: (notice: Notice, body: string) => Promise<unknown>;
};

async function editNotice(notice: Notice, body: string) {
  if (notice.app === "slack") {
    const { slackBot } = await import("../slack/slack-bot.js");
    await (await slackBot()).getAdapter("slack")!.editMessage(notice.threadId, notice.messageId, { markdown: body });
    // The notice is one of b's own posts; the record says what it says now (lib/slack/slack-outbound.ts).
    const { revisePost } = await import("../slack/slack-outbound.js");
    await revisePost(notice.threadId, notice.messageId, body);
  } else {
    const { bot } = await import("../../channels/whatsapp.js");
    await bot.initialize();
    await bot.getAdapter("photon")?.editMessage(notice.threadId, notice.messageId, { markdown: body });
  }
}

// The fallback post: the same body the edit would have shown, sent as a new message in the thread.
async function postEndState(notice: Notice, body: string) {
  const { post } = await import("../outbound.js");
  await post(notice.app as App, notice.threadId, body);
}

/**
 * Edits a page's notice to its end state, once; when the edit fails, posts that end state as a new
 * message instead. Never throws: the notice is a courtesy.
 */
export async function resolveNotice(pageId: string, state: keyof typeof STATES, notice?: Notice | null, delivery: NoticeDelivery = {}) {
  const logFailure = (error: unknown) => console.error("credential notice edit failed", pageId, state, error instanceof Error ? error.message : error);
  try {
    notice ??= await getNotice(pageId);
    if (!notice || !(await (delivery.finish ?? finishNotice)(pageId))) return;
    const body = text(notice.name, null, STATES[state](notice.name));
    try {
      await (delivery.edit ?? editNotice)(notice, body);
    } catch (error) {
      logFailure(error);
      try {
        await (delivery.post ?? postEndState)(notice, body);
      } catch (fallbackError) {
        logFailure(fallbackError);
      }
    }
  } catch (error) {
    logFailure(error);
  }
}
