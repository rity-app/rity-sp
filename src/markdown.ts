import createDOMPurify from "dompurify";
import { Marked } from "marked";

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
