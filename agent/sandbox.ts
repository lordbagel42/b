import { agentBrowserRevalidationKey, installAgentBrowser, type EveSandboxSession } from "@eve/agent-browser/sandbox";
import { defineSandbox } from "eve/sandbox";
import { DaytonaSandbox } from "./lib/workers/daytona-sandbox.js";

// Where a session's bash, file tools, browser tools, and `code` runs go: a Daytona sandbox per session.
// The build installs agent-browser and Chromium into the template snapshot, so the browser tools work
// immediately instead of installing Chromium on each session's first call; its key is in the template
// name, so a new agent-browser rebuilds the snapshot instead of serving an older Chromium.
export const environment = DaytonaSandbox.environment({
  prepare: (sandbox) => installAgentBrowser(sandbox as EveSandboxSession).then(() => undefined),
  prepareKey: agentBrowserRevalidationKey(),
});

export default defineSandbox(() => environment.open());
