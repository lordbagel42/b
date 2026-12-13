import { agentBrowserRevalidationKey, installAgentBrowser, type EveSandboxSession } from "@eve/agent-browser/sandbox";
import { DefaultSandbox, defineSandbox, type RuntimeSandboxSession } from "eve/sandbox";
import { DaytonaSandbox } from "./lib/daytona-sandbox.js";

// Where a session's bash, file tools, browser tools, and `code` runs go: Vercel Sandbox unless
// B_SANDBOX_PROVIDER=daytona, which moves them to Daytona. eve records the provider it prepared the
// template with, so that variable belongs on the build as well as on the deployment; unset is Vercel.
const onDaytona = process.env.B_SANDBOX_PROVIDER?.trim().toLowerCase() === "daytona";

// The build installs agent-browser and Chromium into the sandbox template, so the browser tools work
// immediately instead of installing Chromium on each session's first call.
const prepare = async (sandbox: EveSandboxSession) => {
  await installAgentBrowser(sandbox);
};

const vercel = DefaultSandbox.environment({ prepare });
// The same hook for both, and its key in the template name so a new agent-browser rebuilds the
// Daytona snapshot instead of serving one with an older Chromium in it.
const daytona = DaytonaSandbox.environment({ prepare, prepareKey: agentBrowserRevalidationKey() });

export const environment = onDaytona ? daytona : vercel;

// Both environments open a session eve drives the same way; only the machine underneath differs.
export default defineSandbox(async () => (onDaytona ? await daytona.open() : await vercel.open()) as RuntimeSandboxSession);
