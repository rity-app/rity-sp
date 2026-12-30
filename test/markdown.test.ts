import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "vite-plus/test";
import { JSDOM } from "jsdom";
import { renderMarkdown } from "../src/markdown.ts";

// Mount a spec-compliant DOM for DOMPurify during markdown tests
const dom = new JSDOM("<!doctype html><html><body></body></html>");
Object.defineProperty(globalThis, "window", {
  value: dom.window,
  configurable: true,
});
Object.defineProperty(globalThis, "document", {
  value: dom.window.document,
  configurable: true,
});

const stylesDir = new URL("../styles/", import.meta.url);
const css = readdirSync(stylesDir)
  .filter((f) => f.endsWith(".css"))
  .map((f) => readFileSync(new URL(f, stylesDir), "utf8"))
  .join("\n");
const styled = (tag: string) =>
  new RegExp(`\\.md-body[^{}]*\\b${tag}\\b[^{}]*\\{`).test(css);

// Guards the contract between renderMarkdown and the .md-body styles.
test("every element renderMarkdown emits has .md-body styling", () => {
  const html = renderMarkdown(
    [
      "# h1",
      "## h2",
      "### h3",
      "#### h4",
      "",
      "---",
      "",
      "> quote",
      "",
      "| a | b |",
      "| --- | --- |",
      "| 1 | 2 |",
      "",
      "- one",
      "- [x] done item",
      "",
      "1. one",
      "2. two",
      "",
      "~~strike~~",
      "",
      "`inline`",
      "",
      "```",
      "code",
      "```",
      "",
      "[link](https://example.test)",
    ].join("\n"),
  );

  for (const tag of [
    "h1",
    "h2",
    "h3",
    "h4",
    "p",
    "hr",
    "blockquote",
    "table",
    "th",
    "td",
    "ul",
    "ol",
    "li",
    "code",
    "pre",
    "a",
    "del",
  ]) {
    assert.ok(html.includes(`<${tag}`), `renderer emits <${tag}>`);
    assert.ok(styled(tag), `.md-body styles ${tag}`);
  }
  assert.ok(html.includes('type="checkbox"'));
  assert.ok(html.includes('target="_blank"'));
  assert.ok(html.includes('rel="noopener noreferrer"'));
});

test("renderMarkdown strips XSS scripts, event handlers, and javascript: links via DOMPurify", () => {
  const dirty = [
    "<script>alert(1)</script><img src=x onerror=alert(2)>",
    "",
    '[bad](javascript:alert(3)) <a href="data:text/html,boom">x</a>',
  ].join("\n");
  const html = renderMarkdown(dirty);
  assert.equal(html.includes("<script"), false);
  assert.equal(html.includes("onerror"), false);
  assert.equal(html.includes("javascript:"), false);
  assert.equal(html.includes("data:text/html"), false);
});

test("table rows keep interior empty cells", () => {
  const html = renderMarkdown("| a | | c |\n| --- | --- | --- |\n| 1 | | 3 |");
  assert.strictEqual((html.match(/<th>/g) || []).length, 3);
  assert.strictEqual((html.match(/<td>/g) || []).length, 3);
});
