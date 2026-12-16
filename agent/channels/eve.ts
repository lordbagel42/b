import { localDev, placeholderAuth, vercelOidc } from "eve/channels/auth";
import { eveChannel, type EveAuthFn } from "eve/channels/eve";

import { bearerMatches, delegateAuth } from "../lib/owner.js";

// `eve eval --url https://b.raygen.dev` with EVE_EVAL_AUTH_TOKEN set to B_EVAL_TOKEN: the eval acts as
// the owner so their abilities show up, may stub tools so nothing real runs, and can read agent info.
const evalRunner: EveAuthFn = async (request) =>
  bearerMatches(request, process.env.B_EVAL_TOKEN) ? { ...delegateAuth("eval"), allowToolStubs: true, allowAgentInfo: true } : null;

// b's own Vercel project OIDC token (eve TUI, the b MCP, scripts with `vercel env pull`) acts as the
// owner's coding agent, so the owner's tools and connections load. Holding that token already means
// holding every env var b has, credential key included, so this widens nothing. Other OIDC callers
// (other projects in the team) stay plain identities, as before.
// "service" is a token from another environment of this project; b's own deployment calling itself
// is "runtime" and stays as it is.
const fromVercel = vercelOidc();
const vercelProject: EveAuthFn = async (request) => {
  const auth = await fromVercel(request);
  if (!auth) return null;
  const ours = auth.attributes?.project_id === "prj_hryHLzSn6mRbsQVKPFrPHR51G0Fc" && auth.attributes?.owner_id === "team_sQqIIVtfELXBYG1ZY4aHqpDb";
  return auth.principalType === "service" && ours ? delegateAuth("mcp") : auth;
};

export default eveChannel({
  auth: [
    evalRunner,
    // Lets the eve TUI and your Vercel deployments reach the deployed agent.
    vercelProject,
    // Open on localhost for `eve dev` and the REPL; ignored in production.
    localDev(),
    // This placeholder will not allow browser requests in production.
    // Replace it with your app's auth provider, like Auth.js or Clerk,
    // or use none() for a public demo.
    placeholderAuth(),
  ],
});
