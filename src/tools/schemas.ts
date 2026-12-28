import { getMcpOpenAITools } from "../mcp.ts";
import type { AgentMode, OpenAiToolDefinition } from "../types.ts";

export const READ_ONLY_TOOLS: readonly string[] = [
  "get_tasks",
  "get_task",
  "get_worklog",
  "get_notes",
  "open_in_app",
  "get_repeating_tasks",
  "get_counters",
  "propose_actions",
];

type JsonSchema = Record<string, unknown>;

const tool = (
  name: string,
  description: string,
  properties: Record<string, JsonSchema> = {},
  required: string[] = [],
): OpenAiToolDefinition => ({
  type: "function",
  function: {
    name,
    description,
    parameters: { type: "object", properties, required },
  },
});

const S = (d?: string): JsonSchema =>
  d !== undefined ? { type: "string", description: d } : { type: "string" };
const N = (d?: string): JsonSchema =>
  d !== undefined ? { type: "number", description: d } : { type: "number" };
const B = (d?: string): JsonSchema =>
  d !== undefined ? { type: "boolean", description: d } : { type: "boolean" };
const A = (items: JsonSchema, d?: string): JsonSchema =>
  d !== undefined
    ? { type: "array", items, description: d }
    : { type: "array", items };
const O = (properties: Record<string, JsonSchema>, d?: string): JsonSchema =>
  d !== undefined
    ? { type: "object", properties, description: d }
    : { type: "object", properties };

const SINGLE_TASK_CREATE_PROPS: Record<string, JsonSchema> = {
  title: S("Task title"),
  notes: S("Initial task notes"),
  project_id: S("Project ID"),
  parent_id: S("Parent task ID"),
  tags: A(S(), "Tag names or IDs"),
  due_day: S(
    "YYYY-MM-DD (today or future; combine with planned_time for timed tasks)",
  ),
  planned_time: S(
    "HH:MM 24h (combine with due_day for today or future dates; no Unix ms needed)",
  ),
  deadline_day: S("Deadline YYYY-MM-DD (separate from planned due_day)"),
  deadline_time: S("Deadline HH:MM 24h"),
  priority: N("Task priority (1=Low, 2=Medium, 3=High)"),
  time_estimate: N("Duration ms (1800000=30m)"),
  subtasks: A(
    O({ title: S("Title"), notes: S("Notes"), time_estimate: N("ms") }),
    "Optional subtasks",
  ),
  adopt_task_ids: A(
    S(),
    "Existing task IDs in the same project to move under this new parent",
  ),
};

const SINGLE_TASK_UPDATE_PROPS: Record<string, JsonSchema> = {
  task_id: S("Task ID"),
  title: S("Title"),
  notes: S("Replace all notes"),
  append_notes: S("Append text to existing notes"),
  is_done: B("Done state"),
  due_day: S(
    "YYYY-MM-DD (today or future), or '' to unschedule (clears date & time)",
  ),
  planned_time: S(
    "HH:MM 24h (combine with due_day for today or future dates; no Unix ms needed)",
  ),
  deadline_day: S("Deadline YYYY-MM-DD or '' to clear"),
  deadline_time: S("Deadline HH:MM 24h"),
  priority: N("Task priority (1=Low, 2=Medium, 3=High, or 0 to clear)"),
  time_estimate: N("Estimate ms"),
  time_spent: N("Spent ms"),
  tags: A(S(), "Replace all tags (names/IDs)"),
  add_tags: A(S(), "Add tags (names/IDs)"),
  remove_tags: A(S(), "Remove tags (names/IDs)"),
  project_id: S(
    "Project ID (top-level tasks only; subtasks move automatically with their parent)",
  ),
  parent_id: S("Move under parent task ID, or '' to unparent (same project)"),
};

export const tools: OpenAiToolDefinition[] = [
  tool(
    "create_task",
    "Create one or more tasks in a single call.",
    {
      tasks: A(
        O(SINGLE_TASK_CREATE_PROPS),
        "One or more tasks to create (each requires title)",
      ),
    },
    ["tasks"],
  ),
  tool(
    "get_tasks",
    "Search/filter tasks (capped; returns totalMatched/truncated when capped; use get_task to batch-fetch full notes for up to 20 tasks).",
    {
      project_id: S("Project ID"),
      tag_id: S("Tag ID"),
      include_done: B("Include completed"),
      done_only: B("Only completed tasks (implies include_done)"),
      search_query: S("Search title/notes/date"),
      parents_only: B("Exclude subtasks"),
      overdue: B("Due before today"),
      unscheduled: B("No due date"),
      planned_for_today: B("Planned for today"),
      due_day: S("Filter by exact scheduled date YYYY-MM-DD"),
      recurring_only: B("Only recurring"),
      limit: N("Max results (default 40, max 100)"),
    },
  ),
  tool(
    "get_task",
    "Batch-fetch full untruncated details (notes, subtasks, schedule) for 1-20 tasks in one call.",
    { task_ids: A(S(), "One or more Task IDs (max 20)") },
    ["task_ids"],
  ),
  tool(
    "update_task",
    "Update one or more tasks in a single call.",
    {
      updates: A(
        O(SINGLE_TASK_UPDATE_PROPS),
        "One or more task updates (each requires task_id)",
      ),
    },
    ["updates"],
  ),
  tool(
    "complete_task",
    "Mark one or more tasks complete.",
    {
      task_id: S("Task ID"),
      task_ids: A(S(), "Task IDs"),
    },
    [],
  ),
  tool(
    "delete_task",
    "Permanently delete one or more tasks (single user confirmation dialog).",
    {
      task_id: S("Single task ID"),
      task_ids: A(S(), "Task IDs to delete together"),
    },
    [],
  ),
  tool(
    "plan_tasks_for_today",
    "Plan or unplan tasks for Today. Tasks already created/updated with due_day or planned_time for today are already in Today and do not need this call.",
    { task_ids: A(S(), "Task IDs"), unplan: B("Remove from Today") },
    ["task_ids"],
  ),
  tool(
    "reorder_tasks",
    "Reorder tasks within a project or parent task.",
    {
      task_ids: A(S(), "Task IDs in order"),
      context_id: S("Project or Parent Task ID"),
      context_type: { type: "string", enum: ["project", "task"] },
    },
    ["task_ids", "context_id", "context_type"],
  ),
  tool(
    "track_time",
    "Start or stop the time tracker.",
    {
      action: { type: "string", enum: ["start", "stop"] },
      task_id: S("Task ID (required for start)"),
    },
    ["action"],
  ),
  tool(
    "get_worklog",
    "Get worklog summary for a date range, or habit/activity streaks (include_habits: true).",
    {
      start_date: S("Start YYYY-MM-DD"),
      end_date: S("End YYYY-MM-DD"),
      include_habits: B("Include recent habit/tag hours analysis"),
      days: N("Past days for habit analysis (default 5, max 14)"),
    },
    [],
  ),
  tool(
    "manage_project",
    "Create, update, or delete a project (delete requires confirmation; Inbox cannot be deleted).",
    {
      action: { type: "string", enum: ["create", "update", "delete"] },
      project_id: S("Project ID (update/delete)"),
      title: S("Title"),
      color: S("Hex color"),
    },
    ["action"],
  ),
  tool(
    "manage_tag",
    "Create or update a tag.",
    {
      action: { type: "string", enum: ["create", "update"] },
      tag_id: S("Tag ID (update)"),
      title: S("Tag name"),
      color: S("Hex color"),
      icon: S("Material icon (update)"),
    },
    ["action"],
  ),
  tool(
    "get_notes",
    "Read Super Productivity project notes and Today-pinned notes.",
    {
      project_id: S("Project ID"),
      pinned_only: B("Only Today-pinned notes"),
      search_query: S("Search note content"),
      limit: N("Max notes (default 15, max 30)"),
    },
    [],
  ),
  tool(
    "open_in_app",
    "Navigate to a project, tag, Today view, or select a task in Super Productivity.",
    {
      task_id: S("Task ID to select"),
      project_id: S("Project ID to open"),
      tag_id: S("Tag ID to open (or 'TODAY')"),
    },
    [],
  ),
  tool(
    "update_memory",
    "Update Working Memory (append for new durable notes, replace to update or prune expired one-off items).",
    {
      mode: { type: "string", enum: ["append", "replace"] },
      content: S("Markdown to save"),
    },
    ["mode", "content"],
  ),
  tool("get_repeating_tasks", "Get repeating task schedules.", {}, []),
  tool(
    "manage_repeating_task",
    "Create or update a repeating task schedule (schedule changes on update require quick_setting).",
    {
      action: { type: "string", enum: ["create", "update"] },
      task_id: S("Top-level task ID (create)"),
      repeat_cfg_id: S("Repeat config ID (update)"),
      quick_setting: {
        type: "string",
        enum: [
          "DAILY",
          "WEEKLY_CURRENT_WEEKDAY",
          "MONTHLY_CURRENT_DATE",
          "MONTHLY_FIRST_DAY",
          "MONTHLY_LAST_DAY",
          "MONTHLY_NTH_WEEKDAY",
          "YEARLY_CURRENT_DATE",
          "MONDAY_TO_FRIDAY",
          "CUSTOM",
        ],
      },
      repeat_every: N("Interval (CUSTOM)"),
      repeat_cycle: {
        type: "string",
        enum: ["DAILY", "WEEKLY", "MONTHLY", "YEARLY"],
      },
      weekdays: A(
        {
          type: "string",
          enum: ["mon", "tue", "wed", "thu", "fri", "sat", "sun"],
        },
        "Days of week (CUSTOM)",
      ),
      start_date: S("YYYY-MM-DD"),
      repeat_until_day: S("End YYYY-MM-DD or '' to clear"),
      is_paused: B("Pause/resume (update)"),
      skip_overdue: B("Skip overdue"),
      repeat_from_completion_date: B("Count from completion"),
    },
    ["action"],
  ),
  tool("get_counters", "Get habit/simple counters and today's counts.", {}, []),
  tool(
    "update_counter",
    "Update a habit/simple counter.",
    {
      counter_id: S("Counter ID"),
      action: {
        type: "string",
        enum: [
          "set_today",
          "set_date",
          "increment",
          "decrement",
          "toggle",
          "update_meta",
        ],
      },
      value: N("Numeric value/delta"),
      date: S("YYYY-MM-DD (set_date)"),
      title: S("Title (update_meta)"),
      is_enabled: B("Enable/disable (update_meta)"),
    },
    ["counter_id", "action"],
  ),
  tool(
    "propose_actions",
    "Propose an interactive Plan-Diff approval checklist card of concrete task/workspace changes for the user to check/tweak/apply with one click (works in BOTH ASK and AUTO modes; performs no mutations itself). Include your brief markdown summary in the same assistant message as this call.",
    {
      summary: S("Short one-line summary of the proposed plan"),
      actions: A(
        {
          type: "object",
          properties: {
            label: S("Human-readable action label shown next to checkbox"),
            detail: S("Optional brief schedule/tag/estimate preview"),
            tool: {
              type: "string",
              enum: [
                "create_task",
                "update_task",
                "complete_task",
                "delete_task",
                "plan_tasks_for_today",
                "reorder_tasks",
                "manage_project",
                "manage_tag",
                "manage_repeating_task",
                "update_counter",
                "update_memory",
              ],
            },
            args_json: S(
              "Required JSON string of the exact arguments object for the selected tool. Shapes: " +
                'create_task={"tasks":[{"title","notes?","project_id?","parent_id?","tags?","due_day?","planned_time?","deadline_day?","priority?(1=low,2=med,3=high)","time_estimate?","subtasks?","adopt_task_ids?"}]}; ' +
                'update_task={"updates":[{"task_id","title?","notes?","append_notes?","is_done?","due_day?","planned_time?","deadline_day?","priority?(1=low,2=med,3=high)","time_estimate?","tags?","add_tags?","remove_tags?","project_id?","parent_id?"}]}; ' +
                'complete_task={"task_ids":[]}; ' +
                'delete_task={"task_ids":[]}; ' +
                'plan_tasks_for_today={"task_ids":[],"unplan?":false}; ' +
                'reorder_tasks={"task_ids":[],"context_id","context_type":"project"|"task"}; ' +
                'manage_project={"action":"create"|"update"|"delete","project_id?","title?","color?"}; ' +
                'manage_tag={"action":"create"|"update","tag_id?","title?","color?","icon?"}; ' +
                'manage_repeating_task={"action":"create"|"update","task_id?","repeat_cfg_id?","quick_setting?","weekdays?","start_date?","is_paused?"}; ' +
                'update_counter={"counter_id","action":"set_today"|"set_date"|"increment"|"decrement"|"toggle"|"update_meta","value?","date?"}; ' +
                'update_memory={"mode":"append"|"replace","content"}.',
            ),
          },
          required: ["label", "tool", "args_json"],
        },
        "Actual JSON array (NOT a string) of action objects; only the inner args_json field is a JSON string",
      ),
    },
    ["summary", "actions"],
  ),
];

export const ASK_QUICK_WRITE_TOOLS = ["complete_task", "update_memory"];

export function getActiveTools(
  currentMode: AgentMode,
  options?: { askAutoApproveQuickWrites?: boolean },
): OpenAiToolDefinition[] {
  if (currentMode === "plan") {
    const allowed = options?.askAutoApproveQuickWrites
      ? [...READ_ONLY_TOOLS, ...ASK_QUICK_WRITE_TOOLS]
      : READ_ONLY_TOOLS;
    return tools
      .filter((t) => allowed.includes(t.function.name))
      .concat(getMcpOpenAITools(true));
  }
  return tools.concat(getMcpOpenAITools(false));
}
