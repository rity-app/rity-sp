import * as z from "zod/mini";
import { isValidCalendarDate, isValidTimeHHMM } from "../date.ts";

const OptStr = z.optional(z.string());
const OptDateStr = z.optional(
  z.string().check(
    z.refine((v) => v === "" || isValidCalendarDate(v), {
      message: "Expected valid YYYY-MM-DD calendar date (or empty string)",
    }),
  ),
);
const OptTimeStr = z.optional(
  z.string().check(
    z.refine((v) => v === "" || isValidTimeHHMM(v), {
      message: "Expected valid HH:MM 24h time (or empty string)",
    }),
  ),
);
const OptNum = z.optional(z.number());
const OptBool = z.optional(z.boolean());
const OptStrArr = z.optional(z.array(z.string()));

const TaskCreateItemSchema = z.looseObject({
  title: z.string(),
  notes: OptStr,
  project_id: OptStr,
  projectId: OptStr,
  parent_id: OptStr,
  tags: OptStrArr,
  tag_ids: OptStrArr,
  due_day: OptDateStr,
  planned_time: OptTimeStr,
  deadline_day: OptDateStr,
  deadline_time: OptTimeStr,
  priority: OptNum,
  time_estimate: OptNum,
  adopt_task_ids: OptStrArr,
});

const TaskUpdateItemSchema = z.looseObject({
  task_id: z.string(),
  title: OptStr,
  notes: OptStr,
  append_notes: OptStr,
  is_done: OptBool,
  due_day: OptDateStr,
  planned_time: OptTimeStr,
  deadline_day: OptDateStr,
  deadline_time: OptTimeStr,
  priority: OptNum,
  time_estimate: OptNum,
  time_spent: OptNum,
  tags: OptStrArr,
  tag_ids: OptStrArr,
  add_tags: OptStrArr,
  remove_tags: OptStrArr,
  project_id: OptStr,
  projectId: OptStr,
  parent_id: OptStr,
});

const TOOL_ARG_SCHEMAS: Record<string, z.ZodMiniType> = {
  create_task: z.looseObject({
    tasks: z.optional(z.array(TaskCreateItemSchema)),
    title: OptStr,
    due_day: OptDateStr,
    planned_time: OptTimeStr,
    deadline_day: OptDateStr,
    deadline_time: OptTimeStr,
    priority: OptNum,
    time_estimate: OptNum,
  }),
  get_tasks: z.looseObject({
    project_id: OptStr,
    tag_id: OptStr,
    include_done: OptBool,
    done_only: OptBool,
    search_query: OptStr,
    parents_only: OptBool,
    overdue: OptBool,
    unscheduled: OptBool,
    planned_for_today: OptBool,
    due_day: OptDateStr,
    recurring_only: OptBool,
    limit: OptNum,
  }),
  get_task: z.looseObject({
    task_ids: OptStrArr,
    task_id: OptStr,
  }),
  get_worklog: z.looseObject({
    start_date: OptDateStr,
    end_date: OptDateStr,
    include_habits: OptBool,
    days: OptNum,
  }),
  update_task: z.looseObject({
    updates: z.optional(z.array(TaskUpdateItemSchema)),
    task_id: OptStr,
    due_day: OptDateStr,
    planned_time: OptTimeStr,
    deadline_day: OptDateStr,
    deadline_time: OptTimeStr,
    priority: OptNum,
    time_estimate: OptNum,
    time_spent: OptNum,
    is_done: OptBool,
  }),
  complete_task: z.looseObject({
    task_ids: OptStrArr,
    task_id: OptStr,
  }),
  delete_task: z.looseObject({
    task_id: OptStr,
    task_ids: OptStrArr,
  }),
  track_time: z.looseObject({
    action: z.enum(["start", "stop"]),
    task_id: OptStr,
  }),
  reorder_tasks: z.looseObject({
    task_ids: z.array(z.string()),
    context_id: z.string(),
    context_type: z.enum(["project", "task", "parent"]),
  }),
  plan_tasks_for_today: z.looseObject({
    task_ids: z.array(z.string()),
    unplan: OptBool,
  }),
  manage_project: z.looseObject({
    action: z.enum(["create", "update", "delete"]),
    project_id: OptStr,
    title: OptStr,
    color: z.nullish(z.string()),
  }),
  manage_tag: z.looseObject({
    action: z.enum(["create", "update"]),
    tag_id: OptStr,
    title: OptStr,
    color: z.nullish(z.string()),
    icon: z.nullish(z.string()),
  }),
  manage_repeating_task: z.looseObject({
    action: z.enum(["create", "update"]),
    task_id: OptStr,
    repeat_cfg_id: OptStr,
    quick_setting: OptStr,
    repeat_every: OptNum,
    repeat_cycle: OptStr,
    weekdays: OptStrArr,
    start_date: OptDateStr,
    repeat_until_day: OptDateStr,
    is_paused: OptBool,
    skip_overdue: OptBool,
    repeat_from_completion_date: OptBool,
  }),
  update_counter: z.looseObject({
    counter_id: z.string(),
    action: z.enum([
      "set_today",
      "set_date",
      "increment",
      "decrement",
      "toggle",
      "update_meta",
    ]),
    value: OptNum,
    date: OptDateStr,
    title: OptStr,
    is_enabled: OptBool,
  }),
  open_in_app: z.looseObject({
    task_id: OptStr,
    project_id: OptStr,
    tag_id: OptStr,
  }),
  get_notes: z.looseObject({
    project_id: OptStr,
    pinned_only: OptBool,
    search_query: OptStr,
    limit: OptNum,
  }),
  update_memory: z.looseObject({
    mode: z.optional(z.enum(["append", "replace"])),
    content: z.string(),
  }),
  propose_actions: z.looseObject({
    summary: z.string(),
    actions: z.array(
      z.looseObject({
        id: OptStr,
        label: z.string(),
        detail: OptStr,
        tool: z.enum([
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
        ]),
        args_json: OptStr,
        args: z.optional(z.record(z.string(), z.unknown())),
      }),
    ),
  }),
};

export function validateToolArgs(
  name: string,
  args: unknown,
): { ok: true; data: Record<string, unknown> } | { ok: false; error: string } {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return {
      ok: false,
      error: `Invalid arguments for ${name}: expected an object.`,
    };
  }
  const schema = TOOL_ARG_SCHEMAS[name];
  if (!schema) {
    return { ok: true, data: args as Record<string, unknown> };
  }
  const parsed = schema.safeParse(args);
  if (!parsed.success) {
    const details = parsed.error.issues
      .slice(0, 3)
      .map((iss) => {
        const path = iss.path.length > 0 ? `${iss.path.join(".")}: ` : "";
        return `${path}${iss.message}`;
      })
      .join("; ");
    return {
      ok: false,
      error: `Invalid arguments for ${name}: ${details}`,
    };
  }
  return { ok: true, data: parsed.data as Record<string, unknown> };
}
