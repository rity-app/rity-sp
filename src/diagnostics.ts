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

export type LogLevel = "debug" | "info" | "warn" | "error";

export type LogOrigin = "iframe" | "host";

export interface DiagnosticLogEntry {
  id: number;
  ts: string;
  level: LogLevel;
  origin: LogOrigin;
  source: string;
  message: string;
  data?: Record<string, unknown>;
}

export interface SecretFingerprint {
  present: boolean;
  length: number;
  prefix: string | null;
  last4: string | null;
  fp: string | null;
  hasEdgeWhitespace: boolean;
  source?: string;
}

interface DiagnosticCapabilities {
  hasRawPluginApi: boolean;
  hasGetSecret: boolean;
  hasSetSecret: boolean;
  hasDeleteSecret: boolean;
  hasListSyncedDataKeys: boolean;
  hasDownloadFile: boolean;
  hasHttpFetch: boolean;
}

type SecretsMode = "native" | "bridge" | "localStorage-fallback" | "embed";

interface BridgeDiagnosticState {
  handshake: "ok" | "timeout" | "standalone";
  handshakeMs: number | null;
  lastPersistedSyncAt: string | null;
}

export interface DiagnosticLogSummary {
  total: number;
  errorCount: number;
  byLevel: Record<LogLevel, number>;
  byOrigin: Record<LogOrigin, number>;
}

const MAX_LOG_ENTRIES = 200;
const MAX_ERROR_ENTRIES = 15;
const MAX_MSG_LEN = 320;
const MAX_DATA_DEPTH = 4;
const MAX_DATA_KEYS = 30;
const MAX_DATA_ARRAY = 20;

const SENSITIVE_KEY_RE =
  /^(api[-_]?key|api[-_]?token|authorization|proxy[-_]?authorization|bearer|token|access[-_]?token|refresh[-_]?token|id[-_]?token|auth[-_]?token|mcp[-_]?token|secret|client[-_]?secret|private[-_]?key|password|cookie|set[-_]?cookie|x[-_]?api[-_]?key|x[-_]?goog[-_]?api[-_]?key|mcpauthtokens|headers)$/i;

let currentOrigin: LogOrigin = "iframe";
let nextLogId = 1;
let nextTurnSeq = 1;
let logSink: ((entry: DiagnosticLogEntry) => void) | null = null;
let globalCaptureCleanup: (() => void) | null = null;
let lastHostKeyInfo: SecretFingerprint | null = null;
const lastBridgeState: BridgeDiagnosticState = {
  handshake: "standalone",
  handshakeMs: null,
  lastPersistedSyncAt: null,
};

const logBuffer: DiagnosticLogEntry[] = [];
const errorBuffer: DiagnosticLogEntry[] = [];
const ingestedHostKeys = new Set<string>();
const lastSigByScope = new Map<string, string>();

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function classifySecretPrefix(trimmed: string): string | null {
  if (!trimmed) return null;
  if (trimmed.startsWith("sk-or-v1-")) return "sk-or-v1-";
  if (trimmed.startsWith("sk-or-")) return "sk-or-";
  if (trimmed.startsWith("sk-")) return "sk-";
  if (trimmed.startsWith("AIza")) return "AIza";
  return "other";
}

export function fingerprintSecret(
  raw: string | null | undefined,
  source?: string,
): SecretFingerprint {
  const str = typeof raw === "string" ? raw : "";
  const trimmed = str.trim();
  if (!trimmed) {
    return {
      present: false,
      length: str.length,
      prefix: null,
      last4: null,
      fp: null,
      hasEdgeWhitespace: str.length > 0,
      ...(source ? { source } : {}),
    };
  }
  return {
    present: true,
    length: str.length,
    prefix: classifySecretPrefix(trimmed),
    last4: trimmed.length >= 12 ? trimmed.slice(-4) : null,
    fp: fnv1aHex(trimmed),
    hasEdgeWhitespace: str !== trimmed,
    ...(source ? { source } : {}),
  };
}

export function redactSensitiveText(
  input: unknown,
  maxLen = MAX_MSG_LEN,
): string {
  const rawMsg =
    input instanceof Error
      ? input.message
      : typeof input === "string"
        ? input
        : typeof input === "number" || typeof input === "boolean"
          ? String(input)
          : input &&
              typeof input === "object" &&
              "message" in input &&
              typeof (input as { message?: unknown }).message === "string"
            ? (input as { message: string }).message
            : "";
  const redacted = (rawMsg || "")
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(
      /(x-goog-api-key|x-api-key|api-key|proxy-authorization|authorization)(["']?\s*[:=]\s*["']?)[^\s"',}]+/gi,
      "$1$2[REDACTED]",
    )
    .replace(
      /\b(sk-or-v1-[a-zA-Z0-9_-]{8,}|sk-or-[a-zA-Z0-9_-]{8,}|sk-[a-zA-Z0-9_-]{8,}|AIza[0-9A-Za-z_-]{10,}|gsk_[a-zA-Z0-9_-]{10,}|xai-[a-zA-Z0-9_-]{10,}|nvapi-[a-zA-Z0-9_-]{10,})\b/g,
      "[REDACTED]",
    )
    .replace(
      /([?&](?:key|token|access[_-]?token|api[_-]?key|apikey|auth|secret|x-goog-api-key)=)[^&\s]+/gi,
      "$1[REDACTED]",
    );
  return redacted.length > maxLen ? `${redacted.slice(0, maxLen)}…` : redacted;
}

export function sanitizeUrlForDiagnostics(
  rawUrl: string | null | undefined,
  fallback = DEFAULT_BASE_URL,
): string {
  const candidate = String(rawUrl || fallback);
  try {
    const u = new URL(candidate);
    return `${u.origin}${u.pathname}`;
  } catch {
    return candidate.split("?")[0] ?? "";
  }
}

function isSafeFingerprintObject(val: unknown): val is SecretFingerprint {
  if (!val || typeof val !== "object" || Array.isArray(val)) return false;
  const rec = val as Record<string, unknown>;
  return (
    typeof rec.present === "boolean" &&
    typeof rec.length === "number" &&
    "fp" in rec
  );
}

function redactValue(
  value: unknown,
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (
    value === null ||
    value === undefined ||
    typeof value === "boolean" ||
    typeof value === "number"
  ) {
    return value;
  }
  if (typeof value === "string") {
    return redactSensitiveText(value, MAX_MSG_LEN);
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactSensitiveText(value.message, MAX_MSG_LEN),
    };
  }
  if (depth >= MAX_DATA_DEPTH) {
    return "[Truncated]";
  }
  if (typeof value === "object") {
    if (seen.has(value)) return "[Circular]";
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        return value
          .slice(0, MAX_DATA_ARRAY)
          .map((item) => redactValue(item, depth + 1, seen));
      }
      const out: Record<string, unknown> = {};
      const entries = Object.entries(value as Record<string, unknown>).slice(
        0,
        MAX_DATA_KEYS,
      );
      for (const [k, v] of entries) {
        if (SENSITIVE_KEY_RE.test(k) && !isSafeFingerprintObject(v)) {
          out[k] = "[REDACTED]";
        } else {
          out[k] = redactValue(v, depth + 1, seen);
        }
      }
      return out;
    } finally {
      seen.delete(value);
    }
  }
  if (typeof value === "bigint" || typeof value === "symbol") {
    return value.toString();
  }
  if (typeof value === "function") {
    return "[Function]";
  }
  return "[Unknown]";
}

function redactData(
  data: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!data || typeof data !== "object") return undefined;
  return redactValue(data, 0, new WeakSet<object>()) as Record<string, unknown>;
}

function pushBounded<T>(arr: T[], item: T, max: number): void {
  arr.push(item);
  if (arr.length > max) {
    arr.splice(0, arr.length - max);
  }
}

export function setDiagnosticOrigin(origin: LogOrigin): void {
  currentOrigin = origin;
}

export function setDiagnosticLogSink(
  sink: ((entry: DiagnosticLogEntry) => void) | null,
): void {
  logSink = sink;
}

export function logDiagnostic(
  level: LogLevel,
  source: string,
  message: unknown,
  data?: Record<string, unknown>,
): DiagnosticLogEntry {
  const safeMsg =
    redactSensitiveText(message, MAX_MSG_LEN) ||
    (level === "error" ? "Unknown error" : "");
  const enrichedData =
    message instanceof Error && message.name && message.name !== "Error"
      ? { errorName: message.name, ...data }
      : data;
  const safeData = redactData(enrichedData);
  const entry: DiagnosticLogEntry = {
    id: nextLogId++,
    ts: new Date().toISOString(),
    level,
    origin: currentOrigin,
    source: source || "app",
    message: safeMsg,
    ...(safeData ? { data: safeData } : {}),
  };
  pushBounded(logBuffer, entry, MAX_LOG_ENTRIES);
  if (level === "error") {
    pushBounded(errorBuffer, entry, MAX_ERROR_ENTRIES);
  }
  if (logSink) {
    try {
      logSink(entry);
    } catch {
      /* never let a sink break execution */
    }
  }
  return entry;
}

export function logDiagnosticOnceChanged(
  scope: string,
  signature: string,
  level: LogLevel,
  source: string,
  message: unknown,
  data?: Record<string, unknown>,
): DiagnosticLogEntry | null {
  if (lastSigByScope.get(scope) === signature) {
    return null;
  }
  lastSigByScope.set(scope, signature);
  return data
    ? logDiagnostic(level, source, message, data)
    : logDiagnostic(level, source, message);
}

export function createDiagnosticTurnId(): string {
  return `t_${nextTurnSeq++}`;
}

export function recordBridgeDiagnosticState(
  patch: Partial<BridgeDiagnosticState>,
): void {
  if (patch.handshake !== undefined)
    lastBridgeState.handshake = patch.handshake;
  if (patch.handshakeMs !== undefined) {
    lastBridgeState.handshakeMs = patch.handshakeMs;
  }
  if (patch.lastPersistedSyncAt !== undefined) {
    lastBridgeState.lastPersistedSyncAt = patch.lastPersistedSyncAt;
  }
}

export function recordDiagnosticError(
  source: string,
  message: unknown,
  data?: Record<string, unknown>,
): void {
  logDiagnostic("error", source, message, data);
}

function entryDedupeKey(
  origin: LogOrigin,
  id: number | undefined,
  ts: string,
  source: string,
): string {
  return `${origin}|${id ?? ""}|${ts}|${source}`;
}

function compareLogEntries(
  a: DiagnosticLogEntry,
  b: DiagnosticLogEntry,
): number {
  const byTs = a.ts.localeCompare(b.ts);
  if (byTs !== 0) return byTs;
  if (a.origin === b.origin) return a.id - b.id;
  return a.origin.localeCompare(b.origin);
}

export function ingestHostDiagnosticLogs(
  entries: DiagnosticLogEntry[] | null | undefined,
): void {
  if (!Array.isArray(entries) || entries.length === 0) return;
  for (const raw of entries) {
    if (!raw || typeof raw !== "object") continue;
    const normOrigin: LogOrigin = "host";
    const normId = typeof raw.id === "number" ? raw.id : undefined;
    const normTs = typeof raw.ts === "string" ? raw.ts : "";
    const normSource = typeof raw.source === "string" ? raw.source : "host";
    const key = entryDedupeKey(normOrigin, normId, normTs, normSource);
    if (ingestedHostKeys.has(key)) continue;
    ingestedHostKeys.add(key);
    if (ingestedHostKeys.size > MAX_LOG_ENTRIES * 4) {
      const first = ingestedHostKeys.values().next().value;
      if (first !== undefined) ingestedHostKeys.delete(first);
    }
    const safeData = redactData(raw.data);
    if (
      safeData &&
      (normSource === "storage:loadApiKey" ||
        normSource === "storage:saveApiKey" ||
        normSource === "host:runTurn") &&
      isSafeFingerprintObject(safeData.keyInfo)
    ) {
      lastHostKeyInfo = safeData.keyInfo;
    }
    const entry: DiagnosticLogEntry = {
      id: normId ?? nextLogId++,
      ts: normTs || new Date().toISOString(),
      level:
        raw.level === "debug" ||
        raw.level === "info" ||
        raw.level === "warn" ||
        raw.level === "error"
          ? raw.level
          : "info",
      origin: normOrigin,
      source: normSource,
      message: redactSensitiveText(raw.message, MAX_MSG_LEN),
      ...(safeData ? { data: safeData } : {}),
    };
    pushBounded(logBuffer, entry, MAX_LOG_ENTRIES);
    if (entry.level === "error") {
      pushBounded(errorBuffer, entry, MAX_ERROR_ENTRIES);
    }
  }
}

export function getDiagnosticLogs(): DiagnosticLogEntry[] {
  return logBuffer.slice().sort(compareLogEntries);
}

export function getDiagnosticErrors(): DiagnosticLogEntry[] {
  return errorBuffer.slice().sort(compareLogEntries);
}

export function getDiagnosticLogSummary(): DiagnosticLogSummary {
  const byLevel: Record<LogLevel, number> = {
    debug: 0,
    info: 0,
    warn: 0,
    error: 0,
  };
  const byOrigin: Record<LogOrigin, number> = {
    iframe: 0,
    host: 0,
  };
  for (const e of logBuffer) {
    byLevel[e.level] += 1;
    byOrigin[e.origin] += 1;
  }
  return {
    total: logBuffer.length,
    errorCount: errorBuffer.length,
    byLevel,
    byOrigin,
  };
}

export function clearDiagnosticErrors(): void {
  logBuffer.length = 0;
  errorBuffer.length = 0;
  ingestedHostKeys.clear();
  lastSigByScope.clear();
}

export function installGlobalErrorCapture(origin: LogOrigin): () => void {
  if (globalCaptureCleanup) return globalCaptureCleanup;
  if (typeof window === "undefined") return () => {};

  const onError = (event: ErrorEvent) => {
    const src = event.filename
      ? `${origin}:uncaught:${event.filename.split("/").pop() || "script"}`
      : `${origin}:uncaught`;
    logDiagnostic("error", src, event.error ?? event.message, {
      lineno: event.lineno || undefined,
      colno: event.colno || undefined,
    });
  };

  const onUnhandledRejection = (event: PromiseRejectionEvent) => {
    logDiagnostic("error", `${origin}:unhandledrejection`, event.reason);
  };

  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onUnhandledRejection);

  const cleanup = () => {
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onUnhandledRejection);
    if (globalCaptureCleanup === cleanup) {
      globalCaptureCleanup = null;
    }
  };
  globalCaptureCleanup = cleanup;
  return cleanup;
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
  capabilities?: DiagnosticCapabilities | null;
  secretsMode?: SecretsMode;
  errorBanner?: string | null;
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
  capabilities = null,
  secretsMode,
  errorBanner = null,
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

  const recentLogs = getDiagnosticLogs();
  const recentErrors = getDiagnosticErrors();
  const iframeKey = fingerprintSecret(config?.apiKey);
  const secretsInSync =
    lastHostKeyInfo === null
      ? null
      : iframeKey.fp === lastHostKeyInfo.fp &&
        iframeKey.present === lastHostKeyInfo.present;

  return {
    schemaVersion: 2,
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
    baseUrl: sanitizeUrlForDiagnostics(config?.baseUrl),
    apiKeyStatus: iframeKey,
    secrets: {
      mode: secretsMode ?? (hostAvailable ? "bridge" : "localStorage-fallback"),
      iframe: iframeKey,
      host: lastHostKeyInfo,
      inSync: secretsInSync,
    },
    bridge: {
      handshake: lastBridgeState.handshake,
      handshakeMs: lastBridgeState.handshakeMs,
      lastPersistedSyncAt: lastBridgeState.lastPersistedSyncAt,
    },
    capabilities,
    runtime: {
      online: typeof navigator !== "undefined" ? navigator.onLine : null,
      visibilityState:
        typeof document !== "undefined" ? document.visibilityState : null,
      errorBanner: errorBanner ? redactSensitiveText(errorBanner, 240) : null,
    },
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
      mcpStatus: mcpStatus.map((s) => ({
        ...s,
        url: sanitizeUrlForDiagnostics(s.url, s.url),
        error: s.error ? redactSensitiveText(s.error, 200) : null,
      })),
    },
    recentCacheHitRate,
    recentTurnMetrics,
    logSummary: getDiagnosticLogSummary(),
    recentErrors,
    recentLogs,
  };
}
