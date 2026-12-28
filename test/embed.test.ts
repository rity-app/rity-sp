// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { CONFIG_SYNC_KEY } from "../src/config.ts";
import { type HostAdapter, mountRity, VERSION } from "../src/embed.ts";
import { getActiveHost } from "../src/host-adapter.ts";
import {
  getMcpInvoke,
  getMcpStdioSession,
  invokeMcpStdio,
  type McpStdioSessionBridge,
} from "../src/mcp.ts";
import { ui } from "../src/state.svelte.ts";

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function createMockHost(): HostAdapter {
  const store = new Map<string, string>();
  return {
    storage: {
      get: vi.fn(async (key?: string) => store.get(key ?? "default") ?? null),
      set: vi.fn(async (value: string, key?: string) => {
        store.set(key ?? "default", value);
      }),
      listKeys: vi.fn(async (prefix = "") =>
        [...store.keys()].filter((k) => k.startsWith(prefix)),
      ),
    },
    secrets: {
      get: vi.fn(async () => null),
      set: vi.fn(async () => {}),
      delete: vi.fn(async () => {}),
    },
    http: {
      fetch: vi.fn(),
    },
    ui: {
      showSnack: vi.fn(),
      notify: vi.fn(async () => {}),
      confirm: vi.fn(async () => true),
    },
    workspace: {
      getTasks: vi.fn(async () => []),
      getSelectedTask: vi.fn(async () => null),
      getActiveWorkContext: vi.fn(async () => null),
      getDayContext: vi.fn(async () => null),
      getAllProjects: vi.fn(async () => []),
      getAllTags: vi.fn(async () => []),
      addTask: vi.fn(async () => "t1"),
      updateTask: vi.fn(async () => {}),
      deleteTask: vi.fn(async () => {}),
    },
  };
}

describe("@rity/embed mountRity", () => {
  beforeEach(() => {
    delete document.documentElement.dataset.theme;
    ui.configWarning = false;
    ui.messages = [];
    ui.isProcessing = false;
    ui.streamingRun = null;
  });

  it("mounts and unmounts cleanly without touching documentElement theme", async () => {
    expect("PluginAPI" in globalThis).toBe(false);
    expect(typeof VERSION).toBe("string");

    document.documentElement.dataset.theme = "light";
    const container = document.createElement("div");
    document.body.appendChild(container);
    const mockHost = createMockHost();

    const handle = mountRity(container, { host: mockHost, theme: "dark" });
    expect(getActiveHost()).toBe(mockHost);
    expect(container.dataset.theme).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(container.querySelector(".app-shell")).not.toBeNull();

    handle.setTheme("light");
    expect(container.dataset.theme).toBe("light");
    expect(document.documentElement.dataset.theme).toBe("light");

    await flushMicrotasks();
    expect(mockHost.workspace.getDayContext).toHaveBeenCalled();
    expect(ui.configWarning).toBe(true);

    handle.unmount();
    await flushMicrotasks();
    expect(getActiveHost()).toBeNull();
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(container.querySelector(".app-shell")).toBeNull();
    container.remove();
  });

  it("leaves documentElement data-theme unset when previously unset", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const handle = mountRity(container, {
      host: createMockHost(),
      theme: "dark",
    });
    expect(container.dataset.theme).toBe("dark");
    expect(document.documentElement.dataset.theme).toBeUndefined();
    handle.unmount();
    expect(document.documentElement.dataset.theme).toBeUndefined();
    container.remove();
  });

  it("does not auto-bootstrap on import even when #app exists", async () => {
    const appDiv = document.createElement("div");
    appDiv.id = "app";
    document.body.appendChild(appDiv);
    vi.resetModules();
    await import("../src/embed.ts");
    await flushMicrotasks();
    expect(appDiv.querySelector(".app-shell")).toBeNull();
    appDiv.remove();
  });

  it("wires options.mcpInvoke into invokeMcpStdio and clears on idle unmount", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const mockInvoke = vi.fn(async () => ({ ok: true, stdout: "pong" }));

    const unconfigured = await invokeMcpStdio({
      command: "echo",
      payload: "ping",
    });
    expect(unconfigured.ok).toBe(false);

    const handle = mountRity(container, {
      host: createMockHost(),
      mcpInvoke: mockInvoke,
    });
    expect(getMcpInvoke()).toBe(mockInvoke);

    const res = await invokeMcpStdio({
      command: "echo",
      args: ["hi"],
      payload: "ping",
    });
    expect(res).toEqual({ ok: true, stdout: "pong" });
    expect(mockInvoke).toHaveBeenCalledWith({
      command: "echo",
      args: ["hi"],
      payload: "ping",
    });

    handle.unmount();
    expect(getMcpInvoke()).toBeNull();
    container.remove();
  });

  it("preserves active turn state, host, and mcpInvoke across unmount and remount", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const mockHost = createMockHost();
    const mockInvoke = vi.fn(async () => ({ ok: true, stdout: "ok" }));

    const mockSession: McpStdioSessionBridge = {
      request: vi.fn(async () => ({ ok: true, result: { tools: [] } })),
      close: vi.fn(async () => ({ ok: true, closed: true })),
      list: vi.fn(async () => []),
    };
    const first = mountRity(container, {
      host: mockHost,
      mcpInvoke: mockInvoke,
      mcpStdioSession: mockSession,
      theme: "dark",
    });
    await flushMicrotasks();

    const liveMsg = { role: "user" as const, content: "In-flight prompt" };
    const liveStream = {
      partialMarkdown: "Streaming reply...",
      partialReasoning: "",
      thinkingMs: 0,
      isThinkingActive: false,
      steps: [],
      liveStatus: "Generating",
    };
    ui.isProcessing = true;
    ui.messages = [liveMsg];
    ui.streamingRun = liveStream;

    first.unmount();
    expect(getActiveHost()).toBe(mockHost);
    expect(getMcpInvoke()).toBe(mockInvoke);
    expect(getMcpStdioSession()).toBe(mockSession);
    expect(ui.isProcessing).toBe(true);
    expect(ui.streamingRun).toEqual(liveStream);

    const second = mountRity(container, {
      host: mockHost,
      mcpInvoke: mockInvoke,
      mcpStdioSession: mockSession,
      theme: "dark",
    });
    await flushMicrotasks();

    expect(ui.messages).toEqual([liveMsg]);
    expect(ui.streamingRun).toEqual(liveStream);

    ui.isProcessing = false;
    ui.streamingRun = null;
    second.unmount();
    expect(getActiveHost()).toBeNull();
    expect(getMcpInvoke()).toBeNull();
    expect(getMcpStdioSession()).toBeNull();
    container.remove();
  });

  it("handles rejected storage hydration without unhandled rejection", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const mockHost = createMockHost();
    mockHost.storage.get = vi.fn(async () => {
      throw new Error("storage offline");
    });

    const handle = mountRity(container, { host: mockHost });
    await flushMicrotasks();
    handle.unmount();
    container.remove();
  });

  it("skips post-unmount hydration work when disposed before storage resolves", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    let resolveGet!: (v: string | null) => void;
    const mockHost = createMockHost();
    mockHost.storage.get = vi.fn(
      () =>
        new Promise<string | null>((resolve) => {
          resolveGet = resolve;
        }),
    );

    const handle = mountRity(container, { host: mockHost });
    handle.unmount();
    resolveGet(null);
    await flushMicrotasks();
    expect(mockHost.workspace.getDayContext).not.toHaveBeenCalled();
    expect(mockHost.workspace.getTasks).not.toHaveBeenCalled();
    container.remove();
  });

  it("clears host and mcpInvoke once an in-flight turn completes after unmount", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    let resolveFetch!: (res: Response) => void;
    const mockHost = createMockHost();
    await mockHost.storage.set(
      JSON.stringify({
        provider: "custom",
        baseUrl: "http://127.0.0.1:11434/v1",
        model: "test-model",
        apiKey: "",
      }),
      CONFIG_SYNC_KEY,
    );
    mockHost.http.fetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    const mockInvoke = vi.fn(async () => ({ ok: true, stdout: "ok" }));
    const mockSession: McpStdioSessionBridge = {
      request: vi.fn(async () => ({ ok: true, result: { tools: [] } })),
      close: vi.fn(async () => ({ ok: true, closed: true })),
      list: vi.fn(async () => []),
    };

    const handle = mountRity(container, {
      host: mockHost,
      mcpInvoke: mockInvoke,
      mcpStdioSession: mockSession,
      theme: "dark",
    });
    await flushMicrotasks();

    ui.composerDraft = "Say hi";
    const sendBtn = container.querySelector<HTMLButtonElement>("#send");
    expect(sendBtn).not.toBeNull();
    sendBtn?.click();
    await flushMicrotasks();

    expect(ui.isProcessing).toBe(true);
    expect(mockHost.http.fetch).toHaveBeenCalled();

    handle.unmount();
    expect(getActiveHost()).toBe(mockHost);
    expect(getMcpInvoke()).toBe(mockInvoke);
    expect(getMcpStdioSession()).toBe(mockSession);

    resolveFetch(
      new Response(
        JSON.stringify({
          choices: [
            {
              message: { role: "assistant", content: "Hello!" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      ),
    );
    await flushMicrotasks();
    await flushMicrotasks();

    expect(ui.isProcessing).toBe(false);
    expect(getActiveHost()).toBeNull();
    expect(getMcpInvoke()).toBeNull();
    expect(getMcpStdioSession()).toBeNull();
    container.remove();
  });

  it("subscribes to host.events and unsubscribes cleanly on unmount", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const listeners: Array<
      (ev: {
        type:
          | "data-changed"
          | "day-change"
          | "work-context-change"
          | "current-task-change";
        taskId?: string | null;
      }) => void
    > = [];
    const unsubscribe = vi.fn();
    const mockHost = createMockHost();
    mockHost.events = {
      subscribe: vi.fn((cb) => {
        listeners.push(cb);
        return unsubscribe;
      }),
    };

    const handle = mountRity(container, { host: mockHost });
    await flushMicrotasks();
    expect(mockHost.events.subscribe).toHaveBeenCalledTimes(1);
    expect(listeners).toHaveLength(1);

    const dayCallsBefore = vi.mocked(mockHost.workspace.getDayContext).mock
      .calls.length;
    listeners[0]?.({ type: "current-task-change", taskId: "task-42" });
    await flushMicrotasks();
    expect(ui.currentTaskId).toBe("task-42");

    listeners[0]?.({ type: "day-change" });
    await flushMicrotasks();
    expect(
      vi.mocked(mockHost.workspace.getDayContext).mock.calls.length,
    ).toBeGreaterThan(dayCallsBefore);

    handle.unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    ui.currentTaskId = null;
    container.remove();
  });
});
