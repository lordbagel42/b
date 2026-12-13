// Slack threads for b's senders. The Chat SDK thread ID is `slack:CHANNEL:TS`, and the slack
// adapter passes that TS to files.uploadV2 as well as to chat.postMessage, so a file and its
// comment both land inside the thread. Building it one place keeps send_message and post_file
// from disagreeing: post_file used to have no thread parameter at all, so a file posted to a
// channel always landed top-level (2026-12-12).

/** The thread id that puts a send (or a file) inside a Slack thread, or why it can't. */
export function slackThreadTarget(channel: string, threadTs: string): { threadId: string } | { error: string } {
  const thread = threadTs.trim();
  if (!/^[CGD][A-Z0-9]+$/.test(channel.trim())) {
    return { error: "thread_ts works only on Slack with a channel ID (C…, G…, or D…) in `to`. Nothing was sent." };
  }
  if (!/^\d+\.\d+$/.test(thread)) return { error: `${thread} isn't a Slack ts like 1796933117.245189. Nothing was sent.` };
  return { threadId: `slack:${channel.trim()}:${thread}` };
}

/**
 * The channel and thread a Chat SDK Slack thread ID names, `slack:C123:1796.245` or `slack:D123:`
 * for a top level message. Null for anything that isn't a Slack thread ID, such as a Photon chat.
 */
export function parseSlackThreadId(threadId: string): { channelId: string; threadTs: string } | null {
  const [scheme, channel, thread = ""] = threadId.split(":");
  if (scheme !== "slack" || !channel || !/^[CGD][A-Z0-9]+$/.test(channel)) return null;
  if (thread !== "" && !/^\d+\.\d+$/.test(thread)) return null;
  return { channelId: channel, threadTs: thread };
}
