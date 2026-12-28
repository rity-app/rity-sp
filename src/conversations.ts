// ==================== CONVERSATION & MESSAGE MUTATION HELPERS ====================
import type {
  Attachment,
  ChatMessage,
  Conversation,
  ConversationsStore,
  TurnStep,
  UndoPayload,
} from "./types.ts";

export interface UndoableStepRef {
  step: Extract<TurnStep, { type: "tool" }>;
  payload: UndoPayload;
}

export function pruneOrphanedToolMessages(list: ChatMessage[]): ChatMessage[] {
  const presentToolCallIds = new Set<string>();
  for (const m of list) {
    if (m && m.role === "tool" && m.tool_call_id) {
      presentToolCallIds.add(m.tool_call_id);
    }
  }
  const validCallIds = new Set<string>();
  const out: ChatMessage[] = [];
  for (const m of list) {
    if (!m) continue;
    if (
      m.role === "assistant" &&
      Array.isArray(m.tool_calls) &&
      m.tool_calls.length > 0
    ) {
      // Drop leading assistant tool_calls (no preceding user turn) or tool_calls with no matching tool response
      const hasPrecedingTurn = out.some(
        (prev) => prev.role === "user" || prev.role === "tool",
      );
      const hasMatchingToolResult = m.tool_calls.every((tc) =>
        Boolean(tc?.id && presentToolCallIds.has(tc.id)),
      );
      if (!hasPrecedingTurn || !hasMatchingToolResult) {
        continue;
      }
      for (const tc of m.tool_calls) {
        if (tc?.id) validCallIds.add(tc.id);
      }
      out.push(m);
    } else if (m.role === "tool") {
      if (m.tool_call_id && validCallIds.has(m.tool_call_id)) {
        out.push(m);
      }
    } else {
      out.push(m);
    }
  }
  return out;
}

export function collectUndoableStepsFromMessages(
  removedMessages: ChatMessage[] | null | undefined,
): UndoableStepRef[] {
  const undoable: UndoableStepRef[] = [];
  for (const m of removedMessages || []) {
    if (m?.role !== "assistant" || !Array.isArray(m.steps)) continue;
    for (const step of m.steps) {
      if (step?.type !== "tool" || step._reverted) continue;
      const resObj =
        step.result && typeof step.result === "object"
          ? (step.result as Record<string, unknown>)
          : null;
      const isErr = step.ok === false || Boolean(resObj?.error);
      const payload =
        step.undo || (!isErr && (resObj?._undo as UndoPayload | null)) || null;
      if (!isErr && payload) {
        undoable.push({ step, payload });
      }
    }
  }
  return undoable;
}

export function preserveInMemoryAttachments(
  prevMsgs: ChatMessage[],
  nextMsgs: ChatMessage[],
): ChatMessage[] {
  const byId = new Map<string, Attachment>();
  for (const m of prevMsgs) {
    if (!m?.attachments?.length) continue;
    for (const att of m.attachments) {
      if (att?.id && !att.ephemeral && (att.base64 || att.dataUrl)) {
        byId.set(att.id, att);
      }
    }
  }
  if (byId.size === 0) return nextMsgs;

  return nextMsgs.map((m) => {
    if (!m?.attachments?.length) return m;
    let changed = false;
    const restored = m.attachments.map((att) => {
      if (!att?.id || (!att.ephemeral && (att.base64 || att.dataUrl))) {
        return att;
      }
      const prev = byId.get(att.id);
      if (!prev) return att;
      changed = true;
      const next: Attachment = { ...att };
      delete next.ephemeral;
      if (prev.base64) next.base64 = prev.base64;
      if (prev.dataUrl) next.dataUrl = prev.dataUrl;
      if (prev.text && !next.text) next.text = prev.text;
      return next;
    });
    return changed ? { ...m, attachments: restored } : m;
  });
}

export function findRerunUserIndex(
  messages: ChatMessage[],
  idx: number,
): number {
  if (!messages[idx]) return -1;
  if (messages[idx].role === "user") return idx;
  for (let i = idx - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      return i;
    }
  }
  return -1;
}

export function renameConversationInStore(
  convs: ConversationsStore | null | undefined,
  convId: string,
  newTitle: string,
): boolean {
  if (!convs) return false;
  const target = convs.list.find((c) => c.id === convId);
  if (!target) return false;
  const trimmed = String(newTitle || "")
    .trim()
    .slice(0, 48);
  if (!trimmed || trimmed === target.title) return false;
  target.title = trimmed;
  target.updatedAt = Date.now();
  convs.metaUpdatedAt = Date.now();
  return true;
}

export function switchConversationInStore(
  convs: ConversationsStore | null | undefined,
  nextId: string,
): { prevId: string | null; next: Conversation | null } | null {
  if (!convs || convs.activeId === nextId) return null;
  const prevId = convs.activeId;
  convs.activeId = nextId;
  convs.metaUpdatedAt = Date.now();
  const next = convs.list.find((c) => c.id === nextId) || null;
  return { prevId, next };
}

export function closeConversationInStore(
  convs: ConversationsStore | null | undefined,
  id: string,
): { prevActiveId: string | null; nextActive: Conversation | null } | null {
  if (!convs || convs.list.length <= 1) return null;
  const idx = convs.list.findIndex((c) => c.id === id);
  if (idx === -1) return null;

  const prevActiveId = convs.activeId;
  convs.list.splice(idx, 1);
  convs.metaUpdatedAt = Date.now();
  let nextActive: Conversation | null = null;
  if (convs.activeId === id) {
    const nextIdx = Math.max(0, idx - 1);
    nextActive = convs.list[nextIdx] || null;
    if (nextActive) {
      convs.activeId = nextActive.id;
    }
  }
  return { prevActiveId, nextActive };
}

export interface MergedSyncedConversations {
  conversations: ConversationsStore;
  activeUpdated: boolean;
  listChanged: boolean;
}

export function mergeSyncedConversations(
  prevConvs: ConversationsStore | null | undefined,
  prevActiveMsgs: ChatMessage[],
  synced: ConversationsStore,
): MergedSyncedConversations {
  if (!prevConvs) {
    return {
      conversations: synced,
      activeUpdated: true,
      listChanged: true,
    };
  }

  const prevById = new Map<string, Conversation>();
  for (const c of prevConvs.list) {
    if (c?.id) prevById.set(c.id, c);
  }

  const prevActiveId = prevConvs.activeId;
  let listChanged = false;
  let activeUpdated = false;
  const mergedIds = new Set<string>();
  const mergedList: Conversation[] = [];

  for (const loaded of synced.list) {
    if (!loaded?.id) continue;
    mergedIds.add(loaded.id);
    const inMemory = prevById.get(loaded.id);
    if (!inMemory) {
      mergedList.push(loaded);
      listChanged = true;
      continue;
    }

    const inMemTs = inMemory.updatedAt || inMemory.createdAt || 0;
    const loadedTs = loaded.updatedAt || loaded.createdAt || 0;
    if (inMemTs >= loadedTs) {
      mergedList.push(inMemory);
    } else {
      const sourcePrev =
        loaded.id === prevActiveId && prevActiveMsgs.length > 0
          ? prevActiveMsgs
          : inMemory.messages || [];
      const nextConv =
        sourcePrev.length > 0 && loaded.messages.length > 0
          ? {
              ...loaded,
              messages: preserveInMemoryAttachments(
                sourcePrev,
                loaded.messages,
              ),
            }
          : loaded;
      mergedList.push(nextConv);
      listChanged = true;
      if (loaded.id === prevActiveId) {
        activeUpdated = true;
      }
    }
  }

  const prevMetaTs = prevConvs.metaUpdatedAt || 0;
  const syncedMetaTs = synced.metaUpdatedAt || 0;
  const syncedDeleted = synced._deletedMap || {};
  for (const inMemory of prevConvs.list) {
    if (!inMemory?.id || mergedIds.has(inMemory.id)) continue;
    const inMemTs = inMemory.updatedAt || inMemory.createdAt || 0;
    const deletedTs = syncedDeleted[inMemory.id] || 0;
    if (deletedTs > 0 && deletedTs >= inMemTs) continue;
    if (inMemTs > syncedMetaTs) {
      mergedIds.add(inMemory.id);
      mergedList.push(inMemory);
    }
  }

  if (
    !listChanged &&
    (mergedList.length !== prevConvs.list.length ||
      prevConvs.list.some((c) => c?.id && !mergedIds.has(c.id)))
  ) {
    listChanged = true;
  }

  const prevActiveStillExists = Boolean(
    prevActiveId && mergedIds.has(prevActiveId),
  );
  const syncedActiveExists = Boolean(
    synced.activeId && mergedIds.has(synced.activeId),
  );

  let nextActiveId: string | null = prevActiveStillExists
    ? prevActiveId
    : syncedActiveExists
      ? synced.activeId
      : mergedList[0]?.id || null;

  if (
    prevActiveStillExists &&
    syncedMetaTs > prevMetaTs &&
    syncedActiveExists &&
    synced.activeId !== prevActiveId
  ) {
    nextActiveId = synced.activeId;
  }

  if (nextActiveId !== prevActiveId) {
    activeUpdated = true;
    listChanged = true;
  }

  return {
    conversations: {
      ...synced,
      activeId: nextActiveId,
      metaUpdatedAt: Math.max(prevMetaTs, syncedMetaTs),
      list: mergedList,
    },
    activeUpdated,
    listChanged,
  };
}
