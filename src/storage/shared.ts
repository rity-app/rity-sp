import { type HostAdapter, isHostAdapter } from "../host-adapter.ts";
import type { PluginConfig } from "../types.ts";

export interface StoragePluginAPI {
  loadSyncedData: (key?: string) => Promise<string | null>;
  persistDataSynced: (data: string, key?: string) => Promise<void>;
  listSyncedDataKeys?: (prefix?: string) => Promise<string[]>;
  getSecret?: (key: string) => Promise<string | null>;
  setSecret?: (key: string, value: string) => Promise<void>;
  deleteSecret?: (key: string) => Promise<void>;
}

interface KeyedStoragePluginAPI extends StoragePluginAPI {
  listSyncedDataKeys: (prefix?: string) => Promise<string[]>;
}

export type StorageInput = StoragePluginAPI | HostAdapter;

// Mirrors `config.syncConversations`. Updated by loadConfig/saveConfig so every
// saveConversations call site respects the setting without extra plumbing.
let conversationSyncEnabled = true;

export function isConversationSyncEnabled(): boolean {
  return conversationSyncEnabled;
}

export function setConversationSyncEnabled(enabled: boolean): void {
  conversationSyncEnabled = enabled;
}

export function applyConversationSyncSetting(cfg: PluginConfig | null): void {
  conversationSyncEnabled = cfg?.syncConversations !== false;
}

export function toStorageApi(input: StorageInput): StoragePluginAPI {
  if (!isHostAdapter(input)) return input;
  return {
    loadSyncedData: (key?: string) => input.storage.get(key),
    persistDataSynced: (data: string, key?: string) =>
      input.storage.set(data, key),
    listSyncedDataKeys: (prefix?: string) => input.storage.listKeys(prefix),
    getSecret: (key: string) => input.secrets.get(key),
    setSecret: (key: string, value: string) => input.secrets.set(key, value),
    deleteSecret: (key: string) => input.secrets.delete(key),
  };
}

let storageWriteQueue: Promise<unknown> = Promise.resolve();

export function withStorageLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = storageWriteQueue.then(fn, fn);
  storageWriteQueue = next.catch(() => {});
  return next;
}

export function supportsKeyedSync(
  pluginAPI: Partial<StoragePluginAPI> | null | undefined,
): pluginAPI is KeyedStoragePluginAPI {
  return Boolean(
    pluginAPI &&
    typeof pluginAPI.listSyncedDataKeys === "function" &&
    typeof pluginAPI.loadSyncedData === "function" &&
    typeof pluginAPI.persistDataSynced === "function",
  );
}
