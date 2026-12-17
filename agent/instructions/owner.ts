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
  const data = (await res.json()) as {
    ok?: boolean;
    user?: { name?: string; profile?: { display_name?: string; real_name?: string; pronouns?: string } };
  };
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

// A thread can mix the owner's turns and guests' turns, and owner-only tools (calls, Slack reads, ...)
// exist only on the owner's. b once refused "call me" from its owner because guests' turns just before
// had no call tool, and eve__search, which finds only deferred and connection tools, didn't turn up
// start_call either. So every turn says whose tools these are.
const TOOLS = {
  owner:
    "This turn is from your owner, so all your owner-only tools are in your tool list right now (start_call and the other call tools, the Slack channel list, and the rest), even if a guest's turn earlier in this conversation didn't have them. " +
    "Check your tool list before saying you can't do something; eve__search only finds deferred and connection tools, never the tools already in your list.",
  guest:
    "This turn is from a guest, so your owner-only tools aren't in your tool list. You can still join and read public Slack channels for them (slack_join_channel, slack_read), just not private channels or DMs. `slack_link` works for guests too, so a channel or a message can still come out as a link. Your owner still has them on their own turns, so don't tell them a tool is missing because a guest's turn lacked it.",
};

export default defineDynamic(async (ctx) => {
  // Once per turn, a failed lookup included: eve runs this before every model call, and a Slack
  // outage would otherwise add its 3 s timeout to each one.
  const text = await ctx.memo(ctx.turn?.id ?? null, () => ownerLine().catch(() => cached?.text ?? null));
  const role = ctx.session.auth.current?.attributes.role;
  const tools = role === "owner" || role === "guest" ? TOOLS[role] : null;
  const content = [text, tools].filter(Boolean).join("\n\n");
  return content ? defineInstructions({ content }) : null;
});
