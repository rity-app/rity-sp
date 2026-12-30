// ==================== NATIVE GOOGLE GEMINI REST ADAPTER ====================
// Calls Google AI Studio's native v1beta REST API directly with fetch() —
// zero external SDKs, full support for thinkingConfig, thought summaries,
// thoughtSignature preservation, tool calling, JSON mode, and grounding.
import { buildGeminiUserParts } from "../attachments.ts";
import { PROVIDERS } from "../config.ts";
import type {
  CatalogModel,
  ChatMessage,
  OpenAiToolDefinition,
  PluginConfig,
  ReasoningMeta,
  ToolCall,
} from "../types.ts";
import { fetchWithRetry, readSseDataLines } from "./http.ts";

const UNSUPPORTED_SCHEMA_KEYS = new Set([
  "$schema",
  "$id",
  "$defs",
  "definitions",
  "additionalProperties",
  "default",
  "title",
]);

interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  inlineData?: { mimeType: string; data: string };
  functionCall?: { name: string; args: Record<string, unknown> };
  functionResponse?: { name: string; response: Record<string, unknown> };
}

export interface GeminiContentEntry {
  role: "user" | "model";
  parts: GeminiPart[];
}

interface GeminiUsageMetadata {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  cachedContentTokenCount?: number;
  totalTokenCount?: number;
}

export interface NormalizedLlmUsage {
  prompt_tokens: number;
  completion_tokens: number;
  reasoning_tokens?: number;
  cached_tokens: number;
  total_tokens: number;
  cost?: number;
  prompt_cache_hit_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
}

export interface NormalizedLlmResponse {
  id: string | null;
  choices: Array<{
    message: ChatMessage;
    finish_reason: string;
  }>;
  usage: NormalizedLlmUsage | null;
}

export function normalizeGoogleBaseUrl(baseUrl?: string | null): string {
  const raw = String(baseUrl || PROVIDERS.google.baseUrl).trim();
  return raw.replace(/\/+$/, "").replace(/\/openai$/i, "");
}

export function sanitizeGeminiSchema(schema: unknown): unknown {
  if (!schema || typeof schema !== "object") return schema;
  if (Array.isArray(schema)) return schema.map(sanitizeGeminiSchema);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema as Record<string, unknown>)) {
    if (UNSUPPORTED_SCHEMA_KEYS.has(k)) continue;
    if (k === "properties" && v && typeof v === "object") {
      const props: Record<string, unknown> = {};
      for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) {
        props[pk] = sanitizeGeminiSchema(pv);
      }
      out.properties = props;
    } else if (k === "items" && v && typeof v === "object") {
      out.items = sanitizeGeminiSchema(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function convertToolsToGemini(
  openAiTools: OpenAiToolDefinition[] | null | undefined,
  config: PluginConfig = {},
): Array<Record<string, unknown>> {
  const tools: Array<Record<string, unknown>> = [];
  if (Array.isArray(openAiTools) && openAiTools.length > 0) {
    const decls = openAiTools
      .filter((t) => t?.function?.name)
      .map((t) => {
        const fn = t.function;
        const decl: Record<string, unknown> = {
          name: fn.name,
          description: fn.description || "",
        };
        if (fn.parameters && typeof fn.parameters === "object") {
          const cleaned = sanitizeGeminiSchema(fn.parameters) as Record<
            string,
            unknown
          >;
          if (
            cleaned.properties &&
            typeof cleaned.properties === "object" &&
            Object.keys(cleaned.properties as Record<string, unknown>).length >
              0
          ) {
            decl.parameters = cleaned;
          }
        }
        return decl;
      });
    if (decls.length > 0) {
      tools.push({ functionDeclarations: decls });
    }
  }
  if (config.googleSearchGrounding) {
    tools.push({ googleSearch: {} });
  }
  return tools;
}

function isFunctionResponseTurn(
  entry: GeminiContentEntry | undefined,
): boolean {
  return Boolean(
    entry &&
    entry.role === "user" &&
    Array.isArray(entry.parts) &&
    entry.parts.some((p) => p?.functionResponse),
  );
}

function isFunctionCallTurn(entry: GeminiContentEntry | undefined): boolean {
  return Boolean(
    entry &&
    entry.role === "model" &&
    Array.isArray(entry.parts) &&
    entry.parts.some((p) => p?.functionCall),
  );
}

export function convertMessagesToGemini(
  payloadMessages: ChatMessage[] | null | undefined,
): {
  contents: GeminiContentEntry[];
  systemInstruction?: { parts: Array<{ text: string }> };
} {
  const systemTexts: string[] = [];
  const rawContents: GeminiContentEntry[] = [];
  const callIdToName = new Map<string, string>();
  let seenConversation = false;

  const appendUserParts = (parts: GeminiPart[]) => {
    const prev = rawContents[rawContents.length - 1];
    if (prev && prev.role === "user" && !isFunctionResponseTurn(prev)) {
      prev.parts.push(...parts);
    } else {
      if (prev && isFunctionResponseTurn(prev)) {
        // Bridge interrupted tool turn before starting a new user turn
        rawContents.push({
          role: "model",
          parts: [{ text: "(Previous turn interrupted.)" }],
        });
      }
      rawContents.push({ role: "user", parts });
    }
  };

  for (const m of payloadMessages || []) {
    if (!m) continue;
    if (m.role === "system") {
      const text = m.content ? String(m.content) : "";
      if (!text) continue;
      if (!seenConversation && !text.startsWith("[Live Context:")) {
        systemTexts.push(text);
      } else {
        seenConversation = true;
        appendUserParts([{ text }]);
      }
      continue;
    }

    if (m.role === "user") {
      seenConversation = true;
      const parts: GeminiPart[] = buildGeminiUserParts(
        m.content,
        m.attachments,
      );
      appendUserParts(parts);
      continue;
    }

    if (m.role === "assistant") {
      seenConversation = true;
      const parts: GeminiPart[] = [];
      if (m.content) {
        const textPart: GeminiPart = { text: String(m.content) };
        if (
          m.thoughtSignature &&
          (!m.tool_calls || m.tool_calls.length === 0)
        ) {
          textPart.thoughtSignature = m.thoughtSignature;
        }
        parts.push(textPart);
      }
      if (Array.isArray(m.tool_calls)) {
        m.tool_calls.forEach((tc, idx) => {
          const fnName = tc?.function?.name || "";
          if (tc.id && fnName) callIdToName.set(tc.id, fnName);
          let args: Record<string, unknown> = {};
          try {
            args =
              typeof tc?.function?.arguments === "string"
                ? (JSON.parse(tc.function.arguments || "{}") as Record<
                    string,
                    unknown
                  >)
                : (tc?.function?.arguments as unknown as Record<
                    string,
                    unknown
                  >) || {};
          } catch {}
          const fcPart: GeminiPart = {
            functionCall: { name: fnName, args },
          };
          const sig =
            tc.thoughtSignature || (idx === 0 ? m.thoughtSignature : null);
          if (sig) fcPart.thoughtSignature = sig;
          parts.push(fcPart);
        });
      }
      if (parts.length > 0) {
        const prev = rawContents[rawContents.length - 1];
        if (prev && prev.role === "model") {
          prev.parts.push(...parts);
        } else {
          rawContents.push({ role: "model", parts });
        }
      }
      continue;
    }

    if (m.role === "tool") {
      seenConversation = true;
      const fnName =
        (m.tool_call_id && callIdToName.get(m.tool_call_id)) ||
        m.name ||
        "tool_result";
      let responseObj: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(m.content || "null");
        responseObj =
          parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : { result: parsed };
      } catch {
        responseObj = { result: m.content ?? "" };
      }
      const part: GeminiPart = {
        functionResponse: {
          name: fnName,
          response: responseObj,
        },
      };
      const prev = rawContents[rawContents.length - 1];
      if (prev && isFunctionResponseTurn(prev)) {
        prev.parts.push(part);
      } else if (prev && isFunctionCallTurn(prev)) {
        rawContents.push({ role: "user", parts: [part] });
      }
      // Otherwise skip orphaned tool response without a preceding functionCall turn
    }
  }

  // Sanitize turn ordering to satisfy Gemini's strict invariants:
  // 1) History must begin with a user text/media turn (never model or functionResponse).
  let firstUserIdx = 0;
  while (firstUserIdx < rawContents.length) {
    const cur = rawContents[firstUserIdx];
    if (cur && (cur.role !== "user" || isFunctionResponseTurn(cur))) {
      firstUserIdx++;
    } else {
      break;
    }
  }
  const trimmed = rawContents.slice(firstUserIdx);

  // 2) Every functionCall turn must be immediately followed by a functionResponse turn
  //    (strip dangling functionCall parts if not), and merge any newly adjacent same-role turns.
  const contents: GeminiContentEntry[] = [];
  for (let i = 0; i < trimmed.length; i++) {
    let entry = trimmed[i];
    if (!entry) continue;
    if (isFunctionCallTurn(entry)) {
      const next = trimmed[i + 1];
      if (!next || !isFunctionResponseTurn(next)) {
        const nonCallParts = entry.parts.filter((p) => !p.functionCall);
        if (nonCallParts.length === 0) continue;
        entry = { role: "model", parts: nonCallParts };
      }
    } else if (isFunctionResponseTurn(entry)) {
      const prev = contents[contents.length - 1];
      if (!prev || !isFunctionCallTurn(prev)) continue;
    }

    const prev = contents[contents.length - 1];
    if (
      prev &&
      prev.role === entry.role &&
      isFunctionResponseTurn(prev) === isFunctionResponseTurn(entry)
    ) {
      prev.parts.push(...entry.parts);
    } else {
      contents.push(entry);
    }
  }

  const out: {
    contents: GeminiContentEntry[];
    systemInstruction?: { parts: Array<{ text: string }> };
  } = { contents };
  if (systemTexts.length > 0) {
    out.systemInstruction = {
      parts: [{ text: systemTexts.join("\n\n") }],
    };
  }
  return out;
}

export interface GeminiRequestBody {
  contents: GeminiContentEntry[];
  systemInstruction?: { parts: Array<{ text: string }> };
  generationConfig?: {
    temperature?: number;
    maxOutputTokens?: number;
    responseMimeType?: string;
    thinkingConfig?: {
      includeThoughts?: boolean;
      thinkingBudget?: number;
      thinkingLevel?: string;
    };
  };
  tools?: Array<Record<string, unknown>>;
}

export function buildGeminiRequestBody(
  payloadMessages: ChatMessage[],
  openAiTools: OpenAiToolDefinition[] | null | undefined,
  config: PluginConfig = {},
  { isCompact = false }: { isCompact?: boolean } = {},
): GeminiRequestBody {
  const { contents, systemInstruction } =
    convertMessagesToGemini(payloadMessages);
  const body: GeminiRequestBody = { contents };
  if (systemInstruction) body.systemInstruction = systemInstruction;

  const generationConfig: NonNullable<GeminiRequestBody["generationConfig"]> =
    {};
  if (
    !isCompact &&
    config.temperature !== undefined &&
    config.temperature !== null &&
    String(config.temperature) !== "" &&
    Number.isFinite(Number(config.temperature))
  ) {
    generationConfig.temperature = Number(config.temperature);
  }
  if (
    !isCompact &&
    config.maxTokens !== undefined &&
    config.maxTokens !== null &&
    String(config.maxTokens) !== "" &&
    Number.isFinite(Number(config.maxTokens)) &&
    Number(config.maxTokens) > 0
  ) {
    generationConfig.maxOutputTokens = Number(config.maxTokens);
  }

  if (isCompact) {
    generationConfig.responseMimeType = "application/json";
  } else {
    const thinkingConfig: NonNullable<
      NonNullable<GeminiRequestBody["generationConfig"]>["thinkingConfig"]
    > = {};
    if (config.googleIncludeThoughts !== false) {
      thinkingConfig.includeThoughts = true;
    }
    const hasBudget =
      config.reasoningBudget !== undefined &&
      config.reasoningBudget !== null &&
      String(config.reasoningBudget) !== "" &&
      Number.isFinite(Number(config.reasoningBudget)) &&
      Number(config.reasoningBudget) >= 0;
    const effort = String(config.reasoningEffort || "").trim();

    // Gemini treats thinkingBudget and thinkingLevel as mutually exclusive.
    // Gemini 2.5 uses thinkingBudget; Gemini 3+/4 use thinkingLevel (and Gemini 4 rejects thinkingBudget).
    const modelId = String(config.model || "").replace(/^models\//, "");
    const isGemini4Plus = /^gemini-(?:[4-9]|[1-9]\d)/i.test(modelId);
    const isGemini3Plus = /^gemini-(?:[3-9]|[1-9]\d)/i.test(modelId);
    if (effort && isGemini3Plus) {
      thinkingConfig.thinkingLevel = effort.toUpperCase();
    } else if (hasBudget && !isGemini4Plus) {
      thinkingConfig.thinkingBudget = Number(config.reasoningBudget);
    } else if (effort) {
      thinkingConfig.thinkingLevel = effort.toUpperCase();
    }
    if (Object.keys(thinkingConfig).length > 0) {
      generationConfig.thinkingConfig = thinkingConfig;
    }
  }

  if (Object.keys(generationConfig).length > 0) {
    body.generationConfig = generationConfig;
  }

  if (!isCompact) {
    const tools = convertToolsToGemini(openAiTools, config);
    if (tools.length > 0) body.tools = tools;
  }

  return body;
}

function mapGeminiUsage(
  usageMetadata: GeminiUsageMetadata | null | undefined,
): NormalizedLlmUsage | null {
  if (!usageMetadata || typeof usageMetadata !== "object") return null;
  const promptTokens = usageMetadata.promptTokenCount || 0;
  const candidatesTokens = usageMetadata.candidatesTokenCount || 0;
  const thoughtsTokens = usageMetadata.thoughtsTokenCount || 0;
  const completionTokens = candidatesTokens + thoughtsTokens;
  const cachedTokens = usageMetadata.cachedContentTokenCount || 0;
  const totalTokens =
    usageMetadata.totalTokenCount || promptTokens + completionTokens;
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    ...(thoughtsTokens ? { reasoning_tokens: thoughtsTokens } : {}),
    cached_tokens: cachedTokens,
    total_tokens: totalTokens,
  };
}

function mapFinishReason(reason: unknown): string {
  if (typeof reason !== "string" || !reason) return "stop";
  const r = reason.toUpperCase();
  if (r === "MAX_TOKENS") return "length";
  if (r === "STOP") return "stop";
  return r.toLowerCase();
}

let geminiToolCallSeq = 0;
function nextGeminiToolCallId(): string {
  return `call_${Date.now()}_${++geminiToolCallSeq}`;
}

interface GeminiRawResponse {
  responseId?: string;
  error?: { message?: string; code?: number; status?: string };
  candidates?: Array<{
    content?: { parts?: GeminiPart[] };
    finishReason?: string;
  }>;
  usageMetadata?: GeminiUsageMetadata;
}

export function normalizeGeminiResponse(
  data: GeminiRawResponse | null | undefined,
): NormalizedLlmResponse {
  const candidate = data?.candidates?.[0];
  const parts = candidate?.content?.parts || [];
  let content = "";
  let reasoning = "";
  const toolCalls: ToolCall[] = [];
  let messageThoughtSignature: string | null = null;

  for (const part of parts) {
    if (!part) continue;
    if (part.thought && part.text) {
      reasoning += part.text;
    } else if (part.text) {
      content += part.text;
      if (part.thoughtSignature)
        messageThoughtSignature = part.thoughtSignature;
    } else if (part.functionCall) {
      const tc: ToolCall = {
        id: nextGeminiToolCallId(),
        type: "function",
        function: {
          name: part.functionCall.name || "",
          arguments: JSON.stringify(part.functionCall.args || {}),
        },
      };
      if (part.thoughtSignature) tc.thoughtSignature = part.thoughtSignature;
      toolCalls.push(tc);
    } else if (part.thoughtSignature) {
      messageThoughtSignature = part.thoughtSignature;
    }
  }

  const message: ChatMessage = { role: "assistant", content: content || null };
  if (toolCalls.length > 0) message.tool_calls = toolCalls;
  if (reasoning) message.reasoning = reasoning;
  if (messageThoughtSignature) {
    message.thoughtSignature = messageThoughtSignature;
  }

  return {
    id: data?.responseId || null,
    choices: [
      {
        message,
        finish_reason: mapFinishReason(candidate?.finishReason),
      },
    ],
    usage: mapGeminiUsage(data?.usageMetadata),
  };
}

export async function parseGeminiSseStream(
  resp: Response,
  onTokenDelta?:
    | ((delta: { content: string; reasoning: string }) => void)
    | null,
): Promise<NormalizedLlmResponse> {
  let responseId: string | null = null;
  let content = "";
  let reasoning = "";
  const toolCalls: ToolCall[] = [];
  let messageThoughtSignature: string | null = null;
  let finishReason: string | null = null;
  let usageMetadata: GeminiUsageMetadata | null = null;

  await readSseDataLines(resp, (dataStr) => {
    let chunk: GeminiRawResponse | null = null;
    try {
      chunk = JSON.parse(dataStr) as GeminiRawResponse;
    } catch {
      return;
    }
    if (chunk.error) {
      throw new Error(
        chunk.error.message ||
          `Stream error (${chunk.error.code || chunk.error.status || "unknown"})`,
      );
    }
    if (chunk.responseId && !responseId) responseId = chunk.responseId;
    if (chunk.usageMetadata) usageMetadata = chunk.usageMetadata;

    const candidate = chunk.candidates?.[0];
    if (!candidate) return;
    if (candidate.finishReason) finishReason = candidate.finishReason;

    const parts = candidate.content?.parts || [];
    let changed = false;
    for (const part of parts) {
      if (!part) continue;
      if (part.thought && part.text) {
        reasoning += part.text;
        changed = true;
      } else if (part.text) {
        content += part.text;
        changed = true;
        if (part.thoughtSignature) {
          messageThoughtSignature = part.thoughtSignature;
        }
      } else if (part.functionCall) {
        const tc: ToolCall = {
          id: nextGeminiToolCallId(),
          type: "function",
          function: {
            name: part.functionCall.name || "",
            arguments: JSON.stringify(part.functionCall.args || {}),
          },
        };
        if (part.thoughtSignature) {
          tc.thoughtSignature = part.thoughtSignature;
        }
        toolCalls.push(tc);
      } else if (part.thoughtSignature) {
        messageThoughtSignature = part.thoughtSignature;
      }
    }

    if (changed && onTokenDelta) {
      onTokenDelta({ content, reasoning });
    }
  });

  const message: ChatMessage = { role: "assistant", content: content || null };
  if (toolCalls.length > 0) message.tool_calls = toolCalls;
  if (reasoning) message.reasoning = reasoning;
  if (messageThoughtSignature) {
    message.thoughtSignature = messageThoughtSignature;
  }

  return {
    id: responseId,
    choices: [
      {
        message,
        finish_reason: mapFinishReason(finishReason),
      },
    ],
    usage: mapGeminiUsage(usageMetadata),
  };
}

interface RawGoogleModel {
  name?: string;
  displayName?: string;
  inputTokenLimit?: unknown;
  outputTokenLimit?: unknown;
  thinking?: boolean;
  supportedGenerationMethods?: string[];
}

function inferGoogleReasoningMeta(
  id: string,
  thinking?: boolean,
): ReasoningMeta | null {
  if (!thinking) return null;
  if (/^gemini-2\.5/i.test(id)) {
    return { supportsThinking: true, supportsMaxTokens: true };
  }
  if (/^gemini-(?:[4-9]|[1-9]\d)/i.test(id)) {
    return {
      supportsThinking: true,
      supportedEfforts: ["low", "medium", "high", "xhigh"],
    };
  }
  if (/^gemini-3\.[5-9]/i.test(id)) {
    return {
      supportsThinking: true,
      supportedEfforts: ["low", "medium", "high"],
    };
  }
  return {
    supportsThinking: true,
    supportedEfforts: ["minimal", "low", "medium", "high"],
  };
}

export async function fetchGoogleModels(
  baseUrl?: string | null,
  apiKey?: string | null,
  fetchImpl: typeof fetch = fetch,
): Promise<CatalogModel[]> {
  const base = normalizeGoogleBaseUrl(baseUrl);
  const headers: Record<string, string> = apiKey
    ? { "x-goog-api-key": apiKey }
    : {};
  const resp = await fetchImpl(`${base}/models?pageSize=1000`, {
    headers,
    signal: AbortSignal.timeout(8000),
  });
  if (!resp.ok) throw new Error(`API ${resp.status}`);
  const data = (await resp.json()) as { models?: RawGoogleModel[] };
  const rawList = Array.isArray(data?.models) ? data.models : [];
  const models: CatalogModel[] = rawList
    .filter(
      (m) =>
        m?.name &&
        Array.isArray(m.supportedGenerationMethods) &&
        m.supportedGenerationMethods.includes("generateContent"),
    )
    .map((m) => {
      const id = String(m.name).replace(/^models\//, "");
      return {
        id,
        name: m.displayName || id,
        contextLength: Number.isFinite(Number(m.inputTokenLimit))
          ? Number(m.inputTokenLimit)
          : null,
        maxOutput: Number.isFinite(Number(m.outputTokenLimit))
          ? Number(m.outputTokenLimit)
          : null,
        modality: null,
        pricing: null,
        reasoning: inferGoogleReasoningMeta(id, m.thinking),
      };
    });
  if (models.length === 0) throw new Error("no models");
  return models;
}

export interface CallGoogleGeminiParams {
  payloadMessages: ChatMessage[];
  tools: OpenAiToolDefinition[] | null | undefined;
  config: PluginConfig;
  activeAbortController?: AbortController | null;
  onTokenDelta?:
    | ((delta: { content: string; reasoning: string }) => void)
    | null;
  isCompact?: boolean;
  fetchImpl?: typeof fetch;
}

export async function callGoogleGemini({
  payloadMessages,
  tools,
  config,
  activeAbortController,
  onTokenDelta = null,
  isCompact = false,
  fetchImpl = fetch,
}: CallGoogleGeminiParams): Promise<NormalizedLlmResponse> {
  const base = normalizeGoogleBaseUrl(config.baseUrl);
  const model = String(config.model || "").replace(/^models\//, "");
  if (!model) {
    throw new Error("No model selected. Choose a model in Settings.");
  }

  const body = buildGeminiRequestBody(payloadMessages, tools, config, {
    isCompact,
  });
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "x-goog-api-key": config.apiKey || "",
  };

  const hasExplicitThinking = Boolean(
    String(config.reasoningEffort || "").trim() ||
    (config.reasoningBudget !== undefined &&
      config.reasoningBudget !== null &&
      String(config.reasoningBudget) !== ""),
  );
  let retriedWithoutThinking = false;
  const shouldRetryWithoutThinking = (status: number, errMsg: string) =>
    status === 400 &&
    !retriedWithoutThinking &&
    !hasExplicitThinking &&
    Boolean(body.generationConfig?.thinkingConfig) &&
    /thinking|includethoughts/i.test(String(errMsg || ""));

  const stripThinkingConfig = () => {
    if (body.generationConfig) {
      delete body.generationConfig.thinkingConfig;
      if (Object.keys(body.generationConfig).length === 0) {
        delete body.generationConfig;
      }
    }
    retriedWithoutThinking = true;
  };

  const useStream = Boolean(onTokenDelta && !isCompact);
  const url = useStream
    ? `${base}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`
    : `${base}/models/${encodeURIComponent(model)}:generateContent`;

  const resp = await fetchWithRetry(
    url,
    () => ({
      method: "POST",
      headers,
      body: JSON.stringify(body),
    }),
    {
      signal: activeAbortController?.signal ?? null,
      fetchImpl,
      logSource: useStream ? "api:google:stream" : "api:google",
      onNonOk: (r, errMsg) => {
        if (shouldRetryWithoutThinking(r.status, errMsg)) {
          stripThinkingConfig();
          return "retry-now";
        }
        return undefined;
      },
    },
  );

  if (useStream) {
    return await parseGeminiSseStream(resp, onTokenDelta);
  }
  const data = (await resp.json()) as GeminiRawResponse;
  return normalizeGeminiResponse(data);
}
