// ==================== HOST ADAPTER (SUPER PRODUCTIVITY / FUTURE OBSIDIAN) ====================
import type { BatchUpdateResult, Task } from "@super-productivity/plugin-api";
import type { DayContext } from "./date.ts";
import type { SpTask } from "./types.ts";

interface SpSelectedTask extends SpTask {
  subTasks?: Array<{ id: string; title: string; isDone: boolean }>;
}

interface SpActiveWorkContext {
  id: string;
  type: "PROJECT" | "TAG" | "TODAY";
  title: string;
  taskIds?: string[];
}

export type SpExtendedPluginAPI = PluginAPI & {
  getSelectedTask?: () => Promise<SpSelectedTask | null>;
  getActiveWorkContext?: () => Promise<SpActiveWorkContext | null>;
  getDayContext?: () => Promise<DayContext | null>;
  startTracking?: (taskId: string) => Promise<void>;
  stopTracking?: () => Promise<void>;
  openProject?: (projectId: string) => Promise<void>;
  selectTask?: (taskId: string) => Promise<void>;
  deleteProject?: (projectId: string) => Promise<void>;
  listSyncedDataKeys?: (prefix?: string) => Promise<string[]>;
  onReady?: (cb: () => void) => void;
  getAllSimpleCounters?: () => Promise<Array<Record<string, unknown>>>;
  setSimpleCounterToday?: (id: string, val: number) => Promise<void>;
  setSimpleCounterDate?: (
    id: string,
    date: string,
    val: number,
  ) => Promise<void>;
  toggleSimpleCounter?: (id: string) => Promise<void>;
  updateSimpleCounter?: (
    id: string,
    patch: Record<string, unknown>,
  ) => Promise<void>;
  downloadFile?: (name: string, data: string) => Promise<void>;
};

type HostWorkspaceEvent = {
  type:
    | "data-changed"
    | "day-change"
    | "work-context-change"
    | "current-task-change";
  taskId?: string | null;
};

export interface HostAdapter {
  rawPluginApi?: PluginAPI;
  events?: {
    subscribe: (listener: (ev: HostWorkspaceEvent) => void) => () => void;
  };
  storage: {
    get: (key?: string) => Promise<string | null>;
    set: (value: string, key?: string) => Promise<void>;
    listKeys: (prefix?: string) => Promise<string[]>;
  };
  secrets: {
    get: (key: string) => Promise<string | null>;
    set: (key: string, value: string) => Promise<void>;
    delete: (key: string) => Promise<void>;
  };
  /** True when secrets are backed by a live host secret store (e.g. IPC bridge). */
  secretsAvailable?: boolean;
  http: {
    fetch: typeof fetch;
  };
  ui: {
    showSnack: (msg: string, type?: "SUCCESS" | "ERROR" | "INFO") => void;
    notify: (title: string, body: string) => Promise<void>;
    confirm: (
      title: string,
      htmlContent: string,
      confirmLabel: string,
    ) => Promise<boolean>;
  };
  workspace: {
    getTasks: () => Promise<SpTask[]>;
    getArchivedTasks?: () => Promise<SpTask[]>;
    getSelectedTask: () => Promise<SpSelectedTask | null>;
    getActiveWorkContext: () => Promise<SpActiveWorkContext | null>;
    getDayContext: () => Promise<DayContext | null>;
    getAllProjects: () => ReturnType<PluginAPI["getAllProjects"]>;
    getProjectTree?: () => Promise<unknown[]>;
    moveProjectsToFolders?: (moves: unknown[]) => Promise<void>;
    getAllTags: () => ReturnType<PluginAPI["getAllTags"]>;
    addTask: (data: Parameters<PluginAPI["addTask"]>[0]) => Promise<string>;
    updateTask: (
      taskId: string,
      updates: Partial<Task> & Record<string, unknown>,
      opts?: { isIgnoreShortSyntax?: boolean },
    ) => Promise<void>;
    deleteTask: (taskId: string) => Promise<void>;
    addProject?: (
      data: Parameters<PluginAPI["addProject"]>[0],
    ) => Promise<string>;
    updateProject?: (
      projectId: string,
      updates: Parameters<PluginAPI["updateProject"]>[1],
    ) => Promise<void>;
    deleteProject?: (projectId: string) => Promise<void>;
    addTag?: (data: Parameters<PluginAPI["addTag"]>[0]) => Promise<string>;
    updateTag?: (
      tagId: string,
      updates: Parameters<PluginAPI["updateTag"]>[1],
    ) => Promise<void>;
    batchUpdateForProject?: (
      params: Parameters<PluginAPI["batchUpdateForProject"]>[0],
    ) => Promise<BatchUpdateResult>;
    reorderTasks?: (
      taskIds: string[],
      contextId: string,
      contextType: "project" | "task",
    ) => Promise<void>;
    startTracking?: (taskId: string) => Promise<void>;
    stopTracking?: () => Promise<void>;
    openProject?: (projectId: string) => Promise<void>;
    selectTask?: (taskId: string) => Promise<void>;
    dispatchAction?: (
      action: Parameters<PluginAPI["dispatchAction"]>[0],
    ) => void;
    getAppState?: () => Promise<Record<string, unknown> | null>;
    addTaskRepeatCfg?: (
      taskId: string,
      schedule?: Record<string, unknown>,
    ) => Promise<string>;
    updateTaskRepeatCfg?: (
      repeatCfgId: string,
      updates: Record<string, unknown>,
    ) => Promise<void>;
    getAllSimpleCounters?: () => Promise<Array<Record<string, unknown>>>;
    getAllCounters?: () => Promise<unknown>;
    setSimpleCounterToday?: (id: string, val: number) => Promise<void>;
    setCounter?: (id: string, val: number) => Promise<void>;
    setSimpleCounterDate?: (
      id: string,
      date: string,
      val: number,
    ) => Promise<void>;
    incrementCounter?: (id: string, val?: number) => Promise<number>;
    decrementCounter?: (id: string, val?: number) => Promise<number>;
    toggleSimpleCounter?: (id: string) => Promise<void>;
    updateSimpleCounter?: (
      id: string,
      patch: Record<string, unknown>,
    ) => Promise<void>;
    downloadFile?: (name: string, data: string) => Promise<void>;
  };
}

export function isHostAdapter(value: unknown): value is HostAdapter {
  return Boolean(
    value &&
    typeof value === "object" &&
    "storage" in value &&
    "workspace" in value &&
    "secrets" in value,
  );
}

export function resolveHostAdapter(
  apiOrHost: PluginAPI | HostAdapter,
  fetchImpl: typeof fetch = fetch,
): HostAdapter {
  return isHostAdapter(apiOrHost)
    ? apiOrHost
    : createSpHostAdapter(apiOrHost, fetchImpl);
}

let activeHost: HostAdapter | null = null;

export function setActiveHost(host: HostAdapter | null): void {
  activeHost = host;
}

export function getActiveHost(): HostAdapter | null {
  if (activeHost) return activeHost;
  if (typeof PluginAPI !== "undefined" && PluginAPI) {
    return createSpHostAdapter(PluginAPI);
  }
  return null;
}

export function createSpHostAdapter(
  rawApi: PluginAPI,
  fetchImpl: typeof fetch = fetch,
): HostAdapter {
  const api = rawApi as SpExtendedPluginAPI;
  const workspace: HostAdapter["workspace"] = {
    getTasks: async () => (await api.getTasks()) as SpTask[],
    getSelectedTask: async () =>
      typeof api.getSelectedTask === "function"
        ? await api.getSelectedTask()
        : null,
    getActiveWorkContext: async () =>
      typeof api.getActiveWorkContext === "function"
        ? await api.getActiveWorkContext()
        : null,
    getDayContext: async () =>
      typeof api.getDayContext === "function"
        ? await api.getDayContext()
        : null,
    getAllProjects: () => api.getAllProjects(),
    getAllTags: () => api.getAllTags(),
    addTask: (data) => api.addTask(data),
    updateTask: (taskId, updates, opts) =>
      (
        api.updateTask as (
          id: string,
          u: Record<string, unknown>,
          o?: { isIgnoreShortSyntax?: boolean },
        ) => Promise<void>
      )(taskId, updates, opts),
    deleteTask: (taskId) => api.deleteTask(taskId),
  };

  if (typeof api.getArchivedTasks === "function") {
    workspace.getArchivedTasks = async () =>
      (await api.getArchivedTasks()) as SpTask[];
  }
  if (typeof api.addProject === "function") {
    workspace.addProject = (data) => api.addProject(data);
  }
  if (typeof api.updateProject === "function") {
    workspace.updateProject = (projectId, updates) =>
      api.updateProject(projectId, updates);
  }
  if (typeof api.deleteProject === "function") {
    const deleteProject = api.deleteProject.bind(api);
    workspace.deleteProject = (projectId) => deleteProject(projectId);
  }
  if (typeof api.addTag === "function") {
    workspace.addTag = (data) => api.addTag(data);
  }
  if (typeof api.updateTag === "function") {
    workspace.updateTag = (tagId, updates) => api.updateTag(tagId, updates);
  }
  if (typeof api.batchUpdateForProject === "function") {
    workspace.batchUpdateForProject = (params) =>
      api.batchUpdateForProject(params);
  }
  if (typeof api.reorderTasks === "function") {
    workspace.reorderTasks = (taskIds, contextId, contextType) =>
      api.reorderTasks(taskIds, contextId, contextType);
  }
  if (typeof api.startTracking === "function") {
    const startTracking = api.startTracking.bind(api);
    workspace.startTracking = (taskId) => startTracking(taskId);
  }
  if (typeof api.stopTracking === "function") {
    const stopTracking = api.stopTracking.bind(api);
    workspace.stopTracking = () => stopTracking();
  }
  if (typeof api.openProject === "function") {
    const openProject = api.openProject.bind(api);
    workspace.openProject = (projectId) => openProject(projectId);
  }
  if (typeof api.selectTask === "function") {
    const selectTask = api.selectTask.bind(api);
    workspace.selectTask = (taskId) => selectTask(taskId);
  }
  if (typeof api.dispatchAction === "function") {
    workspace.dispatchAction = (action) => api.dispatchAction(action);
  }
  if (typeof api.getAppState === "function") {
    workspace.getAppState = async () =>
      (await api.getAppState()) as unknown as Record<string, unknown> | null;
  }
  if (typeof api.addTaskRepeatCfg === "function") {
    workspace.addTaskRepeatCfg = (taskId, schedule) =>
      schedule !== undefined
        ? api.addTaskRepeatCfg(
            taskId,
            schedule as Parameters<PluginAPI["addTaskRepeatCfg"]>[1],
          )
        : api.addTaskRepeatCfg(taskId);
  }
  if (typeof api.updateTaskRepeatCfg === "function") {
    workspace.updateTaskRepeatCfg = (repeatCfgId, updates) =>
      api.updateTaskRepeatCfg(
        repeatCfgId,
        updates as Parameters<PluginAPI["updateTaskRepeatCfg"]>[1],
      );
  }
  if (typeof api.getAllSimpleCounters === "function") {
    const getAllSimpleCounters = api.getAllSimpleCounters.bind(api);
    workspace.getAllSimpleCounters = () => getAllSimpleCounters();
  }
  const maybeMasterApi = api as unknown as {
    getProjectTree?: () => Promise<unknown[]>;
    moveProjectsToFolders?: (moves: unknown[]) => Promise<void>;
  };
  if (typeof maybeMasterApi.getProjectTree === "function") {
    const getProjectTree = maybeMasterApi.getProjectTree.bind(api);
    workspace.getProjectTree = () => getProjectTree();
  }
  if (typeof maybeMasterApi.moveProjectsToFolders === "function") {
    const moveProjectsToFolders =
      maybeMasterApi.moveProjectsToFolders.bind(api);
    workspace.moveProjectsToFolders = (moves) => moveProjectsToFolders(moves);
  }
  if (typeof api.getAllCounters === "function") {
    workspace.getAllCounters = () => api.getAllCounters();
  }
  if (typeof api.setSimpleCounterToday === "function") {
    const setSimpleCounterToday = api.setSimpleCounterToday.bind(api);
    workspace.setSimpleCounterToday = (id, val) =>
      setSimpleCounterToday(id, val);
  }
  if (typeof api.setCounter === "function") {
    workspace.setCounter = (id, val) => api.setCounter(id, val);
  }
  if (typeof api.setSimpleCounterDate === "function") {
    const setSimpleCounterDate = api.setSimpleCounterDate.bind(api);
    workspace.setSimpleCounterDate = (id, date, val) =>
      setSimpleCounterDate(id, date, val);
  }
  if (typeof api.incrementCounter === "function") {
    workspace.incrementCounter = (id, val) => api.incrementCounter(id, val);
  }
  if (typeof api.decrementCounter === "function") {
    workspace.decrementCounter = (id, val) => api.decrementCounter(id, val);
  }
  if (typeof api.toggleSimpleCounter === "function") {
    const toggleSimpleCounter = api.toggleSimpleCounter.bind(api);
    workspace.toggleSimpleCounter = (id) => toggleSimpleCounter(id);
  }
  if (typeof api.updateSimpleCounter === "function") {
    const updateSimpleCounter = api.updateSimpleCounter.bind(api);
    workspace.updateSimpleCounter = (id, patch) =>
      updateSimpleCounter(id, patch);
  }
  if (typeof api.downloadFile === "function") {
    const downloadFile = api.downloadFile.bind(api);
    workspace.downloadFile = (name, data) => downloadFile(name, data);
  }

  return {
    rawPluginApi: rawApi,
    storage: {
      get: async (key?: string) => {
        const res = await (
          api.loadSyncedData as (
            k?: string,
          ) => Promise<string | null | undefined>
        )(key);
        return res ?? null;
      },
      set: async (value: string, key?: string) => {
        await (
          api.persistDataSynced as (v: string, k?: string) => Promise<void>
        )(value, key);
      },
      listKeys: async (prefix = "") => {
        if (typeof api.listSyncedDataKeys === "function") {
          return await api.listSyncedDataKeys(prefix);
        }
        return [];
      },
    },
    secrets: {
      get: async (key: string) => {
        if (typeof api.getSecret !== "function") return null;
        return (await api.getSecret(key)) ?? null;
      },
      set: async (key: string, value: string) => {
        if (typeof api.setSecret === "function") {
          await api.setSecret(key, value);
        }
      },
      delete: async (key: string) => {
        if (typeof api.deleteSecret === "function") {
          await api.deleteSecret(key);
        }
      },
    },
    http: {
      fetch: fetchImpl,
    },
    ui: {
      showSnack: (msg: string, type = "INFO") => {
        if (typeof api.showSnack === "function") {
          api.showSnack({ msg, type: type === "ERROR" ? "ERROR" : "SUCCESS" });
        }
      },
      notify: async (title: string, body: string) => {
        if (typeof api.notify === "function") {
          await api.notify({ title, body });
        }
      },
      confirm: async (title, htmlContent, confirmLabel) => {
        if (typeof api.openDialog === "function") {
          const res = await api.openDialog({
            title,
            htmlContent,
            buttons: [
              { label: "Cancel" },
              { label: confirmLabel, color: "warn", raised: true },
            ],
          });
          return res === confirmLabel;
        }
        if (typeof globalThis.confirm === "function") {
          return globalThis.confirm(title);
        }
        return false;
      },
    },
    workspace,
  };
}
