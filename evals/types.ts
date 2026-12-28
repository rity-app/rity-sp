import type { Project, Tag } from "@super-productivity/plugin-api";
import type { AgentActionRecord, AgentContextStrategy } from "../src/agent.ts";
import type {
  ActionProposal,
  AgentMode,
  Attachment,
  PluginConfig,
  SpTask,
} from "../src/types.ts";

export interface EvalWorkspaceState {
  tasks: SpTask[];
  archivedTasks: SpTask[];
  projects: Project[];
  tags: Tag[];
  selectedTaskId: string | null;
  activeWorkContext: {
    id: string;
    type: "PROJECT" | "TAG" | "TODAY";
    title: string;
    taskIds: string[];
  } | null;
  memory: string;
  todayStr: string;
  created: Array<Record<string, unknown>>;
  updated: Array<{ id: string; patch: Record<string, unknown> }>;
  deleted: string[];
  repeatCfgs: Array<Record<string, unknown>>;
  counters: Array<Record<string, unknown>>;
  trackedTaskId: string | null;
}

interface EvalTurnSpec {
  prompt: string;
  mode?: AgentMode;
  currentTaskId?: string | null;
  attachments?: Attachment[];
}

export interface EvalTurnOutcome {
  prompt: string;
  mode: AgentMode;
  assistantText: string;
  reasoning: string;
  actions: AgentActionRecord[];
  error: string | null;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  totalTokens: number;
  cost: number | null;
  durationMs: number;
  toolRounds: number;
  proposal: ActionProposal | null;
  memoryBefore?: string;
  memoryAfter?: string;
}

interface EvalCheckContext {
  state: EvalWorkspaceState;
  initialState: EvalWorkspaceState;
  turns: EvalTurnOutcome[];
  allActions: AgentActionRecord[];
  finalAssistantText: string;
  judge: (
    rubric: string,
    extraContext?: string,
  ) => Promise<{
    pass: boolean;
    reason: string;
  }>;
}

type EvalCheckResult = boolean | { ok: boolean; reason?: string | undefined };

export interface EvalScenario {
  id: string;
  name: string;
  category: string;
  description?: string;
  tags?: string[];
  mode?: AgentMode;
  autoConfirm?: boolean;
  seed?: (todayStr: string) => Partial<EvalWorkspaceState>;
  turns: EvalTurnSpec[];
  check: (ctx: EvalCheckContext) => EvalCheckResult | Promise<EvalCheckResult>;
  judgeRubric?: string;
}

export interface EvalVariant {
  id: string;
  label: string;
  description?: string;
  configOverrides?: Partial<PluginConfig>;
  contextStrategy?: AgentContextStrategy;
  modeOverride?: AgentMode;
}

export interface EvalTrialResult {
  scenarioId: string;
  scenarioName: string;
  category: string;
  variantId: string;
  trialIndex: number;
  passed: boolean;
  reason: string;
  error: string | null;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  totalTokens: number;
  cost: number | null;
  durationMs: number;
  httpFirstByteMs: number | null;
  httpRequests: number;
  toolCalls: number;
  toolErrors: number;
  turns: EvalTurnOutcome[];
  judgeResult?: { pass: boolean; reason: string } | undefined;
}

export interface EvalSummary {
  variantId: string;
  label: string;
  trials: number;
  scenarios: number;
  passed: number;
  passRate: number;
  passAtK: number;
  passPowK: number;
  totalPromptTokens: number;
  totalCompletionTokens: number;
  totalCachedTokens: number;
  cacheHitRate: number;
  totalCost: number | null;
  meanLatencyMs: number;
  meanHttpFirstByteMs: number | null;
  p50LatencyMs: number;
  p95LatencyMs: number;
  meanToolCalls: number;
  meanToolErrors: number;
  byCategory: Record<
    string,
    { passed: number; total: number; passRate: number }
  >;
}
