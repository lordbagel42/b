// Slack only renders a mention when it carries a real user id: `<@U0ABC123>`. b's own context shows
// mentions in that exact raw shape, so the model now and then writes one around a name instead of an
// id ("<hna>", "<@hna>"), and Slack then shows the angle brackets to everyone as if b had posted
// broken markup. resolveMentions() puts the id back when b knows the name, and drops the brackets
// when it doesn't, so a reply never carries something that only looks like a mention.

/** The user id a display name, handle or real name belongs to, or undefined when b has never seen it. */
export type NameLookup = (name: string) => string | undefined;

// A name where Slack wants an id: letters, digits, dot, dash and underscore only, so `<https://x>`,
// `<@U0ABC123|label>`, `<#C0ABC123>` and `<!here>` never match. The optional `@` is the shape the
// model writes when it is already aiming at a mention.
const NAME_TOKEN = /<(@?)([A-Za-z0-9._-]{1,80})>/g;

// Slack's user ids, which is what a mention has to carry: one already written that way stays.
const USER_ID = /^[UW][A-Z0-9]{6,}$/;

// Fenced blocks and inline code, left out of every rewrite: `<div>`, `<T>` and `<p>` in a reply are
// code, not mentions.
const CODE = /(```[\s\S]*?```|`[^`\n]*`)/g;

function rewriteProse(prose: string, lookup: NameLookup): string {
  return prose.replace(NAME_TOKEN, (whole: string, at: string, name: string) => {
    if (USER_ID.test(name)) return whole;
    const id = lookup(name);
    if (id) return `<@${id}>`;
    // Not a user b can point at, so it is not a mention either: keep the name, lose the brackets.
    return `@${name}`;
  });
}

/** Rewrites a name-shaped mention into the id Slack needs, and leaves code and real controls alone. */
export function resolveMentions(text: string, lookup: NameLookup): string {
  if (!text.includes("<")) return text;
  let out = "";
  let last = 0;
  for (const match of text.matchAll(CODE)) {
    const start = match.index ?? 0;
    out += rewriteProse(text.slice(last, start), lookup) + match[0];
    last = start + match[0].length;
  }
  return out + rewriteProse(text.slice(last), lookup);
}
