import { defineTool } from "eve/tools";
import { z } from "zod";

const element = z.object({
  id: z.string().min(1).optional().describe("Unique id; required on any element a parent lists as a child."),
  type: z.enum([
    "Card",
    "Section",
    "Text",
    "Fields",
    "Field",
    "Table",
    "Chart",
    "Divider",
    "Image",
    "Actions",
    "Button",
    "LinkButton",
  ]),
  props: z.looseObject({}).describe("Props for this type, as listed in the tool description."),
  children: z.array(z.string()).optional().describe("Ids of child elements, in order."),
});

export default defineTool({
  description: `Post a rich card into the current chat thread, for things that read better as UI than as text: status overviews, comparisons, tables of data, charts, or a choice the person can click.

Give a flat list of elements. The first element must be the root Card; children reference other elements by id.

Components and props:
- Card { title?, subtitle?, imageUrl? }: the root. Children: anything below.
- Section {}: groups children.
- Text { content (markdown), style?: "plain" | "bold" | "muted" }
- Fields {}: grid of Field children. Field { label, value }
- Table { headers: string[], rows: (string|number)[][], align?: ("left"|"center"|"right")[], caption? }: at most 1 per card.
- Chart { title, chart }: at most 2 per card. chart is { type: "pie", segments: [{ label, value }] } or { type: "bar"|"line"|"area", categories: string[], series: [{ name, values: number[] }], xLabel?, yLabel? }.
- Divider {}
- Image { url, alt }
- Actions {}: holds Button and LinkButton children.
- Button { id, label, style?: "default"|"primary"|"danger", value? }: when clicked, you get a message saying which button was pressed.
- LinkButton { label, url }

The card appears as its own message. If the tool returns issues, fix the spec and call it again.`,
  inputSchema: z.object({ elements: z.array(element).min(1) }),
  availableInSubagents: false,
  label: { start: () => "Drawing a card" },
  async execute({ elements }, ctx) {
    const { adapterName, threadId } = (ctx.channel?.metadata ?? {}) as {
      adapterName?: string | null;
      threadId?: string | null;
    };
    if (!adapterName || !threadId) {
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
    let card;
    try {
      // Slack degrades extra tables and charts instead of rejecting them, so reject them here.
      card = toCard(spec, { limits: { tables: 1, charts: 2 } });
    } catch (error) {
      if (error instanceof CardSpecError) return { posted: false, issues: error.issues };
      throw error;
    }

    const { bot } = await import("../channels/slack.js");
    await bot.initialize();
    const message = await bot.thread(threadId).post(card);
    return { posted: true, messageId: message.id };
  },
});
