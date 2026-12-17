// Human one-line titles for a turn's steps, on the reply's own step list (lib/cards/steps-card.ts) and on a
// worker's progress card (channels/workers.ts). eve's own labels say what a call did in command form
// ("Run df -h"); the card reads better in the present continuous ("Running a command on a Satellite:
// df -h"), so known tools get a phrase here and anything else keeps eve's label.
//
// The detail after the colon comes from the call's own input first: eve's label for a tool is often
// just its description, which left rows reading "Running a command on a Satellite" with no hint of
// which command. Both lists ask this function, so they say the same thing.

/** One line, whitespace flattened, cut with an ellipsis when it runs past `max` characters. */
export function clip(text: string, max: number): string {
  const flat = text.trim().replace(/\s+/g, " ");
  if (flat.length <= max) return flat;
  return `${flat.slice(0, Math.max(0, max - 1)).trimEnd()}${max > 0 ? "…" : ""}`;
}

const PHRASES: Record<string, string> = {
  slack_read: "Reading conversation history",
  slack_channel_history: "Reading conversation history",
  slack_thread_replies: "Reading a thread",
  slack_channels: "Looking up channels",
  slack_profile: "Looking up someone's profile",
  slack_user_names: "Looking up names",
  slack_link: "Building a link",
  show_card: "Posting a card",
  send_message: "Sending a message",
  post_file: "Posting a file",
  workers: "Starting a background job",
  code: "Writing code",
  think: "Thinking it through",
  web: "Searching the web",
  web_search: "Searching the web",
  web_fetch: "Reading a page",
  atlas: "Checking what you have",
  ability: "Checking saved abilities",
  memory__search_notes: "Searching b's notes",
  memory__search_conversations: "Searching past conversations",
  memory__read: "Reading b's notes",
  memory__write: "Updating b's notes",
  memory__edit: "Updating b's notes",
  on_satellite: "Starting a job on a Satellite",
  satellite_exec: "Running a command on a Satellite",
  satellite_job: "Running a command on a Satellite",
  satellite_fetch: "Reaching a device from a Satellite",
  satellite_activity: "Reading a Satellite's command log",
  routine_history: "Checking routines",
  schedule__routines: "Checking routines",
  start_call: "Making a phone call",
  get_call: "Checking a phone call",
  hang_up_call: "Hanging up a phone call",
  semoji: "Picking an emoji",
  publish_page: "Publishing a page",
  report_issue: "Filing a report",
  my_reports: "Checking b's reports",
  board: "Updating the task board",
  dream: "Reading back old conversations",
};

// A leading verb in eve's label repeats what the phrase already says, so it comes off before the
// rest is appended as detail. One only: "Run something about reading" keeps its second verb.
const LEADING_VERB = /^(?:run|read|fetch|search|look up|sending|posting)\s+/i;

// The one argument that names a call's work, most specific first: the command it ran, the URL it
// fetched, the brief it was given. A key that isn't there is skipped.
const DETAIL_KEYS = [
  "command",
  "cmd",
  "script",
  "query",
  "q",
  "url",
  "path",
  "pattern",
  "title",
  "task",
  "instruction",
  "question",
  "prompt",
  "text",
  "subject",
  "to",
  "repo",
  "branch",
  "satellite",
];

// A step list is shown where the reply was posted, which can be a shared channel, so a call whose
// argument looks like it carries a credential keeps the plain phrase rather than the argument.
const SECRET = /\b(?:token|secret|password|passwd|api[_-]?key|authorization|bearer|cookie|credential)\b/i;

/** The argument that names a call's work, one clipped line, or "" when there isn't a safe one. */
export function detailFor(input: unknown): string {
  if (typeof input === "string") return safe(input);
  if (!input || typeof input !== "object" || Array.isArray(input)) return "";
  const record = input as Record<string, unknown>;
  for (const key of DETAIL_KEYS) {
    const value = record[key];
    if (typeof value !== "string") continue;
    const detail = safe(value);
    if (detail) return detail;
  }
  return "";
}

function safe(text: string): string {
  const detail = clip(text, 200);
  return SECRET.test(detail) ? "" : detail;
}

// Only private worker timelines show shell arguments. Never fall back to an unfiltered Eve label.
export function workerTitle(call: Parameters<typeof titleFor>[0]): string {
  if (call.name !== "bash") return titleFor(call);
  const command = (call.input as { command?: unknown } | null)?.command;
  if (typeof command !== "string" || !command.trim()) return "Bash";
  const [first, rest] = command.trim().split(/[\r\n]/, 2);
  const sensitive = /(?:^|[\s;|&])\w+=|:\/\/\S+@|--user\b|gh[pousr]_|github_pat_|xox[baprs]-|\bsk-|PRIVATE KEY/i;
  if (SECRET.test(first) || sensitive.test(first) || /\s-[uHp]\b/.test(first)) return "Bash";
  return clip(`$ ${first}${rest === undefined ? "" : " …"}`, 80);
}

/** The step's title: a phrase for known tools, eve's label otherwise, clipped to one short line. */
export function titleFor(call: { name: string; label?: string; kind?: string; input?: unknown }): string {
  const label = typeof call.label === "string" ? call.label.trim().replace(/\s+/g, " ") : "";
  const phrase = PHRASES[call.name];
  if (!phrase) {
    if (call.kind === "agent") return "Starting a helper";
    return clip(label || call.name.replace(/_/g, " "), 80);
  }
  // What the call is doing beats what the tool is called: the command, the URL, the brief.
  const detail = detailFor(call.input) || label.replace(LEADING_VERB, "").trim();
  if (!detail || detail.toLowerCase() === phrase.toLowerCase()) return phrase;
  return clip(`${phrase}: ${detail}`, 80);
}
