import { estimateTokenCount } from "./config.ts";
import type { Attachment, ChatMessage } from "./types.ts";

export const MAX_ATTACHMENTS_PER_MESSAGE = 5;
const MAX_TEXT_FILE_BYTES = 250 * 1024; // 250 KB
const MAX_BINARY_FILE_BYTES = 10 * 1024 * 1024; // 10 MB

const TEXT_EXTENSIONS = new Set([
  "txt",
  "md",
  "markdown",
  "csv",
  "tsv",
  "json",
  "jsonl",
  "xml",
  "yaml",
  "yml",
  "toml",
  "ini",
  "cfg",
  "conf",
  "env",
  "log",
  "html",
  "htm",
  "css",
  "scss",
  "js",
  "mjs",
  "cjs",
  "ts",
  "tsx",
  "jsx",
  "py",
  "rb",
  "go",
  "rs",
  "java",
  "kt",
  "c",
  "h",
  "cpp",
  "hpp",
  "cs",
  "php",
  "sh",
  "bash",
  "zsh",
  "fish",
  "sql",
  "graphql",
  "tex",
  "org",
  "rst",
  "diff",
  "patch",
  "svg",
  "ics",
  "vcf",
]);

const IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

const IMAGE_EXT_TO_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

const TEXT_MIME_PREFIXES = ["text/"];
const TEXT_MIME_EXACT = new Set([
  "application/json",
  "application/ld+json",
  "application/xml",
  "application/javascript",
  "application/x-javascript",
  "application/typescript",
  "application/x-yaml",
  "application/yaml",
  "application/toml",
  "application/sql",
  "application/x-sh",
  "image/svg+xml",
]);

function getExtension(filename: string | null | undefined): string {
  const name = String(filename || "");
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "";
  return name.slice(dot + 1).toLowerCase();
}

export interface ClassifiedFile {
  kind: "text" | "image" | "pdf";
  mimeType: string;
}

export function classifyFile(
  name: string | null | undefined,
  mimeType?: string | null,
): ClassifiedFile | null {
  const mime = (String(mimeType || "").split(";")[0] ?? "")
    .trim()
    .toLowerCase();
  const ext = getExtension(name);

  if (mime === "application/pdf" || ext === "pdf") {
    return { kind: "pdf", mimeType: "application/pdf" };
  }

  if (IMAGE_MIME_TYPES.has(mime)) {
    return { kind: "image", mimeType: mime };
  }
  if (IMAGE_EXT_TO_MIME[ext]) {
    return { kind: "image", mimeType: IMAGE_EXT_TO_MIME[ext] };
  }

  if (
    TEXT_MIME_EXACT.has(mime) ||
    TEXT_MIME_PREFIXES.some((p) => mime.startsWith(p)) ||
    TEXT_EXTENSIONS.has(ext)
  ) {
    const resolvedMime =
      mime && mime !== "application/octet-stream"
        ? mime
        : ext === "md" || ext === "markdown"
          ? "text/markdown"
          : ext === "json"
            ? "application/json"
            : ext === "csv"
              ? "text/csv"
              : "text/plain";
    return { kind: "text", mimeType: resolvedMime };
  }

  return null;
}

export function formatFileSize(bytes: number | null | undefined): string {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function estimatePdfPagesFromBase64(base64: string | null | undefined): number {
  if (!base64 || typeof base64 !== "string") return 0;
  try {
    // Scan decoded Latin-1 string for PDF page dictionary markers (/Type /Page, excluding /Pages)
    const sample =
      typeof atob === "function"
        ? atob(base64)
        : Buffer.from(base64, "base64").toString("latin1");
    const matches = sample.match(/\/Type\s*\/Page\b(?!s)/g);
    return matches ? matches.length : 0;
  } catch {
    return 0;
  }
}

export function estimateAttachmentTokens(
  att: Partial<Attachment> | null | undefined,
): number {
  if (!att) return 0;
  if (att.kind === "text") {
    const contentTokens = estimateTokenCount(att.text || "");
    const headerTokens = estimateTokenCount(att.name || "") + 12;
    return contentTokens + headerTokens;
  }
  if (att.kind === "image") {
    // Standard vision tile baseline (258 tokens on Gemini, similar scale on vision models)
    return (Number(att.size) || 0) > 1024 * 1024 ? 516 : 258;
  }
  if (att.kind === "pdf") {
    const pages =
      Number(att.pageCount) ||
      (att.base64 ? estimatePdfPagesFromBase64(att.base64) : 0);
    if (pages > 0) return pages * 258;
    return Math.max(258, Math.ceil(((Number(att.size) || 0) / 30000) * 258));
  }
  return 0;
}

export interface DiscussionTokenEstimate {
  total: number;
  historyTokens: number;
  draftTokens: number;
  stagedTokens: number;
}

export function estimateDiscussionTokens(
  llmMessages:
    | Array<
        | ChatMessage
        | {
            content?: unknown;
            attachments?: Attachment[];
            tool_calls?: Array<{
              function?: { name?: string; arguments?: string };
            }>;
          }
      >
    | null
    | undefined,
  draftText = "",
  stagedAttachments: Attachment[] = [],
): DiscussionTokenEstimate {
  let historyTokens = 0;
  if (Array.isArray(llmMessages)) {
    for (const m of llmMessages) {
      if (!m) continue;
      if (typeof m.content === "string") {
        historyTokens += estimateTokenCount(m.content);
      } else if (Array.isArray(m.content)) {
        for (const part of m.content as Array<{
          type?: string;
          text?: string;
        }>) {
          if (part && part.type === "text" && part.text) {
            historyTokens += estimateTokenCount(part.text);
          }
        }
      }
      if (Array.isArray(m.attachments)) {
        for (const a of m.attachments) {
          if (
            a &&
            a.ephemeral &&
            (a.kind === "image" || a.kind === "pdf") &&
            !a.dataUrl &&
            !a.base64
          ) {
            historyTokens += estimateTokenCount(formatRetainedNote(a));
          } else {
            historyTokens +=
              Number(a?.estimatedTokens) || estimateAttachmentTokens(a);
          }
        }
      }
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          historyTokens += estimateTokenCount(
            (tc?.function?.name || "") + (tc?.function?.arguments || ""),
          );
        }
      }
    }
  }
  const draftTokens = estimateTokenCount(draftText || "");
  let stagedTokens = 0;
  if (Array.isArray(stagedAttachments)) {
    for (const a of stagedAttachments) {
      stagedTokens += Number(a?.estimatedTokens) || estimateAttachmentTokens(a);
    }
  }
  return {
    total: historyTokens + draftTokens + stagedTokens,
    historyTokens,
    draftTokens,
    stagedTokens,
  };
}

function extractBase64FromDataUrl(dataUrl: string | null | undefined): string {
  if (!dataUrl || typeof dataUrl !== "string") return "";
  const idx = dataUrl.indexOf(",");
  return idx >= 0 ? dataUrl.slice(idx + 1) : dataUrl;
}

function formatTextAttachmentBlock(
  att: Partial<Attachment> | null | undefined,
): string {
  const name = att?.name || "document.txt";
  const mime = att?.mimeType || "text/plain";
  const body = String(att?.text || "");
  const runs = body.match(/`{3,}/g);
  const maxTicks = runs ? Math.max(...runs.map((r) => r.length)) : 0;
  const fence = "`".repeat(Math.max(3, maxTicks + 1));
  return `[Attached file: ${name} (${mime})]\n${fence}\n${body}\n${fence}`;
}

function formatRetainedNote(
  att: Partial<Attachment> | null | undefined,
): string {
  const name = att?.name || "file";
  const kind = att?.kind || "binary";
  return `[Previously attached ${kind}: ${name} (binary omitted from older turn)]`;
}

export type OpenAiContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } }
  | { type: "file"; file: { filename: string; file_data: string } };

export function buildOpenAiUserContent(
  text: unknown,
  attachments: Attachment[] | null | undefined,
): string | OpenAiContentPart[] {
  const userText = typeof text === "string" ? text : "";
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return userText;
  }

  const textBlocks: string[] = [];
  const binaryParts: OpenAiContentPart[] = [];

  for (const att of attachments) {
    if (!att) continue;
    if (att.kind === "text" && typeof att.text === "string") {
      textBlocks.push(formatTextAttachmentBlock(att));
    } else if (att.kind === "image") {
      const url =
        att.dataUrl ||
        (att.base64
          ? `data:${att.mimeType || "image/png"};base64,${att.base64}`
          : "");
      if (url) {
        binaryParts.push({
          type: "image_url",
          image_url: { url },
        });
      } else {
        textBlocks.push(formatRetainedNote(att));
      }
    } else if (att.kind === "pdf") {
      const dataUrl =
        att.dataUrl ||
        (att.base64 ? `data:application/pdf;base64,${att.base64}` : "");
      if (dataUrl) {
        binaryParts.push({
          type: "file",
          file: {
            filename: att.name || "document.pdf",
            file_data: dataUrl,
          },
        });
      } else {
        textBlocks.push(formatRetainedNote(att));
      }
    }
  }

  const combinedText = [...textBlocks, userText.trim() ? userText : ""]
    .filter(Boolean)
    .join("\n\n");

  if (binaryParts.length === 0) {
    return combinedText || userText;
  }

  const parts: OpenAiContentPart[] = [];
  if (combinedText) {
    parts.push({ type: "text", text: combinedText });
  } else {
    parts.push({ type: "text", text: "Please review the attached file(s)." });
  }
  parts.push(...binaryParts);
  return parts;
}

export type GeminiUserPart =
  | { text: string }
  | { inlineData: { mimeType: string; data: string } };

export function buildGeminiUserParts(
  text: unknown,
  attachments: Attachment[] | null | undefined,
): GeminiUserPart[] {
  const userText = typeof text === "string" ? text : "";
  const parts: GeminiUserPart[] = [];

  if (Array.isArray(attachments) && attachments.length > 0) {
    for (const att of attachments) {
      if (!att) continue;
      if (att.kind === "text" && typeof att.text === "string") {
        parts.push({ text: formatTextAttachmentBlock(att) });
      } else if (att.kind === "image" || att.kind === "pdf") {
        const b64 = att.base64 || extractBase64FromDataUrl(att.dataUrl);
        if (b64) {
          parts.push({
            inlineData: {
              mimeType:
                att.mimeType ||
                (att.kind === "pdf" ? "application/pdf" : "image/png"),
              data: b64,
            },
          });
        } else {
          parts.push({ text: formatRetainedNote(att) });
        }
      }
    }
  }

  if (userText.trim() || parts.length === 0) {
    parts.push({ text: userText });
  }
  return parts;
}

export function stripAttachmentsForStorage(
  attachments: Attachment[] | null | undefined,
): Attachment[] | undefined {
  if (!Array.isArray(attachments) || attachments.length === 0) return undefined;
  return attachments.filter(Boolean).map((att) => {
    const base: Attachment = {
      id: att.id,
      name: att.name,
      mimeType: att.mimeType,
      size: att.size,
      kind: att.kind,
      estimatedTokens:
        Number(att.estimatedTokens) || estimateAttachmentTokens(att),
    };
    if (att.pageCount) base.pageCount = att.pageCount;
    if (att.kind === "text" && typeof att.text === "string") {
      base.text = att.text;
    } else {
      base.ephemeral = true;
    }
    return base;
  });
}

export function sanitizeMessagesForStorage(
  messages: ChatMessage[] | null | undefined,
): ChatMessage[] {
  if (!Array.isArray(messages)) return [];
  return messages.map((m) => {
    if (!m || !Array.isArray(m.attachments) || m.attachments.length === 0) {
      return m;
    }
    const cleaned = stripAttachmentsForStorage(m.attachments);
    if (!cleaned) {
      const { attachments: _dropped, ...rest } = m;
      return rest;
    }
    return {
      ...m,
      attachments: cleaned,
    };
  });
}

const IMAGE_COMPRESS_THRESHOLD_BYTES = 600 * 1024;
const IMAGE_MAX_EDGE_PX = 2048;
const IMAGE_JPEG_QUALITY = 0.88;

async function compressImageDataUrl(
  dataUrl: string,
  mimeType: string,
  rawSize: number,
): Promise<{ dataUrl: string; mimeType: string; size: number }> {
  if (
    rawSize <= IMAGE_COMPRESS_THRESHOLD_BYTES ||
    mimeType === "image/gif" ||
    typeof document === "undefined" ||
    typeof Image === "undefined"
  ) {
    return { dataUrl, mimeType, size: rawSize };
  }
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Image decode failed"));
      el.src = dataUrl;
    });
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h) return { dataUrl, mimeType, size: rawSize };

    const scale = Math.min(1, IMAGE_MAX_EDGE_PX / Math.max(w, h));
    const targetW = Math.max(1, Math.round(w * scale));
    const targetH = Math.max(1, Math.round(h * scale));

    const canvas = document.createElement("canvas");
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext("2d");
    if (!ctx) return { dataUrl, mimeType, size: rawSize };
    if (mimeType !== "image/jpeg") {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, targetW, targetH);
    }
    ctx.drawImage(img, 0, 0, targetW, targetH);

    const outMime = "image/jpeg";
    const compressedUrl = canvas.toDataURL(outMime, IMAGE_JPEG_QUALITY);
    const comma = compressedUrl.indexOf(",");
    const estBytes =
      comma >= 0
        ? Math.ceil(((compressedUrl.length - comma - 1) * 3) / 4)
        : rawSize;
    if (estBytes >= rawSize * 0.9) {
      return { dataUrl, mimeType, size: rawSize };
    }
    return { dataUrl: compressedUrl, mimeType: outMime, size: estBytes };
  } catch {
    return { dataUrl, mimeType, size: rawSize };
  }
}

export function readFileAsAttachment(file: File): Promise<Attachment> {
  return new Promise((resolve, reject) => {
    if (!file) {
      reject(new Error("No file provided"));
      return;
    }
    const info = classifyFile(file.name, file.type);
    if (!info) {
      reject(
        new Error(
          `Unsupported file type: "${file.name}". Supported: text/code/markdown/CSV/JSON, PDF, and images (PNG/JPG/WEBP/GIF).`,
        ),
      );
      return;
    }

    const maxBytes =
      info.kind === "text" ? MAX_TEXT_FILE_BYTES : MAX_BINARY_FILE_BYTES;
    if (file.size > maxBytes) {
      reject(
        new Error(
          `"${file.name}" (${formatFileSize(file.size)}) exceeds the ${formatFileSize(maxBytes)} limit for ${info.kind} files.`,
        ),
      );
      return;
    }

    const id = `att_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`Failed to read "${file.name}"`));

    if (info.kind === "text") {
      reader.onload = () => {
        const text = typeof reader.result === "string" ? reader.result : "";
        const att: Attachment = {
          id,
          name: file.name || "document.txt",
          mimeType: info.mimeType,
          size: file.size || text.length,
          kind: "text",
          text,
          estimatedTokens: 0,
        };
        att.estimatedTokens = estimateAttachmentTokens(att);
        resolve(att);
      };
      reader.readAsText(file);
    } else {
      reader.onload = () => {
        const rawDataUrl =
          typeof reader.result === "string" ? reader.result : "";
        const rawBase64 = extractBase64FromDataUrl(rawDataUrl);
        const rawSize = file.size || Math.ceil((rawBase64.length * 3) / 4);
        const finalize = (
          finalDataUrl: string,
          finalMime: string,
          finalSize: number,
        ) => {
          const base64 = extractBase64FromDataUrl(finalDataUrl);
          const att: Attachment = {
            id,
            name:
              file.name || (info.kind === "pdf" ? "document.pdf" : "image.png"),
            mimeType: finalMime,
            size: finalSize,
            kind: info.kind,
            dataUrl: finalDataUrl,
            base64,
            estimatedTokens: 0,
          };
          if (info.kind === "pdf") {
            const pages = estimatePdfPagesFromBase64(base64);
            if (pages > 0) att.pageCount = pages;
          }
          att.estimatedTokens = estimateAttachmentTokens(att);
          resolve(att);
        };

        if (info.kind === "image") {
          void compressImageDataUrl(rawDataUrl, info.mimeType, rawSize).then(
            (res) => finalize(res.dataUrl, res.mimeType, res.size),
          );
        } else {
          finalize(rawDataUrl, info.mimeType, rawSize);
        }
      };
      reader.readAsDataURL(file);
    }
  });
}
