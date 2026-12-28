import { describe, expect, it } from "vite-plus/test";
import { createEvalMockHost } from "../evals/mock-host.ts";
import {
  computeMcNemar,
  computePassMetrics,
  exactMcNemarPValue,
  pairedBootstrapCI,
} from "../evals/stats.ts";
import { type AgentEvent, runAgentTurn, runCompactTurn } from "../src/agent.ts";
import { DEFAULT_BASE_URL, DEFAULT_PROVIDER } from "../src/config.ts";
import type {
  ConversationsStore,
  PluginConfig,
  TokenStats,
} from "../src/types.ts";

describe("eval harness utilities", () => {
  it("eval stats compute exact McNemar p-value, pass^k, and seeded paired bootstrap CI", () => {
    expect(exactMcNemarPValue(0, 0)).toBe(1);
    expect(exactMcNemarPValue(6, 0)).toBeCloseTo(2 / 64, 8);

    const mc = computeMcNemar(
      [true, false, false, false, false, true, false, false],
      [true, true, true, true, true, true, true, false],
    );
    expect(mc.n11).toBe(2);
    expect(mc.n01).toBe(5);
    expect(mc.n10).toBe(0);
    expect(mc.n00).toBe(1);
    expect(mc.discordant).toBe(5);
    expect(mc.diff).toBeCloseTo(5 / 8, 8);
    expect(mc.pValue).toBeCloseTo(2 / 32, 8);

    const pmMixed = computePassMetrics([true, false, true]);
    expect(pmMixed.passRate).toBeCloseTo(2 / 3, 8);
    expect(pmMixed.passAtK).toBe(1);
    expect(pmMixed.passPowK).toBe(0);

    const pmAll = computePassMetrics([true, true]);
    expect(pmAll.passAtK).toBe(1);
    expect(pmAll.passPowK).toBe(1);

    const ci1 = pairedBootstrapCI([-0.1, -0.2, -0.15, -0.05], {
      resamples: 500,
      seed: 123,
    });
    const ci2 = pairedBootstrapCI([-0.1, -0.2, -0.15, -0.05], {
      resamples: 500,
      seed: 123,
    });
    expect(ci1).toEqual(ci2);
    expect(ci1.low).toBeLessThanOrEqual(ci1.mean);
    expect(ci1.high).toBeGreaterThanOrEqual(ci1.mean);
  });

  it("createEvalMockHost enforces real SP runtime errors (remindAt:null and subtask projectId)", async () => {
    const mock = createEvalMockHost({
      tasks: [
        {
          id: "parent_1",
          title: "Parent",
          isDone: false,
          projectId: "p1",
          tagIds: [],
          subTaskIds: ["sub_1"],
          timeEstimate: 0,
          timeSpent: 0,
          timeSpentOnDay: {},
          created: Date.now(),
          attachments: [],
        },
        {
          id: "sub_1",
          title: "Subtask",
          parentId: "parent_1",
          isDone: false,
          projectId: "p1",
          tagIds: [],
          subTaskIds: [],
          timeEstimate: 0,
          timeSpent: 0,
          timeSpentOnDay: {},
          created: Date.now(),
          attachments: [],
        },
      ],
    });

    await expect(
      mock.host.workspace.updateTask("parent_1", { remindAt: null } as Record<
        string,
        unknown
      >),
    ).rejects.toThrow(/remindAt/i);

    await expect(
      mock.host.workspace.updateTask("sub_1", { projectId: "p2" }),
    ).rejects.toThrow(/Subtasks cannot be moved directly/i);
  });

  it("runCompactTurn returns actual call usage before overwriting tokenStats", async () => {
    const mock = createEvalMockHost(undefined, {
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: "assistant",
                  content: JSON.stringify({
                    threadSummary: "Compact summary",
                    extractedLearnings: "",
                  }),
                },
              },
            ],
            usage: {
              prompt_tokens: 1200,
              completion_tokens: 150,
              total_tokens: 1350,
              prompt_tokens_details: { cached_tokens: 800 },
              cost: 0.00025,
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    const conversations: ConversationsStore = {
      activeId: "c1",
      list: [
        {
          id: "c1",
          title: "Test",
          messages: [
            { role: "user", content: "Turn 1" },
            { role: "assistant", content: "Reply 1" },
            { role: "user", content: "Turn 2" },
            { role: "assistant", content: "Reply 2" },
          ],
        },
      ],
    };
    const tokenStats: TokenStats = {
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
      sessionCost: 0,
      lastTurnCost: null,
    };
    const config: PluginConfig = {
      provider: DEFAULT_PROVIDER,
      baseUrl: DEFAULT_BASE_URL,
      apiKey: "test-key",
      model: "test-model",
    };

    const res = await runCompactTurn({
      pluginAPI: {} as PluginAPI,
      host: mock.host,
      conversations,
      convId: "c1",
      config,
      workingMemory: "",
      tokenStats,
    });

    expect(res.skipped).toBe(false);
    expect(res.usage?.promptTokens).toBe(1200);
    expect(res.usage?.completionTokens).toBe(150);
    expect(res.usage?.cachedTokens).toBe(800);
    expect(res.usage?.totalTokens).toBe(1350);
    expect(res.usage?.cost).toBe(0.00025);
  });

  it("runAgentTurn emits accumulated meta when aborted after a tool round", async () => {
    const ac = new AbortController();
    let callCount = 0;
    const mock = createEvalMockHost(undefined, {
      fetchImpl: async () => {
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
                        id: "call_1",
                        type: "function",
                        function: {
                          name: "get_tasks",
                          arguments: JSON.stringify({ limit: 5 }),
                        },
                      },
                    ],
                  },
                },
              ],
              usage: {
                prompt_tokens: 900,
                completion_tokens: 80,
                total_tokens: 980,
                prompt_tokens_details: { cached_tokens: 600 },
                cost: 0.00012,
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        ac.abort(new Error("Simulated timeout"));
        throw new DOMException("Execution aborted", "AbortError");
      },
    });
    const conversations: ConversationsStore = {
      activeId: "c2",
      list: [{ id: "c2", title: "Abort Test", messages: [] }],
    };
    const tokenStats: TokenStats = {
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
      sessionCost: 0,
      lastTurnCost: null,
    };
    const config: PluginConfig = {
      provider: DEFAULT_PROVIDER,
      baseUrl: DEFAULT_BASE_URL,
      apiKey: "test-key",
      model: "test-model",
    };
    const events: AgentEvent[] = [];

    await runAgentTurn({
      pluginAPI: {} as PluginAPI,
      host: mock.host,
      conversations,
      convId: "c2",
      outboundPrompt: "List tasks",
      config,
      currentMode: "plan",
      currentTaskId: null,
      workingMemory: "",
      getWorkingMemory: () => "",
      tokenStats,
      abortController: ac,
      onEvent: (ev) => events.push(ev),
    });

    const abortedEv = events.find((e) => e.type === "aborted");
    expect(abortedEv).toBeDefined();
    expect(abortedEv?.meta?.promptTokens).toBe(900);
    expect(abortedEv?.meta?.completionTokens).toBe(80);
    expect(abortedEv?.meta?.cachedTokens).toBe(600);
    expect(abortedEv?.meta?.cost).toBe(0.00012);
  });
});
