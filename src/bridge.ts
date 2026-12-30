// ==================== TYPED HOST <-> IFRAME BRIDGE PROTOCOL ====================
import * as z from "zod/mini";
import type {
  AgentActionRecord,
  AgentEvent,
  ContextSnapshot,
} from "./agent.ts";
import type { DiagnosticLogEntry } from "./diagnostics.ts";
import type {
  AgentMode,
  Attachment,
  ChatMessage,
  ConversationsStore,
  McpServerStatus,
  TokenStats,
  TurnStep,
} from "./types.ts";

export const BRIDGE_CHANNEL = "sp-ai-assistant" as const;

export interface HostActiveRun {
  kind?: "chat" | "compact";
  convId: string;
  status: string;
  thinkingLabel?: string;
  streamingText?: string;
  streamingReasoning?: string;
  steps?: TurnStep[];
  allActions?: AgentActionRecord[];
  turnActions?: string[];
  tokenStats?: Partial<TokenStats>;
  messages?: ChatMessage[];
}

export type IframeToHostMsg =
  | { type: "handshake" }
  | { type: "iframe-unload" }
  | { type: "sync-mcp"; force?: boolean }
  | { type: "refresh-memory"; workingMemory?: string }
  | {
      type: "run-turn";
      convId: string;
      outboundPrompt: string;
      displayContent?: string | null;
      attachments?: Attachment[];
      currentMode?: AgentMode;
      conversations?: ConversationsStore;
      tokenStats?: Partial<TokenStats>;
      turnActions?: string[];
    }
  | {
      type: "run-compact";
      convId: string;
      extraInstruction?: string;
      conversations?: ConversationsStore;
      tokenStats?: Partial<TokenStats>;
      turnActions?: string[];
    }
  | { type: "stop-run" }
  | { type: "clear-logs" }
  | {
      type: "secret-request";
      requestId: string;
      op: "get" | "set" | "delete";
      key: string;
      value?: string;
    };

export type IframeToHostEnvelope = IframeToHostMsg & {
  channel: typeof BRIDGE_CHANNEL;
};

type AgentBridgeEventType =
  | "turn-started"
  | "thinking"
  | "stream-delta"
  | "context"
  | "tool-round"
  | "assistant-final"
  | "aborted"
  | "error"
  | "complete"
  | "memory-updated"
  | "config-required"
  | "compact-complete"
  | "compact-aborted";

export type HostToIframeMsg =
  | {
      type: "host-state";
      mcpSummary?: McpServerStatus[];
      workingMemory?: string;
      currentTaskId?: string | null;
      contextSnapshot?: ContextSnapshot | null;
      activeRun?: HostActiveRun | null;
      hostLogs?: DiagnosticLogEntry[];
      hostErrors?: DiagnosticLogEntry[];
    }
  | { type: "host-log"; entry: DiagnosticLogEntry }
  | {
      type: "secret-response";
      requestId: string;
      ok: boolean;
      value?: string | null;
      error?: string;
    }
  | { type: "mcp-summary"; mcpSummary: McpServerStatus[] }
  | { type: "host-data-changed" }
  | { type: "host-day-change" }
  | { type: "host-work-context-change" }
  | { type: "host-current-task-change"; taskId: string | null }
  | { type: "host-persisted-data-changed" }
  | (Omit<AgentEvent, "type"> & {
      type: AgentBridgeEventType;
      skipped?: boolean;
      beforeTokens?: number;
      afterTokens?: number;
      mcpSummary?: McpServerStatus[];
    });

export type HostToIframeEnvelope = HostToIframeMsg & {
  channel: typeof BRIDGE_CHANNEL;
};

const HOST_TO_IFRAME_TYPES = [
  "host-state",
  "host-log",
  "secret-response",
  "mcp-summary",
  "host-data-changed",
  "host-day-change",
  "host-work-context-change",
  "host-current-task-change",
  "host-persisted-data-changed",
  "turn-started",
  "thinking",
  "stream-delta",
  "context",
  "tool-round",
  "assistant-final",
  "aborted",
  "error",
  "complete",
  "memory-updated",
  "config-required",
  "compact-complete",
  "compact-aborted",
] as const;

const HostToIframeEnvelopeSchema = z.looseObject({
  channel: z.literal(BRIDGE_CHANNEL),
  type: z.enum(HOST_TO_IFRAME_TYPES),
});

const IframeToHostEnvelopeSchema = z.discriminatedUnion("type", [
  z.looseObject({
    channel: z.literal(BRIDGE_CHANNEL),
    type: z.literal("handshake"),
  }),
  z.looseObject({
    channel: z.literal(BRIDGE_CHANNEL),
    type: z.literal("iframe-unload"),
  }),
  z.looseObject({
    channel: z.literal(BRIDGE_CHANNEL),
    type: z.literal("sync-mcp"),
    force: z.optional(z.boolean()),
  }),
  z.looseObject({
    channel: z.literal(BRIDGE_CHANNEL),
    type: z.literal("refresh-memory"),
    workingMemory: z.optional(z.string()),
  }),
  z.looseObject({
    channel: z.literal(BRIDGE_CHANNEL),
    type: z.literal("run-turn"),
    convId: z.string(),
    outboundPrompt: z.string(),
  }),
  z.looseObject({
    channel: z.literal(BRIDGE_CHANNEL),
    type: z.literal("run-compact"),
    convId: z.string(),
    extraInstruction: z.optional(z.string()),
  }),
  z.looseObject({
    channel: z.literal(BRIDGE_CHANNEL),
    type: z.literal("stop-run"),
  }),
  z.looseObject({
    channel: z.literal(BRIDGE_CHANNEL),
    type: z.literal("clear-logs"),
  }),
  z.looseObject({
    channel: z.literal(BRIDGE_CHANNEL),
    type: z.literal("secret-request"),
    requestId: z.string(),
    op: z.enum(["get", "set", "delete"]),
    key: z.string(),
    value: z.optional(z.string()),
  }),
]);

function isAllowedBridgeOrigin(origin: string | undefined): boolean {
  if (!origin || origin === "null") return true;
  if (typeof window === "undefined" || !window.location?.origin) return true;
  const selfOrigin = window.location.origin;
  if (
    origin === "file://" &&
    (selfOrigin === "file://" || selfOrigin === "null")
  ) {
    return true;
  }
  return origin === selfOrigin;
}

export function isHostBridgeMessage(
  event: MessageEvent,
): event is MessageEvent<HostToIframeEnvelope> {
  if (!HostToIframeEnvelopeSchema.safeParse(event?.data).success) {
    return false;
  }
  if (
    typeof window !== "undefined" &&
    window.parent &&
    window.parent !== window &&
    event.source &&
    event.source !== window.parent
  ) {
    return false;
  }
  const opaqueIframeFromParent =
    typeof window !== "undefined" &&
    Boolean(window.parent) &&
    window.parent !== window &&
    event.source === window.parent &&
    window.location?.origin === "null";
  if (!opaqueIframeFromParent && !isAllowedBridgeOrigin(event.origin)) {
    return false;
  }
  return true;
}

export function isIframeBridgeMessage(
  event: MessageEvent,
  expectedSource?: MessageEventSource | null,
): event is MessageEvent<IframeToHostEnvelope> {
  if (!IframeToHostEnvelopeSchema.safeParse(event?.data).success) {
    return false;
  }
  if (!isAllowedBridgeOrigin(event.origin)) {
    return false;
  }
  if (expectedSource && event.source && event.source !== expectedSource) {
    return false;
  }
  return true;
}
