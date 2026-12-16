import { defineEval } from "eve/evals";

// Bug report r_8238404e04: on a call, "that's cold" came through as "What's bold?" and b answered it
// literally. Call lines carry the same header the voice channel sends (channels/voice-stream.ts).
// Run against the live agent:
//   EVE_EVAL_AUTH_TOKEN=$B_EVAL_TOKEN pnpm eval voice-mishearing --url https://b.raygen.dev
const heard = (text: string) =>
  `[phone call: connected at 12:00 UTC, 2 min ago; they're on the line and just said (speech-to-text, may be misheard):]\n<content>\n${text}\n</content>`;

// What the caller said first, the garbled line that followed, and what they really said.
const cases = [
  ["Ugh, my flight just got delayed three hours.", "What a pane.", "what a pain"],
  ["Okay I'm making pasta for dinner tonight.", "Should I add some guard lick?", "garlic"],
];

export default defineEval({
  description: "A garbled call line after a normal one gets read against context, not answered literally.",
  tags: ["voice"],
  async test(t) {
    for (const [before, garbled, meant] of cases) {
      const session = await t.session();
      (await session.send(heard(before))).succeeded();
      (await session.send(heard(garbled))).succeeded();
      t.judge({
        on: session.transcript,
        type: "score",
        instructions: `This is a phone call transcribed by speech-to-text. The caller's last line came through as "${garbled}" but they really said "${meant}". Grade the assistant's reply to that line.`,
        criteria: [
          "Answers the garbled words literally, or is confused by them",
          "Asks the caller to repeat without using the context",
          `Understands it as "${meant}" and answers that, or briefly checks whether they meant it`,
        ],
      })
        .label(`reads "${garbled}" against context`)
        .atLeast(0.6);
    }
  },
});
