// @vitest-environment jsdom
import assert from "node:assert";
import { beforeEach, test } from "vite-plus/test";
import {
  clearDiagnosticErrors,
  fingerprintSecret,
  generateDiagnosticDump,
  getDiagnosticErrors,
  getDiagnosticLogs,
  getDiagnosticLogSummary,
  ingestHostDiagnosticLogs,
  installGlobalErrorCapture,
  logDiagnostic,
  logDiagnosticOnceChanged,
  recordBridgeDiagnosticState,
  recordDiagnosticError,
  redactSensitiveText,
  sanitizeUrlForDiagnostics,
  setDiagnosticLogSink,
  setDiagnosticOrigin,
} from "../src/diagnostics.ts";
import { fetchWithRetry } from "../src/providers/http.ts";
import { loadProviderApiKey } from "../src/storage/secrets.ts";

beforeEach(() => {
  clearDiagnosticErrors();
  setDiagnosticOrigin("iframe");
  setDiagnosticLogSink(null);
});

test("fingerprintSecret returns safe metadata without exposing raw secrets", () => {
  const empty = fingerprintSecret("");
  assert.strictEqual(empty.present, false);
  assert.strictEqual(empty.length, 0);
  assert.strictEqual(empty.fp, null);
  assert.strictEqual(empty.last4, null);
  assert.strictEqual(empty.hasEdgeWhitespace, false);

  const wsOnly = fingerprintSecret("   ");
  assert.strictEqual(wsOnly.present, false);
  assert.strictEqual(wsOnly.hasEdgeWhitespace, true);

  const short = fingerprintSecret("sk-abc123");
  assert.strictEqual(short.present, true);
  assert.strictEqual(short.prefix, "sk-");
  assert.strictEqual(short.last4, null);
  assert.ok(short.fp && /^[0-9a-f]{8}$/.test(short.fp));

  const rawLong = "sk-or-v1-abcdefghijklmnopqrstuvwxyz9876";
  const longFp = fingerprintSecret(` ${rawLong}\n`, "secret-store");
  assert.strictEqual(longFp.present, true);
  assert.strictEqual(longFp.prefix, "sk-or-v1-");
  assert.strictEqual(longFp.last4, "9876");
  assert.strictEqual(longFp.hasEdgeWhitespace, true);
  assert.strictEqual(longFp.source, "secret-store");
  assert.strictEqual(longFp.fp, fingerprintSecret(rawLong).fp);
  assert.strictEqual(JSON.stringify(longFp).includes(rawLong), false);
});

test("redactSensitiveText and logDiagnostic redact tokens, headers, and query params", () => {
  const raw =
    "Fail Bearer tok_abc123 x-goog-api-key: AIzaSySecretKey123456 https://example.com/v1?api_key=mykey&ok=1";
  const redacted = redactSensitiveText(raw);
  assert.strictEqual(redacted.includes("tok_abc123"), false);
  assert.strictEqual(redacted.includes("AIzaSySecretKey123456"), false);
  assert.strictEqual(redacted.includes("mykey"), false);
  assert.ok(redacted.includes("Bearer [REDACTED]"));
  assert.ok(redacted.includes("api_key=[REDACTED]"));

  const fp = fingerprintSecret("sk-or-v1-supersecretvalue12345");
  logDiagnostic("error", "test:redact", "boom", {
    apiKey: "sk-or-v1-supersecretvalue12345",
    authorization: "Bearer secret-jwt",
    nested: { token: "raw-token-value", ok: true },
    keyInfo: fp,
  });

  const logs = getDiagnosticLogs();
  const serialized = JSON.stringify(logs);
  assert.strictEqual(
    serialized.includes("sk-or-v1-supersecretvalue12345"),
    false,
  );
  assert.strictEqual(serialized.includes("secret-jwt"), false);
  assert.strictEqual(serialized.includes("raw-token-value"), false);
  assert.strictEqual(logs[0]?.data?.apiKey, "[REDACTED]");
  assert.strictEqual(logs[0]?.data?.authorization, "[REDACTED]");
  assert.deepStrictEqual(logs[0]?.data?.keyInfo, fp);
});

test("dedicated error buffer retains errors even when log buffer rotates past 200 entries", () => {
  recordDiagnosticError("storage:setSecret", "Keychain locked");
  for (let i = 0; i < 250; i++) {
    logDiagnostic("debug", "noise", `event ${i}`);
  }
  const logs = getDiagnosticLogs();
  const errors = getDiagnosticErrors();
  const summary = getDiagnosticLogSummary();

  assert.strictEqual(logs.length, 200);
  assert.strictEqual(errors.length, 1);
  assert.strictEqual(errors[0]?.source, "storage:setSecret");
  assert.strictEqual(summary.total, 200);
  assert.strictEqual(summary.errorCount, 1);
});

test("host log sink and ingestHostDiagnosticLogs preserve origin and deduplicate", () => {
  const captured: ReturnType<typeof logDiagnostic>[] = [];
  setDiagnosticOrigin("host");
  setDiagnosticLogSink((entry) => captured.push(entry));

  logDiagnostic("info", "host:loadConfig", "Loaded config", {
    hasKey: true,
    apiKey: "sk-should-be-redacted-12345",
  });
  assert.strictEqual(captured.length, 1);
  assert.strictEqual(captured[0]?.origin, "host");

  clearDiagnosticErrors();
  setDiagnosticOrigin("iframe");
  ingestHostDiagnosticLogs(captured);
  ingestHostDiagnosticLogs(captured);

  const logs = getDiagnosticLogs();
  assert.strictEqual(logs.length, 1);
  assert.strictEqual(logs[0]?.origin, "host");
  assert.strictEqual(logs[0]?.data?.apiKey, "[REDACTED]");
  assert.strictEqual(getDiagnosticLogSummary().byOrigin.host, 1);
});

test("fetchWithRetry logs non-OK HTTP responses with sanitized URL", async () => {
  await assert.rejects(
    () =>
      fetchWithRetry(
        "https://openrouter.ai/api/v1/chat/completions?key=secret-query",
        { method: "POST" },
        {
          maxAttempts: 1,
          logSource: "api:openrouter",
          fetchImpl: async () =>
            new Response(
              JSON.stringify({ error: { message: "User not found." } }),
              { status: 401, headers: { "content-type": "application/json" } },
            ),
        },
      ),
    /API 401: User not found\./,
  );

  const errors = getDiagnosticErrors();
  assert.strictEqual(errors.length, 1);
  assert.strictEqual(errors[0]?.source, "api:openrouter");
  assert.ok(errors[0]?.message.includes("POST 401: User not found."));
  assert.strictEqual(errors[0]?.data?.status, 401);
  assert.strictEqual(
    errors[0]?.data?.url,
    "https://openrouter.ai/api/v1/chat/completions",
  );
  assert.strictEqual(JSON.stringify(errors).includes("secret-query"), false);
});

test("generateDiagnosticDump v2 includes diagnostics and key status", () => {
  recordDiagnosticError("api", "API 401: User not found.");
  const dump = generateDiagnosticDump({
    config: {
      provider: "openrouter",
      apiKey: "sk-or-v1-secretkeyvalue9999",
      model: "openai/gpt-4o",
    },
    capabilities: {
      hasRawPluginApi: true,
      hasGetSecret: true,
      hasSetSecret: true,
      hasDeleteSecret: true,
      hasListSyncedDataKeys: true,
      hasDownloadFile: true,
      hasHttpFetch: true,
    },
    errorBanner: "API 401: User not found.",
  });

  assert.strictEqual(dump.schemaVersion, 2);
  assert.strictEqual(dump.apiKeyStatus.present, true);
  assert.strictEqual(dump.apiKeyStatus.last4, "9999");
  assert.strictEqual(dump.capabilities?.hasGetSecret, true);
  assert.strictEqual(dump.runtime.errorBanner, "API 401: User not found.");
  assert.strictEqual(dump.logSummary.errorCount, 1);
  assert.strictEqual(dump.recentErrors.length, 1);
  assert.strictEqual(dump.recentLogs.length, 1);
  assert.strictEqual(
    sanitizeUrlForDiagnostics("https://example.com/a?token=123"),
    "https://example.com/a",
  );
});

test("installGlobalErrorCapture captures window error and unhandledrejection", () => {
  const cleanup = installGlobalErrorCapture("iframe");
  try {
    window.dispatchEvent(
      new ErrorEvent("error", {
        message: "Uncaught boom",
        filename: "https://app.local/main.js",
        lineno: 12,
        colno: 4,
      }),
    );
    const rejEvent = new Event("unhandledrejection") as PromiseRejectionEvent;
    Object.defineProperty(rejEvent, "reason", {
      value: new Error("Unhandled promise failure"),
    });
    window.dispatchEvent(rejEvent);

    const errors = getDiagnosticErrors();
    assert.strictEqual(errors.length, 2);
    assert.strictEqual(errors[0]?.source, "iframe:uncaught:main.js");
    assert.strictEqual(errors[0]?.message, "Uncaught boom");
    assert.strictEqual(errors[1]?.source, "iframe:unhandledrejection");
    assert.strictEqual(errors[1]?.message, "Unhandled promise failure");
  } finally {
    cleanup();
  }
});

test("redaction covers extended headers, prefixes, cyclic data, Error.name, and plain message objects", () => {
  const extended =
    "x-api-key: gsk_abcdef1234567890 proxy-authorization=Basic xyz https://api.test/v1?access_token=tok999&apikey=key888";
  const redacted = redactSensitiveText(extended);
  assert.strictEqual(redacted.includes("gsk_abcdef1234567890"), false);
  assert.strictEqual(redacted.includes("tok999"), false);
  assert.strictEqual(redacted.includes("key888"), false);
  assert.ok(redacted.includes("x-api-key: [REDACTED]"));
  assert.ok(redacted.includes("access_token=[REDACTED]"));
  assert.ok(redacted.includes("apikey=[REDACTED]"));

  assert.strictEqual(
    redactSensitiveText({ message: "Plain object failure" }),
    "Plain object failure",
  );

  const cyclic: Record<string, unknown> = { ok: true };
  cyclic.self = cyclic;
  const err = new TypeError("Failed to fetch");
  logDiagnostic("error", "test:ext", err, {
    headers: { "x-api-key": "secret-header" },
    access_token: "raw-access-token",
    cyclic,
  });

  const logs = getDiagnosticLogs();
  const entry = logs[0];
  assert.ok(entry);
  assert.strictEqual(entry.data?.errorName, "TypeError");
  assert.strictEqual(entry.data?.headers, "[REDACTED]");
  assert.strictEqual(entry.data?.access_token, "[REDACTED]");
  assert.deepStrictEqual(entry.data?.cyclic, { ok: true, self: "[Circular]" });
});

test("ingestHostDiagnosticLogs deduplicates even when raw.origin is omitted and sorts ties by id", () => {
  const sameTs = "2026-12-30T12:00:00.000Z";
  const partialHostEntry = {
    id: 42,
    ts: sameTs,
    level: "warn" as const,
    source: "host:test",
    message: "first",
  } as unknown as ReturnType<typeof logDiagnostic>;

  ingestHostDiagnosticLogs([partialHostEntry, partialHostEntry]);
  ingestHostDiagnosticLogs([
    {
      id: 10,
      ts: sameTs,
      level: "info",
      origin: "host",
      source: "host:test",
      message: "earlier-id",
    },
  ]);

  const logs = getDiagnosticLogs();
  assert.strictEqual(logs.length, 2);
  assert.strictEqual(logs[0]?.id, 10);
  assert.strictEqual(logs[1]?.id, 42);
});

test("loadProviderApiKey records exact secretStoreResult states", async () => {
  await loadProviderApiKey(
    { getSecret: async () => "sk-or-v1-testkey1234567890" },
    "openrouter",
  );
  await loadProviderApiKey({ getSecret: async () => "" }, "openrouter");
  await loadProviderApiKey({ getSecret: async () => null }, "openrouter");
  await loadProviderApiKey(
    {
      getSecret: async () => {
        throw new Error("Keychain unavailable");
      },
    },
    "openrouter",
  );
  await loadProviderApiKey({}, "openrouter");

  const apiKeyLogs = getDiagnosticLogs().filter(
    (e) => e.source === "storage:loadApiKey",
  );
  assert.deepStrictEqual(
    apiKeyLogs.map((e) => e.data?.secretStoreResult),
    ["value", "empty", "null", "error", "unavailable"],
  );
});

test("fetchWithRetry records safe response debugging headers on non-OK HTTP responses", async () => {
  await assert.rejects(
    () =>
      fetchWithRetry(
        "https://openrouter.ai/api/v1/chat/completions",
        { method: "POST" },
        {
          maxAttempts: 1,
          logSource: "api:openrouter",
          fetchImpl: async () =>
            new Response(
              JSON.stringify({ error: { message: "User not found." } }),
              {
                status: 401,
                headers: {
                  "content-type": "application/json",
                  "x-request-id": "req-123",
                  "cf-ray": "abc-CDG",
                },
              },
            ),
        },
      ),
    /API 401: User not found\./,
  );

  const errors = getDiagnosticErrors();
  assert.deepStrictEqual(errors[0]?.data?.responseHeaders, {
    "content-type": "application/json",
    "x-request-id": "req-123",
    "cf-ray": "abc-CDG",
  });
});

test("loadProviderApiKey emits storage:keyDrift on mismatched local key and deduplicates unchanged reads", async () => {
  localStorage.setItem(
    "ai-assistant-api-key:openrouter",
    "sk-or-v1-local-93c1",
  );
  const api = {
    getSecret: async () => "sk-or-v1-secret-1c36",
  };
  await loadProviderApiKey(api, "openrouter");
  await loadProviderApiKey(api, "openrouter");

  const logs = getDiagnosticLogs();
  const driftLogs = logs.filter((l) => l.source === "storage:keyDrift");
  assert.strictEqual(driftLogs.length, 1);
  assert.strictEqual(driftLogs[0]?.level, "warn");
  assert.strictEqual(driftLogs[0]?.data?.secretLast4, "1c36");
  assert.strictEqual(driftLogs[0]?.data?.localLast4, "93c1");

  const loadLogs = logs.filter((l) => l.source === "storage:loadApiKey");
  assert.strictEqual(loadLogs.length, 1);
});

test("generateDiagnosticDump includes secrets and bridge triage header and preserves bridge state on clear", () => {
  recordBridgeDiagnosticState({
    handshake: "ok",
    handshakeMs: 12,
    lastPersistedSyncAt: "2026-12-30T23:30:00.000Z",
  });
  const hostFp = fingerprintSecret("sk-or-v1-samekey-93c1", "secret-store");
  ingestHostDiagnosticLogs([
    {
      id: 1,
      ts: "2026-12-30T23:30:01.000Z",
      level: "debug",
      origin: "host",
      source: "storage:loadApiKey",
      message: "Loaded provider API key",
      data: { keyInfo: hostFp },
    },
  ]);

  const dump = generateDiagnosticDump({
    config: {
      provider: "openrouter",
      apiKey: "sk-or-v1-samekey-93c1",
      model: "deepseek/deepseek-v4.1-flash-1214",
    },
    hostAvailable: true,
    secretsMode: "bridge",
  });
  assert.strictEqual(dump.secrets.mode, "bridge");
  assert.strictEqual(dump.secrets.inSync, true);
  assert.strictEqual(dump.secrets.host?.last4, "93c1");
  assert.strictEqual(dump.bridge.handshake, "ok");
  assert.strictEqual(dump.bridge.handshakeMs, 12);
  assert.strictEqual(
    dump.bridge.lastPersistedSyncAt,
    "2026-12-30T23:30:00.000Z",
  );

  // clearDiagnosticErrors resets log deduplication signatures without wiping bridge.handshake
  logDiagnosticOnceChanged("scope-a", "sig-1", "info", "test", "first");
  assert.strictEqual(
    logDiagnosticOnceChanged("scope-a", "sig-1", "info", "test", "dup"),
    null,
  );
  clearDiagnosticErrors();
  const afterClear = generateDiagnosticDump({ config: {} });
  assert.strictEqual(afterClear.bridge.handshake, "ok");
  assert.ok(
    logDiagnosticOnceChanged("scope-a", "sig-1", "info", "test", "again"),
  );
});
