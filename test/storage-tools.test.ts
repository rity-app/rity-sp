import assert from "node:assert";
import { test } from "vite-plus/test";
import {
  buildContextSnapshot,
  getLlmMessages,
  runAgentTurn,
  runCompactTurn,
} from "../src/agent.ts";
import { CONVERSATIONS_BACKUP_KEY } from "../src/config.ts";
import { getLocalTodayStr } from "../src/date.ts";
import { createSpHostAdapter } from "../src/host-adapter.ts";
import { sanitizeUrl } from "../src/markdown.ts";
import {
  consumePendingAction,
  findEvictionCandidate,
  loadConfig,
  loadConversations,
  loadMemory,
  queuePendingAction,
  saveConfig,
  saveConversations,
  saveConversationsSyncBackup,
  saveMemory,
  sliceMessagesSafely,
} from "../src/storage.ts";
import {
  loadMcpAuthTokens,
  saveMcpAuthTokens,
} from "../src/storage/secrets.ts";
import {
  executeTool,
  READ_ONLY_TOOLS,
  revertToolAction,
  setMemoryAccessor,
} from "../src/tools.ts";
import type {
  ChatMessage,
  ConversationsStore,
  TokenStats,
} from "../src/types.ts";

// oxlint-disable-next-line typescript/no-explicit-any -- test helper returns dynamic tool payloads
type AnyRecord = Record<string, any>;

async function execTool<T = AnyRecord>(
  name: string,
  args: Record<string, unknown>,
  pluginAPI: unknown,
  mode: "build" | "plan",
  currentTaskId: string | null,
): Promise<T> {
  return (await executeTool(
    name,
    args,
    pluginAPI as PluginAPI,
    mode,
    currentTaskId,
  )) as T;
}

test("sliceMessagesSafely advances past orphaned tool role messages", () => {
  const history = [
    { role: "user", content: "hello" },
    { role: "assistant", tool_calls: [{ id: "call_1" }] },
    { role: "tool", tool_call_id: "call_1", content: "{}" },
    { role: "assistant", content: "done" },
  ] as unknown as ChatMessage[];

  // If max count is 2, standard slice(-2) would yield [tool, assistant]
  // sliceMessagesSafely must advance past index 2 to avoid orphan tool messages
  const safe = sliceMessagesSafely(history, 2);
  assert.strictEqual(safe.length, 1);
  assert.strictEqual(safe[0]?.role, "assistant");
  assert.strictEqual(safe[0]?.content, "done");
});

test("sanitizeUrl enforces strict protocol allowlist", () => {
  assert.strictEqual(
    sanitizeUrl("https://openrouter.ai"),
    "https://openrouter.ai",
  );
  assert.strictEqual(
    sanitizeUrl("http://localhost:3000"),
    "http://localhost:3000",
  );
  assert.strictEqual(
    sanitizeUrl("mailto:test@example.com"),
    "mailto:test@example.com",
  );
  assert.strictEqual(sanitizeUrl("javascript:alert(1)"), "");
  assert.strictEqual(
    sanitizeUrl("data:text/html,<script>alert(1)</script>"),
    "",
  );
  assert.strictEqual(sanitizeUrl("vbscript:msgbox(1)"), "");
});

test("saveConfig stores apiKey in setSecret without writing localStorage, deletes stale plaintext, and falls back only when secret store is missing or throws", async () => {
  const localStore: Record<string, string> = {
    "ai-assistant-api-key:openrouter": "stale-plaintext-key",
  };
  globalThis.localStorage = {
    getItem: (k: string) => localStore[k] || null,
    setItem: (k: string, v: string) => {
      localStore[k] = String(v);
    },
    removeItem: (k: string) => {
      delete localStore[k];
    },
  } as unknown as Storage;

  const syncedStore: Record<string, string> = {};
  let secrets: Record<string, string> = {};
  const mockAPI = {
    loadSyncedData: async (k = "__default__") => syncedStore[k] ?? null,
    persistDataSynced: async (str: string, k = "__default__") => {
      syncedStore[k] = str;
    },
    listSyncedDataKeys: async (prefix = "") =>
      Object.keys(syncedStore).filter((k) => k.startsWith(prefix)),
    setSecret: async (k: string, v: string) => {
      secrets[k] = v;
    },
    getSecret: async (k: string) => secrets[k] || null,
  } as unknown as PluginAPI;

  await saveConfig(mockAPI, {
    provider: "openrouter",
    apiKey: "sk-secret-123",
    model: "google/gemini-3.8-flash",
  });

  // When setSecret succeeds, localStorage is NOT written and stale plaintext is removed.
  assert.strictEqual(secrets["apiKey:openrouter"], "sk-secret-123");
  assert.strictEqual(localStore["ai-assistant-api-key:openrouter"], undefined);
  assert.ok(syncedStore.config);
  const parsedSynced = JSON.parse(syncedStore.config);
  assert.strictEqual(parsedSynced.apiKey, undefined);

  // When getSecret is available and returns null, a leftover localStorage entry is NOT resurrected.
  secrets = {};
  localStore["ai-assistant-api-key:openrouter"] = "leftover-after-uninstall";
  const loadedAfterPurge = await loadConfig(mockAPI);
  assert.strictEqual(loadedAfterPurge?.apiKey, "");
  assert.strictEqual(secrets["apiKey:openrouter"], undefined);

  // When setSecret/getSecret are missing, localStorage fallback saves and loads back.
  delete localStore["ai-assistant-api-key:openrouter"];
  const noSecretAPI = {
    loadSyncedData: async (k = "__default__") => syncedStore[k] ?? null,
    persistDataSynced: async (str: string, k = "__default__") => {
      syncedStore[k] = str;
    },
    listSyncedDataKeys: async (prefix = "") =>
      Object.keys(syncedStore).filter((k) => k.startsWith(prefix)),
  } as unknown as PluginAPI;
  await saveConfig(noSecretAPI, {
    provider: "openrouter",
    apiKey: "sk-fallback-789",
    model: "google/gemini-3.8-flash",
  });
  assert.strictEqual(
    localStore["ai-assistant-api-key:openrouter"],
    "sk-fallback-789",
  );
  const loadedFallback = await loadConfig(noSecretAPI);
  assert.strictEqual(loadedFallback?.apiKey, "sk-fallback-789");

  // Same fallback must work when wrapped with createSpHostAdapter(noSecretAPI),
  // which previously masked missing secret APIs behind no-op wrapper functions.
  delete localStore["ai-assistant-api-key:openrouter"];
  const wrappedNoSecretHost = createSpHostAdapter(noSecretAPI);
  await saveConfig(wrappedNoSecretHost, {
    provider: "openrouter",
    apiKey: "sk-host-fallback-123",
    model: "google/gemini-3.8-flash",
  });
  assert.strictEqual(
    localStore["ai-assistant-api-key:openrouter"],
    "sk-host-fallback-123",
  );
  const loadedWrappedFallback = await loadConfig(wrappedNoSecretHost);
  assert.strictEqual(loadedWrappedFallback?.apiKey, "sk-host-fallback-123");

  // When setSecret/getSecret throw, localStorage fallback also works.
  const throwingSecretAPI = {
    loadSyncedData: async (k = "__default__") => syncedStore[k] ?? null,
    persistDataSynced: async (str: string, k = "__default__") => {
      syncedStore[k] = str;
    },
    listSyncedDataKeys: async (prefix = "") =>
      Object.keys(syncedStore).filter((k) => k.startsWith(prefix)),
    setSecret: async () => {
      throw new Error("secret store unavailable");
    },
    getSecret: async () => {
      throw new Error("secret store unavailable");
    },
  } as unknown as PluginAPI;
  await saveConfig(throwingSecretAPI, {
    provider: "openrouter",
    apiKey: "sk-throwing-000",
    model: "google/gemini-3.8-flash",
  });
  assert.strictEqual(
    localStore["ai-assistant-api-key:openrouter"],
    "sk-throwing-000",
  );
  const loadedThrowing = await loadConfig(throwingSecretAPI);
  assert.strictEqual(loadedThrowing?.apiKey, "sk-throwing-000");

  // Once getSecret returns a non-empty value, leftover localStorage copy is removed.
  secrets = { "apiKey:openrouter": "sk-secret-restored" };
  localStore["ai-assistant-api-key:openrouter"] = "stale-copy";
  const loadedRestored = await loadConfig(mockAPI);
  assert.strictEqual(loadedRestored?.apiKey, "sk-secret-restored");
  assert.strictEqual(localStore["ai-assistant-api-key:openrouter"], undefined);

  // Saving a Google AI Studio key does not overwrite the OpenRouter key
  await saveConfig(mockAPI, {
    provider: "google",
    apiKey: "AIza-google-456",
    model: "gemini-2.5-flash",
  });
  assert.strictEqual(secrets["apiKey:openrouter"], "sk-secret-restored");
  assert.strictEqual(secrets["apiKey:google"], "AIza-google-456");

  // Legacy single apiKey secret must not leak into google or custom providers
  secrets = { apiKey: "sk-legacy-openrouter" };
  delete localStore["ai-assistant-api-key:google"];
  delete localStore["ai-assistant-api-key:custom"];
  localStore["ai-assistant-api-key"] = "sk-legacy-openrouter";
  const loadedGoogle = await loadConfig(mockAPI);
  assert.strictEqual(loadedGoogle?.provider, "google");
  assert.strictEqual(loadedGoogle?.apiKey, "");
  assert.strictEqual(secrets["apiKey:google"], undefined);
});

test("saveConversations persists stats and turn actions on the active conversation", async () => {
  const synced: Record<string, string> = {};
  const mockAPI = {
    loadSyncedData: async (k = "__default__") => synced[k] ?? null,
    persistDataSynced: async (data: string, k = "__default__") => {
      synced[k] = data;
    },
    listSyncedDataKeys: async (prefix = "") =>
      Object.keys(synced).filter((k) => k.startsWith(prefix)),
  } as unknown as PluginAPI;
  const idle = { id: "conv_b", messages: [], tokenStats: { sessionCost: 5 } };
  const conversations = {
    activeId: "conv_a",
    list: [{ id: "conv_a", messages: [] }, idle],
  } as unknown as ConversationsStore;
  const stats: TokenStats = {
    promptTokens: 10,
    completionTokens: 2,
    cachedTokens: 0,
    totalTokens: 12,
    lastTurnCost: 0.01,
    sessionCost: 0.02,
  };

  await saveConversations(
    mockAPI,
    conversations,
    [{ role: "user" }] as unknown as ChatMessage[],
    stats,
    ["✓ get_tasks"],
  );

  assert.ok(synced["conv:conv_a"]);
  const active = JSON.parse(synced["conv:conv_a"]) as AnyRecord;
  assert.deepStrictEqual(active.tokenStats, stats);
  assert.deepStrictEqual(active.modifiedTurnItems, ["✓ get_tasks"]);
  assert.strictEqual(active.messages.length, 1);
  assert.strictEqual(synced["conv:conv_b"], undefined);
});

test("delete_task uses PluginAPI.openDialog and respects cancellation", async () => {
  let deletedId: string | null = null;
  const mockAPI = {
    getTasks: async () => [{ id: "t1", title: "Write Report" }],
    openDialog: async () => "Cancel",
    deleteTask: async (id: string) => {
      deletedId = id;
    },
  };

  const cancelRes = await execTool(
    "delete_task",
    { task_id: "t1" },
    mockAPI,
    "build",
    null,
  );
  assert.ok(cancelRes.error);
  assert.strictEqual(deletedId, null);

  mockAPI.openDialog = async () => "Delete";
  const okRes = await execTool(
    "delete_task",
    { task_id: "t1" },
    mockAPI,
    "build",
    null,
  );
  assert.strictEqual(okRes.success, true);
  assert.strictEqual(deletedId, "t1");
});

test("manage_project update ignores null or blank colors for typia compliance", async () => {
  let updatedPayload: unknown = null;
  const mockAPI = {
    updateProject: async (_id: string, payload: unknown) => {
      updatedPayload = payload;
    },
  };

  await execTool(
    "manage_project",
    { action: "update", project_id: "p1", title: "New Title", color: null },
    mockAPI,
    "build",
    null,
  );
  assert.deepStrictEqual(updatedPayload, { title: "New Title" });

  await execTool(
    "manage_project",
    { action: "update", project_id: "p1", color: "#ff0000" },
    mockAPI,
    "build",
    null,
  );
  assert.deepStrictEqual(updatedPayload, { theme: { primary: "#ff0000" } });
});

test("track_time uses native startTracking / stopTracking methods", async () => {
  let trackedId: string | null = null;
  const mockAPI = {
    startTracking: async (id: string) => {
      trackedId = id;
    },
    stopTracking: async () => {
      trackedId = null;
    },
  };

  await execTool(
    "track_time",
    { action: "start", task_id: "task-1" },
    mockAPI,
    "build",
    null,
  );
  assert.strictEqual(trackedId, "task-1");

  await execTool("track_time", { action: "stop" }, mockAPI, "build", null);
  assert.strictEqual(trackedId, null);
});

test("reorder_tasks calls pluginAPI.reorderTasks with context", async () => {
  let reorderCall: {
    taskIds: string[];
    contextId: string;
    contextType: string;
  } | null = null;
  const mockAPI = {
    reorderTasks: async (
      taskIds: string[],
      contextId: string,
      contextType: string,
    ) => {
      reorderCall = { taskIds, contextId, contextType };
    },
  };

  await execTool(
    "reorder_tasks",
    {
      task_ids: ["t2", "t1"],
      context_id: "p1",
      context_type: "project",
    },
    mockAPI,
    "build",
    null,
  );

  assert.deepStrictEqual(reorderCall, {
    taskIds: ["t2", "t1"],
    contextId: "p1",
    contextType: "project",
  });
});

test("loadMemory, saveMemory and memory tools work as expected", async () => {
  const stored: Record<string, string> = {};
  const mockAPI = {
    loadSyncedData: async (k = "__default__") => stored[k] ?? null,
    persistDataSynced: async (data: string, k = "__default__") => {
      stored[k] = data;
    },
    listSyncedDataKeys: async (prefix = "") =>
      Object.keys(stored).filter((k) => k.startsWith(prefix)),
  } as unknown as PluginAPI;

  const initial = await loadMemory(mockAPI);
  assert.strictEqual(initial, "");

  await saveMemory(mockAPI, "- Note 1");
  const loaded = await loadMemory(mockAPI);
  assert.strictEqual(loaded, "- Note 1");

  let memoryStore = loaded;
  setMemoryAccessor({
    get: async () => memoryStore,
    set: async (val) => {
      memoryStore = val;
    },
  });

  const appendRes = await execTool(
    "update_memory",
    { mode: "append", content: "Note 2" },
    mockAPI,
    "build",
    null,
  );
  assert.strictEqual(appendRes.success, true);
  assert.strictEqual(memoryStore, "- Note 1\n- Note 2");

  const replaceRes = await execTool(
    "update_memory",
    { mode: "replace", content: "Replaced notes" },
    mockAPI,
    "build",
    null,
  );
  assert.strictEqual(replaceRes.success, true);
  assert.strictEqual(memoryStore, "Replaced notes");
});

test("create_task uses isIgnoreShortSyntax and auto-resolves tags", async () => {
  const tagsInDb = [{ id: "tag-1", title: "library" }];
  let createdTaskPayload: AnyRecord | null = null;
  const mockAPI = {
    getAllTags: async () => tagsInDb,
    addTag: async ({ title }: { title: string }) => {
      const newId = `tag-${Date.now()}`;
      tagsInDb.push({ id: newId, title });
      return newId;
    },
    addTask: async (data: AnyRecord) => {
      createdTaskPayload = data;
      return "new-task-id";
    },
  };

  await execTool(
    "create_task",
    {
      title: "TD4 OS Prep",
      tags: ["library", "cs-systems"],
    },
    mockAPI,
    "build",
    null,
  );

  const payload = createdTaskPayload as AnyRecord | null;
  assert.strictEqual(payload?.title, "TD4 OS Prep");
  assert.strictEqual(payload?.isIgnoreShortSyntax, true);
  assert.strictEqual(payload?.tagIds.length, 2);
  assert.strictEqual(payload?.tagIds[0], "tag-1");
  assert.strictEqual(
    tagsInDb.some((t) => t.title === "cs-systems"),
    true,
  );
});

test("get_worklog with include_habits computes worklog and completion stats", async () => {
  const todayStr = getLocalTodayStr();
  const mockAPI = {
    getAllTags: async () => [{ id: "t-habit", title: "habit" }],
    getTasks: async () => [
      {
        id: "task-1",
        title: "Morning Routine",
        tagIds: ["t-habit"],
        isDone: true,
        doneOn: Date.now(),
        timeSpentOnDay: {
          [todayStr]: 1800000, // 0.5h
        },
      },
    ],
    getArchivedTasks: async () => [],
  };

  const res = await execTool(
    "get_worklog",
    { include_habits: true, days: 3 },
    mockAPI,
    "plan",
    null,
  );

  assert.strictEqual(res.completedCount, 1);
  assert.strictEqual(res.dailyHours[todayStr], 0.5);
  assert.strictEqual(res.tagHours.habit, 0.5);
});

test("revertToolAction undoes created, updated, batch, and memory actions", async () => {
  const deletedIds: string[] = [];
  let updatedTask: { id: string; patch: AnyRecord } | null = null;

  const mockAPI = {
    deleteTask: async (id: string) => {
      deletedIds.push(id);
    },
    updateTask: async (id: string, patch: AnyRecord) => {
      updatedTask = { id, patch };
    },
  } as unknown as PluginAPI;

  // Revert created task
  const okCreate = await revertToolAction(
    { type: "delete_created_task", taskId: "task-123" },
    mockAPI,
  );
  assert.strictEqual(okCreate, true);
  assert.deepStrictEqual(deletedIds, ["task-123"]);

  // Revert batch created tasks
  const okBatch = await revertToolAction(
    {
      type: "batch",
      items: [
        { type: "delete_created_task", taskId: "b-1" },
        { type: "delete_created_task", taskId: "b-2" },
      ],
    },
    mockAPI,
  );
  assert.strictEqual(okBatch, true);
  assert.deepStrictEqual(deletedIds, ["task-123", "b-2", "b-1"]);

  // Revert updated task
  const okUpdate = await revertToolAction(
    {
      type: "restore_task",
      taskId: "task-456",
      snapshot: { title: "Original Title", isDone: false },
    },
    mockAPI,
  );
  assert.strictEqual(okUpdate, true);
  const restored = updatedTask as { id: string; patch: AnyRecord } | null;
  assert.strictEqual(restored?.id, "task-456");
  assert.strictEqual(restored?.patch.title, "Original Title");

  // Revert memory
  let memoryVal = "Modified";
  setMemoryAccessor({
    get: async () => memoryVal,
    set: async (v) => {
      memoryVal = v;
    },
  });
  const okMem = await revertToolAction(
    { type: "restore_memory", previous: "Original Memory" },
    mockAPI,
  );
  assert.strictEqual(okMem, true);
  assert.strictEqual(memoryVal, "Original Memory");
});

function createMockLocalStorage() {
  const store: Record<string, string> = {};
  return {
    store,
    api: {
      getItem: (k: string) => (k in store ? store[k] : null),
      setItem: (k: string, v: string) => {
        store[k] = String(v);
      },
      removeItem: (k: string) => {
        delete store[k];
      },
    } as unknown as Storage,
  };
}

function createKeyedMockAPI(
  initialUnkeyed: string | null = null,
  initialKeyed: Record<string, string> = {},
) {
  let unkeyed: string | null = initialUnkeyed;
  const keyed: Record<string, string> = { ...initialKeyed };
  const writes: Array<{ key: string | null; val: string }> = [];
  return {
    writes,
    keyed,
    getUnkeyed: () => unkeyed,
    api: {
      listSyncedDataKeys: async (prefix = "") =>
        Object.keys(keyed)
          .filter((k) => k.startsWith(prefix) && keyed[k] !== "")
          .sort(),
      loadSyncedData: async (key?: string) =>
        key === undefined ? unkeyed : (keyed[key] ?? null),
      persistDataSynced: async (val: string, key?: string) => {
        writes.push({ key: key ?? null, val });
        if (key === undefined) {
          unkeyed = val;
        } else {
          keyed[key] = val;
        }
      },
    } as unknown as PluginAPI,
  };
}

test("keyed sync saves only dirty conversation without rewriting idle chats", async () => {
  const ls = createMockLocalStorage();
  globalThis.localStorage = ls.api;

  const mock = createKeyedMockAPI(null, {
    "conv-meta": JSON.stringify({
      activeId: "conv_a",
      metaUpdatedAt: 100,
      order: ["conv_a", "conv_b"],
    }),
    "conv:conv_a": JSON.stringify({
      id: "conv_a",
      title: "Chat A",
      updatedAt: 100,
      messages: [],
    }),
    "conv:conv_b": JSON.stringify({
      id: "conv_b",
      title: "Chat B",
      updatedAt: 100,
      messages: [{ role: "user", content: "untouched" }],
    }),
  });

  const loaded = await loadConversations(mock.api);
  assert.ok(loaded);
  assert.strictEqual(loaded.activeId, "conv_a");
  assert.strictEqual(loaded.list.length, 2);

  await saveConversations(
    mock.api,
    loaded,
    [{ role: "user", content: "hello" }],
    {
      promptTokens: 5,
      completionTokens: 0,
      cachedTokens: 0,
      totalTokens: 5,
    } as TokenStats,
    [],
  );

  // Should only have written conv:conv_a (not conv:conv_b and not conv-meta)
  assert.deepStrictEqual(
    mock.writes.map((w) => w.key),
    ["conv:conv_a"],
  );
  const rawA = mock.keyed["conv:conv_a"];
  assert.ok(rawA);
  const savedA = JSON.parse(rawA);
  assert.strictEqual(savedA.messages.length, 1);
  assert.strictEqual(savedA.messages[0].content, "hello");
});

test("loadConversations migrates legacy unkeyed conversations to keyed storage", async () => {
  const ls = createMockLocalStorage();
  globalThis.localStorage = ls.api;

  const legacyBlob = JSON.stringify({
    "ai-assistant-config": { model: "google/gemini-3.8-flash" },
    "ai-assistant-memory": "- Keep tasks short",
    "ai-assistant-conversations": {
      activeId: "conv_1",
      list: [
        {
          id: "conv_1",
          title: "Legacy Chat",
          createdAt: 500,
          updatedAt: 500,
          messages: [{ role: "user", content: "from v1.7.8" }],
        },
      ],
    },
  });

  const mock = createKeyedMockAPI(legacyBlob);
  const loaded = await loadConversations(mock.api);
  assert.ok(loaded);

  assert.strictEqual(loaded.activeId, "conv_1");
  assert.strictEqual(loaded.list[0]?.messages[0]?.content, "from v1.7.8");
  assert.ok(mock.keyed["conv:conv_1"]);
  assert.ok(mock.keyed["conv-meta"]);

  const rawUnkeyed = mock.getUnkeyed();
  assert.ok(rawUnkeyed);
  const cleanedLegacy = JSON.parse(rawUnkeyed);
  assert.strictEqual(cleanedLegacy["ai-assistant-conversations"], undefined);
  assert.strictEqual(
    cleanedLegacy["ai-assistant-memory"],
    "- Keep tasks short",
  );
  assert.strictEqual(
    cleanedLegacy["ai-assistant-config"].model,
    "google/gemini-3.8-flash",
  );
});

test("localStorage write-ahead backup recovers interrupted turn and streaming draft after unmount", async () => {
  const ls = createMockLocalStorage();
  globalThis.localStorage = ls.api;

  const mock = createKeyedMockAPI(null, {
    "conv-meta": JSON.stringify({
      activeId: "conv_1",
      metaUpdatedAt: 100,
      order: ["conv_1"],
    }),
    "conv:conv_1": JSON.stringify({
      id: "conv_1",
      title: "New Chat",
      createdAt: 100,
      updatedAt: 100,
      messages: [],
    }),
  });

  const conversations = await loadConversations(mock.api);
  assert.ok(conversations);
  // Simulate user sending a message + partial stream, then iframe unmounting before persistDataSynced completes
  const msgs: ChatMessage[] = [{ role: "user", content: "Plan my morning" }];
  saveConversationsSyncBackup(
    conversations,
    msgs,
    {
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
    } as TokenStats,
    [],
    { content: "Here is a draft plan:", updatedAt: Date.now() + 50 },
  );

  // Synced storage still has 0 messages!
  const rawConv1 = mock.keyed["conv:conv_1"];
  assert.ok(rawConv1);
  assert.strictEqual(JSON.parse(rawConv1).messages.length, 0);

  // Fresh iframe mounts and loads conversations
  const recovered = await loadConversations(mock.api);
  assert.ok(recovered);
  assert.strictEqual(recovered.list[0]?.messages.length, 2);
  assert.strictEqual(
    recovered.list[0]?.messages[0]?.content,
    "Plan my morning",
  );
  assert.ok(
    recovered.list[0]?.messages[1]?.content?.includes("Here is a draft plan:"),
  );
  assert.ok(recovered._needsSyncIds?.includes("conv_1"));
});

test("closing a keyed conversation writes a tombstone so backup does not resurrect it", async () => {
  const ls = createMockLocalStorage();
  globalThis.localStorage = ls.api;

  const mock = createKeyedMockAPI(null, {
    "conv-meta": JSON.stringify({
      activeId: "conv_a",
      metaUpdatedAt: 100,
      order: ["conv_a", "conv_b"],
    }),
    "conv:conv_a": JSON.stringify({
      id: "conv_a",
      title: "A",
      updatedAt: 100,
      messages: [],
    }),
    "conv:conv_b": JSON.stringify({
      id: "conv_b",
      title: "B",
      updatedAt: 100,
      messages: [],
    }),
  });

  const convs = await loadConversations(mock.api);
  assert.ok(convs);
  convs.list = convs.list.filter((c) => c.id !== "conv_b");
  await saveConversations(mock.api, convs, [], {} as TokenStats, [], {
    dirtyIds: [],
    deletedIds: ["conv_b"],
    metaDirty: true,
  });

  const reloaded = await loadConversations(mock.api);
  assert.ok(reloaded);
  assert.strictEqual(reloaded.list.length, 1);
  assert.strictEqual(reloaded.list[0]?.id, "conv_a");
});

test("keyed storage isolates config, memory, and pending-action", async () => {
  const ls = createMockLocalStorage();
  globalThis.localStorage = ls.api;
  const mock = createKeyedMockAPI();

  await saveConfig(mock.api, { apiKey: "k-1", model: "openai/gpt-4o-mini" });
  await saveMemory(mock.api, "- Focus in morning");
  await queuePendingAction(mock.api, {
    taskId: "t-9",
    mode: "plan",
    prompt: "Analyze",
  });

  assert.strictEqual(mock.getUnkeyed(), null);
  assert.ok(mock.keyed.config);
  assert.strictEqual(mock.keyed.memory, "- Focus in morning");
  assert.ok(mock.keyed["pending-action"]);

  const pending = await consumePendingAction(mock.api);
  assert.strictEqual(pending?.taskId, "t-9");
  assert.strictEqual(await consumePendingAction(mock.api), null);
});

test("getLlmMessages excludes compacted messages while preserving scrollable UI history", () => {
  const msgs: ChatMessage[] = [
    { role: "user", content: "old 1", compacted: true },
    { role: "assistant", content: "old reply", compacted: true },
    {
      role: "assistant",
      content: "**[Active Context Digest]**\nDigest",
      isCompactDigest: true,
    },
    { role: "user", content: "new q" },
    { role: "assistant", content: "new a" },
  ];
  const llm = getLlmMessages(msgs);
  assert.strictEqual(llm.length, 3);
  assert.strictEqual(llm[0]?.role, "system");
  assert.strictEqual(llm[0]?.content, "**[Active Context Digest]**\nDigest");
  assert.strictEqual(llm[0]?.isCompactDigest, undefined);
  assert.strictEqual(llm[1]?.content, "new q");
  assert.strictEqual(llm[2]?.content, "new a");
});

test("runCompactTurn keeps earlier UI history, emits digest, and honors AbortSignal", async () => {
  const ls = createMockLocalStorage();
  globalThis.localStorage = ls.api;
  const mock = createKeyedMockAPI();

  const conversations: ConversationsStore = {
    activeId: "c1",
    list: [
      {
        id: "c1",
        title: "Test",
        messages: [
          { role: "user", content: "msg 1" },
          { role: "assistant", content: "msg 2" },
          { role: "user", content: "msg 3" },
          { role: "assistant", content: "msg 4" },
        ],
      },
    ],
  };

  // Verify AbortSignal cancellation
  const abortCtrl = new AbortController();
  abortCtrl.abort();
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, opts?: RequestInit) => {
    if (opts?.signal?.aborted) {
      const err = new Error("Aborted");
      err.name = "AbortError";
      throw err;
    }
    throw new Error("Should have aborted");
  }) as unknown as typeof fetch;

  try {
    await assert.rejects(
      () =>
        runCompactTurn({
          pluginAPI: mock.api,
          conversations,
          convId: "c1",
          config: {
            apiKey: "k",
            baseUrl: "https://example.test/v1",
            model: "test-model",
          },
          tokenStats: {} as TokenStats,
          abortController: abortCtrl,
        }),
      (e: Error) => e.name === "AbortError",
    );

    // Verify successful non-destructive end-of-thread compaction
    let capturedBody = "";
    globalThis.fetch = (async (_url: unknown, opts?: RequestInit) => {
      capturedBody = typeof opts?.body === "string" ? opts.body : "";
      return {
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  threadSummary: "Condensed summary",
                }),
              },
            },
          ],
        }),
      };
    }) as unknown as typeof fetch;

    const writeOrder: string[] = [];
    const origPersist = mock.api.persistDataSynced.bind(mock.api);
    mock.api.persistDataSynced = async (data: string, key?: string) => {
      if (key) writeOrder.push(key);
      return origPersist(data, key);
    };

    const res = await runCompactTurn({
      pluginAPI: mock.api,
      conversations,
      convId: "c1",
      config: {
        apiKey: "k",
        baseUrl: "https://example.test/v1",
        model: "test-model",
      },
      workingMemory: "Existing durable memory",
      tokenStats: { totalTokens: 500 } as TokenStats,
      abortController: new AbortController(),
    });

    assert.strictEqual(res.skipped, false);
    assert.strictEqual(res.summary, "Condensed summary");
    assert.strictEqual(res.workingMemory, "Existing durable memory");
    assert.strictEqual(writeOrder.includes("conv:c1"), true);
    assert.strictEqual(writeOrder.includes("memory"), false);
    // Summary prompt receives the full active window including the latest turn
    assert.match(
      capturedBody,
      /Today: (Sun|Mon|Tue|Wed|Thu|Fri|Sat) \d{4}-\d{2}-\d{2}\\n\\n/,
    );
    assert.ok(capturedBody.includes("msg 1"));
    assert.ok(capturedBody.includes("msg 4"));
    // All 4 original messages are marked compacted and the digest is appended at the end
    const conv0 = conversations.list[0];
    assert.ok(conv0);
    assert.strictEqual(conv0.messages.length, 5);
    assert.strictEqual(conv0.messages[0]?.compacted, true);
    assert.strictEqual(conv0.messages[1]?.compacted, true);
    assert.strictEqual(conv0.messages[2]?.compacted, true);
    assert.strictEqual(conv0.messages[3]?.compacted, true);
    assert.strictEqual(conv0.messages[4]?.isCompactDigest, true);
    assert.strictEqual(typeof conv0.messages[4]?.timestamp, "number");
    // LLM only sees the single system digest
    const llm = getLlmMessages(conv0.messages);
    assert.strictEqual(llm.length, 1);
    assert.strictEqual(llm[0]?.role, "system");
    assert.ok(llm[0]?.content?.includes("Condensed summary"));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("repeating task and simple counter tools call PluginAPI with feature detection", async () => {
  let repeatAdded: unknown = null;
  let repeatUpdated: unknown = null;
  let counterToday: unknown = null;
  const mockAPI = {
    addTaskRepeatCfg: async (taskId: string, schedule: unknown) => {
      repeatAdded = { taskId, schedule };
      return "rc-1";
    },
    updateTaskRepeatCfg: async (id: string, updates: unknown) => {
      repeatUpdated = { id, updates };
    },
    getAllSimpleCounters: async () => [
      {
        id: "water",
        title: "Water",
        type: "ClickCounter",
        isEnabled: true,
        countOnDay: {},
      },
    ],
    setSimpleCounterToday: async (id: string, val: number) => {
      counterToday = { id, val };
    },
  };

  const addRes = await execTool(
    "manage_repeating_task",
    {
      action: "create",
      task_id: "t-1",
      quick_setting: "CUSTOM",
      repeat_cycle: "WEEKLY",
      repeat_every: 1,
      weekdays: ["mon", "wed", "fri"],
      skip_overdue: true,
    },
    mockAPI,
    "build",
    null,
  );
  assert.strictEqual(addRes.repeat_cfg_id, "rc-1");
  assert.deepStrictEqual(repeatAdded, {
    taskId: "t-1",
    schedule: {
      quickSetting: "CUSTOM",
      repeatCycle: "WEEKLY",
      repeatEvery: 1,
      skipOverdue: true,
      monday: true,
      tuesday: false,
      wednesday: true,
      thursday: false,
      friday: true,
      saturday: false,
      sunday: false,
    },
  });

  await execTool(
    "manage_repeating_task",
    { action: "update", repeat_cfg_id: "rc-1", is_paused: true },
    mockAPI,
    "build",
    null,
  );
  assert.deepStrictEqual(repeatUpdated, {
    id: "rc-1",
    updates: { isPaused: true },
  });

  const counters = await execTool<AnyRecord[]>(
    "get_counters",
    {},
    mockAPI,
    "plan",
    null,
  );
  assert.strictEqual(counters.length, 1);
  assert.strictEqual(counters[0]?.id, "water");

  await execTool(
    "update_counter",
    { counter_id: "water", action: "set_today", value: 6 },
    mockAPI,
    "build",
    null,
  );
  assert.deepStrictEqual(counterToday, { id: "water", val: 6 });
});

test("runAgentTurn persists final assistant reply and refreshes workingMemory across tool rounds", async () => {
  const ls = createMockLocalStorage();
  globalThis.localStorage = ls.api;
  const mock = createKeyedMockAPI();
  const pluginAPI = {
    ...mock.api,
    getTasks: async () => [],
    getAllProjects: async () => [],
    getAllTags: async () => [],
  } as unknown as PluginAPI;
  let mem = "initial";
  setMemoryAccessor({
    get: async () => mem,
    set: async (v) => {
      mem = v;
    },
  });
  const conversations: ConversationsStore = {
    activeId: "c1",
    list: [{ id: "c1", title: "New Chat", messages: [] }],
  };
  const seenRoundPayloads: AnyRecord[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, opts?: RequestInit) => {
    const body = JSON.parse(opts?.body as string);
    seenRoundPayloads.push(body);
    const hasToolResult = body.messages.some(
      (m: AnyRecord) => m.role === "tool",
    );
    if (!hasToolResult) {
      return {
        ok: true,
        headers: new Headers({ "content-type": "application/json" }),
        json: async () => ({
          choices: [
            {
              message: {
                role: "assistant",
                content: null,
                reasoning: "Need to persist the note first.",
                tool_calls: [
                  {
                    id: "tc1",
                    type: "function",
                    function: {
                      name: "update_memory",
                      arguments: JSON.stringify({
                        mode: "replace",
                        content: "updated-note",
                      }),
                    },
                  },
                ],
              },
            },
          ],
        }),
      };
    }
    return {
      ok: true,
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => ({
        choices: [
          {
            message: {
              role: "assistant",
              reasoning: "Memory saved, now reply briefly.",
              content: "All done!",
            },
          },
        ],
      }),
    };
  }) as unknown as typeof fetch;

  try {
    const events: Array<{
      type: string;
      messages?: ChatMessage[];
      updatedAt?: number | undefined;
    }> = [];
    await runAgentTurn({
      pluginAPI,
      conversations,
      convId: "c1",
      outboundPrompt: "Save note",
      config: {
        apiKey: "k",
        baseUrl: "https://example.test/v1",
        model: "test-model",
      },
      currentMode: "build",
      currentTaskId: null,
      getWorkingMemory: () => mem,
      tokenStats: { totalTokens: 0 } as TokenStats,
      abortController: new AbortController(),
      onEvent: (ev) => {
        events.push(ev);
      },
    });

    const finalEv = events.find((ev) => ev.type === "assistant-final");
    assert.ok(finalEv, "expected assistant-final event");
    assert.ok(
      Array.isArray(finalEv.messages),
      "assistant-final must include messages array",
    );
    assert.strictEqual(finalEv.messages?.at(-1)?.content, "All done!");
    assert.strictEqual(typeof finalEv.updatedAt, "number");

    const rawC1 = mock.keyed["conv:c1"];
    assert.ok(rawC1);
    const saved = JSON.parse(rawC1);
    const finalMsg = saved.messages.at(-1);
    assert.strictEqual(finalMsg.content, "All done!");
    assert.strictEqual(seenRoundPayloads.length, 2);
    const sysPrompt0 = String(
      seenRoundPayloads[0]?.messages?.[0]?.content || "",
    );
    const sysPrompt1 = String(
      seenRoundPayloads[1]?.messages?.[0]?.content || "",
    );
    const liveCtx0 = String(seenRoundPayloads[0]?.messages?.[1]?.content || "");
    assert.ok(sysPrompt0.includes("## Working Memory\ninitial"));
    assert.ok(sysPrompt1.includes("## Working Memory\nupdated-note"));
    assert.match(
      liveCtx0,
      /^\[Live Context: (Sun|Mon|Tue|Wed|Thu|Fri|Sat) \d{4}-\d{2}-\d{2} ~\d{2}:\d{2}\]/,
    );
    assert.strictEqual(liveCtx0.includes('"workingMemory"'), false);
    assert.deepStrictEqual(
      finalMsg.steps.map((s: AnyRecord) => s.type),
      ["thought", "tool", "thought"],
    );
    assert.strictEqual(
      finalMsg.steps[0].text,
      "Need to persist the note first.",
    );
    assert.strictEqual(finalMsg.steps[1].name, "update_memory");
    assert.strictEqual(finalMsg.steps[1].ok, true);
    assert.strictEqual(
      finalMsg.steps[2].text,
      "Memory saved, now reply briefly.",
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("saveConversations does not bump updatedAt on non-dirty active tab during tab switch", async () => {
  const ls = createMockLocalStorage();
  globalThis.localStorage = ls.api;
  const mock = createKeyedMockAPI();
  const convs: ConversationsStore = {
    activeId: "conv_b",
    list: [
      { id: "conv_a", title: "A", updatedAt: 100, messages: [] },
      { id: "conv_b", title: "B", updatedAt: 100, messages: [] },
    ],
  };
  await saveConversations(mock.api, convs, [], {} as TokenStats, [], {
    dirtyIds: ["conv_a"],
    metaDirty: true,
  });
  assert.strictEqual(convs.list.find((c) => c.id === "conv_b")?.updatedAt, 100);
});

test("buildContextSnapshot includes activeWorkContext when available", async () => {
  const mockAPI = {
    getTasks: async () => [
      { id: "t1", title: "Task 1", isDone: false, subTaskIds: ["t2"] },
      { id: "t2", title: "Task 2", isDone: false, parentId: "t1" },
    ],
    getAllProjects: async () => [{ id: "p1", title: "Work" }],
    getAllTags: async () => [],
    getActiveWorkContext: async () => ({
      id: "p1",
      type: "PROJECT",
      title: "Work",
      taskIds: ["t1", "t2"],
    }),
  } as unknown as PluginAPI;
  const snap = await buildContextSnapshot(mockAPI);
  assert.deepStrictEqual(snap.activeWorkContext, {
    id: "p1",
    type: "PROJECT",
    title: "Work",
    taskCount: 2,
  });
  assert.deepStrictEqual(snap.ctx.activeWorkContext, snap.activeWorkContext);
  assert.strictEqual(snap.activeTasks[0]?.subTaskCount, 1);
  assert.strictEqual(snap.activeTasks[1]?.parentId, "t1");
  assert.strictEqual("workingMemory" in snap.ctx, false);
  assert.strictEqual("todayDate" in snap.ctx, false);
});

test("buildContextSnapshot and get_tasks format deadlineWithTime and truncate notes with ellipsis", async () => {
  const deadlineMs = new Date(2026, 11, 28, 17, 30).getTime();
  const longNotes = "N".repeat(1300);
  const task1 = {
    id: "t1",
    title: "Submit report",
    isDone: false,
    deadlineDay: "2026-12-28",
    deadlineWithTime: deadlineMs,
    priority: 3,
    projectId: "p1",
    tagIds: ["tag-1"],
    notes: longNotes,
  };
  const mockAPI = {
    getTasks: async () => [task1],
    getSelectedTask: async () => task1,
    getAllProjects: async () => [{ id: "p1", title: "Work" }],
    getAllTags: async () => [{ id: "tag-1", title: "urgent" }],
  } as unknown as PluginAPI;

  const snap = await buildContextSnapshot(mockAPI, { currentTaskId: "t1" });
  assert.strictEqual(snap.selectedTask?.deadlineWithTime, "2026-12-28 17:30");
  assert.strictEqual(snap.selectedTask?.priority, 3);
  assert.strictEqual(snap.selectedTask?.projectId, "p1");
  assert.deepStrictEqual(snap.selectedTask?.tagIds, ["tag-1"]);
  assert.ok(
    snap.selectedTask?.notes?.includes(
      "… [truncated; call get_task for full notes]",
    ),
  );
  assert.strictEqual(snap.activeTasks[0]?.deadlineWithTime, "2026-12-28 17:30");

  const list = await execTool<AnyRecord[]>(
    "get_tasks",
    {},
    mockAPI,
    "plan",
    null,
  );
  assert.strictEqual(list[0]?.deadlineWithTime, "2026-12-28 17:30");
  assert.ok(typeof list[0]?.notes === "string" && list[0].notes.endsWith("…"));
});

test("get_notes reads SP notes with project, pinned, and search filters in plan mode", async () => {
  assert.ok(READ_ONLY_TOOLS.includes("get_notes"));
  const mockAPI = {
    getAppState: async () => ({
      notes: {
        n1: {
          id: "n1",
          projectId: "p1",
          isPinnedToToday: true,
          content: "Launch checklist: verify migrations",
          modified: 1000,
        },
        n2: {
          id: "n2",
          projectId: "p2",
          isPinnedToToday: false,
          content: "Grocery list: apples",
          modified: 2000,
        },
      },
    }),
  };

  const pinned = await execTool<AnyRecord[]>(
    "get_notes",
    { pinned_only: true },
    mockAPI,
    "plan",
    null,
  );
  assert.strictEqual(pinned.length, 1);
  assert.strictEqual(pinned[0]?.id, "n1");

  const byProject = await execTool<AnyRecord[]>(
    "get_notes",
    { project_id: "p2" },
    mockAPI,
    "plan",
    null,
  );
  assert.strictEqual(byProject.length, 1);
  assert.strictEqual(byProject[0]?.id, "n2");

  const searched = await execTool<AnyRecord[]>(
    "get_notes",
    { search_query: "MIGRATIONS" },
    mockAPI,
    "plan",
    null,
  );
  assert.strictEqual(searched.length, 1);
  assert.strictEqual(searched[0]?.id, "n1");
  assert.match(
    String(searched[0]?.modified),
    /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/,
  );

  const longNoteAPI = {
    getAppState: async () => ({
      notes: {
        long1: {
          id: "long1",
          projectId: null,
          isPinnedToToday: false,
          content: "A".repeat(1300),
          modified: new Date(2026, 11, 28, 17, 30).getTime(),
        },
      },
    }),
  };
  const truncated = await execTool<AnyRecord[]>(
    "get_notes",
    {},
    longNoteAPI,
    "plan",
    null,
  );
  assert.strictEqual(truncated.length, 1);
  assert.strictEqual(truncated[0]?.modified, "2026-12-28 17:30");
  assert.strictEqual(String(truncated[0]?.content).length, 1200);
  assert.ok(String(truncated[0]?.content).endsWith("…"));
});

test("open_in_app calls openProject and selectTask and handles unsupported APIs", async () => {
  assert.ok(READ_ONLY_TOOLS.includes("open_in_app"));
  const calls: Array<[string, string]> = [];
  const mockAPI = {
    openProject: async (id: string) => calls.push(["openProject", id]),
    selectTask: async (id: string) => calls.push(["selectTask", id]),
  };

  const res = await execTool(
    "open_in_app",
    { project_id: "p1", task_id: "t1" },
    mockAPI,
    "plan",
    null,
  );
  assert.strictEqual(res.success, true);
  assert.deepStrictEqual(calls, [
    ["openProject", "p1"],
    ["selectTask", "t1"],
  ]);

  const missing = await execTool(
    "open_in_app",
    { task_id: "t1" },
    {},
    "plan",
    null,
  );
  assert.ok(missing.error.includes("not supported"));
});

test("manage_project delete uses openDialog confirmation and respects cancellation", async () => {
  let deletedId: string | null = null;
  let dialogResult = "Cancel";
  const mockAPI = {
    getAllProjects: async () => [{ id: "p9", title: "Old Project" }],
    openDialog: async () => dialogResult,
    deleteProject: async (id: string) => {
      deletedId = id;
    },
  };

  const cancelled = await execTool(
    "manage_project",
    { action: "delete", project_id: "p9" },
    mockAPI,
    "build",
    null,
  );
  assert.strictEqual(deletedId, null);
  assert.ok(cancelled.error.includes("cancelled"));

  dialogResult = "Delete";
  const confirmed = await execTool(
    "manage_project",
    { action: "delete", project_id: "p9" },
    mockAPI,
    "build",
    null,
  );
  assert.strictEqual(confirmed.success, true);
  assert.strictEqual(deletedId, "p9");
});

test("get_task returns full notes and subtasks, and get_tasks enforces limit", async () => {
  assert.ok(READ_ONLY_TOOLS.includes("get_task"));
  const longNote = "A".repeat(400);
  const mockAPI = {
    getTasks: async () => [
      {
        id: "t1",
        title: "Parent",
        notes: longNote,
        isDone: false,
        tagIds: [],
        subTaskIds: ["st1"],
      },
      {
        id: "st1",
        title: "Subtask 1",
        parentId: "t1",
        isDone: false,
        timeEstimate: 900000,
      },
      { id: "t2", title: "Extra 1", isDone: false },
      { id: "t3", title: "Extra 2", isDone: false },
    ],
  };

  const full = await execTool(
    "get_task",
    { task_id: "t1" },
    mockAPI,
    "plan",
    null,
  );
  assert.strictEqual(full.notes.length, 400);
  assert.strictEqual(full.subTasks.length, 1);
  assert.strictEqual(full.subTasks[0].id, "st1");

  const batch = await execTool(
    "get_task",
    { task_ids: ["t1", "t2", "missing-id"] },
    mockAPI,
    "plan",
    null,
  );
  assert.strictEqual(batch.tasks.length, 2);
  assert.deepStrictEqual(batch.missingIds, ["missing-id"]);

  const capped = await execTool(
    "get_tasks",
    { limit: 2 },
    mockAPI,
    "plan",
    null,
  );
  assert.strictEqual(capped.truncated, true);
  assert.strictEqual(capped.totalMatched, 4);
  assert.strictEqual(capped.tasks.length, 2);
  // Compact output omits empty arrays / null notes
  assert.strictEqual("notes" in capped.tasks[1], false);
});

test("batch create_task and update_task with add_tags/remove_tags return batch undo", async () => {
  let nextId = 1;
  const tasks = [
    {
      id: "t1",
      title: "Alpha",
      notes: "Line 1",
      tagIds: ["tag-a", "tag-b"],
      isDone: false,
    },
  ];
  const updatesApplied: Array<{ id: string; patch: AnyRecord }> = [];
  const mockAPI = {
    getTasks: async () => tasks,
    getAllTags: async () => [
      { id: "tag-a", title: "alpha" },
      { id: "tag-b", title: "beta" },
      { id: "tag-c", title: "gamma" },
    ],
    addTask: async (d: AnyRecord) => `created-${nextId++}-${d.title}`,
    updateTask: async (id: string, patch: AnyRecord) => {
      updatesApplied.push({ id, patch });
    },
  };

  const created = await execTool(
    "create_task",
    { tasks: [{ title: "One" }, { title: "Two" }] },
    mockAPI,
    "build",
    null,
  );
  assert.strictEqual(created.success, true);
  assert.strictEqual(created.created.length, 2);
  assert.strictEqual(created._undo.type, "batch");
  assert.strictEqual(created._undo.items.length, 2);

  const updated = await execTool(
    "update_task",
    {
      updates: [
        {
          task_id: "t1",
          append_notes: "Line 2",
          add_tags: ["gamma"],
          remove_tags: ["alpha"],
        },
      ],
    },
    mockAPI,
    "build",
    null,
  );
  assert.strictEqual(updated.success, true);
  assert.deepStrictEqual(updatesApplied[0]?.patch.tagIds, ["tag-b", "tag-c"]);
  assert.strictEqual(updatesApplied[0]?.patch.notes, "Line 1\nLine 2");
  assert.strictEqual(updated._undo.type, "batch");
});

test("getLlmMessages trims prior-turn reasoning and large tool outputs when enabled", () => {
  const bigToolJson = JSON.stringify({ items: "x".repeat(800) });
  const history: ChatMessage[] = [
    { role: "user", content: "Turn 1" },
    {
      role: "assistant",
      content: null,
      reasoning: "Old hidden chain of thought",
      thoughtSignature: "sig-old",
      tool_calls: [
        {
          id: "tc1",
          type: "function",
          function: { name: "get_tasks", arguments: "{}" },
        },
      ],
    },
    { role: "tool", tool_call_id: "tc1", content: bigToolJson },
    { role: "assistant", content: "Done 1", reasoning: "Old summary thought" },
    { role: "user", content: "Turn 2" },
    {
      role: "assistant",
      content: null,
      reasoning: "Current turn thought",
      thoughtSignature: "sig-now",
      tool_calls: [
        {
          id: "tc2",
          type: "function",
          function: { name: "get_tasks", arguments: "{}" },
        },
      ],
    },
    { role: "tool", tool_call_id: "tc2", content: bigToolJson },
  ];

  const trimmed = getLlmMessages(history, { trimPriorHistory: true });
  assert.strictEqual(trimmed[1]?.reasoning, undefined);
  assert.strictEqual(trimmed[1]?.thoughtSignature, undefined);
  assert.ok(trimmed[2]?.content?.includes("[earlier-turn output trimmed"));
  assert.strictEqual(trimmed[3]?.reasoning, undefined);
  // Current turn stays completely intact
  assert.strictEqual(trimmed[5]?.reasoning, "Current turn thought");
  assert.strictEqual(trimmed[5]?.thoughtSignature, "sig-now");
  assert.strictEqual(trimmed[6]?.content, bigToolJson);

  const untrimmed = getLlmMessages(history, { trimPriorHistory: false });
  assert.strictEqual(untrimmed[1]?.reasoning, "Old hidden chain of thought");
  assert.strictEqual(untrimmed[2]?.content, bigToolJson);
});

test("runCompactTurn keeps complete user-led tail when last turn used tool calls", async () => {
  const ls = createMockLocalStorage();
  globalThis.localStorage = ls.api;
  const mock = createKeyedMockAPI();

  const conversations: ConversationsStore = {
    activeId: "c-tool-compact",
    list: [
      {
        id: "c-tool-compact",
        title: "Test",
        messages: [
          { role: "user", content: "Earlier question" },
          { role: "assistant", content: "Earlier answer" },
          { role: "user", content: "Update task" },
          {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "tc_last",
                type: "function",
                function: { name: "update_task", arguments: "{}" },
              },
            ],
          },
          { role: "tool", tool_call_id: "tc_last", content: '{"ok":true}' },
          { role: "assistant", content: "Updated!" },
        ],
      },
    ],
  };

  let capturedToolCompactBody = "";
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, opts?: RequestInit) => {
    capturedToolCompactBody = typeof opts?.body === "string" ? opts.body : "";
    return {
      ok: true,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                threadSummary: "Earlier summary including tool call",
                extractedLearnings: "",
              }),
            },
          },
        ],
      }),
    };
  }) as unknown as typeof fetch;

  try {
    const res = await runCompactTurn({
      pluginAPI: mock.api,
      conversations,
      convId: "c-tool-compact",
      config: {
        apiKey: "k",
        baseUrl: "https://example.test/v1",
        model: "test-model",
      },
      tokenStats: { totalTokens: 500 } as TokenStats,
      abortController: new AbortController(),
    });
    assert.strictEqual(res.skipped, false);
    // Full activeWindow including latest tool chain is sent to the summary LLM
    assert.ok(capturedToolCompactBody.includes("Update task"));
    assert.ok(capturedToolCompactBody.includes("Updated!"));
    const conv0 = conversations.list[0];
    assert.ok(conv0);
    assert.strictEqual(conv0.messages.length, 7);
    for (let i = 0; i < 6; i++) {
      assert.strictEqual(conv0.messages[i]?.compacted, true);
    }
    assert.strictEqual(conv0.messages[6]?.isCompactDigest, true);
    assert.strictEqual(typeof conv0.messages[6]?.timestamp, "number");
    const llm = getLlmMessages(conv0.messages);
    // Digest (system) only — no orphaned tool_calls or buried tail
    assert.strictEqual(llm.length, 1);
    assert.strictEqual(llm[0]?.role, "system");
    assert.ok(llm[0]?.content?.includes("Earlier summary including tool call"));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("loadConversations prefers local backup on equal updatedAt when backup has un-trimmed detail or newer proposal state", async () => {
  const ls = createMockLocalStorage();
  globalThis.localStorage = ls.api;
  const mock = createKeyedMockAPI();
  const ts = 1_700_000_500_000;

  // 1. Equal timestamp & message count, backup has un-trimmed local detail (reasoning_details + step undo)
  mock.keyed["conv-meta"] = JSON.stringify({
    activeId: "c1",
    metaUpdatedAt: ts,
    order: ["c1"],
  });
  mock.keyed["conv:c1"] = JSON.stringify({
    id: "c1",
    title: "Chat",
    updatedAt: ts,
    messages: [
      { role: "user", content: "Plan day" },
      {
        role: "assistant",
        content: "Planned.",
        steps: [{ type: "tool", name: "create_task", ok: true }],
      },
    ],
  });
  ls.store[CONVERSATIONS_BACKUP_KEY] = JSON.stringify({
    activeId: "c1",
    metaUpdatedAt: ts,
    list: [
      {
        id: "c1",
        title: "Chat",
        updatedAt: ts,
        messages: [
          { role: "user", content: "Plan day" },
          {
            role: "assistant",
            content: "Planned.",
            reasoning_details: [{ type: "reasoning.text", text: "Local CoT" }],
            steps: [
              {
                type: "tool",
                name: "create_task",
                ok: true,
                undo: { type: "delete_created_task", taskId: "t1" },
              },
            ],
          },
        ],
      },
    ],
  });

  const loadedDetail = await loadConversations(mock.api);
  const c1Detail = loadedDetail?.list.find((c) => c.id === "c1");
  assert.ok(c1Detail?.messages[1]?.reasoning_details);
  const step0 = c1Detail?.messages[1]?.steps?.[0];
  assert.ok(step0 && step0.type === "tool" && step0.undo);

  // 2. Equal timestamp & message count, backup has newer proposal status ("applied" > "pending")
  mock.keyed["conv:c1"] = JSON.stringify({
    id: "c1",
    title: "Chat",
    updatedAt: ts,
    messages: [
      {
        role: "assistant",
        content: "Proposal",
        proposal: {
          id: "p1",
          summary: "Create task",
          status: "pending",
          actions: [
            {
              id: "a1",
              label: "Create",
              tool: "create_task",
              args: { title: "X" },
              status: "pending",
            },
          ],
        },
      },
    ],
  });
  ls.store[CONVERSATIONS_BACKUP_KEY] = JSON.stringify({
    activeId: "c1",
    metaUpdatedAt: ts,
    list: [
      {
        id: "c1",
        title: "Chat",
        updatedAt: ts,
        messages: [
          {
            role: "assistant",
            content: "Proposal",
            proposal: {
              id: "p1",
              summary: "Create task",
              status: "applied",
              actions: [
                {
                  id: "a1",
                  label: "Create",
                  tool: "create_task",
                  args: { title: "X" },
                  status: "applied",
                },
              ],
            },
          },
        ],
      },
    ],
  });

  const loadedProp = await loadConversations(mock.api);
  const c1Prop = loadedProp?.list.find((c) => c.id === "c1");
  assert.strictEqual(c1Prop?.messages[0]?.proposal?.status, "applied");
});

test("sliceMessagesSafely advances past leading assistant tool_calls turn", () => {
  const history = [
    { role: "user", content: "hello" },
    { role: "assistant", tool_calls: [{ id: "call_1" }] },
    { role: "tool", tool_call_id: "call_1", content: "{}" },
    { role: "assistant", content: "done" },
  ] as unknown as ChatMessage[];
  const safe = sliceMessagesSafely(history, 3);
  assert.strictEqual(safe.length, 1);
  assert.strictEqual(safe[0]?.role, "assistant");
  assert.strictEqual(safe[0]?.content, "done");
});

test("get_tasks done_only returns only completed tasks without active tasks", async () => {
  const mockAPI = {
    getTasks: async () => [
      { id: "t-open", title: "Active banking task", isDone: false },
      { id: "t-done-1", title: "Finished 1", isDone: true },
      { id: "t-done-2", title: "Finished 2", isDone: true },
    ],
  };
  const res = await execTool<AnyRecord[]>(
    "get_tasks",
    { done_only: true },
    mockAPI,
    "plan",
    null,
  );
  assert.deepStrictEqual(
    res.map((t) => t.id),
    ["t-done-1", "t-done-2"],
  );
});

test("delete_task supports batch task_ids behind a single confirmation dialog", async () => {
  const deleted: string[] = [];
  const confirmCalls: string[] = [];
  const mockAPI = {
    getTasks: async () => [
      { id: "d1", title: "Old task 1", isDone: true },
      { id: "d2", title: "Old task 2", isDone: true },
    ],
    deleteTask: async (id: string) => {
      deleted.push(id);
    },
    openDialog: async (cfg: { htmlContent: string }) => {
      confirmCalls.push(cfg.htmlContent);
      return "Delete";
    },
  };
  const res = await execTool(
    "delete_task",
    { task_ids: ["d1", "d2", "d1"] },
    mockAPI,
    "build",
    null,
  );
  assert.strictEqual(res.success, true);
  assert.strictEqual(res.deletedCount, 2);
  assert.strictEqual(confirmCalls.length, 1);
  assert.ok(confirmCalls[0]?.includes("2 tasks"));
  assert.deepStrictEqual(deleted, ["d1", "d2"]);

  const badRes = await execTool("delete_task", {}, mockAPI, "build", null);
  assert.ok(typeof badRes.error === "string");
});

test("setMemoryAccessor isolates working memory and restore_memory undo per HostAdapter", async () => {
  const hostA = createSpHostAdapter({} as PluginAPI);
  const hostB = createSpHostAdapter({} as PluginAPI);
  let memA = "alpha";
  let memB = "beta";
  setMemoryAccessor(
    {
      get: async () => memA,
      set: async (v) => {
        memA = v;
      },
    },
    hostA,
  );
  setMemoryAccessor(
    {
      get: async () => memB,
      set: async (v) => {
        memB = v;
      },
    },
    hostB,
  );

  await Promise.all([
    executeTool(
      "update_memory",
      { mode: "append", content: "note-A" },
      hostA,
      "build",
    ),
    executeTool(
      "update_memory",
      { mode: "append", content: "note-B" },
      hostB,
      "build",
    ),
  ]);
  assert.strictEqual(memA, "alpha\n- note-A");
  assert.strictEqual(memB, "beta\n- note-B");

  const revertedA = await revertToolAction(
    { type: "restore_memory", previous: "alpha" },
    hostA,
  );
  assert.strictEqual(revertedA, true);
  assert.strictEqual(memA, "alpha");
  assert.strictEqual(memB, "beta\n- note-B");
});

test("findEvictionCandidate prefers LRU over last-in-list and spares active chat", () => {
  const store: ConversationsStore = {
    activeId: "c_active_oldest",
    list: [
      {
        id: "c_active_oldest",
        title: "Active Old",
        updatedAt: 10,
        messages: [],
      },
      { id: "c_middle_lru", title: "LRU", updatedAt: 20, messages: [] },
      {
        id: "c_last_recent",
        title: "Recent Last",
        updatedAt: 999,
        messages: [],
      },
    ],
  };
  assert.strictEqual(findEvictionCandidate(store)?.id, "c_middle_lru");

  // Single conversation falls back to that conversation.
  const single: ConversationsStore = {
    activeId: "only",
    list: [{ id: "only", title: "Only", updatedAt: 10, messages: [] }],
  };
  assert.strictEqual(findEvictionCandidate(single)?.id, "only");
});

test("manage_project create/update, manage_tag update, and reorder_tasks emit reversible undo payloads", async () => {
  const projects: Array<{
    id: string;
    title: string;
    theme?: { primary?: string };
    taskIds?: string[];
  }> = [
    {
      id: "p1",
      title: "Original",
      theme: { primary: "#111111" },
      taskIds: ["t1", "t2"],
    },
  ];
  const tags: Array<{
    id: string;
    title: string;
    color?: string | null;
    icon?: string | null;
  }> = [{ id: "tag1", title: "Focus", color: "#222222", icon: "star" }];
  const reorderCalls: Array<{
    taskIds: string[];
    contextId: string;
    contextType: string;
  }> = [];

  const mockAPI = {
    getAllProjects: async () =>
      projects.map((p) => ({
        ...p,
        theme: p.theme ? { ...p.theme } : undefined,
      })),
    addProject: async (data: {
      title: string;
      theme?: { primary?: string };
    }) => {
      const id = "p_new";
      projects.push({
        id,
        title: data.title,
        ...(data.theme ? { theme: data.theme } : {}),
      });
      return id;
    },
    updateProject: async (
      id: string,
      patch: { title?: string; theme?: { primary?: string } },
    ) => {
      const p = projects.find((x) => x.id === id);
      if (p) {
        if (patch.title !== undefined) p.title = patch.title;
        if (patch.theme !== undefined) p.theme = { ...patch.theme };
      }
    },
    deleteProject: async (id: string) => {
      const idx = projects.findIndex((x) => x.id === id);
      if (idx >= 0) projects.splice(idx, 1);
    },
    getAllTags: async () => tags.map((t) => ({ ...t })),
    updateTag: async (
      id: string,
      patch: { title?: string; color?: string | null; icon?: string | null },
    ) => {
      const t = tags.find((x) => x.id === id);
      if (t) {
        if (patch.title !== undefined) t.title = patch.title;
        if (patch.color !== undefined) t.color = patch.color;
        if (patch.icon !== undefined) t.icon = patch.icon;
      }
    },
    getTasks: async () => [],
    reorderTasks: async (
      taskIds: string[],
      contextId: string,
      contextType: string,
    ) => {
      reorderCalls.push({ taskIds, contextId, contextType });
    },
  };

  // manage_project create -> undo deletes created project
  const createRes = await execTool(
    "manage_project",
    { action: "create", title: "Temp" },
    mockAPI,
    "build",
    null,
  );
  assert.strictEqual(projects.length, 2);
  assert.strictEqual(
    await revertToolAction(createRes._undo, mockAPI as unknown as PluginAPI),
    true,
  );
  assert.strictEqual(projects.length, 1);

  // manage_project update -> undo restores title and theme
  const updProjRes = await execTool(
    "manage_project",
    { action: "update", project_id: "p1", title: "Renamed", color: "#ff0000" },
    mockAPI,
    "build",
    null,
  );
  assert.strictEqual(projects[0]?.title, "Renamed");
  assert.strictEqual(
    await revertToolAction(updProjRes._undo, mockAPI as unknown as PluginAPI),
    true,
  );
  assert.strictEqual(projects[0]?.title, "Original");
  assert.strictEqual(projects[0]?.theme?.primary, "#111111");

  // manage_tag update -> undo restores title/color/icon
  const updTagRes = await execTool(
    "manage_tag",
    { action: "update", tag_id: "tag1", title: "Deep", color: "#00ff00" },
    mockAPI,
    "build",
    null,
  );
  assert.strictEqual(tags[0]?.title, "Deep");
  assert.strictEqual(
    await revertToolAction(updTagRes._undo, mockAPI as unknown as PluginAPI),
    true,
  );
  assert.strictEqual(tags[0]?.title, "Focus");
  assert.strictEqual(tags[0]?.color, "#222222");

  // reorder_tasks -> undo restores previous order
  const reorderRes = await execTool(
    "reorder_tasks",
    { task_ids: ["t2", "t1"], context_id: "p1", context_type: "project" },
    mockAPI,
    "build",
    null,
  );
  assert.deepStrictEqual(reorderCalls.at(-1)?.taskIds, ["t2", "t1"]);
  assert.strictEqual(
    await revertToolAction(reorderRes._undo, mockAPI as unknown as PluginAPI),
    true,
  );
  assert.deepStrictEqual(reorderCalls.at(-1)?.taskIds, ["t1", "t2"]);
});

test("saveMcpAuthTokens/loadMcpAuthTokens uses localStorage only as fallback and clears stale entries", async () => {
  const localKey = "ai-assistant-mcp-tokens";
  const localStore: Record<string, string> = {
    [localKey]: JSON.stringify({ "https://stale.example": "old-token" }),
  };
  const prevLocalStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (k: string) => localStore[k] ?? null,
    setItem: (k: string, v: string) => {
      localStore[k] = v;
    },
    removeItem: (k: string) => {
      delete localStore[k];
    },
    clear: () => {},
    key: () => null,
    length: 0,
  } as Storage;

  try {
    const secrets: Record<string, string> = {};
    const mockAPI = {
      setSecret: async (k: string, v: string) => {
        secrets[k] = v;
      },
      getSecret: async (k: string) => secrets[k] ?? null,
    } as unknown as PluginAPI;

    await saveMcpAuthTokens(mockAPI, { "https://mcp.example": "tok-123" });
    assert.strictEqual(
      secrets.mcpAuthTokens,
      JSON.stringify({ "https://mcp.example": "tok-123" }),
    );
    assert.strictEqual(localStore[localKey], undefined);

    // Clearing without deleteSecret falls back to setSecret(key, "").
    await saveMcpAuthTokens(mockAPI, {});
    assert.strictEqual(secrets.mcpAuthTokens, "");
    assert.strictEqual(localStore[localKey], undefined);

    // When getSecret returns null, leftover localStorage is NOT resurrected.
    delete secrets.mcpAuthTokens;
    localStore[localKey] = JSON.stringify({ "https://ghost.example": "ghost" });
    assert.deepStrictEqual(await loadMcpAuthTokens(mockAPI), {});

    // When getSecret returns a value, stale localStorage copy is removed.
    secrets.mcpAuthTokens = JSON.stringify({ "https://live.example": "live" });
    assert.deepStrictEqual(await loadMcpAuthTokens(mockAPI), {
      "https://live.example": "live",
    });
    assert.strictEqual(localStore[localKey], undefined);

    // When setSecret/getSecret throw, localStorage fallback saves and loads.
    const throwingAPI = {
      setSecret: async () => {
        throw new Error("boom");
      },
      getSecret: async () => {
        throw new Error("boom");
      },
    } as unknown as PluginAPI;
    await saveMcpAuthTokens(throwingAPI, { "https://fb.example": "fb-tok" });
    assert.strictEqual(
      localStore[localKey],
      JSON.stringify({ "https://fb.example": "fb-tok" }),
    );
    assert.deepStrictEqual(await loadMcpAuthTokens(throwingAPI), {
      "https://fb.example": "fb-tok",
    });
  } finally {
    globalThis.localStorage = prevLocalStorage;
  }
});

test("update_counter and manage_repeating_task emit and revert undo payloads", async () => {
  const today = getLocalTodayStr();
  const counterState: {
    id: string;
    title: string;
    isEnabled: boolean;
    countOnDay: Record<string, number>;
    toggled: boolean;
  } = {
    id: "c1",
    title: "Water",
    isEnabled: true,
    countOnDay: { [today]: 2, "2026-01-01": 5 },
    toggled: false,
  };
  const repeatCfg: Record<string, unknown> = {
    id: "rc1",
    repeatCycle: "DAILY",
    repeatEvery: 1,
    startTime: "09:00",
  };

  const mockAPI = {
    getAllSimpleCounters: async () => [
      {
        ...counterState,
        countOnDay: { ...counterState.countOnDay },
      },
    ],
    setSimpleCounterToday: async (_id: string, val: number) => {
      counterState.countOnDay[today] = val;
    },
    setSimpleCounterDate: async (_id: string, date: string, val: number) => {
      counterState.countOnDay[date] = val;
    },
    incrementCounter: async (_id: string, delta = 1) => {
      const next = (counterState.countOnDay[today] ?? 0) + delta;
      counterState.countOnDay[today] = next;
      return next;
    },
    decrementCounter: async (_id: string, delta = 1) => {
      const next = (counterState.countOnDay[today] ?? 0) - delta;
      counterState.countOnDay[today] = next;
      return next;
    },
    toggleSimpleCounter: async () => {
      counterState.toggled = !counterState.toggled;
    },
    updateSimpleCounter: async (
      _id: string,
      patch: Record<string, unknown>,
    ) => {
      if (typeof patch.title === "string") counterState.title = patch.title;
      if (typeof patch.isEnabled === "boolean") {
        counterState.isEnabled = patch.isEnabled;
      }
    },
    getAppState: async () => ({
      taskRepeatCfgs: { entities: { rc1: { ...repeatCfg } } },
    }),
    updateTaskRepeatCfg: async (
      _id: string,
      patch: Record<string, unknown>,
    ) => {
      Object.assign(repeatCfg, patch);
    },
  };

  // set_today
  const setTodayRes = await execTool(
    "update_counter",
    { counter_id: "c1", action: "set_today", value: 9 },
    mockAPI,
    "build",
    null,
  );
  assert.strictEqual(counterState.countOnDay[today], 9);
  assert.strictEqual(
    await revertToolAction(setTodayRes._undo, mockAPI as unknown as PluginAPI),
    true,
  );
  assert.strictEqual(counterState.countOnDay[today], 2);

  // set_date
  const setDateRes = await execTool(
    "update_counter",
    { counter_id: "c1", action: "set_date", date: "2026-01-01", value: 1 },
    mockAPI,
    "build",
    null,
  );
  assert.strictEqual(counterState.countOnDay["2026-01-01"], 1);
  assert.strictEqual(
    await revertToolAction(setDateRes._undo, mockAPI as unknown as PluginAPI),
    true,
  );
  assert.strictEqual(counterState.countOnDay["2026-01-01"], 5);

  // increment
  const incRes = await execTool(
    "update_counter",
    { counter_id: "c1", action: "increment", value: 3 },
    mockAPI,
    "build",
    null,
  );
  assert.strictEqual(counterState.countOnDay[today], 5);
  assert.strictEqual(
    await revertToolAction(incRes._undo, mockAPI as unknown as PluginAPI),
    true,
  );
  assert.strictEqual(counterState.countOnDay[today], 2);

  // decrement
  const decRes = await execTool(
    "update_counter",
    { counter_id: "c1", action: "decrement", value: 1 },
    mockAPI,
    "build",
    null,
  );
  assert.strictEqual(counterState.countOnDay[today], 1);
  assert.strictEqual(
    await revertToolAction(decRes._undo, mockAPI as unknown as PluginAPI),
    true,
  );
  assert.strictEqual(counterState.countOnDay[today], 2);

  // toggle
  const togRes = await execTool(
    "update_counter",
    { counter_id: "c1", action: "toggle" },
    mockAPI,
    "build",
    null,
  );
  assert.strictEqual(counterState.toggled, true);
  assert.strictEqual(
    await revertToolAction(togRes._undo, mockAPI as unknown as PluginAPI),
    true,
  );
  assert.strictEqual(counterState.toggled, false);

  // update_meta
  const metaRes = await execTool(
    "update_counter",
    {
      counter_id: "c1",
      action: "update_meta",
      title: "Hydration",
      is_enabled: false,
    },
    mockAPI,
    "build",
    null,
  );
  assert.strictEqual(counterState.title, "Hydration");
  assert.strictEqual(counterState.isEnabled, false);
  assert.strictEqual(
    await revertToolAction(metaRes._undo, mockAPI as unknown as PluginAPI),
    true,
  );
  assert.strictEqual(counterState.title, "Water");
  assert.strictEqual(counterState.isEnabled, true);

  // manage_repeating_task update
  const repeatRes = await execTool(
    "manage_repeating_task",
    {
      action: "update",
      repeat_cfg_id: "rc1",
      repeat_cycle: "WEEKLY",
      repeat_every: 2,
    },
    mockAPI,
    "build",
    null,
  );
  assert.strictEqual(repeatCfg.repeatCycle, "WEEKLY");
  assert.strictEqual(repeatCfg.repeatEvery, 2);
  assert.strictEqual(
    await revertToolAction(repeatRes._undo, mockAPI as unknown as PluginAPI),
    true,
  );
  assert.strictEqual(repeatCfg.repeatCycle, "DAILY");
  assert.strictEqual(repeatCfg.repeatEvery, 1);
});

test("update_counter increment/decrement omits _undo when SP omits existing counter record", async () => {
  const today = new Date().toISOString().slice(0, 10);
  const countOnDay: Record<string, number> = { [today]: 2 };
  const mockAPI = {
    getAllSimpleCounters: async () => [],
    getAppState: async () => ({ simpleCounters: [] }),
    incrementCounter: async (_id: string, delta: number) => {
      countOnDay[today] = (countOnDay[today] ?? 0) + delta;
      return countOnDay[today];
    },
    decrementCounter: async (_id: string, delta: number) => {
      countOnDay[today] = (countOnDay[today] ?? 0) - delta;
      return countOnDay[today];
    },
  };

  const incRes = await execTool(
    "update_counter",
    { counter_id: "missing-counter", action: "increment", value: 2 },
    mockAPI,
    "build",
    null,
  );
  assert.strictEqual(incRes.success, true);
  assert.strictEqual(incRes.value, 4);
  assert.strictEqual(incRes._undo, undefined);

  const decRes = await execTool(
    "update_counter",
    { counter_id: "missing-counter", action: "decrement", value: 1 },
    mockAPI,
    "build",
    null,
  );
  assert.strictEqual(decRes.success, true);
  assert.strictEqual(decRes.value, 3);
  assert.strictEqual(decRes._undo, undefined);
});
