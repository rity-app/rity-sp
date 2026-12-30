import * as z from "zod/mini";
import {
  sanitizeMessagesForStorage,
  stripAttachmentsForStorage,
} from "./attachments.ts";
import { MAX_CONVERSATIONS, MAX_MESSAGES } from "./config.ts";
import { findEvictionCandidate, sliceMessagesSafely } from "./storage.ts";
import type {
  ActionProposal,
  Attachment,
  ChatMessage,
  Conversation,
  ConversationsStore,
  ProposableToolName,
  ProposedAction,
  TokenStats,
  ToolCall,
  TurnMeta,
  TurnStep,
} from "./types.ts";

// Marker written into "Export All Sessions" bundles so imports can be
// validated without guessing at the shape of the payload.
export const SESSION_BUNDLE_SCHEMA = "ai-assistant-sessions";
export const SESSION_BUNDLE_VERSION = 1;

const MAX_TITLE_LENGTH = 120;
const DEFAULT_TITLE = "Imported Chat";
const EXPORTED_DETAILS_RE =
  /<details>\s*<summary>(?:Thought\b|✓ Tool:|✗ Tool:|Tool:)[\s\S]*?<\/details>/g;

const ROLE_HEADINGS: Record<string, ChatMessage["role"]> = {
  "## Assistant": "assistant",
  "## You": "user",
  "## User": "user",
};

const FiniteNum = z.number();
const NonEmptyTrimmedString = z.string().check(z.trim(), z.minLength(1));

const TokenStatsSchema = z.object({
  promptTokens: z.catch(FiniteNum, 0),
  completionTokens: z.catch(FiniteNum, 0),
  cachedTokens: z.catch(FiniteNum, 0),
  totalTokens: z.catch(FiniteNum, 0),
  lastTurnCost: z.catch(z.nullable(FiniteNum), null),
  sessionCost: z.catch(z.nullable(FiniteNum), null),
});

const TurnMetaSchema = z
  .object({
    model: z.optional(z.string()),
    promptTokens: z.optional(FiniteNum),
    completionTokens: z.optional(FiniteNum),
    reasoningTokens: z.optional(FiniteNum),
    cachedTokens: z.optional(FiniteNum),
    cost: z.optional(z.nullable(FiniteNum)),
    thinkingMs: z.optional(FiniteNum),
  })
  .check(
    z.refine(
      (v) =>
        v.model !== undefined ||
        v.promptTokens !== undefined ||
        v.completionTokens !== undefined ||
        v.thinkingMs !== undefined,
    ),
  );

const StandardToolCallSchema = z.object({
  id: z.optional(z.string()),
  thoughtSignature: z.optional(z.string()),
  function: z.object({
    name: NonEmptyTrimmedString,
    arguments: z.unknown(),
  }),
});

const TraceToolCallSchema = z.object({
  id: z.optional(z.string()),
  name: NonEmptyTrimmedString,
  arguments: z.unknown(),
});

const RawAttachmentSchema = z.object({
  id: z.optional(z.string()),
  name: NonEmptyTrimmedString,
  kind: z.enum(["text", "image", "pdf"]),
  mimeType: z.optional(z.string()),
  size: z.optional(FiniteNum.check(z.nonnegative())),
  estimatedTokens: z.optional(FiniteNum.check(z.nonnegative())),
  pageCount: z.optional(FiniteNum.check(z.positive())),
  text: z.optional(z.string()),
});

const ThoughtStepSchema = z.object({
  type: z.literal("thought"),
  text: z.catch(z.string(), ""),
  ms: z.optional(FiniteNum),
});

const ToolStepSchema = z.object({
  type: z.literal("tool"),
  name: z.catch(z.string(), ""),
  args: z.optional(z.record(z.string(), z.unknown())),
  result: z.optional(z.unknown()),
  summary: z.optional(z.string()),
  ok: z.optional(z.boolean()),
  _reverted: z.optional(z.boolean()),
});

const RawMessageSchema = z.object({
  role: z.enum(["user", "assistant", "tool"]),
  content: z.optional(z.string()),
  result: z.optional(z.unknown()),
  tool_calls: z.optional(z.array(z.unknown())),
  tool_call_id: z.optional(z.string()),
  name: z.optional(z.string()),
  reasoning: z.optional(z.string()),
  reasoning_details: z.optional(z.array(z.unknown())),
  thoughtSignature: z.optional(z.string()),
  displayContent: z.optional(z.string()),
  timestamp: z.optional(FiniteNum),
  meta: z.optional(z.unknown()),
  isCompactDigest: z.optional(z.boolean()),
  compacted: z.optional(z.boolean()),
  steps: z.optional(z.array(z.unknown())),
  proposal: z.optional(z.unknown()),
  attachments: z.optional(z.array(z.unknown())),
});

export interface SessionBundle {
  schema: string;
  version: number;
  exportedAt: string;
  pluginVersion?: string;
  conversations: Array<{
    id: string;
    title: string;
    createdAt?: number;
    updatedAt?: number;
    messages: ChatMessage[];
    tokenStats?: TokenStats;
    modifiedTurnItems: string[];
  }>;
}

export interface ParsedSessions {
  format: "json" | "markdown";
  conversations: Conversation[];
  skipped: number;
}

export interface MergeResult {
  added: number;
  evictedIds: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function cleanString(value: unknown, maxLength?: number): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return maxLength ? trimmed.slice(0, maxLength) : trimmed;
}

function generateConversationId(): string {
  return `conv_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function allocateId(usedIds?: Set<string>): string {
  let id = generateConversationId();
  if (usedIds) {
    while (usedIds.has(id)) id = generateConversationId();
    usedIds.add(id);
  }
  return id;
}

function normalizeTokenStats(raw: unknown): TokenStats {
  const parsed = TokenStatsSchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  return {
    promptTokens: 0,
    completionTokens: 0,
    cachedTokens: 0,
    totalTokens: 0,
    lastTurnCost: null,
    sessionCost: null,
  };
}

// Imported/exported tool steps must not carry a live undo payload: rendering
// them would surface an "Undo" button that acts on real tasks or Working Memory.
function stripStepUndo(step: unknown): TurnStep | null {
  const thought = ThoughtStepSchema.safeParse(step);
  if (thought.success) {
    const out: TurnStep = { type: "thought", text: thought.data.text };
    if (thought.data.ms !== undefined) out.ms = thought.data.ms;
    return out;
  }
  const tool = ToolStepSchema.safeParse(step);
  if (tool.success) {
    const d = tool.data;
    const out: Extract<TurnStep, { type: "tool" }> = {
      type: "tool",
      name: d.name,
    };
    if (d.args !== undefined) out.args = d.args;
    if (d.summary !== undefined) out.summary = d.summary;
    if (d.ok !== undefined) out.ok = d.ok;
    if (d._reverted !== undefined) out._reverted = d._reverted;
    if (d.result !== undefined) {
      if (isRecord(d.result)) {
        const { _undo: _dropped, ...rest } = d.result;
        out.result = rest;
      } else {
        out.result = d.result;
      }
    }
    return out;
  }
  return null;
}

function normalizeToolCalls(
  raw: unknown[] | undefined,
): ToolCall[] | undefined {
  if (!raw || raw.length === 0) return undefined;
  const out: ToolCall[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    const std = StandardToolCallSchema.safeParse(item);
    if (std.success) {
      const argsRaw = std.data.function.arguments;
      const tc: ToolCall = {
        id: cleanString(std.data.id) || `call_import_${i}`,
        type: "function",
        function: {
          name: std.data.function.name,
          arguments:
            typeof argsRaw === "string"
              ? argsRaw
              : JSON.stringify(argsRaw ?? {}),
        },
      };
      if (std.data.thoughtSignature !== undefined) {
        tc.thoughtSignature = std.data.thoughtSignature;
      }
      out.push(tc);
      continue;
    }
    const trace = TraceToolCallSchema.safeParse(item);
    if (trace.success) {
      const argsRaw = trace.data.arguments;
      out.push({
        id: cleanString(trace.data.id) || `call_import_${i}`,
        type: "function",
        function: {
          name: trace.data.name,
          arguments:
            typeof argsRaw === "string"
              ? argsRaw
              : JSON.stringify(argsRaw ?? {}),
        },
      });
    }
  }
  return out.length > 0 ? out : undefined;
}

function normalizeReasoningDetails(
  raw: unknown[] | undefined,
): Array<Record<string, unknown>> | undefined {
  if (!raw || raw.length === 0) return undefined;
  const out: Array<Record<string, unknown>> = [];
  for (const item of raw) {
    if (isRecord(item)) out.push({ ...item });
  }
  return out.length > 0 ? out : undefined;
}

function normalizeAttachments(
  raw: unknown[] | undefined,
): Attachment[] | undefined {
  if (!raw || raw.length === 0) return undefined;
  const valid: Attachment[] = [];
  for (let i = 0; i < raw.length; i++) {
    const parsed = RawAttachmentSchema.safeParse(raw[i]);
    if (!parsed.success) continue;
    const d = parsed.data;
    const att: Attachment = {
      id: cleanString(d.id) || `att_import_${i}`,
      name: d.name,
      mimeType: d.mimeType ?? "",
      size: d.size ?? 0,
      kind: d.kind,
      estimatedTokens: d.estimatedTokens ?? 0,
    };
    if (d.pageCount !== undefined) att.pageCount = d.pageCount;
    if (d.kind === "text" && d.text !== undefined) att.text = d.text;
    valid.push(att);
  }
  return stripAttachmentsForStorage(valid);
}

const ProposedActionSchema = z.object({
  id: z.string(),
  label: z.string(),
  detail: z.optional(z.string()),
  tool: z.enum([
    "create_task",
    "update_task",
    "complete_task",
    "delete_task",
    "plan_tasks_for_today",
    "reorder_tasks",
    "manage_project",
    "manage_tag",
    "manage_repeating_task",
    "update_counter",
    "update_memory",
  ]),
  args: z.record(z.string(), z.unknown()),
  checked: z.optional(z.boolean()),
  status: z.optional(
    z.enum(["pending", "applied", "failed", "skipped", "reverted"]),
  ),
  error: z.optional(z.string()),
});

const ActionProposalSchema = z.object({
  id: z.string(),
  summary: z.string(),
  status: z.enum(["pending", "applied", "reverted"]),
  actions: z.array(ProposedActionSchema),
});

function stripProposalUndo(raw: unknown): ActionProposal | null {
  const parsed = ActionProposalSchema.safeParse(raw);
  if (!parsed.success) return null;
  const d = parsed.data;
  const actions: ProposedAction[] = d.actions.map((a) => ({
    id: a.id,
    label: a.label,
    ...(a.detail !== undefined ? { detail: a.detail } : {}),
    tool: a.tool as ProposableToolName,
    args: a.args,
    ...(a.checked !== undefined ? { checked: a.checked } : {}),
    ...(a.status !== undefined ? { status: a.status } : {}),
    ...(a.error !== undefined ? { error: a.error } : {}),
  }));
  return {
    id: d.id,
    summary: d.summary,
    status: d.status,
    actions,
  };
}

// Only allowlisted message fields survive an import (validated via Zod v4).
function normalizeMessage(raw: unknown): ChatMessage | null {
  const parsed = RawMessageSchema.safeParse(raw);
  if (!parsed.success) return null;
  const d = parsed.data;

  const msg: ChatMessage = { role: d.role, content: null };
  if (d.content !== undefined) {
    msg.content = d.content;
  } else if (d.role === "tool" && d.result !== undefined) {
    // Full Trace JSON stores tool outputs under `result` instead of `content`.
    msg.content =
      typeof d.result === "string" ? d.result : JSON.stringify(d.result);
  }

  const toolCalls = normalizeToolCalls(d.tool_calls);
  if (toolCalls) msg.tool_calls = toolCalls;
  if (d.tool_call_id !== undefined) msg.tool_call_id = d.tool_call_id;
  if (d.name !== undefined) msg.name = d.name;
  if (d.reasoning !== undefined) msg.reasoning = d.reasoning;
  const reasoningDetails = normalizeReasoningDetails(d.reasoning_details);
  if (reasoningDetails) msg.reasoning_details = reasoningDetails;
  if (d.thoughtSignature !== undefined) {
    msg.thoughtSignature = d.thoughtSignature;
  }
  if (d.displayContent !== undefined) msg.displayContent = d.displayContent;
  if (d.timestamp !== undefined) msg.timestamp = d.timestamp;
  const meta = TurnMetaSchema.safeParse(d.meta);
  if (meta.success) {
    const m = meta.data;
    const turnMeta: TurnMeta = {
      model: m.model ?? "",
      promptTokens: m.promptTokens ?? 0,
      completionTokens: m.completionTokens ?? 0,
      reasoningTokens: m.reasoningTokens ?? 0,
      cachedTokens: m.cachedTokens ?? 0,
      cost: m.cost ?? null,
      thinkingMs: m.thinkingMs ?? 0,
    };
    msg.meta = turnMeta;
  }
  if (d.isCompactDigest === true) msg.isCompactDigest = true;
  if (d.compacted === true) msg.compacted = true;
  if (d.steps) {
    const cleanSteps = d.steps
      .map(stripStepUndo)
      .filter((s): s is TurnStep => s !== null);
    if (cleanSteps.length > 0) msg.steps = cleanSteps;
  }
  if (d.proposal !== undefined) {
    const cleanProposal = stripProposalUndo(d.proposal);
    if (cleanProposal) msg.proposal = cleanProposal;
  }
  const attachments = normalizeAttachments(d.attachments);
  if (attachments && attachments.length > 0) msg.attachments = attachments;

  if (msg.content === null && !msg.tool_calls) return null;
  return msg;
}

export function normalizeImportedConversation(
  raw: unknown,
  usedIds?: Set<string>,
): Conversation | null {
  if (!isRecord(raw)) return null;
  const rawMessages = Array.isArray(raw.messages) ? raw.messages : [];
  const messages: ChatMessage[] = [];
  for (const item of rawMessages) {
    const msg = normalizeMessage(item);
    if (msg) messages.push(msg);
  }
  if (messages.length === 0) return null;

  const now = Date.now();
  return {
    id: allocateId(usedIds),
    title: cleanString(raw.title, MAX_TITLE_LENGTH) || DEFAULT_TITLE,
    createdAt: isFiniteNumber(raw.createdAt) ? raw.createdAt : now,
    updatedAt: isFiniteNumber(raw.updatedAt) ? raw.updatedAt : now,
    messages: sliceMessagesSafely(messages, MAX_MESSAGES),
    tokenStats: normalizeTokenStats(raw.tokenStats),
    // Action-undo state is never imported from a file.
    modifiedTurnItems: [],
  };
}

function extractConversationsFromJson(parsed: unknown): unknown[] {
  if (Array.isArray(parsed)) return parsed;
  if (!isRecord(parsed)) return [];
  if (Array.isArray(parsed.conversations)) return parsed.conversations;
  if (Array.isArray(parsed.list)) return parsed.list;
  if (isRecord(parsed.data) && Array.isArray(parsed.data.conversations)) {
    return parsed.data.conversations;
  }
  // A single conversation record.
  if (Array.isArray(parsed.messages)) return [parsed];
  return [];
}

export function parseMarkdownConversation(
  text: string,
  fallbackTitle = "",
): { title: string; messages: ChatMessage[] } | null {
  const lines = String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n");

  let title = "";
  let index = 0;
  for (; index < lines.length; index++) {
    const line = lines[index] ?? "";
    if (line.startsWith("# ")) {
      title = line.slice(2).trim();
      index++;
      break;
    }
    if (line.trim() !== "") break;
  }

  const messages: ChatMessage[] = [];
  let current: { role: ChatMessage["role"]; lines: string[] } | null = null;
  let inFence = false;
  const flush = (): void => {
    if (!current) return;
    let content = current.lines
      .join("\n")
      .replace(/^\n+/, "")
      .replace(/\s+$/, "");
    if (current.role === "assistant") {
      content = content
        .replace(EXPORTED_DETAILS_RE, "")
        .replace(/^\n+/, "")
        .replace(/\s+$/, "");
    }
    if (content !== "") {
      const msg: ChatMessage = { role: current.role, content };
      if (
        current.role === "assistant" &&
        content.startsWith("**[Active Context Digest]**")
      ) {
        msg.isCompactDigest = true;
      }
      messages.push(msg);
    }
    current = null;
  };

  for (; index < lines.length; index++) {
    const line = lines[index] ?? "";
    const trimmed = line.trim();
    if (/^(`{3,}|~{3,})/.test(trimmed)) {
      inFence = !inFence;
      if (current) current.lines.push(line);
      continue;
    }
    if (!inFence) {
      const role = ROLE_HEADINGS[trimmed];
      if (role) {
        flush();
        current = { role, lines: [] };
        continue;
      }
      if (!current) continue;
      // Drop the compaction divider emitted by formatConversationMarkdown,
      // while preserving normal `---` horizontal rules inside replies.
      if (trimmed === "---") {
        let lookahead = index + 1;
        while (
          lookahead < lines.length &&
          (lines[lookahead] ?? "").trim() === ""
        ) {
          lookahead++;
        }
        if (
          lookahead < lines.length &&
          /^\*Context compacted.*\*$/.test((lines[lookahead] ?? "").trim())
        ) {
          index = lookahead;
          continue;
        }
      }
      if (/^\*Context compacted.*\*$/.test(trimmed)) continue;
    }
    if (!current) continue;
    current.lines.push(line);
  }
  flush();

  if (messages.length === 0) return null;
  return {
    title:
      title || cleanString(fallbackTitle, MAX_TITLE_LENGTH) || DEFAULT_TITLE,
    messages,
  };
}

export function parseSessionImport(
  text: string,
  options: { filename?: string; usedIds?: Set<string> } = {},
): ParsedSessions {
  const raw = typeof text === "string" ? text : "";
  const trimmed = raw.trim();
  if (trimmed === "") {
    throw new Error("The selected file is empty.");
  }

  const looksJson = trimmed.startsWith("{") || trimmed.startsWith("[");
  let raws: unknown[];
  let format: "json" | "markdown";

  if (looksJson) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      throw new Error("Could not read this file as JSON session data.");
    }
    raws = extractConversationsFromJson(parsed);
    format = "json";
  } else {
    const baseName = cleanString(options.filename)
      .replace(/\.[^.]+$/, "")
      .replace(/[-_]+/g, " ");
    const conv = parseMarkdownConversation(raw, baseName);
    raws = conv ? [conv] : [];
    format = "markdown";
  }

  const ids =
    options.usedIds instanceof Set ? options.usedIds : new Set<string>();
  const conversations: Conversation[] = [];
  let skipped = 0;
  for (const item of raws) {
    const conv = normalizeImportedConversation(item, ids);
    if (conv) conversations.push(conv);
    else skipped += 1;
  }

  if (conversations.length === 0) {
    throw new Error(
      format === "markdown"
        ? 'No chat transcript found. Import a .md file exported with "Download .md".'
        : "No importable conversations found in this file.",
    );
  }

  return { format, conversations, skipped };
}

function sanitizeMessagesForExport(
  messages: ChatMessage[] | null | undefined,
): ChatMessage[] {
  return sanitizeMessagesForStorage(messages).map((m) => {
    if (!m) return m;
    let out = m;
    if (Array.isArray(m.steps) && m.steps.length > 0) {
      const cleanSteps = m.steps
        .map(stripStepUndo)
        .filter((s): s is TurnStep => s !== null);
      out = { ...out, steps: cleanSteps };
    }
    if (m.proposal) {
      const cleanProposal = stripProposalUndo(m.proposal);
      if (cleanProposal) {
        out = { ...out, proposal: cleanProposal };
      } else {
        const { proposal: _dropped, ...rest } = out;
        out = rest;
      }
    }
    return out;
  });
}

export function buildSessionsBundle(
  conversations: ConversationsStore | null | undefined,
  options: { pluginVersion?: string } = {},
): SessionBundle {
  const list =
    conversations && Array.isArray(conversations.list)
      ? conversations.list
      : [];
  const bundle: SessionBundle = {
    schema: SESSION_BUNDLE_SCHEMA,
    version: SESSION_BUNDLE_VERSION,
    exportedAt: new Date().toISOString(),
    conversations: list.map((conv) => ({
      id: conv.id,
      title: conv.title,
      ...(conv.createdAt !== undefined ? { createdAt: conv.createdAt } : {}),
      ...(conv.updatedAt !== undefined ? { updatedAt: conv.updatedAt } : {}),
      messages: sanitizeMessagesForExport(conv.messages),
      ...(conv.tokenStats ? { tokenStats: conv.tokenStats } : {}),
      modifiedTurnItems: [],
    })),
  };
  if (options.pluginVersion) bundle.pluginVersion = options.pluginVersion;
  return bundle;
}

export function exportSessionsJson(
  conversations: ConversationsStore | null | undefined,
  options: { pluginVersion?: string } = {},
): string {
  return JSON.stringify(buildSessionsBundle(conversations, options), null, 2);
}

// Merges freshly imported conversations onto the front of the list, evicting
// the oldest existing chats past the cap. The caller persists; the returned
// evictedIds are forwarded as tombstones to saveConversations.
export function mergeImportedConversations(
  conversations: ConversationsStore | null | undefined,
  imported: Conversation[],
  options: { maxConversations?: number } = {},
): MergeResult {
  const result: MergeResult = { added: 0, evictedIds: [] };
  const max = Math.max(
    0,
    isFiniteNumber(options.maxConversations)
      ? options.maxConversations
      : MAX_CONVERSATIONS,
  );
  if (!conversations || !Array.isArray(conversations.list) || max === 0) {
    return result;
  }

  const incoming = (Array.isArray(imported) ? imported : [])
    .filter(Boolean)
    .slice(0, max);
  if (incoming.length === 0) return result;

  const existingIds = new Set(conversations.list.map((c) => c.id));
  conversations.list.unshift(...incoming);
  result.added = incoming.length;

  while (conversations.list.length > max) {
    // Prefer evicting existing conversations before freshly imported ones.
    const existingCandidates = conversations.list.filter((c) =>
      existingIds.has(c.id),
    );
    const evicted =
      existingCandidates.length > 0
        ? findEvictionCandidate({
            activeId: conversations.activeId,
            list: existingCandidates,
          })
        : findEvictionCandidate(conversations);
    if (!evicted) break;
    const idx = conversations.list.indexOf(evicted);
    if (idx < 0) break;
    conversations.list.splice(idx, 1);
    if (evicted.id && existingIds.has(evicted.id)) {
      result.evictedIds.push(evicted.id);
    }
  }

  conversations.metaUpdatedAt = Date.now();
  return result;
}
