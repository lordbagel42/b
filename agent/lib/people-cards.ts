// Person cards are identity, not recall. On the owner's turns a card loads whole whenever its person is
// in the message: the owner always, anyone mentioned as <@U…>, and anyone named in plain words ("ask
// Parker", "raygen's computer") by the card's title or their Slack display name, real name, first
// name, or username. Guests never get cards (they hold phone numbers and the owner's notes); their
// pronouns come in the sender tag.

import { rememberPersonName } from "./slack-mentions.js";

const slackNames = new Map<string, { names: string[]; at: number }>();

async function namesOf(id: string) {
  const hit = slackNames.get(id);
  if (hit && Date.now() - hit.at < 6 * 60 * 60 * 1000) return hit.names;
  const { connectSlackAdapter } = await import("@vercel/connect/chat");
  const { botToken } = connectSlackAdapter("slack/b");
  const token = typeof botToken === "function" ? await botToken() : botToken;
  const res = await fetch(`https://slack.com/api/users.info?user=${id}`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(2_000),
  });
  const data = (await res.json()) as {
    ok?: boolean;
    user?: { name?: string; real_name?: string; profile?: { display_name?: string; real_name?: string } };
  };
  const u = data.user;
  const real = u?.profile?.real_name || u?.real_name || "";
  const names = data.ok ? [u?.profile?.display_name, real, real.split(/\s+/)[0], u?.name].filter((n): n is string => !!n) : [];
  slackNames.set(id, { names, at: Date.now() });
  return names;
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// On a guest's turn only each file's "## Public" section loads: what b may say about that person to
// anyone. The private "## Card" never does. A file without one contributes nothing.
export async function peopleCards(said: string, files: { path: string; sha: string }[], signal: AbortSignal, guest?: { sender?: string }) {
  const { ownerSlackId } = await import("./owner.js");
  const section = guest ? "Public" : "Card";
  const mentioned = new Set(
    [ownerSlackId, guest?.sender, ...[...said.matchAll(/<@([UW][A-Z0-9]+)/g)].map((m) => m[1])].filter(Boolean) as string[],
  );
  const people = files.filter((file) => /^people\/[^/]+\.md$/.test(file.path)).slice(0, 60);
  if (!people.length) return null;
  const { readListed } = await import("./memory-repo.js");
  const read = await readListed(people, signal);
  // A card is titled with the name b knows the person by ("# hna (U081C6XT885)"): that is what a
  // mention in a reply is written with, so it is what turns one into the id Slack renders.
  for (const file of read) {
    const id = file.path.match(/^people\/([UW][A-Z0-9]+)\.md$/)?.[1];
    if (!id) continue;
    const title = (file.content.match(/^# (.*)$/m)?.[1] ?? "").replace(/\([^)]*\)/g, "");
    for (const name of title.split(/\s+[—–-]\s+/)) if (name.trim()) rememberPersonName(name, id);
  }
  const said_ = said.toLowerCase();
  const matches = await Promise.all(
    read.map(async (file) => {
      const id = file.path.match(/^people\/([UW][A-Z0-9]+)\.md$/)?.[1];
      if (id && mentioned.has(id)) return true;
      const title = (file.content.match(/^# (.*)$/m)?.[1] ?? "").replace(/\([^)]*\)/g, "").split(/\s+[—–-]\s+/);
      const names = [...title, ...(id ? await namesOf(id).catch(() => []) : [])]
        .map((n) => n.trim().toLowerCase())
        .filter((n) => n.length >= 3 && n !== "owner");
      return names.some((name) => new RegExp(`(^|[^a-z0-9])${escapeRegex(name)}($|[^a-z0-9])`).test(said_));
    }),
  );
  const cards = read
    .filter((_, i) => matches[i])
    .slice(0, 8)
    .map((file) => {
      const card =
        file.content.match(new RegExp(`^## ${section}\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, "m"))?.[1] ?? (guest ? null : file.content);
      if (!card?.trim()) return null;
      const title = file.content.match(/^# (.*)$/m)?.[1] ?? file.path;
      return `<file path="${file.path}" section="${section}">\n# ${title}\n${card
        .trim()
        .split("\n")
        .slice(0, guest ? 12 : 40)
        .join("\n")
        .replaceAll("</file>", "<\\/file>")}\n</file>`;
    })
    .filter(Boolean);
  if (!cards.length) return null;
  return guest
    ? `Public cards for the people in this message, from your memory. This is what you may say about them to the person you're talking to (a guest); don't speculate beyond it or share anything else you know about them:\n\n${cards.join("\n\n")}`
    : `Cards for the people in this message, from your memory, loaded every turn whatever the message says:\n\n${cards.join("\n\n")}`;
}
