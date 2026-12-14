// The one shape for a status message b posts on its own: a title, a metadata line, a body, and
// optional fields, details and buttons. A notice is a card spec ({ root, elements }), the same spec
// show_card builds, so it goes through the same path: repairSpec, toCard, then the Slack adapter's
// cardToBlockKit. Callers that post through the Chat SDK post noticeCard(); callers that post with
// chat.postMessage or chat.update directly (the factory, routine, ability and worker cards) send
// noticeMessage()'s { text, blocks }.
//
// The title is bold text in a section, never a header block: a header renders as a huge title and
// Slack cuts it at 150 characters, so a long report title arrived clipped mid-word (2026-12-13). A
// section wraps and holds the whole title. The status line is a context line, and the body is
// markdown with mrkdwn on.
//
// Slack-only shapes stay with their callers: plan and task_card rows, section accessories, buttons
// with confirm dialogs and modal inputs. markdownSection and contextLine are the raw blocks those
// callers set beside a notice, so their text renders the same way. The streamed reply's own text
// sections (steps-stream.ts) stay where they are: that file loads with the Slack channel, and this
// one would bring the whole Slack adapter with it.
import { cardToBlockKit } from "@chat-adapter/slack";
import { toCard } from "@json-render/chat";

import { repairSpec, type CardSpec, type CardSpecElement } from "./card-spec.js";

export type NoticeButton = { id: string; label: string; value?: string; style?: "primary" | "danger" };

export type NoticeInput = {
  /** Shown in full, bold, wrapping. Plain text: Slack's markup characters are escaped. */
  title: string;
  /** The metadata line under the title, as parts joined with " · ". Plain text. */
  status?: string | readonly string[];
  /** Markdown body. Escape text that is not meant as markup with escapeMrkdwn. */
  body?: string;
  /** Label and value pairs, drawn as a field grid. Plain text. */
  fields?: readonly { label: string; value: string }[];
  /** Secondary lines under a divider, each a context line. Plain text. */
  details?: readonly string[];
  actions?: readonly NoticeButton[];
};

/** Slack reads `&`, `<` and `>` as the start of an entity, a link or a mention. Plain text escapes them. */
export const escapeMrkdwn = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const statusText = (status: NoticeInput["status"]) => (typeof status === "string" ? status : (status ?? []).filter(Boolean).join(" · "));

/** A notice as a flat card spec. The root Card has no title, since a Card title renders as a header. */
export function notice(input: NoticeInput): CardSpec {
  const elements: Record<string, CardSpecElement> = {};
  const children: string[] = [];
  const add = (id: string, element: CardSpecElement) => {
    elements[id] = element;
    children.push(id);
  };
  const text = (content: string, style?: "bold" | "muted"): CardSpecElement => ({
    type: "Text",
    props: style ? { content, style } : { content },
  });
  // One bold run: a newline or an asterisk in the title would end the bold early, so the title is
  // one line and its asterisks are the look-alike ∗.
  add("title", text(escapeMrkdwn(input.title.replace(/\s+/g, " ").trim().replace(/\*/g, "∗")), "bold"));
  const status = statusText(input.status);
  if (status) add("status", text(escapeMrkdwn(status), "muted"));
  if (input.body?.trim()) add("body", text(input.body));
  if (input.fields?.length) {
    const ids = input.fields.map((_, index) => `field${index}`);
    input.fields.forEach(({ label, value }, index) => {
      elements[ids[index]!] = { type: "Field", props: { label: escapeMrkdwn(label), value: escapeMrkdwn(value) } };
    });
    add("fields", { type: "Fields", props: {}, children: ids });
  }
  const details = (input.details ?? []).filter((line) => line.trim());
  if (details.length) {
    add("divider", { type: "Divider", props: {} });
    details.forEach((line, index) => add(`detail${index}`, text(escapeMrkdwn(line), "muted")));
  }
  if (input.actions?.length) {
    const ids = input.actions.map((button) => `button-${button.id}`);
    input.actions.forEach((button, index) => {
      elements[ids[index]!] = { type: "Button", props: { ...button } };
    });
    add("actions", { type: "Actions", props: {}, children: ids });
  }
  elements.card = { type: "Card", props: {}, children };
  return { root: "card", elements };
}

/** The notice as the Chat SDK card the Slack adapter renders, for thread.post() and friends. */
export function noticeCard(input: NoticeInput) {
  return toCard(repairSpec(notice(input)));
}

/** The words of a notice in reading order: the plain text a notification and a refused card show. */
export function noticeText(input: NoticeInput): string {
  return [
    input.title,
    statusText(input.status),
    input.body,
    ...(input.fields ?? []).map(({ label, value }) => `${label}: ${value}`),
    ...(input.details ?? []),
  ]
    .filter((part) => part?.trim())
    .join("\n");
}

/**
 * The notice as a chat.postMessage or chat.update body: its Block Kit blocks and a plain text
 * fallback. `mrkdwn: false` applies to the fallback only, which is plain text; blocks set their own.
 */
export function noticeMessage(input: NoticeInput, text = noticeText(input)) {
  return { text, mrkdwn: false, blocks: cardToBlockKit(noticeCard(input)) as object[] };
}

/** Slack caps a section's text at 3,000 characters. */
const SECTION_MAX = 3000;

/** A markdown section, for rows that carry a Slack-only accessory such as a button. Callers escape plain text. */
export function markdownSection(text: string, accessory?: object) {
  const clipped = text.length > SECTION_MAX ? `${text.slice(0, SECTION_MAX - 1)}…` : text;
  return { type: "section", text: { type: "mrkdwn", text: clipped }, ...(accessory && { accessory }) };
}

/** A context line of plain text, the same style as a notice's status and details. */
export function contextLine(text: string) {
  return { type: "context", elements: [{ type: "mrkdwn", text: escapeMrkdwn(text) }] };
}
