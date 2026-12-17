import { defineTool } from "eve/tools";
import { z } from "zod";

import { postCardWithFallback } from "../lib/cards/card-post.js";
import { repairSpec, withoutImages, type CardSpec } from "../lib/cards/card-spec.js";
import { isOwner } from "../lib/owner.js";

const element = z.object({
  id: z.string().min(1).optional().describe("Unique id; required on any element a parent lists as a child."),
  type: z.enum(["Card", "Section", "Text", "Fields", "Field", "Table", "Chart", "Divider", "Image", "Actions", "Button", "LinkButton"]),
  props: z.looseObject({}).describe("Props for this type, as listed in the tool description."),
  children: z.array(z.string()).optional().describe("Ids of child elements, in order."),
});

export default defineTool({
  description: `Post a rich card into the current chat thread, for the small things that read better as UI than as text: a status or overview of two or three rows, one chart of data you already have, a couple of buttons, a short table where a glance is the whole answer.

For a longer list or more than two fields per item, use \`publish_page\` for a simple pick or \`publish_app\` for interactive exploration. Post the link with one short line.

Give a flat list of elements. The first element must be the root Card; children reference other elements by id.
Every element you list is drawn, even if you do not name it as a child of the Card.

Components and props:
- Card { title?, subtitle?, imageUrl? }: the root. Children: anything below.
- Section {}: groups children.
- Text { content (markdown), style?: "plain" | "bold" | "muted" }
- Fields {}: grid of Field children. Field { label, value }
- Table { headers: string[], rows: (string|number)[][], align?: ("left"|"center"|"right")[], caption? }: at most 1 per card. Keep cells short (a table is for a handful of rows, not a report).
- Chart { title, chart }: at most 2 per card. chart is { type: "pie", segments: [{ label, value }] } or { type: "bar"|"line"|"area", categories: string[], series: [{ name, values: number[] }], xLabel?, yLabel? }.
- Divider {}
- Image { url, alt }: needs a raster URL (png, jpg, gif) Slack can download; an .svg is refused, so leave it out rather than risk the picture.
- Actions {}: holds Button and LinkButton children.
- Button { id, label, style?: "default"|"primary"|"danger", value? }: when clicked, you get a message saying which button was pressed.
- LinkButton { label, url }

The card appears as its own message, in this thread unless you set channel. If the tool returns issues, fix the spec and call it again.

Text and Field content takes Slack markdown, so name a channel as <#C08T6CY7S10> (it shows the channel's name and clicks) and a message as its permalink, https://hackclub.slack.com/archives/C08T6CY7S10/p1796973139817189. slack_link builds both from a channel name or ID and a ts; never put a bare channel ID or a bare ts in a card.`,
  // All required, with "" for here: DeepSeek drops optional arguments.
  inputSchema: z.object({
    elements: z.array(element).min(1),
    channel: z
      .string()
      .describe(
        'Post somewhere else on Slack: a channel ID like C08T6CY7S10, or a user ID like U08R4KDL6UF for their DM. "" for this thread. Only your owner can send cards elsewhere.',
      ),
    thread_ts: z.string().describe('With channel: the ts of a thread to reply in. "" to post top-level.'),
  }),
  availableInSubagents: false,
  label: { start: () => "Drawing a card" },
  async execute({ elements, channel, thread_ts }, ctx) {
    const { slackBot, slackThreadId } = await import("../lib/slack/slack-bot.js");
    const target = channel.trim();
    if (target && !isOwner(ctx.session.auth.current))
      return { posted: false, issues: ["Only your owner can have you post cards elsewhere."] };
    if (target && !/^[CDGUW][A-Z0-9]+$/.test(target)) return { posted: false, issues: [`${target} isn't a Slack channel or user ID.`] };
    if (thread_ts.trim() && !/^\d+\.\d+$/.test(thread_ts.trim())) return { posted: false, issues: [`${thread_ts} isn't a message ts.`] };
    const threadId = !target
      ? await slackThreadId(ctx.channel?.metadata)
      : /^[UW]/.test(target)
        ? (await (await slackBot()).openDM(target)).id
        : `slack:${target}:${thread_ts.trim()}`;
    if (!threadId) {
      return { posted: false, issues: ["Cards only work in chat threads; answer with text here."] };
    }

    const { toCard, CardSpecError } = await import("@json-render/chat");
    // Elements without an id, such as a Divider the model forgot to name, get one instead of failing the call.
    const ids = elements.map((element, index) => element.id ?? `el${index}`);
    const spec = {
      root: ids[0]!,
      elements: Object.fromEntries(
        elements.map(({ type, props, children }, index) => [ids[index]!, { type, props, children: children ?? [] }]),
      ),
    };
    // Repair before rendering or reading the card as text: every listed element is drawn even if
    // the root Card listed no children (the bug that posted title and subtitle only), and Tables
    // are evened out to their header length before Slack can refuse them.
    const repairedSpec = repairSpec(spec);
    let card;
    try {
      // Slack degrades extra tables and charts instead of rejecting them, so reject them here.
      card = toCard(repairedSpec, { limits: { tables: 1, charts: 2 } });
    } catch (error) {
      if (error instanceof CardSpecError) return { posted: false, issues: error.issues };
      throw error;
    }

    const bot = await slackBot();
    // The card posts through the Chat SDK exactly as built: the Slack adapter turns it into native
    // blocks, Table and Chart included. If Slack refuses the card, it is posted again without its
    // pictures (one unfetchable image must not cost the layout), and then as text if that fails too.
    const { cardText, rememberPost } = await import("../lib/slack/slack-outbound.js");
    const strippedSpec = (): CardSpec => repairSpec(withoutImages(repairedSpec));
    const result = await postCardWithFallback({
      postCard: () => bot.thread(threadId).post(card),
      postCardWithoutImages: () =>
        bot.thread(threadId).post(toCard(strippedSpec(), { limits: { tables: 1, charts: 2 } })),
      postText: (text) => bot.thread(threadId).post(text),
      text: cardText(repairedSpec),
    });
    if (!result.ok) return { posted: false, issues: [result.error] };
    // The card is its own message in the conversation, so the next turn over it has to know what it
    // said. Its words go in the record, not its layout (lib/slack/slack-outbound.ts).
    const posted = result.imagesDropped ? strippedSpec() : repairedSpec;
    await rememberPost({ threadId, ts: result.id, text: cardText(posted), source: "a card you posted" });
    if (result.imagesDropped) return { posted: true, messageId: result.id, imagesDropped: true, issue: "Slack could not fetch a picture on this card, so it posted without any pictures. Use a raster URL (png, jpg, gif) instead of an .svg, or leave the image out." };
    return result.fallback ? { posted: true, messageId: result.id, fallback: true } : { posted: true, messageId: result.id };
  },
});
