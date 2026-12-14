import { escapeMrkdwn, noticeMessage } from "./notice-card";
import { ownerSlackId } from "./owner";
import type { Routine } from "./routine-control";

const plain = (text: string) => ({ type: "plain_text", text });

export function routineCard(r: Routine) {
  const last = r.runs[0];
  const paused = r.state === "inactive";
  const zone = r.expression.timezone || "UTC";
  const local = (time: string) =>
    new Date(time).toLocaleString("en-US", {
      timeZone: zone,
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZoneName: "short",
    });
  const next = r.nextRunLocal ? local(r.nextRunLocal.split("[")[0]) : paused ? "Paused" : "None scheduled";
  const title = `${r.display} · ${paused ? "paused" : r.state}`;
  const summary = last ? `Execution: ${last.execution}   ·   Delivery: ${last.delivery}` : "No runs yet";
  const value = JSON.stringify({ display: r.name, revision: r.revision });
  const button = (action: string, label: string, confirm?: string) => ({
    type: "button",
    action_id: `routine_${action}`,
    text: plain(label),
    value,
    ...(confirm && { confirm: { title: plain(`${label}?`), text: plain(confirm), confirm: plain(label), deny: plain("Cancel") } }),
  });
  const elements = [];
  if (r.state !== "completed") {
    elements.push(paused ? button("resume", "Resume") : button("pause", "Pause"));
    if (last?.execution === "failed")
      elements.push(button("retry", "Retry run", "This repeats the task, including any actions that already succeeded."));
    else if (last?.execution !== "running" && last?.delivery !== "failed")
      elements.push(button("run", "Run now", "This performs the real task once without changing its schedule."));
    elements.push(button("test", "Preview"));
  }
  if (last?.execution === "completed" && last.delivery === "failed") {
    elements.push(button("retry", "Retry delivery", "Resend the saved result to its original chat without rerunning the task."));
  }
  elements.push(button("card", "Refresh"));
  const detail = [r.pauseReason, last?.error, last?.deliveryError].filter((s): s is string => !!s);
  const card = noticeMessage(
    {
      title: r.display,
      status: paused ? "paused" : r.state,
      body: escapeMrkdwn(`${r.when || zone}\nNext: ${next}`),
      details: [last?.startedAt ? `Last run: ${local(last.startedAt)}` : "", summary, ...new Set(detail)],
    },
    `${title} · Next: ${next} · ${summary}`,
  );
  // Buttons with confirm dialogs are Slack-only, so they ride beside the notice.
  return { ...card, blocks: [...card.blocks, { type: "actions", elements }] };
}

export async function sendRoutineCard(routine: Routine) {
  if (!ownerSlackId) throw Error("No Slack owner configured.");
  const { getToken } = await import("@vercel/connect");
  const token = await getToken("slack/b", { subject: { type: "app" } });
  const card = routineCard(routine);
  const response = await fetch("https://slack.com/api/chat.postMessage", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({ channel: ownerSlackId, ...card, mrkdwn: false }),
    signal: AbortSignal.timeout(5000),
  });
  const posted = await response.json();
  if (!response.ok || !posted.ok || !posted.channel?.startsWith("D") || !posted.ts)
    throw Error("Could not send routine controls to your Slack DM.");
  const { rememberPost } = await import("./slack-outbound.js");
  await rememberPost({ threadId: `slack:${posted.channel}:`, ts: posted.ts, text: card.text, source: "routine controls" });
}

// onInteraction has no authenticated schedule client. Start a normal owner turn for the tool.
export function routineClick(action: { actionId: string; value?: string | null; user: { id: string } }) {
  if (!ownerSlackId || action.user.id !== ownerSlackId || !/^routine_(pause|resume|run|retry|test|card)$/.test(action.actionId))
    return null;
  try {
    const { display, revision } = JSON.parse(action.value || "");
    if (
      typeof display !== "string" ||
      typeof revision !== "string" ||
      !/^[a-zA-Z0-9_.-]{1,256}$/.test(display) ||
      !/^[a-f0-9]{24}$/.test(revision)
    )
      return null;
    return `Call routine_history once with ${JSON.stringify({ display, revision, action: action.actionId.slice(8) })}. Report the result; do not retry or use other tools.`;
  } catch {
    return null;
  }
}
