import { getProviderSecretKey, SECRET_API_KEY } from "../config.ts";
import {
  fingerprintSecret,
  logDiagnostic,
  logDiagnosticOnceChanged,
  recordDiagnosticError,
} from "../diagnostics.ts";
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
  let keySource:
    | "secret-store"
    | "localStorage"
    | "legacy-secret-store"
    | "legacy-localStorage"
    | "none" = "none";
  const hasGetSecret = Boolean(
    pluginAPI && typeof pluginAPI.getSecret === "function",
  );
  let secretStoreResult:
    | "value"
    | "empty"
    | "null"
    | "undefined"
    | "error"
    | "unavailable" = hasGetSecret ? "null" : "unavailable";

  if (hasGetSecret && pluginAPI?.getSecret) {
    secretStoreFailedOrMissing = false;
    try {
      const rawVal = await pluginAPI.getSecret(secretKey);
      if (typeof rawVal === "string" && rawVal.length > 0) {
        apiKey = rawVal;
        keySource = "secret-store";
        secretStoreResult = "value";
      } else if (rawVal === "") {
        secretStoreResult = "empty";
      } else if (rawVal === null) {
        secretStoreResult = "null";
      } else {
        secretStoreResult = "undefined";
      }
    } catch (e) {
      secretStoreFailedOrMissing = true;
      secretStoreResult = "error";
      recordDiagnosticError("storage:getSecret", e, { provider, secretKey });
    }
  }

  if (apiKey) {
    if (typeof localStorage !== "undefined") {
      try {
        const localVal = localStorage.getItem(localKey);
        if (localVal) {
          const secretFp = fingerprintSecret(apiKey, keySource);
          const localFp = fingerprintSecret(localVal, "localStorage");
          if (localFp.fp !== secretFp.fp) {
            logDiagnostic(
              "warn",
              "storage:keyDrift",
              "Discarding local fallback key that differs from secret-store",
              {
                provider,
                secretFp: secretFp.fp,
                secretLast4: secretFp.last4,
                localFp: localFp.fp,
                localLast4: localFp.last4,
              },
            );
          }
          localStorage.removeItem(localKey);
        }
      } catch (e) {
        recordDiagnosticError("storage:removeLocalApiKey", e);
      }
    }
    const keyInfo = fingerprintSecret(apiKey, keySource);
    logDiagnosticOnceChanged(
      `loadApiKey:${provider}`,
      `${hasGetSecret}|${secretStoreResult}|${keySource}|${keyInfo.fp ?? ""}`,
      "debug",
      "storage:loadApiKey",
      "Loaded provider API key",
      {
        provider,
        hasGetSecret,
        secretStoreResult,
        source: keySource,
        keyInfo,
      },
    );
    return apiKey;
  }

  if (secretStoreFailedOrMissing && typeof localStorage !== "undefined") {
    try {
      apiKey = localStorage.getItem(localKey);
      if (apiKey) keySource = "localStorage";
    } catch (e) {
      recordDiagnosticError("storage:localApiKey", e);
    }
  }

  if (!apiKey && allowLegacyFallback) {
    let legacySecretStoreFailedOrMissing = true;
    if (hasGetSecret && pluginAPI?.getSecret) {
      legacySecretStoreFailedOrMissing = false;
      try {
        apiKey = await pluginAPI.getSecret(SECRET_API_KEY);
        if (apiKey) keySource = "legacy-secret-store";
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
        if (apiKey) keySource = "legacy-localStorage";
      } catch (e) {
        recordDiagnosticError("storage:localLegacyApiKey", e);
      }
    }
    if (apiKey) {
      await saveProviderApiKey(pluginAPI, provider, apiKey);
      if (
        keySource === "legacy-localStorage" &&
        typeof localStorage !== "undefined"
      ) {
        try {
          localStorage.removeItem("ai-assistant-api-key");
        } catch (e) {
          recordDiagnosticError("storage:removeLocalLegacyApiKey", e);
        }
      }
    }
  }

  const keyInfo = fingerprintSecret(apiKey, keySource);
  logDiagnosticOnceChanged(
    `loadApiKey:${provider}`,
    `${hasGetSecret}|${secretStoreResult}|${secretStoreFailedOrMissing}|${keySource}|${keyInfo.fp ?? ""}`,
    apiKey ? "info" : "debug",
    "storage:loadApiKey",
    apiKey ? "Loaded provider API key" : "No provider API key found",
    {
      provider,
      hasGetSecret,
      secretStoreResult,
      secretStoreFailedOrMissing,
      source: keySource,
      keyInfo,
    },
  );
  return apiKey || "";
}

export async function saveProviderApiKey(
  pluginAPI: Partial<StoragePluginAPI> | null | undefined,
  provider: ProviderId,
  apiKey: string | null | undefined,
): Promise<boolean> {
  const secretKey = getProviderSecretKey(provider);
  const localKey = `ai-assistant-api-key:${provider}`;
  const clean = apiKey || "";
  let savedInSecretStore = false;

  const hasSetSecret = Boolean(
    pluginAPI && typeof pluginAPI.setSecret === "function",
  );
  const hasDeleteSecret = Boolean(
    pluginAPI && typeof pluginAPI.deleteSecret === "function",
  );

  if (hasSetSecret && pluginAPI?.setSecret) {
    try {
      if (clean) {
        await pluginAPI.setSecret(secretKey, clean);
      } else if (hasDeleteSecret && pluginAPI.deleteSecret) {
        await pluginAPI.deleteSecret(secretKey);
      } else {
        await pluginAPI.setSecret(secretKey, "");
      }
      savedInSecretStore = true;
    } catch (e) {
      recordDiagnosticError("storage:setSecret", e, { provider, secretKey });
    }
  }

  let savedInLocalFallback = false;
  if (typeof localStorage !== "undefined") {
    try {
      if (!clean || savedInSecretStore) {
        localStorage.removeItem(localKey);
      } else {
        localStorage.setItem(localKey, clean);
        savedInLocalFallback = true;
      }
    } catch (e) {
      recordDiagnosticError("storage:saveLocalApiKey", e);
    }
  }

  logDiagnostic(
    clean ? "info" : "warn",
    "storage:saveApiKey",
    clean ? "Saved provider API key" : "Cleared provider API key",
    {
      provider,
      hasSetSecret,
      hasDeleteSecret,
      savedInSecretStore,
      savedInLocalFallback,
      keyInfo: fingerprintSecret(
        clean,
        savedInSecretStore
          ? "secret-store"
          : savedInLocalFallback
            ? "localStorage"
            : "none",
      ),
    },
  );
  return savedInSecretStore || !hasSetSecret;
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
        const localVal = localStorage.getItem(MCP_TOKENS_LOCAL_KEY);
        if (localVal) {
          const secretFp = fingerprintSecret(raw, "secret-store");
          const localFp = fingerprintSecret(localVal, "localStorage");
          if (localFp.fp !== secretFp.fp) {
            logDiagnostic(
              "warn",
              "storage:keyDrift",
              "Discarding local MCP tokens that differ from secret-store",
              {
                secretFp: secretFp.fp,
                localFp: localFp.fp,
              },
            );
          }
          localStorage.removeItem(MCP_TOKENS_LOCAL_KEY);
        }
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
