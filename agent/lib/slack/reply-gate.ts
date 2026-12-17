// Decides whether b should answer an unmentioned message in a Slack thread it already serves.
// Off unless B_REPLY_GATE=1 and HACKCLUB_AI_API_KEY is set, so b keeps answering every message by
// default. All model access goes through ai.hackclub.com (owner request, 2026-12-11), which proxies
// TypeSafe's System One API for the Jev decision model. The gate asks Jev one choice question:
// who is this message for? https://docs.typesafe.ai/api/system-one
//
// The gate fails open: a timeout, HTTP error, or missing answer sends, because a missed reply to
// the owner costs more than one extra reply in a busy thread.

export type ThreadLine = { who: string; text: string };
export type GateInput = { sender: string; text: string; context: ThreadLine[] };
export type GateDecision = { action: "send" | "skip"; reason: string; pB?: number; model?: string };

const ENDPOINT = "https://ai.hackclub.com/proxy/v1/jev/systemone";
const TIMEOUT_MS = 2_500;
// How many earlier thread messages the model sees, and how much of each.
export const CONTEXT_LINES = 8;
const LINE_CHARS = 300;

export function replyGateEnabled(): boolean {
  return process.env.B_REPLY_GATE === "1" && Boolean(process.env.HACKCLUB_AI_API_KEY);
}

function threshold(): number {
  const n = Number(process.env.B_REPLY_GATE_THRESHOLD);
  // 0.5 scores best on evals/reply-gate with the current criteria (52/53); higher cutoffs start skipping owner instructions.
  return Number.isFinite(n) && n > 0 && n < 1 ? n : 0.5;
}

const clip = (text: string) => (text.length > LINE_CHARS ? `${text.slice(0, LINE_CHARS)}…` : text);

const ADDRESSEE = {
  type: "choice",
  instructions:
    "b is an AI assistant in a busy group Slack thread with several people. b should only speak when a message actually wants a response from b. Who is the new message meant for? Coming right after b spoke does not by itself make a message meant for b.",
  criteria: {
    b: "b. The message says b's name to address it, asks b a question, gives b an instruction, or quotes b's words and asks b about them or disputes them. It expects b to answer or act. When the sender is in the middle of directing b's work, such as asking for something and reacting to what b just made, a next step like \"try another\", \"lets keep going\", or \"do X next\" is an instruction to b even without b's name.",
    someone_else: "Another person. It names, answers, or advises someone other than b, or continues a side conversation between people, even when the topic is b.",
    nobody: "Nobody in particular. A reaction, laugh, emoji, short acknowledgement, joke, opinion, or remark to the room that expects no answer from b, including remarks about b in the third person and comments on what b said that ask b nothing. Thanks or praise that close an exchange, such as \"thanks b, very cool\", need no reply even when they say b's name.",
  },
} as const;

type SystemOneResponse = {
  model?: string;
  answers?: { addressee?: { choice?: string; probabilities?: Record<string, number> } };
};

export async function decideReply(input: GateInput, fetchImpl: typeof fetch = fetch): Promise<GateDecision> {
  const state = {
    thread_so_far: input.context.slice(-CONTEXT_LINES).map((l) => `${l.who}: ${clip(l.text)}`),
    new_message: { from: input.sender, text: clip(input.text) },
  };
  try {
    const response = await fetchImpl(ENDPOINT, {
      method: "POST",
      headers: { authorization: `Bearer ${process.env.HACKCLUB_AI_API_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ model: process.env.B_REPLY_GATE_MODEL || "jev-latest", state, questions: { addressee: ADDRESSEE } }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) return { action: "send", reason: `gate failed open: HTTP ${response.status}` };
    const data = (await response.json()) as SystemOneResponse;
    const answer = data.answers?.addressee;
    const pB = answer?.probabilities?.b;
    if (typeof pB !== "number") return { action: "send", reason: "gate failed open: no answer" };
    const action = pB >= threshold() ? "send" : "skip";
    return { action, reason: `${answer?.choice ?? "?"} (p_b=${pB.toFixed(2)}, ${data.model ?? "jev"})`, pB, model: data.model };
  } catch (error) {
    return { action: "send", reason: `gate failed open: ${(error as Error).name}` };
  }
}
