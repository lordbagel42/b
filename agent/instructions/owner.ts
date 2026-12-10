import { defineDynamic, defineInstructions } from "eve/instructions";

// Who b's owner is, with their pronouns from Slack, on every turn: a guest's message never matches
// the owner's memory card, and b once guessed pronouns from a name. Cached for 6 hours.
let cached: { text: string; at: number } | null = null;

async function ownerLine() {
  if (cached && Date.now() - cached.at < 6 * 60 * 60 * 1000) return cached.text;
  const { ownerSlackId } = await import("../lib/owner.js");
  if (!ownerSlackId) return null;
  const { connectSlackAdapter } = await import("@vercel/connect/chat");
  const { botToken } = connectSlackAdapter("slack/b");
  const token = typeof botToken === "function" ? await botToken() : botToken;
  const res = await fetch(`https://slack.com/api/users.info?user=${ownerSlackId}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(3_000),
  });
  const data = (await res.json()) as { ok?: boolean; user?: { name?: string; profile?: { display_name?: string; real_name?: string; pronouns?: string } } };
  if (!data.ok) return cached?.text ?? null;
  const p = data.user?.profile ?? {};
  const name = p.display_name || p.real_name || data.user?.name || ownerSlackId;
  const text =
    `Your owner is ${name} (Slack ${ownerSlackId}). ` +
    (p.pronouns
      ? `Their pronouns are ${p.pronouns}: use them every time you refer to your owner, in every conversation, including to guests.`
      : "Their Slack profile lists no pronouns, so use their name or ask them, never a guess from the name.") +
    " Never ask anyone else about your owner's identity.";
  cached = { text, at: Date.now() };
  return text;
}

export default defineDynamic(async () => {
  const text = await ownerLine().catch(() => cached?.text ?? null);
  return text ? defineInstructions({ content: text }) : null;
});
