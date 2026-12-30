import * as z from "zod/mini";
import {
  CONFIG_KEY,
  CONFIG_SYNC_KEY,
  inferProvider,
  MEMORY_KEY,
  MEMORY_SYNC_KEY,
  PENDING_ACTION_KEY,
  PENDING_ACTION_SYNC_KEY,
} from "./config.ts";
import {
  fingerprintSecret,
  logDiagnostic,
  logDiagnosticOnceChanged,
  recordDiagnosticError,
} from "./diagnostics.ts";
import {
  loadMcpAuthTokens,
  loadProviderApiKey,
  saveMcpAuthTokens,
  saveProviderApiKey,
} from "./storage/secrets.ts";
import {
  applyConversationSyncSetting,
  type StorageInput,
  supportsKeyedSync,
  toStorageApi,
  withStorageLock,
} from "./storage/shared.ts";
import type { McpStdioServerConfig, PluginConfig } from "./types.ts";

export {
  createConversation,
  findEvictionCandidate,
  loadConversations,
  saveConversations,
  saveConversationsSyncBackup,
  sliceMessagesSafely,
} from "./storage/conversations-store.ts";
export { loadProviderApiKey } from "./storage/secrets.ts";
export {
  setConversationSyncEnabled,
  type StorageInput,
} from "./storage/shared.ts";
export {
  SYNC_TEXT_ATTACHMENT_MAX_CHARS,
  SYNC_TOOL_CONTENT_MAX_CHARS,
} from "./storage/sync-slim.ts";

export interface PendingActionPayload {
  type?: string;
  taskId?: string;
  prompt?: string;
  mode?: string;
  timestamp?: number;
  cleared?: boolean;
  [key: string]: unknown;
}

const MCP_STDIO_SERVERS_KEY = "ai-assistant-mcp-stdio-servers";

const McpStdioServerSchema = z.object({
  id: z.string(),
  command: z.string(),
  args: z.optional(z.array(z.string())),
  protocolVersion: z.optional(z.enum(["2025-11-25", "2026-07-28"])),
  enabled: z.optional(z.boolean()),
});

const McpStdioServersArraySchema = z.array(McpStdioServerSchema);

function loadLocalMcpStdioServers(): McpStdioServerConfig[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(MCP_STDIO_SERVERS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    const res = McpStdioServersArraySchema.safeParse(parsed);
    if (!res.success) {
      recordDiagnosticError(
        "storage:loadLocalMcpStdioServers",
        "Invalid stored mcpStdioServers shape",
      );
      return [];
    }
    return res.data.map((s) => ({
      id: s.id,
      command: s.command,
      ...(s.args !== undefined ? { args: s.args } : {}),
      ...(s.protocolVersion !== undefined
        ? { protocolVersion: s.protocolVersion }
        : {}),
      ...(s.enabled !== undefined ? { enabled: s.enabled } : {}),
    }));
  } catch (e) {
    recordDiagnosticError("storage:loadLocalMcpStdioServers", e);
    return [];
  }
}

function saveLocalMcpStdioServers(servers: McpStdioServerConfig[]): void {
  if (typeof localStorage === "undefined") return;
  try {
    if (servers.length === 0) {
      localStorage.removeItem(MCP_STDIO_SERVERS_KEY);
    } else {
      localStorage.setItem(MCP_STDIO_SERVERS_KEY, JSON.stringify(servers));
    }
  } catch (e) {
    recordDiagnosticError("storage:saveLocalMcpStdioServers", e);
  }
}

const StoredConfigSchema = z.looseObject({
  provider: z.optional(z.string()),
  model: z.optional(z.string()),
  baseUrl: z.optional(z.string()),
  apiKey: z.optional(z.string()),
});

function parseStoredConfig(raw: string, source: string): PluginConfig | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    const res = StoredConfigSchema.safeParse(parsed);
    if (!res.success) {
      recordDiagnosticError(source, "Invalid stored config shape");
      return null;
    }
    return parsed as PluginConfig;
  } catch (e) {
    recordDiagnosticError(source, e);
    return null;
  }
}

export async function loadConfig(
  rawPluginAPI: StorageInput,
): Promise<PluginConfig | null> {
  const pluginAPI = toStorageApi(rawPluginAPI);
  try {
    let cfg: PluginConfig | null = null;
    let parsed: Record<string, unknown> | null = null;
    const keyed = supportsKeyedSync(pluginAPI);

    if (keyed) {
      const keyedRaw = await pluginAPI.loadSyncedData(CONFIG_SYNC_KEY);
      if (keyedRaw) {
        cfg = parseStoredConfig(keyedRaw, "storage:loadConfigKeyed");
      }
    }

    if (!cfg) {
      const raw = await pluginAPI.loadSyncedData();
      if (raw) {
        parsed = JSON.parse(raw) as Record<string, unknown>;
        if (parsed?.[CONFIG_KEY]) {
          cfg = { ...(parsed[CONFIG_KEY] as PluginConfig) };
          if (keyed) {
            const migratedCfg = { ...cfg };
            delete migratedCfg.apiKey;
            await withStorageLock(async () => {
              await pluginAPI.persistDataSynced(
                JSON.stringify(migratedCfg),
                CONFIG_SYNC_KEY,
              );
              if (parsed) {
                delete parsed[CONFIG_KEY];
                await pluginAPI.persistDataSynced(JSON.stringify(parsed));
              }
            });
          }
        }
      }
    }

    if (!cfg && typeof localStorage !== "undefined") {
      try {
        const backup = localStorage.getItem("ai-assistant-config-backup");
        if (backup) {
          cfg = parseStoredConfig(backup, "storage:loadConfigBackup");
        }
      } catch (e) {
        recordDiagnosticError("storage:loadConfigBackupRead", e);
      }
    }

    const provider = inferProvider(cfg);
    let apiKey = await loadProviderApiKey(pluginAPI, provider, {
      allowLegacyFallback: provider === "openrouter",
    });

    let apiKeyMigratedFromCfg = false;
    if (cfg?.apiKey) {
      if (!apiKey) {
        apiKey = cfg.apiKey;
        apiKeyMigratedFromCfg = true;
      }
      delete cfg.apiKey;
      if (keyed) {
        await withStorageLock(async () => {
          await pluginAPI.persistDataSynced(
            JSON.stringify(cfg),
            CONFIG_SYNC_KEY,
          );
        });
      } else if (parsed?.[CONFIG_KEY]) {
        delete (parsed[CONFIG_KEY] as PluginConfig).apiKey;
        await withStorageLock(async () => {
          await pluginAPI.persistDataSynced(JSON.stringify(parsed));
        });
      }
    }

    if (apiKey && apiKeyMigratedFromCfg) {
      await saveProviderApiKey(pluginAPI, provider, apiKey);
    }

    const mcpAuthTokens = await loadMcpAuthTokens(pluginAPI);
    const mcpStdioServers = loadLocalMcpStdioServers();

    applyConversationSyncSetting(cfg);
    const keyInfo = fingerprintSecret(apiKey);
    logDiagnosticOnceChanged(
      "loadConfig",
      `${provider}|${cfg?.model || ""}|${keyed}|${Boolean(cfg)}|${keyInfo.fp ?? ""}|${Object.keys(mcpAuthTokens).length}|${mcpStdioServers.length}`,
      cfg || apiKey || mcpStdioServers.length > 0 ? "info" : "debug",
      "storage:loadConfig",
      "Loaded config",
      {
        provider,
        model: cfg?.model || "",
        keyedSync: keyed,
        hadConfig: Boolean(cfg),
        keyInfo,
        mcpTokenCount: Object.keys(mcpAuthTokens).length,
        mcpStdioCount: mcpStdioServers.length,
      },
    );
    if (cfg || apiKey || mcpStdioServers.length > 0) {
      return {
        ...cfg,
        provider,
        apiKey: apiKey || "",
        ...(Object.keys(mcpAuthTokens).length > 0 ? { mcpAuthTokens } : {}),
        ...(mcpStdioServers.length > 0 ? { mcpStdioServers } : {}),
      };
    }
  } catch (e) {
    recordDiagnosticError("storage:loadConfig", e);
    console.error("[AI] loadConfig error:", e);
  }
  return null;
}

export async function saveConfig(
  rawPluginAPI: StorageInput,
  cfg: PluginConfig,
): Promise<{ secretSaved: boolean }> {
  const pluginAPI = toStorageApi(rawPluginAPI);
  applyConversationSyncSetting(cfg);
  return withStorageLock(async () => {
    let secretSaved = true;
    try {
      const provider = inferProvider(cfg);
      const apiKey = cfg.apiKey || "";

      secretSaved = await saveProviderApiKey(pluginAPI, provider, apiKey);
      if (cfg.mcpAuthTokens !== undefined) {
        await saveMcpAuthTokens(pluginAPI, cfg.mcpAuthTokens);
      }
      if (cfg.mcpStdioServers !== undefined) {
        saveLocalMcpStdioServers(cfg.mcpStdioServers);
      }

      const syncedCfg: PluginConfig = { ...cfg, provider };
      delete syncedCfg.apiKey;
      delete syncedCfg.mcpAuthTokens;
      delete syncedCfg.mcpStdioServers;

      await pluginAPI.persistDataSynced(
        JSON.stringify(syncedCfg),
        CONFIG_SYNC_KEY,
      );

      if (typeof localStorage !== "undefined") {
        try {
          localStorage.setItem(
            "ai-assistant-config-backup",
            JSON.stringify(syncedCfg),
          );
        } catch (e) {
          recordDiagnosticError("storage:config-backup", e);
        }
      }
      logDiagnostic("info", "storage:saveConfig", "Saved config", {
        provider,
        model: cfg.model || "",
        keyInfo: fingerprintSecret(apiKey),
        secretSaved,
        syncConversations: cfg.syncConversations !== false,
      });
      return { secretSaved };
    } catch (e) {
      recordDiagnosticError("storage:saveConfig", e);
      console.error("[AI] saveConfig error:", e);
      return { secretSaved: false };
    }
  });
}

export async function queuePendingAction(
  rawPluginAPI: StorageInput,
  actionPayload: PendingActionPayload,
): Promise<void> {
  const pluginAPI = toStorageApi(rawPluginAPI);
  return withStorageLock(async () => {
    const payload: PendingActionPayload = {
      ...actionPayload,
      timestamp: Date.now(),
    };
    await pluginAPI.persistDataSynced(
      JSON.stringify(payload),
      PENDING_ACTION_SYNC_KEY,
    );
  });
}

export async function consumePendingAction(
  rawPluginAPI: StorageInput,
): Promise<PendingActionPayload | null> {
  const pluginAPI = toStorageApi(rawPluginAPI);
  return withStorageLock(async () => {
    try {
      if (supportsKeyedSync(pluginAPI)) {
        const keyedRaw = await pluginAPI.loadSyncedData(
          PENDING_ACTION_SYNC_KEY,
        );
        if (keyedRaw) {
          let pending: PendingActionPayload | null = null;
          try {
            pending = JSON.parse(keyedRaw) as PendingActionPayload;
          } catch (e) {
            recordDiagnosticError("storage:parsePendingAction", e);
          }
          if (pending && !pending.cleared) {
            await pluginAPI.persistDataSynced(
              JSON.stringify({ cleared: true }),
              PENDING_ACTION_SYNC_KEY,
            );
            if (Date.now() - (pending.timestamp || 0) <= 60000) {
              return pending;
            }
            return null;
          }
        }
      }

      const raw = await pluginAPI.loadSyncedData();
      if (!raw) return null;
      const data = JSON.parse(raw) as Record<string, unknown>;
      const pending = data?.[PENDING_ACTION_KEY] as
        | PendingActionPayload
        | undefined;
      if (!pending) return null;
      delete data[PENDING_ACTION_KEY];
      await pluginAPI.persistDataSynced(JSON.stringify(data));
      if (Date.now() - (pending.timestamp || 0) > 60000) return null;
      return pending;
    } catch (e) {
      recordDiagnosticError("storage:consumePendingAction", e);
      return null;
    }
  });
}

export async function loadMemory(rawPluginAPI: StorageInput): Promise<string> {
  const pluginAPI = toStorageApi(rawPluginAPI);
  try {
    const keyed = supportsKeyedSync(pluginAPI);
    if (keyed) {
      const keyedRaw = await pluginAPI.loadSyncedData(MEMORY_SYNC_KEY);
      if (typeof keyedRaw === "string") {
        return keyedRaw;
      }
    }

    const raw = await pluginAPI.loadSyncedData();
    if (raw) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed[MEMORY_KEY] === "string") {
        const mem = parsed[MEMORY_KEY];
        if (keyed) {
          await withStorageLock(async () => {
            await pluginAPI.persistDataSynced(mem, MEMORY_SYNC_KEY);
            delete parsed[MEMORY_KEY];
            await pluginAPI.persistDataSynced(JSON.stringify(parsed));
          });
        }
        return mem;
      }
    }
    if (typeof localStorage !== "undefined") {
      const local = localStorage.getItem("ai-assistant-memory-backup");
      if (local) return local;
    }
  } catch (e) {
    recordDiagnosticError("storage:loadMemory", e);
    console.warn("[AI] loadMemory error:", e);
  }
  return "";
}

export async function saveMemory(
  rawPluginAPI: StorageInput,
  memoryText: string,
): Promise<boolean> {
  const pluginAPI = toStorageApi(rawPluginAPI);
  return withStorageLock(async () => {
    try {
      const trimmed = String(memoryText || "").trim();
      await pluginAPI.persistDataSynced(trimmed, MEMORY_SYNC_KEY);
      if (typeof localStorage !== "undefined") {
        try {
          localStorage.setItem("ai-assistant-memory-backup", trimmed);
        } catch (e) {
          recordDiagnosticError("storage:memory-backup", e);
        }
      }
      return true;
    } catch (e) {
      recordDiagnosticError("storage:saveMemory", e);
      console.error("[AI] saveMemory error:", e);
      return false;
    }
  });
}
