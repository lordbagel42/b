// Derive only fixed activity names and numeric evidence from scripts and logs.
import { machineName } from "./satellite-name.js";

const commands =
  /^(?:npm|pnpm|yarn|bun|make|cargo|go|git|docker|systemctl|journalctl|pytest|python3?|node|tsc|curl|wget|ls|cat|head|tail|rg|grep|find|df|du|ps|uptime|uname|bash|sh|apt|apt-get|pip|uv|tar|cp|mv|mkdir|chmod|rm|echo|printf|pwd|stat|wc|sed|awk|jq|env|cd)$/;
const actions =
  /^(?:build|install|run|test|lint|check|typecheck|start|stop|restart|status|logs|ps|pull|fetch|diff|log|clone|checkout|update|version|compose)$/;

export function commandName(command: unknown) {
  if (typeof command !== "string") return "Shell command";
  // Skip setup, but don't try to interpret arbitrary shell syntax or print arguments.
  const lines = command.split(/&&|[;\n]/).map((line) => line.trim());
  const work = lines.find((line) => line && !/^(?:#|cd\s|set\s+-|export\s)/.test(line)) ?? lines[0];
  const [program, action, target] = work.replace(/^sudo\s+/, "").split(/\s+/, 3);
  if (!commands.test(program)) return "Shell command";
  if (!actions.test(action)) return program;
  return action === "run" && actions.test(target) ? `${program} run ${target}` : `${program} ${action}`;
}

export function jobActivity(input: unknown) {
  const { satellite, command } = (input ?? {}) as { satellite?: unknown; command?: unknown };
  return `${machineName(typeof satellite === "string" ? satellite : undefined)} · ${commandName(command)}`;
}

export function activityName(tool: string, input: unknown) {
  const command = (input as { command?: unknown } | undefined)?.command;
  if (tool === "run_job") return `Background job: ${commandName(command)}`;
  if (command || tool === "bash") return commandName(command);
  switch (tool) {
    case "read":
    case "read_file":
      return "Read file";
    case "write":
    case "write_file":
      return "Write file";
    case "edit":
    case "edit_file":
    case "apply_patch":
      return "Edit file";
    case "glob":
    case "grep":
      return "Search files";
    case "code":
      return "Run code";
    default:
      return "Tool call";
  }
}

export function activityResult(outcome: string, raw: unknown, error?: unknown) {
  const output = (raw ?? {}) as Record<string, unknown>;
  const code =
    typeof output.exitCode === "number" &&
    Number.isInteger(output.exitCode) &&
    output.exitCode >= -2147483648 &&
    output.exitCode <= 2147483647
      ? output.exitCode
      : null;
  const reason =
    outcome === "cancelled"
      ? "Cancelled"
      : output.timedOut
        ? "Timed out"
        : code !== null && code !== 0
          ? `Exit ${code}`
          : outcome !== "completed" || error || output.error || output.ok === false || output.success === false
            ? "Tool failed"
            : code === null && output.exitCode !== undefined
              ? "No exit code"
              : null;
  const evidence = [reason ?? (code === 0 ? "Exit 0" : "Done")];
  const stdout = typeof output.stdout === "string" ? output.stdout : "";
  const tests = stdout.matchAll(/^(?:# (pass|fail) (\d{1,7})|(\d{1,7}) (passed|failed|skipped))\b/gm);
  for (const [, kind, count, total, label] of tests) {
    evidence.push(`${count ?? total} ${label ?? (kind === "pass" ? "passed" : "failed")}`);
    if (evidence.length === 4) break;
  }
  if (evidence.length === 1) {
    for (const stream of ["stdout", "stderr"]) {
      const bytes = output[`${stream}Bytes`];
      const text = output[stream];
      if (typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes > 0) evidence.push(`${bytes} B ${stream}`);
      else if (typeof text === "string" && text) {
        const count = text.trimEnd().split("\n").length;
        evidence.push(`${count} ${stream} line${count === 1 ? "" : "s"}`);
      }
    }
  }
  // Workers use the complete line. Native Satellite rows supply their own status and exit code.
  const details = reason && !reason.startsWith("Exit ") ? evidence : evidence.slice(1);
  return { failed: reason !== null, output: evidence.join(" · "), details: details.join(" · ") || null, exit_code: code };
}
