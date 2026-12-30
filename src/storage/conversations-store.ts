import * as z from "zod/mini";
import { sanitizeMessagesForStorage } from "../attachments.ts";
import {
  CONV_KEY_PREFIX,
  CONV_META_KEY,
  CONVERSATIONS_BACKUP_KEY,
  CONVERSATIONS_KEY,
  MAX_CONVERSATIONS,
  MAX_MESSAGES,
  OLD_CONV_KEY,
} from "../config.ts";
import { recordDiagnosticError } from "../diagnostics.ts";
import type {
  ChatMessage,
  Conversation,
  ConversationsStore,
  TokenStats,
} from "../types.ts";
import {
  isConversationSyncEnabled,
  type StorageInput,
  type StoragePluginAPI,
  supportsKeyedSync,
  toStorageApi,
  withStorageLock,
} from "./shared.ts";
import {
  sanitizeConversationForSync,
  sanitizeMessagesForSync,
} from "./sync-slim.ts";

interface BackupPayload {
  activeId: string | null;
  metaUpdatedAt?: number;
  list: Conversation[];
  deletedMap?: Record<string, number>;
}

export interface SaveConversationsOptions {
  dirtyIds?: string[] | null;
  deletedIds?: string[];
  metaDirty?: boolean;
  streamingDraft?: { content: string; updatedAt: number } | null;
  targetId?: string | null;
  /**
   * When false, only the local `localStorage` backup is written and no
   * `persistDataSynced` call is made (0 bytes appended to SuperSync's op-log).
   * Used for intermediate in-turn saves (crash recovery) and when the user
   * disabled `syncConversations`. Defaults to true.
   */
  sync?: boolean;
}

const StoredConvMetaSchema = z.looseObject({
  activeId: z.optional(z.nullable(z.string())),
  metaUpdatedAt: z.optional(z.number()),
  order: z.optional(z.array(z.string())),
});

const StoredConvItemSchema = z.looseObject({
  id: z.string(),
  title: z.optional(z.string()),
  messages: z.optional(z.array(z.looseObject({ role: z.string() }))),
  deleted: z.optional(z.boolean()),
  updatedAt: z.optional(z.number()),
});

const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function readConversationsBackup(): BackupPayload | null {
  if (typeof localStorage === "undefined") return null;
  try {
    const raw = localStorage.getItem(CONVERSATIONS_BACKUP_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<BackupPayload>;
    if (parsed && Array.isArray(parsed.list)) {
      return {
        activeId: parsed.activeId || null,
        metaUpdatedAt: parsed.metaUpdatedAt || 0,
        list: parsed.list,
        deletedMap: parsed.deletedMap || {},
      };
    }
  } catch (e) {
    recordDiagnosticError("storage:readBackup", e);
  }
  return null;
}

function buildBackupPayload(
  conversations: ConversationsStore,
  streamingDraft: { content: string; updatedAt: number } | null = null,
): BackupPayload {
  const activeId = conversations.activeId || null;
  const list = (conversations.list || []).map((c) => {
    // Slim inactive chats so localStorage stays well under the ~5 MB quota
    // (especially when syncConversations is false with large text attachments).
    const cleanMessages =
      c.id === activeId
        ? sanitizeMessagesForStorage(c.messages)
        : sanitizeMessagesForSync(c.messages);
    if (c.id === activeId && streamingDraft?.content) {
      return { ...c, messages: cleanMessages, streamingDraft };
    }
    const copy: Conversation = { ...c, messages: cleanMessages };
    if (copy.streamingDraft) delete copy.streamingDraft;
    return copy;
  });
  return {
    activeId,
    metaUpdatedAt: conversations.metaUpdatedAt || 0,
    list,
    deletedMap: conversations._deletedMap || {},
  };
}

function writeConversationsBackup(
  conversations: ConversationsStore | null | undefined,
  streamingDraft: { content: string; updatedAt: number } | null = null,
): void {
  if (typeof localStorage === "undefined" || !conversations) return;
  try {
    const payload = buildBackupPayload(conversations, streamingDraft);
    localStorage.setItem(CONVERSATIONS_BACKUP_KEY, JSON.stringify(payload));
  } catch (e) {
    recordDiagnosticError("storage:writeBackup", e);
  }
}

export function sliceMessagesSafely(
  messages: ChatMessage[] | null | undefined,
  maxCount = MAX_MESSAGES,
): ChatMessage[] {
  if (!Array.isArray(messages) || messages.length <= maxCount) {
    return Array.isArray(messages) ? messages.slice() : [];
  }
  let startIdx = messages.length - maxCount;
  // Advance startIdx if it lands on a 'tool' message or an assistant tool_calls turn
  while (startIdx < messages.length) {
    const cur = messages[startIdx];
    if (
      cur &&
      (cur.role === "tool" ||
        (cur.role === "assistant" &&
          Array.isArray(cur.tool_calls) &&
          cur.tool_calls.length > 0))
    ) {
      startIdx++;
    } else {
      break;
    }
  }
  return messages.slice(startIdx);
}

function mergeDeletedMaps(
  a: Record<string, number> = {},
  b: Record<string, number> = {},
): Record<string, number> {
  const out: Record<string, number> = { ...a };
  const cutoff = Date.now() - TOMBSTONE_TTL_MS;
  for (const [id, ts] of Object.entries(b)) {
    if ((ts || 0) > (out[id] || 0)) out[id] = ts;
  }
  for (const [id, ts] of Object.entries(out)) {
    if (!ts || ts < cutoff) delete out[id];
  }
  return out;
}

function promoteStreamingDraft(conv: Conversation): {
  conv: Conversation;
  promoted: boolean;
} {
  if (!conv?.streamingDraft?.content) {
    return { conv, promoted: false };
  }
  const draftText = String(conv.streamingDraft.content).trim();
  const copy: Conversation = { ...conv };
  delete copy.streamingDraft;
  if (!draftText) return { conv: copy, promoted: false };

  const msgs = Array.isArray(copy.messages) ? copy.messages.slice() : [];
  msgs.push({
    role: "assistant",
    content: `${draftText}\n\n*(Response interrupted when switching views)*`,
  });
  copy.messages = sliceMessagesSafely(msgs, MAX_MESSAGES);
  copy.updatedAt = Math.max(
    copy.updatedAt || 0,
    conv.streamingDraft.updatedAt || Date.now(),
  );
  return { conv: copy, promoted: true };
}

function proposalStatusRank(
  status: "pending" | "applied" | "reverted" | undefined,
): number {
  if (status === "reverted") return 2;
  if (status === "applied") return 1;
  return 0;
}

function compareEqualTimestampBackup(
  backup: Conversation,
  synced: Conversation,
): { preferBackup: boolean; needsSync: boolean } {
  const bMsgs = Array.isArray(backup.messages) ? backup.messages : [];
  const sMsgs = Array.isArray(synced.messages) ? synced.messages : [];
  if (bMsgs.length !== sMsgs.length) {
    return { preferBackup: false, needsSync: false };
  }

  let backupHasRicherDetail = false;
  for (let i = 0; i < bMsgs.length; i++) {
    const bm = bMsgs[i];
    const sm = sMsgs[i];
    if (!bm || !sm) continue;

    // 1. Compare proposal state progression (pending < applied < reverted)
    if (bm.proposal && !sm.proposal) {
      return { preferBackup: true, needsSync: true };
    }
    if (!bm.proposal && sm.proposal) {
      return { preferBackup: false, needsSync: false };
    }
    if (bm.proposal && sm.proposal) {
      const bRank = proposalStatusRank(bm.proposal.status);
      const sRank = proposalStatusRank(sm.proposal.status);
      if (bRank !== sRank) {
        return { preferBackup: bRank > sRank, needsSync: bRank > sRank };
      }
      const bActNonPending = bm.proposal.actions.filter(
        (a) => a.status && a.status !== "pending",
      ).length;
      const sActNonPending = sm.proposal.actions.filter(
        (a) => a.status && a.status !== "pending",
      ).length;
      if (bActNonPending !== sActNonPending) {
        return {
          preferBackup: bActNonPending > sActNonPending,
          needsSync: bActNonPending > sActNonPending,
        };
      }
      if (
        bm.proposal.actions.some(
          (a, idx) => Boolean(a.undo) && !sm.proposal?.actions[idx]?.undo,
        )
      ) {
        backupHasRicherDetail = true;
      }
    }

    // 2. Detect un-trimmed local detail kept in backup vs slimmed sync copy
    if (
      (bm.reasoning_details && !sm.reasoning_details) ||
      (bm.thoughtSignature && !sm.thoughtSignature) ||
      (bm.reasoning?.length || 0) > (sm.reasoning?.length || 0) ||
      (bm.content?.length || 0) > (sm.content?.length || 0) ||
      (bm.steps?.length || 0) > (sm.steps?.length || 0)
    ) {
      backupHasRicherDetail = true;
    }
    if (!backupHasRicherDetail && bm.steps?.length && sm.steps?.length) {
      for (let j = 0; j < bm.steps.length; j++) {
        const bs = bm.steps[j];
        const ss = sm.steps[j];
        if (
          bs?.type === "tool" &&
          ss?.type === "tool" &&
          ((bs.undo && !ss.undo) ||
            (bs.result !== undefined && ss.result === undefined) ||
            (bs.args && !ss.args))
        ) {
          backupHasRicherDetail = true;
          break;
        }
      }
    }
    if (
      !backupHasRicherDetail &&
      bm.attachments?.length &&
      sm.attachments?.length
    ) {
      for (let j = 0; j < bm.attachments.length; j++) {
        const ba = bm.attachments[j];
        const sa = sm.attachments[j];
        if (
          ba &&
          sa &&
          ((!ba.ephemeral && sa.ephemeral) ||
            Boolean((ba.base64 || ba.dataUrl) && !(sa.base64 || sa.dataUrl)) ||
            (ba.text?.length || 0) > (sa.text?.length || 0))
        ) {
          backupHasRicherDetail = true;
          break;
        }
      }
    }
  }

  return { preferBackup: backupHasRicherDetail, needsSync: false };
}

function isNewerConv(
  candidate: Conversation,
  existing: Conversation | undefined,
): boolean {
  if (!existing) return true;
  const cTs = candidate.updatedAt || candidate.createdAt || 0;
  const eTs = existing.updatedAt || existing.createdAt || 0;
  if (cTs !== eTs) return cTs > eTs;
  const cLen = Array.isArray(candidate.messages)
    ? candidate.messages.length
    : 0;
  const eLen = Array.isArray(existing.messages) ? existing.messages.length : 0;
  if (cLen !== eLen) return cLen > eLen;
  return Boolean(candidate.streamingDraft && !existing.streamingDraft);
}

function reconcileConversations(
  syncedConvs: ConversationsStore | null,
  backup: BackupPayload | null,
  syncedDeletedMap: Record<string, number> = {},
  hasTombstones = false,
): ConversationsStore | null {
  const deletedMap = mergeDeletedMaps(
    syncedDeletedMap,
    backup?.deletedMap || {},
  );
  if (!syncedConvs && !backup) return null;

  const isDeleted = (c: Conversation) => {
    const delTs = deletedMap[c.id] || 0;
    const convTs = c.updatedAt || c.createdAt || 0;
    return delTs > 0 && delTs >= convTs;
  };

  if (!syncedConvs && backup) {
    const needsSyncIds: string[] = [];
    const list = (backup.list || [])
      .filter((c) => c?.id && !isDeleted(c))
      .slice(0, MAX_CONVERSATIONS)
      .map((c) => {
        const { conv } = promoteStreamingDraft(c);
        needsSyncIds.push(conv.id);
        return conv;
      });
    const activeId = list.some((c) => c.id === backup.activeId)
      ? backup.activeId
      : list[0]?.id || null;
    return {
      activeId,
      metaUpdatedAt: backup.metaUpdatedAt || Date.now(),
      list,
      _deletedMap: deletedMap,
      _needsSyncIds: needsSyncIds,
      _metaDirty: true,
    };
  }

  if (syncedConvs && !backup) {
    const list = (syncedConvs.list || [])
      .filter((c) => c?.id && !isDeleted(c))
      .slice(0, MAX_CONVERSATIONS);
    const activeId = list.some((c) => c.id === syncedConvs.activeId)
      ? syncedConvs.activeId
      : list[0]?.id || null;
    return {
      activeId,
      metaUpdatedAt: syncedConvs.metaUpdatedAt || 0,
      list,
      _deletedMap: deletedMap,
      _needsSyncIds: [],
      _metaDirty: false,
    };
  }

  if (!syncedConvs || !backup) return null;

  const needsSyncIds: string[] = [];
  let metaDirty = false;
  const byId = new Map<string, Conversation>();
  for (const sc of syncedConvs.list || []) {
    if (sc?.id) byId.set(sc.id, sc);
  }

  const syncedMetaTs = syncedConvs.metaUpdatedAt || 0;
  const backupMetaTs = backup.metaUpdatedAt || 0;

  for (const bc of backup.list || []) {
    if (!bc?.id) continue;
    const bcTs = bc.updatedAt || bc.createdAt || 0;
    if (isDeleted(bc)) {
      byId.delete(bc.id);
      continue;
    }
    const existing = byId.get(bc.id);
    if (existing) {
      if (isNewerConv(bc, existing)) {
        const { conv } = promoteStreamingDraft(bc);
        byId.set(conv.id, conv);
        needsSyncIds.push(conv.id);
      } else {
        const exTs = existing.updatedAt || existing.createdAt || 0;
        const bcLen = Array.isArray(bc.messages) ? bc.messages.length : 0;
        const exLen = Array.isArray(existing.messages)
          ? existing.messages.length
          : 0;
        if (bcTs === exTs && bcLen === exLen) {
          const tie = compareEqualTimestampBackup(bc, existing);
          if (tie.preferBackup) {
            const { conv } = promoteStreamingDraft(bc);
            byId.set(conv.id, conv);
            if (tie.needsSync) needsSyncIds.push(conv.id);
          }
        }
      }
    } else if (
      hasTombstones ||
      bcTs > syncedMetaTs ||
      (syncedConvs.list || []).length === 0
    ) {
      const { conv } = promoteStreamingDraft(bc);
      byId.set(conv.id, conv);
      needsSyncIds.push(conv.id);
      metaDirty = true;
    }
  }

  for (const [id, conv] of byId.entries()) {
    if (isDeleted(conv)) {
      byId.delete(id);
    }
  }

  const preferBackupOrder = backupMetaTs > syncedMetaTs;
  const primaryOrder = (preferBackupOrder ? backup.list : syncedConvs.list)
    .map((c) => c?.id)
    .filter((id): id is string => Boolean(id));

  const ordered: Conversation[] = [];
  const seen = new Set<string>();
  for (const id of primaryOrder) {
    const conv = byId.get(id);
    if (!seen.has(id) && conv) {
      seen.add(id);
      ordered.push(conv);
    }
  }
  for (const [id, conv] of byId.entries()) {
    if (!seen.has(id)) {
      seen.add(id);
      ordered.push(conv);
    }
  }

  const list = ordered.slice(0, MAX_CONVERSATIONS);
  const preferredActive = preferBackupOrder
    ? backup.activeId
    : syncedConvs.activeId;
  const activeId = list.some((c) => c.id === preferredActive)
    ? preferredActive
    : list[0]?.id || null;

  if (preferBackupOrder) metaDirty = true;

  return {
    activeId,
    metaUpdatedAt: Math.max(syncedMetaTs, backupMetaTs),
    list,
    _deletedMap: deletedMap,
    _needsSyncIds: needsSyncIds,
    _metaDirty: metaDirty,
  };
}

function parseLegacyConversations(
  parsed: Record<string, unknown> | null,
): ConversationsStore | null {
  if (!parsed) return null;
  const rawConvs = parsed[CONVERSATIONS_KEY] as
    | Partial<ConversationsStore>
    | undefined;
  if (rawConvs && Array.isArray(rawConvs.list)) {
    return {
      activeId: rawConvs.activeId || null,
      metaUpdatedAt: rawConvs.metaUpdatedAt || 0,
      list: rawConvs.list,
    };
  }
  const oldConv = parsed[OLD_CONV_KEY];
  if (Array.isArray(oldConv) && oldConv.length > 0) {
    return {
      activeId: "conv_migrated",
      metaUpdatedAt: Date.now(),
      list: [
        {
          id: "conv_migrated",
          title: "Previous Chat",
          createdAt: Date.now(),
          updatedAt: Date.now(),
          messages: sliceMessagesSafely(oldConv as ChatMessage[], MAX_MESSAGES),
        },
      ],
    };
  }
  return null;
}

async function persistKeyedMeta(
  pluginAPI: StoragePluginAPI,
  conversations: ConversationsStore,
): Promise<void> {
  const metaPayload = {
    activeId: conversations.activeId || null,
    metaUpdatedAt: conversations.metaUpdatedAt || Date.now(),
    order: (conversations.list || []).map((c) => c.id),
  };
  await pluginAPI.persistDataSynced(JSON.stringify(metaPayload), CONV_META_KEY);
}

export async function loadConversations(
  rawPluginAPI: StorageInput,
): Promise<ConversationsStore | null> {
  const pluginAPI = toStorageApi(rawPluginAPI);
  const backup = readConversationsBackup();
  try {
    if (supportsKeyedSync(pluginAPI)) {
      const [keys, metaRaw] = await Promise.all([
        pluginAPI.listSyncedDataKeys(CONV_KEY_PREFIX),
        pluginAPI.loadSyncedData(CONV_META_KEY),
      ]);

      let meta: {
        activeId?: string | null;
        metaUpdatedAt?: number;
        order?: string[];
      } | null = null;
      if (metaRaw) {
        try {
          const parsedMeta: unknown = JSON.parse(metaRaw);
          const validated = StoredConvMetaSchema.safeParse(parsedMeta);
          if (validated.success) {
            meta = parsedMeta as {
              activeId?: string | null;
              metaUpdatedAt?: number;
              order?: string[];
            };
          } else {
            recordDiagnosticError(
              "storage:validateConvMeta",
              "Invalid conversation metadata shape",
            );
          }
        } catch (e) {
          recordDiagnosticError("storage:parseConvMeta", e);
        }
      }

      if ((!keys || keys.length === 0) && !meta) {
        const legacyRaw = await pluginAPI.loadSyncedData();
        let legacyParsed: Record<string, unknown> | null = null;
        if (legacyRaw) {
          try {
            legacyParsed = JSON.parse(legacyRaw) as Record<string, unknown>;
          } catch (e) {
            recordDiagnosticError("storage:parseLegacyConvs", e);
          }
        }
        const legacyConvs = parseLegacyConversations(legacyParsed);
        if (legacyConvs) {
          const migrated = reconcileConversations(legacyConvs, backup);
          if (migrated) {
            migrated._needsSyncIds = migrated.list.map((c) => c.id);
            migrated._metaDirty = true;
            await withStorageLock(async () => {
              for (const c of migrated.list) {
                await pluginAPI.persistDataSynced(
                  JSON.stringify(sanitizeConversationForSync(c)),
                  CONV_KEY_PREFIX + c.id,
                );
              }
              await persistKeyedMeta(pluginAPI, migrated);
              if (
                legacyParsed &&
                (legacyParsed[CONVERSATIONS_KEY] || legacyParsed[OLD_CONV_KEY])
              ) {
                delete legacyParsed[CONVERSATIONS_KEY];
                delete legacyParsed[OLD_CONV_KEY];
                await pluginAPI.persistDataSynced(JSON.stringify(legacyParsed));
              }
            });
            migrated._needsSyncIds = [];
            migrated._metaDirty = false;
            writeConversationsBackup(migrated);
            return migrated;
          }
        }
        const localOnly = reconcileConversations(null, backup);
        if (localOnly) writeConversationsBackup(localOnly);
        return localOnly;
      }

      const rawItems = await Promise.all(
        (keys || []).map((k) => pluginAPI.loadSyncedData(k).catch(() => null)),
      );
      const deletedMap: Record<string, number> = {};
      const byId = new Map<string, Conversation>();
      for (const rawItem of rawItems) {
        if (!rawItem) continue;
        try {
          const parsedItem: unknown = JSON.parse(rawItem);
          const validated = StoredConvItemSchema.safeParse(parsedItem);
          if (!validated.success) {
            recordDiagnosticError(
              "storage:validateConvItem",
              "Invalid stored conversation item",
            );
            continue;
          }
          const item = parsedItem as Conversation & {
            deleted?: boolean;
          };
          if (!item?.id) continue;
          if (item.deleted) {
            deletedMap[item.id] = item.updatedAt || 0;
          } else {
            byId.set(item.id, item);
          }
        } catch (e) {
          recordDiagnosticError("storage:parseConvItem", e);
        }
      }

      const ordered: Conversation[] = [];
      const seen = new Set<string>();
      if (meta && Array.isArray(meta.order)) {
        for (const id of meta.order) {
          const conv = byId.get(id);
          if (!seen.has(id) && conv) {
            seen.add(id);
            ordered.push(conv);
          }
        }
      }
      const extras: Conversation[] = [];
      for (const [id, conv] of byId.entries()) {
        if (!seen.has(id)) extras.push(conv);
      }
      extras.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      const syncedConvs: ConversationsStore = {
        activeId: meta?.activeId || null,
        metaUpdatedAt: meta?.metaUpdatedAt || 0,
        list: [...ordered, ...extras],
      };

      const reconciled = reconcileConversations(
        syncedConvs,
        backup,
        deletedMap,
        true,
      );
      if (reconciled) writeConversationsBackup(reconciled);
      return reconciled;
    }

    const raw = await pluginAPI.loadSyncedData();
    let parsed: Record<string, unknown> | null = null;
    if (raw) {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    }
    const legacyConvs = parseLegacyConversations(parsed);
    const reconciled = reconcileConversations(legacyConvs, backup);
    if (reconciled) writeConversationsBackup(reconciled);
    return reconciled;
  } catch (e) {
    console.error("[AI] loadConversations error:", e);
  }
  const fallback = reconcileConversations(null, backup);
  return fallback;
}

export function saveConversationsSyncBackup(
  conversations: ConversationsStore | null | undefined,
  currentMessages: ChatMessage[],
  tokenStats: TokenStats,
  turnActions: string[] = [],
  streamingDraft: { content: string; updatedAt: number } | null = null,
): void {
  if (!conversations) return;
  const active = conversations.list.find(
    (c) => c.id === conversations.activeId,
  );
  if (active) {
    const prevLen = Array.isArray(active.messages) ? active.messages.length : 0;
    const nextMessages = sliceMessagesSafely(currentMessages, MAX_MESSAGES);
    active.messages = nextMessages;
    if (streamingDraft !== null || nextMessages.length !== prevLen) {
      active.updatedAt = Date.now();
    }
    active.tokenStats = { ...tokenStats };
    active.modifiedTurnItems = turnActions.slice();
  }
  writeConversationsBackup(conversations, streamingDraft);
}

export async function saveConversations(
  rawPluginAPI: StorageInput,
  conversations: ConversationsStore | null | undefined,
  currentMessages: ChatMessage[],
  tokenStats: TokenStats,
  turnActions: string[] = [],
  options: SaveConversationsOptions = {},
): Promise<void> {
  if (!conversations) return;
  const pluginAPI = toStorageApi(rawPluginAPI);
  const {
    dirtyIds = null,
    deletedIds = [],
    metaDirty = false,
    streamingDraft = null,
    targetId = null,
    sync = true,
  } = options;

  const target = conversations.list.find(
    (c) => c.id === (targetId || conversations.activeId),
  );
  const shouldUpdateTarget =
    target && (dirtyIds === null || dirtyIds.includes(target.id));
  if (shouldUpdateTarget) {
    target.messages = sliceMessagesSafely(currentMessages, MAX_MESSAGES);
    target.updatedAt = Date.now();
    target.tokenStats = { ...tokenStats };
    target.modifiedTurnItems = turnActions.slice();
  }

  if (deletedIds.length > 0) {
    if (!conversations._deletedMap) conversations._deletedMap = {};
    const now = Date.now();
    for (const delId of deletedIds) {
      conversations._deletedMap[delId] = now;
    }
  }
  if (metaDirty || deletedIds.length > 0) {
    conversations.metaUpdatedAt = Date.now();
  }

  writeConversationsBackup(conversations, streamingDraft);

  // Local-only save: the backup above is enough; append nothing to SuperSync.
  if (!sync || !isConversationSyncEnabled()) return;

  const idsToWrite = new Set(
    Array.isArray(dirtyIds) ? dirtyIds : target ? [target.id] : [],
  );
  const convSnapshots: Array<{ key: string; payload: string }> = [];
  for (const id of idsToWrite) {
    const conv = conversations.list.find((c) => c.id === id);
    if (conv) {
      convSnapshots.push({
        key: CONV_KEY_PREFIX + conv.id,
        payload: JSON.stringify(sanitizeConversationForSync(conv)),
      });
    }
  }
  const delSnapshots = deletedIds.map((id) => ({
    key: CONV_KEY_PREFIX + id,
    payload: JSON.stringify({ id, deleted: true, updatedAt: Date.now() }),
  }));
  const shouldWriteMeta = Boolean(metaDirty || deletedIds.length > 0);
  const metaSnapshot = shouldWriteMeta
    ? JSON.stringify({
        activeId: conversations.activeId || null,
        metaUpdatedAt: conversations.metaUpdatedAt || Date.now(),
        order: (conversations.list || []).map((c) => c.id),
      })
    : null;

  return withStorageLock(async () => {
    try {
      for (const item of convSnapshots) {
        await pluginAPI.persistDataSynced(item.payload, item.key);
      }
      for (const del of delSnapshots) {
        await pluginAPI.persistDataSynced(del.payload, del.key);
      }
      if (metaSnapshot) {
        await pluginAPI.persistDataSynced(metaSnapshot, CONV_META_KEY);
      }
    } catch (e) {
      recordDiagnosticError("storage:saveConversations", e);
      console.warn("[AI] saveConversations error:", e);
    }
  });
}

export function findEvictionCandidate(
  convs: ConversationsStore | null | undefined,
): Conversation | null {
  const list = convs?.list;
  if (!Array.isArray(list) || list.length === 0) return null;
  let best: Conversation | null = null;
  let bestTs = Infinity;
  const activeId = list.length > 1 ? convs?.activeId : null;
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (!c) continue;
    if (activeId && c.id === activeId) continue;
    const ts = c.updatedAt || c.createdAt || 0;
    // Use <= so ties break deterministically toward the last index in list.
    if (best === null || ts <= bestTs) {
      best = c;
      bestTs = ts;
    }
  }
  return best ?? list[list.length - 1] ?? null;
}

export function createConversation(
  titleOrConvs: string | ConversationsStore = "New Chat",
  maybeTitle?: string,
): Conversation {
  const title =
    typeof titleOrConvs === "string" ? titleOrConvs : maybeTitle || "New Chat";
  const convs =
    typeof titleOrConvs === "object" && titleOrConvs ? titleOrConvs : null;
  if (convs) {
    if (!convs.list) convs.list = [];
    if (convs.list.length >= MAX_CONVERSATIONS) {
      const victim = findEvictionCandidate(convs);
      if (victim) {
        const idx = convs.list.indexOf(victim);
        if (idx >= 0) convs.list.splice(idx, 1);
        if (victim.id) {
          const evictedId = victim.id;
          if (!convs._deletedMap) convs._deletedMap = {};
          convs._deletedMap[evictedId] = Date.now();
          if (!convs._pendingEvictedIds) convs._pendingEvictedIds = [];
          convs._pendingEvictedIds.push(evictedId);
        }
      }
    }
  }
  const conv: Conversation = {
    id: `conv_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    title,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    messages: [],
    tokenStats: {
      promptTokens: 0,
      completionTokens: 0,
      cachedTokens: 0,
      totalTokens: 0,
      lastTurnCost: null,
      sessionCost: null,
    },
    modifiedTurnItems: [],
  };
  if (convs) {
    convs.list.unshift(conv);
    convs.activeId = conv.id;
    convs.metaUpdatedAt = Date.now();
  }
  return conv;
}
