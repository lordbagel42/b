// The message b posts with a credential page's link: one line with the link and one with its state,
// "⏳ waiting" until the page is saved, replaced by a newer link, or expires, then edited to say which.
// Slack edits in place; an app that can't edit keeps the original message, and b still gets its turn.
import type { App } from "./outbound.js";
import { finishNotice, getNotice, type Notice } from "./pages.js";

const text = (name: string, url: string | null, state: string) => `${url ? `Save ${name} for b here: ${url}\n` : `${name}\n`}${state}`;

export async function postNotice(app: App, threadId: string, name: string, url: string) {
  const { post } = await import("./outbound.js");
  const { messageId } = await post(app, threadId, text(name, url, `:hourglass_flowing_sand: waiting for you to save ${name}`));
  return messageId ? { app, threadId, messageId, name } : null;
}

const STATES = {
  saved: (n: string) => `:white_check_mark: saved ${n} at ${new Date().toISOString().slice(11, 16)} UTC`,
  replaced: (n: string) => `:fast_forward: replaced by a newer link for ${n}`,
  expired: (n: string) => `:hourglass: this link expired before ${n} was saved; ask b for a new one`,
};

/** Edits a page's notice to its end state, once. Never throws: the notice is a courtesy. */
export async function resolveNotice(pageId: string, state: keyof typeof STATES, notice?: Notice | null) {
  try {
    notice ??= await getNotice(pageId);
    if (!notice || !(await finishNotice(pageId))) return;
    const body = text(notice.name, null, STATES[state](notice.name));
    if (notice.app === "slack") {
      const { slackBot } = await import("./slack-bot.js");
      await (await slackBot()).getAdapter("slack")!.editMessage(notice.threadId, notice.messageId, { markdown: body });
    } else {
      const { bot } = await import("../channels/whatsapp.js");
      await bot.initialize();
      await bot.getAdapter("photon")?.editMessage(notice.threadId, notice.messageId, { markdown: body });
    }
  } catch (error) {
    console.error("credential notice edit failed", pageId, state, error instanceof Error ? error.message : error);
  }
}
