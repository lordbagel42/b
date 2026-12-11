import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import {
  BoardAccessError,
  STATUSES,
  addTask,
  findTask,
  listTasks,
  updateTask,
  type BoardStatus,
} from "../lib/board.js";
import { isOwner } from "../lib/owner.js";

// The board the NEXT UP panel on inspiron's screen shows. Anything b promises — to its owner, to
// itself, or later to a subagent — belongs here rather than in a list in someone's head.
const board = defineTool({
  description:
    "b's task board, the `work` channel on the team's Vercel Board: the list behind the NEXT UP panel on the TUI, and the thing subagents will read and write. " +
    'action "list" shows open tasks (pass status to see next, doing, blocked, or done). "add" creates one, ' +
    '"update" patches one, "done" closes one. Put real promises here: work you said you would do, and anything ' +
    "your owner asked for that isn't finished yet.",
  // All required: DeepSeek drops optional arguments. Empty string / 0 means "not given".
  inputSchema: z.object({
    action: z.enum(["list", "add", "update", "done"]).describe("What to do with the board."),
    id: z.string().describe('Task id for update and done, as list returned it. "" when adding or listing.'),
    title: z.string().describe('The task, short and concrete. "" to leave it unchanged.'),
    detail: z.string().describe('Useful detail or next step. "" for none.'),
    status: z.enum([...STATUSES, ""]).describe('Move the task to this status. "" to leave it unchanged.'),
    priority: z.number().int().min(0).max(5).describe("1 is most important, 5 least. 0 keeps the current value (default 3)."),
  }),
  availableInSubagents: false,
  label: { start: ({ action }) => `Board: ${action}` },
  async execute(input) {
    try {
      return await run(input);
    } catch (error) {
      if (error instanceof BoardAccessError) return { error: error.message };
      throw error;
    }
  },
});

type Input = {
  action: "list" | "add" | "update" | "done";
  id: string;
  title: string;
  detail: string;
  status: BoardStatus | "";
  priority: number;
};

async function run({ action, id, title, detail, status, priority }: Input) {
  if (action === "list") {
    const tasks = await listTasks({ status: status === "" ? "open" : status, limit: 50 });
    return { tasks };
  }
  if (action === "add") {
    if (!title.trim()) return { error: "A task needs a title." };
    const task = await addTask({ title, detail, priority: priority || 3 });
    return { added: task };
  }
  if (!id.trim()) return { error: `Which task? Pass its id for ${action}.` };
  if (action === "done") {
    const task = await updateTask(id.trim(), { status: "done" });
    return task ? { closed: task } : { error: `No task ${id}.` };
  }
  const patch: { title?: string; detail?: string; status?: BoardStatus; priority?: number } = {};
  if (title.trim()) patch.title = title;
  if (detail.trim()) patch.detail = detail;
  if (status !== "") patch.status = status;
  if (priority) patch.priority = priority;
  if (!Object.keys(patch).length) return { task: await findTask(id.trim()) };
  const task = await updateTask(id.trim(), patch);
  return task ? { updated: task } : { error: `No task ${id}.` };
}

export default defineDynamic((ctx) => (isOwner(ctx.session.auth.current) ? board : null));
