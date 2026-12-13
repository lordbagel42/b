// What someone typed or said in a turn's input, without the wrappers channels add.

type Message = { role: string; content: unknown };

export function textOf(message: Message) {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .filter((part): part is { type: "text"; text: string } => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

// Slack wraps the words in IDs and metadata that would match every note and never repeat.
export function saidIn(input: readonly unknown[]) {
  return (input as Message[])
    .filter((m) => m.role === "user")
    .map((m) => {
      const text = textOf(m);
      return text.match(/<content>\n?([\s\S]*?)\n?<\/content>/)?.[1] ?? text;
    })
    .join("\n")
    .slice(-2_000);
}

/** The one plain-text message a turn started with, or null when it had several or carried files. */
export function onlyText(input: readonly unknown[]) {
  const messages = input as Message[];
  if (messages.length !== 1 || messages[0]!.role !== "user") return null;
  const content = messages[0]!.content;
  if (Array.isArray(content) && content.some((part) => part?.type !== "text")) return null;
  return saidIn(messages).trim() || null;
}
