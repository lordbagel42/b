import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import {
  channelMention,
  channelName,
  isChannelId,
  messagePermalink,
  normalizeTs,
  parseRef,
  userMention,
} from "../lib/slack/slack-links.js";
import { nextCursor, slackRead } from "../lib/slack/slack-read.js";

type Conversation = { id: string; name?: string; is_im?: boolean; user?: string };

// One conversations call per page while hunting a channel by name; five pages is far more Slack than
// b is ever in.
const MAX_NAME_PAGES = 5;

type ChannelLookup = { id: string; error?: undefined } | { id?: undefined; error: string };

// Looks a channel name up in the conversations b is a member of. Guests get public channels only, so
// a private channel's name can't leak to them through this.
async function findByName(name: string, role: unknown, signal?: AbortSignal): Promise<ChannelLookup> {
  const wanted = channelName(name);
  if (!wanted) return { error: "That's just a #, not a channel name. Give an ID like C08T6CY7S10 or a name." };
  const types = role === "owner" ? "public_channel,private_channel,mpim,im" : "public_channel";
  let cursor: string | undefined;
  for (let page = 0; page < MAX_NAME_PAGES; page++) {
    const data = await slackRead("users.conversations", { types, exclude_archived: true, limit: 200, cursor }, signal);
    const channels = data.channels as Conversation[];
    const hit = channels.find((c) => !c.is_im && c.name?.toLowerCase() === wanted);
    if (hit) return { id: hit.id };
    cursor = nextCursor(data);
    if (!cursor) break;
  }
  return { error: `You're not in a channel called ${wanted}. Check the name with slack_channels.` };
}

const slack_link = defineTool({
  description:
    "Turn a Slack channel ID or a message ts into a real Slack link, so what you say clicks instead of showing a dead ID. " +
    "Returns `channel` as `<#C…>` (Slack renders the channel's name and members can click it) plus `channelId`, and, when you pass a ts, " +
    "`message` and `permalink` (the same URL) that opens that message. A channel name with or without a leading # works too. " +
    "Use it before naming a channel or a message to anyone: never print a bare ID like C08T6CY7S10 or a bare ts like 1796973139.817189. " +
    "For a DM it returns the person's mention instead, since a D id has no channel mention. Read-only, no writes.",
  // Both required: DeepSeek drops optional arguments.
  inputSchema: z.object({
    channel: z
      .string()
      .describe("Channel ID (C…, G…, or D…), a name with or without a leading # like general, a channel mention, or a permalink."),
    ts: z.string().describe('A message ts like 1796973139.817189 (with or without the dot) or a permalink; "" for the channel alone.'),
  }),
  label: { start: ({ channel }) => `Linking ${channel.trim()}` },
  async execute({ channel, ts }, ctx) {
    const input = channel.trim();
    if (!input) return { error: "Give a channel ID like C08T6CY7S10, a channel name, or a link." };

    const given = ts.trim();
    let stamp = given ? normalizeTs(given) : undefined;
    if (given && !stamp) return { error: `"${given}" isn't a Slack ts or message link. A ts looks like 1796973139.817189.` };

    const ref = parseRef(input);
    if (ref?.kind === "user") return { error: "That's a person, not a channel. Pass a channel ID, a channel name, or a permalink." };

    let id: string;
    if (ref?.kind === "message") {
      id = ref.channel;
      stamp ??= ref.ts;
    } else if (ref?.kind === "channel") {
      id = ref.channel;
    } else {
      const found: ChannelLookup = await findByName(input, ctx.session.auth.current?.attributes.role, ctx.abortSignal).catch(
        (error: Error) => ({ error: error.message }),
      );
      if (!found.id) return { error: found.error ?? `${input} isn't a channel I can see.` };
      id = found.id;
    }
    if (!isChannelId(id)) return { error: `${id} isn't a Slack channel ID.` };

    // A DM has no channel mention, so point at the person. One conversations.info is the only lookup a
    // D id needs; if it fails, the channel form is still a link, just a less useful one.
    let rendered = channelMention(id);
    let dm: { person: string } | undefined;
    if (id.startsWith("D")) {
      const info = await slackRead("conversations.info", { channel: id }, ctx.abortSignal).catch(() => null);
      const person = (info?.channel as Conversation | undefined)?.user;
      if (person) {
        rendered = userMention(person);
        dm = { person };
      }
    }

    const permalink = stamp ? messagePermalink(id, stamp) : undefined;
    return {
      channelId: id,
      channel: rendered,
      ...(dm ? { dm } : {}),
      ...(permalink ? { message: permalink, permalink } : {}),
    };
  },
});

// A link isn't private, so guests get this too: a channel ID or a ts they already know stays theirs to
// render, and a name lookup only ever sees public channels for them.
export default defineDynamic((ctx) => (ctx.session.auth.current?.attributes.role ? slack_link : null));
