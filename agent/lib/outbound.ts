// Where b's outbound messages and files go: Slack, WhatsApp, iMessage, or SMS, picked the same way for
// send_message and post_file.
import { isScheduleAuth } from "eve/schedules";

import { isOwner as isOwnerPrincipal, ownerSmsNumber } from "./owner";

export type App = "slack" | "whatsapp" | "imessage" | "sms";
// SMS through Telnyx is off unless its keys are set: carriers dropped its texts without 10DLC.
export const APPS: App[] = ["slack", "whatsapp", "imessage", ...(process.env.TELNYX_API_KEY ? ["sms" as const] : [])];

const OWNER_HANDLE: Record<App, string | undefined> = {
  slack: process.env.B_OWNER_SLACK_ID,
  whatsapp: process.env.B_OWNER_WHATSAPP,
  // Their phone (RCS texts arrive through Photon as iMessage), never their Mac's Apple ID: that chat
  // is only a fast client for talking to b, and the owner doesn't want anything sent there on its own.
  imessage: ownerSmsNumber ?? process.env.B_OWNER_IMESSAGE,
  sms: ownerSmsNumber,
};

type Caller =
  | { authenticator?: string; principalId?: string; principalType?: string; attributes?: Record<string, unknown> }
  | null
  | undefined;
type File = { data: Buffer; filename: string };
export type Destination = { app: App; threadId: string; to: string };

/**
 * Resolves `app` ("current" for the conversation's own) and `to` ("" for the caller, or the owner
 * on another app) to a chat. Only the owner may reach anyone but themselves.
 */
export async function resolve(caller: Caller, app: App | "current", to: string): Promise<Destination | { error: string }> {
  const callerApp = APPS.find((a) => a === caller?.authenticator);
  const chosen = app === "current" ? callerApp : app;
  if (!chosen) return { error: "This conversation isn't on Slack, WhatsApp, iMessage, or SMS; name the app." };
  const owner = isOwnerPrincipal(caller) || caller?.attributes?.role === "owner";
  // A scheduled run is b acting for itself, with nobody in the conversation. It may report to the
  // owner and to nobody else: the handle comes from their own env, never from the call. That is what
  // lets the optimizer DM them a line about what it shipped without opening a door to anyone.
  const scheduled = isScheduleAuth(caller as Parameters<typeof isScheduleAuth>[0]);
  let target = to.trim() || (chosen === callerApp ? caller?.principalId : owner || scheduled ? OWNER_HANDLE[chosen] : undefined);
  // "Text me" from the Mac client resolves to the Apple ID chat; send it to their phone instead.
  const appleId = process.env.B_OWNER_IMESSAGE?.toLowerCase();
  if (chosen === "imessage" && appleId && target?.toLowerCase() === appleId) {
    if (!OWNER_HANDLE.imessage || OWNER_HANDLE.imessage === process.env.B_OWNER_IMESSAGE) {
      return { error: "Your owner's Mac iMessage chat is only for talking to you, and no phone number is set to text them at. Nothing was sent." };
    }
    target = OWNER_HANDLE.imessage;
  }
  if (!target) return { error: `No recipient on ${chosen}: pass \`to\`.` };
  if (scheduled && target !== OWNER_HANDLE[chosen]) {
    return { error: "A scheduled run can only message your owner. Nothing was sent." };
  }
  if (!owner && !scheduled && target !== caller?.principalId) {
    return { error: "Only your owner can have you message other people. You can message the person you're talking to." };
  }
  if (chosen === "slack") {
    const { slackBot } = await import("./slack-bot.js");
    const bot = await slackBot();
    const threadId = /^[UW][A-Z0-9]+$/.test(target) ? (await bot.openDM(target)).id : `slack:${target}:`;
    return { app: chosen, threadId, to: target };
  }
  // SMS reaches any number, so its "chat" is just the number.
  if (chosen === "sms") {
    if (!/^\+[1-9]\d{6,14}$/.test(target)) return { error: `${target} isn't a phone number in E.164 form, like +12085550123.` };
    // Texts cost money and reach anyone, so a forged email, event, or SMS can't pick the number.
    if (caller?.attributes?.via && target !== ownerSmsNumber) {
      return { error: "From here you can only text your owner. Ask them on Slack to text anyone else. Nothing was sent." };
    }
    return { app: chosen, threadId: target, to: target };
  }
  const { chatFor } = await import("./photon-chats.js");
  const threadId = await chatFor(chosen, target);
  if (!threadId) return { error: `I have no ${chosen} chat with ${target} yet. They need to message me on ${chosen} once first. Nothing was sent.` };
  return { app: chosen, threadId, to: target };
}

/**
 * The chat this conversation's replies post into: the Photon chat, the SMS number, or the Slack
 * thread b is answering in. Null when replies don't go to a chat, such as on a call or for a worker.
 */
export async function currentChat(caller: Caller, metadata: unknown): Promise<{ app: App; threadId: string } | null> {
  const meta = metadata as { adapterName?: string | null; threadId?: string | null } | undefined;
  const photonApp = (["whatsapp", "imessage"] as const).find((a) => a === caller?.authenticator);
  if (meta?.adapterName === "photon" && meta.threadId && photonApp) return { app: photonApp, threadId: meta.threadId };
  if (caller?.authenticator === "sms" && caller.principalId) return { app: "sms", threadId: caller.principalId };
  const { slackThreadId } = await import("./slack-bot.js");
  const threadId = await slackThreadId(metadata);
  return threadId ? { app: "slack", threadId } : null;
}

/**
 * Posts text and files to a chat thread. Where the app refuses attachments, each file goes as a
 * download link b hosts for a week instead, so a file reaches every app.
 */
export async function post(app: App, threadId: string, markdown: string, files: File[] = []) {
  if (app === "slack") {
    const { slackBot } = await import("./slack-bot.js");
    const sent = await (await slackBot()).thread(threadId).post({ markdown, files });
    return { messageId: sent.id, linked: false };
  }
  if (app === "sms") {
    // Files go as download links; MMS would need them public anyway.
    const { hostFile } = await import("./hosted-files.js");
    for (const file of files) markdown = `${markdown ? `${markdown}\n` : ""}${file.filename}: ${await hostFile(file.data, file.filename)}`;
    const { sendSms } = await import("./telnyx.js");
    return { messageId: await sendSms(threadId, markdown), linked: files.length > 0 };
  }
  const { bot } = await import("../channels/whatsapp.js");
  await bot.initialize();
  const thread = bot.thread(threadId);
  let linked = false;
  let messageId: string | undefined;
  for (const file of files) {
    try {
      // Each file first, so a refusal doesn't leave the text posted on its own.
      const sent = await thread.post({ markdown: "", files: [file] });
      messageId ??= sent.id;
    } catch (error) {
      const { isNotImplemented } = await import("eve/channels/chat-sdk");
      if (!isNotImplemented(error)) throw error;
      const { hostFile } = await import("./hosted-files.js");
      markdown = `${markdown ? `${markdown}\n` : ""}${file.filename}: ${await hostFile(file.data, file.filename)}`;
      linked = true;
    }
  }
  if (markdown) {
    const sent = await thread.post({ markdown });
    messageId ??= sent.id;
  }
  return { messageId, linked };
}
