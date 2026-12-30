import createDOMPurify from "dompurify";
import { Marked } from "marked";
import type { Conversation, TurnStep } from "./types.ts";

function escapeHtml(s: unknown): string {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function sanitizeUrl(url: unknown): string {
  const trimmed = (typeof url === "string" ? url : "").trim();
  if (/^(https?:\/\/|mailto:)/i.test(trimmed)) {
    return trimmed.replace(/["'<>]/g, "");
  }
  return "";
}

const markedInstance = new Marked({
  gfm: true,
  breaks: true,
});

interface PurifierInstance {
  sanitize(dirty: string, cfg?: Record<string, unknown>): string;
  addHook(name: string, cb: (node: Element) => void): void;
}

let cachedPurifier: PurifierInstance | null = null;
let cachedWindow: unknown = null;

function getPurifier(): PurifierInstance | null {
  const win =
    typeof globalThis.window !== "undefined" ? globalThis.window : null;
  if (cachedPurifier && cachedWindow === win) return cachedPurifier;

  const candidate = createDOMPurify as unknown as PurifierInstance &
    ((w: Window) => PurifierInstance);

  let instance: PurifierInstance | null = null;
  if (typeof candidate.sanitize === "function") {
    instance = candidate;
  } else if (win) {
    instance = candidate(win as unknown as Window);
  }

  if (instance && typeof instance.addHook === "function") {
    instance.addHook("afterSanitizeAttributes", (node) => {
      if (node.tagName === "A") {
        const href = node.getAttribute("href") || "";
        if (!sanitizeUrl(href)) {
          node.removeAttribute("href");
        } else {
          node.setAttribute("target", "_blank");
          node.setAttribute("rel", "noopener noreferrer");
        }
      }
      if (node.tagName === "INPUT") {
        if (node.getAttribute("type") === "checkbox") {
          node.setAttribute("disabled", "");
        } else {
          node.remove();
        }
      }
    });
  }

  cachedPurifier = instance;
  cachedWindow = win;
  return instance;
}

const PURIFY_CONFIG = {
  ALLOWED_TAGS: [
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "p",
    "br",
    "hr",
    "strong",
    "em",
    "del",
    "s",
    "code",
    "pre",
    "blockquote",
    "ul",
    "ol",
    "li",
    "a",
    "table",
    "thead",
    "tbody",
    "tr",
    "th",
    "td",
    "input",
    "span",
    "details",
    "summary",
  ],
  ALLOWED_ATTR: [
    "href",
    "target",
    "rel",
    "type",
    "checked",
    "disabled",
    "align",
    "class",
  ],
  ALLOW_DATA_ATTR: false,
};

export function renderMarkdown(md: string): string {
  const rawHtml = markedInstance.parse(String(md ?? ""), {
    async: false,
  }) as string;

  const purifier = getPurifier();
  if (purifier) {
    return purifier.sanitize(rawHtml, PURIFY_CONFIG);
  }
  // Safe fallback if invoked in a DOM-less Node test without jsdom
  return escapeHtml(String(md ?? ""));
}

function stripInternalKeys(val: unknown): unknown {
  if (Array.isArray(val)) return val.map(stripInternalKeys);
  if (val && typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val)) {
      if (k === "_undo" || k === "_targetTitle") continue;
      out[k] = stripInternalKeys(v);
    }
    return out;
  }
  return val;
}

function parseToolJsonSafe(raw: unknown): unknown {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    return JSON.parse(trimmed);
  } catch {
    return raw;
  }
}

function formatStepForMarkdown(step: TurnStep | null | undefined): string[] {
  if (!step) return [];
  if (step.type === "thought" && step.text) {
    const secs =
      step.ms && step.ms > 0 ? Math.max(1, Math.round(step.ms / 1000)) : 0;
    const label = secs > 0 ? `Thought (${secs}s)` : "Thought";
    return [
      "<details>",
      `<summary>${label}</summary>`,
      "",
      String(step.text).trim(),
      "",
      "</details>",
      "",
    ];
  }
  if (step.type === "tool") {
    const resObj =
      step.result && typeof step.result === "object"
        ? (step.result as Record<string, unknown>)
        : null;
    const isErr = step.ok === false || Boolean(resObj?.error);
    const mark = isErr ? "✗" : "✓";
    const summary = step.summary ? ` — ${step.summary}` : "";
    const out = [
      "<details>",
      `<summary>${mark} Tool: ${step.name || "tool"}${summary}</summary>`,
      "",
      "**Arguments**",
      "```json",
      JSON.stringify(step.args || {}, null, 2),
      "```",
      "",
    ];
    if (step.result !== undefined) {
      out.push(
        "**Result**",
        "```json",
        JSON.stringify(stripInternalKeys(step.result), null, 2),
        "```",
        "",
      );
    }
    out.push("</details>", "");
    return out;
  }
  return [];
}

function turnHasStepsAhead(
  msgs: Conversation["messages"],
  startIdx: number,
): boolean {
  for (let i = startIdx + 1; i < msgs.length; i++) {
    const next = msgs[i];
    if (!next) continue;
    if (next.role === "user") return false;
    if (
      next.role === "assistant" &&
      Array.isArray(next.steps) &&
      next.steps.length > 0
    ) {
      return true;
    }
  }
  return false;
}

export function formatConversationMarkdown(
  conv: Conversation | null | undefined,
  options: { includeTools?: boolean } = {},
): string {
  if (!conv) return "";
  const includeTools = Boolean(options?.includeTools);
  const title = conv.title || "Rity Chat";
  const lines: string[] = [`# ${title}`, ""];
  const msgs = Array.isArray(conv.messages) ? conv.messages : [];

  const toolResultsById = new Map<string, unknown>();
  if (includeTools) {
    for (const m of msgs) {
      if (m && m.role === "tool" && m.tool_call_id) {
        toolResultsById.set(
          m.tool_call_id,
          stripInternalKeys(parseToolJsonSafe(m.content)),
        );
      }
    }
  }

  let inAssistantTurn = false;

  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    if (!m || m.role === "tool") continue;
    const hasToolCalls = Array.isArray(m.tool_calls) && m.tool_calls.length > 0;
    const hasSteps = Array.isArray(m.steps) && m.steps.length > 0;

    if (m.role === "assistant" && !m.content && hasToolCalls) {
      if (!includeTools || turnHasStepsAhead(msgs, i)) {
        continue;
      }
    }
    if (m.isCompactDigest) {
      lines.push(
        "---",
        "",
        "*Context compacted — earlier messages hidden from AI*",
        "",
      );
    }
    if (m.role === "user") {
      inAssistantTurn = false;
      lines.push("## You", "", String(m.displayContent || m.content || ""), "");
    } else if (m.role === "assistant") {
      if (!inAssistantTurn) {
        lines.push("## Assistant", "");
        inAssistantTurn = true;
      }
      if (includeTools && hasSteps && m.steps) {
        for (const step of m.steps) {
          lines.push(...formatStepForMarkdown(step));
        }
        lines.push(String(m.content || "(No response)"), "");
        inAssistantTurn = false;
        continue;
      }
      if (includeTools && m.reasoning) {
        lines.push(
          "<details>",
          "<summary>Thought</summary>",
          "",
          String(m.reasoning).trim(),
          "",
          "</details>",
          "",
        );
      }
      if (includeTools && hasToolCalls && m.tool_calls) {
        for (const tc of m.tool_calls) {
          const fnName = tc.function?.name || "tool";
          const parsedArgs = parseToolJsonSafe(tc.function?.arguments);
          const hasRes = Boolean(tc.id && toolResultsById.has(tc.id));
          const parsedRes = hasRes ? toolResultsById.get(tc.id) : null;
          lines.push(
            "<details>",
            `<summary>Tool: ${fnName}</summary>`,
            "",
            "**Arguments**",
            "```json",
            JSON.stringify(parsedArgs, null, 2),
            "```",
            "",
          );
          if (hasRes) {
            lines.push(
              "**Result**",
              "```json",
              JSON.stringify(parsedRes, null, 2),
              "```",
              "",
            );
          }
          lines.push("</details>", "");
        }
        if (m.content) {
          lines.push(String(m.content), "");
        }
      } else {
        lines.push(String(m.content || "(No response)"), "");
        inAssistantTurn = false;
      }
    }
  }
  return `${lines.join("\n").trim()}\n`;
}

export interface TraceExportMeta {
  mode?: string;
  provider?: string;
  model?: string;
  diagnostics?: unknown;
}

export function formatConversationTraceJson(
  conv: Conversation | null | undefined,
  meta?: TraceExportMeta,
): string {
  if (!conv) return "{}";
  const msgs = Array.isArray(conv.messages) ? conv.messages : [];
  const cleanMessages = msgs.filter(Boolean).map((m) => {
    if (m.role === "user") {
      const out: Record<string, unknown> = {
        role: "user",
        content: String(m.content || ""),
      };
      if (m.displayContent) out.displayContent = String(m.displayContent);
      if (Array.isArray(m.attachments) && m.attachments.length > 0) {
        out.attachments = m.attachments.map((a) => ({
          name: a.name,
          kind: a.kind,
          mimeType: a.mimeType,
          size: a.size,
          estimatedTokens: a.estimatedTokens,
        }));
      }
      return out;
    }
    if (m.role === "tool") {
      const out: Record<string, unknown> = {
        role: "tool",
        tool_call_id: m.tool_call_id || null,
        result: stripInternalKeys(parseToolJsonSafe(m.content)),
      };
      if (m.name) out.name = m.name;
      return out;
    }
    if (m.role === "assistant") {
      const out: Record<string, unknown> = {
        role: "assistant",
        content: String(m.content || ""),
      };
      if (m.reasoning) out.reasoning = String(m.reasoning);
      if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
        out.tool_calls = m.tool_calls.map((tc) => ({
          id: tc.id || null,
          name: tc.function?.name || "tool",
          arguments: parseToolJsonSafe(tc.function?.arguments),
        }));
      }
      if (Array.isArray(m.steps) && m.steps.length > 0) {
        out.steps = stripInternalKeys(m.steps);
      }
      if (m.meta) out.meta = m.meta;
      if (m.isCompactDigest) out.isCompactDigest = true;
      return out;
    }
    return stripInternalKeys(m);
  });

  return JSON.stringify(
    {
      exportedAt: new Date().toISOString(),
      id: conv.id || null,
      title: conv.title || "Rity Chat",
      updatedAt: conv.updatedAt || null,
      ...(meta?.mode ? { mode: meta.mode } : {}),
      ...(meta?.provider ? { provider: meta.provider } : {}),
      ...(meta?.model ? { model: meta.model } : {}),
      tokenStats: conv.tokenStats || null,
      ...(meta?.diagnostics !== undefined
        ? { diagnostics: meta.diagnostics }
        : {}),
      messages: cleanMessages,
    },
    null,
    2,
  );
}
