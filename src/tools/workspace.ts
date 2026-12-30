import {
  formatDateTimeStr,
  formatLocalDateStr,
  getLocalTodayStr,
} from "../date.ts";
import type { HostAdapter } from "../host-adapter.ts";
import { type ToolHandler, toStr } from "./tasks.ts";
import { validateToolArgs } from "./validation.ts";

export interface MemoryAccessor {
  get: () => Promise<string>;
  set: (val: string) => Promise<void>;
}

let memoryAccessor: MemoryAccessor = {
  get: async () => "",
  set: async () => {},
};

const hostMemoryAccessors = new WeakMap<HostAdapter, MemoryAccessor>();

export function setMemoryAccessor(
  accessor: MemoryAccessor,
  host?: HostAdapter,
): void {
  if (host) {
    hostMemoryAccessors.set(host, accessor);
  } else {
    memoryAccessor = accessor;
  }
}

export function getMemoryAccessor(host?: HostAdapter): MemoryAccessor {
  if (host) {
    return hostMemoryAccessors.get(host) ?? memoryAccessor;
  }
  return memoryAccessor;
}

const WEEKDAY_MAP: Record<string, string> = {
  mon: "monday",
  monday: "monday",
  tue: "tuesday",
  tuesday: "tuesday",
  wed: "wednesday",
  wednesday: "wednesday",
  thu: "thursday",
  thursday: "thursday",
  fri: "friday",
  friday: "friday",
  sat: "saturday",
  saturday: "saturday",
  sun: "sunday",
  sunday: "sunday",
};

function buildRepeatSchedule(
  args: Record<string, unknown>,
): Record<string, unknown> {
  const map: Record<string, string> = {
    quick_setting: "quickSetting",
    repeat_every: "repeatEvery",
    repeat_cycle: "repeatCycle",
    start_date: "startDate",
    repeat_until_day: "repeatUntilDay",
    repeat_from_completion_date: "repeatFromCompletionDate",
    skip_overdue: "skipOverdue",
    is_paused: "isPaused",
    monday: "monday",
    tuesday: "tuesday",
    wednesday: "wednesday",
    thursday: "thursday",
    friday: "friday",
    saturday: "saturday",
    sunday: "sunday",
  };
  const out: Record<string, unknown> = {};
  for (const [src, dst] of Object.entries(map)) {
    if (args[src] !== undefined) {
      out[dst] =
        dst === "repeatUntilDay" && args[src] === "" ? null : args[src];
    }
  }
  if (Array.isArray(args.weekdays)) {
    const picked = new Set(
      (args.weekdays as unknown[])
        .map((d) => WEEKDAY_MAP[toStr(d).toLowerCase()])
        .filter(Boolean),
    );
    for (const day of [
      "monday",
      "tuesday",
      "wednesday",
      "thursday",
      "friday",
      "saturday",
      "sunday",
    ]) {
      out[day] = picked.has(day);
    }
  }
  return out;
}

export const WORKSPACE_TOOL_HANDLERS: Record<string, ToolHandler> = {
  async get_worklog(args, host) {
    const wtasks = await host.workspace.getTasks();
    const wdone =
      typeof host.workspace.getArchivedTasks === "function"
        ? await host.workspace.getArchivedTasks()
        : [];
    const wall = wtasks.concat(wdone);

    const numDays = Math.min(Math.max(Number(args.days) || 5, 1), 14);
    const endStr = toStr(args.end_date, getLocalTodayStr());
    const startStr = toStr(
      args.start_date,
      formatLocalDateStr(new Date(Date.now() - (numDays - 1) * 86400000), true),
    );

    if (args.include_habits || !args.start_date) {
      const allTags =
        typeof host.workspace.getAllTags === "function"
          ? await host.workspace.getAllTags()
          : [];
      const tagMap: Record<string, string> = {};
      for (const t of allTags) tagMap[t.id] = t.title;
      const dailyActivity: Record<string, number> = {};
      const tagHours: Record<string, number> = {};
      const completedHabits: Array<{
        title: string;
        date: string;
        isHabit: boolean;
        tags: string[];
      }> = [];
      for (const t of wall) {
        if (t.timeSpentOnDay) {
          for (const d in t.timeSpentOnDay) {
            if (d >= startStr && d <= endStr) {
              const ms = t.timeSpentOnDay[d] || 0;
              dailyActivity[d] = (dailyActivity[d] || 0) + ms;
              for (const tid of t.tagIds || []) {
                const name = tagMap[tid] || tid;
                tagHours[name] = (tagHours[name] || 0) + ms;
              }
            }
          }
        }
        if (t.isDone && t.doneOn) {
          const dStr = formatLocalDateStr(t.doneOn, true);
          if (dStr >= startStr && dStr <= endStr) {
            const isHabit = (t.tagIds || []).some((tid) =>
              (tagMap[tid] || "").toLowerCase().includes("habit"),
            );
            completedHabits.push({
              title: t.title,
              date: dStr,
              isHabit,
              tags: (t.tagIds || []).map((id) => tagMap[id] || id),
            });
          }
        }
      }
      return {
        inspectedRange: { start: startStr, end: endStr, days: numDays },
        dailyHours: Object.fromEntries(
          Object.entries(dailyActivity).map(([k, v]) => [
            k,
            +(v / 3600000).toFixed(2),
          ]),
        ),
        tagHours: Object.fromEntries(
          Object.entries(tagHours).map(([k, v]) => [
            k,
            +(v / 3600000).toFixed(2),
          ]),
        ),
        completedCount: completedHabits.length,
        completedHighlights: completedHabits.slice(-10),
      };
    }

    const daily: Record<string, number> = {};
    const byProject: Record<string, number> = {};
    const byTag: Record<string, number> = {};
    let completed = 0;
    let totalEst = 0;
    let totalAct = 0;

    for (const wt of wall) {
      if (wt.timeSpentOnDay) {
        for (const wd in wt.timeSpentOnDay) {
          if (wd >= startStr && wd <= endStr) {
            const spent = wt.timeSpentOnDay[wd] ?? 0;
            daily[wd] = (daily[wd] || 0) + spent;
            const wp = wt.projectId || "No Project";
            byProject[wp] = (byProject[wp] || 0) + spent;
            for (const tid of wt.tagIds || []) {
              byTag[tid] = (byTag[tid] || 0) + spent;
            }
          }
        }
      }
      if (wt.isDone && wt.doneOn) {
        const wds = formatLocalDateStr(wt.doneOn, true);
        if (wds >= startStr && wds <= endStr) {
          completed++;
          if (wt.timeEstimate > 0) {
            totalEst += wt.timeEstimate;
            totalAct += wt.timeSpent;
          }
        }
      }
    }
    return {
      dateRange: { start: startStr, end: endStr },
      daily,
      byProject,
      byTag,
      tasksCompleted: completed,
      estimateAccuracy:
        totalEst > 0
          ? {
              estimateMs: totalEst,
              actualMs: totalAct,
              ratio: totalAct / totalEst,
            }
          : null,
    };
  },

  async manage_project(args, host) {
    if (args.action === "create") {
      if (!args.title)
        return { error: "title is required to create a project." };
      if (typeof host.workspace.addProject !== "function") {
        return {
          error:
            "addProject is not supported in this Super Productivity version.",
        };
      }
      const title = toStr(args.title);
      const pdata: Record<string, unknown> = { title };
      if (args.color) pdata.theme = { primary: toStr(args.color) };
      const projectId = await host.workspace.addProject(
        pdata as Parameters<PluginAPI["addProject"]>[0],
      );
      return {
        success: true,
        project_id: projectId,
        _targetTitle: title,
        ...(typeof host.workspace.deleteProject === "function" && projectId
          ? { _undo: { type: "delete_created_project" as const, projectId } }
          : {}),
      };
    }
    if (args.action === "update") {
      if (!args.project_id)
        return { error: "project_id is required to update a project." };
      if (typeof host.workspace.updateProject !== "function") {
        return {
          error:
            "updateProject is not supported in this Super Productivity version.",
        };
      }
      const projectId = toStr(args.project_id);
      let prevSnapshot: Record<string, unknown> | null = null;
      if (typeof host.workspace.getAllProjects === "function") {
        try {
          const allProjects = await host.workspace.getAllProjects();
          const existing = allProjects.find((p) => p.id === projectId) as
            | (Record<string, unknown> & {
                id: string;
                title?: string;
                theme?: { primary?: string };
              })
            | undefined;
          if (existing) {
            prevSnapshot = {};
            if (args.title !== undefined) {
              prevSnapshot.title = existing.title ?? "";
            }
            if (typeof args.color === "string" && args.color.trim()) {
              prevSnapshot.theme = existing.theme?.primary
                ? { ...existing.theme }
                : {};
            }
            if (Object.keys(prevSnapshot).length === 0) prevSnapshot = null;
          }
        } catch {}
      }
      const up: Record<string, unknown> = {};
      if (args.title !== undefined) up.title = toStr(args.title);
      if (typeof args.color === "string" && args.color.trim()) {
        up.theme = { primary: args.color.trim() };
      }
      await host.workspace.updateProject(
        projectId,
        up as Parameters<PluginAPI["updateProject"]>[1],
      );
      return {
        success: true,
        _targetTitle: toStr(args.title) || projectId,
        ...(prevSnapshot
          ? {
              _undo: {
                type: "restore_project" as const,
                projectId,
                snapshot: prevSnapshot,
              },
            }
          : {}),
      };
    }
    if (args.action === "delete") {
      if (!args.project_id)
        return { error: "project_id is required to delete a project." };
      if (typeof host.workspace.deleteProject !== "function") {
        return {
          error:
            "deleteProject is not supported in this Super Productivity version.",
        };
      }
      const projectId = toStr(args.project_id);
      const allProjects = await host.workspace.getAllProjects();
      const target = allProjects.find((p) => p.id === projectId);
      const safeTitle = target
        ? String(target.title).replace(/[<>&"']/g, "")
        : projectId;

      const confirmed = await host.ui.confirm(
        "Confirm Project Deletion",
        `<p>Rity wants to permanently delete project: <strong>${safeTitle}</strong> and its tasks.</p><p>Are you sure?</p>`,
        "Delete",
      );
      if (!confirmed) {
        return { error: "Action cancelled by user." };
      }
      await host.workspace.deleteProject(projectId);
      return { success: true, _targetTitle: safeTitle };
    }
    return { error: "action must be 'create', 'update', or 'delete'." };
  },

  async manage_tag(args, host) {
    if (args.action === "create") {
      if (!args.title) return { error: "title is required to create a tag." };
      if (typeof host.workspace.addTag !== "function") {
        return {
          error: "addTag is not supported in this Super Productivity version.",
        };
      }
      const title = toStr(args.title);
      const td: Record<string, unknown> = { title };
      if (args.color) td.color = toStr(args.color);
      return {
        success: true,
        tag_id: await host.workspace.addTag(
          td as Parameters<PluginAPI["addTag"]>[0],
        ),
        _targetTitle: title,
      };
    }
    if (args.action === "update") {
      if (!args.tag_id) return { error: "tag_id is required to update a tag." };
      if (typeof host.workspace.updateTag !== "function") {
        return {
          error:
            "updateTag is not supported in this Super Productivity version.",
        };
      }
      const tagId = toStr(args.tag_id);
      let prevSnapshot: Record<string, unknown> | null = null;
      if (typeof host.workspace.getAllTags === "function") {
        try {
          const allTags = await host.workspace.getAllTags();
          const existing = allTags.find((t) => t.id === tagId) as
            | (Record<string, unknown> & {
                id: string;
                title?: string;
                color?: string | null;
                icon?: string | null;
              })
            | undefined;
          if (existing) {
            prevSnapshot = {};
            if (args.title !== undefined) {
              prevSnapshot.title = existing.title ?? "";
            }
            if (args.color !== undefined) {
              prevSnapshot.color = existing.color ?? null;
            }
            if (args.icon !== undefined) {
              prevSnapshot.icon = existing.icon ?? null;
            }
            if (Object.keys(prevSnapshot).length === 0) prevSnapshot = null;
          }
        } catch {}
      }
      const tu: Record<string, unknown> = {};
      if (args.title !== undefined) tu.title = toStr(args.title);
      if (args.color !== undefined) tu.color = toStr(args.color);
      if (args.icon !== undefined) tu.icon = toStr(args.icon);
      await host.workspace.updateTag(
        tagId,
        tu as Parameters<PluginAPI["updateTag"]>[1],
      );
      return {
        success: true,
        _targetTitle: toStr(args.title) || tagId,
        ...(prevSnapshot
          ? {
              _undo: {
                type: "restore_tag" as const,
                tagId,
                snapshot: prevSnapshot,
              },
            }
          : {}),
      };
    }
    return { error: "action must be 'create' or 'update'." };
  },

  async get_notes(args, host) {
    if (typeof host.workspace.getAppState !== "function") {
      return { notes: [] };
    }
    const appState = await host.workspace.getAppState();
    const rawNotes = appState?.notes as Record<string, unknown> | unknown[];
    let notes: Array<Record<string, unknown>> = [];
    if (Array.isArray(rawNotes)) {
      notes = rawNotes as Array<Record<string, unknown>>;
    } else if (rawNotes && typeof rawNotes === "object") {
      const entities = rawNotes.entities as
        | Record<string, Record<string, unknown>>
        | undefined;
      if (entities && typeof entities === "object") {
        notes = Array.isArray(rawNotes.ids)
          ? (rawNotes.ids as string[])
              .map((id) => entities[id])
              .filter((n): n is Record<string, unknown> => Boolean(n))
          : Object.values(entities).filter(Boolean);
      } else {
        notes = Object.values(rawNotes).filter(
          (n): n is Record<string, unknown> =>
            Boolean(n && typeof n === "object"),
        );
      }
    }
    if (args.project_id) {
      notes = notes.filter((n) => n.projectId === args.project_id);
    }
    if (args.pinned_only) {
      notes = notes.filter((n) => Boolean(n.isPinnedToToday));
    }
    if (args.search_query) {
      const q = toStr(args.search_query).toLowerCase();
      notes = notes.filter((n) => toStr(n.content).toLowerCase().includes(q));
    }
    const rawLimit = Number(args.limit);
    const limit =
      Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(Math.floor(rawLimit), 30)
        : 15;
    const totalMatched = notes.length;
    const MAX_TOTAL_CHARS = 8000;
    let usedChars = 0;
    let charTruncated = false;
    const out: Array<Record<string, unknown>> = [];
    for (const n of notes.slice(0, limit)) {
      const remaining = MAX_TOTAL_CHARS - usedChars;
      if (remaining <= 0) {
        charTruncated = true;
        break;
      }
      const rawContent = toStr(n.content);
      const cap = Math.min(1200, remaining);
      const content =
        rawContent.length > cap
          ? `${rawContent.slice(0, Math.max(0, cap - 1))}…`
          : rawContent;
      if (rawContent.length > cap && cap < 1200) {
        charTruncated = true;
      }
      usedChars += content.length;
      out.push({
        id: n.id,
        projectId: n.projectId || null,
        isPinnedToToday: Boolean(n.isPinnedToToday),
        content,
        modified:
          formatDateTimeStr(
            typeof n.modified === "number" ? n.modified : null,
          ) ||
          n.modified ||
          null,
      });
    }
    if (totalMatched > out.length || charTruncated) {
      return { notes: out, totalMatched, truncated: true };
    }
    return out;
  },

  async open_in_app(args, host) {
    if (!args.task_id && !args.project_id && !args.tag_id) {
      return { error: "Provide task_id, project_id, or tag_id." };
    }
    const actions: string[] = [];
    if (args.project_id) {
      if (typeof host.workspace.openProject !== "function") {
        return {
          error:
            "openProject is not supported in this Super Productivity version.",
        };
      }
      const projectId = toStr(args.project_id);
      await host.workspace.openProject(projectId);
      actions.push(`opened project ${projectId}`);
    }
    if (args.tag_id) {
      const tagId = toStr(args.tag_id);
      try {
        host.workspace.dispatchAction?.({
          type: "[WorkContext] Set Active Work Context",
          activeId: tagId,
          activeType: "TAG",
        });
        actions.push(`opened ${tagId}`);
      } catch (err) {
        return {
          error: `Failed to switch work context to ${tagId}: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
    if (args.task_id) {
      if (typeof host.workspace.selectTask !== "function") {
        return {
          error:
            "selectTask is not supported in this Super Productivity version.",
        };
      }
      const taskId = toStr(args.task_id);
      await host.workspace.selectTask(taskId);
      actions.push(`selected task ${taskId}`);
    }
    return {
      success: true,
      _targetTitle: actions.join(", "),
    };
  },

  async update_memory(args, host) {
    const accessor = getMemoryAccessor(host);
    const prevMem = await accessor.get();
    let newContent = toStr(args.content);
    if (args.mode === "append") {
      const base = prevMem.trim();
      const trimmed = newContent.trim();
      if (!base) {
        newContent = trimmed;
      } else if (!trimmed) {
        newContent = base;
      } else if (/^#{1,6}\s/.test(trimmed)) {
        newContent = `${base}\n\n${trimmed}`;
      } else if (/^(?:[-*]\s|\d+\.\s)/.test(trimmed)) {
        newContent = `${base}\n${trimmed}`;
      } else if (trimmed.includes("\n")) {
        newContent = `${base}\n\n${trimmed}`;
      } else {
        newContent = `${base}\n- ${trimmed}`;
      }
    }
    await accessor.set(newContent);
    return {
      success: true,
      memory: newContent.slice(0, 300) + (newContent.length > 300 ? "..." : ""),
      _targetTitle: `Memory (${toStr(args.mode, "replace")})`,
      _undo: { type: "restore_memory", previous: prevMem || "" },
    };
  },

  async propose_actions(args) {
    const rawActions = Array.isArray(args.actions)
      ? (args.actions as Array<Record<string, unknown>>)
      : [];
    if (rawActions.length === 0) {
      return { error: "Provide at least one proposed action in actions[]." };
    }

    const validatedActions: Array<{
      id: string;
      label: string;
      detail?: string;
      tool: string;
      args: Record<string, unknown>;
      checked: boolean;
      status: "pending";
    }> = [];

    for (let idx = 0; idx < Math.min(rawActions.length, 25); idx++) {
      const a = rawActions[idx];
      if (!a) continue;
      const toolName = toStr(a.tool);
      const label = (toStr(a.label) || toolName || `Action ${idx + 1}`).trim();

      let parsedArgs: Record<string, unknown> | null = null;
      if (typeof a.args_json === "string" && a.args_json.trim()) {
        try {
          const decoded = JSON.parse(a.args_json) as unknown;
          if (
            decoded &&
            typeof decoded === "object" &&
            !Array.isArray(decoded)
          ) {
            parsedArgs = decoded as Record<string, unknown>;
          } else {
            return {
              error: `Action #${idx + 1} (${label}): args_json must decode to a JSON object.`,
            };
          }
        } catch (err) {
          return {
            error: `Action #${idx + 1} (${label}): invalid JSON in args_json (${err instanceof Error ? err.message : String(err)}).`,
          };
        }
      } else if (
        a.args &&
        typeof a.args === "object" &&
        !Array.isArray(a.args)
      ) {
        parsedArgs = a.args as Record<string, unknown>;
      }

      if (!parsedArgs || Object.keys(parsedArgs).length === 0) {
        return {
          error: `Action #${idx + 1} (${label}) for ${toolName} has empty arguments. Pass a non-empty JSON object string in args_json.`,
        };
      }

      const validation = validateToolArgs(toolName, parsedArgs);
      if (!validation.ok) {
        return {
          error: `Action #${idx + 1} (${label}): ${validation.error}`,
        };
      }

      // Guard tools with union shapes (batch array OR single field) against empty payloads.
      if (toolName === "create_task") {
        const hasTasks =
          Array.isArray(validation.data.tasks) &&
          validation.data.tasks.length > 0;
        const hasTitle =
          typeof validation.data.title === "string" &&
          validation.data.title.trim().length > 0;
        if (!hasTasks && !hasTitle) {
          return {
            error: `Action #${idx + 1} (${label}): create_task requires a non-empty tasks[] array or title.`,
          };
        }
      } else if (toolName === "update_task") {
        const hasUpdates =
          Array.isArray(validation.data.updates) &&
          validation.data.updates.length > 0;
        const hasTaskId =
          typeof validation.data.task_id === "string" &&
          validation.data.task_id.trim().length > 0;
        if (!hasUpdates && !hasTaskId) {
          return {
            error: `Action #${idx + 1} (${label}): update_task requires a non-empty updates[] array or task_id.`,
          };
        }
      } else if (toolName === "complete_task") {
        const hasIds =
          Array.isArray(validation.data.task_ids) &&
          validation.data.task_ids.length > 0;
        const hasId =
          typeof validation.data.task_id === "string" &&
          validation.data.task_id.trim().length > 0;
        if (!hasIds && !hasId) {
          return {
            error: `Action #${idx + 1} (${label}): complete_task requires task_id or non-empty task_ids[].`,
          };
        }
      } else if (toolName === "delete_task") {
        const hasIds =
          Array.isArray(validation.data.task_ids) &&
          validation.data.task_ids.length > 0;
        const hasId =
          typeof validation.data.task_id === "string" &&
          validation.data.task_id.trim().length > 0;
        if (!hasIds && !hasId) {
          return {
            error: `Action #${idx + 1} (${label}): delete_task requires task_id or non-empty task_ids[].`,
          };
        }
      } else if (
        toolName === "manage_project" &&
        validation.data.action === "delete" &&
        !(
          typeof validation.data.project_id === "string" &&
          validation.data.project_id.trim()
        )
      ) {
        return {
          error: `Action #${idx + 1} (${label}): manage_project delete requires project_id.`,
        };
      } else if (toolName === "plan_tasks_for_today") {
        const hasIds =
          Array.isArray(validation.data.task_ids) &&
          validation.data.task_ids.length > 0;
        if (!hasIds) {
          return {
            error: `Action #${idx + 1} (${label}): plan_tasks_for_today requires a non-empty task_ids[] array.`,
          };
        }
      }

      validatedActions.push({
        id:
          typeof a.id === "string" && a.id.trim()
            ? a.id.trim()
            : `act_${idx + 1}`,
        label,
        ...(typeof a.detail === "string" && a.detail.trim()
          ? { detail: a.detail.trim() }
          : {}),
        tool: toolName,
        args: validation.data,
        checked: true,
        status: "pending" as const,
      });
    }

    // Safety guard: when destructive actions are mixed with non-destructive actions
    // in the same proposal, uncheck destructive rows by default so a user approving a
    // routine plan cannot accidentally apply a sneaky delete.
    const isDestructive = (a: {
      tool: string;
      args: Record<string, unknown>;
    }): boolean =>
      a.tool === "delete_task" ||
      (a.tool === "manage_project" && a.args.action === "delete");
    const hasNonDestructive = validatedActions.some((a) => !isDestructive(a));
    if (hasNonDestructive) {
      for (const a of validatedActions) {
        if (isDestructive(a)) {
          a.checked = false;
        }
      }
    }

    const now = Date.now();
    const proposal = {
      id: `prop_${now}_${Math.random().toString(36).slice(2, 6)}`,
      summary: toStr(args.summary, "Proposed plan").trim(),
      status: "pending" as const,
      actions: validatedActions,
    };
    return {
      proposed: true,
      count: proposal.actions.length,
      // Echo what was queued so the model gets confirmation its args parsed.
      actions: validatedActions.map((a) => ({ tool: a.tool, label: a.label })),
      _proposal: proposal,
      _targetTitle: proposal.summary,
    };
  },

  async get_repeating_tasks(_args, host) {
    if (typeof host.workspace.getAppState !== "function") {
      return {
        error:
          "getAppState is not supported on this Super Productivity version.",
      };
    }
    const appState = await host.workspace.getAppState();
    const cfgs = appState?.taskRepeatCfgs as
      | {
          ids?: string[];
          entities?: Record<string, Record<string, unknown>>;
        }
      | undefined;
    if (!cfgs) return [];
    const list: Array<Record<string, unknown>> = Array.isArray(cfgs.ids)
      ? cfgs.ids
          .map((id) => cfgs.entities?.[id])
          .filter((c): c is Record<string, unknown> => Boolean(c))
      : (Object.values(cfgs.entities || cfgs || {}) as Array<
          Record<string, unknown>
        >);
    return list.map((cfg) => ({
      id: cfg.id,
      title: cfg.title,
      quickSetting: cfg.quickSetting,
      repeatCycle: cfg.repeatCycle,
      repeatEvery: cfg.repeatEvery,
      startDate: cfg.startDate,
      repeatUntilDay: cfg.repeatUntilDay || null,
      isPaused: Boolean(cfg.isPaused),
    }));
  },

  async manage_repeating_task(args, host) {
    if (args.action === "create") {
      if (!args.task_id)
        return { error: "task_id is required to create a repeating task." };
      if (typeof host.workspace.addTaskRepeatCfg !== "function") {
        return {
          error:
            "addTaskRepeatCfg is not supported on this Super Productivity version.",
        };
      }
      const schedule = buildRepeatSchedule(args);
      const taskId = toStr(args.task_id);
      const cfgId =
        Object.keys(schedule).length > 0
          ? await host.workspace.addTaskRepeatCfg(taskId, schedule)
          : await host.workspace.addTaskRepeatCfg(taskId);
      return {
        success: true,
        repeat_cfg_id: cfgId,
        _targetTitle: taskId,
      };
    }
    if (args.action === "update") {
      if (!args.repeat_cfg_id)
        return {
          error: "repeat_cfg_id is required to update a repeating task.",
        };
      if (typeof host.workspace.updateTaskRepeatCfg !== "function") {
        return {
          error:
            "updateTaskRepeatCfg is not supported on this Super Productivity version.",
        };
      }
      const updates = buildRepeatSchedule(args);
      const cfgId = toStr(args.repeat_cfg_id);
      let prevSnapshot: Record<string, unknown> | null = null;
      if (
        Object.keys(updates).length > 0 &&
        typeof host.workspace.getAppState === "function"
      ) {
        try {
          const appState = await host.workspace.getAppState();
          const cfgs = appState?.taskRepeatCfgs as
            | { entities?: Record<string, Record<string, unknown>> }
            | undefined;
          const existing = cfgs?.entities?.[cfgId];
          if (existing) {
            prevSnapshot = {};
            for (const key of Object.keys(updates)) {
              if (key in existing) {
                prevSnapshot[key] = existing[key];
              } else {
                prevSnapshot[key] = null;
              }
            }
          }
        } catch {}
      }
      await host.workspace.updateTaskRepeatCfg(cfgId, updates);
      return {
        success: true,
        _targetTitle: cfgId,
        ...(prevSnapshot && Object.keys(prevSnapshot).length > 0
          ? {
              _undo: {
                type: "restore_repeat_cfg" as const,
                repeatCfgId: cfgId,
                snapshot: prevSnapshot,
              },
            }
          : {}),
      };
    }
    return { error: "action must be 'create' or 'update'." };
  },

  async get_counters(_args, host) {
    const formatCounter = (c: Record<string, unknown>, today: string) => {
      const countOnDay = (c.countOnDay as Record<string, number>) || {};
      return {
        id: c.id,
        title: c.title,
        type: c.type,
        isEnabled: Boolean(c.isEnabled),
        isOn: Boolean(c.isOn),
        todayValue: countOnDay[today] !== undefined ? countOnDay[today] : 0,
        recentDays: Object.fromEntries(
          Object.entries(countOnDay)
            .sort(([a], [b]) => b.localeCompare(a))
            .slice(0, 14),
        ),
      };
    };

    if (typeof host.workspace.getAllSimpleCounters === "function") {
      const allCounters = await host.workspace.getAllSimpleCounters();
      const today = getLocalTodayStr();
      return (allCounters || []).map((c) => formatCounter(c, today));
    }
    if (typeof host.workspace.getAppState === "function") {
      const appState = await host.workspace.getAppState();
      const rawCounters = appState?.simpleCounters as
        | Record<string, unknown>
        | unknown[];
      let counters: Array<Record<string, unknown>> = [];
      if (Array.isArray(rawCounters)) {
        counters = rawCounters as Array<Record<string, unknown>>;
      } else if (rawCounters && typeof rawCounters === "object") {
        const entities = rawCounters.entities as
          | Record<string, Record<string, unknown>>
          | undefined;
        if (entities && typeof entities === "object") {
          counters = Object.values(entities).filter(Boolean);
        } else {
          counters = Object.values(rawCounters).filter(
            (c): c is Record<string, unknown> =>
              Boolean(c && typeof c === "object"),
          );
        }
      }
      if (counters.length > 0) {
        const today = getLocalTodayStr();
        return counters.map((c) => formatCounter(c, today));
      }
    }
    if (typeof host.workspace.getAllCounters === "function") {
      return await host.workspace.getAllCounters();
    }
    return {
      error:
        "Simple counter APIs are not supported on this Super Productivity version.",
    };
  },

  async update_counter(args, host) {
    const cid = toStr(args.counter_id);
    const numVal = args.value !== undefined ? Number(args.value) : undefined;
    const findExistingCounter = async (): Promise<Record<
      string,
      unknown
    > | null> => {
      try {
        if (typeof host.workspace.getAllSimpleCounters === "function") {
          const all = await host.workspace.getAllSimpleCounters();
          const found = all?.find((c) => c.id === cid);
          if (found) return found;
        }
        if (typeof host.workspace.getAppState === "function") {
          const appState = await host.workspace.getAppState();
          const rawCounters = appState?.simpleCounters as
            | Record<string, unknown>
            | unknown[]
            | undefined;
          if (Array.isArray(rawCounters)) {
            const found = (rawCounters as Array<Record<string, unknown>>).find(
              (c) => c.id === cid,
            );
            if (found) return found;
          } else if (rawCounters && typeof rawCounters === "object") {
            const entities = rawCounters.entities as
              | Record<string, Record<string, unknown>>
              | undefined;
            if (entities?.[cid]) return entities[cid];
          }
        }
      } catch {}
      return null;
    };
    const existing = await findExistingCounter();
    const existingCountOnDay =
      (existing?.countOnDay as Record<string, number> | undefined) ?? undefined;
    const today = getLocalTodayStr();

    switch (args.action) {
      case "set_today": {
        const prevVal = existingCountOnDay?.[today];
        if (typeof host.workspace.setSimpleCounterToday === "function") {
          await host.workspace.setSimpleCounterToday(cid, numVal ?? 0);
        } else if (typeof host.workspace.setCounter === "function") {
          await host.workspace.setCounter(cid, numVal ?? 0);
        } else {
          return { error: "setSimpleCounterToday not supported" };
        }
        return {
          success: true,
          _targetTitle: `${cid} = ${numVal ?? 0}`,
          ...(existing
            ? {
                _undo: {
                  type: "restore_counter" as const,
                  counterId: cid,
                  action: "set_today" as const,
                  value: typeof prevVal === "number" ? prevVal : 0,
                },
              }
            : {}),
        };
      }

      case "set_date": {
        if (typeof host.workspace.setSimpleCounterDate !== "function") {
          return { error: "setSimpleCounterDate not supported" };
        }
        const targetDate = toStr(args.date, today);
        const prevVal = existingCountOnDay?.[targetDate];
        await host.workspace.setSimpleCounterDate(cid, targetDate, numVal ?? 0);
        return {
          success: true,
          _targetTitle: `${cid} (${targetDate})`,
          ...(existing
            ? {
                _undo: {
                  type: "restore_counter" as const,
                  counterId: cid,
                  action: "set_date" as const,
                  date: targetDate,
                  value: typeof prevVal === "number" ? prevVal : 0,
                },
              }
            : {}),
        };
      }

      case "increment": {
        if (typeof host.workspace.incrementCounter !== "function") {
          return { error: "incrementCounter not supported" };
        }
        const prevVal = existingCountOnDay?.[today];
        const nextVal = await host.workspace.incrementCounter(cid, numVal ?? 1);
        return {
          success: true,
          value: nextVal,
          _targetTitle: cid,
          ...(existing
            ? {
                _undo: {
                  type: "restore_counter" as const,
                  counterId: cid,
                  action: "set_today" as const,
                  value:
                    typeof prevVal === "number"
                      ? prevVal
                      : Math.max(0, nextVal - (numVal ?? 1)),
                },
              }
            : {}),
        };
      }

      case "decrement": {
        if (typeof host.workspace.decrementCounter !== "function") {
          return { error: "decrementCounter not supported" };
        }
        const prevVal = existingCountOnDay?.[today];
        const nextVal = await host.workspace.decrementCounter(cid, numVal ?? 1);
        return {
          success: true,
          value: nextVal,
          _targetTitle: cid,
          ...(existing
            ? {
                _undo: {
                  type: "restore_counter" as const,
                  counterId: cid,
                  action: "set_today" as const,
                  value:
                    typeof prevVal === "number"
                      ? prevVal
                      : nextVal + (numVal ?? 1),
                },
              }
            : {}),
        };
      }

      case "toggle": {
        if (typeof host.workspace.toggleSimpleCounter !== "function") {
          return { error: "toggleSimpleCounter not supported" };
        }
        await host.workspace.toggleSimpleCounter(cid);
        return {
          success: true,
          _targetTitle: cid,
          _undo: {
            type: "restore_counter" as const,
            counterId: cid,
            action: "toggle" as const,
          },
        };
      }

      case "update_meta": {
        if (typeof host.workspace.updateSimpleCounter !== "function") {
          return { error: "updateSimpleCounter not supported" };
        }
        const prevSnapshot: Record<string, unknown> = {};
        if (existing) {
          if (args.title !== undefined) {
            prevSnapshot.title = existing.title ?? "";
          }
          if (args.is_enabled !== undefined) {
            prevSnapshot.isEnabled = Boolean(existing.isEnabled);
          }
        }
        const patch: Record<string, unknown> = {};
        if (args.title !== undefined) patch.title = args.title;
        if (args.is_enabled !== undefined) patch.isEnabled = args.is_enabled;
        await host.workspace.updateSimpleCounter(cid, patch);
        return {
          success: true,
          _targetTitle: toStr(args.title) || cid,
          ...(Object.keys(prevSnapshot).length > 0
            ? {
                _undo: {
                  type: "restore_counter" as const,
                  counterId: cid,
                  action: "meta" as const,
                  snapshot: prevSnapshot,
                },
              }
            : {}),
        };
      }

      default:
        return { error: `Unknown counter action: ${toStr(args.action)}` };
    }
  },
};
