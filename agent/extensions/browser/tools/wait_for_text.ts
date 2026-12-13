import { wait_for_text as tool } from "@eve/agent-browser/tools";
import { defineTool } from "eve/tools";

export default defineTool({ ...tool, deferred: true });
