// Where b's outbound messages and files go: Slack, WhatsApp, iMessage, or SMS, picked the same way for
// send_message and post_file.
import { isScheduleAuth } from "eve/schedules";

import { normalizeHandle } from "./handles.js";
import { isOwner as isOwnerPrincipal, ownerSmsNumber } from "./owner.js";

export type App = "slack" | "whatsapp" | "imessage" | "sms";
// SMS through Telnyx is off unless its keys are set: carriers dropped its texts without 10DLC.
export const APPS: App[] = ["slack", "whatsapp", "imessage", ...(process.env.TELNYX_API_KEY ? ["sms" as const] : [])];

export function ownerHandle(app: App): string | undefined {
  if (app === "slack") return process.env.B_OWNER_SLACK_ID;
  if (app === "whatsapp") return process.env.B_OWNER_WHATSAPP;
  // Their phone (RCS texts arrive through Photon as iMessage), never their Mac's Apple ID: that chat
  // is only a fast client for talking to b, and the owner doesn't want anything sent there on its own.
  if (app === "imessage") return ownerSmsNumber ?? process.env.B_OWNER_IMESSAGE;
  return ownerSmsNumber;
}

/** Whether `target` is the owner themselves, however their handle is spelled. b can always reach the
 * owner, from any conversation and any turn: a guest asking b to tell them something has to land. */
export function isOwnerHandle(app: App, target: string): boolean {
  const own = ownerHandle(app);
  return !!own && normalizeHandle(own) === normalizeHandle(target);
}

type Caller =
  { authenticator?: string; principalId?: string; principalType?: string; attributes?: Record<string, unknown> } | null | undefined;
type File = { data: Buffer; filename: string };
export type Destination = { app: App; threadId: string; to: string };

// Who besides the owner b may message, from B_OUTBOUND_ALLOWLIST: comma- or space-separated handles
// the owner approved, each a bare handle ("+15550100001") for any Photon app or one app's handle
// ("whatsapp:+15550100001"). Unset means nobody, which is how b behaved before the list existed.
//
// Photon only, on purpose. WhatsApp and iMessage are b's own personal lines and a message from them
// is b talking to one person, so naming someone there is naming one chat. SMS costs money per text
// and reaches any number on earth: a single wrong digit in an allowlist would be a bill and a
// stranger, so it stays owner-only (see the sms branch in resolve). Slack is left out because
// Slack's own rules already decide who b may DM there, and widening them here would quietly widen them.
const ALLOWLISTED_APPS: App[] = ["whatsapp", "imessage"];

/** One allowlist entry: a handle, and the Photon app it is limited to when the entry names one. */
export type Allowed = { app?: App; handle: string };

/** Parses B_OUTBOUND_ALLOWLIST. Entries naming an app the list doesn't cover (sms, slack) are
 * dropped rather than read as a bare handle, so a typo can never widen who b talks to. */
export function outboundAllowlist(raw: string = process.env.B_OUTBOUND_ALLOWLIST ?? ""): Allowed[] {
  const entries: Allowed[] = [];
  for (const token of raw.split(/[\s,]+/).filter(Boolean)) {
    const colon = token.indexOf(":");
    const named = colon > 0 ? token.slice(0, colon).toLowerCase() : "";
    if (colon > 0 && !ALLOWLISTED_APPS.includes(named as App)) {
      console.warn("B_OUTBOUND_ALLOWLIST entry names an app b may not message", { app: named });
      continue;
    }
    const app = colon > 0 ? (named as App) : undefined;
    const handle = normalizeHandle(colon > 0 ? token.slice(colon + 1) : token);
    if (handle) entries.push({ app, handle });
  }
  return entries;
}

/** A destination as it may be said back to someone: a phone number keeps only its last four
 * digits, so a refusal b repeats can never hand a stranger a real number. */
export function maskHandle(target: string): string {
  if (!/^\+?[\d\s().-]+$/.test(target.trim())) return target;
  const digits = target.replace(/\D/g, "");
  if (digits.length < 7) return target;
  return `…${digits.slice(-4)}`;
}

/** Whether `target` is on the allowlist for this app. SMS and Slack are never on it. */
export function allowlisted(app: App, target: string, entries: Allowed[] = outboundAllowlist()): boolean {
  if (!ALLOWLISTED_APPS.includes(app)) return false;
  const handle = normalizeHandle(target);
  return !!handle && entries.some((entry) => entry.handle === handle && (!entry.app || entry.app === app));
}

/** When the caller is not the owner: themselves, the owner, or someone on the allowlist. */
export function mayMessage(caller: Caller, app: App, target: string): { ok: true } | { ok: false; error: string } {
  // The person b is already talking to, however their handle is spelled on this call.
  const self = normalizeHandle(caller?.principalId ?? "");
  if (target === caller?.principalId || (!!self && normalizeHandle(target) === self)) return { ok: true };
  // The owner is reachable whoever is talking, which is the one door a guest always has.
  if (isOwnerHandle(app, target)) return { ok: true };
  if (allowlisted(app, target)) return { ok: true };
  const reason = ALLOWLISTED_APPS.includes(app)
    ? `This is a permission issue, not a missing chat: ${maskHandle(target)} is not on b's outbound allowlist, so only your owner can have b message them there. ` +
      `Your owner adds people with the B_OUTBOUND_ALLOWLIST env var on b's Vercel project (comma- or space-separated handles, such as whatsapp:+15550100001 (an example, not a real number), or just +15550100001 for both WhatsApp and iMessage). Nothing was sent.`
    : app === "sms"
      ? `This is a permission issue: b's outbound allowlist never covers SMS, because texts cost money and reach any number. Only your owner can have b text ${maskHandle(target)}. Nothing was sent.`
      : `This is a permission issue: b's outbound allowlist covers only WhatsApp and iMessage, and Slack follows its own rules. Only your owner can have b message people on Slack. Nothing was sent.`;
  return { ok: false, error: `${reason} b can still pass a message to its owner, which is the one person b always reaches.` };
}

/**
 * Why a `channel: "current"` send with no recipient would silently leave a Slack channel for a DM,
 * or null when it would not. In a channel, `to` "" resolves to the sender, so it opens a DM to them
 * and the reply never reaches the channel. Pure: no I/O and no env reads.
 */
export function channelSendProblem(input: {
  channel: App | "current";
  to: string;
  here: { app: App; threadId: string } | null;
  destination: Destination;
}): string | null {
  if (
    input.channel !== "current" ||
    input.to.trim() !== "" ||
    !input.here ||
    input.here.app !== "slack" ||
    input.destination.app !== "slack" ||
    input.destination.threadId === input.here.threadId
  ) {
    return null;
  }
  const channelId = input.here.threadId.split(":")[1] ?? "";
  const userId = input.destination.to;
  return (
    `You're in a Slack channel, and \`to\` "" would DM <@${userId}> instead of posting here, ` +
    `which is how a reply gets lost to the channel. Pass \`to\` \`${channelId}\` to post here ` +
    `(with the thread's root ts as \`thread_ts\` to put it in that thread), or \`${userId}\` as \`to\` to DM them. Nothing was sent.`
  );
}

/**
 * Resolves `app` ("current" for the conversation's own) and `to` ("" for the caller, or the owner
 * on another app) to a chat. The owner may reach anyone; anyone else may reach themselves, the
 * owner, or a handle on B_OUTBOUND_ALLOWLIST, and a scheduled run may reach only the owner.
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
  // Naming another app with no recipient means "the owner there", for anyone: a guest can't be reached
  // on an app they aren't on, and b has to be able to reach the owner from a guest's turn too.
  let target = to.trim() || (chosen === callerApp ? caller?.principalId : ownerHandle(chosen));
  // "Text me" from the Mac client resolves to the Apple ID chat; send it to their phone instead.
  const appleId = process.env.B_OWNER_IMESSAGE?.toLowerCase();
  if (chosen === "imessage" && appleId && target?.toLowerCase() === appleId) {
    const phone = ownerHandle("imessage");
    if (!phone || phone === process.env.B_OWNER_IMESSAGE) {
      return {
        error: "Your owner's Mac iMessage chat is only for talking to you, and no phone number is set to text them at. Nothing was sent.",
      };
    }
    target = phone;
  }
  if (!target) return { error: `No recipient on ${chosen}: pass \`to\`.` };
  // A scheduled run stays owner-only even with an allowlist: it is b writing to itself about what it
  // did, with nobody in the conversation to say who it meant, so a list entry can't widen it.
  if (scheduled && target !== ownerHandle(chosen)) {
    return { error: "A scheduled run can only message your owner. Nothing was sent." };
  }
  if (!owner && !scheduled) {
    const decision = mayMessage(caller, chosen, target);
    if (!decision.ok) return { error: decision.error };
  }
  if (chosen === "slack") {
    const { slackBot } = await import("./slack/slack-bot.js");
    const bot = await slackBot();
    const threadId = /^[UW][A-Z0-9]+$/.test(target) ? (await bot.openDM(target)).id : `slack:${target}:`;
    return { app: chosen, threadId, to: target };
  }
  // SMS reaches any number, so its "chat" is just the number.
  if (chosen === "sms") {
    if (!/^\+[1-9]\d{6,14}$/.test(target)) return { error: `${maskHandle(target)} isn't a phone number in E.164 form, like +15550100001.` };
    // Texts cost money and reach anyone, so a forged email, event, or SMS can't pick the number.
    if (caller?.attributes?.via && target !== ownerSmsNumber) {
      return { error: "From here you can only text your owner. Ask them on Slack to text anyone else. Nothing was sent." };
    }
    return { app: chosen, threadId: target, to: target };
  }
  const { chatFor } = await import("./photon/photon-chats.js");
  const threadId = await chatFor(chosen, target);
  if (!threadId) {
    return {
      error:
        `This one is a missing chat, not a permission issue: b has no ${chosen} chat with ${maskHandle(target)} yet, and it can only reply in a chat that already exists. ` +
        `(B_OUTBOUND_ALLOWLIST decides who b may message, not whether a chat exists.) They need to message b on ${chosen} once first. Nothing was sent.`,
    };
  }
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
  const { slackThreadId } = await import("./slack/slack-bot.js");
  const threadId = await slackThreadId(metadata);
  return threadId ? { app: "slack", threadId } : null;
}

/**
 * Posts text and files to a chat thread. Where the app refuses attachments, each file goes as a
 * download link b hosts for a week instead, so a file reaches every app. On a Photon chat, a
 * `replyTo` message id sends the text as a quoted reply to that message. `source` names what sent
 * it in the conversation's own record of b's Slack posts (lib/slack/slack-outbound.ts).
 */
export async function post(app: App, threadId: string, markdown: string, files: File[] = [], replyTo = "", source = "a message b sent") {
  if (app === "slack") {
    const { slackBot } = await import("./slack/slack-bot.js");
    // Slack shows `[text](url)` as typed under markdown_text instead of making it a link, so the
    // message carries its own words wrapped around the URL, as `<url|text>` (lib/slack/slack-markdown.ts).
    const { slackLinks } = await import("./slack/slack-markdown.js");
    const sent = await (await slackBot()).thread(threadId).post({ markdown: slackLinks(markdown), files });
    // eve records the reply a turn streams and nothing else, so this one goes into the
    // conversation's own record itself, after the send: a send that failed records nothing.
    const { rememberPost } = await import("./slack/slack-outbound.js");
    const withFiles = [markdown.trim(), ...files.map((file) => `[file: ${file.filename}]`)].filter(Boolean).join("\n");
    await rememberPost({ threadId, ts: sent.id, text: withFiles, source });
    return { messageId: sent.id, linked: false };
  }
  if (app === "sms") {
    // Files go as download links; MMS would need them public anyway.
    const { hostFile } = await import("./photon/hosted-files.js");
    for (const file of files) markdown = `${markdown ? `${markdown}\n` : ""}${file.filename}: ${await hostFile(file.data, file.filename)}`;
    const { sendSms } = await import("./voice/telnyx.js");
    return { messageId: await sendSms(threadId, markdown), linked: files.length > 0 };
  }
  const { bot } = await import("../channels/whatsapp.js");
  await bot.initialize();
  const thread = bot.thread(threadId);
  return postPhoton(threadId, markdown, files, replyTo, async (text, quote) => {
    // thread.reply() quotes; thread.post() sends a loose message, which is what a plain send is.
    const sent = quote ? await thread.reply(quote, { markdown: text }) : await thread.post({ markdown: text });
    return { id: sent.id };
  });
}

/**
 * Posts to the owner's Slack DM, opening it first so it works even if b has never written there, and
 * records the post like any other (lib/slack/slack-outbound.ts). For what b says on its own outside a turn:
 * a finished job, a paused routine, a reminder.
 */
export async function dmOwner(markdown: string, source = "a message b sent") {
  const owner = ownerHandle("slack");
  if (!owner) throw new Error("No Slack owner configured.");
  const { slackBot } = await import("./slack/slack-bot.js");
  const dm = await (await slackBot()).openDM(owner);
  return post("slack", dm.id, markdown, [], "", source);
}

/**
 * Files, then text, on a Photon chat. Files go first as a real attachment message, so a photo
 * arrives as a photo; a file the platform won't take goes on as a hosted link instead, and the text
 * still sends either way. `sendText` is the chat's own text send, so quoting stays its business.
 */
export async function postPhoton(
  threadId: string,
  markdown: string,
  files: File[],
  replyTo: string,
  sendText: (markdown: string, replyTo: string) => Promise<{ id: string }>,
): Promise<{ messageId?: string; linked: boolean }> {
  // photon:<spaceId>:<agentUserId>:<spaceKind>, the adapter's own thread id.
  const [, spaceId = "", senderId = ""] = threadId.split(":");
  if (!files.length) return { messageId: markdown ? (await sendText(markdown, replyTo.trim())).id : undefined, linked: false };
  const { deliverFiles } = await import("./photon/photon-files.js");
  const { platformOfAgent, stopTyping } = await import("./photon/photon.js");
  const platform = await platformOfAgent(senderId).catch(() => undefined);
  const delivery = await deliverFiles(spaceId, senderId, files, { platform });
  if (delivery.markdown) markdown = `${markdown ? `${markdown}\n` : ""}${delivery.markdown}`;
  let messageId: string | undefined;
  if (markdown) {
    messageId = (await sendText(markdown, replyTo.trim())).id;
  } else {
    // Nothing to follow the files, so stop the typing bubble they were sent under.
    await stopTyping(spaceId, senderId);
  }
  return { messageId, linked: delivery.linked };
}
