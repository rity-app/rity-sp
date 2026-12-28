import assert from "node:assert/strict";
import { test } from "vite-plus/test";
import {
  buildGeminiUserParts,
  buildOpenAiUserContent,
  classifyFile,
  estimateAttachmentTokens,
  estimateDiscussionTokens,
  formatFileSize,
  readFileAsAttachment,
  sanitizeMessagesForStorage,
  stripAttachmentsForStorage,
} from "../src/attachments.ts";
import type { Attachment, ChatMessage } from "../src/types.ts";

const mkAtt = (partial: Partial<Attachment>): Attachment => ({
  id: "att",
  name: "file",
  mimeType: "text/plain",
  size: 10,
  kind: "text",
  estimatedTokens: 0,
  ...partial,
});

test("classifyFile detects text, code, images, and PDFs accurately", () => {
  assert.deepEqual(classifyFile("notes.md", ""), {
    kind: "text",
    mimeType: "text/markdown",
  });
  assert.deepEqual(classifyFile("data.csv", "text/csv"), {
    kind: "text",
    mimeType: "text/csv",
  });
  assert.deepEqual(classifyFile("script.py", ""), {
    kind: "text",
    mimeType: "text/plain",
  });
  assert.deepEqual(classifyFile("photo.png", "image/png"), {
    kind: "image",
    mimeType: "image/png",
  });
  assert.deepEqual(classifyFile("report.pdf", "application/pdf"), {
    kind: "pdf",
    mimeType: "application/pdf",
  });
  assert.equal(classifyFile("archive.zip", "application/zip"), null);
});

test("estimateAttachmentTokens computes text, image, and PDF page estimates", () => {
  const txtTok = estimateAttachmentTokens({
    kind: "text",
    name: "a.txt",
    text: "a".repeat(400),
  });
  assert.ok(txtTok >= 100 && txtTok <= 130);

  assert.equal(estimateAttachmentTokens({ kind: "image", size: 50_000 }), 258);
  assert.equal(
    estimateAttachmentTokens({ kind: "image", size: 2_000_000 }),
    516,
  );

  // Minimal synthetic PDF with 2 /Type /Page markers and 1 /Type /Pages parent
  const fakePdf = Buffer.from(
    "%PDF-1.4\n1 0 obj << /Type /Pages /Count 2 >>\n2 0 obj << /Type /Page >>\n3 0 obj << /Type /Page >>",
  ).toString("base64");
  assert.equal(
    estimateAttachmentTokens({ kind: "pdf", base64: fakePdf, size: 100 }),
    516,
  );
});

test("estimateDiscussionTokens sums history, attachments, draft, and staged files", () => {
  const res = estimateDiscussionTokens(
    [
      {
        role: "user",
        content: "hello world!",
        attachments: [mkAtt({ kind: "image", estimatedTokens: 258 })],
      },
      { role: "assistant", content: "hi there!" },
    ],
    "a".repeat(40),
    [mkAtt({ kind: "pdf", estimatedTokens: 516 })],
  );
  assert.equal(res.draftTokens, 10);
  assert.equal(res.stagedTokens, 516);
  assert.ok(res.historyTokens > 258);
  assert.equal(
    res.total,
    res.historyTokens + res.draftTokens + res.stagedTokens,
  );
});

test("buildOpenAiUserContent keeps plain string for text-only and multimodal array for images/PDFs", () => {
  assert.equal(buildOpenAiUserContent("plain", []), "plain");

  const textOnly = buildOpenAiUserContent("summarize", [
    mkAtt({
      kind: "text",
      name: "doc.md",
      mimeType: "text/markdown",
      text: "# Hi",
    }),
  ]);
  assert.equal(typeof textOnly, "string");
  if (typeof textOnly === "string") {
    assert.ok(textOnly.includes("[Attached file: doc.md (text/markdown)]"));
    assert.ok(textOnly.includes("# Hi"));
    assert.ok(textOnly.includes("summarize"));
  }

  const fenced = buildOpenAiUserContent("review", [
    mkAtt({
      kind: "text",
      name: "snippet.md",
      mimeType: "text/markdown",
      text: "```ts\nconst x = 1;\n```",
    }),
  ]);
  assert.equal(typeof fenced, "string");
  if (typeof fenced === "string") {
    assert.ok(fenced.includes("````\n```ts"));
  }

  const multi = buildOpenAiUserContent("check both", [
    mkAtt({
      kind: "image",
      name: "img.png",
      mimeType: "image/png",
      dataUrl: "data:image/png;base64,AAAA",
    }),
    mkAtt({
      kind: "pdf",
      name: "spec.pdf",
      mimeType: "application/pdf",
      dataUrl: "data:application/pdf;base64,BBBB",
    }),
  ]);
  assert.ok(Array.isArray(multi));
  const [p0, p1, p2] = multi;
  assert.ok(p0);
  assert.ok(p1);
  assert.ok(p2);
  assert.equal(p0.type, "text");
  assert.equal(p1.type, "image_url");
  if (p1.type === "image_url") {
    assert.equal(p1.image_url.url, "data:image/png;base64,AAAA");
  }
  assert.equal(p2.type, "file");
  if (p2.type === "file") {
    assert.equal(p2.file.filename, "spec.pdf");
    assert.equal(p2.file.file_data, "data:application/pdf;base64,BBBB");
  }
});

test("buildGeminiUserParts produces native inlineData for images/PDFs and text blocks for text files", () => {
  const parts = buildGeminiUserParts("compare these", [
    mkAtt({
      kind: "text",
      name: "notes.txt",
      mimeType: "text/plain",
      text: "abc",
    }),
    mkAtt({
      kind: "pdf",
      name: "deck.pdf",
      mimeType: "application/pdf",
      base64: "JVBERi0=",
    }),
  ]);
  assert.equal(parts.length, 3);
  const firstPart = parts[0];
  assert.ok(
    firstPart && "text" in firstPart && firstPart.text.includes("notes.txt"),
  );
  assert.deepEqual(parts[1], {
    inlineData: { mimeType: "application/pdf", data: "JVBERi0=" },
  });
  assert.deepEqual(parts[2], { text: "compare these" });
});

test("sanitizeMessagesForStorage preserves text files and strips binary payloads without mutating originals", () => {
  const original: ChatMessage[] = [
    {
      role: "user",
      content: "hi",
      attachments: [
        {
          id: "1",
          name: "a.md",
          mimeType: "text/markdown",
          size: 10,
          kind: "text",
          text: "hello",
          estimatedTokens: 15,
        },
        {
          id: "2",
          name: "pic.png",
          mimeType: "image/png",
          size: 4000,
          kind: "image",
          dataUrl: "data:image/png;base64,XYZ",
          base64: "XYZ",
          estimatedTokens: 258,
        },
      ],
    },
  ];
  const sanitized = sanitizeMessagesForStorage(original);
  // Original untouched
  assert.equal(original[0]?.attachments?.[1]?.base64, "XYZ");
  // Sanitized keeps text, strips binary
  assert.equal(sanitized[0]?.attachments?.[0]?.text, "hello");
  assert.equal(sanitized[0]?.attachments?.[1]?.base64, undefined);
  assert.equal(sanitized[0]?.attachments?.[1]?.dataUrl, undefined);
  assert.equal(sanitized[0]?.attachments?.[1]?.ephemeral, true);
  assert.equal(sanitized[0]?.attachments?.[1]?.estimatedTokens, 258);

  assert.equal(stripAttachmentsForStorage([]), undefined);
  assert.equal(formatFileSize(512), "512 B");
  assert.equal(formatFileSize(2048), "2.0 KB");
});

test("estimateDiscussionTokens counts retained placeholder note instead of full binary tokens when binary data is stripped", () => {
  const est = estimateDiscussionTokens([
    {
      role: "user",
      content: "Turn 1",
      attachments: [
        {
          id: "pdf_old",
          name: "schedule.pdf",
          mimeType: "application/pdf",
          size: 2_000_000,
          kind: "pdf",
          estimatedTokens: 2580,
          ephemeral: true,
        },
        {
          id: "img_live",
          name: "live.jpg",
          mimeType: "image/jpeg",
          size: 300_000,
          kind: "image",
          estimatedTokens: 258,
          dataUrl: "data:image/jpeg;base64,AAAA",
          base64: "AAAA",
        },
      ],
    },
  ]);

  // Stripped PDF should contribute only ~15-30 tokens for the retained note, not 2580
  assert.ok(est.historyTokens > 258 && est.historyTokens < 320);
});

test("readFileAsAttachment compresses large PNG via canvas with white background fill and skips GIFs", async () => {
  const fillRectCalls: Array<[number, number, number, number]> = [];
  const drawCalls: Array<[number, number, number, number]> = [];
  let capturedFillStyle = "";
  let capturedCanvasWidth = 0;
  let capturedCanvasHeight = 0;

  const origDoc = globalThis.document;
  const origImage = globalThis.Image;
  const origFileReader = globalThis.FileReader;

  class MockImage {
    naturalWidth = 3000;
    naturalHeight = 1500;
    width = 3000;
    height = 1500;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    set src(_v: string) {
      queueMicrotask(() => this.onload?.());
    }
  }

  class MockFileReader {
    result: string | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    readAsDataURL(file: File): void {
      this.result = `data:${file.type || "image/png"};base64,${"A".repeat(100)}`;
      queueMicrotask(() => this.onload?.());
    }
    readAsText(): void {
      this.result = "";
      queueMicrotask(() => this.onload?.());
    }
  }

  const mockCanvas = {
    get width() {
      return capturedCanvasWidth;
    },
    set width(v: number) {
      capturedCanvasWidth = v;
    },
    get height() {
      return capturedCanvasHeight;
    },
    set height(v: number) {
      capturedCanvasHeight = v;
    },
    getContext: () => ({
      set fillStyle(v: string) {
        capturedFillStyle = v;
      },
      fillRect: (x: number, y: number, w: number, h: number) => {
        fillRectCalls.push([x, y, w, h]);
      },
      drawImage: (
        _img: unknown,
        x: number,
        y: number,
        w: number,
        h: number,
      ) => {
        drawCalls.push([x, y, w, h]);
      },
    }),
    toDataURL: (mime: string, _q?: number) => `data:${mime};base64,SMALLJPEG`,
  };

  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      createElement: (tag: string) =>
        tag === "canvas" ? mockCanvas : undefined,
    },
  });
  Object.defineProperty(globalThis, "Image", {
    configurable: true,
    value: MockImage,
  });
  Object.defineProperty(globalThis, "FileReader", {
    configurable: true,
    value: MockFileReader,
  });

  try {
    const bigPng = {
      name: "board.png",
      type: "image/png",
      size: 900 * 1024,
    } as unknown as File;
    const compressed = await readFileAsAttachment(bigPng);
    assert.equal(compressed.mimeType, "image/jpeg");
    assert.equal(compressed.dataUrl, "data:image/jpeg;base64,SMALLJPEG");
    assert.equal(capturedCanvasWidth, 2048);
    assert.equal(capturedCanvasHeight, 1024);
    assert.equal(capturedFillStyle, "#ffffff");
    assert.deepEqual(fillRectCalls, [[0, 0, 2048, 1024]]);
    assert.deepEqual(drawCalls, [[0, 0, 2048, 1024]]);

    // GIF > 600 KB should NOT be re-encoded
    const bigGif = {
      name: "anim.gif",
      type: "image/gif",
      size: 900 * 1024,
    } as unknown as File;
    const gifAtt = await readFileAsAttachment(bigGif);
    assert.equal(gifAtt.mimeType, "image/gif");
    assert.equal(gifAtt.size, 900 * 1024);
  } finally {
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: origDoc,
    });
    Object.defineProperty(globalThis, "Image", {
      configurable: true,
      value: origImage,
    });
    Object.defineProperty(globalThis, "FileReader", {
      configurable: true,
      value: origFileReader,
    });
  }
});
