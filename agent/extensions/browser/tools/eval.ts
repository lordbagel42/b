import * as browser from "@eve/agent-browser/tools";
import { defineTool } from "eve/tools";

// `eval` is reserved in strict mode, so it can't be a named import.
export default defineTool({ ...browser.eval, deferred: true });
