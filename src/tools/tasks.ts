import type { BatchUpdateResult, Task } from "@super-productivity/plugin-api";
import {
  formatDateTimeStr,
  formatTaskSchedule,
  getLocalTodayStr,
  isValidCalendarDate,
  isValidTimeHHMM,
  parsePlannedTime,
} from "../date.ts";
import type { HostAdapter } from "../host-adapter.ts";
import type { AgentMode, SpTask, UndoPayload } from "../types.ts";

interface ToolExecutionContext {
  currentMode?: AgentMode;
  currentTaskId?: string | null;
}

export function toStr(v: unknown, fallback = ""): string {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return fallback;
}

export type ToolHandler = (
  args: Record<string, unknown>,
  host: HostAdapter,
  ctx?: ToolExecutionContext,
) => Promise<unknown>;

interface TaskCreateItem {
  title: string;
  notes?: string;
  project_id?: string;
  projectId?: string;
  parent_id?: string;
  tags?: string[];
  tag_ids?: string[];
  due_day?: string;
  planned_time?: string;
  planned_at?: number | string;
  deadline_day?: string;
  deadline_time?: string;
  priority?: number;
  time_estimate?: number;
  subtasks?: Array<{ title: string; notes?: string; time_estimate?: number }>;
  adopt_task_ids?: string[];
}

interface TaskUpdateItem {
  task_id: string;
  title?: string;
  notes?: string;
  append_notes?: string;
  is_done?: boolean;
  due_day?: string;
  planned_time?: string;
  planned_at?: number | string;
  deadline_day?: string;
  deadline_time?: string;
  priority?: number;
  time_estimate?: number;
  time_spent?: number;
  tags?: string[];
  tag_ids?: string[];
  add_tags?: string[];
  remove_tags?: string[];
  project_id?: string;
  projectId?: string;
  parent_id?: string;
}

let activeTaskId: string | null = null;

export function setActiveTaskId(id: string | null): void {
  activeTaskId = id;
}

export function getActiveTaskId(): string | null {
  return activeTaskId;
}

async function resolveTagIds(
  host: HostAdapter,
  tagsOrIds: unknown,
  cachedTags: Array<{ id: string; title: string }> | null = null,
): Promise<string[]> {
  if (!Array.isArray(tagsOrIds) || tagsOrIds.length === 0) return [];
  let existingTags = cachedTags;
  if (!existingTags) {
    try {
      existingTags = await host.workspace.getAllTags();
    } catch {
      existingTags = [];
    }
  }

  const resolved: string[] = [];
  for (const item of tagsOrIds) {
    if (!item || typeof item !== "string") continue;
    const clean = item.replace(/^#/, "").trim();
    if (!clean) continue;
    const match = existingTags.find(
      (t) => t.id === clean || t.title.toLowerCase() === clean.toLowerCase(),
    );
    if (match) {
      if (!resolved.includes(match.id)) resolved.push(match.id);
    } else if (typeof host.workspace.addTag === "function") {
      try {
        const newId = await host.workspace.addTag({ title: clean });
        if (newId) {
          resolved.push(newId);
          existingTags.push({ id: newId, title: clean });
        }
      } catch {}
    }
  }
  return resolved;
}

function formatBatchErrors(
  batchRes: BatchUpdateResult | null | undefined,
  fallback: string,
): string {
  if (!batchRes || !Array.isArray(batchRes.errors) || !batchRes.errors.length) {
    return fallback;
  }
  return batchRes.errors
    .map((e) => e?.message || e?.type || JSON.stringify(e))
    .join("; ");
}

async function createSingleTask(
  host: HostAdapter,
  item: TaskCreateItem,
): Promise<{
  task_id: string;
  title: string;
  _undo: UndoPayload;
  created_subtask_ids?: string[];
  subtask_errors?: string[];
  adopted_task_ids?: string[];
  adopt_error?: string;
  error?: string;
}> {
  if (
    item.due_day !== undefined &&
    item.due_day !== "" &&
    !isValidCalendarDate(item.due_day)
  ) {
    return {
      task_id: "",
      title: item.title,
      _undo: { type: "batch", items: [] },
      error: `Invalid due_day "${item.due_day}": expected valid YYYY-MM-DD calendar date.`,
    };
  }
  if (
    item.planned_time !== undefined &&
    item.planned_time !== "" &&
    !isValidTimeHHMM(item.planned_time)
  ) {
    return {
      task_id: "",
      title: item.title,
      _undo: { type: "batch", items: [] },
      error: `Invalid planned_time "${item.planned_time}": expected valid HH:MM 24h time.`,
    };
  }
  if (
    item.deadline_day !== undefined &&
    item.deadline_day !== "" &&
    !isValidCalendarDate(item.deadline_day)
  ) {
    return {
      task_id: "",
      title: item.title,
      _undo: { type: "batch", items: [] },
      error: `Invalid deadline_day "${item.deadline_day}": expected valid YYYY-MM-DD calendar date.`,
    };
  }
  if (
    item.deadline_time !== undefined &&
    item.deadline_time !== "" &&
    !isValidTimeHHMM(item.deadline_time)
  ) {
    return {
      task_id: "",
      title: item.title,
      _undo: { type: "batch", items: [] },
      error: `Invalid deadline_time "${item.deadline_time}": expected valid HH:MM 24h time.`,
    };
  }
  const hasDeadlineTime =
    typeof item.deadline_time === "string" && item.deadline_time !== "";
  let deadlineMs: number | null = null;
  if (hasDeadlineTime) {
    if (!item.deadline_day) {
      return {
        task_id: "",
        title: item.title,
        _undo: { type: "batch", items: [] },
        error: `Invalid deadline_time "${item.deadline_time}": deadline_day is required.`,
      };
    }
    deadlineMs = parsePlannedTime(null, item.deadline_day, item.deadline_time);
    if (deadlineMs === null) {
      return {
        task_id: "",
        title: item.title,
        _undo: { type: "batch", items: [] },
        error: `Failed to parse deadline "${item.deadline_day} ${item.deadline_time}".`,
      };
    }
  }
  const plannedMs = parsePlannedTime(
    item.planned_at,
    item.due_day,
    item.planned_time,
  );
  if (
    typeof item.planned_time === "string" &&
    item.planned_time !== "" &&
    plannedMs === null
  ) {
    return {
      task_id: "",
      title: item.title,
      _undo: { type: "batch", items: [] },
      error: `Failed to parse planned time "${item.due_day || getLocalTodayStr()} ${item.planned_time}".`,
    };
  }

  const isSubtask = Boolean(item.parent_id);
  const rawTags = isSubtask ? [] : item.tags || item.tag_ids || [];
  const resolvedTags = await resolveTagIds(host, rawTags);
  const adoptIds = Array.isArray(item.adopt_task_ids)
    ? item.adopt_task_ids.filter(Boolean)
    : [];
  const needExistingTasks =
    (adoptIds.length > 0 || isSubtask) &&
    typeof host.workspace.getTasks === "function";
  const existingTasks: Task[] = needExistingTasks
    ? await host.workspace.getTasks()
    : [];

  if (isSubtask && item.parent_id) {
    const parentTask = existingTasks.find((t) => t.id === item.parent_id);
    if (parentTask?.parentId) {
      return {
        task_id: "",
        title: item.title,
        _undo: { type: "batch", items: [] },
        error: `Cannot nest subtask under "${parentTask.title}" (${parentTask.id}) because it is already a subtask. Super Productivity only supports 2 task levels.`,
      };
    }
  }

  const d: Record<string, unknown> = {
    title: item.title,
    notes: item.notes || "",
    tagIds: resolvedTags,
    isIgnoreShortSyntax: true,
  };
  let pid = item.project_id || item.projectId;
  if (!pid && adoptIds.length > 0) {
    for (const tid of adoptIds) {
      const match = existingTasks.find((t) => t.id === tid);
      if (match?.projectId) {
        pid = match.projectId;
        break;
      }
    }
  }
  if (pid) d.projectId = pid;
  if (item.parent_id) d.parentId = item.parent_id;
  if (item.due_day) d.dueDay = item.due_day;
  if (item.deadline_day) {
    if (deadlineMs !== null) {
      d.deadlineWithTime = deadlineMs;
    } else {
      d.deadlineDay = item.deadline_day;
    }
  }
  if (
    typeof item.priority === "number" &&
    item.priority >= 1 &&
    item.priority <= 3
  ) {
    d.priority = Math.floor(item.priority);
  }
  if (item.time_estimate) d.timeEstimate = item.time_estimate;
  const callerId = (item as unknown as Record<string, unknown>).id;
  if (typeof callerId === "string" && callerId.trim()) {
    d.id = callerId.trim();
  }

  const id = await host.workspace.addTask(
    d as unknown as Parameters<PluginAPI["addTask"]>[0],
  );

  const createdSubtaskIds: string[] = [];
  const subtaskErrors: string[] = [];
  if (Array.isArray(item.subtasks) && item.subtasks.length > 0) {
    for (const st of item.subtasks) {
      try {
        const stId = await host.workspace.addTask({
          title: st.title,
          notes: st.notes || "",
          parentId: id,
          projectId: (d.projectId as string | undefined) || undefined,
          timeEstimate: st.time_estimate || 0,
          tagIds: [],
          isIgnoreShortSyntax: true,
        } as Parameters<PluginAPI["addTask"]>[0]);
        if (stId) createdSubtaskIds.push(stId);
      } catch (err) {
        subtaskErrors.push(
          `Subtask "${st.title}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  if (plannedMs) {
    await host.workspace.updateTask(
      id,
      {
        dueWithTime: plannedMs,
        remindAt: plannedMs,
        dueDay: null,
      },
      { isIgnoreShortSyntax: true },
    );
    try {
      host.workspace.dispatchAction?.({
        type: "[Task Shared] scheduleTaskWithTime",
        id,
        taskId: id,
        plannedAt: plannedMs,
        remindAt: plannedMs,
        dueWithTime: plannedMs,
      });
    } catch {}
  }

  const deleteUndo: UndoPayload = { type: "delete_created_task", taskId: id };
  let adopted: string[] | null = null;
  let adoptError: string | null = null;
  let finalUndo: UndoPayload = deleteUndo;

  if (adoptIds.length > 0) {
    const projectId = d.projectId as string | undefined;
    if (!projectId) {
      adoptError =
        "Cannot adopt tasks without a project_id; assign a project_id first.";
    } else if (typeof host.workspace.batchUpdateForProject !== "function") {
      adoptError =
        "Host does not support batchUpdateForProject for adopting tasks.";
    } else {
      const operations = adoptIds.map((tid) => ({
        type: "update" as const,
        taskId: tid,
        updates: { parentId: id },
      }));
      const batchRes = await host.workspace.batchUpdateForProject({
        projectId,
        operations,
      });
      if (batchRes && batchRes.success === false) {
        adoptError = formatBatchErrors(
          batchRes,
          "batchUpdateForProject failed while adopting tasks.",
        );
      } else {
        adopted = adoptIds.slice();
        // Push delete_created_task FIRST and reparent_task items AFTER so reverse-order
        // batch undo unparents adopted tasks BEFORE deleting the newly created parent.
        const undoItems: UndoPayload[] = [deleteUndo];
        for (const tid of adoptIds) {
          const prevTask = existingTasks.find((t) => t.id === tid);
          undoItems.push({
            type: "reparent_task",
            projectId,
            taskId: tid,
            prevParentId: prevTask?.parentId || null,
          });
        }
        finalUndo = { type: "batch", items: undoItems };
      }
    }
  }

  const out: {
    task_id: string;
    title: string;
    _undo: UndoPayload;
    created_subtask_ids?: string[];
    subtask_errors?: string[];
    adopted_task_ids?: string[];
    adopt_error?: string;
  } = {
    task_id: id,
    title: item.title,
    _undo: finalUndo,
  };
  if (createdSubtaskIds.length > 0) out.created_subtask_ids = createdSubtaskIds;
  if (subtaskErrors.length > 0) out.subtask_errors = subtaskErrors;
  if (adopted) out.adopted_task_ids = adopted;
  if (adoptError) out.adopt_error = adoptError;
  return out;
}

async function updateSingleTask(
  host: HostAdapter,
  allTasks: Task[],
  item: TaskUpdateItem,
): Promise<{
  task_id: string;
  title: string;
  _undo: UndoPayload | null;
  warning?: string;
  error?: string;
}> {
  const existing = allTasks.find((t) => t.id === item.task_id) as
    | SpTask
    | undefined;
  const fallbackTitle = item.title || existing?.title || item.task_id;
  if (
    item.due_day !== undefined &&
    item.due_day !== "" &&
    !isValidCalendarDate(item.due_day)
  ) {
    return {
      task_id: item.task_id,
      title: fallbackTitle,
      _undo: null,
      error: `Invalid due_day "${item.due_day}": expected valid YYYY-MM-DD calendar date.`,
    };
  }
  if (
    item.planned_time !== undefined &&
    item.planned_time !== "" &&
    !isValidTimeHHMM(item.planned_time)
  ) {
    return {
      task_id: item.task_id,
      title: fallbackTitle,
      _undo: null,
      error: `Invalid planned_time "${item.planned_time}": expected valid HH:MM 24h time.`,
    };
  }
  if (
    item.deadline_day !== undefined &&
    item.deadline_day !== "" &&
    !isValidCalendarDate(item.deadline_day)
  ) {
    return {
      task_id: item.task_id,
      title: fallbackTitle,
      _undo: null,
      error: `Invalid deadline_day "${item.deadline_day}": expected valid YYYY-MM-DD calendar date.`,
    };
  }
  if (
    item.deadline_time !== undefined &&
    item.deadline_time !== "" &&
    !isValidTimeHHMM(item.deadline_time)
  ) {
    return {
      task_id: item.task_id,
      title: fallbackTitle,
      _undo: null,
      error: `Invalid deadline_time "${item.deadline_time}": expected valid HH:MM 24h time.`,
    };
  }

  const u: Record<string, unknown> = {};
  if (item.title !== undefined) u.title = item.title;
  if (item.notes !== undefined) {
    u.notes = item.notes;
  } else if (
    item.append_notes !== undefined &&
    String(item.append_notes).length > 0
  ) {
    const prevNotes = existing?.notes ? String(existing.notes) : "";
    u.notes = prevNotes
      ? `${prevNotes.replace(/\n+$/, "")}\n${item.append_notes}`
      : String(item.append_notes);
  }
  if (item.is_done !== undefined) {
    u.isDone = item.is_done;
    u.doneOn = item.is_done ? Date.now() : null;
  }
  if (item.time_estimate !== undefined) u.timeEstimate = item.time_estimate;
  if (item.time_spent !== undefined) u.timeSpent = item.time_spent;

  if (item.tags !== undefined || item.tag_ids !== undefined) {
    const rawTags = item.tags || item.tag_ids || [];
    u.tagIds = await resolveTagIds(host, rawTags);
  } else if (
    (Array.isArray(item.add_tags) && item.add_tags.length > 0) ||
    (Array.isArray(item.remove_tags) && item.remove_tags.length > 0)
  ) {
    const currentTags =
      existing && Array.isArray(existing.tagIds) ? existing.tagIds.slice() : [];
    if (Array.isArray(item.add_tags) && item.add_tags.length > 0) {
      const toAdd = await resolveTagIds(host, item.add_tags);
      for (const tid of toAdd) {
        if (!currentTags.includes(tid)) currentTags.push(tid);
      }
    }
    if (Array.isArray(item.remove_tags) && item.remove_tags.length > 0) {
      const allTags =
        typeof host.workspace.getAllTags === "function"
          ? await host.workspace.getAllTags()
          : [];
      const removeSet = new Set<string>();
      for (const raw of item.remove_tags) {
        const clean = String(raw || "")
          .replace(/^#/, "")
          .trim()
          .toLowerCase();
        const found = allTags.find(
          (t) =>
            t.id.toLowerCase() === clean || t.title.toLowerCase() === clean,
        );
        removeSet.add(found ? found.id : raw);
      }
      u.tagIds = currentTags.filter((tid) => !removeSet.has(tid));
    } else {
      u.tagIds = currentTags;
    }
  }

  const upid = item.project_id || item.projectId;
  // Subtasks move automatically with their parent in Super Productivity;
  // passing projectId on a subtask throws in SP's updateTask.
  if (upid !== undefined && !existing?.parentId) u.projectId = upid;

  let targetDay = item.due_day;
  if (!targetDay && item.planned_time) {
    if (existing) {
      const s = formatTaskSchedule(existing);
      targetDay = s.date || getLocalTodayStr();
    } else {
      targetDay = getLocalTodayStr();
    }
  }

  const plannedMs = parsePlannedTime(
    item.planned_at,
    targetDay || null,
    item.planned_time,
  );
  if (
    typeof item.planned_time === "string" &&
    item.planned_time !== "" &&
    plannedMs === null
  ) {
    return {
      task_id: item.task_id,
      title: fallbackTitle,
      _undo: null,
      error: `Failed to parse planned time "${targetDay || getLocalTodayStr()} ${item.planned_time}".`,
    };
  }
  if (plannedMs !== null) {
    u.dueWithTime = plannedMs;
    u.remindAt = plannedMs;
    u.dueDay = null;
  } else if (item.due_day !== undefined) {
    u.dueDay = item.due_day || null;
    u.dueWithTime = null;
  }

  if (item.deadline_day !== undefined || item.deadline_time !== undefined) {
    if (item.deadline_day === "") {
      u.deadlineDay = null;
      u.deadlineWithTime = null;
    } else {
      const deadlineBaseDay =
        item.deadline_day || existing?.deadlineDay || getLocalTodayStr();
      const hasDeadlineTime =
        typeof item.deadline_time === "string" && item.deadline_time !== "";
      const deadlineMs = hasDeadlineTime
        ? parsePlannedTime(null, deadlineBaseDay, item.deadline_time)
        : null;
      if (hasDeadlineTime && deadlineMs === null) {
        return {
          task_id: item.task_id,
          title: fallbackTitle,
          _undo: null,
          error: `Failed to parse deadline "${deadlineBaseDay} ${item.deadline_time}".`,
        };
      }
      if (deadlineMs !== null) {
        u.deadlineWithTime = deadlineMs;
        u.deadlineDay = null;
      } else if (item.deadline_day) {
        u.deadlineDay = item.deadline_day;
        u.deadlineWithTime = null;
      }
    }
  }

  if (item.priority !== undefined) {
    u.priority =
      item.priority >= 1 && item.priority <= 3
        ? Math.floor(item.priority)
        : null;
  }

  // Capture only the fields this patch modifies, using explicit `null` for
  // previously-unset nullable fields so Undo clears them cleanly.
  let prevSnapshot: (Partial<Task> & Record<string, unknown>) | null = null;
  if (existing) {
    prevSnapshot = {};
    if ("title" in u) prevSnapshot.title = existing.title;
    if ("notes" in u) prevSnapshot.notes = existing.notes || "";
    if ("isDone" in u) prevSnapshot.isDone = Boolean(existing.isDone);
    if ("doneOn" in u) prevSnapshot.doneOn = existing.doneOn ?? null;
    if ("dueDay" in u) prevSnapshot.dueDay = existing.dueDay ?? null;
    if ("dueWithTime" in u) {
      prevSnapshot.dueWithTime = existing.dueWithTime ?? null;
    }
    if ("remindAt" in u && typeof existing.remindAt === "number") {
      prevSnapshot.remindAt = existing.remindAt;
    }
    if ("deadlineDay" in u) {
      prevSnapshot.deadlineDay = existing.deadlineDay ?? null;
    }
    if ("deadlineWithTime" in u) {
      prevSnapshot.deadlineWithTime = existing.deadlineWithTime ?? null;
    }
    if ("priority" in u) prevSnapshot.priority = existing.priority ?? null;
    if ("timeEstimate" in u) {
      prevSnapshot.timeEstimate = existing.timeEstimate || 0;
    }
    if ("timeSpent" in u) prevSnapshot.timeSpent = existing.timeSpent || 0;
    if ("tagIds" in u) prevSnapshot.tagIds = (existing.tagIds || []).slice();
    if ("projectId" in u) prevSnapshot.projectId = existing.projectId ?? null;
  }

  if (Object.keys(u).length === 0) {
    return {
      task_id: item.task_id,
      title: item.title || existing?.title || item.task_id,
      _undo: null,
    };
  }

  await host.workspace.updateTask(item.task_id, u, {
    isIgnoreShortSyntax: true,
  });

  if (plannedMs !== null) {
    try {
      host.workspace.dispatchAction?.({
        type: "[Task Shared] scheduleTaskWithTime",
        id: item.task_id,
        taskId: item.task_id,
        plannedAt: plannedMs,
        remindAt: plannedMs,
        dueWithTime: plannedMs,
      });
    } catch {}
  }

  const warning =
    plannedMs === null && item.due_day !== undefined && existing?.remindAt
      ? "Existing reminder could not be cleared via Super Productivity's plugin API — clear it manually in the app."
      : undefined;

  return {
    task_id: item.task_id,
    title: fallbackTitle,
    ...(warning ? { warning } : {}),
    _undo: prevSnapshot
      ? {
          type: "restore_task",
          taskId: item.task_id,
          snapshot: prevSnapshot,
        }
      : null,
  };
}

export const TASK_TOOL_HANDLERS: Record<string, ToolHandler> = {
  async create_task(args, host) {
    if (Array.isArray(args.tasks) && args.tasks.length > 0) {
      const created: Array<Record<string, unknown>> = [];
      const errors: string[] = [];
      const undoItems: UndoPayload[] = [];
      for (const rawItem of args.tasks) {
        const item = rawItem as TaskCreateItem;
        if (!item?.title) continue;
        const res = await createSingleTask(host, item);
        if (res.error) {
          errors.push(res.error);
          continue;
        }
        const entry: Record<string, unknown> = {
          task_id: res.task_id,
          title: res.title,
        };
        if (res.created_subtask_ids) {
          entry.created_subtask_ids = res.created_subtask_ids;
        }
        if (res.subtask_errors) entry.subtask_errors = res.subtask_errors;
        if (res.adopted_task_ids) entry.adopted_task_ids = res.adopted_task_ids;
        if (res.adopt_error) entry.adopt_error = res.adopt_error;
        created.push(entry);
        if (res._undo) undoItems.push(res._undo);
      }
      const out: Record<string, unknown> = {
        success: created.length > 0,
        created,
        _targetTitle: `${created.length} tasks`,
        _undo:
          undoItems.length > 0 ? { type: "batch", items: undoItems } : null,
      };
      if (errors.length > 0) out.errors = errors;
      return out;
    }
    if (!args.title) return { error: "Provide title or tasks[]" };
    const res = await createSingleTask(host, args as unknown as TaskCreateItem);
    if (res.error) return { error: res.error };
    const out: Record<string, unknown> = {
      success: true,
      task_id: res.task_id,
      _targetTitle: res.title,
      _undo: res._undo,
    };
    if (res.created_subtask_ids) {
      out.created_subtask_ids = res.created_subtask_ids;
    }
    if (res.subtask_errors) out.subtask_errors = res.subtask_errors;
    if (res.adopted_task_ids) out.adopted_task_ids = res.adopted_task_ids;
    if (res.adopt_error) out.adopt_error = res.adopt_error;
    return out;
  },

  async get_tasks(args, host) {
    let tasks: Task[] = await host.workspace.getTasks();
    const pid = (args.project_id || args.projectId) as string | undefined;
    const todayStr = getLocalTodayStr();

    if (args.done_only) tasks = tasks.filter((t) => t.isDone);
    else if (!args.include_done) tasks = tasks.filter((t) => !t.isDone);
    if (pid) tasks = tasks.filter((t) => t.projectId === pid);
    if (args.tag_id) {
      const tagId = toStr(args.tag_id);
      tasks = tasks.filter((t) => t.tagIds?.includes(tagId));
    }
    if (args.search_query) {
      const q = toStr(args.search_query).toLowerCase();
      tasks = tasks.filter((t) => {
        const s = formatTaskSchedule(t);
        return (
          Boolean(t.title?.toLowerCase().includes(q)) ||
          Boolean(t.notes?.toLowerCase().includes(q)) ||
          Boolean(s.date?.includes(q))
        );
      });
    }
    if (args.parents_only) tasks = tasks.filter((t) => !t.parentId);
    if (args.overdue) {
      tasks = tasks.filter((t) => {
        const s = formatTaskSchedule(t);
        return Boolean(s.date && s.date < todayStr);
      });
    }
    if (args.unscheduled) {
      tasks = tasks.filter((t) => !formatTaskSchedule(t).date);
    }
    if (args.planned_for_today) {
      tasks = tasks.filter((t) => formatTaskSchedule(t).date === todayStr);
    }
    if (args.due_day) {
      const targetDay = toStr(args.due_day).trim();
      if (targetDay) {
        if (!isValidCalendarDate(targetDay)) {
          return {
            error: `Invalid due_day "${targetDay}": expected valid YYYY-MM-DD calendar date.`,
          };
        }
        tasks = tasks.filter((t) => formatTaskSchedule(t).date === targetDay);
      }
    }
    if (args.recurring_only) tasks = tasks.filter((t) => t.repeatCfgId != null);

    const rawLimit = Number(args.limit);
    const limit =
      Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(Math.floor(rawLimit), 100)
        : 40;
    const totalMatched = tasks.length;
    const compact = tasks.slice(0, limit).map((raw) => {
      const t = raw as SpTask;
      const s = formatTaskSchedule(t);
      const item: Record<string, unknown> = { id: t.id, title: t.title };
      if (t.isDone) item.isDone = true;
      if (t.projectId) item.projectId = t.projectId;
      if (t.parentId) item.parentId = t.parentId;
      if (t.subTaskIds?.length) item.subTaskIds = t.subTaskIds;
      if (t.tagIds?.length) item.tagIds = t.tagIds;
      if (s.date) item.date = s.date;
      if (s.time) item.time = s.time;
      if (t.deadlineDay) item.deadlineDay = t.deadlineDay;
      if (t.deadlineWithTime) {
        const formatted = formatDateTimeStr(t.deadlineWithTime);
        if (formatted) item.deadlineWithTime = formatted;
      }
      if (typeof t.priority === "number" && t.priority > 0) {
        item.priority = t.priority;
      }
      if (t.timeEstimate) item.timeEstimate = t.timeEstimate;
      if (t.notes) {
        const notesStr = String(t.notes);
        item.notes =
          notesStr.length > 140 ? `${notesStr.slice(0, 140)}…` : notesStr;
      }
      return item;
    });
    if (totalMatched > limit) {
      return { tasks: compact, totalMatched, truncated: true };
    }
    return compact;
  },

  async get_task(args, host) {
    const ids: string[] = Array.isArray(args.task_ids)
      ? (args.task_ids as string[]).filter(Boolean).slice(0, 20)
      : args.task_id
        ? [toStr(args.task_id)]
        : [];
    if (ids.length === 0) {
      return { error: "Provide task_ids[] or task_id." };
    }
    const allTasks = await host.workspace.getTasks();
    const formatFull = (rawFound: Task) => {
      const found = rawFound as SpTask;
      const s = formatTaskSchedule(found);
      const subTasks = allTasks
        .filter((t) => t.parentId === found.id)
        .map((st) => ({
          id: st.id,
          title: st.title,
          isDone: Boolean(st.isDone),
          timeEstimate: st.timeEstimate || 0,
        }));
      const out: Record<string, unknown> = {
        id: found.id,
        title: found.title,
        isDone: Boolean(found.isDone),
      };
      if (found.notes) out.notes = found.notes;
      if (found.projectId) out.projectId = found.projectId;
      if (found.parentId) out.parentId = found.parentId;
      if (found.tagIds?.length) out.tagIds = found.tagIds;
      if (s.date) out.date = s.date;
      if (s.time) out.time = s.time;
      if (found.deadlineDay) out.deadlineDay = found.deadlineDay;
      if (found.deadlineWithTime) {
        const formatted = formatDateTimeStr(found.deadlineWithTime);
        if (formatted) out.deadlineWithTime = formatted;
      }
      if (typeof found.priority === "number" && found.priority > 0) {
        out.priority = found.priority;
      }
      if (found.timeEstimate) out.timeEstimate = found.timeEstimate;
      if (found.timeSpent) out.timeSpent = found.timeSpent;
      if (subTasks.length) out.subTasks = subTasks;
      return out;
    };
    if (ids.length === 1 && !Array.isArray(args.task_ids)) {
      const found = allTasks.find((t) => t.id === ids[0]);
      return found ? formatFull(found) : { error: "Task not found" };
    }
    const foundList: Array<Record<string, unknown>> = [];
    const missingIds: string[] = [];
    for (const tid of ids) {
      const found = allTasks.find((t) => t.id === tid);
      if (found) foundList.push(formatFull(found));
      else missingIds.push(tid);
    }
    return missingIds.length
      ? { tasks: foundList, missingIds }
      : { tasks: foundList };
  },

  async update_task(args, host) {
    const allTasks = await host.workspace.getTasks();
    const isBatch = Array.isArray(args.updates) && args.updates.length > 0;
    const items: TaskUpdateItem[] = isBatch
      ? (args.updates as TaskUpdateItem[]).filter((i) => i?.task_id)
      : args.task_id
        ? [args as unknown as TaskUpdateItem]
        : [];
    if (items.length === 0) {
      return { error: "Provide task_id or updates[]" };
    }

    const updatedMap = new Map<string, { task_id: string; title: string }>();
    const undoItems: UndoPayload[] = [];
    const warnings: string[] = [];
    const errors: string[] = [];
    const reparentByProject = new Map<
      string,
      Array<{
        taskId: string;
        nextParentId: string | null;
        prevParentId: string | null;
        title: string;
      }>
    >();

    const hasNonReparentFields = (item: TaskUpdateItem) =>
      item.title !== undefined ||
      item.notes !== undefined ||
      (item.append_notes !== undefined &&
        String(item.append_notes).length > 0) ||
      item.is_done !== undefined ||
      item.due_day !== undefined ||
      item.planned_time !== undefined ||
      item.planned_at !== undefined ||
      item.deadline_day !== undefined ||
      item.deadline_time !== undefined ||
      item.priority !== undefined ||
      item.time_estimate !== undefined ||
      item.time_spent !== undefined ||
      item.tags !== undefined ||
      item.tag_ids !== undefined ||
      (Array.isArray(item.add_tags) && item.add_tags.length > 0) ||
      (Array.isArray(item.remove_tags) && item.remove_tags.length > 0) ||
      item.project_id !== undefined ||
      item.projectId !== undefined;

    for (const item of items) {
      if (hasNonReparentFields(item)) {
        const res = await updateSingleTask(host, allTasks, item);
        if (res.error) {
          errors.push(res.error);
          continue;
        }
        updatedMap.set(res.task_id, {
          task_id: res.task_id,
          title: res.title,
        });
        if (res.warning) warnings.push(res.warning);
        if (res._undo) undoItems.push(res._undo);
      }

      if (item.parent_id !== undefined) {
        const existing = allTasks.find((t) => t.id === item.task_id);
        const targetProjectId =
          item.project_id || item.projectId || existing?.projectId || null;
        if (!targetProjectId) {
          errors.push(
            `Task ${item.task_id} has no project_id; assign a project_id first before re-parenting.`,
          );
          continue;
        }
        if (typeof host.workspace.batchUpdateForProject !== "function") {
          errors.push(
            "Host does not support batchUpdateForProject for re-parenting.",
          );
          continue;
        }
        const bucket = reparentByProject.get(targetProjectId) || [];
        bucket.push({
          taskId: item.task_id,
          nextParentId: item.parent_id || null,
          prevParentId: existing?.parentId || null,
          title: item.title || existing?.title || item.task_id,
        });
        reparentByProject.set(targetProjectId, bucket);
      }
    }

    for (const [projectId, entries] of reparentByProject.entries()) {
      if (typeof host.workspace.batchUpdateForProject !== "function") continue;
      const operations = entries.map((e) => ({
        type: "update" as const,
        taskId: e.taskId,
        updates: { parentId: e.nextParentId },
      }));
      const batchRes = await host.workspace.batchUpdateForProject({
        projectId,
        operations,
      });
      if (batchRes && batchRes.success === false) {
        errors.push(
          formatBatchErrors(
            batchRes,
            `batchUpdateForProject failed for project ${projectId}.`,
          ),
        );
        continue;
      }
      for (const e of entries) {
        if (!updatedMap.has(e.taskId)) {
          updatedMap.set(e.taskId, {
            task_id: e.taskId,
            title: e.title,
          });
        }
        undoItems.push({
          type: "reparent_task",
          projectId,
          taskId: e.taskId,
          prevParentId: e.prevParentId,
        });
      }
    }

    const updated = Array.from(updatedMap.values());
    const batchUndo: UndoPayload | null =
      undoItems.length > 0 ? { type: "batch", items: undoItems } : null;
    const singleUndo: UndoPayload | null =
      undoItems.length === 1
        ? (undoItems[0] ?? null)
        : undoItems.length > 1
          ? { type: "batch", items: undoItems }
          : null;

    if (!isBatch) {
      if (updated.length === 0 && errors.length > 0) {
        return { error: errors[0] };
      }
      const single = updated[0];
      const out: Record<string, unknown> = {
        success: updated.length > 0,
        _targetTitle: single ? single.title : toStr(args.task_id),
        _undo: singleUndo,
      };
      if (warnings.length > 0) out.warnings = warnings;
      if (errors.length > 0) out.errors = errors;
      return out;
    }

    const out: Record<string, unknown> = {
      success: updated.length > 0,
      updated,
      _targetTitle: `${updated.length} tasks`,
      _undo: batchUndo,
    };
    if (warnings.length > 0) out.warnings = warnings;
    if (errors.length > 0) out.errors = errors;
    return out;
  },

  async complete_task(args, host) {
    const targetIds: string[] = Array.isArray(args.task_ids)
      ? (args.task_ids as string[])
      : args.task_id
        ? [toStr(args.task_id)]
        : [];
    if (targetIds.length === 0)
      return { error: "No task_id or task_ids provided" };
    const ct = await host.workspace.getTasks();
    const results: Array<{
      task_id: string;
      success: boolean;
      already_done?: boolean;
      error?: string;
    }> = [];
    const undoItems: UndoPayload[] = [];
    let lastFound: Task | null = null;
    for (const tid of targetIds) {
      const found = ct.find((t) => t.id === tid);
      if (found) lastFound = found;
      if (found?.isDone) {
        results.push({ task_id: tid, success: true, already_done: true });
        continue;
      }
      try {
        await host.workspace.updateTask(tid, {
          isDone: true,
          doneOn: Date.now(),
        });
        results.push({ task_id: tid, success: true });
        if (found) {
          undoItems.push({
            type: "restore_task",
            taskId: found.id,
            snapshot: {
              isDone: Boolean(found.isDone),
              doneOn: found.doneOn ?? null,
            },
          });
        }
      } catch (e) {
        results.push({
          task_id: tid,
          success: false,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }
    return {
      success: results.some((r) => r.success),
      results: targetIds.length > 1 ? results : undefined,
      _targetTitle:
        targetIds.length === 1 && lastFound
          ? lastFound.title
          : `${results.filter((r) => r.success).length} tasks completed`,
      _undo:
        undoItems.length === 1
          ? undoItems[0]
          : undoItems.length > 1
            ? { type: "batch", items: undoItems }
            : null,
    };
  },

  async delete_task(args, host) {
    const targetIds: string[] = Array.isArray(args.task_ids)
      ? [...new Set((args.task_ids as string[]).filter(Boolean))]
      : args.task_id
        ? [toStr(args.task_id)]
        : [];
    if (targetIds.length === 0) {
      return { error: "Provide task_id or task_ids[]." };
    }
    const allTasks = await host.workspace.getTasks();
    const esc = (s: string) => s.replace(/[<>&"']/g, "");
    const labels = targetIds.map((id) => {
      const t = allTasks.find((x) => x.id === id);
      return esc(t ? String(t.title) : id);
    });
    const preview =
      labels.length === 1
        ? `<strong>${labels[0]}</strong>`
        : `<strong>${labels.length} tasks</strong><ul>${labels
            .slice(0, 10)
            .map((l) => `<li>${l}</li>`)
            .join(
              "",
            )}${labels.length > 10 ? `<li>…and ${labels.length - 10} more</li>` : ""}</ul>`;

    const confirmed = await host.ui.confirm(
      "Confirm Task Deletion",
      `<p>Rity wants to permanently delete ${preview}.</p><p>Are you sure?</p>`,
      "Delete",
    );
    if (!confirmed) {
      return { error: "Action cancelled by user." };
    }
    for (const id of targetIds) {
      await host.workspace.deleteTask(id);
    }
    return {
      success: true,
      deletedCount: targetIds.length,
      _targetTitle:
        labels.length === 1 ? labels[0] : `${targetIds.length} tasks deleted`,
    };
  },

  async track_time(args, host, { currentTaskId } = {}) {
    if (args.action === "start") {
      if (!args.task_id)
        return { error: "task_id is required to start tracking." };
      const taskId = toStr(args.task_id);
      activeTaskId = taskId;
      if (typeof host.workspace.startTracking === "function") {
        await host.workspace.startTracking(taskId);
      } else {
        host.workspace.dispatchAction?.({
          type: "[Task] SetCurrentTask",
          payload: { task: { id: taskId } },
        });
        if (currentTaskId !== taskId) {
          host.workspace.dispatchAction?.({ type: "[Task] ToggleStart" });
        }
      }
      return { success: true, _targetTitle: `Start ${taskId}` };
    }
    if (args.action === "stop") {
      const wasTracking = activeTaskId !== null || currentTaskId !== null;
      activeTaskId = null;
      if (typeof host.workspace.stopTracking === "function") {
        await host.workspace.stopTracking();
      } else if (wasTracking) {
        host.workspace.dispatchAction?.({ type: "[Task] ToggleStart" });
      }
      return { success: true, _targetTitle: "Stop timer" };
    }
    return { error: "action must be 'start' or 'stop'." };
  },

  async reorder_tasks(args, host) {
    const taskIds = (args.task_ids as string[]) || [];
    const contextId = toStr(args.context_id);
    const normalizedContextType = (
      args.context_type === "parent" ? "task" : args.context_type
    ) as "project" | "task";
    let prevOrder: string[] | null = null;
    if (typeof host.workspace.reorderTasks === "function") {
      try {
        if (normalizedContextType === "task") {
          const allTasks = await host.workspace.getTasks();
          const parent = allTasks.find((t) => t.id === contextId);
          if (parent && Array.isArray(parent.subTaskIds)) {
            prevOrder = parent.subTaskIds.slice();
          } else {
            const children = allTasks
              .filter((t) => t.parentId === contextId)
              .map((t) => t.id);
            if (children.length > 0) prevOrder = children;
          }
        } else if (typeof host.workspace.getAllProjects === "function") {
          const allProjects = await host.workspace.getAllProjects();
          const project = allProjects.find((p) => p.id === contextId) as
            | { id: string; taskIds?: string[] }
            | undefined;
          if (project && Array.isArray(project.taskIds)) {
            prevOrder = project.taskIds.slice();
          }
        }
      } catch {}
      await host.workspace.reorderTasks(
        taskIds,
        contextId,
        normalizedContextType,
      );
    } else {
      for (let ri = 0; ri < taskIds.length; ri++) {
        const rid = taskIds[ri];
        if (!rid) continue;
        try {
          await host.workspace.updateTask(rid, { _order: ri });
        } catch {}
      }
    }
    return {
      success: true,
      ...(prevOrder && prevOrder.length > 0
        ? {
            _undo: {
              type: "restore_order" as const,
              contextId,
              contextType: normalizedContextType,
              taskIds: prevOrder,
            },
          }
        : {}),
    };
  },

  async plan_tasks_for_today(args, host) {
    const todayStr = getLocalTodayStr();
    const allTasks = await host.workspace.getTasks();
    const presults: Array<{
      task_id: string;
      success: boolean;
      already_scheduled_at?: string;
      warning?: string;
      error?: string;
    }> = [];
    const undoItems: UndoPayload[] = [];
    const taskIds = (args.task_ids as string[]) || [];
    for (const tid of taskIds) {
      const existing = allTasks.find((t) => t.id === tid);
      if (!args.unplan && existing?.dueWithTime) {
        const sched = formatTaskSchedule(existing);
        if (sched.date === todayStr) {
          presults.push({
            task_id: tid,
            success: true,
            ...(sched.time ? { already_scheduled_at: sched.time } : {}),
          });
          continue;
        }
      }
      try {
        const patch = {
          dueDay: args.unplan ? null : todayStr,
          dueWithTime: null,
        };
        await host.workspace.updateTask(tid, patch);
        presults.push({
          task_id: tid,
          success: true,
          ...(existing?.remindAt
            ? {
                warning:
                  "Existing reminder could not be cleared via Super Productivity's plugin API — clear it manually in the app.",
              }
            : {}),
        });
        if (existing) {
          undoItems.push({
            type: "restore_task",
            taskId: existing.id,
            snapshot: {
              dueDay: existing.dueDay ?? null,
              dueWithTime: existing.dueWithTime ?? null,
            },
          });
        }
      } catch (e) {
        presults.push({
          task_id: tid,
          success: false,
          error: e instanceof Error ? e.message : String(e),
        });
      }
    }
    return {
      results: presults,
      _targetTitle: `${presults.filter((r) => r.success).length} tasks -> ${args.unplan ? "unplanned" : todayStr}`,
      _undo:
        undoItems.length === 1
          ? undoItems[0]
          : undoItems.length > 1
            ? { type: "batch", items: undoItems }
            : null,
    };
  },
};

export async function revertTaskUndoAction(
  undoPayload: UndoPayload,
  host: HostAdapter,
): Promise<boolean | null> {
  if (undoPayload.type === "delete_created_task" && undoPayload.taskId) {
    await host.workspace.deleteTask(undoPayload.taskId);
    return true;
  }
  if (
    undoPayload.type === "restore_task" &&
    undoPayload.taskId &&
    undoPayload.snapshot
  ) {
    await host.workspace.updateTask(undoPayload.taskId, undoPayload.snapshot, {
      isIgnoreShortSyntax: true,
    });
    return true;
  }
  if (
    undoPayload.type === "reparent_task" &&
    undoPayload.taskId &&
    undoPayload.projectId
  ) {
    if (typeof host.workspace.batchUpdateForProject !== "function")
      return false;
    const batchRes = await host.workspace.batchUpdateForProject({
      projectId: undoPayload.projectId,
      operations: [
        {
          type: "update",
          taskId: undoPayload.taskId,
          updates: { parentId: undoPayload.prevParentId ?? null },
        },
      ],
    });
    return batchRes?.success !== false;
  }
  return null;
}
