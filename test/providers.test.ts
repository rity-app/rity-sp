import assert from "node:assert";
import { test } from "vite-plus/test";
import { extractTextFromReasoningDetails, parseSseStream } from "../src/api.ts";
import {
  buildGeminiRequestBody,
  callGoogleGemini,
  convertMessagesToGemini,
  normalizeGeminiResponse,
  normalizeGoogleBaseUrl,
  parseGeminiSseStream,
  sanitizeGeminiSchema,
} from "../src/providers/google.ts";
import {
  applyProviderRequestOptions,
  buildOpenAiHeaders,
  inferProvider,
} from "../src/providers/index.ts";

test("inferProvider resolves explicit provider or infers from baseUrl", () => {
  assert.strictEqual(inferProvider({ provider: "google" }), "google");
  assert.strictEqual(
    inferProvider({
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    }),
    "google",
  );
  assert.strictEqual(
    inferProvider({ baseUrl: "https://openrouter.ai/api/v1" }),
    "openrouter",
  );
  assert.strictEqual(
    inferProvider({ baseUrl: "http://localhost:11434/v1" }),
    "custom",
  );
  assert.strictEqual(inferProvider(null), "openrouter");
});

test("applyProviderRequestOptions maps OpenRouter privacy, routing, reasoning, and plugins", () => {
  const body: Record<string, unknown> = {
    model: "anthropic/claude-sonnet",
    messages: [],
  };
  applyProviderRequestOptions(
    body,
    {
      provider: "openrouter",
      reasoningEffort: "high",
      reasoningBudget: 4096,
      reasoningExclude: true,
      orZdr: true,
      orDataCollection: "deny",
      orSort: "latency",
      orRequireParams: true,
      orAllowFallbacks: false,
      orOnlyProviders: "anthropic, google-vertex",
      orIgnoreProviders: "deepinfra",
      orOrderProviders: "anthropic",
      orFallbackModels: "openai/gpt-4o",
      orWebSearch: true,
      orWebEngine: "exa",
      orContextCompression: true,
    },
    { provider: "openrouter", isCompact: false },
  );

  assert.deepStrictEqual(body.reasoning, {
    effort: "high",
    max_tokens: 4096,
    exclude: true,
  });
  assert.deepStrictEqual(body.provider, {
    zdr: true,
    data_collection: "deny",
    sort: "latency",
    require_parameters: true,
    allow_fallbacks: false,
    only: ["anthropic", "google-vertex"],
    ignore: ["deepinfra"],
    order: ["anthropic"],
  });
  assert.deepStrictEqual(body.models, [
    "anthropic/claude-sonnet",
    "openai/gpt-4o",
  ]);
  assert.deepStrictEqual(body.plugins, [
    { id: "web", engine: "exa" },
    { id: "context-compression" },
  ]);
});

test("applyProviderRequestOptions keeps ZDR/data_collection and adds response-healing on /compact", () => {
  const body: Record<string, unknown> = {
    model: "openai/gpt-4o-mini",
    messages: [],
  };
  applyProviderRequestOptions(
    body,
    {
      provider: "openrouter",
      reasoningEffort: "high",
      orZdr: true,
      orDataCollection: "deny",
      orWebSearch: true,
    },
    { provider: "openrouter", isCompact: true },
  );

  assert.strictEqual(body.reasoning, undefined);
  assert.deepStrictEqual(body.provider, { zdr: true, data_collection: "deny" });
  assert.deepStrictEqual(body.plugins, [{ id: "response-healing" }]);
});

test("applyProviderRequestOptions keeps Custom payload clean without OpenRouter fields", () => {
  const body: Record<string, unknown> = { model: "llama3", messages: [] };
  applyProviderRequestOptions(
    body,
    {
      provider: "custom",
      orZdr: true,
      orDataCollection: "deny",
      orWebSearch: true,
    },
    { provider: "custom", isCompact: false },
  );

  assert.strictEqual(body.provider, undefined);
  assert.strictEqual(body.plugins, undefined);
  assert.strictEqual(body.reasoning, undefined);
  assert.strictEqual(body.reasoning_effort, undefined);

  const headers = buildOpenAiHeaders("custom", { apiKey: "" });
  assert.strictEqual(headers.Authorization, undefined);
  assert.strictEqual(headers["HTTP-Referer"], undefined);
});

test("normalizeGoogleBaseUrl strips trailing /openai for native Gemini REST", () => {
  assert.strictEqual(
    normalizeGoogleBaseUrl(
      "https://generativelanguage.googleapis.com/v1beta/openai/",
    ),
    "https://generativelanguage.googleapis.com/v1beta",
  );
});

test("sanitizeGeminiSchema strips unsupported JSON Schema keywords", () => {
  const cleaned = sanitizeGeminiSchema({
    $schema: "http://json-schema.org/draft-07/schema#",
    type: "object",
    additionalProperties: false,
    properties: {
      title: { type: "string", default: "untitled", description: "Task title" },
    },
    required: ["title"],
  });
  assert.deepStrictEqual(cleaned, {
    type: "object",
    properties: {
      title: { type: "string", description: "Task title" },
    },
    required: ["title"],
  });
});

test("convertMessagesToGemini preserves systemInstruction, tool calls, tool responses, and thoughtSignature", () => {
  const { systemInstruction, contents } = convertMessagesToGemini([
    { role: "system", content: "Static sys" },
    { role: "system", content: "Dynamic ctx" },
    { role: "user", content: "List tasks" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call_0",
          type: "function",
          thoughtSignature: "sig_abc",
          function: { name: "get_tasks", arguments: '{"limit":5}' },
        },
      ],
    },
    {
      role: "tool",
      tool_call_id: "call_0",
      content: JSON.stringify([{ id: "1", title: "Buy milk" }]),
    },
  ]);

  assert.deepStrictEqual(systemInstruction, {
    parts: [{ text: "Static sys\n\nDynamic ctx" }],
  });
  assert.strictEqual(contents.length, 3);
  assert.deepStrictEqual(contents[1], {
    role: "model",
    parts: [
      {
        functionCall: { name: "get_tasks", args: { limit: 5 } },
        thoughtSignature: "sig_abc",
      },
    ],
  });
  assert.deepStrictEqual(contents[2], {
    role: "user",
    parts: [
      {
        functionResponse: {
          name: "get_tasks",
          response: { result: [{ id: "1", title: "Buy milk" }] },
        },
      },
    ],
  });
});

test("buildGeminiRequestBody omits unset params and attaches thinkingConfig + grounding", () => {
  const body = buildGeminiRequestBody(
    [{ role: "user", content: "Hi" }],
    [],
    {
      reasoningEffort: "high",
      googleIncludeThoughts: true,
      googleSearchGrounding: true,
    },
    { isCompact: false },
  );
  assert.strictEqual(body.generationConfig?.temperature, undefined);
  assert.strictEqual(body.generationConfig?.maxOutputTokens, undefined);
  assert.deepStrictEqual(body.generationConfig?.thinkingConfig, {
    includeThoughts: true,
    thinkingLevel: "HIGH",
  });
  assert.deepStrictEqual(body.tools, [{ googleSearch: {} }]);
});

test("normalizeGeminiResponse and parseGeminiSseStream extract thoughts, content, tool_calls, signatures, and usage", async () => {
  const normalized = normalizeGeminiResponse({
    responseId: "resp_1",
    candidates: [
      {
        finishReason: "STOP",
        content: {
          parts: [
            { thought: true, text: "Step 1: think." },
            { text: "Hello!", thoughtSignature: "sig_final" },
          ],
        },
      },
    ],
    usageMetadata: {
      promptTokenCount: 100,
      candidatesTokenCount: 20,
      thoughtsTokenCount: 30,
      cachedContentTokenCount: 10,
      totalTokenCount: 150,
    },
  });

  assert.strictEqual(
    normalized.choices[0]?.message.reasoning,
    "Step 1: think.",
  );
  assert.strictEqual(normalized.choices[0]?.message.content, "Hello!");
  assert.strictEqual(
    normalized.choices[0]?.message.thoughtSignature,
    "sig_final",
  );
  assert.deepStrictEqual(normalized.usage, {
    prompt_tokens: 100,
    completion_tokens: 50,
    reasoning_tokens: 30,
    cached_tokens: 10,
    total_tokens: 150,
  });

  const ssePayload =
    `data: ${JSON.stringify({
      candidates: [
        { content: { parts: [{ thought: true, text: "Thinking..." }] } },
      ],
    })}\n\n` +
    `data: ${JSON.stringify({
      candidates: [
        {
          finishReason: "STOP",
          content: {
            parts: [
              { text: "Answer" },
              {
                functionCall: { name: "add_task", args: { title: "Test" } },
                thoughtSignature: "sig_tc",
              },
            ],
          },
        },
      ],
      usageMetadata: {
        promptTokenCount: 50,
        candidatesTokenCount: 15,
        totalTokenCount: 65,
      },
    })}\n\n`;

  const encoder = new TextEncoder();
  const mockResp = {
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(ssePayload));
        controller.close();
      },
    }),
  };

  const deltas: Array<{ content: string; reasoning: string }> = [];
  const streamed = await parseGeminiSseStream(
    mockResp as unknown as Response,
    (d) => deltas.push(d),
  );
  assert.strictEqual(deltas.length, 2);
  assert.strictEqual(deltas[0]?.reasoning, "Thinking...");
  assert.strictEqual(deltas[1]?.content, "Answer");
  assert.strictEqual(
    streamed.choices[0]?.message.tool_calls?.[0]?.thoughtSignature,
    "sig_tc",
  );
  assert.strictEqual(streamed.usage?.total_tokens, 65);
});

test("parseSseStream extracts OpenRouter reasoning_details summary and text without duplicating", async () => {
  assert.strictEqual(
    extractTextFromReasoningDetails([
      { type: "reasoning.summary", summary: "Plan step 1. " },
      { type: "reasoning.text", text: "Plan step 2." },
    ]),
    "Plan step 1. Plan step 2.",
  );

  const sse =
    `data: ${JSON.stringify({
      choices: [
        {
          delta: {
            reasoning_details: [
              { type: "reasoning.summary", summary: "Checking tasks..." },
            ],
          },
        },
      ],
    })}\n\n` +
    `data: ${JSON.stringify({
      choices: [{ delta: { content: "Done!" }, finish_reason: "stop" }],
    })}\n\n` +
    `data: [DONE]\n\n`;

  const encoder = new TextEncoder();
  const resp = {
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(sse));
        controller.close();
      },
    }),
  };

  const deltas: Array<{ content: string; reasoning: string }> = [];
  const res = await parseSseStream(resp as unknown as Response, (d) =>
    deltas.push(d),
  );
  assert.strictEqual(deltas.length, 2);
  assert.strictEqual(deltas[0]?.reasoning, "Checking tasks...");
  assert.strictEqual(deltas[1]?.content, "Done!");
  assert.strictEqual(res.choices[0]?.message.reasoning, "Checking tasks...");
});

test("buildGeminiRequestBody enforces mutual exclusion between thinkingBudget and thinkingLevel", () => {
  const body = buildGeminiRequestBody(
    [{ role: "user", content: "Hi" }],
    [],
    {
      reasoningEffort: "high",
      reasoningBudget: 2048,
      googleIncludeThoughts: true,
    },
    { isCompact: false },
  );
  const tc = body.generationConfig?.thinkingConfig;
  assert.deepStrictEqual(tc, {
    includeThoughts: true,
    thinkingBudget: 2048,
  });
  assert.strictEqual(
    (tc as Record<string, unknown> | undefined)?.thinkingLevel,
    undefined,
  );
});

test("callGoogleGemini retries once without thinkingConfig when a non-thinking model returns 400", async () => {
  const seenBodies: Array<{
    generationConfig?: { thinkingConfig?: { includeThoughts?: boolean } };
  }> = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, opts?: RequestInit) => {
    const parsed = JSON.parse(
      typeof opts?.body === "string" ? opts.body : "{}",
    ) as {
      generationConfig?: { thinkingConfig?: { includeThoughts?: boolean } };
    };
    seenBodies.push(parsed);
    if (seenBodies.length === 1) {
      return {
        ok: false,
        status: 400,
        text: async () =>
          JSON.stringify({
            error: {
              message:
                "Thinking is not supported by this model (includeThoughts).",
            },
          }),
      } as unknown as Response;
    }
    return {
      ok: true,
      json: async () => ({
        candidates: [
          {
            finishReason: "STOP",
            content: { parts: [{ text: "Works without thinking!" }] },
          },
        ],
      }),
    } as unknown as Response;
  }) as typeof fetch;

  try {
    const res = await callGoogleGemini({
      payloadMessages: [{ role: "user", content: "Hi" }],
      tools: [],
      config: {
        provider: "google",
        apiKey: "AIza-test",
        model: "gemini-2.0-flash",
        googleIncludeThoughts: true,
      },
      activeAbortController: new AbortController(),
    });
    assert.strictEqual(seenBodies.length, 2);
    assert.ok(seenBodies[0]?.generationConfig?.thinkingConfig?.includeThoughts);
    assert.strictEqual(
      seenBodies[1]?.generationConfig?.thinkingConfig,
      undefined,
    );
    assert.strictEqual(
      res.choices[0]?.message.content,
      "Works without thinking!",
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("convertMessagesToGemini sanitizes leading tool calls, interrupted tool turns, and dangling calls", () => {
  // 1) Leading assistant(tool_calls) + tool + assistant(final) before user
  const leading = convertMessagesToGemini([
    { role: "system", content: "Digest" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "c1",
          type: "function",
          function: { name: "get_tasks", arguments: "{}" },
        },
      ],
    },
    { role: "tool", tool_call_id: "c1", content: "[]" },
    { role: "assistant", content: "Done." },
    { role: "user", content: "Next question" },
  ]);
  assert.strictEqual(leading.contents.length, 1);
  assert.deepStrictEqual(leading.contents[0], {
    role: "user",
    parts: [{ text: "Next question" }],
  });

  // 2) Interrupted turn: tool response followed directly by new user message
  const interrupted = convertMessagesToGemini([
    { role: "user", content: "Add task" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "c2",
          type: "function",
          function: { name: "create_task", arguments: '{"title":"Gift"}' },
        },
      ],
    },
    { role: "tool", tool_call_id: "c2", content: '{"ok":true}' },
    { role: "user", content: "Now check vaccines" },
  ]);
  assert.strictEqual(interrupted.contents.length, 5);
  assert.strictEqual(interrupted.contents[0]?.role, "user");
  assert.strictEqual(interrupted.contents[1]?.role, "model");
  assert.ok(interrupted.contents[1]?.parts[0]?.functionCall);
  assert.strictEqual(interrupted.contents[2]?.role, "user");
  assert.ok(interrupted.contents[2]?.parts[0]?.functionResponse);
  assert.strictEqual(interrupted.contents[2]?.parts.length, 1);
  assert.strictEqual(interrupted.contents[3]?.role, "model");
  assert.strictEqual(interrupted.contents[4]?.role, "user");
  assert.deepStrictEqual(interrupted.contents[4]?.parts, [
    { text: "Now check vaccines" },
  ]);

  // 3) Dangling assistant(tool_calls) with no tool response before next user
  const dangling = convertMessagesToGemini([
    { role: "user", content: "First" },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "c3",
          type: "function",
          function: { name: "get_tasks", arguments: "{}" },
        },
      ],
    },
    { role: "user", content: "Second" },
  ]);
  assert.strictEqual(dangling.contents.length, 1);
  assert.strictEqual(dangling.contents[0]?.role, "user");
  assert.deepStrictEqual(dangling.contents[0]?.parts, [
    { text: "First" },
    { text: "Second" },
  ]);
});

test("convertMessagesToGemini keeps volatile [Live Context] out of systemInstruction to preserve implicit prefix caching", () => {
  const { systemInstruction, contents } = convertMessagesToGemini([
    {
      role: "system",
      content: "Static sys\n\n## Working Memory\nUser prefers short lists.",
    },
    { role: "user", content: "First question" },
    { role: "assistant", content: "First answer" },
    { role: "system", content: "[Live Context: Mon 2026-12-21 ~22:05]\n{}" },
    { role: "user", content: "Second question" },
  ]);

  assert.deepStrictEqual(systemInstruction, {
    parts: [
      { text: "Static sys\n\n## Working Memory\nUser prefers short lists." },
    ],
  });
  assert.strictEqual(contents.length, 3);
  assert.deepStrictEqual(contents[2], {
    role: "user",
    parts: [
      { text: "[Live Context: Mon 2026-12-21 ~22:05]\n{}" },
      { text: "Second question" },
    ],
  });
});
