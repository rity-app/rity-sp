import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { test } from "vite-plus/test";
import viteConfig from "../vite.config.ts";

test("package.json and manifest.json have matching semver versions", () => {
  const pkg = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf8"));
  const manifest = JSON.parse(
    fs.readFileSync(path.resolve("manifest.json"), "utf8"),
  );
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
  assert.strictEqual(
    manifest.version,
    pkg.version,
    `manifest.json (${manifest.version}) must match package.json (${pkg.version})`,
  );
});

test("devMockPluginApi keeps <meta charset=UTF-8> before injected script within 1024-byte prescan window", () => {
  const plugins = (viteConfig.plugins || []).flat();
  const mockPlugin = plugins.find(
    (p): p is { name: string; transformIndexHtml: (html: string) => string } =>
      Boolean(
        p &&
        typeof p === "object" &&
        "name" in p &&
        p.name === "sp-dev-mock-plugin-api" &&
        "transformIndexHtml" in p &&
        typeof p.transformIndexHtml === "function",
      ),
  );
  assert.ok(mockPlugin, "sp-dev-mock-plugin-api plugin must exist");

  const templateHtml = fs.readFileSync(
    path.resolve("index.template.html"),
    "utf8",
  );
  const transformed = mockPlugin.transformIndexHtml(templateHtml);
  const charsetIdx = transformed.indexOf('<meta charset="UTF-8" />');
  const scriptIdx = transformed.indexOf("<script>");

  assert.ok(charsetIdx !== -1, "<meta charset='UTF-8' /> must be present");
  assert.ok(
    Buffer.byteLength(transformed.slice(0, charsetIdx), "utf8") < 1024,
    "<meta charset='UTF-8' /> must stay within HTML5's 1024-byte prescan window",
  );
  assert.ok(
    scriptIdx > charsetIdx,
    "Injected mock script must appear after <meta charset='UTF-8' />",
  );
  assert.ok(
    transformed.includes("14:00 · 45m") && transformed.includes("15:00 · 30m"),
    "Mock script must preserve UTF-8 middots in demo plan actions",
  );
});
