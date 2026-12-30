// ==================== STREAMING & NON-STREAMING LLM API ====================
import { buildOpenAiUserContent } from "./attachments.ts";
import {
  calculateCost,
  DEFAULT_BASE_URL,
  getDynamicContextBlock,
  getStaticSystemPrompt,
  inferProvider,
} from "./config.ts";
import {
  callGoogleGemini,
  type NormalizedLlmResponse,
  type NormalizedLlmUsage,
} from "./providers/google.ts";
import { fetchWithRetry, readSseDataLines } from "./providers/http.ts";
import {
  applyProviderRequestOptions,
  buildOpenAiHeaders,
} from "./providers/index.ts";
import { getActiveTools } from "./tools.ts";
import type {
  AgentMode,
  ChatMessage,
  PluginConfig,
  TokenStats,
  ToolCall,
} from "./types.ts";

interface CallUsageSummary {
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  totalTokens: number;
  cost: number | null;
}

export interface LlmResponseWithUsage extends NormalizedLlmResponse {
  _callUsage?: CallUsageSummary;
}

export function extractTextFromReasoningDetails(details: unknown): string {
  if (!Array.isArray(details) || details.length === 0) return "";
  let out = "";
  for (const rd of details) {
    if (!rd || typeof rd !== "object") continue;
    const rec = rd as Record<string, unknown>;
    if (typeof rec.text === "string" && rec.text) {
      out += rec.text;
    } else if (typeof rec.summary === "string" && rec.summary) {
      out += rec.summary;
    }
  }
  return out;
}

function mergeReasoningDetailDelta(
  list: Array<Record<string, unknown>>,
  rd: Record<string, unknown>,
): void {
  if (!rd || typeof rd !== "object") return;
  const idx = rd.index;
  const id = rd.id;
  const type = rd.type;
  const match = list.find(
    (item) => item.index === idx && item.id === id && item.type === type,
  );
  if (!match) {
    list.push({ ...rd });
    return;
  }
  for (const [k, v] of Object.entries(rd)) {
    if (v === undefined) continue;
    if (
      (k === "text" || k === "summary" || k === "data") &&
      typeof v === "string"
    ) {
      match[k] = typeof match[k] === "string" ? match[k] + v : v;
    } else if (k !== "index" && k !== "id" && k !== "type") {
      match[k] = v;
    }
  }
}

interface OpenAiSseChunk {
  id?: string;
  error?: { message?: string; code?: number | string };
  usage?: NormalizedLlmUsage;
  choices?: Array<{
    finish_reason?: string;
    delta?: {
      content?: string;
      reasoning_content?: string;
      reasoning?: string;
      reasoning_details?: Array<Record<string, unknown>>;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
  }>;
}

export async function parseSseStream(
  resp: Response,
  onTokenDelta?:
    | ((delta: { content: string; reasoning: string }) => void)
    | null,
): Promise<LlmResponseWithUsage> {
  let generationId: string | null = null;
  let content = "";
  let reasoningFromField = "";
  let reasoningFromDetails = "";
  const reasoningDetails: Array<Record<string, unknown>> = [];
  const toolCallsMap = new Map<number, ToolCall>();
  let finishReason: string | null = null;
  let usage: NormalizedLlmUsage | null = null;

  await readSseDataLines(resp, (dataStr) => {
    let chunk: OpenAiSseChunk | null = null;
    try {
      chunk = JSON.parse(dataStr) as OpenAiSseChunk;
    } catch {
      return;
    }
    if (chunk.error) {
      throw new Error(
        chunk.error.message ||
          `Stream error (${chunk.error.code ?? "unknown"})`,
      );
    }
    if (chunk.id && !generationId) generationId = chunk.id;
    if (chunk.usage) usage = chunk.usage;

    const choice = chunk.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;

    const delta = choice.delta || {};
    let deltaChanged = false;
    if (delta.content) {
      content += delta.content;
      deltaChanged = true;
    }
    if (delta.reasoning_content || delta.reasoning) {
      reasoningFromField += delta.reasoning_content || delta.reasoning || "";
      deltaChanged = true;
    }
    if (Array.isArray(delta.reasoning_details)) {
      for (const rd of delta.reasoning_details) {
        mergeReasoningDetailDelta(reasoningDetails, rd);
      }
      const detailText = extractTextFromReasoningDetails(
        delta.reasoning_details,
      );
      if (detailText) {
        reasoningFromDetails += detailText;
        deltaChanged = true;
      }
    }
    if (deltaChanged && onTokenDelta) {
      onTokenDelta({
        content,
        reasoning: reasoningFromField || reasoningFromDetails,
      });
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = tc.index !== undefined ? tc.index : 0;
        let entry = toolCallsMap.get(idx);
        if (!entry) {
          entry = {
            id: tc.id || `call_${idx}`,
            type: "function",
            function: { name: "", arguments: "" },
          };
          toolCallsMap.set(idx, entry);
        }
        if (tc.id) entry.id = tc.id;
        if (tc.function) {
          if (tc.function.name) entry.function.name += tc.function.name;
          if (tc.function.arguments)
            entry.function.arguments += tc.function.arguments;
        }
      }
    }
  });

  const toolCalls = Array.from(toolCallsMap.values());
  const message: ChatMessage = { role: "assistant", content: content || null };
  const effectiveReasoning = reasoningFromField || reasoningFromDetails;
  if (toolCalls.length > 0) message.tool_calls = toolCalls;
  if (effectiveReasoning) message.reasoning = effectiveReasoning;
  if (reasoningDetails.length > 0) message.reasoning_details = reasoningDetails;

  return {
    id: generationId,
    choices: [{ message, finish_reason: finishReason || "stop" }],
    usage,
  };
}

// Apply provider-reported usage to the session meter and return per-call summary.
function recordUsage(
  tokenStats: TokenStats | null | undefined,
  usage: NormalizedLlmUsage,
  config: PluginConfig,
): CallUsageSummary {
  const promptTokens = usage.prompt_tokens || 0;
  const completionTokens = usage.completion_tokens || 0;
  const reasoningTokens =
    usage.reasoning_tokens ||
    usage.completion_tokens_details?.reasoning_tokens ||
    0;
  const cachedTokens =
    usage.prompt_tokens_details?.cached_tokens ||
    usage.prompt_cache_hit_tokens ||
    usage.cached_tokens ||
    0;
  const totalTokens = usage.total_tokens || promptTokens + completionTokens;

  if (tokenStats) {
    tokenStats.promptTokens = promptTokens || tokenStats.promptTokens;
    tokenStats.completionTokens =
      completionTokens || tokenStats.completionTokens;
    tokenStats.cachedTokens = cachedTokens;
    tokenStats.totalTokens = totalTokens;
  }

  const providerCost =
    typeof usage.cost === "number" &&
    Number.isFinite(usage.cost) &&
    usage.cost >= 0
      ? usage.cost
      : null;

  const turnCost =
    providerCost !== null
      ? providerCost
      : calculateCost(
          promptTokens,
          completionTokens,
          config.model || "",
          cachedTokens,
          config.modelPricing || null,
        );

  if (tokenStats) {
    if (turnCost !== null) {
      tokenStats.lastTurnCost = turnCost;
      tokenStats.sessionCost = (tokenStats.sessionCost || 0) + turnCost;
    } else {
      tokenStats.lastTurnCost = null;
    }
  }

  return {
    promptTokens,
    completionTokens,
    reasoningTokens,
    cachedTokens,
    totalTokens,
    cost: turnCost,
  };
}

export interface CallOpenAIParams {
  msgs: ChatMessage[];
  ctx: unknown;
  workingMemory?: string;
  config: PluginConfig;
  currentMode: AgentMode;
  activeAbortController?: AbortController | null | undefined;
  tokenStats?: TokenStats | null;
  onTokenDelta?:
    | ((delta: { content: string; reasoning: string }) => void)
    | null;
  sessionId?: string | null;
  fetchImpl?: typeof fetch;
  contextPlacement?: "before-last-user" | "append-to-user" | "system-tail";
}

export async function callOpenAI({
  msgs,
  ctx,
  workingMemory = "",
  config,
  currentMode,
  activeAbortController,
  tokenStats,
  onTokenDelta = null,
  sessionId = null,
  fetchImpl = fetch,
  contextPlacement = "before-last-user",
}: CallOpenAIParams): Promise<LlmResponseWithUsage> {
  if (!config?.model) {
    throw new Error("No model selected. Choose a model in Settings.");
  }

  const provider = inferProvider(config);
  const staticSys = getStaticSystemPrompt(config, currentMode, workingMemory);
  const dynamicCtx = getDynamicContextBlock(ctx);

  // Dynamic context must be placed BEFORE the current turn's user message.
  // It must NEVER be placed between an assistant tool_call and its tool response.
  const msgsWithCtx = msgs.slice();
  let turnUserIdx = -1;
  for (let i = msgsWithCtx.length - 1; i >= 0; i--) {
    if (msgsWithCtx[i]?.role === "user") {
      turnUserIdx = i;
      break;
    }
  }

  const targetUser = turnUserIdx !== -1 ? msgsWithCtx[turnUserIdx] : undefined;
  if (contextPlacement === "append-to-user" && targetUser) {
    const existingContent =
      typeof targetUser.content === "string" ? targetUser.content : "";
    msgsWithCtx[turnUserIdx] = {
      ...targetUser,
      content: existingContent
        ? `${dynamicCtx}\n\n${existingContent}`
        : dynamicCtx,
    };
  } else if (contextPlacement !== "system-tail") {
    const ctxMessage: ChatMessage = {
      role: "system",
      content: dynamicCtx,
    };

    if (turnUserIdx !== -1) {
      msgsWithCtx.splice(turnUserIdx, 0, ctxMessage);
    } else {
      msgsWithCtx.push(ctxMessage);
    }
  }

  const leadingSystemContent =
    contextPlacement === "system-tail"
      ? `${staticSys}\n\n${dynamicCtx}`
      : staticSys;

  const payloadMessages: ChatMessage[] = [
    { role: "system", content: leadingSystemContent },
    ...msgsWithCtx,
  ];

  const tools = getActiveTools(currentMode, {
    askAutoApproveQuickWrites: Boolean(config?.askAutoApproveQuickWrites),
  });

  if (provider === "google") {
    const result: LlmResponseWithUsage = await callGoogleGemini({
      payloadMessages,
      tools,
      config,
      activeAbortController: activeAbortController ?? null,
      onTokenDelta,
      isCompact: false,
      fetchImpl,
    });
    if (result.usage) {
      result._callUsage = recordUsage(tokenStats, result.usage, config);
    }
    return result;
  }

  const openAiMessages = payloadMessages.map((m) => {
    if (
      m?.role !== "user" ||
      !Array.isArray(m.attachments) ||
      m.attachments.length === 0
    ) {
      return m;
    }
    const { attachments, ...rest } = m;
    return {
      ...rest,
      content: buildOpenAiUserContent(m.content, attachments),
    };
  });

  const baseUrl = (config.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
  const body: Record<string, unknown> = {
    model: config.model,
    messages: openAiMessages,
  };
  if (provider === "openrouter") {
    // Top-level automatic prompt caching breakpoint (OpenRouter handles Anthropic/OpenAI/Google).
    body.cache_control = { type: "ephemeral" };
  }
  if (tools.length > 0) body.tools = tools;
  if (
    config.temperature !== undefined &&
    config.temperature !== null &&
    String(config.temperature) !== "" &&
    Number.isFinite(Number(config.temperature))
  ) {
    body.temperature = Number(config.temperature);
  }
  if (
    config.maxTokens !== undefined &&
    config.maxTokens !== null &&
    String(config.maxTokens) !== "" &&
    Number.isFinite(Number(config.maxTokens)) &&
    Number(config.maxTokens) > 0
  ) {
    body.max_tokens = Number(config.maxTokens);
  }

  applyProviderRequestOptions(body, config, {
    provider,
    isCompact: false,
    sessionId,
  });
  const headers = buildOpenAiHeaders(provider, config, sessionId);

  let useStreamOptions = provider !== "openrouter";

  const parseJsonResponse = async (
    resp: Response,
  ): Promise<LlmResponseWithUsage> => {
    const data = (await resp.json()) as LlmResponseWithUsage;
    const msg = data?.choices?.[0]?.message as
      | (ChatMessage & { reasoning_content?: string })
      | undefined;
    if (
      msg &&
      !msg.reasoning &&
      !msg.reasoning_content &&
      Array.isArray(msg.reasoning_details)
    ) {
      const extracted = extractTextFromReasoningDetails(msg.reasoning_details);
      if (extracted) msg.reasoning = extracted;
    }
    if (data.usage) {
      data._callUsage = recordUsage(tokenStats, data.usage, config);
    }
    return data;
  };

  if (onTokenDelta) {
    const streamResp = await fetchWithRetry(
      `${baseUrl}/chat/completions`,
      () => {
        const streamBody: Record<string, unknown> = { ...body, stream: true };
        if (useStreamOptions) {
          streamBody.stream_options = { include_usage: true };
        }
        return {
          method: "POST",
          headers,
          body: JSON.stringify(streamBody),
        };
      },
      {
        signal: activeAbortController?.signal ?? null,
        fetchImpl,
        logSource: `api:${provider}:stream`,
        onNonOk: (r) => {
          if (useStreamOptions && (r.status === 400 || r.status === 422)) {
            useStreamOptions = false;
            return "retry-now";
          }
          return undefined;
        },
      },
    );

    const contentType = streamResp.headers?.get?.("content-type") || "";
    if (contentType.includes("text/event-stream")) {
      const parsed = await parseSseStream(streamResp, onTokenDelta);
      if (parsed.usage) {
        parsed._callUsage = recordUsage(tokenStats, parsed.usage, config);
      }
      return parsed;
    }
    // Proxy returned 200 OK JSON despite stream: true — parse directly
    // instead of issuing a duplicate non-streaming request.
    return await parseJsonResponse(streamResp);
  }

  const resp = await fetchWithRetry(
    `${baseUrl}/chat/completions`,
    {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    },
    {
      signal: activeAbortController?.signal ?? null,
      fetchImpl,
      logSource: `api:${provider}`,
    },
  );
  return await parseJsonResponse(resp);
}

export interface CallCompactLlmParams {
  summaryPrompt: ChatMessage[];
  config: PluginConfig;
  activeAbortController?: AbortController | null | undefined;
  tokenStats?: TokenStats | null;
  sessionId?: string | null;
  fetchImpl?: typeof fetch;
}

// Unified /compact LLM request path so OpenRouter privacy/ZDR + response-healing
// and Native Google AI Studio work identically to chat turns.
export async function callCompactLlm({
  summaryPrompt,
  config,
  activeAbortController,
  tokenStats,
  sessionId = null,
  fetchImpl = fetch,
}: CallCompactLlmParams): Promise<LlmResponseWithUsage> {
  if (!config?.model) {
    throw new Error("No model selected. Choose a model in Settings.");
  }

  const provider = inferProvider(config);

  if (provider === "google") {
    const result: LlmResponseWithUsage = await callGoogleGemini({
      payloadMessages: summaryPrompt,
      tools: [],
      config,
      activeAbortController: activeAbortController ?? null,
      onTokenDelta: null,
      isCompact: true,
      fetchImpl,
    });
    if (result.usage) {
      result._callUsage = recordUsage(tokenStats, result.usage, config);
    }
    return result;
  }

  const baseUrl = (config.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
  const body: Record<string, unknown> = {
    model: config.model,
    messages: summaryPrompt,
    response_format: { type: "json_object" },
  };
  applyProviderRequestOptions(body, config, {
    provider,
    isCompact: true,
    sessionId,
  });
  const headers = buildOpenAiHeaders(provider, config, sessionId);

  const resp = await fetchWithRetry(
    `${baseUrl}/chat/completions`,
    {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    },
    {
      signal: activeAbortController?.signal ?? null,
      fetchImpl,
      logSource: `api:${provider}:compact`,
    },
  );

  const data = (await resp.json()) as LlmResponseWithUsage;
  if (data?.usage) {
    data._callUsage = recordUsage(tokenStats, data.usage, config);
  }
  return data;
}
