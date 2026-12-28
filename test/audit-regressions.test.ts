import assert from "node:assert";
import { test } from "vite-plus/test";
import { JSDOM } from "jsdom";
import { createConversation } from "../src/storage.ts";

const dom = new JSDOM("<!doctype html><html><body></body></html>");
Object.defineProperty(globalThis, "window", {
  value: dom.window,
  configurable: true,
});
Object.defineProperty(globalThis, "document", {
  value: dom.window.document,
  configurable: true,
});

import {
  buildContextSnapshot,
  getLlmMessages,
  runAgentTurn,
} from "../src/agent.ts";
import { callOpenAI } from "../src/api.ts";
import {
  clearDiagnosticErrors,
  generateDiagnosticDump,
  recordDiagnosticError,
} from "../src/diagnostics.ts";
import {
  formatConversationMarkdown,
  formatConversationTraceJson,
  renderMarkdown,
} from "../src/markdown.ts";
import {
  disconnectAllMcpServers,
  getMcpOpenAITools,
  parseSseJsonRpcResponse,
  syncMcpServers,
} from "../src/mcp.ts";
import { normalizeGeminiResponse } from "../src/providers/google.ts";
import {
  DEFAULT_SKILLS,
  getAllSkills,
  getEditableSkills,
  serializeSkillsDraft,
} from "../src/skills.ts";
import { executeTool, revertToolAction, tools } from "../src/tools.ts";
import type {
  Conversation,
  ConversationsStore,
  UndoPayload,
} from "../src/types.ts";

test("createConversation initializes unpriced costs to null (not 0)", () => {
  const conv = createConversation("Test");
  assert.ok(conv.tokenStats);
  assert.strictEqual(conv.tokenStats.lastTurnCost, null);
  assert.strictEqual(conv.tokenStats.sessionCost, null);
});

test("renderMarkdown does not collide * bullets with *italic* spans", () => {
  const html = renderMarkdown(
    "* Finish *important* report\n* Second item\n\nAll tasks scheduled.",
  );
  assert.ok(html.includes("<ul>"));
  assert.ok(html.includes("<li>Finish <em>important</em> report</li>"));
  assert.ok(html.includes("<li>Second item</li>"));
  assert.match(html, /<\/ul>\s*<p>All tasks scheduled\.<\/p>/);
});

test("normalizeGeminiResponse generates unique monotonic tool call IDs across calls", () => {
  const mkResp = (name: string) => ({
    candidates: [
      {
        finishReason: "STOP",
        content: {
          parts: [{ functionCall: { name, args: {} } }],
        },
      },
    ],
  });
  const r1 = normalizeGeminiResponse(mkResp("get_tasks"));
  const r2 = normalizeGeminiResponse(mkResp("get_task"));
  const id1 = r1.choices[0]?.message.tool_calls?.[0]?.id;
  const id2 = r2.choices[0]?.message.tool_calls?.[0]?.id;
  assert.ok(id1);
  assert.ok(id2);
  assert.notStrictEqual(id1, id2);
});

test("create_task schema omits append_notes", () => {
  const createTool = tools.find((t) => t.function.name === "create_task");
  assert.ok(createTool);
  const properties = createTool.function.parameters.properties as Record<
    string,
    { items: { properties: Record<string, unknown> } }
  >;
  assert.ok(properties.tasks);
  const props = properties.tasks.items.properties;
  assert.strictEqual("append_notes" in props, false);
  assert.strictEqual("notes" in props, true);
});

test("update_task and plan_tasks_for_today clear stale dueWithTime/plannedAt and return undo", async () => {
  const updates: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const tasks = [
    {
      id: "t1",
      title: "Timed Task",
      dueDay: null,
      dueWithTime: 1700000000000,
      plannedAt: 1700000000000,
      remindAt: 1700000000000,
      isDone: false,
    },
    {
      id: "t2",
      title: "Second Task",
      dueDay: "2026-12-01",
      dueWithTime: 1700000005000,
      plannedAt: 1700000005000,
      remindAt: null,
      isDone: false,
    },
  ];
  const pluginAPI = {
    getTasks: async () => tasks,
    getAllTags: async () => [],
    updateTask: async (id: string, patch: Record<string, unknown>) => {
      updates.push({ id, patch });
    },
  } as unknown as PluginAPI;

  const updRes = (await executeTool(
    "update_task",
    { updates: [{ task_id: "t1", due_day: "2026-12-20" }] },
    pluginAPI,
    "build",
    null,
  )) as { warnings?: string[] };
  const firstUpdate = updates[0];
  assert.ok(firstUpdate);
  assert.strictEqual(firstUpdate.patch.dueDay, "2026-12-20");
  assert.strictEqual(firstUpdate.patch.dueWithTime, null);
  assert.strictEqual("plannedAt" in firstUpdate.patch, false);
  assert.strictEqual("remindAt" in firstUpdate.patch, false);
  assert.ok(Array.isArray(updRes.warnings) && updRes.warnings.length === 1);
  assert.match(updRes.warnings[0] ?? "", /reminder/i);

  updates.length = 0;
  const planRes = (await executeTool(
    "plan_tasks_for_today",
    { task_ids: ["t1", "t2"] },
    pluginAPI,
    "build",
    null,
  )) as {
    results: Array<{ task_id: string; success: boolean; warning?: string }>;
    _undo: {
      type: string;
      items: Array<{ snapshot: Record<string, unknown> }>;
    };
  };
  assert.strictEqual(updates.length, 2);
  const planUpdate = updates[0];
  assert.ok(planUpdate);
  assert.strictEqual(planUpdate.patch.dueWithTime, null);
  assert.strictEqual("plannedAt" in planUpdate.patch, false);
  assert.strictEqual("remindAt" in planUpdate.patch, false);
  assert.strictEqual(planRes._undo.type, "batch");
  assert.strictEqual(planRes._undo.items.length, 2);
  assert.strictEqual(
    planRes._undo.items[0]?.snapshot.dueWithTime,
    1700000000000,
  );
  assert.strictEqual(
    "remindAt" in (planRes._undo.items[0]?.snapshot ?? {}),
    false,
  );
  assert.match(planRes.results[0]?.warning ?? "", /reminder/i);
  assert.strictEqual(planRes.results[1]?.warning, undefined);

  const compRes = (await executeTool(
    "complete_task",
    { task_ids: ["t1", "t2"] },
    pluginAPI,
    "build",
    null,
  )) as { _undo: { type: string; items: unknown[] } };
  assert.strictEqual(compRes._undo.type, "batch");
  assert.strictEqual(compRes._undo.items.length, 2);
});

test("get_notes enforces limit and total character cap", async () => {
  const bigNotes = Array.from({ length: 20 }, (_, i) => ({
    id: `n${i}`,
    projectId: "p1",
    isPinnedToToday: false,
    content: "x".repeat(1000),
    modified: i,
  }));
  const pluginAPI = {
    getAppState: async () => ({ notes: bigNotes }),
  } as unknown as PluginAPI;

  const res = (await executeTool(
    "get_notes",
    { limit: 20 },
    pluginAPI,
    "plan",
    null,
  )) as {
    truncated: boolean;
    totalMatched: number;
    notes: Array<{ content: string }>;
  };
  assert.strictEqual(res.truncated, true);
  assert.strictEqual(res.totalMatched, 20);
  const totalChars = res.notes.reduce((sum, n) => sum + n.content.length, 0);
  assert.ok(totalChars <= 8000);
});

test("buildContextSnapshot omits mcpSummary when no MCP servers are configured", async () => {
  disconnectAllMcpServers();
  const pluginAPI = {
    getTasks: async () => [],
    getAllProjects: async () => [],
    getAllTags: async () => [],
  } as unknown as PluginAPI;
  const snap = await buildContextSnapshot(pluginAPI);
  assert.strictEqual("mcpSummary" in snap.ctx, false);
});

test("callOpenAI returns 200 OK JSON on stream:true in one fetch and retries without stream_options on 400", async () => {
  const origFetch = globalThis.fetch;
  const seenBodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (_url: URL | RequestInfo, opts?: RequestInit) => {
    const body = JSON.parse(
      typeof opts?.body === "string" ? opts.body : "{}",
    ) as Record<string, unknown>;
    seenBodies.push(body);
    if (body.stream_options) {
      return {
        ok: false,
        status: 400,
        text: async () => "Unknown field stream_options",
      };
    }
    return {
      ok: true,
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => ({
        choices: [{ message: { role: "assistant", content: "Hello" } }],
      }),
    };
  }) as unknown as typeof fetch;

  try {
    const res = await callOpenAI({
      msgs: [{ role: "user", content: "Hi" }],
      ctx: {
        todayDate: "2026-12-17",
        activeTasksIndex: [],
        projects: [],
        tags: [],
      },
      config: {
        provider: "custom",
        baseUrl: "http://localhost:11434/v1",
        model: "llama3",
      },
      currentMode: "plan",
      activeAbortController: new AbortController(),
      tokenStats: {
        promptTokens: 0,
        completionTokens: 0,
        cachedTokens: 0,
        totalTokens: 0,
        lastTurnCost: null,
        sessionCost: null,
      },
      onTokenDelta: () => {},
    });
    assert.strictEqual(res.choices[0]?.message.content, "Hello");
    assert.strictEqual(seenBodies.length, 2);
    const [firstBody, secondBody] = seenBodies;
    assert.ok(firstBody);
    assert.ok(secondBody);
    assert.deepStrictEqual(firstBody.stream_options, {
      include_usage: true,
    });
    assert.strictEqual("stream_options" in secondBody, false);
    assert.strictEqual(secondBody.stream, true);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("runAgentTurn preserves get_tasks fields, displayContent, updatedAt, and handles abort", async () => {
  const origFetch = globalThis.fetch;
  const pluginAPI = {
    getTasks: async () => [
      {
        id: "t1",
        title: "Deep work",
        projectId: "p1",
        tagIds: ["tag1"],
        timeEstimate: 3600000,
        subTaskIds: ["st1"],
        notes: "Important details",
        isDone: false,
      },
    ],
    getAllProjects: async () => [],
    getAllTags: async () => [],
    persistDataSynced: async () => {},
    loadSyncedData: async () => null,
  } as unknown as PluginAPI;
  const conversations: ConversationsStore = {
    activeId: "c1",
    list: [{ id: "c1", title: "New Chat", messages: [] }],
  };
  let seenToolMsg: { role: string; content: string } | null = null;
  let callCount = 0;
  globalThis.fetch = (async (_url: URL | RequestInfo, opts?: RequestInit) => {
    const body = JSON.parse(
      typeof opts?.body === "string" ? opts.body : "{}",
    ) as {
      messages: Array<{ role: string; content: string }>;
    };
    callCount++;
    if (callCount === 1) {
      return {
        ok: true,
        headers: new Headers({ "content-type": "application/json" }),
        json: async () => ({
          choices: [
            {
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "tc_1",
                    type: "function",
                    function: { name: "get_tasks", arguments: "{}" },
                  },
                ],
              },
            },
          ],
        }),
      };
    }
    seenToolMsg = body.messages.find((m) => m.role === "tool") ?? null;
    return {
      ok: true,
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => ({
        choices: [{ message: { role: "assistant", content: "Done." } }],
      }),
    };
  }) as unknown as typeof fetch;

  const events: Array<{ type: string; updatedAt?: number | undefined }> = [];
  try {
    await runAgentTurn({
      pluginAPI,
      conversations,
      convId: "c1",
      outboundPrompt: "[Skill /today] Expanded prompt",
      displayContent: "/today",
      config: {
        provider: "openrouter",
        apiKey: "k",
        baseUrl: "https://openrouter.ai/api/v1",
        model: "test-model",
      },
      currentMode: "plan",
      currentTaskId: null,
      tokenStats: {
        promptTokens: 0,
        completionTokens: 0,
        cachedTokens: 0,
        totalTokens: 0,
        lastTurnCost: null,
        sessionCost: null,
      },
      abortController: new AbortController(),
      onEvent: (ev) => events.push(ev),
    });

    const toolMsg = seenToolMsg as { role: string; content: string } | null;
    assert.ok(toolMsg);
    const parsedTasks = JSON.parse(toolMsg.content);
    assert.strictEqual(parsedTasks[0].projectId, "p1");
    assert.deepStrictEqual(parsedTasks[0].tagIds, ["tag1"]);
    assert.strictEqual(parsedTasks[0].timeEstimate, 3600000);
    assert.deepStrictEqual(parsedTasks[0].subTaskIds, ["st1"]);
    assert.strictEqual(parsedTasks[0].notes, "Important details");

    const conv0 = conversations.list[0];
    assert.ok(conv0);
    const userMsg = conv0.messages[0];
    assert.ok(userMsg);
    assert.strictEqual(userMsg.displayContent, "/today");
    assert.strictEqual(userMsg.content, "[Skill /today] Expanded prompt");
    const llmMsgs = getLlmMessages(conv0.messages);
    assert.ok(llmMsgs[0]);
    assert.strictEqual("displayContent" in llmMsgs[0], false);

    const completeEv = events.find((e) => e.type === "complete");
    assert.ok(completeEv);
    assert.ok(typeof completeEv.updatedAt === "number");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("parseSseJsonRpcResponse skips notifications and mismatched IDs", () => {
  const sse = [
    'data: {"jsonrpc":"2.0","method":"notifications/log","params":{"msg":"starting"}}',
    'data: {"jsonrpc":"2.0","id":100,"result":{"wrong":true}}',
    'data: {"jsonrpc":"2.0","id":42,"result":{"ok":true}}',
  ].join("\n");
  const result = parseSseJsonRpcResponse(sse, 42);
  assert.deepStrictEqual(result, { ok: true });
});

test("syncMcpServers disambiguates colliding tool names across servers", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (url: URL | RequestInfo, opts?: RequestInit) => {
    const urlStr =
      typeof url === "string"
        ? url
        : url instanceof URL
          ? url.toString()
          : url.url;
    const body = JSON.parse(
      typeof opts?.body === "string" ? opts.body : "{}",
    ) as {
      method: string;
      id: number;
    };
    if (body.method === "initialize") {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        text: async () =>
          JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }),
      };
    }
    if (body.method === "tools/list") {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        text: async () =>
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                { name: "search", description: `Search on ${urlStr}` },
                { name: urlStr.includes("8001") ? "alpha" : "beta" },
              ],
            },
          }),
      };
    }
    return { ok: false, status: 404, text: async () => "not found" };
  }) as unknown as typeof fetch;

  try {
    await syncMcpServers(
      { mcpEndpoints: "http://127.0.0.1:8001/mcp\nhttp://127.0.0.1:8002/mcp" },
      { force: true },
    );
    const names = getMcpOpenAITools(false).map((t) => t.function.name);
    assert.strictEqual(new Set(names).size, 4);
    assert.ok(names.includes("mcp__alpha"));
    assert.ok(names.includes("mcp__beta"));
    const searchNames = names.filter((n) => n.endsWith("__search"));
    assert.strictEqual(searchNames.length, 2);
    assert.notStrictEqual(searchNames[0], searchNames[1]);
  } finally {
    disconnectAllMcpServers();
    globalThis.fetch = origFetch;
  }
});

test("SP v20.3.2 contracts: get_notes dictionary/entity shapes, reorder_tasks task type, get_counters fallback, open_in_app catch", async () => {
  // 1. reorder_tasks enum and normalization
  const reorderTool = tools.find((t) => t.function.name === "reorder_tasks");
  assert.ok(reorderTool);
  const reorderProps = reorderTool.function.parameters.properties as Record<
    string,
    { enum?: string[] }
  >;
  assert.deepStrictEqual(reorderProps.context_type?.enum, ["project", "task"]);
  let seenContextType: string | null = null;
  await executeTool(
    "reorder_tasks",
    { task_ids: ["a", "b"], context_id: "p1", context_type: "parent" },
    {
      reorderTasks: async (_ids: string[], _cid: string, ctype: string) => {
        seenContextType = ctype;
      },
    } as unknown as PluginAPI,
    "build",
    null,
  );
  assert.strictEqual(seenContextType, "task");

  // 2. get_notes supports SP v20.3.2 dictionary and entity-adapter shapes
  const dictRes = (await executeTool(
    "get_notes",
    {},
    {
      getAppState: async () => ({
        notes: {
          n1: { id: "n1", content: "Dict note", isPinnedToToday: true },
        },
      }),
    } as unknown as PluginAPI,
    "plan",
    null,
  )) as Array<{ content: string }>;
  assert.strictEqual(dictRes.length, 1);
  assert.strictEqual(dictRes[0]?.content, "Dict note");

  const entityRes = (await executeTool(
    "get_notes",
    {},
    {
      getAppState: async () => ({
        notes: {
          ids: ["n2"],
          entities: { n2: { id: "n2", content: "Entity note" } },
        },
      }),
    } as unknown as PluginAPI,
    "plan",
    null,
  )) as Array<{ content: string }>;
  assert.strictEqual(entityRes.length, 1);
  assert.strictEqual(entityRes[0]?.content, "Entity note");

  // 3. get_counters falls back to getAppState().simpleCounters
  const counterRes = (await executeTool(
    "get_counters",
    {},
    {
      getAppState: async () => ({
        simpleCounters: {
          c1: {
            id: "c1",
            title: "Water",
            type: "ClickCounter",
            isEnabled: true,
            isOn: false,
            countOnDay: { "2026-12-17": 3 },
          },
        },
      }),
    } as unknown as PluginAPI,
    "plan",
    null,
  )) as Array<{ title: string }>;
  assert.strictEqual(counterRes.length, 1);
  assert.strictEqual(counterRes[0]?.title, "Water");

  // 4. manage_project create omits description
  let createdProject: Record<string, unknown> | null = null;
  await executeTool(
    "manage_project",
    { action: "create", title: "Alpha", description: "Should not be sent" },
    {
      addProject: async (p: Record<string, unknown>) => {
        createdProject = p;
        return "p-alpha";
      },
    } as unknown as PluginAPI,
    "build",
    null,
  );
  const proj = createdProject as Record<string, unknown> | null;
  assert.ok(proj);
  assert.strictEqual("description" in proj, false);

  // 5. open_in_app catches disallowed dispatchAction errors cleanly
  const openRes = (await executeTool(
    "open_in_app",
    { tag_id: "TODAY" },
    {
      dispatchAction: () => {
        throw new Error("Action not allowed");
      },
    } as unknown as PluginAPI,
    "plan",
    null,
  )) as { error: string };
  assert.ok(openRes.error.includes("Action not allowed"));
});

test("update_task batches re-parenting via batchUpdateForProject and supports Undo", async () => {
  const batchCalls: Array<{
    projectId: string;
    operations: Array<Record<string, unknown>>;
  }> = [];
  const pluginAPI = {
    getTasks: async () => [
      { id: "t1", title: "Sub A", projectId: "p1", parentId: null },
      { id: "t2", title: "Sub B", projectId: "p1", parentId: "oldP" },
      { id: "t3", title: "Orphan", projectId: null, parentId: null },
    ],
    batchUpdateForProject: async (req: {
      projectId: string;
      operations: Array<Record<string, unknown>>;
    }) => {
      batchCalls.push(req);
    },
  } as unknown as PluginAPI;

  const res = (await executeTool(
    "update_task",
    {
      updates: [
        { task_id: "t1", parent_id: "p_new" },
        { task_id: "t2", parent_id: "" },
        { task_id: "t3", parent_id: "p_new" },
      ],
    },
    pluginAPI,
    "build",
    null,
  )) as {
    success: boolean;
    updated: unknown[];
    errors: string[];
    _undo: UndoPayload;
  };

  assert.strictEqual(res.success, true);
  assert.strictEqual(res.updated.length, 2);
  assert.strictEqual(res.errors.length, 1);
  assert.ok(res.errors[0]);
  assert.match(res.errors[0], /no project_id/i);
  assert.strictEqual(batchCalls.length, 1);
  assert.deepStrictEqual(batchCalls[0], {
    projectId: "p1",
    operations: [
      { type: "update", taskId: "t1", updates: { parentId: "p_new" } },
      { type: "update", taskId: "t2", updates: { parentId: null } },
    ],
  });

  // Undo restores previous parentIds
  batchCalls.length = 0;
  const reverted = await revertToolAction(res._undo, pluginAPI);
  assert.strictEqual(reverted, true);
  assert.strictEqual(batchCalls.length, 2);
  // Reverse order: t2 restored to "oldP", then t1 restored to null
  assert.deepStrictEqual(batchCalls[0]?.operations[0], {
    type: "update",
    taskId: "t2",
    updates: { parentId: "oldP" },
  });
  assert.deepStrictEqual(batchCalls[1]?.operations[0], {
    type: "update",
    taskId: "t1",
    updates: { parentId: null },
  });
});

test("create_task with adopt_task_ids infers projectId and unwinds in safe order on Undo", async () => {
  const eventLog: Array<{
    op: string;
    projectId?: string | undefined;
    title?: string | undefined;
    req?: { operations: Array<Record<string, unknown>> };
    id?: string;
  }> = [];
  const pluginAPI = {
    getTasks: async () => [
      { id: "t1", title: "Child 1", projectId: "proj-42", parentId: null },
      { id: "t2", title: "Child 2", projectId: "proj-42", parentId: "prevP" },
    ],
    getAllTags: async () => [],
    addTask: async (d: { projectId?: string; title?: string }) => {
      eventLog.push({ op: "addTask", projectId: d.projectId, title: d.title });
      return "new-parent";
    },
    batchUpdateForProject: async (req: {
      operations: Array<Record<string, unknown>>;
    }) => {
      eventLog.push({ op: "batchUpdate", req });
    },
    deleteTask: async (id: string) => {
      eventLog.push({ op: "deleteTask", id });
    },
  } as unknown as PluginAPI;

  const res = (await executeTool(
    "create_task",
    {
      tasks: [{ title: "Grouped Parent", adopt_task_ids: ["t1", "t2"] }],
    },
    pluginAPI,
    "build",
    null,
  )) as { success: boolean; _undo: UndoPayload };

  assert.strictEqual(res.success, true);
  assert.strictEqual(eventLog[0]?.op, "addTask");
  assert.strictEqual(eventLog[0]?.projectId, "proj-42");
  assert.strictEqual(eventLog[1]?.op, "batchUpdate");
  assert.deepStrictEqual(eventLog[1]?.req?.operations, [
    { type: "update", taskId: "t1", updates: { parentId: "new-parent" } },
    { type: "update", taskId: "t2", updates: { parentId: "new-parent" } },
  ]);

  // Undo must unparent adopted tasks BEFORE deleting the newly created parent
  eventLog.length = 0;
  await revertToolAction(res._undo, pluginAPI);
  assert.deepStrictEqual(
    eventLog.map((e) => e.op),
    ["batchUpdate", "batchUpdate", "deleteTask"],
  );
  assert.strictEqual(eventLog[2]?.id, "new-parent");
});

test("formatConversationMarkdown includeTools and formatConversationTraceJson strip internal keys", () => {
  const conv: Conversation = {
    id: "c1",
    title: "Trace Test",
    messages: [
      {
        role: "user",
        content: "[Skill /today] Expanded",
        displayContent: "/today",
        attachments: [
          {
            id: "att1",
            name: "spec.pdf",
            kind: "pdf",
            mimeType: "application/pdf",
            size: 1024,
            estimatedTokens: 200,
            base64: "HUGE_BASE64_DATA",
          },
        ],
      },
      {
        role: "assistant",
        content: "",
        reasoning: "Checking tasks first.",
        tool_calls: [
          {
            id: "tc1",
            type: "function",
            function: { name: "get_tasks", arguments: '{"limit":5}' },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "tc1",
        content: JSON.stringify({
          ok: true,
          _undo: { type: "secret" },
          _targetTitle: "hidden",
        }),
      },
      {
        role: "assistant",
        content: "All set!",
        reasoning: "Ready to summarize.",
      },
    ],
  };

  const cleanMd = formatConversationMarkdown(conv);
  assert.ok(cleanMd.includes("/today"));
  assert.ok(!cleanMd.includes("Tool: get_tasks"));
  assert.ok(!cleanMd.includes("Checking tasks first."));

  const fullMd = formatConversationMarkdown(conv, { includeTools: true });
  assert.ok(fullMd.includes("<summary>Thought</summary>"));
  assert.ok(fullMd.includes("Checking tasks first."));
  assert.ok(fullMd.includes("<summary>Tool: get_tasks</summary>"));
  assert.ok(!fullMd.includes("_undo"));
  assert.ok(!fullMd.includes("_targetTitle"));

  const trace = JSON.parse(formatConversationTraceJson(conv));
  assert.strictEqual(trace.title, "Trace Test");
  assert.strictEqual(trace.messages[0].attachments[0].base64, undefined);
  assert.strictEqual(trace.messages[2].result._undo, undefined);
  assert.strictEqual(trace.messages[2].result._targetTitle, undefined);
  assert.strictEqual(trace.messages[2].result.ok, true);
});

test("skills draft serialization handles deletions, renames, and reset to defaults", () => {
  // Start from defaults, delete /exam, rename /today -> /morning
  const initial = getEditableSkills({});
  assert.ok(initial.some((s) => s.command === "/today"));
  assert.ok(initial.some((s) => s.command === "/exam"));

  const edited = initial
    .filter((s) => s.command !== "/exam")
    .map((s) =>
      s.command === "/today"
        ? { ...s, command: "/morning", name: "Morning" }
        : s,
    );
  const saved = serializeSkillsDraft(edited);
  assert.ok(saved.disabledDefaultSkills.includes("/exam"));
  assert.ok(saved.disabledDefaultSkills.includes("/today"));

  const loaded = getAllSkills(saved);
  assert.strictEqual(
    loaded.some((s) => s.command === "/exam"),
    false,
  );
  assert.strictEqual(
    loaded.some((s) => s.command === "/today"),
    false,
  );
  assert.strictEqual(
    loaded.some((s) => s.command === "/morning"),
    true,
  );
  assert.strictEqual(
    loaded.some((s) => s.command === "/compact"),
    true,
  );

  // Resetting to defaults clears both customSkills and disabledDefaultSkills
  const resetDraft = DEFAULT_SKILLS.filter((s) => !s.builtin);
  const resetSaved = serializeSkillsDraft(resetDraft);
  assert.strictEqual(resetSaved.customSkills, "");
  assert.deepStrictEqual(resetSaved.disabledDefaultSkills, []);
});

test("batchUpdateForProject { success: false } surfaces errors and skips broken undo", async () => {
  const pluginAPI = {
    getTasks: async () => [
      { id: "t1", title: "Task 1", projectId: "p1", parentId: null },
    ],
    getAllTags: async () => [],
    addTask: async () => "new-p",
    batchUpdateForProject: async () => ({
      success: false,
      createdTaskIds: {},
      errors: [
        {
          operationIndex: 0,
          type: "CIRCULAR_DEPENDENCY",
          message: "Circular parent reference",
        },
      ],
    }),
  } as unknown as PluginAPI;

  const upd = (await executeTool(
    "update_task",
    { task_id: "t1", parent_id: "t1" },
    pluginAPI,
    "build",
    null,
  )) as { error: string };
  assert.ok(upd.error.includes("Circular parent reference"));

  const created = (await executeTool(
    "create_task",
    { title: "Parent", project_id: "p1", adopt_task_ids: ["t1"] },
    pluginAPI,
    "build",
    null,
  )) as { adopt_error: string; _undo: UndoPayload };
  assert.ok(created.adopt_error.includes("Circular parent reference"));
  // Should only undo the created parent, NOT emit bogus reparent_task undo items
  assert.strictEqual(created._undo.type, "delete_created_task");

  const undoOk = await revertToolAction(
    {
      type: "reparent_task",
      projectId: "p1",
      taskId: "t1",
      prevParentId: null,
    },
    pluginAPI,
  );
  assert.strictEqual(undoOk, false);
});

test("formatConversationMarkdown with includeTools does not duplicate thoughts when m.steps exists", () => {
  const conv: Conversation = {
    id: "c-multi",
    title: "Multi-Round",
    messages: [
      { role: "user", content: "Plan it" },
      {
        role: "assistant",
        content: null,
        reasoning: "Round 1 thought",
        tool_calls: [
          {
            id: "tc1",
            type: "function",
            function: { name: "get_tasks", arguments: "{}" },
          },
        ],
      },
      { role: "tool", tool_call_id: "tc1", content: "[]" },
      {
        role: "assistant",
        content: "Final plan.",
        reasoning: "Round 1 thought\n\n---\n\nRound 2 thought",
        steps: [
          { type: "thought", text: "Round 1 thought", ms: 2000 },
          {
            type: "tool",
            name: "get_tasks",
            ok: true,
            summary: "0 tasks",
            args: {},
            result: [],
          },
          { type: "thought", text: "Round 2 thought", ms: 1000 },
        ],
      },
    ],
  };

  const md = formatConversationMarkdown(conv, { includeTools: true });
  assert.strictEqual((md.match(/Round 1 thought/g) || []).length, 1);
  assert.strictEqual((md.match(/Round 2 thought/g) || []).length, 1);
  assert.ok(md.includes("<summary>Thought (2s)</summary>"));
  assert.ok(md.includes("<summary>✓ Tool: get_tasks — 0 tasks</summary>"));
  assert.ok(md.includes("Final plan."));
});

test("generateDiagnosticDump strips API keys, message text, and task titles", () => {
  clearDiagnosticErrors();
  recordDiagnosticError("api", "Auth failed for Bearer sk-live-secret99999");
  const dump = generateDiagnosticDump({
    config: {
      provider: "openrouter",
      apiKey: "sk-super-secret-key",
      baseUrl: "https://openrouter.ai/api/v1?token=secret",
      model: "openai/gpt-4o",
    },
    messages: [
      { role: "user", content: "PRIVATE_MEDICAL_NOTE" },
      {
        role: "assistant",
        content: "PRIVATE_REPLY",
        meta: {
          model: "openai/gpt-4o",
          promptTokens: 100,
          completionTokens: 20,
          reasoningTokens: 0,
          cachedTokens: 0,
          cost: null,
          thinkingMs: 0,
        },
        steps: [
          {
            type: "tool",
            name: "get_tasks",
            ok: true,
            summary: "PRIVATE_TASK",
          },
        ],
      },
    ],
    workingMemoryLength: 42,
  });
  const json = JSON.stringify(dump);
  assert.strictEqual(json.includes("sk-super-secret-key"), false);
  assert.strictEqual(json.includes("sk-live-secret99999"), false);
  assert.strictEqual(json.includes("token=secret"), false);
  assert.strictEqual(json.includes("PRIVATE_MEDICAL_NOTE"), false);
  assert.strictEqual(json.includes("PRIVATE_REPLY"), false);
  assert.strictEqual(json.includes("PRIVATE_TASK"), false);
  assert.ok(json.includes("Bearer [REDACTED]"));
});
