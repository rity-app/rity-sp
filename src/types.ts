import type {
  PluginAPI as SuperProductivityPluginAPI,
  Task,
} from "@super-productivity/plugin-api";

declare global {
  const __PLUGIN_VERSION__: string | undefined;
  type PluginAPI = SuperProductivityPluginAPI;
}

export type ProviderId = "openrouter" | "google" | "custom";
export type AgentMode = "build" | "plan";

export interface ModelPricing {
  input: number | null;
  output: number | null;
  cacheRead: number | null;
}

export interface ReasoningMeta {
  supportedEfforts?: string[] | null;
  defaultEffort?: string | null;
  defaultEnabled?: boolean | null;
  supportsMaxTokens?: boolean;
  mandatory?: boolean;
  supportsReasoningParam?: boolean;
  supportsThinking?: boolean;
}

export interface CatalogModel {
  id: string;
  name: string;
  contextLength: number | null;
  maxOutput: number | null;
  modality: string | null;
  pricing: ModelPricing | null;
  reasoning: ReasoningMeta | null;
}

export interface PluginConfig {
  provider?: ProviderId;
  apiKey?: string;
  baseUrl?: string | undefined;
  model?: string;
  providerModels?: Partial<Record<ProviderId, string>>;
  modelPricing?: ModelPricing | null;
  maxTokens?: number | undefined;
  temperature?: number | undefined;
  reasoningEffort?: string;
  reasoningBudget?: number | undefined;
  reasoningExclude?: boolean;
  orZdr?: boolean;
  orDataCollection?: "" | "deny" | "allow";
  orSort?: "" | "price" | "throughput" | "latency";
  orRequireParams?: boolean;
  orAllowFallbacks?: boolean;
  orOnlyProviders?: string;
  orIgnoreProviders?: string;
  orOrderProviders?: string;
  orFallbackModels?: string;
  orWebSearch?: boolean;
  orWebEngine?: string;
  orContextCompression?: boolean;
  trimPriorHistory?: boolean;
  googleIncludeThoughts?: boolean;
  googleSearchGrounding?: boolean;
  showThoughts?: boolean;
  showToolCalls?: boolean;
  sendWithEnter?: boolean;
  askAutoApproveQuickWrites?: boolean;
  /** Sync chat history via persistDataSynced (SuperSync). Default true. */
  syncConversations?: boolean;
  customRules?: string;
  customSkills?: string | SkillDefinition[];
  disabledDefaultSkills?: string[];
  mcpEndpoints?: string;
  mcpAuthTokens?: Record<string, string>;
  /** Machine-local stdio MCP servers (embedded desktop only; never synced). */
  mcpStdioServers?: McpStdioServerConfig[];
  basePrompt?: string;
}

export interface McpStdioServerConfig {
  id: string;
  command: string;
  args?: string[];
  protocolVersion?: "2025-11-25" | "2026-07-28";
  enabled?: boolean;
}

export interface SkillDefinition {
  command: string;
  name: string;
  description: string;
  mode?: AgentMode | null;
  prompt?: string;
  builtin?: boolean;
}

export interface TokenStats {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  totalTokens: number;
  lastTurnCost: number | null;
  sessionCost: number | null;
}

export interface Attachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  kind: "text" | "image" | "pdf";
  estimatedTokens: number;
  text?: string;
  dataUrl?: string;
  base64?: string;
  pageCount?: number;
  ephemeral?: boolean;
}

export type SpTask = Task & {
  deadlineDay?: string | null;
  deadlineWithTime?: number | null;
  priority?: number | null;
};

export type UndoPayload =
  | { type: "delete_created_task"; taskId: string }
  | {
      type: "restore_task";
      taskId: string;
      snapshot: Partial<Task> & Record<string, unknown>;
    }
  | {
      type: "reparent_task";
      projectId: string;
      taskId: string;
      prevParentId: string | null;
    }
  | { type: "delete_created_project"; projectId: string }
  | {
      type: "restore_project";
      projectId: string;
      snapshot: Record<string, unknown>;
    }
  | {
      type: "restore_tag";
      tagId: string;
      snapshot: Record<string, unknown>;
    }
  | {
      type: "restore_counter";
      counterId: string;
      action: "set_today" | "set_date" | "toggle" | "meta";
      value?: number;
      date?: string;
      snapshot?: Record<string, unknown>;
    }
  | {
      type: "restore_order";
      contextId: string;
      contextType: "project" | "task";
      taskIds: string[];
    }
  | {
      type: "restore_repeat_cfg";
      repeatCfgId: string;
      snapshot: Record<string, unknown>;
    }
  | { type: "restore_memory"; previous: string }
  | { type: "batch"; items: UndoPayload[] };

export type TurnStep =
  | { type: "thought"; text: string; ms?: number }
  | {
      type: "tool";
      name: string;
      args?: Record<string, unknown>;
      result?: unknown;
      summary?: string;
      ok?: boolean;
      undo?: UndoPayload | null;
      _reverted?: boolean;
    };

export interface TurnMeta {
  model: string;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  cost: number | null;
  thinkingMs: number;
}

export interface ToolCall {
  id: string;
  type: "function";
  thoughtSignature?: string;
  function: {
    name: string;
    arguments: string;
  };
}

export type ProposableToolName =
  | "create_task"
  | "update_task"
  | "complete_task"
  | "delete_task"
  | "plan_tasks_for_today"
  | "reorder_tasks"
  | "manage_project"
  | "manage_tag"
  | "manage_repeating_task"
  | "update_counter"
  | "update_memory";

export interface ProposedAction {
  id: string;
  label: string;
  detail?: string;
  tool: ProposableToolName;
  args: Record<string, unknown>;
  checked?: boolean;
  status?: "pending" | "applied" | "failed" | "skipped" | "reverted";
  error?: string;
  undo?: UndoPayload | null;
  taskId?: string;
}

export interface ActionProposal {
  id: string;
  summary: string;
  actions: ProposedAction[];
  status: "pending" | "applied" | "reverted";
}

export interface ChatMessage {
  role: "user" | "assistant" | "tool" | "system";
  content: string | null;
  displayContent?: string;
  timestamp?: number;
  compacted?: boolean;
  isCompactDigest?: boolean;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
  reasoning?: string;
  reasoning_details?: Array<Record<string, unknown>>;
  thoughtSignature?: string;
  steps?: TurnStep[];
  proposal?: ActionProposal;
  meta?: TurnMeta;
  attachments?: Attachment[];
}

export interface Conversation {
  id: string;
  title: string;
  createdAt?: number;
  updatedAt?: number;
  messages: ChatMessage[];
  tokenStats?: TokenStats;
  modifiedTurnItems?: string[];
  streamingDraft?: { content: string; updatedAt: number };
}

export interface ConversationsStore {
  activeId: string | null;
  metaUpdatedAt?: number;
  list: Conversation[];
  _deletedMap?: Record<string, number>;
  _needsSyncIds?: string[];
  _metaDirty?: boolean;
  _pendingEvictedIds?: string[];
}

export interface ActiveWorkContextSummary {
  id: string;
  type: "PROJECT" | "TAG" | "TODAY";
  title: string;
  taskCount: number;
}

export interface CompactTaskItem {
  id: string;
  title: string;
  date?: string;
  time?: string;
  deadlineDay?: string;
  deadlineWithTime?: string;
  priority?: number;
  projectId?: string;
  tagIds?: string[];
  parentId?: string;
  subTaskCount?: number;
}

export interface SelectedTaskSummary {
  id: string;
  title: string;
  notes: string | null;
  isDone: boolean;
  date: string | null;
  time: string | null;
  deadlineDay?: string;
  deadlineWithTime?: string;
  priority?: number;
  projectId?: string;
  tagIds?: string[];
  timeEstimate: number;
  timeSpent: number;
  subTasks: Array<{ id: string; title: string; isDone: boolean }>;
}

export interface McpServerStatus {
  url: string;
  status: "connecting" | "connected" | "error";
  toolCount: number;
  error: string | null;
}

export interface OpenAiToolDefinition {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}
