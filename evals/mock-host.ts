import type { Project, Tag, Task } from "@super-productivity/plugin-api";
import { getLocalTodayStr } from "../src/date.ts";
import type { HostAdapter } from "../src/host-adapter.ts";
import { setMemoryAccessor } from "../src/tools.ts";
import type { SpTask } from "../src/types.ts";
import type { EvalWorkspaceState } from "./types.ts";

interface HttpMetricsCollector {
  requests: number;
  errors: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  cost: number;
  hasCost: boolean;
  latenciesMs: number[];
  reset: () => void;
}

function createHttpMetricsCollector(): HttpMetricsCollector {
  const collector: HttpMetricsCollector = {
    requests: 0,
    errors: 0,
    promptTokens: 0,
    completionTokens: 0,
    cachedTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    cost: 0,
    hasCost: false,
    latenciesMs: [],
    reset() {
      collector.requests = 0;
      collector.errors = 0;
      collector.promptTokens = 0;
      collector.completionTokens = 0;
      collector.cachedTokens = 0;
      collector.reasoningTokens = 0;
      collector.totalTokens = 0;
      collector.cost = 0;
      collector.hasCost = false;
      collector.latenciesMs = [];
    },
  };
  return collector;
}

function recordUsagePayload(
  collector: HttpMetricsCollector,
  usage: Record<string, unknown>,
): void {
  const pt = Number(usage.prompt_tokens ?? usage.promptTokens ?? 0);
  const ct = Number(usage.completion_tokens ?? usage.completionTokens ?? 0);
  const tt = Number(usage.total_tokens ?? usage.totalTokens ?? pt + ct);
  const pDetails =
    usage.prompt_tokens_details &&
    typeof usage.prompt_tokens_details === "object"
      ? (usage.prompt_tokens_details as Record<string, unknown>)
      : null;
  const cached = Number(
    pDetails?.cached_tokens ?? usage.cached_tokens ?? usage.cachedTokens ?? 0,
  );
  const cDetails =
    usage.completion_tokens_details &&
    typeof usage.completion_tokens_details === "object"
      ? (usage.completion_tokens_details as Record<string, unknown>)
      : null;
  const reasoning = Number(
    cDetails?.reasoning_tokens ?? usage.reasoning_tokens ?? 0,
  );
  if (Number.isFinite(pt)) collector.promptTokens += pt;
  if (Number.isFinite(ct)) collector.completionTokens += ct;
  if (Number.isFinite(tt)) collector.totalTokens += tt;
  if (Number.isFinite(cached)) collector.cachedTokens += cached;
  if (Number.isFinite(reasoning)) collector.reasoningTokens += reasoning;
  const cost = Number(usage.cost);
  if (
    usage.cost !== undefined &&
    usage.cost !== null &&
    Number.isFinite(cost)
  ) {
    collector.cost += cost;
    collector.hasCost = true;
  }
}

function createInstrumentedFetch(
  collector: HttpMetricsCollector,
  baseFetch: typeof fetch = fetch,
): typeof fetch {
  return async (input, init) => {
    const start = performance.now();
    collector.requests++;
    try {
      const resp = await baseFetch(input, init);
      const elapsed = performance.now() - start;
      collector.latenciesMs.push(elapsed);
      if (!resp.ok) {
        collector.errors++;
        return resp;
      }
      const contentType = resp.headers.get("content-type") || "";
      if (contentType.includes("text/event-stream")) {
        // Clone and scan SSE stream without blocking caller's stream consumption.
        const clone = resp.clone();
        void clone
          .text()
          .then((text) => {
            const lines = text.split(/\r?\n/);
            for (const line of lines) {
              if (!line.startsWith("data:")) continue;
              const data = line.slice(5).trim();
              if (!data || data === "[DONE]") continue;
              try {
                const parsed = JSON.parse(data) as Record<string, unknown>;
                if (parsed.usage && typeof parsed.usage === "object") {
                  recordUsagePayload(
                    collector,
                    parsed.usage as Record<string, unknown>,
                  );
                }
              } catch {
                // Ignore malformed SSE chunks
              }
            }
          })
          .catch(() => {});
        return resp;
      }
      if (contentType.includes("application/json")) {
        const clone = resp.clone();
        try {
          const parsed = (await clone.json()) as Record<string, unknown>;
          if (parsed.usage && typeof parsed.usage === "object") {
            recordUsagePayload(
              collector,
              parsed.usage as Record<string, unknown>,
            );
          }
        } catch {
          // Ignore JSON parse errors on clone
        }
      }
      return resp;
    } catch (err) {
      collector.errors++;
      collector.latenciesMs.push(performance.now() - start);
      throw err;
    }
  };
}

function cloneState(state: EvalWorkspaceState): EvalWorkspaceState {
  return structuredClone(state);
}

export interface EvalMockHostHandle {
  host: HostAdapter;
  collector: HttpMetricsCollector;
  getState: () => EvalWorkspaceState;
  getInitialState: () => EvalWorkspaceState;
  getMemory: () => string;
}

export function createEvalMockHost(
  seed?: Partial<EvalWorkspaceState>,
  options?: {
    fetchImpl?: typeof fetch;
    todayStr?: string;
    autoConfirm?: boolean;
  },
): EvalMockHostHandle {
  const todayStr = seed?.todayStr ?? options?.todayStr ?? getLocalTodayStr();
  const state: EvalWorkspaceState = {
    tasks: structuredClone(seed?.tasks ?? []),
    archivedTasks: structuredClone(seed?.archivedTasks ?? []),
    projects: structuredClone(seed?.projects ?? []),
    tags: structuredClone(seed?.tags ?? []),
    selectedTaskId: seed?.selectedTaskId ?? null,
    activeWorkContext: seed?.activeWorkContext
      ? structuredClone(seed.activeWorkContext)
      : {
          id: "TODAY",
          type: "TODAY",
          title: "Today",
          taskIds: (seed?.tasks ?? []).map((t) => t.id),
        },
    memory: seed?.memory ?? "",
    todayStr,
    created: [],
    updated: [],
    deleted: [],
    repeatCfgs: structuredClone(seed?.repeatCfgs ?? []),
    counters: structuredClone(seed?.counters ?? []),
    trackedTaskId: seed?.trackedTaskId ?? null,
  };
  const initialState = cloneState(state);

  const synced = new Map<string, string>();
  const secrets = new Map<string, string>();
  const collector = createHttpMetricsCollector();
  const instrumentedFetch = createInstrumentedFetch(
    collector,
    options?.fetchImpl ?? fetch,
  );

  const findTask = (taskId: string): SpTask | undefined =>
    state.tasks.find((t) => t.id === taskId);

  const enforceUpdateTraps = (
    taskId: string,
    updates: Record<string, unknown>,
  ): void => {
    if ("remindAt" in updates && updates.remindAt === null) {
      throw new Error(
        "invalid type on $input.remindAt, expect to be (number | undefined)",
      );
    }
    const existing = findTask(taskId);
    if (
      existing?.parentId &&
      "projectId" in updates &&
      updates.projectId !== undefined &&
      updates.projectId !== existing.projectId
    ) {
      throw new Error(
        "Subtasks cannot be moved directly. Move the parent task instead.",
      );
    }
  };

  const applyTaskPatch = (
    taskId: string,
    updates: Partial<Task> & Record<string, unknown>,
  ): void => {
    enforceUpdateTraps(taskId, updates);
    state.updated.push({ id: taskId, patch: { ...updates } });
    const existing = findTask(taskId);
    if (!existing) return;
    Object.assign(existing, updates);
    if ("projectId" in updates && typeof updates.projectId === "string") {
      for (const t of state.tasks) {
        if (t.parentId === taskId) {
          t.projectId = updates.projectId;
        }
      }
    }
    if (updates.isDone === true && !existing.doneOn) {
      existing.doneOn = Date.now();
    }
  };

  const host: HostAdapter = {
    storage: {
      get: async (key?: string) => (key ? (synced.get(key) ?? null) : null),
      set: async (value: string, key?: string) => {
        if (key) synced.set(key, value);
      },
      listKeys: async (prefix?: string) => {
        const p = prefix ?? "";
        return [...synced.keys()].filter((k) => k.startsWith(p));
      },
    },
    secrets: {
      get: async (key: string) => secrets.get(key) ?? null,
      set: async (key: string, value: string) => {
        secrets.set(key, value);
      },
      delete: async (key: string) => {
        secrets.delete(key);
      },
    },
    http: {
      fetch: instrumentedFetch,
    },
    ui: {
      showSnack: () => {},
      notify: async () => {},
      confirm: async (
        _title: string,
        _htmlContent: string,
        _confirmLabel: string,
      ) => options?.autoConfirm ?? false,
    },
    workspace: {
      getTasks: async () => state.tasks.map((t) => ({ ...t })),
      getArchivedTasks: async () => state.archivedTasks.map((t) => ({ ...t })),
      getSelectedTask: async () => {
        if (!state.selectedTaskId) return null;
        const found = findTask(state.selectedTaskId);
        if (!found) return null;
        const subTasks = state.tasks
          .filter((t) => t.parentId === found.id)
          .map((st) => ({ id: st.id, title: st.title, isDone: st.isDone }));
        return { ...found, subTasks };
      },
      getActiveWorkContext: async () => state.activeWorkContext,
      getDayContext: async () => ({
        todayStr: state.todayStr,
        startOfNextDayDiffMs: 0,
      }),
      getAllProjects: async () =>
        state.projects.map((p) => ({ ...p })) as Awaited<
          ReturnType<HostAdapter["workspace"]["getAllProjects"]>
        >,
      getAllTags: async () =>
        state.tags.map((t) => ({ ...t })) as Awaited<
          ReturnType<HostAdapter["workspace"]["getAllTags"]>
        >,
      addTask: async (data) => {
        const raw = data as unknown as Record<string, unknown>;
        if ("remindAt" in raw && raw.remindAt === null) {
          throw new Error(
            "invalid type on $input.remindAt, expect to be (number | undefined)",
          );
        }
        const id = `created_${state.created.length + 1}`;
        state.created.push({ id, ...raw });
        const newTask: SpTask = {
          id,
          title: typeof data.title === "string" ? data.title : "",
          isDone: Boolean(data.isDone),
          projectId: typeof data.projectId === "string" ? data.projectId : "",
          tagIds: Array.isArray(data.tagIds) ? [...data.tagIds] : [],
          subTaskIds: Array.isArray(raw.subTaskIds)
            ? (raw.subTaskIds as string[]).slice()
            : [],
          timeEstimate:
            typeof data.timeEstimate === "number" ? data.timeEstimate : 0,
          timeSpent: typeof raw.timeSpent === "number" ? raw.timeSpent : 0,
          timeSpentOnDay: {},
          created: Date.now(),
          attachments: [],
          ...raw,
        } as SpTask;
        state.tasks.push(newTask);
        if (newTask.parentId) {
          const parent = findTask(newTask.parentId);
          if (parent && !parent.subTaskIds.includes(id)) {
            parent.subTaskIds.push(id);
          }
        }
        return id;
      },
      updateTask: async (taskId, updates) => {
        applyTaskPatch(taskId, updates);
      },
      deleteTask: async (taskId) => {
        state.deleted.push(taskId);
        const idx = state.tasks.findIndex((t) => t.id === taskId);
        if (idx !== -1) {
          state.tasks.splice(idx, 1);
        }
      },
      addProject: async (data) => {
        const id = `proj_${state.projects.length + 1}`;
        const project = {
          id,
          title: data.title,
          taskIds: [],
          backlogTaskIds: [],
          noteIds: [],
          isArchived: false,
          isHiddenFromMenu: false,
          ...data,
        } as unknown as Project;
        state.projects.push(project);
        return id;
      },
      updateProject: async (projectId, updates) => {
        const p = state.projects.find((item) => item.id === projectId);
        if (p) Object.assign(p, updates);
      },
      deleteProject: async (projectId) => {
        const idx = state.projects.findIndex((p) => p.id === projectId);
        if (idx !== -1) state.projects.splice(idx, 1);
      },
      addTag: async (data) => {
        const id = `tag_${state.tags.length + 1}`;
        const tag = {
          id,
          title: data.title,
          taskIds: [],
          ...data,
        } as unknown as Tag;
        state.tags.push(tag);
        return id;
      },
      updateTag: async (tagId, updates) => {
        const tg = state.tags.find((item) => item.id === tagId);
        if (tg) Object.assign(tg, updates);
      },
      batchUpdateForProject: async (params) => {
        const ops = params.operations;
        const createdTaskIds: Record<string, string> = {};
        let opsExecuted = 0;
        for (const op of ops) {
          if (op.type === "update") {
            applyTaskPatch(
              op.taskId,
              op.updates as Partial<Task> & Record<string, unknown>,
            );
            opsExecuted++;
          } else if (op.type === "delete") {
            state.deleted.push(op.taskId);
            const idx = state.tasks.findIndex((t) => t.id === op.taskId);
            if (idx !== -1) state.tasks.splice(idx, 1);
            opsExecuted++;
          }
        }
        return {
          success: true,
          createdTaskIds,
          operationsExecuted: opsExecuted,
        } as unknown as Awaited<
          ReturnType<
            NonNullable<HostAdapter["workspace"]["batchUpdateForProject"]>
          >
        >;
      },
      reorderTasks: async () => {},
      startTracking: async (taskId) => {
        state.trackedTaskId = taskId;
      },
      stopTracking: async () => {
        state.trackedTaskId = null;
      },
      openProject: async () => {},
      selectTask: async (taskId) => {
        state.selectedTaskId = taskId;
      },
      dispatchAction: () => {},
      getAppState: async () => ({
        repeatCfgs: state.repeatCfgs,
      }),
      addTaskRepeatCfg: async (taskId, schedule) => {
        const id = `repeat_${state.repeatCfgs.length + 1}`;
        state.repeatCfgs.push({ id, taskId, ...schedule });
        return id;
      },
      updateTaskRepeatCfg: async (repeatCfgId, updates) => {
        const cfg = state.repeatCfgs.find((c) => c.id === repeatCfgId);
        if (cfg) Object.assign(cfg, updates);
      },
      getAllSimpleCounters: async () => state.counters.map((c) => ({ ...c })),
      setSimpleCounterToday: async (id, val) => {
        const c = state.counters.find((item) => item.id === id);
        if (c) c.todayValue = val;
      },
      setSimpleCounterDate: async (id, date, val) => {
        const c = state.counters.find((item) => item.id === id);
        if (c) {
          const countOnDay =
            c.countOnDay && typeof c.countOnDay === "object"
              ? (c.countOnDay as Record<string, number>)
              : {};
          countOnDay[date] = val;
          c.countOnDay = countOnDay;
        }
      },
      toggleSimpleCounter: async (id) => {
        const c = state.counters.find((item) => item.id === id);
        if (c) c.isOn = !c.isOn;
      },
      updateSimpleCounter: async (id, patch) => {
        const c = state.counters.find((item) => item.id === id);
        if (c) Object.assign(c, patch);
      },
    },
  };

  setMemoryAccessor(
    {
      get: async () => state.memory,
      set: async (v: string) => {
        state.memory = v;
      },
    },
    host,
  );

  return {
    host,
    collector,
    getState: () => state,
    getInitialState: () => initialState,
    getMemory: () => state.memory,
  };
}
