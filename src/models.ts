// ==================== MODEL CATALOG ====================
// Fetches, normalizes, and formats models exposed by the configured provider
// (OpenRouter, Native Google AI Studio, or Custom OpenAI-compatible).
import { DEFAULT_BASE_URL, inferProvider, PROVIDERS } from "./config.ts";
import {
  fingerprintSecret,
  logDiagnostic,
  sanitizeUrlForDiagnostics,
} from "./diagnostics.ts";
import { fetchGoogleModels } from "./providers/google.ts";
import type {
  CatalogModel,
  ModelPricing,
  ProviderId,
  ReasoningMeta,
} from "./types.ts";

const num = (v: unknown): number | null =>
  v === "" || v === null || v === undefined || Number.isNaN(Number(v))
    ? null
    : Number(v);

interface RawModelEntry {
  id?: string;
  name?: string;
  context_length?: unknown;
  max_completion_tokens?: unknown;
  modality?: string;
  supported_parameters?: unknown[];
  reasoning?: Record<string, unknown>;
  top_provider?: {
    context_length?: unknown;
    max_completion_tokens?: unknown;
    reasoning?: Record<string, unknown>;
  };
  architecture?: {
    modality?: string;
  };
  pricing?: {
    prompt?: unknown;
    input?: unknown;
    completion?: unknown;
    output?: unknown;
    input_cache_read?: unknown;
    cache_read?: unknown;
  };
}

// Normalize provider per-token rates (e.g. OpenRouter) to USD per 1M tokens
// to match calculateCost() in config.ts.
export function extractPricing(
  raw: RawModelEntry | null | undefined,
): ModelPricing | null {
  const p = raw?.pricing || {};
  const rawInput = num(p.prompt !== undefined ? p.prompt : p.input);
  const rawOutput = num(p.completion !== undefined ? p.completion : p.output);
  if (rawInput === null && rawOutput === null) return null;
  const rawCache = num(
    p.input_cache_read !== undefined ? p.input_cache_read : p.cache_read,
  );
  const toPerMillion = (v: number | null): number | null =>
    v === null ? null : +(v * 1e6).toPrecision(12);
  const input = toPerMillion(rawInput);
  const output = toPerMillion(rawOutput);
  const cacheRead =
    rawCache !== null
      ? toPerMillion(rawCache)
      : input !== null
        ? +(input * 0.25).toPrecision(12)
        : null;
  return { input, output, cacheRead };
}

export function extractReasoningMeta(
  raw: RawModelEntry | null | undefined,
): ReasoningMeta | null {
  if (!raw || typeof raw !== "object") return null;
  const sp = Array.isArray(raw.supported_parameters)
    ? raw.supported_parameters
    : [];
  const r =
    raw.reasoning && typeof raw.reasoning === "object"
      ? raw.reasoning
      : raw.top_provider?.reasoning &&
          typeof raw.top_provider.reasoning === "object"
        ? raw.top_provider.reasoning
        : null;

  const supportsReasoningParam =
    sp.includes("reasoning") || sp.includes("include_reasoning");
  if (!r && !supportsReasoningParam) return null;

  const supportedEfforts = Array.isArray(r?.supported_efforts)
    ? r.supported_efforts.map((e) => String(e)).filter(Boolean)
    : null;

  return {
    supportedEfforts,
    defaultEffort: (r?.default_effort as string | null | undefined) ?? null,
    defaultEnabled: (r?.default_enabled as boolean | null | undefined) ?? null,
    supportsMaxTokens: Boolean(r?.supports_max_tokens),
    mandatory: Boolean(r?.mandatory),
    supportsReasoningParam,
  };
}

function normalizeModel(raw: RawModelEntry): CatalogModel | null {
  if (!raw?.id) return null;
  const id = String(raw.id).replace(/^models\//, "");
  const tp = raw.top_provider || {};
  const arch = raw.architecture || {};
  return {
    id,
    name: raw.name || id,
    contextLength: num(raw.context_length) ?? num(tp.context_length),
    maxOutput: num(tp.max_completion_tokens) ?? num(raw.max_completion_tokens),
    modality: arch.modality || raw.modality || null,
    pricing: extractPricing(raw),
    reasoning: extractReasoningMeta(raw),
  };
}

// Accepts either an array of entries or an OpenAI-style { data: [...] } payload.
export function normalizeModels(payload: unknown): CatalogModel[] {
  const arr = Array.isArray(payload)
    ? (payload as RawModelEntry[])
    : payload &&
        typeof payload === "object" &&
        "data" in payload &&
        Array.isArray((payload as { data?: unknown }).data)
      ? ((payload as { data: RawModelEntry[] }).data as RawModelEntry[])
      : [];
  return arr.map(normalizeModel).filter((m): m is CatalogModel => m !== null);
}

// Format USD per 1M tokens for display.
export function formatPrice(perMillion: number | null | undefined): string {
  if (
    perMillion === null ||
    perMillion === undefined ||
    !Number.isFinite(perMillion)
  )
    return "—";
  if (perMillion === 0) return "Free";
  return perMillion < 0.01 ? "<$0.01" : `$${perMillion.toFixed(2)}`;
}

export function formatTokens(tokens: number | null | undefined): string {
  if (tokens === null || tokens === undefined || !Number.isFinite(tokens))
    return "—";
  if (tokens >= 1e6) return `${(tokens / 1e6).toFixed(1).replace(/\.0$/, "")}M`;
  if (tokens >= 1e3) return `${Math.round(tokens / 1e3)}k`;
  return String(tokens);
}

function fetchModels(
  baseUrl?: string | null,
  apiKey?: string | null,
  provider: ProviderId | null = null,
  fetchImpl: typeof fetch = fetch,
): Promise<CatalogModel[]> {
  const resolvedProvider =
    provider || inferProvider({ baseUrl: baseUrl || "" });
  if (resolvedProvider === "google") {
    return fetchGoogleModels(baseUrl || "", apiKey || "", fetchImpl);
  }
  const base = String(baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
  const headers: Record<string, string> = apiKey
    ? { Authorization: `Bearer ${apiKey}` }
    : {};
  // Without a timeout a hung /models call leaves the catalog stuck loading.
  return fetchImpl(`${base}/models`, {
    headers,
    signal: AbortSignal.timeout(8000),
  }).then(async (resp) => {
    if (!resp.ok) throw new Error(`API ${resp.status}`);
    const models = normalizeModels(await resp.json());
    if (models.length === 0) throw new Error("no models");
    return models;
  });
}

export interface CatalogStateSlice {
  modelCatalog: CatalogModel[];
  modelCatalogBaseUrl: string;
  modelCatalogProvider: string;
  modelCatalogLoadState: "idle" | "loading" | "live" | "error";
}

export interface LoadCatalogResult {
  status: "cached" | "live" | "idle" | "error";
  models: CatalogModel[];
  message: string;
}

export async function loadCatalogIntoState(
  targetState: CatalogStateSlice,
  {
    provider,
    baseUrl,
    apiKey,
    force = false,
    fetchImpl = fetch,
  }: {
    provider: ProviderId;
    baseUrl: string;
    apiKey: string;
    force?: boolean;
    fetchImpl?: typeof fetch;
  },
): Promise<LoadCatalogResult> {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  if (
    !force &&
    targetState.modelCatalogLoadState === "live" &&
    targetState.modelCatalogBaseUrl === cleanBase &&
    targetState.modelCatalogProvider === provider
  ) {
    return {
      status: "cached",
      models: targetState.modelCatalog,
      message: `${targetState.modelCatalog.length} models loaded`,
    };
  }
  if (!cleanBase) {
    targetState.modelCatalog = [];
    targetState.modelCatalogBaseUrl = "";
    targetState.modelCatalogProvider = provider;
    targetState.modelCatalogLoadState = "idle";
    return {
      status: "idle",
      models: [],
      message: "Enter a Base URL to fetch available models",
    };
  }
  targetState.modelCatalogLoadState = "loading";
  try {
    targetState.modelCatalog = await fetchModels(
      cleanBase,
      apiKey,
      provider,
      fetchImpl,
    );
    targetState.modelCatalogBaseUrl = cleanBase;
    targetState.modelCatalogProvider = provider;
    targetState.modelCatalogLoadState = "live";
    return {
      status: "live",
      models: targetState.modelCatalog,
      message: `${targetState.modelCatalog.length} models loaded`,
    };
  } catch (e) {
    targetState.modelCatalog = [];
    targetState.modelCatalogBaseUrl = cleanBase;
    targetState.modelCatalogProvider = provider;
    targetState.modelCatalogLoadState = "error";
    logDiagnostic("warn", "models:catalog", e, {
      provider,
      baseUrl: sanitizeUrlForDiagnostics(cleanBase),
      keyInfo: fingerprintSecret(apiKey),
    });
    return {
      status: "error",
      models: [],
      message:
        apiKey || PROVIDERS[provider]?.requiresApiKey === false
          ? "Could not load models. Check Base URL and API key"
          : "Enter an API key to fetch available models",
    };
  }
}
