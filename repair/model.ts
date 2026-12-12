import { digest } from "./pilot.js";

const tasks = {
  triage:
    'Choose the synthetic reproduction matching the expected behavior. Return only JSON {"case":"report-note"} for invalid note diagnostics, {"case":"note-trim"} for presentation length, or {} to escalate.',
  code: 'Return only JSON {"path":string,"replacement":string} replacing the given line. Preserve style. For diagnostics insert parsed.error.issues[0]?.path[0] === "note" ? "note must be a string of at most 2000 characters" : before the status error expression. For trimming adjust only the constant. No other edits.',
  review:
    'Check this one-line replacement against expected behavior and the control, including off-by-one errors. Return only JSON {"safe":true} or {"safe":false}.',
};
export type Usage = { task: keyof typeof tasks; input?: number; output?: number; listUSD?: number };

export async function ask(task: keyof typeof tasks, data: unknown, usage: Usage, request = fetch) {
  const key = process.env.B_REPAIR_TOKEN_PASS_KEY;
  if (!key || key === process.env.AI_GATEWAY_API_KEY || digest(key) !== process.env.B_REPAIR_TOKEN_PASS_SHA256)
    throw Error("unconfigured Token Pass");
  const model = task === "code" ? "moonshotai/kimi-k3.1-pro" : "deepseek/deepseek-v4.1-flash";
  const content = JSON.stringify(data);
  if (Buffer.byteLength(content) > 1600) throw Error("input budget");
  const response = await request("https://ai-gateway.vercel.sh/v1/chat/completions", {
    method: "POST",
    signal: AbortSignal.timeout(45_000),
    redirect: "error",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({
      model,
      max_tokens: 1024,
      providerOptions: { gateway: { only: ["token-pass"] } },
      messages: [
        { role: "system", content: tasks[task] },
        { role: "user", content },
      ],
    }),
  });
  if (!response.ok) throw Error("Token Pass unavailable");
  const body = await response.json();
  const { prompt_tokens: input, completion_tokens: output } = body.usage;
  if (!Number.isInteger(input) || !Number.isInteger(output) || input < 1 || output < 1 || input > 2400 || output > 1024)
    throw Error("token budget");
  const listUSD = (task === "code" ? input * 2 + output * 10 : input * 0.15 + output * 0.6) / 1e6;
  Object.assign(usage, { input, output, listUSD });
  if (body.choices[0]?.finish_reason !== "stop") throw Error("incomplete generation");
  return JSON.parse(body.choices[0].message.content);
}
