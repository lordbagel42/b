// What someone typed or said in a turn's input, without the wrappers channels add.

import type { DynamicModelContext } from "eve/models";

type Message = { role: string; content: unknown };

export function textOf(message: Message) {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .filter((part): part is { type: "text"; text: string } => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

function unwrapped(text: string) {
  return text.match(/<content>\n?([\s\S]*?)\n?<\/content>/)?.[1] ?? text;
}

// Dynamic definitions receive delivery parts, unlike memory hooks which receive messages.
export function turnText(input: NonNullable<DynamicModelContext["turn"]>["input"]) {
  const part = input[0];
  if (input.length !== 1 || part?.kind !== "text") return null;
  const text = part.text.trim();
  // Only unwrap a single channel envelope, never a quoted command or a page tap.
  if (text.startsWith("[Live phone call:")) return null;
  const tags = text.match(/<\/?content>/g);
  if (!tags) return text || null;
  if (tags.join("") !== "<content></content>") return null;
  const slack = text.startsWith("<slack_message>\n") && text.endsWith("</content>\n</slack_message>");
  const spoken = /just said( \([^)\n]*\))?:\]\n<content>\n/.test(text) && text.endsWith("\n</content>");
  if (!slack && !spoken) return null;
  return unwrapped(text).trim() || null;
}

// Slack wraps the words in IDs and metadata that would match every note and never repeat.
export function saidIn(input: readonly unknown[]) {
  return (
    (input as Message[])
      .filter((m) => m.role === "user")
      .map((m) => unwrapped(textOf(m)))
      .join("\n")
      .slice(-2_000)
      // A turn of images or files has no text: "\n" would pass every `said ?` check and reach the embedder blank.
      .trim()
  );
}

/** The one plain-text message a turn started with, or null when it had several or carried files. */
export function onlyText(input: readonly unknown[]) {
  const messages = input as Message[];
  if (messages.length !== 1 || messages[0]!.role !== "user") return null;
  const content = messages[0]!.content;
  if (Array.isArray(content) && content.some((part) => part?.type !== "text")) return null;
  return saidIn(messages).trim() || null;
}
