import { localDev, placeholderAuth, vercelOidc } from "eve/channels/auth";
import { eveChannel, type EveAuthFn } from "eve/channels/eve";

import { bearerMatches, delegateAuth } from "../lib/owner";

// `eve eval --url https://b.raygen.dev` with EVE_EVAL_AUTH_TOKEN set to B_EVAL_TOKEN: the eval acts as
// the owner so their abilities show up, may stub tools so nothing real runs, and can read agent info.
const evalRunner: EveAuthFn = async (request) =>
  bearerMatches(request, process.env.B_EVAL_TOKEN) ? { ...delegateAuth("eval"), allowToolStubs: true, allowAgentInfo: true } : null;

export default eveChannel({
  auth: [
    evalRunner,
    // Lets the eve TUI and your Vercel deployments reach the deployed agent.
    vercelOidc(),
    // Open on localhost for `eve dev` and the REPL; ignored in production.
    localDev(),
    // This placeholder will not allow browser requests in production.
    // Replace it with your app's auth provider, like Auth.js or Clerk,
    // or use none() for a public demo.
    placeholderAuth(),
  ],
});
