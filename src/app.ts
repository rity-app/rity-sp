import { mount, unmount } from "svelte";
import {
  type AgentEvent,
  autoNameConv,
  buildContextSnapshot,
  getLlmMessages,
  restoreStats,
  runAgentTurn,
  runCompactTurn,
} from "./agent.ts";
import {
  type HostActiveRun,
  type HostToIframeMsg,
  isHostBridgeMessage,
} from "./bridge.ts";
import App from "./components/App.svelte";
import { inferProvider, MAX_CONVERSATIONS, PROVIDERS } from "./config.ts";
import {
  closeConversationInStore,
  collectUndoableStepsFromMessages,
  findRerunUserIndex,
  mergeSyncedConversations,
  pruneOrphanedToolMessages,
  renameConversationInStore,
  switchConversationInStore,
} from "./conversations.ts";
import { setDayContext } from "./date.ts";
import {
  fingerprintSecret,
  ingestHostDiagnosticLogs,
  installGlobalErrorCapture,
  logDiagnostic,
  recordBridgeDiagnosticState,
  recordDiagnosticError,
} from "./diagnostics.ts";
import {
  createSpHostAdapter,
  getActiveHost,
  type HostAdapter,
  setActiveHost,
} from "./host-adapter.ts";
import {
  type McpInvokeFn,
  type McpStdioSessionBridge,
  setMcpInvoke,
  setMcpStdioSession,
  syncMcpServers,
} from "./mcp.ts";
import { type MergeResult, mergeImportedConversations } from "./sessions.ts";
import { resolveSlashCommand } from "./skills.ts";
import {
  type AppControllerActions,
  openDebugViewer,
  postToHost,
  type StreamingRunView,
  setInspectorOpen,
  showSnack,
  ui,
} from "./state.svelte.ts";
import {
  consumePendingAction,
  createConversation,
  findEvictionCandidate,
  loadConfig,
  loadConversations,
  loadMemory,
  type PendingActionPayload,
  saveConversations,
  saveConversationsSyncBackup,
  saveMemory,
} from "./storage.ts";
import {
  executeTool,
  revertToolAction,
  setActiveTaskId,
  setMemoryAccessor,
} from "./tools.ts";
import type {
  AgentMode,
  Attachment,
  ChatMessage,
  ConversationsStore,
  McpServerStatus,
  PluginConfig,
  ProposedAction,
  UndoPayload,
} from "./types.ts";

type HostStatePayload = Extract<HostToIframeMsg, { type: "host-state" }>;

interface ExtendedAgentEvent extends AgentEvent {
  skipped?: boolean;
  beforeTokens?: number;
  afterTokens?: number;
  mcpSummary?: McpServerStatus[];
}

let activeAbortController: AbortController | null = null;
let appHostAdapter: HostAdapter | null = null;
let dataChangedTimer: ReturnType<typeof setTimeout> | null = null;
let lastDataChangedRefreshAt = 0;
let queuedPendingAction: PendingActionPayload | null = null;
let lastTurnHadErrorOrAbort = false;
const DATA_CHANGED_THROTTLE_MS = 10_000;
let streamingDraftText = "";
let lastDraftBackupAt = 0;
let pendingStreamRun: StreamingRunView | null = null;
let streamRafId: number | null = null;
let secretReqSeq = 0;
const pendingSecretRequests = new Map<
  string,
  {
    resolve: (value: string | null) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }
>();

function requestHostSecret(
  op: "get" | "set" | "delete",
  key: string,
  value?: string,
): Promise<string | null> {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const requestId = `sec_${Date.now()}_${++secretReqSeq}`;
    const timer = setTimeout(() => {
      pendingSecretRequests.delete(requestId);
      recordDiagnosticError("bridge:secret", `Host secret ${op} timed out`, {
        op,
        key,
        durationMs: Date.now() - startedAt,
      });
      reject(new Error(`Host secret ${op} timed out`));
    }, 5000);
    pendingSecretRequests.set(requestId, {
      resolve: (res) => {
        logDiagnostic("debug", "bridge:secret", `secret:${op} ok`, {
          op,
          key,
          durationMs: Date.now() - startedAt,
          ...(op === "get" || op === "set"
            ? { keyInfo: fingerprintSecret(op === "set" ? value : res) }
            : {}),
        });
        resolve(res);
      },
      reject: (err) => {
        recordDiagnosticError("bridge:secret", err, {
          op,
          key,
          durationMs: Date.now() - startedAt,
        });
        reject(err);
      },
      timer,
    });
    const sent = postToHost({
      type: "secret-request",
      requestId,
      op,
      key,
      ...(value !== undefined ? { value } : {}),
    });
    if (!sent) {
      clearTimeout(timer);
      pendingSecretRequests.delete(requestId);
      recordDiagnosticError("bridge:secret", "Host bridge unavailable", {
        op,
        key,
      });
      reject(new Error("Host bridge unavailable"));
    }
  });
}
let hasBootstrapped = false;
let embeddedMounted = false;
let handshakeResolve: ((data: HostStatePayload | null) => void) | null = null;

function cancelPendingStreamRaf(): void {
  if (streamRafId !== null && typeof cancelAnimationFrame === "function") {
    cancelAnimationFrame(streamRafId);
  }
  streamRafId = null;
  pendingStreamRun = null;
}

function scheduleStreamDeltaUpdate(next: StreamingRunView): void {
  pendingStreamRun = next;
  if (typeof requestAnimationFrame !== "function") {
    ui.streamingRun = pendingStreamRun;
    pendingStreamRun = null;
    return;
  }
  if (streamRafId === null) {
    streamRafId = requestAnimationFrame(() => {
      streamRafId = null;
      if (pendingStreamRun) {
        ui.streamingRun = pendingStreamRun;
        pendingStreamRun = null;
      }
    });
  }
}

function maybeBridgeHostSecrets(adapter: HostAdapter): HostAdapter {
  if (adapter.secretsAvailable || !ui.hostAvailable || !adapter.rawPluginApi) {
    return adapter;
  }
  const raw = adapter.rawPluginApi;
  if (
    typeof raw.getSecret === "function" &&
    typeof raw.setSecret === "function"
  ) {
    return adapter;
  }
  return {
    ...adapter,
    secretsAvailable: true,
    secrets: {
      get: (key: string) => requestHostSecret("get", key),
      set: async (key: string, value: string) => {
        await requestHostSecret("set", key, value);
      },
      delete: async (key: string) => {
        await requestHostSecret("delete", key);
      },
    },
  };
}

function getAppHostAdapter(): HostAdapter {
  const active = getActiveHost();
  const base = active ?? appHostAdapter ?? createSpHostAdapter(PluginAPI);
  const resolved = maybeBridgeHostSecrets(base);
  appHostAdapter = resolved;
  if (resolved !== base) {
    setActiveHost(resolved);
  }
  return resolved;
}

function clearEmbeddedRefsIfIdle(): void {
  if (
    !hasBootstrapped &&
    !embeddedMounted &&
    !activeAbortController &&
    !ui.isProcessing
  ) {
    setMcpInvoke(null);
    setMcpStdioSession(null);
    appHostAdapter = null;
    setActiveHost(null);
  }
}

function syncMessagesSignalFromActive(): void {
  const convs = ui.conversations;
  if (!convs) return;
  const active = convs.list.find((c) => c.id === convs.activeId);
  ui.messages =
    active && Array.isArray(active.messages) ? active.messages.slice() : [];
}

function notifyConversationsUpdated(): void {
  const convs = ui.conversations;
  if (convs) {
    ui.conversations = { ...convs, list: convs.list.slice() };
  }
}

function flushSyncBackup(draftText: string | null = null): void {
  const convs = ui.conversations;
  if (!convs) return;
  const draft = draftText?.trim()
    ? { content: draftText, updatedAt: Date.now() }
    : null;
  saveConversationsSyncBackup(
    convs,
    ui.messages,
    ui.tokenStats,
    ui.turnActions,
    draft,
  );
}

function checkConfigReady(
  cfg: PluginConfig | null,
): { ok: true } | { ok: false; reason: string } {
  if (!cfg) {
    return { ok: false, reason: "Configure your provider in Settings." };
  }
  const provider = inferProvider(cfg);
  const needsKey = PROVIDERS[provider]?.requiresApiKey !== false;
  if (needsKey && !cfg.apiKey) {
    return { ok: false, reason: "Configure your API key in Settings." };
  }
  if (!cfg.model || !String(cfg.model).trim()) {
    return { ok: false, reason: "Select a model in Settings." };
  }
  return { ok: true };
}

function reportConfigNotReady(action: string, reason: string): void {
  ui.configWarning = true;
  logDiagnostic("warn", "ui:blocked", `Blocked ${action}: ${reason}`, {
    action,
    reason: reason.includes("model") ? "missing-model" : "missing-api-key",
  });
  showSnack(reason, "ERROR");
}

async function buildContext(): Promise<void> {
  const snap = await buildContextSnapshot(getAppHostAdapter(), {
    currentTaskId: ui.currentTaskId,
  });
  ui.cachedSelectedTask = snap.selectedTask;
  ui.cachedActiveWorkContext = snap.activeWorkContext || null;
  ui.totalActiveTaskCount = snap.totalActiveTaskCount;
  ui.cachedActiveTasks = snap.activeTasks || [];
}

async function refreshDayFromHost(): Promise<void> {
  try {
    const dayCtx = await getAppHostAdapter().workspace.getDayContext();
    if (dayCtx) setDayContext(dayCtx);
  } catch {}
}

async function persistActiveMessages(): Promise<void> {
  const convs = ui.conversations;
  const convId = convs?.activeId;
  if (!convId || !convs) return;
  const active = convs.list.find((c) => c.id === convId);
  if (active) active.messages = ui.messages.slice();
  await saveConversations(
    getAppHostAdapter(),
    convs,
    ui.messages,
    ui.tokenStats,
    ui.turnActions,
    { targetId: convId, dirtyIds: [convId] },
  );
  syncMessagesSignalFromActive();
  notifyConversationsUpdated();
}

async function maybeRevertDeletedTurnActions(
  removedMessages: ChatMessage[],
): Promise<boolean> {
  const undoable = collectUndoableStepsFromMessages(removedMessages);
  if (undoable.length === 0) return true;

  const count = undoable.length;
  const label = count === 1 ? "1 task change" : `${count} task changes`;
  let shouldRevert = false;
  const host = getAppHostAdapter();
  const rawApi = host.rawPluginApi;
  if (rawApi && typeof rawApi.openDialog === "function") {
    const res = await rawApi.openDialog({
      title: "Revert Local Task Changes?",
      htmlContent: `<p>The deleted turn(s) made <strong>${label}</strong> in Super Productivity.</p><p>Would you also like to revert those changes?</p>`,
      buttons: [
        { label: "Cancel" },
        { label: "Delete Only" },
        { label: "Revert & Delete", color: "warn", raised: true },
      ],
    });
    if (!res || res === "Cancel") return false;
    shouldRevert = res === "Revert & Delete";
  } else if (host.ui.confirm) {
    shouldRevert = await host.ui.confirm(
      "Revert Local Task Changes?",
      `<p>The deleted turn(s) made <strong>${label}</strong> in Super Productivity.</p><p>Would you also like to revert those changes?</p>`,
      "Revert & Delete",
    );
  } else if (typeof globalThis.confirm === "function") {
    shouldRevert = globalThis.confirm(
      `The deleted turn(s) made ${label} in Super Productivity. Also revert those local task changes?`,
    );
  }
  if (!shouldRevert) return true;

  let reverted = 0;
  for (let i = undoable.length - 1; i >= 0; i--) {
    const item = undoable[i];
    if (!item) continue;
    const ok = await revertToolAction(item.payload, host);
    if (ok) {
      item.step._reverted = true;
      reverted++;
    }
  }
  if (reverted > 0) {
    await buildContext();
    showSnack(`Reverted ${reverted} task change${reverted === 1 ? "" : "s"}`);
  }
  return true;
}

function formatPendingActionPrompt(
  pending: PendingActionPayload,
): string | null {
  if (pending.prompt) {
    const prefix = pending.taskId ? `[Task ID: ${pending.taskId}]\n` : "";
    return `${prefix}${pending.prompt}`;
  }
  if (pending.type === "quick_start") {
    return "Review my tasks for today, check my schedule, and pick the single best next step.";
  }
  if (pending.type === "unstick" && pending.taskId) {
    return `Help me get unstuck on task ${pending.taskId}. Pinpoint what is blocking progress and suggest one concrete low-friction first step.`;
  }
  return null;
}

function getSafePendingActionMode(
  pending: PendingActionPayload,
): AgentMode | null {
  // Never escalate ASK ("plan") to AUTO ("build") from a pending action.
  return pending.mode === "plan" ? "plan" : null;
}

function flushQueuedPendingAction(): void {
  if (!queuedPendingAction || ui.isProcessing) return;
  const next = queuedPendingAction;
  queuedPendingAction = null;
  const prompt = formatPendingActionPrompt(next);
  if (!prompt) return;
  if (ui.errorBanner || lastTurnHadErrorOrAbort) {
    ui.composerDraft = prompt;
    showSnack("Previous turn stopped. Action placed in composer.", "INFO");
    return;
  }
  const safeMode = getSafePendingActionMode(next);
  void sendMessage(prompt, null, safeMode);
}

function handleAgentUiEvent(ev: ExtendedAgentEvent): void {
  if (!ev) return;
  const convs = ui.conversations;
  const isActiveConv = !ev.convId || ev.convId === convs?.activeId;

  switch (ev.type) {
    case "turn-started": {
      lastTurnHadErrorOrAbort = false;
      if (isActiveConv && Array.isArray(ev.messages)) {
        const active = convs?.list.find((c) => c.id === ev.convId);
        if (active) {
          active.messages = ev.messages;
          if (ev.title) active.title = ev.title;
          if (ev.updatedAt) active.updatedAt = ev.updatedAt;
        }
        ui.messages = ev.messages.slice();
        notifyConversationsUpdated();
      }
      break;
    }

    case "thinking":
      if (!isActiveConv) break;
      cancelPendingStreamRaf();
      if (Array.isArray(ev.messages)) {
        const targetId = ev.convId || convs?.activeId;
        const active = convs?.list.find((c) => c.id === targetId);
        if (active) {
          active.messages = ev.messages;
        }
        ui.messages = ev.messages.slice();
      }
      if (Array.isArray(ev.steps) && ev.steps.length > 0) {
        ui.thinkingLabel = null;
        ui.streamingRun = {
          partialMarkdown: "",
          partialReasoning: "",
          thinkingMs: 0,
          isThinkingActive: false,
          steps: ev.steps.slice(),
          liveStatus: ev.label || "Thinking...",
        };
      } else {
        if (Array.isArray(ev.messages) && ui.streamingRun) {
          ui.streamingRun = null;
        }
        ui.thinkingLabel = ev.label || "Thinking...";
      }
      break;

    case "stream-delta":
      if (!isActiveConv) break;
      ui.thinkingLabel = null;
      scheduleStreamDeltaUpdate({
        partialMarkdown: ev.partialMarkdown || "",
        partialReasoning: ev.partialReasoning || "",
        thinkingMs: ev.thinkingMs || 0,
        isThinkingActive: Boolean(ev.isThinkingActive),
        steps: ev.steps ? ev.steps.slice() : [],
        liveStatus: "",
      });
      streamingDraftText = ev.partialMarkdown || "";
      if (!ui.hostAvailable) {
        const now = Date.now();
        if (now - lastDraftBackupAt >= 500) {
          lastDraftBackupAt = now;
          flushSyncBackup(streamingDraftText);
        }
      }
      break;

    case "context":
      if (ev.snapshot) {
        ui.cachedSelectedTask = ev.snapshot.selectedTask;
        ui.cachedActiveWorkContext = ev.snapshot.activeWorkContext || null;
        ui.totalActiveTaskCount = ev.snapshot.totalActiveTaskCount;
        ui.cachedActiveTasks = ev.snapshot.activeTasks || [];
      }
      break;

    case "tool-round":
      if (!isActiveConv) break;
      cancelPendingStreamRaf();
      if (Array.isArray(ev.messages)) {
        const active = convs?.list.find((c) => c.id === ev.convId);
        if (active) {
          active.messages = ev.messages;
        }
        ui.messages = ev.messages.slice();
      }
      ui.turnActions = (ev.turnActions || []).slice();
      if (ev.tokenStats) ui.tokenStats = restoreStats(ev.tokenStats);
      if (Array.isArray(ev.steps) && ev.steps.length > 0) {
        ui.thinkingLabel = null;
        ui.streamingRun = {
          partialMarkdown: "",
          partialReasoning: "",
          thinkingMs: 0,
          isThinkingActive: false,
          steps: ev.steps.slice(),
          liveStatus: "Thinking...",
        };
      }
      break;

    case "memory-updated":
      ui.workingMemory = ev.workingMemory || "";
      break;

    case "assistant-final":
      if (!isActiveConv) break;
      cancelPendingStreamRaf();
      if (Array.isArray(ev.messages)) {
        const targetId = ev.convId || convs?.activeId;
        const active = convs?.list.find((c) => c.id === targetId);
        if (active) {
          active.messages = ev.messages;
          if (ev.updatedAt) active.updatedAt = ev.updatedAt;
        }
        ui.messages = ev.messages.slice();
      } else {
        syncMessagesSignalFromActive();
      }
      ui.thinkingLabel = null;
      ui.streamingRun = null;
      break;

    case "aborted":
      if (!isActiveConv) break;
      lastTurnHadErrorOrAbort = true;
      cancelPendingStreamRaf();
      ui.thinkingLabel = null;
      ui.streamingRun = null;
      if (Array.isArray(ev.messages)) {
        const active = convs?.list.find((c) => c.id === ev.convId);
        if (active) {
          active.messages = ev.messages;
          if (ev.updatedAt) active.updatedAt = ev.updatedAt;
        }
        ui.messages = ev.messages.slice();
      }
      showSnack("Execution stopped.");
      break;

    case "error":
      if (!isActiveConv) break;
      lastTurnHadErrorOrAbort = true;
      cancelPendingStreamRaf();
      ui.thinkingLabel = null;
      ui.streamingRun = null;
      if (!ui.hostAvailable) {
        recordDiagnosticError("agent", ev.message || "Unknown error");
      }
      ui.errorBanner = ev.message || "Unknown error";
      break;

    case "compact-complete":
      ui.thinkingLabel = null;
      ui.isProcessing = false;
      activeAbortController = null;
      clearEmbeddedRefsIfIdle();
      if (ev.skipped) {
        showSnack("Conversation is already compact.");
        flushQueuedPendingAction();
        break;
      }
      if (ev.tokenStats) ui.tokenStats = restoreStats(ev.tokenStats);
      if (isActiveConv && Array.isArray(ev.messages)) {
        const active = convs?.list.find((c) => c.id === ev.convId);
        if (active) {
          active.messages = ev.messages;
          if (ev.updatedAt) active.updatedAt = ev.updatedAt;
          if (ev.tokenStats) active.tokenStats = restoreStats(ev.tokenStats);
          if (ev.turnActions) active.modifiedTurnItems = ev.turnActions.slice();
        }
        ui.messages = ev.messages.slice();
        ui.scrollToBottomSeq += 1;
      }
      showSnack(`Compacted: ${ev.beforeTokens} -> ${ev.afterTokens} tokens`);
      flushQueuedPendingAction();
      break;

    case "compact-aborted":
      lastTurnHadErrorOrAbort = true;
      ui.thinkingLabel = null;
      ui.isProcessing = false;
      activeAbortController = null;
      clearEmbeddedRefsIfIdle();
      showSnack("Compaction stopped.");
      flushQueuedPendingAction();
      break;

    case "complete":
      cancelPendingStreamRaf();
      ui.thinkingLabel = null;
      ui.streamingRun = null;
      streamingDraftText = "";
      lastDraftBackupAt = 0;
      ui.isProcessing = false;
      activeAbortController = null;
      clearEmbeddedRefsIfIdle();
      if (isActiveConv) {
        if (Array.isArray(ev.messages)) {
          const active = convs?.list.find((c) => c.id === ev.convId);
          if (active) {
            active.messages = ev.messages;
            if (ev.updatedAt) active.updatedAt = ev.updatedAt;
            if (ev.tokenStats) active.tokenStats = restoreStats(ev.tokenStats);
            if (ev.turnActions)
              active.modifiedTurnItems = ev.turnActions.slice();
          }
          ui.messages = ev.messages.slice();
        }
        if (ev.tokenStats) ui.tokenStats = restoreStats(ev.tokenStats);
        if (ev.turnActions) ui.turnActions = ev.turnActions.slice();
      }
      if (convs?.activeId) {
        autoNameConv(convs, convs.activeId);
        notifyConversationsUpdated();
      }
      flushQueuedPendingAction();
      break;

    case "mcp-summary":
      ui.hostMcpSummary = ev.mcpSummary || [];
      break;

    case "config-required":
      lastTurnHadErrorOrAbort = true;
      ui.isProcessing = false;
      ui.configWarning = true;
      showSnack("Configure your API key in Settings.", "ERROR");
      flushQueuedPendingAction();
      break;
  }
}

async function compactConversation(extraInstruction = ""): Promise<void> {
  if (ui.isProcessing) return;
  if (getLlmMessages(ui.messages).length < 3) {
    showSnack("Conversation is already compact.");
    return;
  }
  const ready = checkConfigReady(ui.config);
  if (!ready.ok) {
    reportConfigNotReady("compact", ready.reason);
    return;
  }
  const convs = ui.conversations;
  const convId = convs?.activeId;
  if (!convId || !convs || !ui.config) return;

  ui.isProcessing = true;
  ui.thinkingLabel = "Compacting conversation...";
  ui.scrollToBottomSeq += 1;

  if (ui.hostAvailable) {
    postToHost({
      type: "run-compact",
      convId,
      extraInstruction,
      conversations: convs,
      tokenStats: ui.tokenStats,
      turnActions: ui.turnActions,
    });
    return;
  }

  activeAbortController = new AbortController();
  const compactHost = getAppHostAdapter();
  try {
    const res = await runCompactTurn({
      pluginAPI: (compactHost.rawPluginApi ?? {}) as PluginAPI,
      host: compactHost,
      conversations: convs,
      convId,
      extraInstruction,
      config: ui.config,
      workingMemory: ui.workingMemory,
      tokenStats: ui.tokenStats,
      turnActions: ui.turnActions,
      abortController: activeAbortController,
    });
    handleAgentUiEvent({
      type: "compact-complete",
      convId,
      ...res,
    } as ExtendedAgentEvent);
  } catch (e) {
    if (
      (e instanceof Error && e.name === "AbortError") ||
      activeAbortController?.signal.aborted
    ) {
      handleAgentUiEvent({ type: "compact-aborted", convId });
    } else {
      handleAgentUiEvent({
        type: "error",
        convId,
        message: e instanceof Error ? e.message : String(e),
      });
      ui.isProcessing = false;
      activeAbortController = null;
      clearEmbeddedRefsIfIdle();
    }
  }
}

async function sendMessage(
  rawText: string,
  explicitAttachments: Attachment[] | null = null,
  modeOverride: AgentMode | null = null,
): Promise<void> {
  if (ui.isProcessing) return;
  const attachments =
    explicitAttachments !== null
      ? explicitAttachments
      : ui.stagedAttachments.slice();
  const text = String(rawText || "").trim();
  if (!text && attachments.length === 0) return;

  const resolved = resolveSlashCommand(text, ui.config);
  if (resolved?.type === "compact") {
    await compactConversation(resolved.argsText);
    return;
  }

  const ready = checkConfigReady(ui.config);
  if (!ready.ok) {
    reportConfigNotReady("send", ready.reason);
    return;
  }

  const convs = ui.conversations;
  const convId = convs?.activeId;
  if (!convId || !convs || !ui.config) return;

  let effectiveMode: AgentMode = modeOverride ?? ui.currentMode;
  if (
    resolved?.type === "skill" &&
    resolved.skill.mode &&
    modeOverride === null &&
    resolved.skill.mode !== ui.currentMode
  ) {
    ui.currentMode = resolved.skill.mode;
    effectiveMode = resolved.skill.mode;
  }
  const outboundPrompt =
    resolved?.type === "skill" ? resolved.expandedPrompt : text;
  const displayContent = resolved?.type === "skill" ? text : null;

  if (explicitAttachments === null) {
    ui.stagedAttachments = [];
  }
  ui.configWarning = false;
  ui.errorBanner = null;
  lastTurnHadErrorOrAbort = false;
  ui.isProcessing = true;
  ui.thinkingLabel = "Thinking...";

  if (ui.hostAvailable) {
    postToHost({
      type: "run-turn",
      convId,
      outboundPrompt,
      displayContent,
      attachments,
      currentMode: effectiveMode,
      conversations: convs,
      tokenStats: ui.tokenStats,
      turnActions: ui.turnActions,
    });
    return;
  }

  activeAbortController = new AbortController();
  const turnHost = getAppHostAdapter();
  await runAgentTurn({
    pluginAPI: (turnHost.rawPluginApi ?? {}) as PluginAPI,
    host: turnHost,
    conversations: convs,
    convId,
    outboundPrompt,
    displayContent,
    attachments,
    config: ui.config,
    currentMode: effectiveMode,
    currentTaskId: ui.currentTaskId,
    workingMemory: ui.workingMemory,
    getWorkingMemory: () => ui.workingMemory,
    tokenStats: ui.tokenStats,
    abortController: activeAbortController,
    onEvent: (ev) => handleAgentUiEvent(ev as ExtendedAgentEvent),
  });
}

function stopCurrentRun(): void {
  if (!ui.isProcessing) return;
  if (ui.hostAvailable) {
    postToHost({ type: "stop-run" });
  } else if (activeAbortController) {
    activeAbortController.abort();
  }
}

function toggleMode(): void {
  ui.currentMode = ui.currentMode === "build" ? "plan" : "build";
}

function handleSelectTask(taskId: string): void {
  if (!taskId) return;
  const selectTask = getAppHostAdapter().workspace.selectTask;
  if (selectTask) {
    void selectTask(taskId);
  } else {
    showSnack("Task navigation is not supported in this host", "INFO");
  }
}

function buildActions(): AppControllerActions {
  return {
    onSend: (text) => sendMessage(text),
    onSendQuickPrompt: (text) => sendMessage(text),
    onStop: stopCurrentRun,
    onToggleMode: toggleMode,
    onRefreshContext: async () => {
      await buildContext();
      showSnack("Context refreshed");
    },
    onCompact: () => compactConversation(),
    onSaveMemory: async (text) => {
      ui.workingMemory = text.trim();
      await saveMemory(getAppHostAdapter(), ui.workingMemory);
      if (ui.hostAvailable) {
        postToHost({
          type: "refresh-memory",
          workingMemory: ui.workingMemory,
        });
      }
      showSnack("Working memory saved");
    },
    onRevertStep: (payload) => revertToolAction(payload, getAppHostAdapter()),
    onMarkStepReverted: (msgIdx, stepIdx) => {
      const msg = ui.messages[msgIdx];
      if (!msg || !Array.isArray(msg.steps)) return;
      const step = msg.steps[stepIdx];
      if (!step || step.type !== "tool") return;
      const nextSteps = msg.steps.slice();
      nextSteps[stepIdx] = { ...step, _reverted: true };
      const nextMessages = ui.messages.slice();
      nextMessages[msgIdx] = { ...msg, steps: nextSteps };
      ui.messages = nextMessages;
      const convs = ui.conversations;
      const active = convs?.list.find((c) => c.id === convs.activeId);
      if (active) active.messages = nextMessages.slice();
    },
    onUndoSuccess: async (toolName) => {
      await persistActiveMessages();
      await buildContext();
      showSnack(`Reverted ${toolName}`);
    },
    onSelectTask: handleSelectTask,
    proposalHandlers: {
      onExecuteAction: async (act: ProposedAction) => {
        const result = await executeTool(
          act.tool,
          act.args,
          getAppHostAdapter(),
          "build",
          ui.currentTaskId,
        );
        const res =
          result && typeof result === "object"
            ? (result as Record<string, unknown>)
            : {};
        const ok = Boolean(result && !res.error);
        const isTaskTool =
          act.tool === "create_task" ||
          act.tool === "update_task" ||
          act.tool === "complete_task" ||
          act.tool === "plan_tasks_for_today" ||
          act.tool === "manage_repeating_task";
        const taskId = isTaskTool
          ? (typeof res.task_id === "string" && res.task_id) ||
            (typeof res.id === "string" && res.id) ||
            (Array.isArray(res.created) &&
            typeof (res.created[0] as Record<string, unknown> | undefined)
              ?.task_id === "string"
              ? String((res.created[0] as Record<string, unknown>).task_id)
              : undefined) ||
            (Array.isArray(res.updated) &&
            typeof (res.updated[0] as Record<string, unknown> | undefined)
              ?.task_id === "string"
              ? String((res.updated[0] as Record<string, unknown>).task_id)
              : undefined)
          : undefined;
        await buildContext();
        return {
          ok,
          ...(typeof res.error === "string" ? { error: res.error } : {}),
          ...(taskId ? { taskId } : {}),
          undo: ok && res._undo ? (res._undo as UndoPayload) : null,
        };
      },
      onSelectTask: handleSelectTask,
      onRevertBatch: async (items: UndoPayload[]) => {
        const host = getAppHostAdapter();
        const ok = await revertToolAction({ type: "batch", items }, host);
        if (ok) {
          await buildContext();
          host.ui.showSnack(
            `Reverted ${items.length} action${items.length === 1 ? "" : "s"}`,
          );
        }
        return ok;
      },
      onProposalChange: async (updated) => {
        ui.messages = ui.messages.map((m) =>
          m.proposal?.id === updated.id ? { ...m, proposal: updated } : m,
        );
        if (updated.status === "pending") {
          // Checkbox toggles, ±15m nudges and inline edits are local-only:
          // each persistDataSynced call appends a full chat copy to SuperSync.
          const convs = ui.conversations;
          const active = convs?.list.find((c) => c.id === convs.activeId);
          // Bump updatedAt so the local backup wins reconciliation on reload.
          if (active) active.updatedAt = Date.now();
          flushSyncBackup();
          return;
        }
        await persistActiveMessages();
      },
    },
    onCopyMessage: async (idx, rawText) => {
      const msg = ui.messages[idx];
      const text =
        msg && msg.role === "user" && msg.displayContent != null
          ? String(msg.displayContent)
          : msg && msg.content != null
            ? String(msg.content)
            : String(rawText || "");
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(text);
          showSnack("Message copied to clipboard!");
        } else {
          openDebugViewer(text, "Message Text");
        }
      } catch {
        openDebugViewer(text, "Message Text");
      }
    },
    onEditMessage: async (idx, nextText) => {
      if (ui.isProcessing) {
        showSnack("Please wait for current turn to finish", "ERROR");
        return;
      }
      const list = ui.messages.slice();
      const target = list[idx];
      if (!target) return;
      const updated: ChatMessage = { ...target, content: nextText };
      delete updated.displayContent;
      list[idx] = updated;
      ui.messages = list;
      await persistActiveMessages();
      showSnack("Message updated");
    },
    onEditAndRerun: async (idx, nextText) => {
      if (ui.isProcessing) {
        showSnack("Please wait for current turn to finish", "ERROR");
        return;
      }
      const list = ui.messages.slice();
      const target = list[idx];
      if (!target) return;
      const origAttachments = Array.isArray(target.attachments)
        ? target.attachments
        : [];
      const trimmed = String(nextText || "").trim();
      if (!trimmed && origAttachments.length === 0) {
        showSnack("Cannot rerun an empty prompt.", "ERROR");
        return;
      }
      const ready = checkConfigReady(ui.config);
      if (!ready.ok) {
        reportConfigNotReady("editRerun", ready.reason);
        return;
      }
      const removed = list.slice(idx);
      const beforeCount = list.length;
      if (!(await maybeRevertDeletedTurnActions(removed))) return;
      list.splice(idx);
      logDiagnostic("info", "chat:editRerun", "Edited and reran turn", {
        beforeCount,
        afterCount: list.length,
        attachmentCount: origAttachments.length,
      });
      ui.messages = list;
      await persistActiveMessages();
      await sendMessage(trimmed, origAttachments);
    },
    onDeleteMessage: async (idx) => {
      if (ui.isProcessing) {
        showSnack("Please wait for current turn to finish", "ERROR");
        return;
      }
      const list = ui.messages.slice();
      const target = list[idx];
      if (!target) return;
      if (!(await maybeRevertDeletedTurnActions([target]))) return;
      list.splice(idx, 1);
      logDiagnostic("info", "chat:delete", "Deleted message", {
        beforeCount: list.length + 1,
        afterCount: list.length,
      });
      ui.messages = pruneOrphanedToolMessages(list);
      await persistActiveMessages();
      showSnack("Message deleted");
    },
    onDeleteBelow: async (idx) => {
      if (ui.isProcessing) {
        showSnack("Please wait for current turn to finish", "ERROR");
        return;
      }
      const list = ui.messages.slice();
      if (!list[idx]) return;
      const removed = list.slice(idx);
      if (!(await maybeRevertDeletedTurnActions(removed))) return;
      list.splice(idx);
      logDiagnostic("info", "chat:deleteBelow", "Deleted from message onward", {
        beforeCount: list.length + removed.length,
        afterCount: list.length,
      });
      ui.messages = pruneOrphanedToolMessages(list);
      await persistActiveMessages();
      showSnack("Deleted from selected message onward");
    },
    onRerunMessage: async (idx) => {
      if (ui.isProcessing) {
        showSnack("Please wait for current turn to finish", "ERROR");
        return;
      }
      const list = ui.messages.slice();
      const targetUserIdx = findRerunUserIndex(list, idx);
      const targetMsg = targetUserIdx >= 0 ? list[targetUserIdx] : null;
      if (!targetMsg) {
        showSnack("No user prompt found to rerun from.", "ERROR");
        return;
      }
      const promptText = String(
        targetMsg.displayContent || targetMsg.content || "",
      ).trim();
      const origAttachments = targetMsg.attachments || [];
      if (!promptText && origAttachments.length === 0) {
        showSnack("Cannot rerun an empty prompt.", "ERROR");
        return;
      }
      const ready = checkConfigReady(ui.config);
      if (!ready.ok) {
        reportConfigNotReady("retry", ready.reason);
        return;
      }
      const removed = list.slice(targetUserIdx);
      const beforeCount = list.length;
      if (!(await maybeRevertDeletedTurnActions(removed))) return;
      list.splice(targetUserIdx);
      logDiagnostic("info", "chat:rerun", "Rerunning from user message", {
        beforeCount,
        afterCount: list.length,
        attachmentCount: origAttachments.length,
      });
      ui.messages = list;
      await persistActiveMessages();
      await sendMessage(promptText, origAttachments);
    },
    onNewConversation: async () => {
      if (ui.isProcessing) {
        showSnack("Please wait for current turn to complete", "ERROR");
        return;
      }
      const convs = ui.conversations;
      if (!convs) return;
      if (convs.list.length >= MAX_CONVERSATIONS) {
        const victim = findEvictionCandidate(convs);
        if (victim) {
          const safeTitle = String(victim.title || "Untitled Chat")
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/"/g, "&quot;");
          const syncNote =
            ui.config?.syncConversations !== false
              ? " It will also be deleted across synced devices."
              : "";
          const confirmed = await getAppHostAdapter().ui.confirm(
            `Chat Limit Reached (${MAX_CONVERSATIONS})`,
            `<p>Creating a new chat will delete the least recently used chat: <strong>${safeTitle}</strong>.${syncNote}</p><p>Export your sessions first in Settings if you want to keep a backup.</p>`,
            "Delete & Create",
          );
          if (!confirmed) return;
        }
      }
      flushSyncBackup();
      const newConv = createConversation(convs, "New Chat");
      const deletedIds = convs._pendingEvictedIds
        ? convs._pendingEvictedIds.splice(0)
        : [];
      ui.messages = newConv.messages.slice();
      ui.tokenStats = restoreStats();
      ui.turnActions = [];
      ui.stagedAttachments = [];
      notifyConversationsUpdated();
      // The previous chat was already synced when its last turn/edit ended
      // (and flushSyncBackup above saved it locally), so only the new chat
      // and the tiny conv-meta are written.
      const dirtyIds = [newConv.id];
      await saveConversations(
        getAppHostAdapter(),
        convs,
        ui.messages,
        ui.tokenStats,
        ui.turnActions,
        { dirtyIds, deletedIds, metaDirty: true },
      );
      syncMessagesSignalFromActive();
    },
    onSwitchConversation: async (id) => {
      const convs = ui.conversations;
      if (!convs || convs.activeId === id) return;
      if (ui.isProcessing) {
        showSnack("Please wait for current turn to complete", "ERROR");
        return;
      }
      flushSyncBackup();
      const res = switchConversationInStore(convs, id);
      if (!res) return;
      ui.messages = res.next ? res.next.messages.slice() : [];
      ui.tokenStats = restoreStats(res.next?.tokenStats);
      ui.turnActions = (res.next?.modifiedTurnItems || []).slice();
      notifyConversationsUpdated();
      // Only the tiny conv-meta (activeId/order) changes when switching tabs;
      // don't re-append the unchanged previous chat to SuperSync.
      await saveConversations(
        getAppHostAdapter(),
        convs,
        ui.messages,
        ui.tokenStats,
        ui.turnActions,
        { dirtyIds: [], metaDirty: true },
      );
      syncMessagesSignalFromActive();
    },
    onCloseConversation: async (id) => {
      if (ui.isProcessing) {
        showSnack("Please wait for current turn to complete", "ERROR");
        return;
      }
      const convs = ui.conversations;
      if (!convs || convs.list.length <= 1) return;
      if (convs.activeId !== id) flushSyncBackup();
      const res = closeConversationInStore(convs, id);
      if (!res) return;
      if (res.nextActive) {
        ui.messages = res.nextActive.messages.slice();
        ui.tokenStats = restoreStats(res.nextActive.tokenStats);
        ui.turnActions = (res.nextActive.modifiedTurnItems || []).slice();
      }
      notifyConversationsUpdated();
      await saveConversations(
        getAppHostAdapter(),
        convs,
        ui.messages,
        ui.tokenStats,
        ui.turnActions,
        {
          dirtyIds: [],
          deletedIds: [id],
          metaDirty: true,
        },
      );
      syncMessagesSignalFromActive();
    },
    onRenameConversation: async (convId, newTitle) => {
      const convs = ui.conversations;
      if (!convs) return;
      if (!renameConversationInStore(convs, convId, newTitle)) return;
      notifyConversationsUpdated();
      await saveConversations(
        getAppHostAdapter(),
        convs,
        ui.messages,
        ui.tokenStats,
        ui.turnActions,
        { dirtyIds: [convId], metaDirty: true },
      );
      syncMessagesSignalFromActive();
    },
    onImportConversations: async (imported): Promise<MergeResult> => {
      if (ui.isProcessing) {
        showSnack("Please wait for current turn to complete", "ERROR");
        return { added: 0, evictedIds: [] };
      }
      const convs = ui.conversations;
      if (!convs) return { added: 0, evictedIds: [] };
      flushSyncBackup();
      const merge = mergeImportedConversations(convs, imported);
      if (merge.added === 0) return merge;
      const next = convs.list[0] ?? null;
      if (next) {
        convs.activeId = next.id;
        ui.messages = next.messages.slice();
        ui.tokenStats = restoreStats(next.tokenStats);
        ui.turnActions = (next.modifiedTurnItems ?? []).slice();
        ui.stagedAttachments = [];
      }
      notifyConversationsUpdated();
      const dirtyIds = convs.list.slice(0, merge.added).map((c) => c.id);
      await saveConversations(
        getAppHostAdapter(),
        convs,
        ui.messages,
        ui.tokenStats,
        ui.turnActions,
        { dirtyIds, deletedIds: merge.evictedIds, metaDirty: true },
      );
      syncMessagesSignalFromActive();
      return merge;
    },
  };
}

function attachToActiveRun(run: HostActiveRun | null | undefined): void {
  if (run?.status !== "running") return;
  const convs = ui.conversations;
  const runConv = convs?.list.find((c) => c.id === run.convId);
  if (runConv && convs) {
    convs.activeId = run.convId;
    if (Array.isArray(run.messages) && run.messages.length > 0) {
      runConv.messages = run.messages;
    }
    ui.messages = runConv.messages.slice();
    notifyConversationsUpdated();
  }
  ui.isProcessing = true;
  ui.tokenStats = restoreStats(run.tokenStats);
  ui.turnActions = (run.turnActions || []).slice();
  if (
    run.streamingText ||
    run.streamingReasoning ||
    (Array.isArray(run.steps) && run.steps.length > 0)
  ) {
    ui.streamingRun = {
      partialMarkdown: run.streamingText || "",
      partialReasoning: run.streamingReasoning || "",
      thinkingMs: 0,
      isThinkingActive: Boolean(run.streamingReasoning && !run.streamingText),
      steps: run.steps ? run.steps.slice() : [],
      liveStatus:
        !run.streamingText && !run.streamingReasoning
          ? run.thinkingLabel || ""
          : "",
    };
    streamingDraftText = run.streamingText || "";
  } else if (run.thinkingLabel) {
    ui.thinkingLabel = run.thinkingLabel;
  }
}

function scheduleDataChangedRefresh(): void {
  if (typeof document !== "undefined" && document.hidden) return;
  const now = Date.now();
  const elapsed = now - lastDataChangedRefreshAt;
  if (elapsed >= DATA_CHANGED_THROTTLE_MS) {
    if (dataChangedTimer) {
      clearTimeout(dataChangedTimer);
      dataChangedTimer = null;
    }
    lastDataChangedRefreshAt = now;
    void buildContext();
    return;
  }
  if (dataChangedTimer) return;
  dataChangedTimer = setTimeout(async () => {
    dataChangedTimer = null;
    if (typeof document !== "undefined" && document.hidden) return;
    lastDataChangedRefreshAt = Date.now();
    await buildContext();
  }, DATA_CHANGED_THROTTLE_MS - elapsed);
}

async function handlePersistedDataChangedEvent(): Promise<void> {
  recordBridgeDiagnosticState({
    lastPersistedSyncAt: new Date().toISOString(),
  });
  logDiagnostic("debug", "bridge:sync", "persistedDataChanged");
  const host = getAppHostAdapter();
  ui.workingMemory = await loadMemory(host);
  ui.config = await loadConfig(host);
  if (!ui.isProcessing) {
    const synced = await loadConversations(host);
    if (synced && !ui.isProcessing) {
      const merged = mergeSyncedConversations(
        ui.conversations,
        ui.messages,
        synced,
      );
      if (merged.listChanged) {
        ui.conversations = merged.conversations;
      }
      if (merged.activeUpdated) {
        const nextActive = merged.conversations.list.find(
          (c) => c.id === merged.conversations.activeId,
        );
        ui.messages = nextActive ? nextActive.messages.slice() : [];
        ui.tokenStats = restoreStats(nextActive?.tokenStats);
        ui.turnActions = (nextActive?.modifiedTurnItems || []).slice();
      }
    }
  }
  await buildContext();
}

function setupHostMessageListener(): void {
  if (typeof window === "undefined") return;
  window.addEventListener("message", (event: MessageEvent) => {
    if (!isHostBridgeMessage(event)) return;
    const data = event.data;
    if (data.type === "host-state") {
      ui.hostAvailable = true;
      getAppHostAdapter();
      ui.hostMcpSummary = data.mcpSummary || [];
      if (Array.isArray(data.hostLogs)) {
        ingestHostDiagnosticLogs(data.hostLogs);
      }
      if (Array.isArray(data.hostErrors)) {
        ingestHostDiagnosticLogs(data.hostErrors);
      }
      if (handshakeResolve) {
        const resolve = handshakeResolve;
        handshakeResolve = null;
        resolve(data);
      } else {
        const bridged = getAppHostAdapter();
        recordBridgeDiagnosticState({ handshake: "ok" });
        if (!ui.isProcessing && data.activeRun?.status === "running") {
          attachToActiveRun(data.activeRun);
        }
        if (bridged.secretsAvailable && !ui.isProcessing) {
          void loadConfig(bridged)
            .then((cfg) => {
              if (!ui.isProcessing) ui.config = cfg;
            })
            .catch(() => {});
        }
      }
      return;
    }
    if (data.type === "host-log") {
      ingestHostDiagnosticLogs([data.entry]);
      return;
    }
    if (data.type === "secret-response") {
      const pending = pendingSecretRequests.get(data.requestId);
      if (pending) {
        clearTimeout(pending.timer);
        pendingSecretRequests.delete(data.requestId);
        if (data.ok) {
          pending.resolve(data.value ?? null);
        } else {
          pending.reject(new Error(data.error || "Host secret request failed"));
        }
      }
      return;
    }
    if (data.type === "host-data-changed") {
      scheduleDataChangedRefresh();
      return;
    }
    if (data.type === "host-day-change") {
      refreshDayFromHost()
        .then(() => buildContext())
        .catch(() => {});
      return;
    }
    if (data.type === "host-work-context-change") {
      buildContext().catch(() => {});
      return;
    }
    if (data.type === "host-current-task-change") {
      ui.currentTaskId = data.taskId || null;
      setActiveTaskId(ui.currentTaskId);
      buildContext().catch(() => {});
      return;
    }
    if (data.type === "host-persisted-data-changed") {
      handlePersistedDataChangedEvent().catch(() => {});
      return;
    }
    handleAgentUiEvent(data as ExtendedAgentEvent);
  });
}

function performHostHandshake(
  timeoutMs = 250,
): Promise<HostStatePayload | null> {
  const startedAt = Date.now();
  return new Promise((resolve) => {
    if (!postToHost({ type: "handshake" })) {
      recordBridgeDiagnosticState({
        handshake: "standalone",
        handshakeMs: null,
      });
      resolve(null);
      return;
    }
    const timer = setTimeout(() => {
      if (handshakeResolve) {
        handshakeResolve = null;
        const handshakeMs = Date.now() - startedAt;
        recordBridgeDiagnosticState({ handshake: "timeout", handshakeMs });
        logDiagnostic("warn", "bridge:handshake", "Handshake timed out", {
          timeoutMs,
          durationMs: handshakeMs,
        });
        resolve(null);
      }
    }, timeoutMs);
    handshakeResolve = (data) => {
      clearTimeout(timer);
      const handshakeMs = Date.now() - startedAt;
      recordBridgeDiagnosticState({ handshake: "ok", handshakeMs });
      logDiagnostic("info", "bridge:handshake", "Handshake ok", {
        durationMs: handshakeMs,
        hasActiveRun: Boolean(data?.activeRun),
      });
      resolve(data);
    };
  });
}

function syncThemeAttribute(): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const isDarkVar = getComputedStyle(root)
    .getPropertyValue("--is-dark-theme")
    .trim();
  if (isDarkVar === "0" || isDarkVar === "false") {
    root.dataset.theme = "light";
  } else if (isDarkVar === "1" || isDarkVar === "true") {
    root.dataset.theme = "dark";
  } else {
    const cfgTheme = getActiveHost()?.rawPluginApi?.cfg?.theme;
    if (cfgTheme) root.dataset.theme = cfgTheme;
  }
}

async function init(): Promise<void> {
  installGlobalErrorCapture("iframe");
  syncThemeAttribute();
  if (
    typeof MutationObserver !== "undefined" &&
    typeof document !== "undefined"
  ) {
    const themeObserver = new MutationObserver(() => syncThemeAttribute());
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["style", "class"],
    });
  }

  const mountEl = document.getElementById("app") || document.body;
  mount(App, { target: mountEl, props: { actions: buildActions() } });

  setupHostMessageListener();

  const syncFlushOnLeave = () => {
    if (ui.hostAvailable) return;
    flushSyncBackup(ui.isProcessing ? streamingDraftText : null);
  };
  window.addEventListener("pagehide", () => {
    cancelPendingStreamRaf();
    if (dataChangedTimer) {
      clearTimeout(dataChangedTimer);
      dataChangedTimer = null;
    }
    syncFlushOnLeave();
    if (ui.hostAvailable) {
      postToHost({ type: "iframe-unload" });
    }
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") syncFlushOnLeave();
  });

  try {
    const savedOpen = localStorage.getItem("ai-assistant-inspector-open");
    if (window.innerWidth >= 1024 && savedOpen === "1") {
      setInspectorOpen(true, { persist: false });
    }
  } catch {
    /* ignore */
  }

  const hostState = await performHostHandshake();
  const host = getAppHostAdapter();
  ui.config = await loadConfig(host);
  ui.workingMemory = await loadMemory(host);
  setMemoryAccessor({
    get: async () => ui.workingMemory,
    set: async (val) => {
      ui.workingMemory = val || "";
      await saveMemory(host, ui.workingMemory);
      if (ui.hostAvailable) {
        postToHost({
          type: "refresh-memory",
          workingMemory: ui.workingMemory,
        });
      }
    },
  });

  const rawConversations = await loadConversations(host);
  const convs: ConversationsStore = rawConversations || {
    activeId: null,
    list: [],
  };
  const needsSyncIds = Array.isArray(convs._needsSyncIds)
    ? convs._needsSyncIds.slice()
    : [];
  const metaDirty = Boolean(convs._metaDirty);
  delete convs._needsSyncIds;
  delete convs._metaDirty;

  let activeConv = convs.list.find((c) => c.id === convs.activeId);
  let createdInitial = false;
  if (!activeConv) {
    activeConv = createConversation("New Chat");
    convs.list.push(activeConv);
    convs.activeId = activeConv.id;
    convs.metaUpdatedAt = Date.now();
    createdInitial = true;
  }
  ui.conversations = convs;
  ui.messages = (activeConv.messages || []).slice();
  ui.tokenStats = restoreStats(activeConv.tokenStats);
  ui.turnActions = (activeConv.modifiedTurnItems || []).slice();

  if (needsSyncIds.length > 0 || metaDirty || createdInitial) {
    const dirtyIds = createdInitial
      ? [...new Set([...needsSyncIds, activeConv.id])]
      : needsSyncIds;
    await saveConversations(
      host,
      convs,
      ui.messages,
      ui.tokenStats,
      ui.turnActions,
      { dirtyIds, metaDirty: metaDirty || createdInitial },
    );
    syncMessagesSignalFromActive();
  }

  if (hostState) {
    if (hostState.currentTaskId !== undefined) {
      ui.currentTaskId = hostState.currentTaskId;
      setActiveTaskId(ui.currentTaskId);
    }
    if (hostState.activeRun?.status === "running") {
      attachToActiveRun(hostState.activeRun);
    }
    if (hostState.contextSnapshot) {
      ui.cachedSelectedTask = hostState.contextSnapshot.selectedTask;
      ui.totalActiveTaskCount = hostState.contextSnapshot.totalActiveTaskCount;
      ui.cachedActiveTasks = hostState.contextSnapshot.activeTasks || [];
    }
  } else {
    await syncMcpServers(ui.config, { fetchImpl: host.http.fetch });
    await buildContext();
  }

  const rawApi = host.rawPluginApi;
  if (
    !ui.hostAvailable &&
    rawApi &&
    typeof rawApi.registerHook === "function"
  ) {
    const hooks = (rawApi.Hooks || {}) as Record<string, string>;
    const regHook = rawApi.registerHook.bind(rawApi) as (
      hook: string,
      cb: (payload?: unknown) => void,
    ) => void;
    regHook(hooks.DATA_CHANGED || "dataChanged", () => {
      scheduleDataChangedRefresh();
    });
    regHook(hooks.DAY_CHANGE || "dayChange", async () => {
      await refreshDayFromHost();
      await buildContext();
    });
    regHook(
      hooks.CURRENT_TASK_CHANGE || "currentTaskChange",
      async (rawPayload = {}) => {
        const payload = rawPayload as {
          current?: { id?: string };
          taskId?: string;
        } | null;
        ui.currentTaskId = payload?.current?.id || payload?.taskId || null;
        setActiveTaskId(ui.currentTaskId);
        await buildContext();
      },
    );
    regHook(hooks.WORK_CONTEXT_CHANGE || "workContextChange", async () => {
      await buildContext();
    });
    regHook(hooks.PERSISTED_DATA_CHANGED || "persistedDataChanged", () => {
      handlePersistedDataChangedEvent().catch(() => {});
    });
  }

  const pendingAction = await consumePendingAction(host);
  if (pendingAction) {
    if (ui.isProcessing) {
      queuedPendingAction = pendingAction;
      showSnack("Turn in progress. Action queued to run next.", "INFO");
    } else {
      const prompt = formatPendingActionPrompt(pendingAction);
      if (prompt) {
        const safeMode = getSafePendingActionMode(pendingAction);
        void sendMessage(prompt, null, safeMode);
      }
    }
  }

  const readyCheck = checkConfigReady(ui.config);
  if (!readyCheck.ok) {
    if (ui.messages.length === 0) {
      ui.configWarning = true;
    } else {
      showSnack(
        "Configure your provider and API key in Settings to continue chatting.",
        "ERROR",
      );
    }
  }
}

function tryBootstrap(): void {
  if (hasBootstrapped) return;
  if (typeof PluginAPI === "undefined" || !PluginAPI) return;
  hasBootstrapped = true;
  void init();
}

export function startBootstrap(): void {
  tryBootstrap();
  if (!hasBootstrapped) {
    window.addEventListener("pluginApiReady", tryBootstrap, { once: true });
    let pollCount = 0;
    const poll = setInterval(() => {
      pollCount++;
      tryBootstrap();
      if (hasBootstrapped || pollCount >= 100) clearInterval(poll);
    }, 50);
  }
}

export interface MountEmbeddedOptions {
  host: HostAdapter;
  theme?: "dark" | "light";
  mcpInvoke?: McpInvokeFn;
  mcpStdioSession?: McpStdioSessionBridge;
}

export interface MountedRityHandle {
  unmount(): void;
  setTheme(theme: "dark" | "light"): void;
}

async function hydrateHostState(
  host: HostAdapter,
  isDisposed: () => boolean,
): Promise<void> {
  const cfg = await loadConfig(host);
  if (isDisposed()) return;
  ui.config = cfg;

  const mem = await loadMemory(host);
  if (isDisposed()) return;
  ui.workingMemory = mem;
  setMemoryAccessor({
    get: async () => ui.workingMemory,
    set: async (val) => {
      ui.workingMemory = val || "";
      await saveMemory(host, ui.workingMemory);
    },
  });

  const rawConversations = await loadConversations(host);
  if (isDisposed()) return;
  if (!activeAbortController && !ui.isProcessing) {
    const convs: ConversationsStore = rawConversations || {
      activeId: null,
      list: [],
    };
    let activeConv = convs.list.find((c) => c.id === convs.activeId);
    if (!activeConv) {
      activeConv = createConversation("New Chat");
      convs.list.push(activeConv);
      convs.activeId = activeConv.id;
      convs.metaUpdatedAt = Date.now();
    }
    ui.conversations = convs;
    ui.messages = (activeConv.messages || []).slice();
    ui.tokenStats = restoreStats(activeConv.tokenStats);
    ui.turnActions = (activeConv.modifiedTurnItems || []).slice();
  }
  if (isDisposed()) return;
  await refreshDayFromHost();
  if (isDisposed()) return;
  await syncMcpServers(ui.config, { fetchImpl: host.http.fetch });
  if (isDisposed()) return;
  await buildContext();
  if (isDisposed()) return;
  const readyCheck = checkConfigReady(ui.config);
  if (!readyCheck.ok) {
    if (ui.messages.length === 0) {
      ui.configWarning = true;
    } else {
      showSnack(
        "Configure your provider and API key in Settings to continue chatting.",
        "ERROR",
      );
    }
  }
}

export function mountEmbeddedApp(
  target: HTMLElement,
  options: MountEmbeddedOptions,
): MountedRityHandle {
  let disposed = false;
  embeddedMounted = true;
  setActiveHost(options.host);
  appHostAdapter = options.host;
  setMcpInvoke(options.mcpInvoke ?? null);
  setMcpStdioSession(options.mcpStdioSession ?? null);
  const applyTheme = (t: "dark" | "light") => {
    target.dataset.theme = t;
  };
  if (options.theme) {
    applyTheme(options.theme);
  }
  const instance = mount(App, {
    target,
    props: { actions: buildActions() },
  });
  const unsubscribeEvents = options.host.events?.subscribe((ev) => {
    if (disposed) return;
    switch (ev.type) {
      case "data-changed":
        scheduleDataChangedRefresh();
        break;
      case "day-change":
        void refreshDayFromHost().then(() => buildContext());
        break;
      case "work-context-change":
        void buildContext();
        break;
      case "current-task-change":
        ui.currentTaskId = ev.taskId ?? null;
        setActiveTaskId(ui.currentTaskId);
        void buildContext();
        break;
    }
  });
  void hydrateHostState(options.host, () => disposed).catch((err) => {
    if (!disposed) {
      recordDiagnosticError("embed-hydrate", err);
    }
  });

  return {
    unmount() {
      disposed = true;
      embeddedMounted = false;
      unsubscribeEvents?.();
      cancelPendingStreamRaf();
      if (dataChangedTimer) {
        clearTimeout(dataChangedTimer);
        dataChangedTimer = null;
      }
      void unmount(instance);
      // Preserve active host, mcpInvoke, and abort controller while an LLM
      // turn is in flight so route switches never cancel active responses.
      clearEmbeddedRefsIfIdle();
    },
    setTheme(t: "dark" | "light") {
      applyTheme(t);
    },
  };
}
