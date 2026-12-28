import { restoreStats } from "./agent.ts";
import { BRIDGE_CHANNEL, type IframeToHostMsg } from "./bridge.ts";
import type { MergeResult } from "./sessions.ts";
import type {
  ActionProposal,
  ActiveWorkContextSummary,
  AgentMode,
  Attachment,
  CatalogModel,
  ChatMessage,
  CompactTaskItem,
  Conversation,
  ConversationsStore,
  McpServerStatus,
  PluginConfig,
  ProposedAction,
  SelectedTaskSummary,
  TokenStats,
  TurnStep,
  UndoPayload,
} from "./types.ts";

interface PlanActionExecResult {
  ok: boolean;
  error?: string;
  undo?: UndoPayload | null;
  taskId?: string;
}

export interface PlanDiffHandlers {
  onExecuteAction: (action: ProposedAction) => Promise<PlanActionExecResult>;
  onRevertBatch: (undoItems: UndoPayload[]) => Promise<boolean>;
  onProposalChange: (updated: ActionProposal) => void | Promise<void>;
  onSelectTask?: (taskId: string) => void | Promise<void>;
}

export interface ChatFeedActions {
  onSendQuickPrompt: (text: string) => void | Promise<void>;
  onCopyMessage: (idx: number, rawText: string) => void | Promise<void>;
  onEditMessage: (idx: number, nextText: string) => void | Promise<void>;
  onEditAndRerun: (idx: number, nextText: string) => void | Promise<void>;
  onRerunMessage: (idx: number) => void | Promise<void>;
  onDeleteMessage: (idx: number) => void | Promise<void>;
  onDeleteBelow: (idx: number) => void | Promise<void>;
  onRevertStep: (payload: UndoPayload) => Promise<boolean>;
  onUndoSuccess: (toolName: string) => void | Promise<void>;
  onMarkStepReverted?: (
    msgIdx: number,
    stepIdx: number,
  ) => void | Promise<void>;
  onSelectTask?: (taskId: string) => void | Promise<void>;
  proposalHandlers: PlanDiffHandlers;
}

export interface AppControllerActions extends ChatFeedActions {
  onNewConversation: () => void | Promise<void>;
  onSwitchConversation: (id: string) => void | Promise<void>;
  onCloseConversation: (id: string) => void | Promise<void>;
  onRenameConversation: (id: string, title: string) => void | Promise<void>;
  onSend: (text: string) => void | Promise<void>;
  onStop: () => void;
  onToggleMode: () => void;
  onRefreshContext: () => void | Promise<void>;
  onCompact: () => void | Promise<void>;
  onSaveMemory: (text: string) => void | Promise<void>;
  onImportConversations: (imported: Conversation[]) => Promise<MergeResult>;
}

export type SettingsTabId =
  | "connection"
  | "model"
  | "prompt"
  | "skills"
  | "export";

export interface StreamingRunView {
  partialMarkdown: string;
  partialReasoning: string;
  thinkingMs: number;
  isThinkingActive: boolean;
  steps: TurnStep[];
  liveStatus: string;
}

export interface DebugViewerState {
  text: string;
  title: string;
}

export interface SnackState {
  msg: string;
  type: "SUCCESS" | "ERROR" | "INFO";
  id: number;
}

export const ui = $state({
  config: null as PluginConfig | null,
  conversations: null as ConversationsStore | null,
  messages: [] as ChatMessage[],
  isProcessing: false,
  currentMode: "plan" as AgentMode,
  currentTaskId: null as string | null,
  cachedSelectedTask: null as SelectedTaskSummary | null,
  cachedActiveWorkContext: null as ActiveWorkContextSummary | null,
  tokenStats: restoreStats() as TokenStats,
  totalActiveTaskCount: 0,
  turnActions: [] as string[],
  cachedActiveTasks: [] as CompactTaskItem[],
  workingMemory: "",

  modelCatalog: [] as CatalogModel[],
  modelCatalogBaseUrl: "",
  modelCatalogProvider: "",
  modelCatalogLoadState: "idle" as "idle" | "loading" | "live" | "error",

  stagedAttachments: [] as Attachment[],
  hostAvailable: false,
  hostMcpSummary: null as McpServerStatus[] | null,

  inspectorOpen: false,
  inspectorTab: "context" as "context" | "run",
  settingsOpen: false,
  settingsTab: "connection" as SettingsTabId,
  memoryModalOpen: false,
  lightboxImage: null as { src: string; name: string } | null,
  debugViewer: null as DebugViewerState | null,
  streamingRun: null as StreamingRunView | null,
  thinkingLabel: null as string | null,
  configWarning: false,
  errorBanner: null as string | null,
  snack: null as SnackState | null,
  composerDraft: "",
  scrollToBottomSeq: 0,
});

let snackSeq = 0;
let snackTimer: ReturnType<typeof setTimeout> | null = null;

export function showSnack(
  msg: string,
  type: "SUCCESS" | "ERROR" | "INFO" = "SUCCESS",
): void {
  if (
    typeof PluginAPI !== "undefined" &&
    typeof PluginAPI?.showSnack === "function"
  ) {
    PluginAPI.showSnack({
      msg,
      type: type === "ERROR" ? "ERROR" : "SUCCESS",
    });
  }
  ui.snack = { msg, type, id: ++snackSeq };
  if (snackTimer) clearTimeout(snackTimer);
  snackTimer = setTimeout(() => {
    ui.snack = null;
    snackTimer = null;
  }, 3200);
}

export function setInspectorOpen(
  open: boolean,
  {
    tab = null,
    persist = true,
  }: { tab?: "context" | "run" | null; persist?: boolean } = {},
): void {
  ui.inspectorOpen = open;
  if (open && tab) ui.inspectorTab = tab;
  if (persist && typeof localStorage !== "undefined") {
    try {
      localStorage.setItem("ai-assistant-inspector-open", open ? "1" : "0");
    } catch {
      /* ignore */
    }
  }
}

export function openSettingsModal(tab: SettingsTabId = "connection"): void {
  ui.settingsTab = tab;
  ui.settingsOpen = true;
}

export function openDebugViewer(
  customText: string | null = null,
  title = "Diagnostic Log",
): void {
  ui.debugViewer = customText !== null ? { text: customText, title } : null;
  ui.settingsTab = "export";
  ui.settingsOpen = true;
}

export function findCatalogModel(
  id: string | null | undefined,
): CatalogModel | null {
  const clean = String(id || "").toLowerCase();
  return ui.modelCatalog.find((m) => m.id.toLowerCase() === clean) || null;
}

export function getCatalogStateSlice() {
  return ui;
}

export function postToHost(payload: IframeToHostMsg): boolean {
  if (
    typeof window === "undefined" ||
    !window.parent ||
    window.parent === window
  ) {
    return false;
  }
  const plain = $state.snapshot({ channel: BRIDGE_CHANNEL, ...payload });
  const targetOrigin =
    window.location?.origin &&
    window.location.origin !== "null" &&
    window.location.origin !== "file://"
      ? window.location.origin
      : "*";
  window.parent.postMessage(plain, targetOrigin);
  return true;
}
