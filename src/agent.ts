import type { Task } from "@super-productivity/plugin-api";
import {
  callCompactLlm,
  callOpenAI,
  extractTextFromReasoningDetails,
  type LlmResponseWithUsage,
} from "./api.ts";
import { estimateTokenCount } from "./config.ts";
import { pruneOrphanedToolMessages } from "./conversations.ts";
import {
  formatDateTimeStr,
  formatTaskSchedule,
  getLocalDateLabel,
  getLocalTodayStr,
  setDayContext,
} from "./date.ts";
import {
  createDiagnosticTurnId,
  fingerprintSecret,
  logDiagnostic,
} from "./diagnostics.ts";
import { type HostAdapter, resolveHostAdapter } from "./host-adapter.ts";
import { getMcpStatusSummary, isMcpTool, isReadOnlyMcpTool } from "./mcp.ts";
import { saveConversations } from "./storage.ts";
import { executeTool, READ_ONLY_TOOLS } from "./tools.ts";
import type {
  ActionProposal,
  ActiveWorkContextSummary,
  AgentMode,
  Attachment,
  ChatMessage,
  CompactTaskItem,
  ConversationsStore,
  PluginConfig,
  SelectedTaskSummary,
  SpTask,
  TokenStats,
  TurnMeta,
  TurnStep,
  UndoPayload,
} from "./types.ts";

export function restoreStats(stats?: Partial<TokenStats> | null): TokenStats {
  const s = stats ? { ...stats } : {};
  return {
    promptTokens: 0,
    completionTokens: 0,
    cachedTokens: 0,
    totalTokens: 0,
    lastTurnCost: null,
    sessionCost: null,
    ...s,
  };
}

export interface AgentContextStrategy {
  contextPlacement?: "before-last-user" | "append-to-user" | "system-tail";
  toolOutputTrimThreshold?: number;
  activeTasksCap?: number;
}

function collectUndoTaskIds(
  undo: UndoPayload | null | undefined,
  out: Set<string>,
): void {
  if (!undo) return;
  if (
    (undo.type === "delete_created_task" ||
      undo.type === "restore_task" ||
      undo.type === "reparent_task") &&
    typeof undo.taskId === "string" &&
    undo.taskId.trim()
  ) {
    out.add(undo.taskId.trim());
  } else if (undo.type === "batch" && Array.isArray(undo.items)) {
    for (const item of undo.items) {
      collectUndoTaskIds(item, out);
    }
  }
}

function formatProposalStatusSuffix(proposal: ActionProposal): string {
  if (proposal.status === "pending") {
    return "\n[Card status: pending user click]";
  }
  if (proposal.status === "reverted") {
    return "\n[Card status: reverted via Undo Turn]";
  }
  const actions = Array.isArray(proposal.actions) ? proposal.actions : [];
  const taskIdSet = new Set<string>();
  let appliedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  let revertedCount = 0;
  for (const act of actions) {
    if (act.status === "applied") {
      appliedCount++;
      if (typeof act.taskId === "string" && act.taskId.trim()) {
        taskIdSet.add(act.taskId.trim());
      }
      collectUndoTaskIds(act.undo, taskIdSet);
    } else if (act.status === "skipped") {
      skippedCount++;
    } else if (act.status === "failed") {
      failedCount++;
    } else if (act.status === "reverted") {
      revertedCount++;
    }
  }
  const parts: string[] = [];
  if (taskIdSet.size > 0) {
    parts.push(`created/updated task_ids: ${[...taskIdSet].join(", ")}`);
  } else if (appliedCount > 0) {
    parts.push(`${appliedCount} applied`);
  }
  parts.push(`${skippedCount} skipped`, `${failedCount} failed`);
  if (revertedCount > 0) {
    parts.push(`${revertedCount} reverted`);
  }
  return `\n[Card status: applied (${parts.join("; ")})]`;
}

export function getLlmMessages(
  messages: ChatMessage[] | null | undefined,
  {
    trimPriorHistory = true,
    toolOutputTrimThreshold = 700,
  }: { trimPriorHistory?: boolean; toolOutputTrimThreshold?: number } = {},
): ChatMessage[] {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  let startIdx = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.isCompactDigest) {
      startIdx = i;
      break;
    }
  }
  const activeSlice = messages
    .slice(startIdx)
    .filter((m): m is ChatMessage => Boolean(m && !m.compacted));
  // Preserve leading compact digest (if any), and skip orphaned leading tool / tool_calls messages
  const firstActive = activeSlice[0];
  const leadingDigest = firstActive?.isCompactDigest ? [firstActive] : [];
  let cleanStart = leadingDigest.length;
  while (cleanStart < activeSlice.length) {
    const cur = activeSlice[cleanStart];
    if (
      cur &&
      (cur.role === "tool" ||
        (cur.role === "assistant" &&
          Array.isArray(cur.tool_calls) &&
          cur.tool_calls.length > 0))
    ) {
      cleanStart++;
    } else {
      break;
    }
  }
  const cleaned = [
    ...leadingDigest,
    ...pruneOrphanedToolMessages(activeSlice.slice(cleanStart)),
  ];
  let lastUserIdx = -1;
  let prevUserIdx = -1;
  for (let i = cleaned.length - 1; i >= 0; i--) {
    if (cleaned[i]?.role === "user") {
      if (lastUserIdx === -1) {
        lastUserIdx = i;
      } else {
        prevUserIdx = i;
        break;
      }
    }
  }
  const proposalByToolCallId = new Map<string, ActionProposal>();
  const proposeCallIds = new Set<string>();
  let lastProposalToolCallId: string | null = null;
  for (const msg of cleaned) {
    if (msg.role === "user") {
      proposeCallIds.clear();
      lastProposalToolCallId = null;
      continue;
    }
    if (msg.role === "assistant" && Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        if (tc.function.name === "propose_actions" && tc.id) {
          proposeCallIds.add(tc.id);
        }
      }
    }
    if (
      msg.role === "tool" &&
      msg.tool_call_id &&
      proposeCallIds.has(msg.tool_call_id)
    ) {
      const content = typeof msg.content === "string" ? msg.content : "";
      let isError = false;
      try {
        const parsed: unknown = JSON.parse(content);
        isError = Boolean(
          parsed &&
          typeof parsed === "object" &&
          !Array.isArray(parsed) &&
          "error" in parsed &&
          (parsed as Record<string, unknown>).error,
        );
      } catch {
        isError = content.startsWith('{"error":');
      }
      if (!isError) {
        lastProposalToolCallId = msg.tool_call_id;
      }
    }
    if (msg.role === "assistant" && msg.proposal) {
      const targetId =
        (Array.isArray(msg.tool_calls)
          ? msg.tool_calls.find(
              (tc) => tc.function.name === "propose_actions" && tc.id,
            )?.id
          : undefined) ??
        lastProposalToolCallId ??
        null;
      if (targetId) {
        proposalByToolCallId.set(targetId, msg.proposal);
      }
    }
  }
  return cleaned.map((m, idx) => {
    const isPriorTurn =
      trimPriorHistory && lastUserIdx > 0 && idx < lastUserIdx;
    const shouldStripBinaries =
      trimPriorHistory && prevUserIdx > 0 && idx < prevUserIdx;
    let content = m.content ?? null;
    if (
      isPriorTurn &&
      m.role === "tool" &&
      typeof content === "string" &&
      content.length > toolOutputTrimThreshold
    ) {
      content = `${content.slice(0, Math.max(100, toolOutputTrimThreshold - 50))}… [earlier-turn output trimmed to save context; current-turn tool calls return full untruncated output — re-call if needed]`;
    }
    if (m.role === "tool" && m.tool_call_id) {
      const proposal = proposalByToolCallId.get(m.tool_call_id);
      if (proposal) {
        const suffix = formatProposalStatusSuffix(proposal);
        content = typeof content === "string" ? `${content}${suffix}` : suffix;
      }
    }
    const out: ChatMessage = {
      role: m.isCompactDigest ? "system" : m.role,
      content,
    };
    if (m.tool_calls) out.tool_calls = m.tool_calls;
    if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
    if (!isPriorTurn) {
      if (m.reasoning) out.reasoning = m.reasoning;
      if (m.reasoning_details) out.reasoning_details = m.reasoning_details;
      if (m.thoughtSignature) out.thoughtSignature = m.thoughtSignature;
    }
    if (Array.isArray(m.attachments) && m.attachments.length > 0) {
      out.attachments = shouldStripBinaries
        ? m.attachments.map((att) => {
            if (att.kind !== "image" && att.kind !== "pdf") return att;
            const { dataUrl: _d, base64: _b, ...meta } = att;
            return { ...meta, estimatedTokens: 0, ephemeral: true };
          })
        : m.attachments;
    }
    return out;
  });
}

export function autoNameConv(
  conversations: ConversationsStore | null | undefined,
  convId: string,
): boolean {
  if (!conversations || !Array.isArray(conversations.list)) return false;
  const target = conversations.list.find((c) => c.id === convId);
  if (target?.title !== "New Chat") return false;
  const firstUser = (target.messages || []).find((m) => m.role === "user");
  if (!firstUser) return false;
  const raw = String(firstUser.displayContent || firstUser.content || "")
    .replace(/^\/[a-z0-9_-]+\s*/i, "")
    .trim();
  const fallbackName =
    Array.isArray(firstUser.attachments) && firstUser.attachments[0]?.name
      ? firstUser.attachments[0].name
      : "Chat";
  const normalized = (raw || firstUser.content || fallbackName)
    .replace(/\s+/g, " ")
    .trim();
  let title = normalized;
  if (title.length > 28) {
    const slice = title.slice(0, 28);
    const lastSpace = slice.lastIndexOf(" ");
    const cut = lastSpace >= 12 ? slice.slice(0, lastSpace) : slice;
    title = `${cut.trimEnd()}…`;
  }
  target.title = title || "Chat";
  return true;
}

export interface ContextSnapshot {
  selectedTask: SelectedTaskSummary | null;
  activeWorkContext?: ActiveWorkContextSummary | null;
  activeTasks: CompactTaskItem[];
  totalActiveTaskCount: number;
  ctx: Record<string, unknown>;
}

const SELECTED_TASK_NOTES_MAX_CHARS = 1200;

export async function buildContextSnapshot(
  apiOrHost: PluginAPI | HostAdapter,
  {
    currentTaskId = null,
    activeTasksCap = 60,
  }: {
    currentTaskId?: string | null;
    activeTasksCap?: number;
  } = {},
): Promise<ContextSnapshot> {
  try {
    const host = resolveHostAdapter(apiOrHost);
    try {
      const dayCtx = await host.workspace.getDayContext();
      if (dayCtx) setDayContext(dayCtx);
    } catch {}
    const tasks = await host.workspace.getTasks();
    const activeTasks = tasks.filter((t) => !t.isDone);
    const activeTaskIds = new Set(activeTasks.map((t) => t.id));
    const projects = await host.workspace.getAllProjects();
    const tags = await host.workspace.getAllTags();
    const selectedRaw = await host.workspace.getSelectedTask();
    let activeWorkContext: ActiveWorkContextSummary | null = null;
    try {
      const wc = await host.workspace.getActiveWorkContext();
      if (wc?.id) {
        activeWorkContext = {
          id: wc.id,
          type: wc.type,
          title: wc.title,
          taskCount: Array.isArray(wc.taskIds)
            ? wc.taskIds.filter((id) => activeTaskIds.has(id)).length
            : 0,
        };
      }
    } catch {}

    let selectedTask: SelectedTaskSummary | null = null;
    if (selectedRaw) {
      const sel = selectedRaw as SpTask & {
        subTasks?: Array<{ id: string; title: string; isDone: boolean }>;
      };
      const s = formatTaskSchedule(sel);
      const rawSubTasks = sel.subTasks || [];
      const rawNotes = sel.notes || null;
      const notes =
        rawNotes && rawNotes.length > SELECTED_TASK_NOTES_MAX_CHARS
          ? `${rawNotes.slice(0, SELECTED_TASK_NOTES_MAX_CHARS)}… [truncated; call get_task for full notes]`
          : rawNotes;
      selectedTask = {
        id: sel.id,
        title: sel.title,
        notes,
        isDone: sel.isDone,
        date: s.date,
        time: s.time,
        timeEstimate: sel.timeEstimate,
        timeSpent: sel.timeSpent,
        subTasks: rawSubTasks.map((st) => ({
          id: st.id,
          title: st.title,
          isDone: st.isDone,
        })),
      };
      if (sel.deadlineDay) selectedTask.deadlineDay = sel.deadlineDay;
      const selDeadlineWithTime = formatDateTimeStr(sel.deadlineWithTime);
      if (selDeadlineWithTime) {
        selectedTask.deadlineWithTime = selDeadlineWithTime;
      }
      if (typeof sel.priority === "number" && sel.priority > 0) {
        selectedTask.priority = sel.priority;
      }
      if (sel.projectId) selectedTask.projectId = sel.projectId;
      if (sel.tagIds?.length) selectedTask.tagIds = sel.tagIds;
    }

    const todayStr = getLocalTodayStr();
    const activeCtxProjectId =
      activeWorkContext?.type === "PROJECT" ? activeWorkContext.id : null;
    const activeCtxTagId =
      activeWorkContext?.type === "TAG" ? activeWorkContext.id : null;

    const scoreTask = (t: Task): number => {
      const d = formatTaskSchedule(t).date;
      if (d && d < todayStr) return 0; // overdue first
      if (d === todayStr) return 1; // today second
      if (
        (activeCtxProjectId && t.projectId === activeCtxProjectId) ||
        (activeCtxTagId &&
          Array.isArray(t.tagIds) &&
          t.tagIds.includes(activeCtxTagId))
      ) {
        return 2; // active work context third
      }
      return 3;
    };

    const prioritized = activeTasks
      .slice()
      .sort((a, b) => scoreTask(a) - scoreTask(b));

    const boundedIndex: CompactTaskItem[] = prioritized
      .slice(0, Math.max(1, activeTasksCap))
      .map((raw) => {
        const t = raw as SpTask;
        const s = formatTaskSchedule(t);
        const item: CompactTaskItem = { id: t.id, title: t.title };
        if (s.date) item.date = s.date;
        if (s.time) item.time = s.time;
        if (t.deadlineDay) item.deadlineDay = t.deadlineDay;
        const formattedDeadline = formatDateTimeStr(t.deadlineWithTime);
        if (formattedDeadline) item.deadlineWithTime = formattedDeadline;
        if (typeof t.priority === "number" && t.priority > 0) {
          item.priority = t.priority;
        }
        if (t.projectId) item.projectId = t.projectId;
        if (t.tagIds?.length) item.tagIds = t.tagIds;
        if (t.parentId) item.parentId = t.parentId;
        if (t.subTaskIds?.length) item.subTaskCount = t.subTaskIds.length;
        return item;
      });

    const ctx: Record<string, unknown> = {
      activeTasksIndex: boundedIndex,
      projects: projects.map((p) => ({ id: p.id, title: p.title })),
      tags: tags.map((tg) => ({ id: tg.id, title: tg.title })),
    };
    if (activeTasks.length > boundedIndex.length) {
      ctx.totalActiveTaskCount = activeTasks.length;
    }
    if (currentTaskId) ctx.currentTaskId = currentTaskId;
    if (activeWorkContext) ctx.activeWorkContext = activeWorkContext;
    if (selectedTask) ctx.selectedTask = selectedTask;
    const mcpErrors = getMcpStatusSummary().filter((s) => s.status === "error");
    if (mcpErrors.length > 0) {
      ctx.mcpErrors = mcpErrors;
    }

    return {
      selectedTask,
      activeWorkContext,
      activeTasks: boundedIndex,
      totalActiveTaskCount: activeTasks.length,
      ctx,
    };
  } catch {
    return {
      selectedTask: null,
      activeTasks: [],
      totalActiveTaskCount: 0,
      ctx: {
        currentTaskId,
        selectedTask: null,
        todayTasksSummary: [],
        overdueTasksSummary: [],
        activeTasksIndex: [],
        projects: [],
        tags: [],
      },
    };
  }
}

export function buildToolStepSummary(
  args: Record<string, unknown> | null | undefined,
  result: unknown,
  toolName?: string,
): string {
  if (Array.isArray(result)) {
    const count = result.length;
    const nounMap: Record<string, [string, string]> = {
      get_tasks: ["task", "tasks"],
      search_tasks: ["task", "tasks"],
      get_projects: ["project", "projects"],
      get_tags: ["tag", "tags"],
      get_repeating_tasks: ["repeating task", "repeating tasks"],
      get_counters: ["counter", "counters"],
    };
    const pair = (toolName && nounMap[toolName]) || ["item", "items"];
    return `${count} ${count === 1 ? pair[0] : pair[1]}`;
  }
  const res =
    result && typeof result === "object"
      ? (result as Record<string, unknown>)
      : {};
  const isErr = Boolean(res.error);
  const humanTarget =
    (typeof res._targetTitle === "string" && res._targetTitle) ||
    (typeof args?.title === "string" && args.title) ||
    (typeof args?.task_id === "string" && args.task_id
      ? `${args.task_id.slice(0, 8)}…`
      : "") ||
    (args && Array.isArray(args.task_ids)
      ? `${args.task_ids.length} tasks`
      : "");
  const extra: string[] = [];
  if (typeof args?.planned_time === "string" && args.planned_time) {
    extra.push(args.planned_time);
  }
  if (typeof args?.due_day === "string" && args.due_day) {
    extra.push(args.due_day);
  }
  if (isErr && typeof res.error === "string" && res.error) {
    extra.push(res.error);
  }
  if (humanTarget && extra.length)
    return `${humanTarget} (${extra.join(" · ")})`;
  return humanTarget || extra.join(" · ");
}

export interface AgentActionRecord {
  name: string;
  args: Record<string, unknown>;
  result: unknown;
}

export interface AgentEvent {
  type: string;
  convId?: string;
  title?: string;
  messages?: ChatMessage[];
  updatedAt?: number | undefined;
  label?: string;
  steps?: TurnStep[];
  proposal?: ActionProposal | null;
  partialMarkdown?: string;
  partialReasoning?: string;
  thinkingMs?: number;
  isThinkingActive?: boolean;
  snapshot?: ContextSnapshot;
  turnActions?: string[];
  tokenStats?: TokenStats;
  content?: string;
  reasoning?: string;
  meta?: TurnMeta | null;
  timestamp?: number | undefined;
  msgIndex?: number;
  allActions?: AgentActionRecord[];
  message?: string;
  workingMemory?: string;
}

export interface RunAgentTurnParams {
  pluginAPI: PluginAPI;
  host?: HostAdapter;
  conversations: ConversationsStore;
  convId: string;
  outboundPrompt: string;
  displayContent?: string | null;
  attachments?: Attachment[];
  config: PluginConfig;
  currentMode: AgentMode;
  currentTaskId: string | null;
  workingMemory?: string;
  getWorkingMemory?: (() => string) | null;
  tokenStats: TokenStats;
  abortController?: AbortController | null;
  onEvent?: (ev: AgentEvent) => void;
  contextStrategy?: AgentContextStrategy;
}

export async function runAgentTurn({
  pluginAPI,
  host: providedHost,
  conversations,
  convId,
  outboundPrompt,
  displayContent = null,
  attachments = [],
  config,
  currentMode,
  currentTaskId,
  workingMemory = "",
  getWorkingMemory = null,
  tokenStats,
  abortController,
  onEvent = () => {},
  contextStrategy,
}: RunAgentTurnParams): Promise<void> {
  const conv = conversations.list.find((c) => c.id === convId);
  if (!conv) throw new Error("Conversation not found");
  const host = providedHost ?? resolveHostAdapter(pluginAPI);
  const resolveMemory = () =>
    typeof getWorkingMemory === "function" ? getWorkingMemory() : workingMemory;
  let messages = Array.isArray(conv.messages) ? conv.messages : [];
  conv.messages = messages;

  const messageCountBeforeTurn = messages.length;
  const wasNewChat = conv.title === "New Chat";
  const userMsg: ChatMessage = {
    role: "user",
    content: outboundPrompt,
    timestamp: Date.now(),
  };
  if (displayContent && displayContent !== outboundPrompt) {
    userMsg.displayContent = displayContent;
  }
  if (Array.isArray(attachments) && attachments.length > 0) {
    userMsg.attachments = attachments;
  }
  messages.push(userMsg);
  const renamed = autoNameConv(conversations, convId);
  const turnActions: string[] = [];
  const allActions: AgentActionRecord[] = [];
  const turnSteps: TurnStep[] = [];
  const turnMeta: TurnMeta = {
    model: config?.model || "",
    promptTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    cachedTokens: 0,
    cost: null,
    thinkingMs: 0,
  };
  const turnReasoningParts: string[] = [];
  let turnProposal: ActionProposal | null = null;
  let roundThinkStartMs: number | null = null;
  let roundThinkEnded = false;
  let roundThinkMs = 0;

  const finalizeRoundThinkTimer = () => {
    if (roundThinkStartMs !== null && !roundThinkEnded) {
      const elapsed = Date.now() - roundThinkStartMs;
      roundThinkMs += elapsed;
      turnMeta.thinkingMs += elapsed;
      roundThinkEnded = true;
    }
  };
  const resetRoundThinkTimer = () => {
    roundThinkStartMs = null;
    roundThinkEnded = false;
    roundThinkMs = 0;
  };
  const extractMsgReasoning = (
    am: ChatMessage & { reasoning_content?: string },
  ): string =>
    am.reasoning_content ||
    am.reasoning ||
    extractTextFromReasoningDetails(am.reasoning_details) ||
    "";

  const accumulateTurnUsage = (res: LlmResponseWithUsage) => {
    const u = res?._callUsage;
    if (!u) return;
    turnMeta.promptTokens += u.promptTokens || 0;
    turnMeta.completionTokens += u.completionTokens || 0;
    turnMeta.reasoningTokens += u.reasoningTokens || 0;
    turnMeta.cachedTokens += u.cachedTokens || 0;
    if (u.cost !== null && u.cost !== undefined) {
      turnMeta.cost = (turnMeta.cost || 0) + u.cost;
    }
  };

  // Mid-turn saves are local-only (crash-recovery backup). SuperSync is an
  // append-only op-log, so the conversation is synced exactly once, at the end.
  const metaDirtyThisTurn = wasNewChat || renamed;
  const syncAtEnd = config?.syncConversations !== false;
  await saveConversations(
    host,
    conversations,
    messages,
    tokenStats,
    turnActions,
    {
      targetId: convId,
      dirtyIds: [convId],
      metaDirty: metaDirtyThisTurn,
      sync: false,
    },
  );
  messages = conv.messages;
  onEvent({
    type: "turn-started",
    convId,
    title: conv.title,
    messages: conv.messages,
    updatedAt: conv.updatedAt,
  });

  const emitThinking = (label: string, includeMessages = false) =>
    onEvent({
      type: "thinking",
      convId,
      label,
      steps: turnSteps.slice(),
      ...(includeMessages ? { messages: messages.slice() } : {}),
    });

  const handleStreamDelta = (
    delta: string | { content?: string; reasoning?: string },
  ) => {
    const partialMarkdown =
      typeof delta === "string" ? delta : delta?.content || "";
    const roundReasoning =
      delta && typeof delta === "object" ? delta.reasoning || "" : "";

    if (roundReasoning && roundThinkStartMs === null) {
      roundThinkStartMs = Date.now();
    }
    if (partialMarkdown && roundThinkStartMs !== null && !roundThinkEnded) {
      finalizeRoundThinkTimer();
    }

    const roundElapsedMs =
      roundThinkMs +
      (roundThinkStartMs !== null && !roundThinkEnded
        ? Date.now() - roundThinkStartMs
        : 0);

    onEvent({
      type: "stream-delta",
      convId,
      partialMarkdown,
      partialReasoning: roundReasoning,
      thinkingMs: roundElapsedMs,
      isThinkingActive: Boolean(roundReasoning && !partialMarkdown),
      steps: turnSteps.slice(),
    });
  };

  let ctxSnap = await buildContextSnapshot(host, {
    currentTaskId,
    ...(contextStrategy?.activeTasksCap
      ? { activeTasksCap: contextStrategy.activeTasksCap }
      : {}),
  });
  // Freeze turnCtx for LLM calls across all tool rounds of this turn so
  // prompt caching (and any uploaded PDF/image attachments) stays valid.
  const turnCtx = ctxSnap.ctx;
  const trimPriorHistory = config?.trimPriorHistory !== false;
  const llmMsgOpts: {
    trimPriorHistory: boolean;
    toolOutputTrimThreshold?: number;
  } = {
    trimPriorHistory,
    ...(contextStrategy?.toolOutputTrimThreshold
      ? { toolOutputTrimThreshold: contextStrategy.toolOutputTrimThreshold }
      : {}),
  };
  onEvent({ type: "context", convId, snapshot: ctxSnap });

  const maxRounds = 10;
  let round = 0;
  const turnId = createDiagnosticTurnId();

  logDiagnostic("info", "agent:turn", "Turn started", {
    turnId,
    convId,
    mode: currentMode,
    provider: config?.provider || "",
    model: config?.model || "",
    messageCount: messages.length,
    attachmentCount: attachments.length,
    keyInfo: fingerprintSecret(config?.apiKey),
  });

  try {
    let response = await callOpenAI({
      msgs: getLlmMessages(messages, llmMsgOpts),
      ctx: turnCtx,
      workingMemory: resolveMemory(),
      config,
      currentMode,
      activeAbortController: abortController,
      tokenStats,
      onTokenDelta: handleStreamDelta,
      sessionId: convId,
      fetchImpl: host.http.fetch,
      ...(contextStrategy?.contextPlacement
        ? { contextPlacement: contextStrategy.contextPlacement }
        : {}),
    });
    accumulateTurnUsage(response);

    while (round < maxRounds) {
      const choice = response.choices?.[0];
      if (!choice) throw new Error("No response from AI");
      const am = choice.message as ChatMessage & { reasoning_content?: string };

      if (am.tool_calls && am.tool_calls.length > 0) {
        finalizeRoundThinkTimer();

        const asstMsg: ChatMessage = {
          role: "assistant",
          content: am.content || null,
          tool_calls: am.tool_calls,
          timestamp: Date.now(),
        };
        const roundReasoning = extractMsgReasoning(am);
        if (roundReasoning) {
          asstMsg.reasoning = roundReasoning;
          turnReasoningParts.push(roundReasoning);
          turnSteps.push({
            type: "thought",
            text: roundReasoning,
            ms: roundThinkMs,
          });
        }
        if (am.reasoning_details) {
          asstMsg.reasoning_details = am.reasoning_details;
        }
        if (am.thoughtSignature) {
          asstMsg.thoughtSignature = am.thoughtSignature;
        }
        messages.push(asstMsg);
        const asstMsgIdx = messages.length - 1;
        emitThinking("Running tools...", true);

        const toolCalls = am.tool_calls;
        const pushedToolIds = new Set<string>();
        let hasFailedTool = false;
        let hasProposalInRound = false;
        const fillMissingToolResults = (
          startIdx: number,
          errorMessage: string,
        ) => {
          for (let rem = startIdx; rem < toolCalls.length; rem++) {
            const skipped = toolCalls[rem];
            if (skipped?.id && !pushedToolIds.has(skipped.id)) {
              pushedToolIds.add(skipped.id);
              messages.push({
                role: "tool",
                tool_call_id: skipped.id,
                content: JSON.stringify({ error: errorMessage }),
              });
            }
          }
        };

        try {
          for (let tcIdx = 0; tcIdx < toolCalls.length; tcIdx++) {
            const tc = toolCalls[tcIdx];
            if (!tc) continue;
            if (abortController?.signal.aborted) {
              fillMissingToolResults(tcIdx, "Execution stopped by user.");
              throw new DOMException("Execution aborted", "AbortError");
            }
            let args: Record<string, unknown> = {};
            let parseError: string | null = null;
            const rawArgs = tc.function.arguments;
            if (rawArgs?.trim()) {
              try {
                const parsed = JSON.parse(rawArgs) as unknown;
                if (
                  parsed &&
                  typeof parsed === "object" &&
                  !Array.isArray(parsed)
                ) {
                  args = parsed as Record<string, unknown>;
                } else {
                  parseError = `Invalid JSON arguments for tool ${tc.function.name}: expected a JSON object.`;
                }
              } catch (err) {
                parseError = `Invalid JSON arguments for tool ${tc.function.name}: ${err instanceof Error ? err.message : String(err)}`;
              }
            }
            emitThinking(`Running ${tc.function.name}...`);
            const toolStart = Date.now();
            const result = parseError
              ? { error: parseError }
              : await executeTool(
                  tc.function.name,
                  args,
                  host,
                  currentMode,
                  currentTaskId,
                  {
                    askAutoApproveQuickWrites: Boolean(
                      config?.askAutoApproveQuickWrites,
                    ),
                  },
                );
            allActions.push({ name: tc.function.name, args, result });
            const res =
              result && typeof result === "object"
                ? (result as Record<string, unknown>)
                : {};
            const ok = Boolean(result && !res.error);
            if (!ok) {
              hasFailedTool = true;
              logDiagnostic(
                "warn",
                "agent:tool",
                `Tool error: ${tc.function.name}`,
                {
                  turnId,
                  convId,
                  round,
                  tool: tc.function.name,
                  durationMs: Date.now() - toolStart,
                  error: typeof res.error === "string" ? res.error : "unknown",
                },
              );
            }
            if (ok && tc.function.name === "propose_actions" && res._proposal) {
              turnProposal = res._proposal as ActionProposal;
              hasProposalInRound = true;
            } else if (
              ok &&
              turnProposal &&
              !READ_ONLY_TOOLS.includes(tc.function.name) &&
              !(
                isMcpTool(tc.function.name) &&
                isReadOnlyMcpTool(tc.function.name)
              )
            ) {
              // A subsequent mutating tool succeeded in the same turn, superseding the proposal.
              turnProposal = null;
            }
            const summary = buildToolStepSummary(
              args,
              result,
              tc.function.name,
            );
            turnSteps.push({
              type: "tool",
              name: tc.function.name,
              args,
              result,
              summary,
              ok,
              undo: ok && res._undo ? (res._undo as UndoPayload) : null,
            });
            const label =
              (typeof res._targetTitle === "string" && res._targetTitle) ||
              (typeof args.title === "string" && args.title) ||
              (typeof args.task_id === "string" && args.task_id) ||
              (Array.isArray(args.task_ids)
                ? `${args.task_ids.length} tasks`
                : "");
            const timeTag =
              typeof args.planned_time === "string" && args.planned_time
                ? ` -> ${args.planned_time}`
                : "";
            const mark = ok ? "✓" : "✗";
            turnActions.push(
              `${mark} ${tc.function.name}${label ? `: ${label}` : ""}${timeTag}`,
            );

            let historyObj: unknown = result;
            if (
              result &&
              typeof result === "object" &&
              !Array.isArray(result)
            ) {
              const {
                _undo: _u,
                _targetTitle: _t,
                _proposal: _p,
                ...cleanResult
              } = result as Record<string, unknown>;
              historyObj = cleanResult;
            }
            const historyContent = JSON.stringify(historyObj);
            pushedToolIds.add(tc.id);
            messages.push({
              role: "tool",
              tool_call_id: tc.id,
              content: historyContent,
            });
          }
        } catch (loopErr) {
          const isAbort =
            (loopErr instanceof Error && loopErr.name === "AbortError") ||
            Boolean(abortController?.signal.aborted);
          fillMissingToolResults(
            0,
            isAbort
              ? "Execution stopped by user."
              : "Execution interrupted before tool completed.",
          );
          throw loopErr;
        }

        const isStandaloneProposal =
          hasProposalInRound &&
          !hasFailedTool &&
          Boolean(turnProposal) &&
          toolCalls.length === 1 &&
          typeof am.content === "string" &&
          am.content.trim().length > 0;

        if (isStandaloneProposal && turnProposal) {
          const combinedReasoning = turnReasoningParts.join("\n\n---\n\n");
          if (combinedReasoning) {
            asstMsg.reasoning = combinedReasoning;
          }
          if (turnSteps.length > 0) {
            asstMsg.steps = turnSteps.slice();
          }
          asstMsg.proposal = turnProposal;
          if (
            turnMeta.promptTokens > 0 ||
            turnMeta.completionTokens > 0 ||
            turnMeta.thinkingMs > 0
          ) {
            asstMsg.meta = { ...turnMeta };
          }
          conv.updatedAt = Math.max(
            conv.updatedAt || 0,
            asstMsg.timestamp || Date.now(),
          );
          onEvent({
            type: "assistant-final",
            convId,
            content: asstMsg.content || "",
            reasoning: asstMsg.reasoning || "",
            steps: asstMsg.steps || [],
            proposal: asstMsg.proposal || null,
            meta: asstMsg.meta || null,
            timestamp: asstMsg.timestamp,
            msgIndex: asstMsgIdx,
            allActions,
            messages: messages.slice(),
            updatedAt: conv.updatedAt,
          });
          break;
        }

        await saveConversations(
          host,
          conversations,
          messages,
          tokenStats,
          turnActions,
          { targetId: convId, dirtyIds: [convId], sync: false },
        );
        messages = conv.messages;
        onEvent({
          type: "tool-round",
          convId,
          turnActions: turnActions.slice(),
          steps: turnSteps.slice(),
          tokenStats: { ...tokenStats },
          messages: messages.slice(),
        });

        ctxSnap = await buildContextSnapshot(host, {
          currentTaskId,
          ...(contextStrategy?.activeTasksCap
            ? { activeTasksCap: contextStrategy.activeTasksCap }
            : {}),
        });
        onEvent({ type: "context", convId, snapshot: ctxSnap });

        round++;
        if (round >= maxRounds) break;

        resetRoundThinkTimer();
        response = await callOpenAI({
          msgs: getLlmMessages(messages, llmMsgOpts),
          ctx: turnCtx,
          workingMemory: resolveMemory(),
          config,
          currentMode,
          activeAbortController: abortController,
          tokenStats,
          onTokenDelta: handleStreamDelta,
          sessionId: convId,
          fetchImpl: host.http.fetch,
          ...(contextStrategy?.contextPlacement
            ? { contextPlacement: contextStrategy.contextPlacement }
            : {}),
        });
        accumulateTurnUsage(response);
      } else {
        finalizeRoundThinkTimer();
        let finalContent = am.content;
        if (!finalContent && choice.finish_reason === "length") {
          finalContent =
            "*(Reasoning token budget exhausted `max_tokens` before visible output could be completed. Increase Max Tokens in Settings.)*";
        }
        const finalMsg: ChatMessage = {
          role: "assistant",
          content: finalContent,
          timestamp: Date.now(),
        };
        const finalRoundReasoning = extractMsgReasoning(am);
        if (finalRoundReasoning) {
          turnSteps.push({
            type: "thought",
            text: finalRoundReasoning,
            ms: roundThinkMs,
          });
        }
        const combinedReasoning = [
          ...turnReasoningParts,
          ...(finalRoundReasoning ? [finalRoundReasoning] : []),
        ].join("\n\n---\n\n");
        if (combinedReasoning) {
          finalMsg.reasoning = combinedReasoning;
        }
        if (turnSteps.length > 0) {
          finalMsg.steps = turnSteps.slice();
        }
        if (turnProposal) {
          finalMsg.proposal = turnProposal;
        }
        if (am.reasoning_details) {
          finalMsg.reasoning_details = am.reasoning_details;
        }
        if (am.thoughtSignature) {
          finalMsg.thoughtSignature = am.thoughtSignature;
        }
        if (
          turnMeta.promptTokens > 0 ||
          turnMeta.completionTokens > 0 ||
          turnMeta.thinkingMs > 0
        ) {
          finalMsg.meta = { ...turnMeta };
        }
        messages.push(finalMsg);
        conv.updatedAt = Math.max(
          conv.updatedAt || 0,
          finalMsg.timestamp || Date.now(),
        );
        onEvent({
          type: "assistant-final",
          convId,
          content: finalContent || "(No response)",
          reasoning: finalMsg.reasoning || "",
          steps: finalMsg.steps || [],
          proposal: finalMsg.proposal || null,
          meta: finalMsg.meta || null,
          timestamp: finalMsg.timestamp,
          msgIndex: messages.length - 1,
          allActions,
          messages: messages.slice(),
          updatedAt: conv.updatedAt,
        });
        break;
      }
    }

    if (round >= maxRounds) {
      const maxMsg: ChatMessage = {
        role: "assistant",
        content: "Max rounds reached.",
        timestamp: Date.now(),
        ...(turnSteps.length > 0 ? { steps: turnSteps.slice() } : {}),
      };
      messages.push(maxMsg);
      conv.updatedAt = Math.max(
        conv.updatedAt || 0,
        maxMsg.timestamp || Date.now(),
      );
      onEvent({
        type: "assistant-final",
        convId,
        content: "Max rounds reached.",
        steps: maxMsg.steps || [],
        timestamp: maxMsg.timestamp,
        msgIndex: messages.length - 1,
        allActions,
        messages: messages.slice(),
        updatedAt: conv.updatedAt,
      });
    }
  } catch (e) {
    if (
      (e instanceof Error && e.name === "AbortError") ||
      abortController?.signal.aborted
    ) {
      if (allActions.length > 0 || turnSteps.length > 0) {
        messages.push({
          role: "assistant",
          content: "Execution stopped by user. Prior actions were retained.",
          timestamp: Date.now(),
          ...(turnSteps.length > 0 ? { steps: turnSteps.slice() } : {}),
        });
      } else {
        messages.length = messageCountBeforeTurn;
      }
      const hasTurnMeta =
        turnMeta.promptTokens > 0 ||
        turnMeta.completionTokens > 0 ||
        turnMeta.cachedTokens > 0 ||
        turnMeta.cost !== null;
      onEvent({
        type: "aborted",
        convId,
        allActions,
        messages: messages.slice(),
        updatedAt: conv.updatedAt,
        ...(hasTurnMeta ? { meta: turnMeta } : {}),
      });
      logDiagnostic("info", "agent:turn", "Turn aborted", {
        turnId,
        convId,
        round,
        actionCount: allActions.length,
      });
    } else {
      const errMsg = e instanceof Error ? e.message : String(e);
      const alreadyLogged = e instanceof Error && e.name === "HttpError";
      logDiagnostic(alreadyLogged ? "debug" : "error", "agent:turn", errMsg, {
        turnId,
        convId,
        round,
        provider: config?.provider || "",
        model: config?.model || "",
        actionCount: allActions.length,
      });
      if (allActions.length > 0 || turnSteps.length > 0) {
        messages.push({
          role: "assistant",
          content: `Error: ${errMsg} (Prior tool actions from this turn were retained.)`,
          timestamp: Date.now(),
          ...(turnSteps.length > 0 ? { steps: turnSteps.slice() } : {}),
        });
      }
      const hasTurnMeta =
        turnMeta.promptTokens > 0 ||
        turnMeta.completionTokens > 0 ||
        turnMeta.cachedTokens > 0 ||
        turnMeta.cost !== null;
      onEvent({
        type: "error",
        convId,
        message: errMsg,
        ...(hasTurnMeta ? { meta: turnMeta } : {}),
      });
    }
  }

  await saveConversations(
    host,
    conversations,
    messages,
    tokenStats,
    turnActions,
    {
      targetId: convId,
      dirtyIds: [convId],
      metaDirty: metaDirtyThisTurn,
      sync: syncAtEnd,
    },
  );
  onEvent({
    type: "complete",
    convId,
    messages: conv.messages,
    updatedAt: conv.updatedAt,
    tokenStats: { ...tokenStats },
    turnActions: turnActions.slice(),
  });
}

export interface RunCompactTurnParams {
  pluginAPI: PluginAPI;
  host?: HostAdapter;
  conversations: ConversationsStore;
  convId: string;
  extraInstruction?: string;
  config: PluginConfig;
  workingMemory?: string;
  tokenStats: TokenStats;
  turnActions?: string[];
  abortController?: AbortController | null;
}

export interface RunCompactTurnResult {
  skipped: boolean;
  beforeTokens?: number;
  afterTokens?: number;
  workingMemory: string;
  summary?: string;
  messages?: ChatMessage[];
  updatedAt?: number;
  tokenStats?: TokenStats;
  usage?: NonNullable<LlmResponseWithUsage["_callUsage"]>;
}

export async function runCompactTurn({
  pluginAPI,
  host: providedHost,
  conversations,
  convId,
  extraInstruction = "",
  config,
  workingMemory = "",
  tokenStats,
  turnActions = [],
  abortController,
}: RunCompactTurnParams): Promise<RunCompactTurnResult> {
  const conv = conversations.list.find((c) => c.id === convId);
  if (!conv) throw new Error("Conversation not found");
  const host = providedHost ?? resolveHostAdapter(pluginAPI);
  const messages = Array.isArray(conv.messages) ? conv.messages : [];
  conv.messages = messages;

  const activeWindow = getLlmMessages(messages);
  if (activeWindow.length < 3) {
    return { skipped: true, workingMemory };
  }

  const beforeTokens =
    tokenStats.totalTokens || estimateTokenCount(JSON.stringify(activeWindow));

  const summaryPrompt: ChatMessage[] = [
    {
      role: "system",
      content:
        "Summarize this task conversation thread.\n" +
        "Return JSON with a single field:\n" +
        "1) 'threadSummary': Concise summary of active tasks, decisions, and next steps.",
    },
    {
      role: "user",
      content: `Today: ${getLocalDateLabel()}\n\n${extraInstruction ? `Focus: ${extraInstruction}\n\n` : ""}Conversation to compress:\n${JSON.stringify(activeWindow)}`,
    },
  ];

  const data = await callCompactLlm({
    summaryPrompt,
    config,
    activeAbortController: abortController ?? null,
    tokenStats,
    sessionId: convId,
    fetchImpl: host.http.fetch,
  });
  let parsed: { threadSummary?: string } = {};
  try {
    parsed = JSON.parse(data?.choices?.[0]?.message?.content || "{}") as {
      threadSummary?: string;
    };
  } catch {
    parsed = {
      threadSummary:
        data?.choices?.[0]?.message?.content || "Context compacted.",
    };
  }

  const summaryText = parsed.threadSummary || "Context compacted.";

  // Keep all earlier messages in `messages` for scrolling in the UI,
  // mark every prior message as compacted, and append the digest at the end
  // so the divider and summary card appear immediately at the bottom of chat.
  for (let i = 0; i < messages.length; i++) {
    const existingMsg = messages[i];
    if (existingMsg) {
      messages[i] = { ...existingMsg, compacted: true };
    }
  }
  const digestMsg: ChatMessage = {
    role: "assistant",
    content: `**[Active Context Digest]**\n${summaryText}`,
    isCompactDigest: true,
    timestamp: Date.now(),
  };
  messages.push(digestMsg);

  const afterTokens = estimateTokenCount(
    JSON.stringify(getLlmMessages(messages)),
  );
  tokenStats.promptTokens = afterTokens;
  tokenStats.completionTokens = 0;
  tokenStats.totalTokens = afterTokens;

  await saveConversations(
    host,
    conversations,
    messages,
    tokenStats,
    turnActions,
    {
      targetId: convId,
      dirtyIds: [convId],
      sync: config?.syncConversations !== false,
    },
  );

  return {
    skipped: false,
    beforeTokens,
    afterTokens,
    workingMemory,
    summary: summaryText,
    messages: conv.messages,
    ...(conv.updatedAt !== undefined ? { updatedAt: conv.updatedAt } : {}),
    tokenStats: { ...tokenStats },
    ...(data._callUsage ? { usage: data._callUsage } : {}),
  };
}
