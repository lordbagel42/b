// Point the ElevenLabs phone agent at one of the voices in agent/lib/phone-voice.ts.
//
//   pnpm voice                 # apply the default (jarvis)
//   pnpm voice george          # apply a named preset
//   pnpm voice --list          # show the presets
//   pnpm voice --dry-run       # print the request without sending it
//
// Needs ELEVENLABS_API_KEY. The voice is the only thing this touches; the agent's prompt, tools
// and Custom LLM URL stay as they are.

import { DEFAULT_PHONE_VOICE, PHONE_AGENT_ID, PHONE_VOICES, applyPhoneVoice } from "../lib/phone-voice.js";
import type { PhoneVoiceName } from "../lib/phone-voice.js";

const args = process.argv.slice(2);

/** Removes `--name` (and its value, when it takes one) from args; returns true, the value, or undefined. */
function flag(name: string, takesValue = false): true | string | undefined {
  const index = args.indexOf(`--${name}`);
  if (index === -1) return undefined;
  if (!takesValue) {
    args.splice(index, 1);
    return true;
  }
  const value = args[index + 1];
  args.splice(index, value === undefined ? 1 : 2);
  return value ?? true;
}

const dryRun = flag("dry-run") === true;
const list = flag("list") === true;
const agentFlag = flag("agent", true);
const agentId = typeof agentFlag === "string" ? agentFlag : PHONE_AGENT_ID;
const requested = (args[0] ?? DEFAULT_PHONE_VOICE) as PhoneVoiceName;

if (list || !(requested in PHONE_VOICES)) {
  if (!list) console.error(`unknown voice "${requested}"\n`);
  console.log(`agent ${agentId}`);
  for (const [name, voice] of Object.entries(PHONE_VOICES)) {
    const marker = name === DEFAULT_PHONE_VOICE ? "*" : " ";
    console.log(`${marker} ${name.padEnd(8)} ${voice.name.padEnd(38)} ${voice.note}`);
  }
  process.exit(list ? 0 : 1);
}

try {
  const result = await applyPhoneVoice(requested, { agentId, dryRun });
  if (result.dryRun) {
    console.log(`${result.agentId} would be sent:\n${JSON.stringify(result.body, null, 2)}`);
  } else {
    const { voice } = result;
    console.log(
      `${result.agentId} now speaks with ${voice.name ?? voice.voiceId} (${voice.voiceId}, ${voice.modelId}, stability ${voice.stability})`,
    );
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
