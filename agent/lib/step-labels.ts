// Human one-line titles for a turn's steps on the Slack steps card (lib/steps-card.ts).
// eve's own labels say what a call did in command form ("Run df -h"); the card reads better in the
// present continuous ("Running a command on a Satellite: df -h"), so known tools get a phrase here
// and anything else keeps eve's label.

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
  memory__search_conversations: "Searching b's notes",
  memory__read: "Updating b's notes",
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
  get_call: "Making a phone call",
  hang_up_call: "Making a phone call",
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

/** The step's title: a phrase for known tools, eve's label otherwise, clipped to one short line. */
export function titleFor(call: { name: string; label?: string; kind?: string }): string {
  const label = typeof call.label === "string" ? call.label.trim().replace(/\s+/g, " ") : "";
  const phrase = PHRASES[call.name];
  if (!phrase) {
    if (call.kind === "agent") return "Starting a helper";
    return clip(label || call.name.replace(/_/g, " "), 80);
  }
  const detail = label.replace(LEADING_VERB, "").trim();
  if (!detail || detail.toLowerCase() === phrase.toLowerCase()) return phrase;
  return clip(`${phrase}: ${detail}`, 80);
}
