// ==================== PROVIDER REGISTRY & REQUEST ADAPTERS ====================
import { inferProvider } from "../config.ts";
import type { PluginConfig, ProviderId } from "../types.ts";

export { inferProvider };

function parseCommaList(str: string | null | undefined): string[] {
  return String(str || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function normalizeSessionId(sessionId?: string | null): string {
  return (sessionId && String(sessionId).trim().slice(0, 256)) || "rity-sp";
}

export function buildOpenAiHeaders(
  provider: ProviderId,
  config: PluginConfig | null | undefined,
  sessionId?: string | null,
): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (config?.apiKey) {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }
  if (provider === "openrouter") {
    headers["HTTP-Referer"] = "https://github.com/rity-app/rity-sp";
    headers["X-Title"] = "Rity for Super Productivity";
    headers["x-session-id"] = normalizeSessionId(sessionId);
  }
  return headers;
}

export function applyProviderRequestOptions(
  body: Record<string, unknown>,
  config: PluginConfig = {},
  {
    provider = inferProvider(config),
    isCompact = false,
    sessionId = null,
  }: {
    provider?: ProviderId;
    isCompact?: boolean;
    sessionId?: string | null;
  } = {},
): Record<string, unknown> {
  if (provider === "openrouter") {
    // 1. Reasoning / Thinking controls (omit when unset)
    if (!isCompact) {
      const reasoning: Record<string, unknown> = {};
      const effort = String(config.reasoningEffort || "").trim();
      if (effort) reasoning.effort = effort;
      if (
        config.reasoningBudget !== undefined &&
        config.reasoningBudget !== null &&
        String(config.reasoningBudget) !== "" &&
        Number.isFinite(Number(config.reasoningBudget)) &&
        Number(config.reasoningBudget) > 0
      ) {
        reasoning.max_tokens = Number(config.reasoningBudget);
      }
      if (config.reasoningExclude) reasoning.exclude = true;
      if (Object.keys(reasoning).length > 0) {
        body.reasoning = reasoning;
      }
    }

    // 2. OpenRouter Provider Routing & Privacy (always applied, including /compact)
    const providerOpts: Record<string, unknown> = {};
    if (config.orZdr) providerOpts.zdr = true;
    if (
      config.orDataCollection === "deny" ||
      config.orDataCollection === "allow"
    ) {
      providerOpts.data_collection = config.orDataCollection;
    }
    if (
      config.orSort === "price" ||
      config.orSort === "throughput" ||
      config.orSort === "latency"
    ) {
      providerOpts.sort = config.orSort;
    }
    if (config.orRequireParams) providerOpts.require_parameters = true;
    if (config.orAllowFallbacks === false) {
      providerOpts.allow_fallbacks = false;
    }

    const only = parseCommaList(config.orOnlyProviders);
    const ignore = parseCommaList(config.orIgnoreProviders);
    const order = parseCommaList(config.orOrderProviders);
    if (only.length) providerOpts.only = only;
    if (ignore.length) providerOpts.ignore = ignore;
    if (order.length) providerOpts.order = order;

    if (Object.keys(providerOpts).length > 0) {
      body.provider = providerOpts;
    }

    // 3. Cross-model fallbacks
    const fallbackModels = parseCommaList(config.orFallbackModels);
    if (fallbackModels.length > 0 && body.model) {
      body.models = [body.model, ...fallbackModels];
    }

    // 4. OpenRouter Plugins
    const plugins: Array<Record<string, unknown>> = [];
    if (!isCompact && config.orWebSearch) {
      const webPlugin: Record<string, unknown> = { id: "web" };
      if (config.orWebEngine && config.orWebEngine !== "auto") {
        webPlugin.engine = config.orWebEngine;
      }
      plugins.push(webPlugin);
    }
    if (!isCompact && config.orContextCompression) {
      plugins.push({ id: "context-compression" });
    }
    if (isCompact) {
      plugins.push({ id: "response-healing" });
    }
    if (plugins.length > 0) {
      body.plugins = plugins;
    }

    body.session_id = normalizeSessionId(sessionId);

    return body;
  }

  // Custom OpenAI-compatible endpoint: only send standard reasoning_effort if user explicitly set it
  if (!isCompact) {
    const effort = String(config.reasoningEffort || "").trim();
    if (effort) {
      body.reasoning_effort = effort;
    }
  }

  return body;
}
