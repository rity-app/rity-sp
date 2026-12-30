import { getProviderSecretKey, SECRET_API_KEY } from "../config.ts";
import { recordDiagnosticError } from "../diagnostics.ts";
import type { ProviderId } from "../types.ts";
import type { StoragePluginAPI } from "./shared.ts";

const MCP_TOKENS_SECRET_KEY = "mcpAuthTokens";
const MCP_TOKENS_LOCAL_KEY = "ai-assistant-mcp-tokens";

export async function loadProviderApiKey(
  pluginAPI: Partial<StoragePluginAPI> | null | undefined,
  provider: ProviderId,
  { allowLegacyFallback = false }: { allowLegacyFallback?: boolean } = {},
): Promise<string> {
  const secretKey = getProviderSecretKey(provider);
  const localKey = `ai-assistant-api-key:${provider}`;
  let apiKey: string | null = null;
  let secretStoreFailedOrMissing = true;

  if (pluginAPI && typeof pluginAPI.getSecret === "function") {
    secretStoreFailedOrMissing = false;
    try {
      apiKey = await pluginAPI.getSecret(secretKey);
    } catch (e) {
      secretStoreFailedOrMissing = true;
      recordDiagnosticError("storage:getSecret", e);
    }
  }

  if (apiKey) {
    if (typeof localStorage !== "undefined") {
      try {
        localStorage.removeItem(localKey);
      } catch (e) {
        recordDiagnosticError("storage:removeLocalApiKey", e);
      }
    }
    return apiKey;
  }

  if (secretStoreFailedOrMissing && typeof localStorage !== "undefined") {
    try {
      apiKey = localStorage.getItem(localKey);
    } catch (e) {
      recordDiagnosticError("storage:localApiKey", e);
    }
  }

  if (!apiKey && allowLegacyFallback) {
    let legacySecretStoreFailedOrMissing = true;
    if (pluginAPI && typeof pluginAPI.getSecret === "function") {
      legacySecretStoreFailedOrMissing = false;
      try {
        apiKey = await pluginAPI.getSecret(SECRET_API_KEY);
      } catch (e) {
        legacySecretStoreFailedOrMissing = true;
        recordDiagnosticError("storage:getLegacySecret", e);
      }
    }
    if (
      !apiKey &&
      legacySecretStoreFailedOrMissing &&
      typeof localStorage !== "undefined"
    ) {
      try {
        apiKey = localStorage.getItem("ai-assistant-api-key");
      } catch (e) {
        recordDiagnosticError("storage:localLegacyApiKey", e);
      }
    }
    if (apiKey) {
      await saveProviderApiKey(pluginAPI, provider, apiKey);
    }
  }

  return apiKey || "";
}

export async function saveProviderApiKey(
  pluginAPI: Partial<StoragePluginAPI> | null | undefined,
  provider: ProviderId,
  apiKey: string | null | undefined,
): Promise<void> {
  const secretKey = getProviderSecretKey(provider);
  const localKey = `ai-assistant-api-key:${provider}`;
  const clean = apiKey || "";
  let savedInSecretStore = false;

  if (pluginAPI && typeof pluginAPI.setSecret === "function") {
    try {
      if (clean) {
        await pluginAPI.setSecret(secretKey, clean);
      } else if (typeof pluginAPI.deleteSecret === "function") {
        await pluginAPI.deleteSecret(secretKey);
      } else {
        await pluginAPI.setSecret(secretKey, "");
      }
      savedInSecretStore = true;
    } catch (e) {
      recordDiagnosticError("storage:setSecret", e);
    }
  }

  if (typeof localStorage !== "undefined") {
    try {
      if (!clean || savedInSecretStore) {
        localStorage.removeItem(localKey);
      } else {
        localStorage.setItem(localKey, clean);
      }
    } catch (e) {
      recordDiagnosticError("storage:saveLocalApiKey", e);
    }
  }
}

export async function loadMcpAuthTokens(
  pluginAPI: Partial<StoragePluginAPI> | null | undefined,
): Promise<Record<string, string>> {
  let raw: string | null = null;
  let secretStoreFailedOrMissing = true;
  if (pluginAPI && typeof pluginAPI.getSecret === "function") {
    secretStoreFailedOrMissing = false;
    try {
      raw = (await pluginAPI.getSecret(MCP_TOKENS_SECRET_KEY)) || null;
    } catch (e) {
      secretStoreFailedOrMissing = true;
      recordDiagnosticError("storage:getMcpTokens", e);
    }
  }
  if (raw) {
    if (typeof localStorage !== "undefined") {
      try {
        localStorage.removeItem(MCP_TOKENS_LOCAL_KEY);
      } catch (e) {
        recordDiagnosticError("storage:removeLocalMcpTokens", e);
      }
    }
  } else if (
    secretStoreFailedOrMissing &&
    typeof localStorage !== "undefined"
  ) {
    try {
      raw = localStorage.getItem(MCP_TOKENS_LOCAL_KEY);
    } catch (e) {
      recordDiagnosticError("storage:localMcpTokens", e);
    }
  }
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "string" && k.trim() && v.trim()) {
        out[k.trim()] = v.trim();
      }
    }
    return out;
  } catch (e) {
    recordDiagnosticError("storage:loadMcpAuthTokens", e);
    return {};
  }
}

export async function saveMcpAuthTokens(
  pluginAPI: Partial<StoragePluginAPI> | null | undefined,
  tokens: Record<string, string> | undefined,
): Promise<void> {
  const clean: Record<string, string> = {};
  if (tokens && typeof tokens === "object") {
    for (const [k, v] of Object.entries(tokens)) {
      if (typeof v === "string" && k.trim() && v.trim()) {
        clean[k.trim()] = v.trim();
      }
    }
  }
  const hasEntries = Object.keys(clean).length > 0;
  const serialized = hasEntries ? JSON.stringify(clean) : "";
  let savedInSecretStore = false;

  if (pluginAPI && typeof pluginAPI.setSecret === "function") {
    try {
      if (hasEntries) {
        await pluginAPI.setSecret(MCP_TOKENS_SECRET_KEY, serialized);
      } else if (typeof pluginAPI.deleteSecret === "function") {
        await pluginAPI.deleteSecret(MCP_TOKENS_SECRET_KEY);
      } else {
        await pluginAPI.setSecret(MCP_TOKENS_SECRET_KEY, "");
      }
      savedInSecretStore = true;
    } catch (e) {
      recordDiagnosticError("storage:setMcpTokens", e);
    }
  }

  if (typeof localStorage !== "undefined") {
    try {
      if (!hasEntries || savedInSecretStore) {
        localStorage.removeItem(MCP_TOKENS_LOCAL_KEY);
      } else {
        localStorage.setItem(MCP_TOKENS_LOCAL_KEY, serialized);
      }
    } catch (e) {
      recordDiagnosticError("storage:saveLocalMcpTokens", e);
    }
  }
}
