import { DEFAULT_BASE_URL, inferProvider } from "./config.ts";
import type {
  ActiveWorkContextSummary,
  AgentMode,
  ChatMessage,
  McpServerStatus,
  PluginConfig,
  TokenStats,
} from "./types.ts";
import { VERSION } from "./version.ts";

interface DiagnosticErrorEntry {
  ts: string;
  source: string;
  message: string;
}

const recentDiagnosticErrors: DiagnosticErrorEntry[] = [];

export function recordDiagnosticError(source: string, message: unknown): void {
  const rawMsg =
    message instanceof Error
      ? message.message
      : typeof message === "string"
        ? message
        : typeof message === "number" || typeof message === "boolean"
          ? String(message)
          : "";
  const safe = (rawMsg || "Unknown error")
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/\b(sk-[a-zA-Z0-9_-]{8,}|AIza[0-9A-Za-z_-]{10,})\b/g, "[REDACTED]")
    .slice(0, 240);
  recentDiagnosticErrors.push({
    ts: new Date().toISOString(),
    source,
    message: safe,
  });
  if (recentDiagnosticErrors.length > 10) {
    recentDiagnosticErrors.shift();
  }
}

export function clearDiagnosticErrors(): void {
  recentDiagnosticErrors.length = 0;
}

function sanitizeBaseUrlForDiagnostics(
  rawUrl: string | null | undefined,
): string {
  try {
    const u = new URL(rawUrl || DEFAULT_BASE_URL);
    return `${u.origin}${u.pathname}`;
  } catch {
    return String(rawUrl || DEFAULT_BASE_URL).split("?")[0] ?? "";
  }
}

export interface DiagnosticDumpParams {
  config?: PluginConfig | null;
  messages?: ChatMessage[];
  currentMode?: AgentMode;
  tokenStats?: TokenStats | null;
  modelCatalogLoadState?: string;
  modelCatalogCount?: number;
  cachedActiveWorkContext?: ActiveWorkContextSummary | null;
  conversationCount?: number;
  workingMemoryLength?: number;
  activeTasksSampleCount?: number;
  totalActiveTaskCount?: number;
  hostAvailable?: boolean;
  mcpStatus?: McpServerStatus[];
  hostCfg?: {
    appVersion?: string | null;
    platform?: string | null;
    theme?: string | null;
  } | null;
  userAgent?: string;
}

export function generateDiagnosticDump({
  config,
  messages = [],
  currentMode = "build",
  tokenStats = null,
  modelCatalogLoadState = "idle",
  modelCatalogCount = 0,
  cachedActiveWorkContext = null,
  conversationCount = 0,
  workingMemoryLength = 0,
  activeTasksSampleCount = 0,
  totalActiveTaskCount = 0,
  hostAvailable = false,
  mcpStatus = [],
  hostCfg = null,
  userAgent = "",
}: DiagnosticDumpParams) {
  const provider = inferProvider(config);
  const recentTurnMetrics = (messages || [])
    .filter((m) => m && m.role === "assistant" && (m.meta || m.steps))
    .slice(-10)
    .map((m) => {
      const meta = m.meta;
      const promptTok = meta?.promptTokens || 0;
      const cachedTok = meta?.cachedTokens || 0;
      const toolSteps = Array.isArray(m.steps)
        ? m.steps.filter((s) => s && s.type === "tool")
        : [];
      return {
        model: meta?.model || config?.model || "",
        promptTokens: promptTok,
        cachedTokens: cachedTok,
        cacheHitRate:
          promptTok > 0 ? +(cachedTok / promptTok).toFixed(3) : null,
        completionTokens: meta?.completionTokens || 0,
        reasoningTokens: meta?.reasoningTokens || 0,
        thinkingMs: meta?.thinkingMs || 0,
        toolCalls: toolSteps.map(
          (s) => `${s.ok === false ? "✗" : "✓"} ${s.name}`,
        ),
      };
    });

  let totalRecentPrompt = 0;
  let totalRecentCached = 0;
  for (const m of recentTurnMetrics) {
    totalRecentPrompt += m.promptTokens;
    totalRecentCached += m.cachedTokens;
  }
  const recentCacheHitRate =
    totalRecentPrompt > 0
      ? +(totalRecentCached / totalRecentPrompt).toFixed(3)
      : null;

  return {
    timestamp: new Date().toISOString(),
    pluginVersion: VERSION,
    hostEnv: hostCfg
      ? {
          appVersion: hostCfg.appVersion || null,
          platform: hostCfg.platform || null,
          theme: hostCfg.theme || null,
        }
      : null,
    userAgent,
    mode: currentMode,
    provider,
    model: config?.model || "",
    baseUrl: sanitizeBaseUrlForDiagnostics(config?.baseUrl),
    settings: {
      reasoningEffort: config?.reasoningEffort || "",
      reasoningBudget: config?.reasoningBudget ?? null,
      reasoningExclude: Boolean(config?.reasoningExclude),
      temperature: config?.temperature ?? null,
      maxTokens: config?.maxTokens ?? null,
      trimPriorHistory: config?.trimPriorHistory !== false,
      showThoughts: config?.showThoughts !== false,
      showToolCalls: config?.showToolCalls !== false,
      googleIncludeThoughts: config?.googleIncludeThoughts !== false,
      googleSearchGrounding: Boolean(config?.googleSearchGrounding),
      orZdr: Boolean(config?.orZdr),
      orDataCollection: config?.orDataCollection || "",
      orSort: config?.orSort || "",
      orWebSearch: Boolean(config?.orWebSearch),
      orContextCompression: Boolean(config?.orContextCompression),
    },
    tokenStats,
    catalogAndContext: {
      modelCatalogLoadState,
      modelCatalogCount,
      activeWorkContext: cachedActiveWorkContext
        ? {
            type: cachedActiveWorkContext.type,
            taskCount: cachedActiveWorkContext.taskCount || 0,
          }
        : null,
      conversationCount,
      activeMessagesCount: messages.length,
      workingMemoryLength,
      activeTasksSampleCount,
      totalActiveTaskCount,
      hostAvailable,
      mcpStatus,
    },
    recentCacheHitRate,
    recentTurnMetrics,
    recentErrors: recentDiagnosticErrors.slice(),
  };
}
