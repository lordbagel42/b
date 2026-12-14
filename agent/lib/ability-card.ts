import { control, inspect, SLUG } from "./abilities.js";
import { contextLine, escapeMrkdwn, markdownSection, noticeMessage } from "./notice-card.js";
import { ownerSlackId } from "./owner.js";

type Inspection = NonNullable<Awaited<ReturnType<typeof inspect>>>;
const plain = (text: string) => ({ type: "plain_text", text: text.slice(0, 2600), emoji: false });

// Keep procedure inputs, raw provider responses and proof out of notifications. The owner can
// request the full procedure in a DM. Button values identify snapshots, never executable calls.
export function abilityCard(view: Inspection, notice: string, expanded = false) {
  const { ability, revision, shortcuts, history } = view;
  const { slug } = ability;
  const button = (label: string, action: string, token?: string) => ({
    type: "button",
    text: plain(label),
    action_id: `ability_${action}`,
    value: JSON.stringify({ slug, revision, token }),
  });
  const state = ability.retired ? "Disabled" : "Active";
  const summary = `${ability.name} · ${state}`;
  const calls = ability.run.map((c) => `${c.server}__${c.tool}`).join(" → ");
  const blocks: unknown[] = noticeMessage({
    title: ability.name,
    status: state,
    body: escapeMrkdwn(`${notice}\n${ability.when}`),
  }).blocks;
  if (calls) blocks.push(markdownSection(escapeMrkdwn(`Saved steps: ${calls}`)));
  for (const p of shortcuts.slice(0, expanded ? 10 : 3)) {
    const correction = history.find((r) => r.kind === "correction" && r.detail.phrase === p.phrase);
    const undo = correction && !correction.undone_at && correction.detail.token === p.token && correction.detail.revision === revision;
    const accessory = ability.retired
      ? undefined
      : !p.disabled_why
        ? button("Turn off", "stop", p.token)
        : undo
          ? button("Undo correction", "undo", p.token)
          : undefined;
    const use = p.disabled_why ? `Off — ${p.disabled_why}` : `Instant · ${p.uses} ${p.uses === 1 ? "use" : "uses"}`;
    blocks.push(markdownSection(escapeMrkdwn(`“${p.phrase}” · ${use}`), accessory));
  }
  const recent = history.slice(0, expanded ? 10 : 3).map((r) => {
    const what = r.kind === "run" ? (r.ok ? "Ran successfully" : "Run failed") : r.kind;
    return [
      r.at.toISOString().slice(0, 16).replace("T", " ") + " UTC",
      what,
      r.undone_at && "undone",
      r.detail.phrase,
      r.detail.calls?.join(" → "),
      r.note,
    ]
      .filter(Boolean)
      .join(" · ")
      .slice(0, 250);
  });
  if (recent.length) blocks.push(markdownSection(`*Recent decisions*\n${escapeMrkdwn(recent.join("\n"))}`));
  if (expanded) blocks.push(contextLine(`To change the words, DM me “rename the ${slug} shortcut from … to …”.`));
  blocks.push({
    type: "actions",
    elements: [button(expanded ? "Refresh" : "Inspect", "inspect"), ...(!ability.retired ? [button("Disable ability", "disable")] : [])],
  });
  return { text: `${summary}. ${notice}`.slice(0, 500), blocks, mrkdwn: false, unfurl_links: false, unfurl_media: false };
}

/** Best effort: a notification failure must not cause the learner to save or penalize twice. */
export async function notifyAbility(slug: string, notice: string) {
  if (!ownerSlackId || !/^[UW][A-Z0-9]+$/.test(ownerSlackId)) return;
  try {
    const view = await inspect(slug);
    if (!view) return;
    const card = abilityCard(view, notice);
    const { getToken } = await import("@vercel/connect");
    const token = await getToken("slack/b", { subject: { type: "app" } });
    const response = await fetch("https://slack.com/api/chat.postMessage", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({ channel: ownerSlackId, ...card }),
      signal: AbortSignal.timeout(4000),
    });
    const posted = (await response.json()) as { ok?: boolean; channel?: string; ts?: string };
    if (!posted.ok || !posted.channel?.startsWith("D") || !posted.ts) throw new Error("No DM confirmation");
    const { rememberPost } = await import("./slack-outbound.js");
    await rememberPost({ threadId: `slack:${posted.channel}:`, ts: posted.ts, text: card.text, source: "an ability update" });
  } catch {
    console.warn("Could not deliver private ability update");
  }
}

export async function handleAbilityInteraction(
  action: { actionId: string; value?: string; user: { id: string }; messageTs?: string },
  slack: { channelId?: string | null; request(op: string, body: unknown): Promise<unknown> },
) {
  if (!ownerSlackId || action.user.id !== ownerSlackId || !slack.channelId?.startsWith("D") || !action.messageTs) return;
  if (!action.actionId.startsWith("ability_")) return;
  const edit = (body: object) => slack.request("chat.update", { channel: slack.channelId, ts: action.messageTs, ...body });
  try {
    const { slug, revision, token } = JSON.parse(action.value ?? "{}") as { slug: string; revision: string; token?: string };
    if (typeof slug !== "string" || !SLUG.test(slug)) return;
    const op = action.actionId.slice("ability_".length);
    if (op !== "inspect" && op !== "disable" && op !== "stop" && op !== "undo") return;
    const notice = op === "inspect" ? "Here’s what I saved." : await control(slug, revision, op, token);
    const view = await inspect(slug);
    await edit(view ? abilityCard(view, notice, true) : { text: "This ability is no longer available.", blocks: [] });
  } catch {
    await edit({ text: "I couldn't verify the current state. Ask me to inspect this ability again.", blocks: [] });
  }
}
