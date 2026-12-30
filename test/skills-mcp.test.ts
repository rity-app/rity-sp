import assert from "node:assert";
import { test } from "vite-plus/test";
import {
  CONFIG_SYNC_KEY,
  calculateCost,
  estimateTokenCount,
} from "../src/config.ts";
import {
  disconnectAllMcpServers,
  executeMcpTool,
  getMcpOpenAITools,
  getMcpServersConfig,
  getMcpStatusSummary,
  isMcpTool,
  isReadOnlyMcpTool,
  type McpStdioSessionBridge,
  setMcpStdioSession,
  syncMcpServers,
} from "../src/mcp.ts";
import { loadConfig, saveConfig } from "../src/storage.ts";
import {
  DEFAULT_SKILLS,
  getAllSkills,
  resolveSlashCommand,
} from "../src/skills.ts";
import { VERSION } from "../src/version.ts";

test("DEFAULT_SKILLS contains built-in /today, /unstick, /triage, /exam, /prep, /compact", () => {
  const commands = DEFAULT_SKILLS.map((s) => s.command);
  assert.ok(commands.includes("/today"));
  assert.ok(commands.includes("/unstick"));
  assert.ok(commands.includes("/triage"));
  assert.ok(commands.includes("/exam"));
  assert.ok(commands.includes("/prep"));
  assert.ok(commands.includes("/compact"));
});

test("resolveSlashCommand identifies /compact command", () => {
  const res = resolveSlashCommand("/compact keep focus on project X", {});
  assert.ok(res && res.type === "compact");
  assert.strictEqual(res.argsText, "keep focus on project X");
});

test("resolveSlashCommand expands standard skill prompt", () => {
  const res = resolveSlashCommand("/today focus on finish review", {});
  assert.ok(res && res.type === "skill");
  assert.strictEqual(res.skill.command, "/today");
  assert.ok(res.expandedPrompt.includes("Plan Today"));
  assert.ok(res.expandedPrompt.includes("focus on finish review"));
});

test("getAllSkills parses custom skills from config", () => {
  const customConfig = {
    customSkills: JSON.stringify([
      { command: "/standup", name: "Standup", prompt: "Summarize worklog." },
    ]),
  };
  const skills = getAllSkills(customConfig);
  const standup = skills.find((s) => s.command === "/standup");
  assert.ok(standup);
  assert.strictEqual(standup.name, "Standup");
});

test("MCP helpers identify mcp tool naming and parses endpoint configs", () => {
  assert.strictEqual(isMcpTool("mcp__fetch"), true);
  assert.strictEqual(isMcpTool("create_task"), false);

  const cfg = {
    mcpEndpoints: "http://localhost:8000/mcp\nhttp://localhost:8001/sse",
  };
  const endpoints = getMcpServersConfig(cfg);
  assert.strictEqual(endpoints.length, 2);
  assert.strictEqual(endpoints[0], "http://localhost:8000/mcp");
});

test("estimateTokenCount and calculateCost calculate correctly including cached tokens", () => {
  const text = "12345678"; // 8 chars -> ~2 tokens
  assert.strictEqual(estimateTokenCount(text), 2);

  const pricing = { input: 0.15, output: 0.6, cacheRead: 0.0375 };

  // 1M prompt (0 cached) + 1M completion with provider pricing
  const costStandard = calculateCost(
    1_000_000,
    1_000_000,
    "google/gemini-3.8-flash",
    0,
    pricing,
  );
  assert.strictEqual(costStandard, 0.75); // 0.15 + 0.6

  // 1M prompt (500K cached) + 1M completion
  // Uncached: 500K * $0.15 = 0.075, Cached: 500K * $0.0375 = 0.01875, Output: 1M * $0.6 = 0.6
  const costCached = calculateCost(
    1_000_000,
    1_000_000,
    "google/gemini-3.8-flash",
    500_000,
    pricing,
  );
  assert.strictEqual(costCached, 0.69375);
});

test("MCP 2026-07-28 stateless fallback attaches protocolVersion, clientCapabilities, and clientInfo _meta", async () => {
  const seenRequests: Array<{
    method: string;
    protocolHeader?: string;
    params: Record<string, unknown>;
  }> = [];

  try {
    await syncMcpServers(
      { mcpEndpoints: "https://mcp-stateless.example.test/rpc" },
      {
        force: true,
        fetchImpl: async (_url, init) => {
          const headers = (init?.headers || {}) as Record<string, string>;
          const body = JSON.parse(
            typeof init?.body === "string" ? init.body : "{}",
          ) as {
            id?: number;
            method: string;
            params?: Record<string, unknown>;
          };
          seenRequests.push({
            method: body.method,
            ...(headers["MCP-Protocol-Version"]
              ? { protocolHeader: headers["MCP-Protocol-Version"] }
              : {}),
            params: body.params || {},
          });
          if (body.method === "initialize") {
            return new Response("Method Not Allowed", { status: 405 });
          }
          if (body.method === "tools/list") {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: {
                  tools: [{ name: "get_status", description: "Status" }],
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (body.method === "tools/call") {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: { ok: true },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response("", { status: 404 });
        },
      },
    );

    const res = await executeMcpTool("mcp__get_status", { verbose: true });
    assert.deepStrictEqual(res, { ok: true });

    const expectedMeta = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {},
      "io.modelcontextprotocol/clientInfo": {
        name: "rity-sp",
        version: VERSION,
      },
    };

    const listReq = seenRequests.find((r) => r.method === "tools/list");
    assert.strictEqual(listReq?.protocolHeader, "2026-07-28");
    assert.deepStrictEqual(listReq?.params._meta, expectedMeta);

    const callReq = seenRequests.find((r) => r.method === "tools/call");
    assert.strictEqual(callReq?.protocolHeader, "2026-07-28");
    assert.deepStrictEqual(callReq?.params._meta, expectedMeta);
    assert.deepStrictEqual(callReq?.params.arguments, { verbose: true });
  } finally {
    disconnectAllMcpServers();
  }
});

test("stdio MCP session pass-through discovers, disambiguates, filters read-only, executes, and cleans up", async () => {
  const requests: Array<{
    command: string;
    method: string;
    params?: Record<string, unknown>;
  }> = [];
  const closed: Array<{ command?: string }> = [];

  const mockBridge: McpStdioSessionBridge = {
    request: async (req) => {
      requests.push({
        command: req.command,
        method: req.method,
        ...(req.params ? { params: req.params } : {}),
      });
      if (req.method === "tools/list") {
        return {
          ok: true,
          result: {
            tools: [
              {
                name: "query_graph",
                description: "Query graph",
                annotations: { readOnlyHint: true },
              },
              {
                name: "write_note",
                description: "Write a note",
              },
            ],
          },
        };
      }
      if (req.method === "tools/call") {
        return {
          ok: true,
          result: { ok: true, called: req.params },
        };
      }
      return { ok: false, error: `unexpected method: ${req.method}` };
    },
    close: async (req) => {
      closed.push(req.command ? { command: req.command } : {});
      return { ok: true, closed: true };
    },
    list: async () => [],
  };

  setMcpStdioSession(mockBridge);
  try {
    const statuses = await syncMcpServers(
      {
        mcpEndpoints: "https://http-mcp.example.test/rpc",
        mcpStdioServers: [
          {
            id: "graphify",
            command: "graphify-mcp",
            args: ["--stdio"],
            protocolVersion: "2025-11-25",
            enabled: true,
          },
          {
            id: "disabled-srv",
            command: "nope",
            enabled: false,
          },
        ],
      },
      {
        force: true,
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(
            typeof init?.body === "string" ? init.body : "{}",
          ) as { id?: number; method: string };
          if (body.method === "initialize") {
            return new Response(
              JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (body.method === "tools/list") {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: {
                  tools: [{ name: "query_graph", description: "HTTP graph" }],
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response("", { status: 200 });
        },
      },
    );

    assert.strictEqual(statuses.length, 2);
    const stdioStatus = getMcpStatusSummary().find(
      (s) => s.url === "stdio://graphify",
    );
    assert.strictEqual(stdioStatus?.status, "connected");
    assert.strictEqual(stdioStatus?.toolCount, 2);

    // Collision between HTTP and stdio query_graph should be disambiguated.
    const allTools = getMcpOpenAITools(false).map((t) => t.function.name);
    assert.ok(allTools.includes("mcp__graphify__query_graph"));
    assert.ok(allTools.includes("mcp__http_mcp_example_tes__query_graph"));
    assert.ok(allTools.includes("mcp__write_note"));

    // ASK mode read-only filtering keeps readOnlyHint tools and drops write_note.
    const readOnlyTools = getMcpOpenAITools(true).map((t) => t.function.name);
    assert.ok(readOnlyTools.includes("mcp__graphify__query_graph"));
    assert.ok(!readOnlyTools.includes("mcp__write_note"));
    assert.strictEqual(isReadOnlyMcpTool("mcp__graphify__query_graph"), true);
    assert.strictEqual(isReadOnlyMcpTool("mcp__write_note"), false);

    // Execute stdio tool via session bridge.
    const res = await executeMcpTool("mcp__graphify__query_graph", {
      q: "architecture",
    });
    assert.deepStrictEqual(res, {
      ok: true,
      called: { name: "query_graph", arguments: { q: "architecture" } },
    });

    disconnectAllMcpServers();
    assert.strictEqual(closed.length, 1);
    assert.strictEqual(closed[0]?.command, "graphify-mcp");
  } finally {
    disconnectAllMcpServers();
    setMcpStdioSession(null);
  }
});

test("saveConfig excludes machine-local mcpStdioServers from synced storage", async () => {
  const stored = new Map<string, string>();
  const mockApi = {
    loadSyncedData: async (key?: string) =>
      stored.get(key ?? "__default__") ?? null,
    persistDataSynced: async (val: string, key?: string) => {
      stored.set(key ?? "__default__", val);
    },
    listSyncedDataKeys: async () => [...stored.keys()],
    getSecret: async () => null,
    setSecret: async () => {},
    deleteSecret: async () => {},
  };

  await saveConfig(mockApi, {
    provider: "openrouter",
    model: "test-model",
    mcpStdioServers: [
      { id: "local", command: "/usr/local/bin/graphify-mcp", enabled: true },
    ],
  });

  const saved = JSON.parse(stored.get(CONFIG_SYNC_KEY) ?? "{}") as Record<
    string,
    unknown
  >;
  assert.strictEqual(saved.model, "test-model");
  assert.strictEqual("mcpStdioServers" in saved, false);
});

test("saveConfig and loadConfig round-trip mcpStdioServers strictly via localStorage", async () => {
  const prevStorage = globalThis.localStorage;
  const localMap = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => localMap.get(k) ?? null,
      setItem: (k: string, v: string) => {
        localMap.set(k, v);
      },
      removeItem: (k: string) => {
        localMap.delete(k);
      },
    },
  });

  const stored = new Map<string, string>();
  const mockApi = {
    loadSyncedData: async (key?: string) =>
      stored.get(key ?? "__default__") ?? null,
    persistDataSynced: async (val: string, key?: string) => {
      stored.set(key ?? "__default__", val);
    },
    listSyncedDataKeys: async () => [...stored.keys()],
    getSecret: async () => null,
    setSecret: async () => {},
    deleteSecret: async () => {},
  };

  try {
    await saveConfig(mockApi, {
      provider: "openrouter",
      model: "test-model",
      mcpStdioServers: [
        {
          id: "graphify",
          command: "graphify-mcp",
          args: ["--stdio"],
          protocolVersion: "2025-11-25",
          enabled: true,
        },
      ],
    });

    const synced = JSON.parse(stored.get(CONFIG_SYNC_KEY) ?? "{}") as Record<
      string,
      unknown
    >;
    assert.strictEqual("mcpStdioServers" in synced, false);

    const loaded = await loadConfig(mockApi);
    assert.deepStrictEqual(loaded?.mcpStdioServers, [
      {
        id: "graphify",
        command: "graphify-mcp",
        args: ["--stdio"],
        protocolVersion: "2025-11-25",
        enabled: true,
      },
    ]);
  } finally {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: prevStorage,
    });
  }
});

test("MCP read-only classification respects explicit readOnlyHint: false, destructiveHint: true, and mutating verb tokens", async () => {
  try {
    await syncMcpServers(
      { mcpEndpoints: "https://mcp-ro-test.example.test/rpc" },
      {
        force: true,
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(
            typeof init?.body === "string" ? init.body : "{}",
          ) as { id?: number; method: string };
          if (body.method === "initialize") {
            return new Response(
              JSON.stringify({ jsonrpc: "2.0", id: body.id, result: {} }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          if (body.method === "tools/list") {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: {
                  tools: [
                    {
                      name: "get_or_create_ticket_explicit_false",
                      annotations: { readOnlyHint: false },
                    },
                    { name: "get_or_create_ticket" },
                    { name: "list_items" },
                    {
                      name: "fetch_item",
                      annotations: { destructiveHint: true },
                    },
                    {
                      name: "run_query",
                      annotations: { readOnlyHint: true },
                    },
                  ],
                },
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return new Response("", { status: 200 });
        },
      },
    );

    assert.strictEqual(
      isReadOnlyMcpTool("mcp__get_or_create_ticket_explicit_false"),
      false,
    );
    assert.strictEqual(isReadOnlyMcpTool("mcp__get_or_create_ticket"), false);
    assert.strictEqual(isReadOnlyMcpTool("mcp__list_items"), true);
    assert.strictEqual(isReadOnlyMcpTool("mcp__fetch_item"), false);
    assert.strictEqual(isReadOnlyMcpTool("mcp__run_query"), true);
  } finally {
    disconnectAllMcpServers();
  }
});
