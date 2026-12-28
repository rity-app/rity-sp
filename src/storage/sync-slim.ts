import { sanitizeMessagesForStorage } from "../attachments.ts";
import type {
  ChatMessage,
  Conversation,
  TurnStep,
  UndoPayload,
} from "../types.ts";

// --- Slim payloads for SuperSync -------------------------------------------
// SuperSync is an append-only op-log: every persistDataSynced call appends a
// full copy of the payload. Synced `conv:<id>` items therefore drop data that
// is duplicated elsewhere or never rendered; the full objects stay in memory
// and in the local backup.
const SYNC_TRIM_MARKER = "… [trimmed in sync]";
export const SYNC_TOOL_CONTENT_MAX_CHARS = 1200;
export const SYNC_TEXT_ATTACHMENT_MAX_CHARS = 8000;
const SYNC_STEP_ERROR_MAX_CHARS = 300;

function trimForSync(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + SYNC_TRIM_MARKER : text;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function deriveStepTaskId(
  args: Record<string, unknown> | undefined,
  res: Record<string, unknown> | null,
): string | null {
  if (res) {
    if (typeof res.task_id === "string" && res.task_id) return res.task_id;
    if (typeof res.id === "string" && res.id) return res.id;
    for (const key of ["created", "updated", "results"]) {
      const arr = res[key];
      if (Array.isArray(arr) && arr.length > 0) {
        const first = asRecord(arr[0]);
        if (typeof first?.task_id === "string" && first.task_id) {
          return first.task_id;
        }
        if (typeof first?.id === "string" && first.id) return first.id;
      }
    }
  }
  if (args && typeof args.task_id === "string" && args.task_id) {
    return args.task_id;
  }
  return null;
}

// Keeps only what TurnTimeline / undo need: type, name, summary, ok, undo,
// _reverted, a task id for the "open task" link, and a short error string.
function compactStepForSync(step: TurnStep): TurnStep {
  if (!step || step.type !== "tool") return step;
  const res = asRecord(step.result);
  const errorText =
    res && res.error !== undefined && res.error !== null
      ? typeof res.error === "string"
        ? res.error
        : JSON.stringify(res.error)
      : null;
  const undo =
    step.undo ||
    (!errorText && step.ok !== false && res?._undo
      ? (res._undo as UndoPayload)
      : null);
  const taskId = deriveStepTaskId(step.args, res);
  const out: TurnStep = { type: "tool", name: step.name };
  if (step.summary) out.summary = step.summary;
  if (typeof step.ok === "boolean") out.ok = step.ok;
  if (undo) out.undo = undo;
  if (step._reverted) out._reverted = true;
  if (taskId) out.args = { task_id: taskId };
  if (errorText) {
    out.result = { error: trimForSync(errorText, SYNC_STEP_ERROR_MAX_CHARS) };
  }
  return out;
}

export function sanitizeMessagesForSync(
  messages: ChatMessage[] | null | undefined,
): ChatMessage[] {
  return sanitizeMessagesForStorage(messages).map((m) => {
    if (!m) return m;
    const out: ChatMessage = { ...m };
    // Encrypted provider blobs are only replayed within the live turn.
    delete out.reasoning_details;
    delete out.thoughtSignature;
    if (out.role === "assistant") {
      const steps = Array.isArray(out.steps) ? out.steps : null;
      const hasThoughtSteps = Boolean(
        steps?.some((s) => s?.type === "thought" && s.text),
      );
      const isToolCallMsg =
        Array.isArray(out.tool_calls) && out.tool_calls.length > 0;
      // Thoughts already live in steps[] of the turn's final message.
      if (out.reasoning && (hasThoughtSteps || isToolCallMsg)) {
        delete out.reasoning;
      }
      if (steps) out.steps = steps.map(compactStepForSync);
    }
    if (out.role === "tool" && typeof out.content === "string") {
      out.content = trimForSync(out.content, SYNC_TOOL_CONTENT_MAX_CHARS);
    }
    if (Array.isArray(out.attachments)) {
      out.attachments = out.attachments.map((att) =>
        att?.kind === "text" &&
        typeof att.text === "string" &&
        att.text.length > SYNC_TEXT_ATTACHMENT_MAX_CHARS
          ? {
              ...att,
              text: trimForSync(att.text, SYNC_TEXT_ATTACHMENT_MAX_CHARS),
            }
          : att,
      );
    }
    return out;
  });
}

export function sanitizeConversationForSync(conv: Conversation): Conversation {
  const clean: Conversation = {
    ...conv,
    messages: sanitizeMessagesForSync(conv.messages),
  };
  delete clean.streamingDraft;
  return clean;
}
