import assert from "node:assert";
import type { Task } from "@super-productivity/plugin-api";
import { test } from "vite-plus/test";
import {
  autoNameConv,
  buildContextSnapshot,
  buildToolStepSummary,
  getLlmMessages,
  restoreStats,
  runAgentTurn,
} from "../src/agent.ts";
import { callOpenAI, parseSseStream } from "../src/api.ts";
import {
  BRIDGE_CHANNEL,
  isHostBridgeMessage,
  isIframeBridgeMessage,
} from "../src/bridge.ts";
import { CONVERSATIONS_BACKUP_KEY } from "../src/config.ts";
import {
  closeConversationInStore,
  collectUndoableStepsFromMessages,
  findRerunUserIndex,
  mergeSyncedConversations,
  pruneOrphanedToolMessages,
  renameConversationInStore,
  switchConversationInStore,
} from "../src/conversations.ts";
import { parsePlannedTime } from "../src/date.ts";
import {
  clearDiagnosticErrors,
  generateDiagnosticDump,
} from "../src/diagnostics.ts";
import { createSpHostAdapter, type HostAdapter } from "../src/host-adapter.ts";
import {
  disconnectAllMcpServers,
  executeMcpTool,
  getMcpServersConfig,
  syncMcpServers,
} from "../src/mcp.ts";
import {
  buildGeminiRequestBody,
  fetchGoogleModels,
} from "../src/providers/google.ts";
import { fetchWithRetry, readSseDataLines } from "../src/providers/http.ts";
import {
  loadConfig,
  saveConfig,
  saveConversations,
  saveConversationsSyncBackup,
  setConversationSyncEnabled,
  SYNC_TEXT_ATTACHMENT_MAX_CHARS,
  SYNC_TOOL_CONTENT_MAX_CHARS,
} from "../src/storage.ts";
import { executeTool, setMemoryAccessor } from "../src/tools.ts";
import type {
  ChatMessage,
  ConversationsStore,
  TokenStats,
} from "../src/types.ts";

function makeSseResponse(chunks: string[]): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(enc.encode(c));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

test("fetchWithRetry never retries 4xx client errors and aborts during retry backoff", async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      fetchWithRetry(
        "https://example.test/v1/chat",
        { method: "POST" },
        {
          fetchImpl: async () => {
            calls++;
            return new Response(
              JSON.stringify({ error: { message: "Bad API key" } }),
              { status: 401 },
            );
          },
        },
      ),
    /API 401: Bad API key/,
  );
  assert.strictEqual(calls, 1, "401 must not be retried");

  // Retry 429 with Retry-After: 0 and succeed
  let retryCalls = 0;
  const okResp = await fetchWithRetry(
    "https://example.test/v1/chat",
    { method: "POST" },
    {
      fetchImpl: async () => {
        retryCalls++;
        if (retryCalls === 1) {
          return new Response("rate limited", {
            status: 429,
            headers: { "retry-after": "0" },
          });
        }
        return new Response("ok", { status: 200 });
      },
    },
  );
  assert.strictEqual(okResp.status, 200);
  assert.strictEqual(retryCalls, 2);

  // Abort during 500 backoff resolves immediately as AbortError
  const ac = new AbortController();
  const t0 = Date.now();
  const p = fetchWithRetry(
    "https://example.test/v1/chat",
    { method: "POST" },
    {
      signal: ac.signal,
      fetchImpl: async () => {
        setTimeout(() => ac.abort(), 15);
        return new Response("server error", { status: 500 });
      },
    },
  );
  await assert.rejects(
    () => p,
    (err: unknown) => err instanceof Error && err.name === "AbortError",
  );
  assert.ok(Date.now() - t0 < 500, "backoff must abort promptly");
});

test("readSseDataLines flushes trailing unterminated line on EOF", async () => {
  const seen: string[] = [];
  const resp = makeSseResponse([
    'data: {"a":1}\n',
    'data: {"b":2}', // no trailing newline
  ]);
  await readSseDataLines(resp, (d) => seen.push(d));
  assert.deepStrictEqual(seen, ['{"a":1}', '{"b":2}']);
});

test("parseSseStream merges reasoning_details by (index, id, type) and throws on in-band error", async () => {
  const resp = makeSseResponse([
    'data: {"id":"gen_1","choices":[{"delta":{"reasoning_details":[{"index":0,"id":"r1","type":"reasoning.text","text":"Step 1. "}]}}]}\n',
    'data: {"choices":[{"delta":{"reasoning_details":[{"index":0,"id":"r1","type":"reasoning.text","text":"Step 2.","signature":"sig_abc"}]}}]}\n',
    'data: {"choices":[{"delta":{"content":"Done"},"finish_reason":"stop"}]}\n',
  ]);
  const parsed = await parseSseStream(resp);
  const msg = parsed.choices[0]?.message;
  assert.strictEqual(msg?.content, "Done");
  assert.strictEqual(msg?.reasoning, "Step 1. Step 2.");
  assert.strictEqual(msg?.reasoning_details?.length, 1);
  assert.strictEqual(msg?.reasoning_details?.[0]?.text, "Step 1. Step 2.");
  assert.strictEqual(msg?.reasoning_details?.[0]?.signature, "sig_abc");

  const errResp = makeSseResponse([
    'data: {"error":{"message":"Upstream provider overloaded","code":503}}\n',
  ]);
  await assert.rejects(
    () => parseSseStream(errResp),
    /Upstream provider overloaded/,
  );
});

test("callOpenAI sends top-level cache_control, per-conv session header, and uses authoritative usage.cost", async () => {
  let seenHeaders: Record<string, string> = {};
  let seenBody: Record<string, unknown> = {};
  const tokenStats: TokenStats = {
    promptTokens: 0,
    completionTokens: 0,
    cachedTokens: 0,
    totalTokens: 0,
    lastTurnCost: null,
    sessionCost: null,
  };
  const res = await callOpenAI({
    msgs: [{ role: "user", content: "Hi" }],
    ctx: { todayDate: "2026-12-17" },
    config: {
      provider: "openrouter",
      apiKey: "sk-or-test",
      model: "openai/gpt-5",
    },
    currentMode: "plan",
    tokenStats,
    sessionId: "conv_abc_123",
    fetchImpl: async (_url, init) => {
      seenHeaders = (init?.headers || {}) as Record<string, string>;
      seenBody = JSON.parse(
        typeof init?.body === "string" ? init.body : "{}",
      ) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          id: "gen_2",
          choices: [
            {
              message: { role: "assistant", content: "Hello" },
              finish_reason: "stop",
            },
          ],
          usage: {
            prompt_tokens: 1000,
            completion_tokens: 200,
            prompt_cache_hit_tokens: 600,
            total_tokens: 1200,
            cost: 0.0042,
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });

  assert.strictEqual(seenHeaders["x-session-id"], "conv_abc_123");
  assert.strictEqual(seenBody.session_id, "conv_abc_123");
  assert.deepStrictEqual(seenBody.cache_control, { type: "ephemeral" });
  assert.strictEqual(res._callUsage?.cachedTokens, 600);
  assert.strictEqual(res._callUsage?.cost, 0.0042);
  assert.strictEqual(tokenStats.sessionCost, 0.0042);
});

test("fetchGoogleModels populates supportedEfforts and buildGeminiRequestBody respects Gemini 4 thinkingLevel", async () => {
  const models = await fetchGoogleModels(
    "https://generativelanguage.googleapis.com/v1beta",
    "AIza-test",
    async () =>
      new Response(
        JSON.stringify({
          models: [
            {
              name: "models/gemini-2.5-flash",
              displayName: "Gemini 2.5 Flash",
              thinking: true,
              supportedGenerationMethods: ["generateContent"],
            },
            {
              name: "models/gemini-3.8-flash",
              displayName: "Gemini 3.8 Flash",
              thinking: true,
              supportedGenerationMethods: ["generateContent"],
            },
            {
              name: "models/gemini-4-pro",
              displayName: "Gemini 4 Pro",
              thinking: true,
              supportedGenerationMethods: ["generateContent"],
            },
          ],
        }),
        { status: 200 },
      ),
  );
  const m25 = models.find((m) => m.id === "gemini-2.5-flash");
  const m38 = models.find((m) => m.id === "gemini-3.8-flash");
  const m4 = models.find((m) => m.id === "gemini-4-pro");
  assert.strictEqual(m25?.reasoning?.supportsMaxTokens, true);
  assert.deepStrictEqual(m38?.reasoning?.supportedEfforts, [
    "low",
    "medium",
    "high",
  ]);
  assert.deepStrictEqual(m4?.reasoning?.supportedEfforts, [
    "low",
    "medium",
    "high",
    "xhigh",
  ]);

  const body4 = buildGeminiRequestBody(
    [{ role: "user", content: "Plan" }],
    [],
    {
      provider: "google",
      model: "gemini-4-pro",
      reasoningEffort: "medium",
      reasoningBudget: 4096,
    },
  );
  assert.strictEqual(
    body4.generationConfig?.thinkingConfig?.thinkingLevel,
    "MEDIUM",
  );
  assert.strictEqual(
    body4.generationConfig?.thinkingConfig?.thinkingBudget,
    undefined,
  );
});

test("parsePlannedTime rejects invalid calendar dates and out-of-range times", () => {
  assert.strictEqual(parsePlannedTime(null, "2026-02-30", "10:00"), null);
  assert.strictEqual(parsePlannedTime(null, "2026-12-17", "25:99"), null);
  assert.strictEqual(parsePlannedTime(null, "2026-13-01", "09:00"), null);
  assert.ok(typeof parsePlannedTime(null, "2026-12-17", "09:30") === "number");
});

test("Undo snapshots capture explicit null for previously-unset fields and SP 20.x deadline/priority work", async () => {
  const tasks: Array<Record<string, unknown>> = [
    { id: "t1", title: "Unscheduled task", isDone: false, tagIds: [] },
    {
      id: "sub1",
      title: "Existing subtask",
      parentId: "t1",
      isDone: false,
      tagIds: [],
    },
  ];
  const updatedPatches: Array<Record<string, unknown>> = [];
  const dispatched: Array<Record<string, unknown>> = [];

  const mockAPI = {
    getTasks: async () => tasks,
    getAllProjects: async () => [],
    getAllTags: async () => [],
    addTask: async (d: Record<string, unknown>) => {
      const id = `new_${tasks.length + 1}`;
      tasks.push({ id, ...d });
      return id;
    },
    updateTask: async (_id: string, u: Record<string, unknown>) => {
      updatedPatches.push(u);
    },
    dispatchAction: (a: Record<string, unknown>) => {
      dispatched.push(a);
    },
  } as unknown as PluginAPI;

  // Update schedule + deadline + priority on previously-unset task
  const updRes = (await executeTool(
    "update_task",
    {
      task_id: "t1",
      due_day: "2026-12-20",
      deadline_day: "2026-12-25",
      priority: 2,
    },
    mockAPI,
    "build",
    null,
  )) as Record<string, unknown>;
  const undo = updRes._undo as { snapshot: Record<string, unknown> };
  assert.strictEqual(undo.snapshot.dueDay, null);
  assert.strictEqual(undo.snapshot.dueWithTime, null);
  assert.strictEqual("remindAt" in undo.snapshot, false);
  assert.strictEqual(undo.snapshot.deadlineDay, null);
  assert.strictEqual(undo.snapshot.priority, null);
  assert.strictEqual(
    "title" in undo.snapshot,
    false,
    "untouched fields omitted",
  );

  // Updating planned_time on a task with no prior remindAt omits remindAt from undo snapshot
  const timedNoReminderRes = (await executeTool(
    "update_task",
    {
      task_id: "t1",
      due_day: "2026-12-20",
      planned_time: "14:00",
    },
    mockAPI,
    "build",
    null,
  )) as Record<string, unknown>;
  const timedNoReminderUndo = timedNoReminderRes._undo as {
    snapshot: Record<string, unknown>;
  };
  assert.strictEqual("remindAt" in timedNoReminderUndo.snapshot, false);

  // Updating planned_time on a task with a numeric remindAt preserves that number in undo snapshot
  const timedWithReminderAPI = {
    ...mockAPI,
    getTasks: async () => [
      {
        id: "t2",
        title: "Reminded Task",
        isDone: false,
        remindAt: 1700000000000,
        tagIds: [],
      },
    ],
  } as unknown as PluginAPI;
  const timedWithReminderRes = (await executeTool(
    "update_task",
    {
      task_id: "t2",
      due_day: "2026-12-20",
      planned_time: "15:00",
    },
    timedWithReminderAPI,
    "build",
    null,
  )) as Record<string, unknown>;
  const timedWithReminderUndo = timedWithReminderRes._undo as {
    snapshot: Record<string, unknown>;
  };
  assert.strictEqual(timedWithReminderUndo.snapshot.remindAt, 1700000000000);

  // Complete task captures doneOn: null
  const compRes = (await executeTool(
    "complete_task",
    { task_id: "t1" },
    mockAPI,
    "build",
    null,
  )) as Record<string, unknown>;
  const compUndo = compRes._undo as { snapshot: Record<string, unknown> };
  assert.strictEqual(compUndo.snapshot.doneOn, null);

  // Plan task captures dueDay: null
  const planRes = (await executeTool(
    "plan_tasks_for_today",
    { task_ids: ["t1"] },
    mockAPI,
    "build",
    null,
  )) as Record<string, unknown>;
  const planUndo = planRes._undo as { snapshot: Record<string, unknown> };
  assert.strictEqual(planUndo.snapshot.dueDay, null);

  // 3-level nesting is rejected
  const nestRes = (await executeTool(
    "create_task",
    { title: "Too deep", parent_id: "sub1" },
    mockAPI,
    "build",
    null,
  )) as Record<string, unknown>;
  assert.match(
    typeof nestRes.error === "string" ? nestRes.error : "",
    /only supports 2 task levels/i,
  );

  // open_in_app({ tag_id }) uses exact SP action type + activeType: "TAG"
  await executeTool(
    "open_in_app",
    { tag_id: "tag_focus" },
    mockAPI,
    "plan",
    null,
  );
  const wcAction = dispatched.find(
    (a) => a.type === "[WorkContext] Set Active Work Context",
  );
  assert.ok(wcAction);
  assert.strictEqual(wcAction.activeId, "tag_focus");
  assert.strictEqual(wcAction.activeType, "TAG");
});

test("runAgentTurn handles invalid tool JSON, strips _undo from LLM history, and preserves steps on mid-turn error", async () => {
  const origFetch = globalThis.fetch;
  let fetchCall = 0;
  let secondReqMessages: ChatMessage[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    fetchCall++;
    const body = JSON.parse(
      typeof init?.body === "string" ? init.body : "{}",
    ) as {
      messages: ChatMessage[];
    };
    if (fetchCall === 1) {
      return new Response(
        JSON.stringify({
          id: "g1",
          choices: [
            {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "tc_bad",
                    type: "function",
                    function: {
                      name: "create_task",
                      arguments: "{broken json",
                    },
                  },
                  {
                    id: "tc_ok",
                    type: "function",
                    function: {
                      name: "create_task",
                      arguments: JSON.stringify({ title: "Valid Task" }),
                    },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    secondReqMessages = body.messages;
    return new Response(
      JSON.stringify({ error: { message: "Fatal 400 error" } }),
      { status: 400 },
    );
  }) as unknown as typeof fetch;

  try {
    const synced: Record<string, string> = {};
    const mockAPI = {
      getTasks: async () => [],
      getAllProjects: async () => [],
      getAllTags: async () => [],
      addTask: async () => "created_1",
      loadSyncedData: async (k = "") => synced[k] ?? null,
      persistDataSynced: async (v: string, k = "") => {
        synced[k] = v;
      },
      listSyncedDataKeys: async () => Object.keys(synced),
    } as unknown as PluginAPI;

    const convs: ConversationsStore = {
      activeId: "c1",
      list: [{ id: "c1", title: "New Chat", messages: [] }],
    };
    await runAgentTurn({
      pluginAPI: mockAPI,
      conversations: convs,
      convId: "c1",
      outboundPrompt: "Create task",
      config: {
        provider: "openrouter",
        apiKey: "sk-test",
        model: "openai/gpt-5",
      },
      currentMode: "build",
      currentTaskId: null,
      tokenStats: {
        promptTokens: 0,
        completionTokens: 0,
        cachedTokens: 0,
        totalTokens: 0,
        lastTurnCost: null,
        sessionCost: null,
      },
      onEvent: () => {},
    });

    // Verify invalid JSON returned error message to LLM (instead of running with {})
    const badToolMsg = secondReqMessages.find(
      (m) => m.tool_call_id === "tc_bad",
    );
    assert.match(String(badToolMsg?.content || ""), /Invalid JSON arguments/);

    // Verify _undo and _targetTitle were stripped from tool message sent to LLM
    const okToolMsg = secondReqMessages.find((m) => m.tool_call_id === "tc_ok");
    assert.ok(okToolMsg?.content);
    assert.strictEqual(okToolMsg.content.includes("_undo"), false);
    assert.strictEqual(okToolMsg.content.includes("_targetTitle"), false);

    // Verify mid-turn error appended an assistant message with steps preserved
    const finalMsgs = convs.list[0]?.messages || [];
    const lastMsg = finalMsgs[finalMsgs.length - 1];
    assert.strictEqual(lastMsg?.role, "assistant");
    assert.match(String(lastMsg?.content || ""), /Fatal 400 error/);
    assert.ok(Array.isArray(lastMsg?.steps) && lastMsg.steps.length === 2);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("MCP client validates URLs, sends Bearer auth + Mcp-Session-Id, and falls back to stateless mode", async () => {
  assert.deepStrictEqual(
    getMcpServersConfig({
      mcpEndpoints:
        "https://mcp.example.com/rpc\njavascript:alert(1)\nfile:///etc/passwd\nhttp://127.0.0.1:3876/mcp",
    }),
    ["https://mcp.example.com/rpc", "http://127.0.0.1:3876/mcp"],
  );

  const seenCalls: Array<{
    method: string;
    auth?: string;
    sessionId?: string;
  }> = [];
  await syncMcpServers(
    {
      mcpEndpoints: "http://127.0.0.1:3876/mcp",
      mcpAuthTokens: { "http://127.0.0.1:3876/mcp": "secret-tok-99" },
    },
    {
      force: true,
      fetchImpl: async (_url, init) => {
        const headers = (init?.headers || {}) as Record<string, string>;
        const body = JSON.parse(
          typeof init?.body === "string" ? init.body : "{}",
        ) as {
          id?: number;
          method: string;
        };
        seenCalls.push({
          method: body.method,
          ...(headers.Authorization ? { auth: headers.Authorization } : {}),
          ...(headers["Mcp-Session-Id"]
            ? { sessionId: headers["Mcp-Session-Id"] }
            : {}),
        });
        if (body.method === "initialize") {
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }),
            {
              status: 200,
              headers: {
                "content-type": "application/json",
                "mcp-session-id": "sess_xyz",
              },
            },
          );
        }
        if (body.method === "tools/list") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: { tools: [{ name: "get_ping", description: "Ping" }] },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (body.method === "tools/call") {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: { pong: true },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response("", { status: 202 });
      },
    },
  );

  const callRes = await executeMcpTool("mcp__get_ping", {});
  assert.deepStrictEqual(callRes, { pong: true });
  const listCall = seenCalls.find((c) => c.method === "tools/list");
  assert.strictEqual(listCall?.auth, "Bearer secret-tok-99");
  assert.strictEqual(listCall?.sessionId, "sess_xyz");
  disconnectAllMcpServers();
});

test("saveConversationsSyncBackup does not bump updatedAt when unchanged and saveConfig keeps mcpAuthTokens secret", async () => {
  const convs: ConversationsStore = {
    activeId: "c1",
    list: [
      {
        id: "c1",
        title: "Chat",
        updatedAt: 1000,
        messages: [{ role: "user", content: "Hi" }],
      },
    ],
  };
  saveConversationsSyncBackup(
    convs,
    [{ role: "user", content: "Hi" }],
    {
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
      lastTurnCost: null,
      sessionCost: null,
    },
    [],
    null,
  );
  assert.strictEqual(convs.list[0]?.updatedAt, 1000);

  const synced: Record<string, string> = {};
  const secrets: Record<string, string> = {};
  const mockAPI = {
    loadSyncedData: async (k = "") => synced[k] ?? null,
    persistDataSynced: async (v: string, k = "") => {
      synced[k] = v;
    },
    listSyncedDataKeys: async () => Object.keys(synced),
    setSecret: async (k: string, v: string) => {
      secrets[k] = v;
    },
    getSecret: async (k: string) => secrets[k] ?? null,
  } as unknown as PluginAPI;

  await saveConfig(mockAPI, {
    provider: "openrouter",
    apiKey: "sk-1",
    model: "openai/gpt-5",
    mcpEndpoints: "http://127.0.0.1:3876/mcp",
    mcpAuthTokens: { "http://127.0.0.1:3876/mcp": "tok-local-only" },
  });
  assert.strictEqual(synced.config?.includes("tok-local-only"), false);
  const loaded = await loadConfig(mockAPI);
  assert.strictEqual(
    loaded?.mcpAuthTokens?.["http://127.0.0.1:3876/mcp"],
    "tok-local-only",
  );
});

test("conversations controller helpers, HostAdapter, and bridge validator work as expected", async () => {
  const pruned = pruneOrphanedToolMessages([
    { role: "tool", tool_call_id: "orphan", content: "{}" },
    { role: "user", content: "Hello" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "c1",
          type: "function",
          function: { name: "t", arguments: "{}" },
        },
      ],
    },
    { role: "tool", tool_call_id: "c1", content: "{}" },
  ]);
  assert.strictEqual(pruned.length, 3);
  assert.strictEqual(findRerunUserIndex(pruned, 2), 0);
  assert.strictEqual(
    collectUndoableStepsFromMessages([
      {
        role: "assistant",
        content: "done",
        steps: [
          {
            type: "tool",
            name: "create_task",
            ok: true,
            undo: { type: "delete_created_task", taskId: "x" },
          },
        ],
      },
    ]).length,
    1,
  );

  const store: ConversationsStore = {
    activeId: "a",
    list: [
      { id: "a", title: "A", messages: [] },
      { id: "b", title: "B", messages: [] },
    ],
  };
  assert.strictEqual(renameConversationInStore(store, "a", "Renamed A"), true);
  assert.strictEqual(store.list[0]?.title, "Renamed A");
  assert.strictEqual(switchConversationInStore(store, "b")?.prevId, "a");
  assert.strictEqual(closeConversationInStore(store, "b")?.nextActive?.id, "a");

  const adapter: HostAdapter = createSpHostAdapter({
    loadSyncedData: async () => "val",
    persistDataSynced: async () => {},
    getTasks: async () => [],
    getAllProjects: async () => [],
    getAllTags: async () => [],
    addTask: async () => "t_new",
    updateTask: async () => {},
    deleteTask: async () => {},
  } as unknown as PluginAPI);
  assert.strictEqual(await adapter.storage.get("k"), "val");
  assert.strictEqual(typeof adapter.http.fetch, "function");

  assert.strictEqual(
    isHostBridgeMessage({
      data: { channel: BRIDGE_CHANNEL, type: "host-data-changed" },
    } as MessageEvent),
    true,
  );
  assert.strictEqual(
    isHostBridgeMessage({
      data: { channel: "other", type: "host-data-changed" },
    } as MessageEvent),
    false,
  );
  assert.strictEqual(
    isHostBridgeMessage({
      data: { channel: BRIDGE_CHANNEL, type: "unknown-event" },
    } as MessageEvent),
    false,
  );
  assert.strictEqual(
    isIframeBridgeMessage({
      data: { channel: BRIDGE_CHANNEL, type: "run-turn", convId: "c1" },
    } as MessageEvent),
    false,
    "run-turn missing outboundPrompt must be rejected",
  );
  assert.strictEqual(
    isIframeBridgeMessage({
      data: {
        channel: BRIDGE_CHANNEL,
        type: "run-turn",
        convId: "c1",
        outboundPrompt: "Hello",
      },
    } as MessageEvent),
    true,
  );

  // zod/mini runtime validation of LLM tool-call arguments
  const badToolRes = (await executeTool(
    "create_task",
    { tasks: "not-an-array" },
    {} as PluginAPI,
    "build",
    null,
  )) as Record<string, unknown>;
  assert.match(
    typeof badToolRes.error === "string" ? badToolRes.error : "",
    /Invalid arguments for create_task/,
  );

  const badPriorityRes = (await executeTool(
    "update_task",
    { task_id: "t1", priority: "high" },
    {} as PluginAPI,
    "build",
    null,
  )) as Record<string, unknown>;
  assert.match(
    typeof badPriorityRes.error === "string" ? badPriorityRes.error : "",
    /Invalid arguments for update_task/,
  );
});

test("storage.ts zod/mini validation degrades safely on corrupted sync payloads and accepts HostAdapter", async () => {
  const { loadConfig, loadConversations } = await import("../src/storage.ts");
  const syncMap = new Map<string, string>([
    ["config", JSON.stringify(["not-an-object"])],
    ["conv-meta", JSON.stringify({ order: "bad-not-array" })],
    ["conv:good", JSON.stringify({ id: "good", title: "Valid", messages: [] })],
    ["conv:bad", JSON.stringify({ title: "Missing ID" })],
  ]);

  const fakeHost: HostAdapter = {
    storage: {
      get: async (k) => (k ? (syncMap.get(k) ?? null) : null),
      set: async (v, k) => {
        if (k) syncMap.set(k, v);
      },
      listKeys: async (prefix = "") =>
        [...syncMap.keys()].filter((k) => k.startsWith(prefix)),
    },
    secrets: {
      get: async () => null,
      set: async () => {},
      delete: async () => {},
    },
    http: { fetch },
    ui: {
      showSnack: () => {},
      notify: async () => {},
      confirm: async () => false,
    },
    workspace: {
      getTasks: async () => [],
      getSelectedTask: async () => null,
      getActiveWorkContext: async () => null,
      getDayContext: async () => null,
      getAllProjects: async () => [],
      getAllTags: async () => [],
      addTask: async () => "t1",
      updateTask: async () => {},
      deleteTask: async () => {},
    },
  };

  const cfg = await loadConfig(fakeHost);
  assert.strictEqual(cfg, null);

  const convs = await loadConversations(fakeHost);
  assert.ok(convs);
  assert.strictEqual(convs.list.length, 1);
  assert.strictEqual(convs.list[0]?.id, "good");

  const snap = await buildContextSnapshot(fakeHost);
  assert.strictEqual(snap.totalActiveTaskCount, 0);
});

test("plan_tasks_for_today preserves dueWithTime/remindAt for tasks already timed today", async () => {
  const { getLocalTodayStr, parsePlannedTime } = await import("../src/date.ts");
  const todayStr = getLocalTodayStr();
  const timedMs = parsePlannedTime(null, todayStr, "17:30");
  assert.ok(timedMs !== null);

  const updates: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const tasks: Task[] = [
    {
      id: "t_timed",
      title: "Call Lola",
      isDone: false,
      dueWithTime: timedMs,
      remindAt: timedMs,
      tagIds: [],
      subTaskIds: [],
      created: Date.now(),
    } as unknown as Task,
    {
      id: "t_unscheduled",
      title: "Pack ski gear",
      isDone: false,
      tagIds: [],
      subTaskIds: [],
      created: Date.now(),
    } as unknown as Task,
  ];
  const pluginAPI = {
    getTasks: async () => tasks,
    updateTask: async (id: string, patch: Record<string, unknown>) => {
      updates.push({ id, patch });
    },
  } as unknown as PluginAPI;

  const res = (await executeTool(
    "plan_tasks_for_today",
    { task_ids: ["t_timed", "t_unscheduled"] },
    pluginAPI,
    "build",
    null,
  )) as Record<string, unknown>;

  assert.strictEqual(
    updates.length,
    1,
    "must not overwrite already-timed today task",
  );
  assert.strictEqual(updates[0]?.id, "t_unscheduled");
  assert.strictEqual(updates[0]?.patch.dueDay, todayStr);
  const results = res.results as Array<Record<string, unknown>>;
  assert.strictEqual(results[0]?.already_scheduled_at, "17:30");

  // Unplanning a timed task must still clear it.
  updates.length = 0;
  await executeTool(
    "plan_tasks_for_today",
    { task_ids: ["t_timed"], unplan: true },
    pluginAPI,
    "build",
    null,
  );
  assert.strictEqual(updates.length, 1);
  assert.strictEqual(updates[0]?.id, "t_timed");
  assert.strictEqual(updates[0]?.patch.dueDay, null);
  assert.strictEqual(updates[0]?.patch.dueWithTime, null);
});

test("update_task ignores project_id on subtasks and complete_task skips already-done tasks", async () => {
  const updates: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const tasks: Task[] = [
    {
      id: "parent_1",
      title: "Lola trip",
      isDone: false,
      projectId: "INBOX_PROJECT",
      tagIds: [],
      subTaskIds: ["sub_1", "sub_2"],
      created: Date.now(),
    } as unknown as Task,
    {
      id: "sub_1",
      title: "Shared calendar",
      parentId: "parent_1",
      isDone: false,
      projectId: "INBOX_PROJECT",
      tagIds: [],
      subTaskIds: [],
      created: Date.now(),
    } as unknown as Task,
    {
      id: "sub_2",
      title: "Pack loofa",
      parentId: "parent_1",
      isDone: false,
      projectId: "INBOX_PROJECT",
      tagIds: [],
      subTaskIds: [],
      created: Date.now(),
    } as unknown as Task,
    {
      id: "done_1",
      title: "Lunch",
      isDone: true,
      doneOn: 1700000000000,
      tagIds: [],
      subTaskIds: [],
      created: Date.now(),
    } as unknown as Task,
  ];
  const pluginAPI = {
    getTasks: async () => tasks,
    updateTask: async (id: string, patch: Record<string, unknown>) => {
      if ((id === "sub_1" || id === "sub_2") && "projectId" in patch) {
        throw new Error(
          "Subtasks cannot be moved directly. Move the parent task instead.",
        );
      }
      updates.push({ id, patch });
    },
    dispatchAction: () => {},
  } as unknown as PluginAPI;

  const moveRes = (await executeTool(
    "update_task",
    {
      updates: [
        { task_id: "parent_1", project_id: "p_life" },
        { task_id: "sub_1", project_id: "p_life" },
        { task_id: "sub_2", project_id: "p_life", title: "Pack loofa (done)" },
      ],
    },
    pluginAPI,
    "build",
    null,
  )) as Record<string, unknown>;

  assert.strictEqual(moveRes.success, true);
  assert.strictEqual(updates.length, 2, "sub_1 project-only move skipped");
  assert.strictEqual(updates[0]?.id, "parent_1");
  assert.strictEqual(updates[0]?.patch.projectId, "p_life");
  assert.strictEqual(updates[1]?.id, "sub_2");
  assert.strictEqual(updates[1]?.patch.title, "Pack loofa (done)");
  assert.strictEqual("projectId" in (updates[1]?.patch ?? {}), false);

  updates.length = 0;
  const completeRes = (await executeTool(
    "complete_task",
    { task_ids: ["done_1", "parent_1"] },
    pluginAPI,
    "build",
    null,
  )) as Record<string, unknown>;
  assert.strictEqual(completeRes.success, true);
  assert.strictEqual(
    updates.length,
    1,
    "already-done task must not be updated",
  );
  assert.strictEqual(updates[0]?.id, "parent_1");
  const compResults = completeRes.results as Array<Record<string, unknown>>;
  assert.strictEqual(compResults[0]?.already_done, true);
  const undo = completeRes._undo as Record<string, unknown> | null;
  assert.strictEqual(undo?.type, "restore_task");
  assert.strictEqual(undo?.taskId, "parent_1");
});

test("runAgentTurn clears turnProposal when a subsequent mutating tool succeeds in the same turn", async () => {
  const originalFetch = globalThis.fetch;
  let callCount = 0;
  globalThis.fetch = (async () => {
    callCount++;
    if (callCount === 1) {
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: "",
                tool_calls: [
                  {
                    id: "tc_prop",
                    type: "function",
                    function: {
                      name: "propose_actions",
                      arguments: JSON.stringify({
                        summary: "Draft plan",
                        actions: [
                          {
                            label: "Create A",
                            tool: "create_task",
                            args_json: JSON.stringify({ title: "A" }),
                          },
                        ],
                      }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (callCount === 2) {
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: "",
                tool_calls: [
                  {
                    id: "tc_create",
                    type: "function",
                    function: {
                      name: "create_task",
                      arguments: JSON.stringify({ tasks: [{ title: "A" }] }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({
        choices: [
          { message: { role: "assistant", content: "Created A directly." } },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    const convs: ConversationsStore = {
      activeId: "c1",
      list: [{ id: "c1", title: "Test", messages: [] }],
    };
    let finalProposal: unknown = "unset";
    await runAgentTurn({
      pluginAPI: {
        getTasks: async () => [],
        getAllProjects: async () => [],
        getAllTags: async () => [],
        addTask: async () => "t_new",
        persistDataSynced: async () => {},
        loadSyncedData: async () => null,
        listSyncedDataKeys: async () => [],
      } as unknown as PluginAPI,
      conversations: convs,
      convId: "c1",
      outboundPrompt: "Create A",
      config: {
        provider: "custom",
        baseUrl: "https://mock.local/v1",
        model: "mock-model",
        apiKey: "k",
      },
      currentMode: "build",
      currentTaskId: null,
      workingMemory: "",
      tokenStats: restoreStats(),
      onEvent: (ev) => {
        if (ev.type === "assistant-final") {
          finalProposal = ev.proposal;
        }
      },
    });
    assert.strictEqual(
      finalProposal,
      null,
      "superseded proposal must be cleared when a later mutating tool succeeds",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("getLlmMessages strips older-turn binary attachments while preserving current + preceding turn, and trims prior tool output > 700 chars", () => {
  const mkImg = (id: string) => ({
    id,
    name: `${id}.jpg`,
    mimeType: "image/jpeg",
    size: 200_000,
    kind: "image" as const,
    estimatedTokens: 500,
    dataUrl: `data:image/jpeg;base64,AAA_${id}`,
    base64: `AAA_${id}`,
  });

  const mediumToolOut = "x".repeat(500);
  const largeToolOut = "y".repeat(800);

  const msgs: ChatMessage[] = [
    { role: "user", content: "Turn 1 photo", attachments: [mkImg("old")] },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "tc1",
          type: "function",
          function: { name: "get_tasks", arguments: "{}" },
        },
        {
          id: "tc2",
          type: "function",
          function: { name: "get_notes", arguments: "{}" },
        },
      ],
    },
    { role: "tool", tool_call_id: "tc1", content: mediumToolOut },
    { role: "tool", tool_call_id: "tc2", content: largeToolOut },
    { role: "assistant", content: "Turn 1 reply" },
    { role: "user", content: "Turn 2 photo", attachments: [mkImg("prev")] },
    { role: "assistant", content: "Turn 2 reply" },
    { role: "user", content: "Turn 3 photo", attachments: [mkImg("curr")] },
  ];

  const trimmed = getLlmMessages(msgs, { trimPriorHistory: true });
  // Turn 1 image (strictly before prevUserIdx) should have binary stripped
  assert.strictEqual(trimmed[0]?.attachments?.[0]?.base64, undefined);
  assert.strictEqual(trimmed[0]?.attachments?.[0]?.dataUrl, undefined);
  assert.strictEqual(trimmed[0]?.attachments?.[0]?.ephemeral, true);
  // Turn 2 image (prevUserIdx) and Turn 3 image (lastUserIdx) stay intact
  assert.strictEqual(trimmed[5]?.attachments?.[0]?.base64, "AAA_prev");
  assert.strictEqual(trimmed[7]?.attachments?.[0]?.base64, "AAA_curr");

  // 500-char tool output is preserved; 800-char prior tool output is trimmed
  assert.strictEqual(trimmed[2]?.content, mediumToolOut);
  assert.match(
    String(trimmed[3]?.content || ""),
    /earlier-turn output trimmed/,
  );

  // When trimPriorHistory is false, all binaries and tool outputs are preserved
  const untrimmed = getLlmMessages(msgs, { trimPriorHistory: false });
  assert.strictEqual(untrimmed[0]?.attachments?.[0]?.base64, "AAA_old");
  assert.strictEqual(untrimmed[3]?.content, largeToolOut);
});

test("autoNameConv cuts cleanly on word boundary and buildToolStepSummary counts array results", () => {
  const store: ConversationsStore = {
    activeId: "c1",
    list: [
      {
        id: "c1",
        title: "New Chat",
        updatedAt: 1,
        messages: [
          {
            role: "user",
            content: "I barely slept in the bus last night",
          },
        ],
      },
      {
        id: "c2",
        title: "New Chat",
        updatedAt: 1,
        messages: [
          {
            role: "user",
            content: "Short title",
          },
        ],
      },
    ],
  };

  assert.strictEqual(autoNameConv(store, "c1"), true);
  assert.strictEqual(store.list[0]?.title, "I barely slept in the bus…");

  assert.strictEqual(autoNameConv(store, "c2"), true);
  assert.strictEqual(store.list[1]?.title, "Short title");

  assert.strictEqual(
    buildToolStepSummary({}, [{ id: "1" }, { id: "2" }], "get_tasks"),
    "2 tasks",
  );
  assert.strictEqual(buildToolStepSummary({}, [], "get_tasks"), "0 tasks");
  assert.strictEqual(
    buildToolStepSummary({}, [{ id: "1" }], "get_projects"),
    "1 project",
  );
});

test("get_tasks supports due_day filter for both date-only and timed tasks", async () => {
  const timedMon = new Date(2026, 11, 21, 9, 30, 0, 0).getTime();
  const mockApi = {
    getTasks: async () => [
      {
        id: "t_sun",
        title: "Sunday task",
        dueDay: "2026-12-20",
        isDone: false,
      },
      {
        id: "t_mon_day",
        title: "Monday all-day",
        dueDay: "2026-12-21",
        isDone: false,
      },
      {
        id: "t_mon_time",
        title: "Monday timed",
        dueWithTime: timedMon,
        isDone: false,
      },
      { id: "t_unsched", title: "Unscheduled", isDone: false },
    ],
    getAllProjects: async () => [],
    getAllTags: async () => [],
  } as unknown as PluginAPI;

  const res = (await executeTool(
    "get_tasks",
    { due_day: "2026-12-21" },
    mockApi,
    "plan",
  )) as Array<{ id: string; title: string }>;

  assert.strictEqual(Array.isArray(res), true);
  assert.deepStrictEqual(
    res.map((t) => t.id),
    ["t_mon_day", "t_mon_time"],
  );
});

// --- SuperSync op-log bloat guards -----------------------------------------

function makeTwoToolRoundFetch(): typeof fetch {
  let callCount = 0;
  const json = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
  return (async () => {
    callCount++;
    if (callCount <= 2) {
      return json({
        choices: [
          {
            message: {
              role: "assistant",
              content: "",
              reasoning: `round ${callCount} thinking`,
              reasoning_details: [{ type: "reasoning.encrypted", data: "x" }],
              tool_calls: [
                {
                  id: `tc_${callCount}`,
                  type: "function",
                  function: { name: "get_tasks", arguments: "{}" },
                },
              ],
            },
          },
        ],
        usage,
      });
    }
    return json({
      choices: [
        {
          message: {
            role: "assistant",
            content: "Done.",
            thoughtSignature: "sig_abc",
          },
        },
      ],
      usage,
    });
  }) as typeof fetch;
}

function makeRecordingPluginAPI(writes: Array<{ key: string; data: string }>) {
  return {
    getTasks: async () => [],
    getArchivedTasks: async () => [],
    getAllProjects: async () => [],
    getAllTags: async () => [],
    persistDataSynced: async (data: string, key?: string) => {
      writes.push({ key: key ?? "", data });
    },
    loadSyncedData: async () => null,
    listSyncedDataKeys: async () => [],
  } as unknown as PluginAPI;
}

const MOCK_CONFIG = {
  provider: "custom" as const,
  baseUrl: "https://mock.local/v1",
  model: "mock-model",
  apiKey: "k",
};

test("runAgentTurn with 2 tool rounds syncs the conversation once, at turn completion", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = makeTwoToolRoundFetch();
  setConversationSyncEnabled(true);
  try {
    const writes: Array<{ key: string; data: string }> = [];
    const convs: ConversationsStore = {
      activeId: "c1",
      list: [{ id: "c1", title: "New Chat", messages: [] }],
    };
    const events: string[] = [];
    await runAgentTurn({
      pluginAPI: makeRecordingPluginAPI(writes),
      conversations: convs,
      convId: "c1",
      outboundPrompt: "What is on today?",
      config: MOCK_CONFIG,
      currentMode: "build",
      currentTaskId: null,
      workingMemory: "",
      tokenStats: restoreStats(),
      onEvent: (ev) => events.push(ev.type),
    });
    assert.strictEqual(
      events.filter((t) => t === "tool-round").length,
      2,
      "sanity: two tool rounds ran",
    );
    const convWrites = writes.filter((w) => w.key === "conv:c1");
    assert.strictEqual(
      convWrites.length,
      1,
      "conv:<id> must be appended to SuperSync exactly once per turn",
    );
    // New chat was auto-named at turn start; meta is carried to the final sync.
    assert.strictEqual(writes.filter((w) => w.key === "conv-meta").length, 1);
    const synced = JSON.parse(convWrites[0]?.data ?? "{}") as {
      messages: ChatMessage[];
    };
    assert.strictEqual(synced.messages.at(-1)?.content, "Done.");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("synced conv:<id> strips step results, encrypted reasoning blobs, duplicate reasoning, and trims oversized payloads", async () => {
  setConversationSyncEnabled(true);
  const writes: Array<{ key: string; data: string }> = [];
  const bigToolOutput = JSON.stringify({ tasks: "x".repeat(5000) });
  const bigText = "y".repeat(20_000);
  const messages: ChatMessage[] = [
    {
      role: "user",
      content: "Plan with this file",
      attachments: [
        {
          id: "a1",
          name: "chat.md",
          mimeType: "text/markdown",
          size: bigText.length,
          kind: "text",
          text: bigText,
          estimatedTokens: 5000,
        },
      ],
    },
    {
      role: "assistant",
      content: null,
      reasoning: "round thought",
      reasoning_details: [{ type: "reasoning.encrypted", data: "blob" }],
      thoughtSignature: "sig1",
      tool_calls: [
        {
          id: "tc1",
          type: "function",
          function: { name: "update_task", arguments: "{}" },
        },
      ],
    },
    { role: "tool", tool_call_id: "tc1", content: bigToolOutput },
    {
      role: "assistant",
      content: "Updated.",
      reasoning: "round thought\n\n---\n\nfinal thought",
      reasoning_details: [{ type: "reasoning.encrypted", data: "blob2" }],
      thoughtSignature: "sig2",
      steps: [
        { type: "thought", text: "round thought", ms: 10 },
        {
          type: "tool",
          name: "update_task",
          args: { task_id: "t1", title: "Long title", notes: "z".repeat(900) },
          result: { ok: true, task_id: "t1", big: "w".repeat(3000) },
          summary: "Updated t1",
          ok: true,
          undo: { type: "restore_task", taskId: "t1", snapshot: {} },
        },
        {
          type: "tool",
          name: "create_task",
          args: { title: "New" },
          result: {
            created: [{ task_id: "t2" }],
            _undo: { type: "delete_created_task", taskId: "t2" },
          },
          ok: true,
        },
        {
          type: "tool",
          name: "complete_task",
          args: { task_id: "t3" },
          result: { error: "Task not found" },
          ok: false,
        },
        { type: "thought", text: "final thought", ms: 5 },
      ],
    },
  ];
  const convs: ConversationsStore = {
    activeId: "c1",
    list: [{ id: "c1", title: "Chat", messages: [] }],
  };
  await saveConversations(
    makeRecordingPluginAPI(writes),
    convs,
    messages,
    restoreStats(),
    [],
    { targetId: "c1", dirtyIds: ["c1"] },
  );

  const convWrite = writes.find((w) => w.key === "conv:c1");
  assert.ok(convWrite, "conv:c1 must be synced");
  const synced = JSON.parse(convWrite.data) as { messages: ChatMessage[] };
  const [user, asstTools, tool, final] = synced.messages;

  for (const m of synced.messages) {
    assert.strictEqual(m.reasoning_details, undefined);
    assert.strictEqual(m.thoughtSignature, undefined);
  }
  assert.strictEqual(asstTools?.reasoning, undefined);
  assert.strictEqual(final?.reasoning, undefined, "thoughts live in steps[]");
  assert.strictEqual(final?.steps?.[0]?.type, "thought");

  const toolSteps = (final?.steps || []).filter((s) => s.type === "tool");
  const [upd, created, failed] = toolSteps as Array<
    Extract<NonNullable<ChatMessage["steps"]>[number], { type: "tool" }>
  >;
  assert.strictEqual(upd?.result, undefined, "step.result must be stripped");
  assert.deepStrictEqual(upd?.args, { task_id: "t1" });
  assert.strictEqual(upd?.summary, "Updated t1");
  assert.strictEqual(upd?.undo?.type, "restore_task");
  assert.deepStrictEqual(created?.args, { task_id: "t2" });
  assert.strictEqual(
    created?.undo?.type,
    "delete_created_task",
    "_undo hoisted to step.undo",
  );
  assert.strictEqual(created?.result, undefined);
  assert.strictEqual(failed?.ok, false);
  assert.deepStrictEqual(failed?.result, { error: "Task not found" });

  assert.ok(typeof tool?.content === "string");
  assert.ok(
    (tool.content as string).length <= SYNC_TOOL_CONTENT_MAX_CHARS + 40,
  );
  assert.match(tool.content as string, /trimmed in sync/);

  const att = user?.attachments?.[0];
  assert.ok(att && typeof att.text === "string");
  assert.ok(att.text.length <= SYNC_TEXT_ATTACHMENT_MAX_CHARS + 40);
  assert.match(att.text, /trimmed in sync/);

  // The in-memory conversation keeps the full data for the live session.
  const mem = convs.list[0]?.messages || [];
  assert.strictEqual(mem[2]?.content, bigToolOutput);
  assert.strictEqual(mem[0]?.attachments?.[0]?.text, bigText);
  assert.ok(mem[3]?.reasoning_details);
  const memStep = mem[3]?.steps?.[1];
  assert.ok(memStep?.type === "tool" && memStep.result);
});

test("syncConversations: false writes zero conv:* keys to persistDataSynced", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = makeTwoToolRoundFetch();
  try {
    const writes: Array<{ key: string; data: string }> = [];
    const api = makeRecordingPluginAPI(writes);
    // Module flag driven by saveConfig (covers app.ts call sites).
    await saveConfig(api, { ...MOCK_CONFIG, syncConversations: false });
    const convs: ConversationsStore = {
      activeId: "c1",
      list: [{ id: "c1", title: "New Chat", messages: [] }],
    };
    await saveConversations(api, convs, [], restoreStats(), [], {
      dirtyIds: ["c1"],
      metaDirty: true,
    });
    await runAgentTurn({
      pluginAPI: api,
      conversations: convs,
      convId: "c1",
      outboundPrompt: "Hi",
      config: { ...MOCK_CONFIG, syncConversations: false },
      currentMode: "build",
      currentTaskId: null,
      workingMemory: "",
      tokenStats: restoreStats(),
    });
    const convKeyWrites = writes.filter(
      (w) => w.key.startsWith("conv:") || w.key === "conv-meta",
    );
    assert.strictEqual(convKeyWrites.length, 0);
    assert.ok(
      writes.some((w) => !w.key.startsWith("conv")),
      "config itself still syncs",
    );
    assert.strictEqual(convs.list[0]?.messages.at(-1)?.content, "Done.");
  } finally {
    setConversationSyncEnabled(true);
    globalThis.fetch = originalFetch;
  }
});

test("propose_actions echoes compact actions [{ tool, label }] for model confirmation", async () => {
  const res = (await executeTool(
    "propose_actions",
    {
      summary: "Tomorrow",
      actions: [
        {
          label: "Move standup",
          tool: "update_task",
          args_json: JSON.stringify({ task_id: "t1", title: "Standup" }),
        },
        {
          label: "Remember focus",
          tool: "update_memory",
          args_json: JSON.stringify({ mode: "append", content: "Focus on X" }),
        },
      ],
    },
    {} as PluginAPI,
    "plan",
    null,
  )) as Record<string, unknown>;
  assert.strictEqual(res.error, undefined, String(res.error));
  assert.deepStrictEqual(res.actions, [
    { tool: "update_task", label: "Move standup" },
    { tool: "update_memory", label: "Remember focus" },
  ]);
});

test("localStorage backup keeps active chat full and slims inactive chats", () => {
  const prevDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "localStorage",
  );
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v);
      },
      removeItem: (k: string) => {
        store.delete(k);
      },
    },
  });
  try {
    const bigText = "z".repeat(SYNC_TEXT_ATTACHMENT_MAX_CHARS + 5000);
    const makeMessages = (): ChatMessage[] => [
      {
        role: "user",
        content: "Review file",
        attachments: [
          {
            id: "a1",
            name: "notes.md",
            mimeType: "text/markdown",
            size: bigText.length,
            kind: "text",
            text: bigText,
            estimatedTokens: 3000,
          },
        ],
      },
      {
        role: "assistant",
        content: "Done.",
        reasoning: "thought",
        reasoning_details: [{ type: "reasoning.encrypted", data: "blob" }],
        thoughtSignature: "sig",
        steps: [
          { type: "thought", text: "thought", ms: 10 },
          {
            type: "tool",
            name: "update_task",
            args: { task_id: "t1", notes: "full" },
            result: { ok: true, task_id: "t1", extra: "payload" },
            summary: "Updated t1",
            ok: true,
          },
        ],
      },
    ];
    const convs: ConversationsStore = {
      activeId: "active",
      list: [
        { id: "active", title: "Active", messages: makeMessages() },
        { id: "inactive", title: "Inactive", messages: makeMessages() },
      ],
    };
    saveConversationsSyncBackup(
      convs,
      convs.list[0]?.messages ?? [],
      restoreStats(),
      [],
      null,
    );
    const raw = store.get(CONVERSATIONS_BACKUP_KEY);
    assert.ok(raw, "backup should be written to localStorage");
    const parsed = JSON.parse(raw) as {
      list: Array<{ id: string; messages: ChatMessage[] }>;
    };
    const active = parsed.list.find((c) => c.id === "active");
    const inactive = parsed.list.find((c) => c.id === "inactive");
    assert.ok(active && inactive);

    // Active chat keeps full text attachment, reasoning_details, and step.result.
    assert.strictEqual(active.messages[0]?.attachments?.[0]?.text, bigText);
    assert.ok(active.messages[1]?.reasoning_details);
    const activeTool = active.messages[1]?.steps?.[1];
    assert.ok(activeTool?.type === "tool" && activeTool.result);

    // Inactive chat is slimmed via sanitizeMessagesForSync.
    const inactiveText = inactive.messages[0]?.attachments?.[0]?.text ?? "";
    assert.ok(inactiveText.length <= SYNC_TEXT_ATTACHMENT_MAX_CHARS + 40);
    assert.match(inactiveText, /trimmed in sync/);
    assert.strictEqual(inactive.messages[1]?.reasoning_details, undefined);
    assert.strictEqual(inactive.messages[1]?.thoughtSignature, undefined);
    assert.strictEqual(inactive.messages[1]?.reasoning, undefined);
    const inactiveTool = inactive.messages[1]?.steps?.[1];
    assert.ok(inactiveTool?.type === "tool");
    assert.strictEqual(inactiveTool.result, undefined);
    assert.deepStrictEqual(inactiveTool.args, { task_id: "t1" });

    // In-memory inactive chat remains untouched.
    assert.strictEqual(
      convs.list[1]?.messages[0]?.attachments?.[0]?.text,
      bigText,
    );
  } finally {
    if (prevDescriptor) {
      Object.defineProperty(globalThis, "localStorage", prevDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, "localStorage");
    }
  }
});

test("update_memory append preserves markdown headings, bullets, numbered items, and multi-line blocks", async () => {
  let memory = "# Profile\n- Timezone: Europe/Paris";
  setMemoryAccessor({
    get: async () => memory,
    set: async (val) => {
      memory = val;
    },
  });
  const append = (content: string) =>
    executeTool(
      "update_memory",
      { mode: "append", content },
      {} as PluginAPI,
      "build",
      null,
    );

  await append("## UCPA Ski Trip");
  assert.strictEqual(
    memory,
    "# Profile\n- Timezone: Europe/Paris\n\n## UCPA Ski Trip",
  );

  await append("- **Home Address**: 10 Rue X");
  assert.strictEqual(
    memory,
    "# Profile\n- Timezone: Europe/Paris\n\n## UCPA Ski Trip\n- **Home Address**: 10 Rue X",
  );

  await append("* Alternate bullet");
  assert.strictEqual(
    memory,
    "# Profile\n- Timezone: Europe/Paris\n\n## UCPA Ski Trip\n- **Home Address**: 10 Rue X\n* Alternate bullet",
  );

  await append("1. First step");
  assert.strictEqual(
    memory,
    "# Profile\n- Timezone: Europe/Paris\n\n## UCPA Ski Trip\n- **Home Address**: 10 Rue X\n* Alternate bullet\n1. First step",
  );

  await append("Plain single-line note");
  assert.strictEqual(
    memory,
    "# Profile\n- Timezone: Europe/Paris\n\n## UCPA Ski Trip\n- **Home Address**: 10 Rue X\n* Alternate bullet\n1. First step\n- Plain single-line note",
  );

  await append("Line A\nLine B");
  assert.strictEqual(
    memory,
    "# Profile\n- Timezone: Europe/Paris\n\n## UCPA Ski Trip\n- **Home Address**: 10 Rue X\n* Alternate bullet\n1. First step\n- Plain single-line note\n\nLine A\nLine B",
  );

  await append("   ");
  assert.strictEqual(
    memory,
    "# Profile\n- Timezone: Europe/Paris\n\n## UCPA Ski Trip\n- **Home Address**: 10 Rue X\n* Alternate bullet\n1. First step\n- Plain single-line note\n\nLine A\nLine B",
  );

  // Restore empty memory so other tests don't see leftover state.
  memory = "";
  await append("First entry");
  assert.strictEqual(memory, "First entry");
});

test("buildContextSnapshot counts only open (non-done) tasks in activeWorkContext.taskCount", async () => {
  const api = {
    getTasks: async () => [
      { id: "t1", title: "Done 1", isDone: true },
      { id: "t2", title: "Done 2", isDone: true },
      { id: "t3", title: "Open 1", isDone: false },
    ],
    getAllProjects: async () => [],
    getAllTags: async () => [],
    getSelectedTask: async () => null,
    getActiveWorkContext: async () => ({
      id: "TODAY",
      type: "TAG",
      title: "Today",
      taskIds: ["t1", "t2", "t3", "t_missing"],
    }),
  } as unknown as PluginAPI;

  const snap = await buildContextSnapshot(api);
  assert.strictEqual(snap.activeWorkContext?.taskCount, 1);
  assert.strictEqual(snap.totalActiveTaskCount, 1);
});

test("mergeSyncedConversations keeps in-memory state on equal or older synced echo and applies strictly newer remote updates", () => {
  const localMsg: ChatMessage = {
    role: "assistant",
    content: "Local live reply",
    proposal: {
      id: "p1",
      summary: "Plan",
      status: "pending",
      actions: [
        {
          id: "a1",
          label: "Task A",
          tool: "create_task",
          args: { title: "A" },
          checked: false,
        },
      ],
    },
  };
  const prevConvs: ConversationsStore = {
    activeId: "c1",
    metaUpdatedAt: 2000,
    list: [
      {
        id: "c1",
        title: "Active Chat",
        updatedAt: 2000,
        messages: [localMsg],
      },
    ],
  };

  // 1. Equal-timestamp self-echo must NOT overwrite live in-memory conversation or mark activeUpdated
  const equalEcho: ConversationsStore = {
    activeId: "c1",
    metaUpdatedAt: 2000,
    list: [
      {
        id: "c1",
        title: "Active Chat",
        updatedAt: 2000,
        messages: [{ role: "assistant", content: "Slimmed echo" }],
      },
    ],
  };
  const resEqual = mergeSyncedConversations(prevConvs, [localMsg], equalEcho);
  assert.strictEqual(resEqual.activeUpdated, false);
  assert.strictEqual(resEqual.listChanged, false);
  assert.strictEqual(
    resEqual.conversations.list[0]?.messages[0]?.content,
    "Local live reply",
  );
  assert.strictEqual(
    resEqual.conversations.list[0]?.messages[0]?.proposal?.actions[0]?.checked,
    false,
  );

  // 2. Older-timestamp stale synced copy must NOT overwrite newer in-memory conversation
  const staleEcho: ConversationsStore = {
    activeId: "c1",
    metaUpdatedAt: 1500,
    list: [
      {
        id: "c1",
        title: "Active Chat",
        updatedAt: 1500,
        messages: [],
      },
    ],
  };
  const resStale = mergeSyncedConversations(prevConvs, [localMsg], staleEcho);
  assert.strictEqual(resStale.activeUpdated, false);
  assert.strictEqual(resStale.listChanged, false);
  assert.strictEqual(resStale.conversations.list[0]?.messages.length, 1);

  // 3. Strictly newer remote update replaces active conversation and marks activeUpdated
  const newerRemote: ConversationsStore = {
    activeId: "c1",
    metaUpdatedAt: 3000,
    list: [
      {
        id: "c1",
        title: "Active Chat",
        updatedAt: 3000,
        messages: [localMsg, { role: "user", content: "Follow-up from phone" }],
      },
      {
        id: "c2",
        title: "New Remote Tab",
        updatedAt: 3000,
        messages: [{ role: "user", content: "Remote tab" }],
      },
    ],
  };
  const resNewer = mergeSyncedConversations(prevConvs, [localMsg], newerRemote);
  assert.strictEqual(resNewer.activeUpdated, true);
  assert.strictEqual(resNewer.listChanged, true);
  assert.strictEqual(resNewer.conversations.list.length, 2);
  assert.strictEqual(resNewer.conversations.list[0]?.messages.length, 2);

  // 4. Newly created local conversation (newer than synced.metaUpdatedAt and not tombstoned)
  // must NOT be dropped by a stale self-echo from an earlier write.
  const withNewLocalTab: ConversationsStore = {
    activeId: "c-local-new",
    metaUpdatedAt: 2500,
    list: [
      {
        id: "c1",
        title: "Active Chat",
        updatedAt: 2000,
        messages: [localMsg],
      },
      {
        id: "c-local-new",
        title: "New Chat",
        createdAt: 2500,
        updatedAt: 2500,
        messages: [],
      },
    ],
  };
  const resPreserveLocal = mergeSyncedConversations(
    withNewLocalTab,
    [],
    equalEcho,
  );
  assert.strictEqual(resPreserveLocal.listChanged, false);
  assert.strictEqual(resPreserveLocal.activeUpdated, false);
  assert.strictEqual(resPreserveLocal.conversations.activeId, "c-local-new");
  assert.strictEqual(resPreserveLocal.conversations.list.length, 2);

  // 5. Genuine remote deletion (tombstoned in _deletedMap) drops the local tab and updates activeId
  const remoteDeleted: ConversationsStore = {
    activeId: "c1",
    metaUpdatedAt: 2600,
    _deletedMap: { "c-local-new": 2600 },
    list: [
      {
        id: "c1",
        title: "Active Chat",
        updatedAt: 2000,
        messages: [localMsg],
      },
    ],
  };
  const resDeleted = mergeSyncedConversations(
    withNewLocalTab,
    [],
    remoteDeleted,
  );
  assert.strictEqual(resDeleted.listChanged, true);
  assert.strictEqual(resDeleted.activeUpdated, true);
  assert.strictEqual(resDeleted.conversations.activeId, "c1");
  assert.strictEqual(resDeleted.conversations.list.length, 1);
});

test("mid-turn AbortError in a multi-tool loop fills synthetic tool errors for unexecuted calls", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              role: "assistant",
              content: "",
              tool_calls: [
                {
                  id: "tc_1",
                  type: "function",
                  function: { name: "get_tasks", arguments: "{}" },
                },
                {
                  id: "tc_2",
                  type: "function",
                  function: { name: "get_notes", arguments: "{}" },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    )) as typeof fetch;

  const abortController = new AbortController();
  let getTasksCalls = 0;
  let getNotesCalls = 0;
  const convs: ConversationsStore = {
    activeId: "c-abort",
    list: [{ id: "c-abort", title: "Abort Test", messages: [] }],
  };

  try {
    await runAgentTurn({
      pluginAPI: {
        getTasks: async () => {
          getTasksCalls++;
          // Abort after the first tool begins so tc_2 must be skipped cleanly
          if (getTasksCalls > 1) abortController.abort();
          return [];
        },
        getAllProjects: async () => [],
        getAllTags: async () => [],
        getNotes: async () => {
          getNotesCalls++;
          return [];
        },
        persistDataSynced: async () => {},
        loadSyncedData: async () => null,
        listSyncedDataKeys: async () => [],
      } as unknown as PluginAPI,
      conversations: convs,
      convId: "c-abort",
      outboundPrompt: "Check tasks and notes",
      config: {
        provider: "custom",
        baseUrl: "https://mock.local/v1",
        model: "mock-model",
        apiKey: "k",
      },
      currentMode: "plan",
      currentTaskId: null,
      workingMemory: "",
      tokenStats: restoreStats(),
      abortController,
      onEvent: () => {},
    });

    assert.strictEqual(getNotesCalls, 0, "second tool should not execute");
    const msgs = convs.list[0]?.messages || [];
    const toolMsgs = msgs.filter((m) => m.role === "tool");
    assert.strictEqual(toolMsgs.length, 2);
    assert.strictEqual(toolMsgs[0]?.tool_call_id, "tc_1");
    assert.strictEqual(toolMsgs[1]?.tool_call_id, "tc_2");
    assert.strictEqual(
      toolMsgs[1]?.content,
      JSON.stringify({ error: "Execution stopped by user." }),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("pruneOrphanedToolMessages and getLlmMessages drop assistant tool_calls missing any matching result", () => {
  const msgs: ChatMessage[] = [
    { role: "user", content: "Run tools" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "tc_a",
          type: "function",
          function: { name: "get_tasks", arguments: "{}" },
        },
        {
          id: "tc_b",
          type: "function",
          function: { name: "get_notes", arguments: "{}" },
        },
      ],
    },
    { role: "tool", tool_call_id: "tc_a", content: "[]" },
    // tc_b is missing!
    { role: "assistant", content: "Recovered" },
  ];

  const pruned = pruneOrphanedToolMessages(msgs);
  assert.strictEqual(pruned.length, 2);
  assert.strictEqual(pruned[0]?.role, "user");
  assert.strictEqual(pruned[1]?.role, "assistant");
  assert.strictEqual(pruned[1]?.content, "Recovered");

  const llm = getLlmMessages(msgs, { trimPriorHistory: false });
  assert.strictEqual(llm.length, 2);
  assert.strictEqual(llm[0]?.role, "user");
  assert.strictEqual(llm[1]?.content, "Recovered");
});

test("generateDiagnosticDump computes per-turn cacheHitRate and aggregate recentCacheHitRate", () => {
  clearDiagnosticErrors();
  const dump = generateDiagnosticDump({
    config: { provider: "openrouter", model: "openai/gpt-5" },
    messages: [
      {
        role: "assistant",
        content: "Turn 1",
        meta: {
          model: "openai/gpt-5",
          promptTokens: 1000,
          cachedTokens: 250,
          completionTokens: 100,
          reasoningTokens: 0,
          cost: null,
          thinkingMs: 10,
        },
      },
      {
        role: "assistant",
        content: "Turn 2",
        meta: {
          model: "openai/gpt-5",
          promptTokens: 1000,
          cachedTokens: 750,
          completionTokens: 100,
          reasoningTokens: 0,
          cost: null,
          thinkingMs: 20,
        },
      },
      {
        role: "assistant",
        content: "Turn 3 zero prompt",
        meta: {
          model: "openai/gpt-5",
          promptTokens: 0,
          cachedTokens: 0,
          completionTokens: 0,
          reasoningTokens: 0,
          cost: null,
          thinkingMs: 0,
        },
      },
    ],
  });

  assert.strictEqual(dump.recentTurnMetrics[0]?.cacheHitRate, 0.25);
  assert.strictEqual(dump.recentTurnMetrics[1]?.cacheHitRate, 0.75);
  assert.strictEqual(dump.recentTurnMetrics[2]?.cacheHitRate, null);
  assert.strictEqual(dump.recentCacheHitRate, 0.5);

  const emptyDump = generateDiagnosticDump({
    config: { provider: "openrouter", model: "openai/gpt-5" },
    messages: [
      {
        role: "assistant",
        content: "Zero",
        meta: {
          model: "openai/gpt-5",
          promptTokens: 0,
          cachedTokens: 0,
          completionTokens: 0,
          reasoningTokens: 0,
          cost: null,
          thinkingMs: 0,
        },
      },
    ],
  });
  assert.strictEqual(emptyDump.recentTurnMetrics[0]?.cacheHitRate, null);
  assert.strictEqual(emptyDump.recentCacheHitRate, null);
});

test("runAgentTurn finalizes standalone propose_actions with explanation in 1 round and preserves role:tool history", async () => {
  const originalFetch = globalThis.fetch;
  let callCount = 0;
  globalThis.fetch = (async () => {
    callCount++;
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              role: "assistant",
              content: "Here is the plan I recommend:",
              reasoning: "Planning two tasks cleanly.",
              tool_calls: [
                {
                  id: "tc_prop_solo",
                  type: "function",
                  function: {
                    name: "propose_actions",
                    arguments: JSON.stringify({
                      summary: "Create two tasks",
                      actions: [
                        {
                          label: "Create Alpha",
                          tool: "create_task",
                          args_json: JSON.stringify({ title: "Alpha" }),
                        },
                      ],
                    }),
                  },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    const convs: ConversationsStore = {
      activeId: "c_prop_solo",
      list: [{ id: "c_prop_solo", title: "Test", messages: [] }],
    };
    const seenEvents: Array<{
      type: string;
      messages?: unknown[];
      proposal?: unknown;
      msgIndex?: number;
      content?: string;
    }> = [];
    await runAgentTurn({
      pluginAPI: {
        getTasks: async () => [],
        getAllProjects: async () => [],
        getAllTags: async () => [],
        persistDataSynced: async () => {},
        loadSyncedData: async () => null,
        listSyncedDataKeys: async () => [],
      } as unknown as PluginAPI,
      conversations: convs,
      convId: "c_prop_solo",
      outboundPrompt: "Plan Alpha",
      config: {
        provider: "custom",
        baseUrl: "https://mock.local/v1",
        model: "mock-model",
        apiKey: "k",
      },
      currentMode: "plan",
      currentTaskId: null,
      workingMemory: "",
      tokenStats: restoreStats(),
      onEvent: (ev) => {
        seenEvents.push({
          type: ev.type,
          ...(ev.messages ? { messages: ev.messages } : {}),
          ...(ev.proposal !== undefined ? { proposal: ev.proposal } : {}),
          ...(ev.msgIndex !== undefined ? { msgIndex: ev.msgIndex } : {}),
          ...(ev.content !== undefined ? { content: ev.content } : {}),
        });
      },
    });

    assert.strictEqual(
      callCount,
      1,
      "standalone propose_actions with explanation must not trigger a Round 2 LLM call",
    );
    assert.strictEqual(
      seenEvents.some((e) => e.type === "tool-round"),
      false,
      "terminal propose_actions should emit assistant-final directly without a tool-round spinner flash",
    );
    const thinkingWithMsgs = seenEvents.find(
      (e) => e.type === "thinking" && Array.isArray(e.messages),
    );
    assert.ok(
      thinkingWithMsgs,
      "thinking event before tool execution must include messages so intermediate text stays visible",
    );
    const finalEv = seenEvents.find((e) => e.type === "assistant-final");
    assert.ok(finalEv, "must emit assistant-final");
    assert.strictEqual(finalEv.content, "Here is the plan I recommend:");
    assert.strictEqual(finalEv.msgIndex, 1);
    assert.ok(finalEv.proposal, "assistant-final must carry the proposal");

    const msgs = convs.list[0]?.messages ?? [];
    assert.strictEqual(msgs.length, 3);
    assert.strictEqual(msgs[1]?.role, "assistant");
    assert.strictEqual(msgs[1]?.content, "Here is the plan I recommend:");
    assert.strictEqual(typeof msgs[1]?.timestamp, "number");
    assert.ok(msgs[1]?.proposal, "assistant message must store proposal");
    assert.ok(msgs[1]?.steps && msgs[1].steps.length > 0);
    assert.strictEqual(msgs[1]?.reasoning, "Planning two tasks cleanly.");
    assert.strictEqual(msgs[1]?.meta?.promptTokens, 20);
    assert.strictEqual(msgs[2]?.role, "tool");
    assert.strictEqual(msgs[2]?.tool_call_id, "tc_prop_solo");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("runAgentTurn emits intermediate assistant text with timestamp on tool-round and loops back on failed propose_actions", async () => {
  const originalFetch = globalThis.fetch;
  let callCount = 0;
  globalThis.fetch = (async () => {
    callCount++;
    if (callCount === 1) {
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: "Drafting your proposal now.",
                tool_calls: [
                  {
                    id: "tc_prop_bad",
                    type: "function",
                    function: {
                      name: "propose_actions",
                      arguments: JSON.stringify({
                        summary: "Invalid empty plan",
                        actions: [],
                      }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              role: "assistant",
              content: "Sorry, I need at least one action to propose.",
            },
          },
        ],
        usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    const convs: ConversationsStore = {
      activeId: "c_prop_bad",
      list: [{ id: "c_prop_bad", title: "Test", messages: [] }],
    };
    const toolRoundMsgs: unknown[] = [];
    await runAgentTurn({
      pluginAPI: {
        getTasks: async () => [],
        getAllProjects: async () => [],
        getAllTags: async () => [],
        persistDataSynced: async () => {},
        loadSyncedData: async () => null,
        listSyncedDataKeys: async () => [],
      } as unknown as PluginAPI,
      conversations: convs,
      convId: "c_prop_bad",
      outboundPrompt: "Try empty proposal",
      config: {
        provider: "custom",
        baseUrl: "https://mock.local/v1",
        model: "mock-model",
        apiKey: "k",
      },
      currentMode: "plan",
      currentTaskId: null,
      workingMemory: "",
      tokenStats: restoreStats(),
      onEvent: (ev) => {
        if (ev.type === "tool-round" && Array.isArray(ev.messages)) {
          toolRoundMsgs.push(...ev.messages);
        }
      },
    });

    assert.strictEqual(
      callCount,
      2,
      "failed propose_actions must loop back to the LLM to self-correct",
    );
    const intermediate = toolRoundMsgs.find(
      (m) =>
        m &&
        typeof m === "object" &&
        (m as { content?: unknown }).content === "Drafting your proposal now.",
    ) as { timestamp?: unknown } | undefined;
    assert.ok(
      intermediate,
      "tool-round event must include intermediate assistant message",
    );
    assert.strictEqual(typeof intermediate.timestamp, "number");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("runAgentTurn multi-round get_tasks then standalone propose_actions finishes in 2 rounds with both explanations preserved", async () => {
  const originalFetch = globalThis.fetch;
  let callCount = 0;
  globalThis.fetch = (async () => {
    callCount++;
    if (callCount === 1) {
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: "assistant",
                content: "Let me check your tasks first.",
                tool_calls: [
                  {
                    id: "tc_get",
                    type: "function",
                    function: { name: "get_tasks", arguments: "{}" },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              role: "assistant",
              content: "Here is the plan after checking:",
              tool_calls: [
                {
                  id: "tc_prop_r2",
                  type: "function",
                  function: {
                    name: "propose_actions",
                    arguments: JSON.stringify({
                      summary: "Create Beta",
                      actions: [
                        {
                          label: "Create Beta",
                          tool: "create_task",
                          args_json: JSON.stringify({ title: "Beta" }),
                        },
                      ],
                    }),
                  },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 15, completion_tokens: 8, total_tokens: 23 },
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    const convs: ConversationsStore = {
      activeId: "c_prop_multi",
      list: [{ id: "c_prop_multi", title: "Test", messages: [] }],
    };
    const seenEvents: Array<{ type: string; msgIndex?: number }> = [];
    await runAgentTurn({
      pluginAPI: {
        getTasks: async () => [],
        getAllProjects: async () => [],
        getAllTags: async () => [],
        persistDataSynced: async () => {},
        loadSyncedData: async () => null,
        listSyncedDataKeys: async () => [],
      } as unknown as PluginAPI,
      conversations: convs,
      convId: "c_prop_multi",
      outboundPrompt: "Check tasks and plan Beta",
      config: {
        provider: "custom",
        baseUrl: "https://mock.local/v1",
        model: "mock-model",
        apiKey: "k",
      },
      currentMode: "plan",
      currentTaskId: null,
      workingMemory: "",
      tokenStats: restoreStats(),
      onEvent: (ev) => {
        seenEvents.push({
          type: ev.type,
          ...(ev.msgIndex !== undefined ? { msgIndex: ev.msgIndex } : {}),
        });
      },
    });

    assert.strictEqual(
      callCount,
      2,
      "should finish after Round 2 standalone propose_actions without a Round 3 call",
    );
    const msgs = convs.list[0]?.messages ?? [];
    assert.strictEqual(msgs.length, 5);
    assert.strictEqual(msgs[1]?.content, "Let me check your tasks first.");
    assert.strictEqual(typeof msgs[1]?.timestamp, "number");
    assert.strictEqual(msgs[2]?.role, "tool");
    assert.strictEqual(msgs[2]?.tool_call_id, "tc_get");
    assert.strictEqual(msgs[3]?.content, "Here is the plan after checking:");
    assert.strictEqual(typeof msgs[3]?.timestamp, "number");
    assert.ok(msgs[3]?.proposal);
    assert.strictEqual(msgs[3]?.steps?.length, 2);
    assert.strictEqual(msgs[3]?.meta?.promptTokens, 25);
    assert.strictEqual(msgs[4]?.role, "tool");
    assert.strictEqual(msgs[4]?.tool_call_id, "tc_prop_r2");
    const finalEv = seenEvents.find((e) => e.type === "assistant-final");
    assert.strictEqual(finalEv?.msgIndex, 3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
