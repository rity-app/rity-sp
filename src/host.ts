import {
  type AgentActionRecord,
  buildContextSnapshot,
  restoreStats,
  runAgentTurn,
  runCompactTurn,
} from "./agent.ts";
import {
  BRIDGE_CHANNEL,
  type HostToIframeMsg,
  type IframeToHostMsg,
  isIframeBridgeMessage,
} from "./bridge.ts";
import { inferProvider, PROVIDERS } from "./config.ts";
import { refreshDayContext } from "./date.ts";
import {
  clearDiagnosticErrors,
  createDiagnosticTurnId,
  fingerprintSecret,
  getDiagnosticErrors,
  getDiagnosticLogs,
  installGlobalErrorCapture,
  logDiagnostic,
  recordDiagnosticError,
  setDiagnosticLogSink,
  setDiagnosticOrigin,
} from "./diagnostics.ts";
import {
  createSpHostAdapter,
  type HostAdapter,
  type SpExtendedPluginAPI,
} from "./host-adapter.ts";
import {
  disconnectAllMcpServers,
  getMcpStatusSummary,
  syncMcpServers,
} from "./mcp.ts";
import {
  loadConfig,
  loadConversations,
  loadMemory,
  queuePendingAction,
  saveMemory,
} from "./storage.ts";
import { setActiveTaskId, setMemoryAccessor } from "./tools.ts";
import type {
  ConversationsStore,
  PluginConfig,
  TokenStats,
  TurnStep,
} from "./types.ts";

interface ActiveRunState {
  kind: "chat" | "compact";
  convId: string;
  status: "running";
  thinkingLabel: string;
  streamingText: string;
  streamingReasoning?: string;
  steps?: TurnStep[];
  allActions: AgentActionRecord[];
  turnActions: string[];
  tokenStats: TokenStats;
  conversations: ConversationsStore;
  abortController: AbortController;
}

type RunTurnPayload = Extract<IframeToHostMsg, { type: "run-turn" }>;
type RunCompactPayload = Extract<IframeToHostMsg, { type: "run-compact" }>;

type WindowLike = WindowProxy & { closed?: boolean };

let hostConfig: PluginConfig | null = null;
let hostMemory = "";
let hostCurrentTaskId: string | null = null;
let activeIframeRef: WeakRef<WindowLike> | WindowLike | null = null;
let activeIframeOrigin: string | null = null;
let activeRun: ActiveRunState | null = null;
let messageBridgeHandler: ((event: MessageEvent) => Promise<void>) | null =
  null;
let lastMcpEndpointsKey: string | null = null;
let mcpRefreshInFlight: Promise<void> | null = null;
let mcpRefreshQueued: { forceMcp: boolean } | null = null;
let persistedDataTimer: ReturnType<typeof setTimeout> | null = null;
let dataChangedTimer: ReturnType<typeof setTimeout> | null = null;
let cleanupHostErrorCapture: (() => void) | null = null;

function getActiveIframeSource(): WindowLike | null {
  if (!activeIframeRef) return null;
  const win =
    "deref" in activeIframeRef && typeof activeIframeRef.deref === "function"
      ? activeIframeRef.deref()
      : (activeIframeRef as WindowLike);
  if (!win || win.closed) {
    activeIframeRef = null;
    activeIframeOrigin = null;
    return null;
  }
  return win;
}

function setActiveIframeSource(
  source: MessageEventSource | null,
  origin?: string | null,
): void {
  const win = source as WindowLike | null;
  if (!win || win.closed) {
    activeIframeRef = null;
    activeIframeOrigin = null;
    return;
  }
  activeIframeRef = typeof WeakRef !== "undefined" ? new WeakRef(win) : win;
  activeIframeOrigin = origin || null;
}

function postToIframe(payload: HostToIframeMsg): void {
  const win = getActiveIframeSource();
  if (!win) return;
  const targetOrigin =
    activeIframeOrigin &&
    activeIframeOrigin !== "null" &&
    activeIframeOrigin !== "file://"
      ? activeIframeOrigin
      : "*";
  try {
    win.postMessage({ channel: BRIDGE_CHANNEL, ...payload }, targetOrigin);
  } catch {
    activeIframeRef = null;
    activeIframeOrigin = null;
  }
}

let hostAdapter: HostAdapter | null = null;
function getHostAdapter(): HostAdapter {
  if (!hostAdapter || hostAdapter.rawPluginApi !== PluginAPI) {
    hostAdapter = createSpHostAdapter(PluginAPI);
  }
  return hostAdapter;
}

function getMcpRefreshKey(config: PluginConfig): string {
  const endpointsKey = String(config.mcpEndpoints || "").trim();
  const tokenEntries = Object.entries(config.mcpAuthTokens || {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => {
      const val = String(v || "");
      return `${k}:${fingerprintSecret(val).fp ?? ""}`;
    })
    .join("|");
  return `${endpointsKey}#${tokenEntries}`;
}

async function refreshHostConfigAndMcp(
  forceMcp = false,
  rerunIfInFlight = false,
): Promise<void> {
  if (mcpRefreshInFlight) {
    if (forceMcp || rerunIfInFlight) {
      mcpRefreshQueued = {
        forceMcp: Boolean(mcpRefreshQueued?.forceMcp || forceMcp),
      };
    }
    return mcpRefreshInFlight;
  }
  const run = (async () => {
    let nextForce = forceMcp;
    while (true) {
      const host = getHostAdapter();
      hostConfig = await loadConfig(host);
      hostMemory = await loadMemory(host);
      if (hostConfig) {
        const nextMcpKey = getMcpRefreshKey(hostConfig);
        if (nextForce || nextMcpKey !== lastMcpEndpointsKey) {
          lastMcpEndpointsKey = nextMcpKey;
          await syncMcpServers(hostConfig, {
            force: nextForce,
            fetchImpl: host.http.fetch,
          });
        }
      }
      if (!mcpRefreshQueued) break;
      nextForce = mcpRefreshQueued.forceMcp;
      mcpRefreshQueued = null;
    }
  })();
  mcpRefreshInFlight = run;
  try {
    await run;
  } finally {
    if (mcpRefreshInFlight === run) {
      mcpRefreshInFlight = null;
      mcpRefreshQueued = null;
    }
  }
}

async function handleRunTurn(msg: RunTurnPayload): Promise<void> {
  if (!msg.convId) return;
  if (activeRun && activeRun.status === "running") {
    postToIframe({
      type: "error",
      convId: msg.convId,
      message: "Another AI turn is already running in the background.",
    });
    return;
  }

  if (mcpRefreshInFlight) {
    await mcpRefreshInFlight.catch(() => {});
  }

  const host = getHostAdapter();
  hostConfig = await loadConfig(host);
  const hostProvider = inferProvider(hostConfig);
  const needsKey = PROVIDERS[hostProvider]?.requiresApiKey !== false;
  if (!hostConfig?.model || (needsKey && !hostConfig.apiKey)) {
    logDiagnostic("warn", "host:runTurn", "Config required", {
      convId: msg.convId,
      provider: hostProvider,
      hasModel: Boolean(hostConfig?.model),
      keyInfo: fingerprintSecret(hostConfig?.apiKey),
    });
    postToIframe({ type: "config-required", convId: msg.convId });
    return;
  }

  const turnId = createDiagnosticTurnId();
  logDiagnostic("info", "host:runTurn", "Starting turn", {
    turnId,
    convId: msg.convId,
    provider: hostProvider,
    model: hostConfig.model || "",
    mode: msg.currentMode || "build",
    keyInfo: fingerprintSecret(hostConfig.apiKey),
  });

  const conversations = msg.conversations || (await loadConversations(host));
  if (!conversations) return;

  const tokenStats = restoreStats(msg.tokenStats);
  const abortController = new AbortController();

  activeRun = {
    kind: "chat",
    convId: msg.convId,
    status: "running",
    thinkingLabel: "Thinking...",
    streamingText: "",
    streamingReasoning: "",
    steps: [],
    allActions: [],
    turnActions: [],
    tokenStats,
    conversations,
    abortController,
  };

  const outcome: { status: "ok" | "aborted" | "error" } = { status: "ok" };
  try {
    await runAgentTurn({
      pluginAPI: PluginAPI,
      host,
      conversations,
      convId: msg.convId,
      outboundPrompt: msg.outboundPrompt || "",
      displayContent: msg.displayContent || null,
      attachments: Array.isArray(msg.attachments) ? msg.attachments : [],
      config: hostConfig,
      currentMode: msg.currentMode || "build",
      currentTaskId: hostCurrentTaskId,
      workingMemory: hostMemory,
      getWorkingMemory: () => hostMemory,
      tokenStats,
      abortController,
      onEvent: (ev) => {
        if (!activeRun) return;
        if (ev.type === "thinking") {
          activeRun.thinkingLabel = ev.label || "";
          activeRun.streamingText = "";
          activeRun.streamingReasoning = "";
          if (Array.isArray(ev.steps)) activeRun.steps = ev.steps;
        } else if (ev.type === "stream-delta") {
          activeRun.streamingText = ev.partialMarkdown || "";
          activeRun.streamingReasoning = ev.partialReasoning || "";
          if (Array.isArray(ev.steps)) activeRun.steps = ev.steps;
          activeRun.thinkingLabel = "";
        } else if (ev.type === "tool-round") {
          activeRun.turnActions = ev.turnActions || [];
          if (Array.isArray(ev.steps)) activeRun.steps = ev.steps;
          activeRun.tokenStats = ev.tokenStats || activeRun.tokenStats;
        } else if (ev.type === "assistant-final") {
          activeRun.allActions = ev.allActions || [];
          if (Array.isArray(ev.steps)) activeRun.steps = ev.steps;
          activeRun.streamingText = "";
          activeRun.streamingReasoning = "";
        } else if (ev.type === "memory-updated") {
          hostMemory = ev.workingMemory || "";
        } else if (ev.type === "aborted") {
          outcome.status = "aborted";
        } else if (ev.type === "error") {
          outcome.status = "error";
          logDiagnostic("debug", "host:runTurn", "Turn error relayed", {
            turnId,
            convId: msg.convId,
          });
        }
        postToIframe(ev as HostToIframeMsg);
      },
    });
  } finally {
    logDiagnostic("info", "host:runTurn", `Turn finished (${outcome.status})`, {
      turnId,
      convId: msg.convId,
      outcome: outcome.status,
    });
    const finishedConvId = activeRun?.convId;
    const hadIframe = Boolean(getActiveIframeSource());
    activeRun = null;
    if (!hadIframe && finishedConvId && outcome.status !== "aborted") {
      const snackMsg =
        outcome.status === "error"
          ? "Rity encountered an error"
          : "Rity finished your request";
      if (typeof PluginAPI.showSnack === "function") {
        try {
          PluginAPI.showSnack({
            msg: snackMsg,
            type: outcome.status === "error" ? "ERROR" : "INFO",
            ...(typeof PluginAPI.showIndexHtmlAsView === "function"
              ? {
                  action: {
                    label: "Open",
                    onClick: () => PluginAPI.showIndexHtmlAsView(),
                  },
                }
              : {}),
          });
        } catch {}
      }
      const api = PluginAPI as PluginAPI & {
        isWindowFocused?: () => Promise<boolean>;
      };
      if (
        typeof api.isWindowFocused === "function" &&
        typeof PluginAPI.notify === "function"
      ) {
        try {
          const focused = await Promise.resolve(api.isWindowFocused());
          if (focused === false) {
            await PluginAPI.notify({ title: "Rity", body: snackMsg });
          }
        } catch {}
      }
    }
  }
}

async function handleCompactTurn(msg: RunCompactPayload): Promise<void> {
  if (!msg.convId) return;
  if (activeRun && activeRun.status === "running") {
    postToIframe({
      type: "error",
      convId: msg.convId,
      message: "Please wait for the active turn to finish.",
    });
    return;
  }

  const host = getHostAdapter();
  hostConfig = await loadConfig(host);
  const compactProvider = inferProvider(hostConfig);
  const compactNeedsKey = PROVIDERS[compactProvider]?.requiresApiKey !== false;
  if (!hostConfig?.model || (compactNeedsKey && !hostConfig.apiKey)) {
    postToIframe({ type: "config-required", convId: msg.convId });
    return;
  }

  const conversations = msg.conversations || (await loadConversations(host));
  if (!conversations) return;

  const tokenStats = restoreStats(msg.tokenStats);
  const abortController = new AbortController();

  activeRun = {
    kind: "compact",
    convId: msg.convId,
    status: "running",
    thinkingLabel: "Compacting conversation...",
    streamingText: "",
    allActions: [],
    turnActions: msg.turnActions || [],
    tokenStats,
    conversations,
    abortController,
  };

  postToIframe({
    type: "thinking",
    convId: msg.convId,
    label: activeRun.thinkingLabel,
  });

  try {
    const res = await runCompactTurn({
      pluginAPI: PluginAPI,
      host,
      conversations,
      convId: msg.convId,
      extraInstruction: msg.extraInstruction || "",
      config: hostConfig,
      workingMemory: hostMemory,
      tokenStats,
      turnActions: msg.turnActions || [],
      abortController,
    });
    postToIframe({ type: "compact-complete", convId: msg.convId, ...res });
    if (!getActiveIframeSource() && typeof PluginAPI.showSnack === "function") {
      try {
        PluginAPI.showSnack({
          msg: "Rity finished compacting chat",
          type: "INFO",
          ...(typeof PluginAPI.showIndexHtmlAsView === "function"
            ? {
                action: {
                  label: "Open",
                  onClick: () => PluginAPI.showIndexHtmlAsView(),
                },
              }
            : {}),
        });
      } catch {}
    }
  } catch (e) {
    if (
      (e instanceof Error && e.name === "AbortError") ||
      abortController.signal.aborted
    ) {
      postToIframe({ type: "compact-aborted", convId: msg.convId });
    } else {
      const alreadyLogged = e instanceof Error && e.name === "HttpError";
      logDiagnostic(alreadyLogged ? "debug" : "error", "host:compact", e, {
        convId: msg.convId,
      });
      postToIframe({
        type: "error",
        convId: msg.convId,
        message: `Compact failed: ${e instanceof Error ? e.message : String(e)}`,
      });
    }
  } finally {
    activeRun = null;
  }
}

function setupMessageBridge(): void {
  if (typeof window === "undefined") return;
  if (messageBridgeHandler) return;
  messageBridgeHandler = async (event: MessageEvent) => {
    const isHandshake = Boolean(
      event?.data &&
      typeof event.data === "object" &&
      (event.data as { type?: unknown }).type === "handshake",
    );
    const activeWin = getActiveIframeSource();
    if (!isIframeBridgeMessage(event, isHandshake ? null : activeWin)) return;
    const data = event.data;
    if (event.source && event.source !== window) {
      setActiveIframeSource(event.source, event.origin);
    }

    switch (data.type) {
      case "handshake": {
        logDiagnostic("debug", "host:bridge", "Handshake received", {
          hasActiveRun: Boolean(activeRun),
        });
        postToIframe({
          type: "host-state",
          mcpSummary: getMcpStatusSummary(),
          workingMemory: hostMemory,
          currentTaskId: hostCurrentTaskId,
          contextSnapshot: null,
          hostLogs: getDiagnosticLogs(),
          hostErrors: getDiagnosticErrors(),
          activeRun: activeRun
            ? {
                kind: activeRun.kind,
                convId: activeRun.convId,
                status: activeRun.status,
                thinkingLabel: activeRun.thinkingLabel,
                streamingText: activeRun.streamingText,
                streamingReasoning: activeRun.streamingReasoning || "",
                steps: activeRun.steps || [],
                allActions: activeRun.allActions,
                turnActions: activeRun.turnActions,
                tokenStats: activeRun.tokenStats,
                messages:
                  activeRun.conversations?.list?.find(
                    (c) => c.id === activeRun?.convId,
                  )?.messages || [],
              }
            : null,
        });
        refreshHostConfigAndMcp(false)
          .then(async () => {
            postToIframe({
              type: "mcp-summary",
              mcpSummary: getMcpStatusSummary(),
            });
            const snap = await buildContextSnapshot(getHostAdapter(), {
              currentTaskId: hostCurrentTaskId,
            });
            postToIframe({ type: "context", snapshot: snap });
          })
          .catch(() => {});
        break;
      }

      case "iframe-unload":
        activeIframeRef = null;
        activeIframeOrigin = null;
        break;

      case "sync-mcp":
        await refreshHostConfigAndMcp(Boolean(data.force), true);
        postToIframe({
          type: "mcp-summary",
          mcpSummary: getMcpStatusSummary(),
        });
        break;

      case "refresh-memory":
        hostMemory =
          typeof data.workingMemory === "string"
            ? data.workingMemory
            : await loadMemory(getHostAdapter());
        break;

      case "run-turn":
        await handleRunTurn(data);
        break;

      case "run-compact":
        await handleCompactTurn(data);
        break;

      case "stop-run":
        if (activeRun?.abortController) {
          activeRun.abortController.abort();
        }
        break;

      case "clear-logs":
        clearDiagnosticErrors();
        break;

      case "secret-request": {
        const { requestId, op, key, value } = data;
        try {
          if (op === "get") {
            if (typeof PluginAPI.getSecret !== "function") {
              logDiagnostic(
                "warn",
                "bridge:secret",
                "Host getSecret unavailable",
                {
                  op,
                  key,
                },
              );
              postToIframe({
                type: "secret-response",
                requestId,
                ok: false,
                error: "Host getSecret unavailable",
              });
              break;
            }
            const res = await PluginAPI.getSecret(key);
            postToIframe({
              type: "secret-response",
              requestId,
              ok: true,
              value: res ?? null,
            });
          } else if (op === "set") {
            if (typeof PluginAPI.setSecret !== "function") {
              logDiagnostic(
                "warn",
                "bridge:secret",
                "Host setSecret unavailable",
                {
                  op,
                  key,
                },
              );
              postToIframe({
                type: "secret-response",
                requestId,
                ok: false,
                error: "Host setSecret unavailable",
              });
              break;
            }
            await PluginAPI.setSecret(key, value ?? "");
            logDiagnostic("debug", "bridge:secret", "secret:set ok", {
              op,
              key,
              keyInfo: fingerprintSecret(value),
            });
            postToIframe({ type: "secret-response", requestId, ok: true });
          } else {
            if (typeof PluginAPI.deleteSecret === "function") {
              await PluginAPI.deleteSecret(key);
            } else if (typeof PluginAPI.setSecret === "function") {
              await PluginAPI.setSecret(key, "");
            } else {
              logDiagnostic(
                "warn",
                "bridge:secret",
                "Host deleteSecret unavailable",
                { op, key },
              );
              postToIframe({
                type: "secret-response",
                requestId,
                ok: false,
                error: "Host deleteSecret unavailable",
              });
              break;
            }
            logDiagnostic("debug", "bridge:secret", "secret:delete ok", {
              op,
              key,
            });
            postToIframe({ type: "secret-response", requestId, ok: true });
          }
        } catch (err) {
          recordDiagnosticError("bridge:secret", err, { op, key });
          postToIframe({
            type: "secret-response",
            requestId,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        break;
      }
    }
  };
  window.addEventListener("message", messageBridgeHandler);
}

export function registerHostFeatures(): void {
  if (typeof PluginAPI === "undefined") return;

  setDiagnosticOrigin("host");
  setDiagnosticLogSink((entry) => {
    postToIframe({ type: "host-log", entry });
  });
  cleanupHostErrorCapture = installGlobalErrorCapture("host");
  logDiagnostic("info", "host:register", "Host features registered", {
    hasGetSecret: typeof PluginAPI.getSecret === "function",
    hasSetSecret: typeof PluginAPI.setSecret === "function",
    hasDeleteSecret: typeof PluginAPI.deleteSecret === "function",
    hasListSyncedDataKeys: typeof PluginAPI.listSyncedDataKeys === "function",
  });

  setMemoryAccessor({
    get: async () => hostMemory,
    set: async (val) => {
      hostMemory = val || "";
      await saveMemory(getHostAdapter(), hostMemory);
      postToIframe({ type: "memory-updated", workingMemory: hostMemory });
    },
  });

  if (typeof PluginAPI.registerTaskContextMenuEntry === "function") {
    PluginAPI.registerTaskContextMenuEntry({
      id: "ai-breakdown",
      label: "Rity: Break down into subtasks",
      icon: "auto_awesome",
      showFor: ["TASK"],
      onClick: async ({ taskId }) => {
        try {
          await queuePendingAction(getHostAdapter(), {
            taskId,
            prompt:
              "Break down this task into 3 to 5 concrete, actionable subtasks with estimated durations.",
          });
          if (typeof PluginAPI.showIndexHtmlAsView === "function") {
            PluginAPI.showIndexHtmlAsView();
          }
        } catch (e) {
          console.error("[Rity] Failed to queue breakdown:", e);
        }
      },
    });

    PluginAPI.registerTaskContextMenuEntry({
      id: "ai-triage-plan",
      label: "Rity: Analyze & propose plan",
      icon: "psychology",
      onClick: async ({ taskId }) => {
        try {
          await queuePendingAction(getHostAdapter(), {
            taskId,
            mode: "plan",
            prompt:
              "Inspect this task and propose a clear execution plan, time estimate, and schedule.",
          });
          if (typeof PluginAPI.showIndexHtmlAsView === "function") {
            PluginAPI.showIndexHtmlAsView();
          }
        } catch (e) {
          console.error("[Rity] Failed to queue plan:", e);
        }
      },
    });
  }

  if (typeof PluginAPI.registerWorkContextHeaderButton === "function") {
    PluginAPI.registerWorkContextHeaderButton({
      label: "AI Triage",
      icon: "auto_awesome",
      showFor: ["PROJECT", "TAG", "TODAY"],
      onClick: async (ctx) => {
        try {
          const scopeLabel =
            ctx?.type === "TODAY"
              ? "Today's list"
              : ctx?.title
                ? `${ctx.type === "TAG" ? "tag" : "project"} "${ctx.title}"`
                : "the current view";
          await queuePendingAction(getHostAdapter(), {
            mode: "plan",
            prompt: `Triage ${scopeLabel}: highlight overdue or blocked tasks, suggest priorities, and propose a realistic schedule.`,
          });
          if (typeof PluginAPI.showIndexHtmlAsView === "function") {
            PluginAPI.showIndexHtmlAsView();
          }
        } catch (e) {
          console.error("[Rity] Failed to queue work context triage:", e);
        }
      },
    });
  }

  if (typeof PluginAPI.registerShortcut === "function") {
    PluginAPI.registerShortcut({
      id: "open-rity",
      label: "Open Rity",
      onExec: () => {
        if (typeof PluginAPI.showIndexHtmlAsView === "function") {
          PluginAPI.showIndexHtmlAsView();
        }
      },
    });
  }

  if (typeof PluginAPI.registerHook === "function") {
    const hooks = (PluginAPI.Hooks || {}) as Record<string, string>;
    const regHook = PluginAPI.registerHook.bind(PluginAPI) as (
      hook: string,
      cb: (payload?: unknown) => void,
    ) => void;
    regHook(hooks.DATA_CHANGED || "dataChanged", () => {
      if (dataChangedTimer) clearTimeout(dataChangedTimer);
      dataChangedTimer = setTimeout(() => {
        dataChangedTimer = null;
        postToIframe({ type: "host-data-changed" });
      }, 500);
    });
    regHook(hooks.DAY_CHANGE || "dayChange", () => {
      refreshDayContext(PluginAPI).catch(() => {});
      postToIframe({ type: "host-day-change" });
    });
    regHook(hooks.WORK_CONTEXT_CHANGE || "workContextChange", () => {
      postToIframe({ type: "host-work-context-change" });
    });
    regHook(
      hooks.CURRENT_TASK_CHANGE || "currentTaskChange",
      (rawPayload = {}) => {
        const payload = rawPayload as {
          current?: { id?: string };
          taskId?: string;
        } | null;
        hostCurrentTaskId = payload?.current?.id || payload?.taskId || null;
        setActiveTaskId(hostCurrentTaskId);
        postToIframe({
          type: "host-current-task-change",
          taskId: hostCurrentTaskId,
        });
      },
    );
    regHook(hooks.PERSISTED_DATA_CHANGED || "persistedDataChanged", () => {
      if (persistedDataTimer) clearTimeout(persistedDataTimer);
      persistedDataTimer = setTimeout(async () => {
        persistedDataTimer = null;
        logDiagnostic("debug", "host:sync", "persistedDataChanged");
        try {
          await refreshHostConfigAndMcp(false, true);
        } catch {}
        postToIframe({ type: "host-persisted-data-changed" });
      }, 500);
    });
  }

  if (typeof PluginAPI.onUnload === "function") {
    PluginAPI.onUnload(() => {
      if (persistedDataTimer) {
        clearTimeout(persistedDataTimer);
        persistedDataTimer = null;
      }
      if (dataChangedTimer) {
        clearTimeout(dataChangedTimer);
        dataChangedTimer = null;
      }
      if (typeof window !== "undefined" && messageBridgeHandler) {
        window.removeEventListener("message", messageBridgeHandler);
        messageBridgeHandler = null;
      }
      if (activeRun?.abortController) {
        activeRun.abortController.abort();
      }
      activeRun = null;
      activeIframeRef = null;
      activeIframeOrigin = null;
      mcpRefreshQueued = null;
      hostAdapter = null;
      setDiagnosticLogSink(null);
      if (cleanupHostErrorCapture) {
        cleanupHostErrorCapture();
        cleanupHostErrorCapture = null;
      }
      disconnectAllMcpServers();
    });
  }

  setupMessageBridge();
  refreshHostConfigAndMcp(false).catch(() => {});
}

if (typeof PluginAPI !== "undefined") {
  const api = PluginAPI as SpExtendedPluginAPI;
  if (typeof api.onReady === "function") {
    api.onReady(() => registerHostFeatures());
  } else {
    registerHostFeatures();
  }
}
