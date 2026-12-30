// Native HTTP / SSE Model Context Protocol (MCP) Client for Browser/iFrame Sandboxes

import { logDiagnostic, sanitizeUrlForDiagnostics } from "./diagnostics.ts";
import type {
  McpServerStatus,
  McpStdioServerConfig,
  OpenAiToolDefinition,
  PluginConfig,
} from "./types.ts";
import { VERSION } from "./version.ts";

interface PendingRpcRequest {
  resolve: (val: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface McpToolRecord {
  originalName: string;
  sanitizedName: string;
  namespacedName: string;
  description: string;
  parameters: Record<string, unknown>;
  serverUrl: string;
  readOnly: boolean;
}

interface McpServerState {
  url: string;
  postEndpoint: string;
  status: "connecting" | "connected" | "error";
  tools: McpToolRecord[];
  error: string | null;
  eventSource: EventSource | null;
  pendingRequests: Map<number, PendingRpcRequest>;
  sessionId: string | null;
  authToken: string | null;
  statelessMode: boolean;
  fetchImpl: typeof fetch;
  stdio?: McpStdioServerConfig;
}

const MCP_REQUEST_TIMEOUT_MS = 10000;
const MCP_PROTOCOL_VERSION = "2025-11-25";
const MCP_STATELESS_PROTOCOL_VERSION = "2026-07-28";
const mcpServers = new Map<string, McpServerState>();
let nextRpcId = 1;

function isAllowedMcpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export interface McpStdioInvokeRequest {
  command: string;
  args?: string[];
  payload: string;
  timeoutMs?: number;
}

export interface McpStdioInvokeResult {
  ok: boolean;
  stdout?: string;
  stderr?: string;
  error?: string;
}

export type McpInvokeFn = (
  req: McpStdioInvokeRequest,
) => Promise<McpStdioInvokeResult>;

let activeMcpInvoke: McpInvokeFn | null = null;

export function setMcpInvoke(fn: McpInvokeFn | null): void {
  activeMcpInvoke = fn;
}

export function getMcpInvoke(): McpInvokeFn | null {
  return activeMcpInvoke;
}

export async function invokeMcpStdio(
  req: McpStdioInvokeRequest,
): Promise<McpStdioInvokeResult> {
  if (!activeMcpInvoke) {
    return {
      ok: false,
      error: "MCP stdio invoke bridge is not configured in this host.",
    };
  }
  return await activeMcpInvoke(req);
}

interface McpStdioSessionRequest {
  command: string;
  args?: string[];
  method: string;
  params?: Record<string, unknown>;
  protocolVersion?: "2025-11-25" | "2026-07-28";
  timeoutMs?: number;
}

interface McpStdioSessionResult {
  ok: boolean;
  result?: unknown;
  error?: string;
  errorCode?: number;
  stderr?: string;
  protocolVersion?: "2025-11-25" | "2026-07-28";
  sessionKey?: string;
}

interface McpStdioSessionCloseRequest {
  sessionKey?: string;
  command?: string;
  args?: string[];
  protocolVersion?: "2025-11-25" | "2026-07-28";
}

interface McpStdioSessionInfo {
  sessionKey: string;
  command: string;
  args: string[];
  protocolVersion: "2025-11-25" | "2026-07-28";
  initialized: boolean;
  pid: number | null;
}

export interface McpStdioSessionBridge {
  request: (req: McpStdioSessionRequest) => Promise<McpStdioSessionResult>;
  close: (
    req: McpStdioSessionCloseRequest,
  ) => Promise<{ ok: boolean; closed: boolean; error?: string }>;
  list: () => Promise<McpStdioSessionInfo[]>;
}

let activeMcpStdioSession: McpStdioSessionBridge | null = null;

export function setMcpStdioSession(bridge: McpStdioSessionBridge | null): void {
  activeMcpStdioSession = bridge;
}

export function getMcpStdioSession(): McpStdioSessionBridge | null {
  return activeMcpStdioSession;
}

export function getMcpServersConfig(
  config: PluginConfig | null | undefined,
): string[] {
  if (!config?.mcpEndpoints) return [];
  return String(config.mcpEndpoints)
    .split(/[\r\n,]+/)
    .map((u) => u.trim())
    .filter((u) => Boolean(u) && isAllowedMcpUrl(u));
}

export function parseSseJsonRpcResponse(
  text: string,
  expectedId?: number,
): unknown {
  const lines = String(text || "").split("\n");
  let fallback: Record<string, unknown> | null = null;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) continue;
    const dataStr = line.slice(5).trim();
    if (!dataStr || dataStr === "[DONE]") continue;
    let parsed: Record<string, unknown> | null = null;
    try {
      parsed = JSON.parse(dataStr) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== "object") continue;
    // Skip JSON-RPC notifications (have method, no id)
    if (parsed.id === undefined || parsed.id === null) {
      if ("result" in parsed || "error" in parsed) {
        fallback = parsed;
      }
      continue;
    }
    if (expectedId !== undefined && parsed.id !== expectedId) {
      continue;
    }
    if (parsed.error) {
      const errObj = parsed.error as { message?: string };
      throw new Error(errObj.message || JSON.stringify(parsed.error));
    }
    return parsed.result;
  }
  if (fallback) {
    if (fallback.error) {
      const errObj = fallback.error as { message?: string };
      throw new Error(errObj.message || JSON.stringify(fallback.error));
    }
    return fallback.result;
  }
  throw new Error("No matching JSON-RPC response in SSE stream");
}

function closeServerTransport(serverState: McpServerState | undefined): void {
  if (!serverState) return;
  if (serverState.stdio && activeMcpStdioSession) {
    const { command, args, protocolVersion } = serverState.stdio;
    void activeMcpStdioSession
      .close({
        command,
        ...(args ? { args } : {}),
        ...(protocolVersion ? { protocolVersion } : {}),
      })
      .catch(() => {});
  }
  if (serverState.eventSource) {
    try {
      serverState.eventSource.close();
    } catch {}
    serverState.eventSource = null;
  }
  if (serverState.pendingRequests) {
    for (const pending of serverState.pendingRequests.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("MCP SSE connection closed"));
    }
    serverState.pendingRequests.clear();
  }
}

function getServerSlug(url: string, fallbackIndex: number): string {
  if (url.startsWith("stdio://")) {
    return (
      url
        .slice(8)
        .replace(/[^a-zA-Z0-9]+/g, "_")
        .replace(/^_+|_+$/g, "")
        .slice(0, 20) || `s${fallbackIndex}`
    );
  }
  try {
    const u = new URL(url);
    const hostPart = u.hostname.replace(/[^a-zA-Z0-9]+/g, "_");
    const portPart = u.port ? `_${u.port}` : "";
    return (
      `${hostPart}${portPart}`.replace(/^_+|_+$/g, "").slice(0, 20) ||
      `s${fallbackIndex}`
    );
  } catch {
    return `s${fallbackIndex}`;
  }
}

function disambiguateMcpToolNames(): void {
  const counts = new Map<string, number>();
  for (const srv of mcpServers.values()) {
    if (srv.status !== "connected") continue;
    for (const t of srv.tools) {
      const base = `mcp__${t.sanitizedName}`;
      counts.set(base, (counts.get(base) || 0) + 1);
    }
  }
  let srvIdx = 0;
  const usedNames = new Set<string>();
  for (const srv of mcpServers.values()) {
    srvIdx++;
    if (srv.status !== "connected") continue;
    const slug = getServerSlug(srv.url, srvIdx);
    for (const t of srv.tools) {
      const base = `mcp__${t.sanitizedName}`;
      let candidate =
        (counts.get(base) || 0) > 1 ? `mcp__${slug}__${t.sanitizedName}` : base;
      if (usedNames.has(candidate)) {
        candidate = `mcp__s${srvIdx}__${t.sanitizedName}`;
      }
      usedNames.add(candidate);
      t.namespacedName = candidate;
    }
  }
}

async function sendJsonRpc(
  endpointUrl: string,
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs = MCP_REQUEST_TIMEOUT_MS,
  serverState: McpServerState | null = null,
): Promise<unknown> {
  const id = Date.now() * 1000 + (nextRpcId++ % 1000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let ssePromise: Promise<unknown> | null = null;
  const usePersistentSse = Boolean(
    serverState?.eventSource && serverState?.pendingRequests,
  );
  if (usePersistentSse && serverState) {
    ssePromise = new Promise((resolve, reject) => {
      const sseTimer = setTimeout(() => {
        serverState.pendingRequests.delete(id);
        reject(
          new Error(`MCP request timed out after ${timeoutMs}ms (${method})`),
        );
      }, timeoutMs);
      serverState.pendingRequests.set(id, {
        resolve: (val) => {
          clearTimeout(sseTimer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(sseTimer);
          reject(err);
        },
        timer: sseTimer,
      });
    });
    ssePromise.catch(() => {});
  }

  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": serverState?.statelessMode
        ? MCP_STATELESS_PROTOCOL_VERSION
        : MCP_PROTOCOL_VERSION,
    };
    if (serverState?.authToken) {
      headers.Authorization = `Bearer ${serverState.authToken}`;
    }
    if (serverState?.sessionId) {
      headers["Mcp-Session-Id"] = serverState.sessionId;
    }

    const requestParams =
      serverState?.statelessMode && !params._meta
        ? {
            ...params,
            _meta: {
              "io.modelcontextprotocol/protocolVersion":
                MCP_STATELESS_PROTOCOL_VERSION,
              "io.modelcontextprotocol/clientCapabilities": {},
              "io.modelcontextprotocol/clientInfo": {
                name: "rity-sp",
                version: VERSION,
              },
            },
          }
        : params;

    const doFetch = serverState?.fetchImpl || fetch;
    const resp = await doFetch(endpointUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params: requestParams,
      }),
      signal: controller.signal,
    });
    const returnedSessionId = resp.headers?.get?.("mcp-session-id");
    if (returnedSessionId && serverState) {
      serverState.sessionId = returnedSessionId;
    }
    if (!resp.ok) {
      if (resp.status === 404 && serverState?.sessionId) {
        serverState.sessionId = null;
      }
      if (usePersistentSse && serverState) {
        const pending = serverState.pendingRequests.get(id);
        if (pending) {
          clearTimeout(pending.timer);
          serverState.pendingRequests.delete(id);
        }
      }
      throw new Error(`MCP HTTP ${resp.status} from ${endpointUrl}`);
    }

    // Standard MCP 2024-11-05 SSE transport returns 202 Accepted on POST
    // and streams the JSON-RPC response over the open EventSource.
    if (usePersistentSse && resp.status === 202 && ssePromise) {
      clearTimeout(timer);
      return await ssePromise;
    }

    const ctype = resp.headers?.get?.("content-type") || "";
    if (ctype.includes("text/event-stream")) {
      const text = await resp.text();
      if (usePersistentSse && serverState) {
        const pending = serverState.pendingRequests.get(id);
        if (pending) {
          clearTimeout(pending.timer);
          serverState.pendingRequests.delete(id);
        }
      }
      return parseSseJsonRpcResponse(text, id);
    }

    const rawText = await resp.text();
    if (!rawText.trim() && usePersistentSse && ssePromise) {
      clearTimeout(timer);
      return await ssePromise;
    }
    if (usePersistentSse && serverState) {
      const pending = serverState.pendingRequests.get(id);
      if (pending) {
        clearTimeout(pending.timer);
        serverState.pendingRequests.delete(id);
      }
    }
    const data = JSON.parse(rawText) as {
      result?: unknown;
      error?: { message?: string };
    };
    if (data.error)
      throw new Error(data.error.message || JSON.stringify(data.error));
    return data.result;
  } catch (err) {
    if (usePersistentSse && serverState) {
      const pending = serverState.pendingRequests.get(id);
      if (pending) {
        clearTimeout(pending.timer);
        serverState.pendingRequests.delete(id);
      }
    }
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error(`MCP request timed out after ${timeoutMs}ms (${method})`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

interface RawMcpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

async function sendNotification(
  endpointUrl: string,
  method: string,
  serverState: McpServerState,
): Promise<void> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
  };
  if (serverState.authToken) {
    headers.Authorization = `Bearer ${serverState.authToken}`;
  }
  if (serverState.sessionId) {
    headers["Mcp-Session-Id"] = serverState.sessionId;
  }
  try {
    await serverState.fetchImpl(endpointUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", method }),
      signal: AbortSignal.timeout(3000),
    });
  } catch {
    // Best-effort notification
  }
}

const READ_ONLY_MCP_NAME_RE = /^(get|list|search|read|fetch)_/i;
const MUTATING_MCP_TOKEN_RE =
  /(^|_)(create|update|delete|remove|write|set|add|post|put|patch|send|exec|run|mark|toggle|clear|move|modify|save|sync|drop|reset|trigger|start|stop|close|open|insert|append|replace|archive|complete)(_|$)/i;

function isMcpToolReadOnly(tool: RawMcpTool): boolean {
  if (typeof tool.annotations?.readOnlyHint === "boolean") {
    return tool.annotations.readOnlyHint;
  }
  if (tool.annotations?.destructiveHint === true) {
    return false;
  }
  return (
    READ_ONLY_MCP_NAME_RE.test(tool.name) &&
    !MUTATING_MCP_TOKEN_RE.test(tool.name)
  );
}

function mapRawMcpTools(url: string, rawTools: RawMcpTool[]): McpToolRecord[] {
  return rawTools.map((t) => {
    const sanitizedName = String(t.name || "").replace(/[^a-zA-Z0-9_-]/g, "_");
    const isReadOnly = isMcpToolReadOnly(t);
    return {
      originalName: t.name,
      sanitizedName,
      namespacedName: `mcp__${sanitizedName}`,
      description: `[MCP: ${url}] ${t.description || t.name}`,
      parameters: t.inputSchema || { type: "object", properties: {} },
      serverUrl: url,
      readOnly: isReadOnly,
    };
  });
}

function getStdioServersConfig(
  config: PluginConfig | null | undefined,
): McpStdioServerConfig[] {
  if (!activeMcpStdioSession || !Array.isArray(config?.mcpStdioServers)) {
    return [];
  }
  return config.mcpStdioServers.filter(
    (s) =>
      s.enabled !== false &&
      Boolean(s.id?.trim()) &&
      Boolean(s.command?.trim()),
  );
}

function makeStdioKey(cfg: McpStdioServerConfig): string {
  return `stdio://${cfg.id.trim()}`;
}

async function connectStdioMcpServer(
  cfg: McpStdioServerConfig,
): Promise<McpServerState> {
  const key = makeStdioKey(cfg);
  const startedAt = Date.now();
  const prev = mcpServers.get(key);
  if (prev) closeServerTransport(prev);

  const serverState: McpServerState = {
    url: key,
    postEndpoint: key,
    status: "connecting",
    tools: [],
    error: null,
    eventSource: null,
    pendingRequests: new Map(),
    sessionId: null,
    authToken: null,
    statelessMode: cfg.protocolVersion === "2026-07-28",
    fetchImpl: fetch,
    stdio: cfg,
  };
  mcpServers.set(key, serverState);

  const session = activeMcpStdioSession;
  if (!session) {
    serverState.status = "error";
    serverState.error = "MCP stdio session bridge is not configured.";
    return serverState;
  }

  try {
    const res = await session.request({
      command: cfg.command,
      ...(cfg.args ? { args: cfg.args } : {}),
      ...(cfg.protocolVersion ? { protocolVersion: cfg.protocolVersion } : {}),
      method: "tools/list",
    });
    if (!res.ok) {
      throw new Error(res.error || "MCP stdio tools/list failed");
    }
    const listResult = res.result as { tools?: RawMcpTool[] } | null;
    serverState.tools = mapRawMcpTools(key, listResult?.tools || []);
    serverState.status = "connected";
    logDiagnostic("info", "mcp:stdio", "Connected stdio MCP", {
      server: key,
      toolCount: serverState.tools.length,
      durationMs: Date.now() - startedAt,
    });
  } catch (e) {
    closeServerTransport(serverState);
    serverState.status = "error";
    serverState.error = e instanceof Error ? e.message : String(e);
    logDiagnostic("error", "mcp:stdio", "stdio MCP connection failed", {
      server: key,
      durationMs: Date.now() - startedAt,
      error: serverState.error,
    });
  }
  return serverState;
}

async function connectMcpServer(
  url: string,
  {
    authToken = null,
    fetchImpl = fetch,
  }: { authToken?: string | null; fetchImpl?: typeof fetch } = {},
): Promise<McpServerState> {
  const startedAt = Date.now();
  const safeUrl = sanitizeUrlForDiagnostics(url, url);
  const prev = mcpServers.get(url);
  if (prev) closeServerTransport(prev);

  const serverState: McpServerState = {
    url,
    postEndpoint: url,
    status: "connecting",
    tools: [],
    error: null,
    eventSource: null,
    pendingRequests: new Map(),
    sessionId: null,
    authToken: authToken?.trim() || null,
    statelessMode: false,
    fetchImpl,
  };
  mcpServers.set(url, serverState);

  try {
    if (url.endsWith("/sse") && typeof EventSource !== "undefined") {
      await new Promise<void>((resolve, reject) => {
        const es = new EventSource(url);
        let settled = false;
        const timer = setTimeout(() => {
          if (!settled) {
            settled = true;
            es.close();
            reject(new Error("SSE endpoint handshake timeout"));
          }
        }, 4000);

        es.addEventListener("endpoint", (ev: Event) => {
          const msgEv = ev as MessageEvent<string>;
          clearTimeout(timer);
          try {
            serverState.postEndpoint = new URL(
              String(msgEv.data || "").trim(),
              url,
            ).href;
          } catch {
            serverState.postEndpoint = String(msgEv.data || "").trim();
          }
          // Keep EventSource open for JSON-RPC responses streamed back on 202 Accepted
          serverState.eventSource = es;
          if (!settled) {
            settled = true;
            resolve();
          }
        });

        es.addEventListener("message", (ev: Event) => {
          const msgEv = ev as MessageEvent<string>;
          if (!msgEv?.data) return;
          let parsed: {
            id?: number;
            result?: unknown;
            error?: { message?: string };
          } | null = null;
          try {
            parsed = JSON.parse(msgEv.data) as {
              id?: number;
              result?: unknown;
              error?: { message?: string };
            };
          } catch {
            return;
          }
          if (!parsed || parsed.id === undefined || parsed.id === null) return;
          const pending = serverState.pendingRequests.get(parsed.id);
          if (!pending) return;
          serverState.pendingRequests.delete(parsed.id);
          if (parsed.error) {
            pending.reject(
              new Error(parsed.error.message || JSON.stringify(parsed.error)),
            );
          } else {
            pending.resolve(parsed.result);
          }
        });

        es.onerror = () => {
          if (!settled) {
            clearTimeout(timer);
            settled = true;
            es.close();
            resolve();
          } else if (es.readyState === 2) {
            closeServerTransport(serverState);
          }
        };
      });
    }

    try {
      await sendJsonRpc(
        serverState.postEndpoint,
        "initialize",
        {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: {
            name: "rity-sp",
            version: VERSION,
          },
        },
        MCP_REQUEST_TIMEOUT_MS,
        serverState,
      );
      await sendNotification(
        serverState.postEndpoint,
        "notifications/initialized",
        serverState,
      );
    } catch {
      // 2026-07-28 stateless MCP servers and lightweight HTTP bridges omit initialize
      serverState.statelessMode = true;
    }

    const listResult = (await sendJsonRpc(
      serverState.postEndpoint,
      "tools/list",
      {},
      MCP_REQUEST_TIMEOUT_MS,
      serverState,
    )) as { tools?: RawMcpTool[] } | null;
    const rawTools = listResult?.tools || [];
    serverState.tools = mapRawMcpTools(url, rawTools);
    serverState.status = "connected";
    logDiagnostic("info", "mcp:http", "Connected MCP", {
      url: safeUrl,
      toolCount: serverState.tools.length,
      stateless: serverState.statelessMode,
      durationMs: Date.now() - startedAt,
    });
  } catch (e) {
    closeServerTransport(serverState);
    serverState.status = "error";
    serverState.error = e instanceof Error ? e.message : String(e);
    logDiagnostic("error", "mcp:http", "MCP connection failed", {
      url: safeUrl,
      durationMs: Date.now() - startedAt,
      error: serverState.error,
    });
  }
  return serverState;
}

export function disconnectAllMcpServers(): void {
  for (const srv of mcpServers.values()) {
    closeServerTransport(srv);
  }
  mcpServers.clear();
}

export async function syncMcpServers(
  config: PluginConfig | null | undefined,
  {
    force = false,
    fetchImpl = fetch,
  }: { force?: boolean; fetchImpl?: typeof fetch } = {},
): Promise<McpServerStatus[]> {
  const urls = getMcpServersConfig(config);
  const stdioConfigs = getStdioServersConfig(config);
  const stdioKeys = stdioConfigs.map(makeStdioKey);
  const activeKeys = new Set([...urls, ...stdioKeys]);
  const tokens = config?.mcpAuthTokens || {};
  for (const existingKey of Array.from(mcpServers.keys())) {
    if (!activeKeys.has(existingKey)) {
      closeServerTransport(mcpServers.get(existingKey));
      mcpServers.delete(existingKey);
    }
  }
  const toConnectHttp = urls.filter((u) => {
    if (force) return true;
    const existing = mcpServers.get(u);
    const nextToken = tokens[u]?.trim() || null;
    if (existing && existing.authToken !== nextToken) return true;
    return (
      !existing ||
      (existing.status !== "connected" && existing.status !== "connecting")
    );
  });
  const toConnectStdio = stdioConfigs.filter((cfg) => {
    if (force) return true;
    const existing = mcpServers.get(makeStdioKey(cfg));
    const sigChanged =
      existing?.stdio?.command !== cfg.command ||
      JSON.stringify(existing?.stdio?.args || []) !==
        JSON.stringify(cfg.args || []) ||
      existing?.stdio?.protocolVersion !== cfg.protocolVersion;
    if (existing && sigChanged) return true;
    return (
      !existing ||
      (existing.status !== "connected" && existing.status !== "connecting")
    );
  });
  await Promise.all([
    ...toConnectHttp.map((u) =>
      connectMcpServer(u, { authToken: tokens[u] ?? null, fetchImpl }),
    ),
    ...toConnectStdio.map((cfg) => connectStdioMcpServer(cfg)),
  ]);
  disambiguateMcpToolNames();
  return getMcpStatusSummary();
}

export function getMcpOpenAITools(
  onlyReadOnly = false,
): OpenAiToolDefinition[] {
  const out: OpenAiToolDefinition[] = [];
  for (const srv of mcpServers.values()) {
    if (srv.status === "connected") {
      for (const t of srv.tools) {
        if (onlyReadOnly && !t.readOnly) continue;
        out.push({
          type: "function",
          function: {
            name: t.namespacedName,
            description: t.description,
            parameters: t.parameters,
          },
        });
      }
    }
  }
  return out;
}

export function isMcpTool(toolName: unknown): boolean {
  return typeof toolName === "string" && toolName.startsWith("mcp__");
}

export function isReadOnlyMcpTool(namespacedName: string): boolean {
  for (const srv of mcpServers.values()) {
    if (srv.status !== "connected") continue;
    const found = srv.tools.find((t) => t.namespacedName === namespacedName);
    if (found) return Boolean(found.readOnly);
  }
  return false;
}

export async function executeMcpTool(
  namespacedName: string,
  args: Record<string, unknown> | null | undefined,
): Promise<unknown> {
  for (const srv of mcpServers.values()) {
    if (srv.status !== "connected") continue;
    const found = srv.tools.find((t) => t.namespacedName === namespacedName);
    if (found) {
      if (srv.stdio) {
        if (!activeMcpStdioSession) {
          return { error: "MCP stdio session bridge is not configured." };
        }
        const res = await activeMcpStdioSession.request({
          command: srv.stdio.command,
          ...(srv.stdio.args ? { args: srv.stdio.args } : {}),
          ...(srv.stdio.protocolVersion
            ? { protocolVersion: srv.stdio.protocolVersion }
            : {}),
          method: "tools/call",
          params: {
            name: found.originalName,
            arguments: args || {},
          },
        });
        if (!res.ok) {
          logDiagnostic("warn", "mcp:stdio", "stdio MCP tool failed", {
            server: srv.url,
            tool: found.originalName,
            error: res.error || "MCP stdio tool call failed",
          });
          return { error: res.error || "MCP stdio tool call failed" };
        }
        return res.result;
      }
      return await sendJsonRpc(
        srv.postEndpoint,
        "tools/call",
        {
          name: found.originalName,
          arguments: args || {},
        },
        MCP_REQUEST_TIMEOUT_MS,
        srv,
      );
    }
  }
  return {
    error: `MCP tool not found or server disconnected: ${namespacedName}`,
  };
}

export function getMcpStatusSummary(): McpServerStatus[] {
  const list: McpServerStatus[] = [];
  for (const srv of mcpServers.values()) {
    list.push({
      url: srv.url,
      status: srv.status,
      toolCount: srv.tools.length,
      error: srv.error,
    });
  }
  return list;
}
