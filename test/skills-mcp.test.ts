import assert from "node:assert";
import { test } from "vite-plus/test";
import { calculateCost, estimateTokenCount } from "../src/config.ts";
import {
  disconnectAllMcpServers,
  executeMcpTool,
  getMcpServersConfig,
  isMcpTool,
  syncMcpServers,
} from "../src/mcp.ts";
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
