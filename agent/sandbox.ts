import { installAgentBrowser } from "@eve/agent-browser/sandbox";
import { DefaultSandbox, defineSandbox } from "eve/sandbox";

// The build installs agent-browser and Chromium into the sandbox snapshot, so the browser tools
// work immediately instead of installing Chromium on each session's first call.
export const environment = DefaultSandbox.environment({
  prepare: async (sandbox) => {
    await installAgentBrowser(sandbox);
  },
});

export default defineSandbox(() => environment.open());
