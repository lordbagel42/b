// Slack takes b's reply text as standard markdown (`markdown_text` on chat.postMessage, chat.update and
// chat.startStream, and the same field inside text chunks) but it does not turn a GFM inline link into a
// link there: `[the thread](https://…)` reached the owner's DM (2026-12-13, ts 1797207670.458369) as the
// literal `[the thread](` beside an autolinked URL, split across two lines. That is worse than a bare URL.
// Slack's own form, `<url|text>`, is what its clients parse, so every reply b writes goes through
// slackLinks() on the way out and the label survives the trip.
//
// Everything else is left exactly as written: inline code and fenced blocks keep a link-looking string
// verbatim, an existing `<url|text>` is never wrapped again, and bare URLs, `<#C…>`, `<@U…>`, `<!here>`
// and plain prose pass through untouched.
//
// Nothing here reads the clock, the network, or state: it is idempotent, so a converter that runs twice
// (a retried send, two layers on the same text) still produces one link.

/** A link b wrote as markdown, ready to become Slack's `<url|label>`. */
type Found =
  | { kind: "link"; end: number; label: string; url: string }
  // Not a link after all: the `[` stays as the character it is.
  | { kind: "dead" }
  // Still being written, as in a streamed reply: nothing from here on is settled yet.
  | { kind: "pending" };

const WHITESPACE = /[ \t\n]/;
// Slack reads `<url|label>`, and its label ends at the first `>` or at the end of the entity.
const BREAKING = /[<>|]/;

function countRun(text: string, at: number): number {
  let ticks = 0;
  while (text[at + ticks] === "`") ticks += 1;
  return ticks;
}

/** Reads an optional `"…"`, `'…'` or `(…)` title after a destination, and the closing paren. */
function readEnd(text: string, from: number, label: string): Found {
  let i = from;
  while (i < text.length && WHITESPACE.test(text[i]!)) i += 1;
  if (i >= text.length) return { kind: "pending" };
  if (text[i] !== ")") {
    const opener = text[i]!;
    if (opener !== `"` && opener !== `'` && opener !== "(") return { kind: "dead" };
    const close = text.indexOf(opener === "(" ? ")" : opener, i + 1);
    if (close < 0) return { kind: "pending" };
    i = close + 1;
    while (i < text.length && WHITESPACE.test(text[i]!)) i += 1;
    if (i >= text.length) return { kind: "pending" };
    if (text[i] !== ")") return { kind: "dead" };
  }
  return { kind: "link", end: i + 1, label, url: "" };
}

/** Reads the destination of `[label](…)`, from just after the opening paren. */
function readDestination(text: string, from: number, label: string): Found {
  let i = from;
  while (i < text.length && WHITESPACE.test(text[i]!)) i += 1;
  if (i >= text.length) return { kind: "pending" };
  let url: string;
  if (text[i] === "<") {
    const close = text.indexOf(">", i + 1);
    if (close < 0) return { kind: "pending" };
    url = text.slice(i + 1, close);
    i = close + 1;
  } else {
    const begin = i;
    let depth = 0;
    // Balanced parens stay in the URL (a Wikipedia title), so the link ends at the first one that
    // closes the destination rather than at the first `)` in it.
    while (i < text.length) {
      const char = text[i]!;
      if (char === "(") depth += 1;
      else if (char === ")") {
        if (depth === 0) break;
        depth -= 1;
      } else if (WHITESPACE.test(char)) break;
      i += 1;
    }
    url = text.slice(begin, i);
  }
  const end = readEnd(text, i, label);
  return end.kind === "link" ? { ...end, url } : end;
}

/** Reads a GFM inline link that starts at `start`, a `[`. */
function readLink(text: string, start: number): Found {
  // `![alt](url)` is an image, which Slack markdown cannot show, and `\[` is an escaped bracket.
  const before = start > 0 ? text[start - 1] : "";
  if (before === "!" || before === "\\") return { kind: "dead" };
  let i = start + 1;
  while (i < text.length) {
    const char = text[i]!;
    if (char === "\\") {
      i += 2;
      continue;
    }
    if (char === "[") return { kind: "dead" };
    if (char === "]") {
      if (text[i + 1] === "(") return readDestination(text, i + 2, text.slice(start + 1, i));
      // A `]` that closes the text can still get its `(url)` in the next piece of a streamed reply, so
      // it isn't settled yet; one with text after it never becomes a link and is just a bracket.
      return i + 1 >= text.length ? { kind: "pending" } : { kind: "dead" };
    }
    // A blank line ends the paragraph, and a link never crosses one.
    if (char === "\n" && text[i + 1] === "\n") return { kind: "dead" };
    i += 1;
  }
  return { kind: "pending" };
}

/** Slack's form of one link, or undefined when the link cannot be expressed as one (so it stays as typed). */
function slackLink(link: { label: string; url: string }): string | undefined {
  const url = link.url.trim();
  const label = link.label.replace(/\s+/gu, " ").trim();
  if (!url || BREAKING.test(url) || BREAKING.test(label)) return undefined;
  return label ? `<${url}|${label}>` : `<${url}>`;
}

/**
 * Converts GFM inline links to Slack's `<url|label>`, and says how much of the result is settled: an
 * unterminated code span or a `[` that could still become a link is still being written, so a streamed
 * reply sends only `out.slice(0, settled)` and the next piece appends to it.
 */
function convert(text: string): { out: string; settled: number } {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const char = text[i]!;
    if (char === "`") {
      const ticks = countRun(text, i);
      const close = text.indexOf("`".repeat(ticks), i + ticks);
      // Unterminated, so the rest may yet become code and nothing from the opening tick is settled.
      if (close < 0) return { out: out + text.slice(i), settled: out.length };
      out += text.slice(i, close + ticks);
      i = close + ticks;
      continue;
    }
    if (char === "[") {
      const found = readLink(text, i);
      if (found.kind === "pending") return { out: out + text.slice(i), settled: out.length };
      const link = found.kind === "link" ? slackLink(found) : undefined;
      if (found.kind === "link" && link) {
        out += link;
        i = found.end;
        continue;
      }
    }
    out += char;
    i += 1;
  }
  return { out, settled: out.length };
}

/**
 * b's reply as Slack has to receive it: `[text](url)` becomes `<url|text>`, `[](url)` becomes `<url>`,
 * and code, existing links, mentions, channel references and plain prose come back unchanged.
 */
export function slackLinks(text: string): string {
  return text.includes("[") ? convert(text).out : text;
}

/**
 * The settled beginning of a reply that is still arriving, for a streamed message: cutting before an
 * unterminated code span or a half-written link keeps the text already sent a prefix of the final
 * conversion, so the next piece can be appended instead of rewriting the message.
 */
export function stableSlackText(text: string): string {
  if (!text.includes("[") && !text.includes("`")) return text;
  const { out, settled } = convert(text);
  return out.slice(0, settled);
}
