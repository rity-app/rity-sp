import assert from "node:assert";
import { test } from "vite-plus/test";
import {
  BRIDGE_CHANNEL,
  isHostBridgeMessage,
  isIframeBridgeMessage,
} from "../src/bridge.ts";
import { registerHostFeatures } from "../src/host.ts";
import { createSpHostAdapter } from "../src/host-adapter.ts";
import {
  clearDiagnosticErrors,
  getDiagnosticLogs,
  logDiagnostic,
} from "../src/diagnostics.ts";
import { postToHost } from "../src/state.svelte.ts";

test("host.js bridge: handshake activeRun.steps, WORK_CONTEXT_CHANGE, stop-run, and onUnload cleanup", async () => {
  const g = globalThis as Record<string, unknown>;
  const prevWindow = globalThis.window;
  const prevPluginAPI = g.PluginAPI;
  const prevFetch = globalThis.fetch;

  const windowListeners = new Map<
    string,
    Set<(ev: { data: unknown; source: unknown }) => void | Promise<void>>
  >();
  const hooks = new Map<string, () => void>();
  let unloadCallback: (() => void) | null = null;
  const iframeMessages: Array<Record<string, unknown>> = [];

  const mockIframeSource = {
    closed: false,
    postMessage(payload: Record<string, unknown>) {
      iframeMessages.push(payload);
    },
  };

  g.window = {
    addEventListener(
      type: string,
      fn: (ev: { data: unknown; source: unknown }) => void | Promise<void>,
    ) {
      let set = windowListeners.get(type);
      if (!set) {
        set = new Set();
        windowListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(
      type: string,
      fn: (ev: { data: unknown; source: unknown }) => void | Promise<void>,
    ) {
      windowListeners.get(type)?.delete(fn);
    },
  };

  const configData = {
    provider: "custom",
    baseUrl: "http://127.0.0.1:11434/v1",
    model: "test-model",
    apiKey: "",
    mcpEndpoints: "",
  };
  const syncedStore: Record<string, string> = {
    config: JSON.stringify(configData),
    memory: "",
  };

  g.PluginAPI = {
    Hooks: {
      DATA_CHANGED: "dataChanged",
      DAY_CHANGE: "dayChange",
      WORK_CONTEXT_CHANGE: "workContextChange",
      CURRENT_TASK_CHANGE: "currentTaskChange",
      PERSISTED_DATA_CHANGED: "persistedDataChanged",
    },
    registerHook(name: string, cb: () => void) {
      hooks.set(name, cb);
    },
    onUnload(cb: () => void) {
      unloadCallback = cb;
    },
    loadSyncedData: async (key?: string) =>
      key ? (syncedStore[key] ?? null) : null,
    persistDataSynced: async (val: string, key?: string) => {
      if (key) syncedStore[key] = val;
    },
    removeSyncedData: async (key?: string) => {
      if (key) delete syncedStore[key];
    },
    listSyncedDataKeys: async () => Object.keys(syncedStore),
    getTasks: async () => [],
    getAllProjects: async () => [],
    getAllTags: async () => [],
    getActiveWorkContext: async () => null,
    getDayContext: async () => ({
      todayStr: "2026-12-17",
      startOfNextDayDiffMs: 0,
    }),
  };

  let fetchAborted = false;
  let releaseFetch: (() => void) | null = null;
  let fetchStartedResolve: (() => void) | null = null;
  const fetchStarted = new Promise<void>((r) => {
    fetchStartedResolve = r;
  });

  globalThis.fetch = ((_url: unknown, opts: RequestInit = {}) =>
    new Promise((resolve, reject) => {
      fetchStartedResolve?.();
      if (opts.signal) {
        opts.signal.addEventListener("abort", () => {
          fetchAborted = true;
          const err = new Error("Aborted");
          err.name = "AbortError";
          reject(err);
        });
      }
      releaseFetch = () =>
        resolve({
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "application/json" }),
          json: async () => ({
            choices: [{ message: { role: "assistant", content: "Done" } }],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
        } as unknown as Response);
    })) as typeof fetch;

  try {
    registerHostFeatures();

    const msgListeners = windowListeners.get("message");
    assert.ok(msgListeners && msgListeners.size === 1);
    const dispatchMessage = async (data: Record<string, unknown>) => {
      for (const fn of Array.from(msgListeners)) {
        await fn({ data, source: mockIframeSource });
      }
    };

    // 1. Initial handshake binds iframe source & returns host-state
    await dispatchMessage({ channel: "sp-ai-assistant", type: "handshake" });
    const hostState = iframeMessages.find((m) => m.type === "host-state");
    assert.ok(hostState);
    assert.strictEqual(hostState.activeRun, null);

    // 2. WORK_CONTEXT_CHANGE hook forwards event to iframe
    iframeMessages.length = 0;
    assert.ok(hooks.has("workContextChange"));
    hooks.get("workContextChange")?.();
    assert.ok(
      iframeMessages.some((m) => m.type === "host-work-context-change"),
    );

    // 3. Start a background turn and verify handshake includes activeRun.steps
    iframeMessages.length = 0;
    const convs = {
      activeId: "c1",
      list: [{ id: "c1", title: "Chat", messages: [], updatedAt: 1 }],
    };
    const runPromise = dispatchMessage({
      channel: "sp-ai-assistant",
      type: "run-turn",
      convId: "c1",
      outboundPrompt: "Hello",
      currentMode: "build",
      conversations: convs,
    });
    await fetchStarted;

    // Re-handshake while turn is still running
    await dispatchMessage({ channel: "sp-ai-assistant", type: "handshake" });
    const midRunState = iframeMessages.find(
      (m) => m.type === "host-state" && m.activeRun,
    ) as
      | { activeRun?: { convId: string; status: string; steps: unknown[] } }
      | undefined;
    assert.ok(midRunState?.activeRun);
    assert.strictEqual(midRunState.activeRun.convId, "c1");
    assert.strictEqual(midRunState.activeRun.status, "running");
    assert.ok(Array.isArray(midRunState.activeRun.steps));

    // 4. stop-run aborts active run
    await dispatchMessage({ channel: "sp-ai-assistant", type: "stop-run" });
    await runPromise;
    assert.strictEqual(fetchAborted, true);
    assert.ok(typeof releaseFetch === "function");

    // 5. onUnload cleans up message listener and active run state
    assert.strictEqual(typeof unloadCallback, "function");
    (unloadCallback as unknown as () => void)();
    assert.strictEqual(windowListeners.get("message")?.size, 0);
  } finally {
    if (unloadCallback) (unloadCallback as unknown as () => void)();
    g.window = prevWindow;
    g.PluginAPI = prevPluginAPI;
    globalThis.fetch = prevFetch;
  }
});

test("bridge guards reject cross-origin and mismatched sources while allowing null and same-origin", () => {
  const g = globalThis as Record<string, unknown>;
  const prevWindow = globalThis.window;
  const parentWin = { name: "parent" } as unknown as Window;
  const otherWin = { name: "other" } as unknown as Window;
  const iframeWin = { name: "iframe" } as unknown as Window;
  const sameOrigin = "https://app.super-productivity.test";

  g.window = {
    location: { origin: sameOrigin },
    parent: parentWin,
  };

  try {
    const makeEv = (
      data: unknown,
      origin: string,
      source: unknown,
    ): MessageEvent =>
      ({
        data,
        origin,
        source,
      }) as unknown as MessageEvent;

    const hostPayload = { channel: BRIDGE_CHANNEL, type: "host-data-changed" };
    assert.strictEqual(
      isHostBridgeMessage(makeEv(hostPayload, sameOrigin, parentWin)),
      true,
    );
    assert.strictEqual(
      isHostBridgeMessage(makeEv(hostPayload, "null", parentWin)),
      true,
    );
    assert.strictEqual(
      isHostBridgeMessage(
        makeEv(hostPayload, "https://evil.example", parentWin),
      ),
      false,
    );
    assert.strictEqual(
      isHostBridgeMessage(makeEv(hostPayload, sameOrigin, otherWin)),
      false,
    );

    const iframePayload = { channel: BRIDGE_CHANNEL, type: "stop-run" };
    assert.strictEqual(
      isIframeBridgeMessage(
        makeEv(iframePayload, sameOrigin, iframeWin),
        iframeWin,
      ),
      true,
    );
    assert.strictEqual(
      isIframeBridgeMessage(
        makeEv(iframePayload, "null", iframeWin),
        iframeWin,
      ),
      true,
    );
    assert.strictEqual(
      isIframeBridgeMessage(
        makeEv(iframePayload, "https://evil.example", iframeWin),
        iframeWin,
      ),
      false,
    );
    assert.strictEqual(
      isIframeBridgeMessage(
        makeEv(iframePayload, sameOrigin, otherWin),
        iframeWin,
      ),
      false,
    );
  } finally {
    g.window = prevWindow;
  }
});

test("host.js postToIframe uses iframe origin, falls back to '*' for opaque/file origins, clears on iframe-unload, and coalesces refreshHostConfigAndMcp", async () => {
  const g = globalThis as Record<string, unknown>;
  const prevWindow = globalThis.window;
  const prevPluginAPI = g.PluginAPI;

  const windowListeners = new Map<
    string,
    Set<
      (ev: {
        data: unknown;
        source: unknown;
        origin?: string;
      }) => void | Promise<void>
    >
  >();
  const hooks = new Map<string, () => void>();
  let unloadCallback: (() => void) | null = null;
  const sent: Array<{
    payload: Record<string, unknown>;
    targetOrigin: string;
  }> = [];

  let shouldThrowOnPost = false;
  const mockIframeSource = {
    closed: false,
    postMessage(payload: Record<string, unknown>, targetOrigin: string) {
      if (shouldThrowOnPost) throw new Error("detached");
      sent.push({ payload, targetOrigin });
    },
  };

  let configLoadCount = 0;
  let releaseConfigLoad: () => void = () => {};
  const configLoadGate = new Promise<void>((r) => {
    releaseConfigLoad = r;
  });

  const winObj: Record<string, unknown> = {
    location: { origin: "file://" },
    addEventListener(
      type: string,
      fn: (ev: {
        data: unknown;
        source: unknown;
        origin?: string;
      }) => void | Promise<void>,
    ) {
      let set = windowListeners.get(type);
      if (!set) {
        set = new Set();
        windowListeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener(
      type: string,
      fn: (ev: {
        data: unknown;
        source: unknown;
        origin?: string;
      }) => void | Promise<void>,
    ) {
      windowListeners.get(type)?.delete(fn);
    },
  };
  g.window = winObj;

  g.PluginAPI = {
    Hooks: {
      WORK_CONTEXT_CHANGE: "workContextChange",
    },
    registerHook(name: string, cb: () => void) {
      hooks.set(name, cb);
    },
    onUnload(cb: () => void) {
      unloadCallback = cb;
    },
    loadSyncedData: async (key?: string) => {
      if (key === "config") {
        configLoadCount++;
        await configLoadGate;
        return JSON.stringify({
          provider: "custom",
          baseUrl: "http://127.0.0.1:11434/v1",
          model: "test-model",
          apiKey: "",
          mcpEndpoints: "",
        });
      }
      return null;
    },
    persistDataSynced: async () => {},
    listSyncedDataKeys: async () => [],
    getTasks: async () => [],
    getAllProjects: async () => [],
    getAllTags: async () => [],
    getActiveWorkContext: async () => null,
    getDayContext: async () => ({
      todayStr: "2026-12-21",
      startOfNextDayDiffMs: 0,
    }),
  };

  try {
    registerHostFeatures();
    const msgListeners = windowListeners.get("message");
    assert.ok(msgListeners && msgListeners.size === 1);
    const dispatch = async (data: Record<string, unknown>, origin?: string) => {
      for (const fn of Array.from(msgListeners)) {
        await fn({
          data,
          source: mockIframeSource,
          ...(origin !== undefined ? { origin } : {}),
        });
      }
    };

    // Immediate handshake coalesces with startup refreshHostConfigAndMcp(false)
    await dispatch({ channel: BRIDGE_CHANNEL, type: "handshake" }, "null");
    assert.strictEqual(sent.at(-1)?.targetOrigin, "*");

    await dispatch({ channel: BRIDGE_CHANNEL, type: "handshake" }, "file://");
    assert.strictEqual(sent.at(-1)?.targetOrigin, "*");

    await dispatch({ channel: BRIDGE_CHANNEL, type: "handshake" }, "");
    assert.strictEqual(sent.at(-1)?.targetOrigin, "*");

    // Electron file:// where host window.location.origin is "null" and event.origin is "file://"
    winObj.location = { origin: "null" };
    await dispatch({ channel: BRIDGE_CHANNEL, type: "handshake" }, "file://");
    assert.strictEqual(sent.at(-1)?.targetOrigin, "*");

    // Uses iframe's origin rather than host window.location.origin
    delete winObj.location;
    await dispatch(
      { channel: BRIDGE_CHANNEL, type: "handshake" },
      "https://iframe.super-productivity.test",
    );
    assert.strictEqual(
      sent.at(-1)?.targetOrigin,
      "https://iframe.super-productivity.test",
    );

    releaseConfigLoad();
    await new Promise((r) => setTimeout(r, 10));
    assert.strictEqual(configLoadCount, 1);

    // postMessage throw clears both source ref and origin
    shouldThrowOnPost = true;
    sent.length = 0;
    hooks.get("workContextChange")?.();
    shouldThrowOnPost = false;
    hooks.get("workContextChange")?.();
    assert.strictEqual(sent.length, 0);

    // Re-bind with explicit origin, then verify win.closed clears source & origin
    await dispatch(
      { channel: BRIDGE_CHANNEL, type: "handshake" },
      "https://iframe.super-productivity.test",
    );
    assert.strictEqual(
      sent.at(-1)?.targetOrigin,
      "https://iframe.super-productivity.test",
    );
    mockIframeSource.closed = true;
    sent.length = 0;
    hooks.get("workContextChange")?.();
    mockIframeSource.closed = false;
    hooks.get("workContextChange")?.();
    assert.strictEqual(sent.length, 0);

    // iframe-unload clears both source ref and origin
    await dispatch(
      { channel: BRIDGE_CHANNEL, type: "handshake" },
      "https://iframe.super-productivity.test",
    );
    sent.length = 0;
    await dispatch(
      { channel: BRIDGE_CHANNEL, type: "iframe-unload" },
      "https://iframe.super-productivity.test",
    );
    hooks.get("workContextChange")?.();
    assert.strictEqual(sent.length, 0);
  } finally {
    releaseConfigLoad();
    if (unloadCallback) (unloadCallback as unknown as () => void)();
    g.window = prevWindow;
    g.PluginAPI = prevPluginAPI;
  }
});

test("postToHost uses window.location.origin for http(s) and falls back to '*' for null and file://", () => {
  const g = globalThis as Record<string, unknown>;
  const prevWindow = globalThis.window;
  const posted: Array<{ payload: unknown; targetOrigin: string }> = [];
  const parentWin = {
    postMessage(payload: unknown, targetOrigin: string) {
      posted.push({ payload, targetOrigin });
    },
  };

  try {
    g.window = {
      location: { origin: "https://app.super-productivity.test" },
      parent: parentWin,
    };
    assert.strictEqual(postToHost({ type: "handshake" }), true);
    assert.strictEqual(
      posted.at(-1)?.targetOrigin,
      "https://app.super-productivity.test",
    );

    g.window = { location: { origin: "null" }, parent: parentWin };
    assert.strictEqual(postToHost({ type: "handshake" }), true);
    assert.strictEqual(posted.at(-1)?.targetOrigin, "*");

    g.window = { location: { origin: "file://" }, parent: parentWin };
    assert.strictEqual(postToHost({ type: "handshake" }), true);
    assert.strictEqual(posted.at(-1)?.targetOrigin, "*");

    g.window = { location: { origin: "" }, parent: parentWin };
    assert.strictEqual(postToHost({ type: "handshake" }), true);
    assert.strictEqual(posted.at(-1)?.targetOrigin, "*");

    g.window = { parent: parentWin };
    assert.strictEqual(postToHost({ type: "handshake" }), true);
    assert.strictEqual(posted.at(-1)?.targetOrigin, "*");
  } finally {
    g.window = prevWindow;
  }
});

test("bridge guards support sandboxed srcdoc opaque iframes and Electron file:// origins", () => {
  const g = globalThis as Record<string, unknown>;
  const prevWindow = globalThis.window;
  const parentWin = { name: "parent" } as unknown as Window;
  const otherWin = { name: "other" } as unknown as Window;
  const iframeWin = { name: "iframe" } as unknown as Window;

  const makeEv = (
    data: unknown,
    origin: string,
    source: unknown,
  ): MessageEvent =>
    ({
      data,
      origin,
      source,
    }) as unknown as MessageEvent;

  try {
    const hostPayload = { channel: BRIDGE_CHANNEL, type: "host-state" };
    const iframePayload = { channel: BRIDGE_CHANNEL, type: "handshake" };

    // Sandboxed srcdoc iframe: window.location.origin is "null" while parent host is https:// or file://
    g.window = {
      location: { origin: "null" },
      parent: parentWin,
    };
    assert.strictEqual(
      isHostBridgeMessage(
        makeEv(hostPayload, "https://app.super-productivity.test", parentWin),
      ),
      true,
    );
    assert.strictEqual(
      isHostBridgeMessage(makeEv(hostPayload, "file://", parentWin)),
      true,
    );
    assert.strictEqual(
      isHostBridgeMessage(
        makeEv(hostPayload, "https://app.super-productivity.test", otherWin),
      ),
      false,
    );
    assert.strictEqual(
      isHostBridgeMessage(
        makeEv(hostPayload, "https://evil.example", undefined),
      ),
      false,
    );

    // Electron file:// host with window.location.origin === "null" accepts file:// and null, rejects https://
    assert.strictEqual(
      isIframeBridgeMessage(makeEv(iframePayload, "file://", iframeWin)),
      true,
    );
    assert.strictEqual(
      isIframeBridgeMessage(makeEv(iframePayload, "null", iframeWin)),
      true,
    );
    assert.strictEqual(
      isIframeBridgeMessage(
        makeEv(iframePayload, "https://evil.example", iframeWin),
      ),
      false,
    );

    // HTTPS host still rejects file:// iframe messages
    g.window = {
      location: { origin: "https://app.super-productivity.test" },
      parent: parentWin,
    };
    assert.strictEqual(
      isIframeBridgeMessage(makeEv(iframePayload, "file://", iframeWin)),
      false,
    );
  } finally {
    g.window = prevWindow;
  }
});

test("host.js reruns refreshHostConfigAndMcp when PERSISTED_DATA_CHANGED fires mid-sync", async () => {
  const g = globalThis as Record<string, unknown>;
  const prevWindow = globalThis.window;
  const prevPluginAPI = g.PluginAPI;

  const hooks = new Map<string, () => void>();
  let unloadCallback: (() => void) | null = null;
  let configLoadCount = 0;
  let releaseFirstLoad: () => void = () => {};
  const firstLoadGate = new Promise<void>((r) => {
    releaseFirstLoad = r;
  });

  g.window = {
    location: { origin: "https://app.super-productivity.test" },
    addEventListener() {},
    removeEventListener() {},
  };

  g.PluginAPI = {
    Hooks: {
      PERSISTED_DATA_CHANGED: "persistedDataChanged",
    },
    registerHook(name: string, cb: () => void) {
      hooks.set(name, cb);
    },
    onUnload(cb: () => void) {
      unloadCallback = cb;
    },
    loadSyncedData: async (key?: string) => {
      if (key === "config") {
        configLoadCount++;
        if (configLoadCount === 1) {
          await firstLoadGate;
        }
        return JSON.stringify({
          provider: "custom",
          baseUrl: "http://127.0.0.1:11434/v1",
          model: configLoadCount === 1 ? "old-model" : "new-model",
          apiKey: "",
          mcpEndpoints: "",
        });
      }
      return null;
    },
    persistDataSynced: async () => {},
    listSyncedDataKeys: async () => [],
    getTasks: async () => [],
    getAllProjects: async () => [],
    getAllTags: async () => [],
    getActiveWorkContext: async () => null,
    getDayContext: async () => ({
      todayStr: "2026-12-21",
      startOfNextDayDiffMs: 0,
    }),
  };

  try {
    registerHostFeatures();
    // Wait for first config load to enter its gate
    await new Promise((r) => setTimeout(r, 10));
    assert.strictEqual(configLoadCount, 1);

    // Trigger PERSISTED_DATA_CHANGED (500ms debounce) while the first sync is still in flight
    hooks.get("persistedDataChanged")?.();
    await new Promise((r) => setTimeout(r, 550));
    assert.strictEqual(configLoadCount, 1);

    // Release the first load — queued rerun must fire automatically
    releaseFirstLoad();
    await new Promise((r) => setTimeout(r, 25));
    assert.strictEqual(configLoadCount, 2);
  } finally {
    releaseFirstLoad();
    if (unloadCallback) (unloadCallback as unknown as () => void)();
    g.window = prevWindow;
    g.PluginAPI = prevPluginAPI;
  }
});

test("ai-breakdown task context menu entry does not force mode: 'build'", async () => {
  const g = globalThis as Record<string, unknown>;
  const prevWindow = globalThis.window;
  const prevPluginAPI = g.PluginAPI;
  const entries: Array<{
    id: string;
    onClick: (ctx: { taskId: string }) => Promise<void>;
  }> = [];
  const persisted: Record<string, string> = {};
  let unloadCallback: (() => void) | null = null;

  g.PluginAPI = {
    registerTaskContextMenuEntry(entry: {
      id: string;
      onClick: (ctx: { taskId: string }) => Promise<void>;
    }) {
      entries.push(entry);
    },
    persistDataSynced: async (val: string, key = "__default__") => {
      persisted[key] = val;
    },
    loadSyncedData: async (key = "__default__") => persisted[key] ?? null,
    listSyncedDataKeys: async () => Object.keys(persisted),
    showIndexHtmlAsView() {},
    onUnload(cb: () => void) {
      unloadCallback = cb;
    },
  };

  try {
    registerHostFeatures();
    const breakdown = entries.find((e) => e.id === "ai-breakdown");
    assert.ok(breakdown);
    await breakdown.onClick({ taskId: "t-123" });
    const rawPending = persisted["pending-action"];
    assert.ok(rawPending);
    const pending = JSON.parse(rawPending) as Record<string, unknown>;
    assert.strictEqual(pending.taskId, "t-123");
    assert.strictEqual(pending.mode, undefined);

    const triagePlan = entries.find((e) => e.id === "ai-triage-plan");
    assert.ok(triagePlan);
    await triagePlan.onClick({ taskId: "t-123" });
    const planPending = JSON.parse(
      persisted["pending-action"] ?? "{}",
    ) as Record<string, unknown>;
    assert.strictEqual(planPending.mode, "plan");
  } finally {
    if (unloadCallback) (unloadCallback as unknown as () => void)();
    g.window = prevWindow;
    g.PluginAPI = prevPluginAPI;
  }
});

test("HostAdapter feature-detects getProjectTree and falls back cleanly when absent", async () => {
  const flatProjects = [{ id: "p1", title: "Work" }];
  const tree = [{ id: "f1", title: "Folder", projects: flatProjects }];

  const oldHost = createSpHostAdapter({
    getAllProjects: async () => flatProjects,
    getAllTags: async () => [],
    getTasks: async () => [],
  } as unknown as PluginAPI);
  assert.strictEqual(oldHost.workspace.getProjectTree, undefined);
  assert.strictEqual(oldHost.workspace.moveProjectsToFolders, undefined);
  assert.deepStrictEqual(
    await oldHost.workspace.getAllProjects(),
    flatProjects,
  );

  const movesSeen: unknown[] = [];
  const newHost = createSpHostAdapter({
    getAllProjects: async () => flatProjects,
    getProjectTree: async () => tree,
    moveProjectsToFolders: async (moves: unknown[]) => {
      movesSeen.push(...moves);
    },
    getAllTags: async () => [],
    getTasks: async () => [],
  } as unknown as PluginAPI);
  assert.strictEqual(typeof newHost.workspace.getProjectTree, "function");
  assert.strictEqual(
    typeof newHost.workspace.moveProjectsToFolders,
    "function",
  );
  assert.deepStrictEqual(await newHost.workspace.getProjectTree?.(), tree);
  await newHost.workspace.moveProjectsToFolders?.([{ projectId: "p1" }]);
  assert.deepStrictEqual(movesSeen, [{ projectId: "p1" }]);
});

test("host bridge forwards hostLogs on handshake, streams host-log envelopes, and handles clear-logs", async () => {
  const g = globalThis as Record<string, unknown>;
  const prevWindow = g.window;
  const prevPluginAPI = g.PluginAPI;

  const listeners = new Map<string, Array<(ev: MessageEvent) => void>>();
  let unloadCallback: (() => void) | null = null;
  const postedToIframe: Array<{ payload: unknown; origin: string }> = [];

  const mockWindow = {
    location: { origin: "https://app.local" },
    addEventListener: (type: string, fn: (ev: MessageEvent) => void) => {
      const list = listeners.get(type) || [];
      list.push(fn);
      listeners.set(type, list);
    },
    removeEventListener: (type: string, fn: (ev: MessageEvent) => void) => {
      const list = listeners.get(type) || [];
      listeners.set(
        type,
        list.filter((f) => f !== fn),
      );
    },
    postMessage: () => {},
  };

  const mockIframeSource = {
    closed: false,
    postMessage: (payload: unknown, origin: string) => {
      postedToIframe.push({ payload, origin });
    },
  };

  const mockPluginAPI = {
    loadSyncedData: async () => null,
    persistDataSynced: async () => {},
    getSecret: async () => null,
    setSecret: async () => {},
    deleteSecret: async () => {},
    getTasks: async () => [],
    getAllProjects: async () => [],
    getAllTags: async () => [],
    registerHook: () => {},
    onUnload: (cb: () => void) => {
      unloadCallback = cb;
    },
  };

  g.window = mockWindow;
  g.PluginAPI = mockPluginAPI;
  clearDiagnosticErrors();

  try {
    registerHostFeatures();
    const handlers = listeners.get("message") || [];
    assert.ok(handlers.length > 0);
    const handler = handlers[handlers.length - 1];
    assert.ok(handler);

    handler({
      origin: "https://app.local",
      source: mockIframeSource,
      data: { channel: BRIDGE_CHANNEL, type: "handshake" },
    } as unknown as MessageEvent);

    const hostStateMsg = postedToIframe.find(
      (m) => (m.payload as { type?: string }).type === "host-state",
    );
    assert.ok(hostStateMsg);
    assert.strictEqual(
      isHostBridgeMessage({
        origin: "https://app.local",
        data: hostStateMsg.payload,
      } as MessageEvent),
      true,
    );
    const hostStatePayload = hostStateMsg.payload as {
      hostLogs?: Array<{ origin?: string }>;
      hostErrors?: unknown[];
    };
    assert.ok(Array.isArray(hostStatePayload.hostLogs));
    assert.ok(hostStatePayload.hostLogs.length > 0);
    assert.strictEqual(hostStatePayload.hostLogs[0]?.origin, "host");
    assert.ok(Array.isArray(hostStatePayload.hostErrors));

    postedToIframe.length = 0;
    logDiagnostic("warn", "host:test", "Live host warning");
    const hostLogMsg = postedToIframe.find(
      (m) => (m.payload as { type?: string }).type === "host-log",
    );
    assert.ok(hostLogMsg);
    assert.strictEqual(
      isHostBridgeMessage({
        origin: "https://app.local",
        data: hostLogMsg.payload,
      } as MessageEvent),
      true,
    );

    assert.ok(getDiagnosticLogs().length > 0);
    handler({
      origin: "https://app.local",
      source: mockIframeSource,
      data: { channel: BRIDGE_CHANNEL, type: "clear-logs" },
    } as unknown as MessageEvent);
    assert.strictEqual(getDiagnosticLogs().length, 0);
  } finally {
    if (unloadCallback) (unloadCallback as unknown as () => void)();
    clearDiagnosticErrors();
    g.window = prevWindow;
    g.PluginAPI = prevPluginAPI;
  }
});

test("host bridge secret-request handles get, set, and delete via PluginAPI secret store", async () => {
  const g = globalThis as Record<string, unknown>;
  const prevWindow = g.window;
  const prevPluginAPI = g.PluginAPI;
  const postedToIframe: Array<{ payload: Record<string, unknown> }> = [];
  const secrets: Record<string, string> = {};
  let unloadCallback: (() => void) | null = null;
  let handler: ((ev: MessageEvent) => Promise<void> | void) | null = null;

  const mockIframeSource = {
    closed: false,
    postMessage(payload: Record<string, unknown>) {
      postedToIframe.push({ payload });
    },
  };

  g.window = {
    location: { origin: "https://app.local" },
    addEventListener(
      type: string,
      fn: (ev: MessageEvent) => Promise<void> | void,
    ) {
      if (type === "message") handler = fn;
    },
    removeEventListener() {},
  };

  g.PluginAPI = {
    Hooks: {},
    registerHook() {},
    onUnload(cb: () => void) {
      unloadCallback = cb;
    },
    loadSyncedData: async () => null,
    persistDataSynced: async () => {},
    listSyncedDataKeys: async () => [],
    getSecret: async (k: string) => secrets[k] ?? null,
    setSecret: async (k: string, v: string) => {
      secrets[k] = v;
    },
    deleteSecret: async (k: string) => {
      delete secrets[k];
    },
    getTasks: async () => [],
    getAllProjects: async () => [],
    getAllTags: async () => [],
    getActiveWorkContext: async () => null,
    getDayContext: async () => ({
      todayStr: "2026-12-31",
      startOfNextDayDiffMs: 0,
    }),
  };

  try {
    registerHostFeatures();
    assert.ok(handler);
    const dispatch = async (data: Record<string, unknown>) => {
      await handler?.({
        origin: "https://app.local",
        source: mockIframeSource,
        data: { channel: BRIDGE_CHANNEL, ...data },
      } as unknown as MessageEvent);
    };

    await dispatch({ type: "handshake" });
    postedToIframe.length = 0;

    await dispatch({
      type: "secret-request",
      requestId: "r1",
      op: "set",
      key: "apiKey:openrouter",
      value: "sk-or-v1-new-93c1",
    });
    assert.strictEqual(secrets["apiKey:openrouter"], "sk-or-v1-new-93c1");
    assert.strictEqual(postedToIframe.at(-1)?.payload.type, "secret-response");
    assert.strictEqual(postedToIframe.at(-1)?.payload.requestId, "r1");
    assert.strictEqual(postedToIframe.at(-1)?.payload.ok, true);

    await dispatch({
      type: "secret-request",
      requestId: "r2",
      op: "get",
      key: "apiKey:openrouter",
    });
    assert.strictEqual(
      postedToIframe.at(-1)?.payload.value,
      "sk-or-v1-new-93c1",
    );

    await dispatch({
      type: "secret-request",
      requestId: "r3",
      op: "delete",
      key: "apiKey:openrouter",
    });
    assert.strictEqual(secrets["apiKey:openrouter"], undefined);
    const r3Resp = postedToIframe.find(
      (m) =>
        m.payload.type === "secret-response" && m.payload.requestId === "r3",
    );
    assert.ok(r3Resp);
    assert.strictEqual(r3Resp.payload.ok, true);
  } finally {
    if (unloadCallback) (unloadCallback as unknown as () => void)();
    clearDiagnosticErrors();
    g.window = prevWindow;
    g.PluginAPI = prevPluginAPI;
  }
});
