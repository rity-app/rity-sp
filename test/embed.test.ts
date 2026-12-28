// @vitest-environment jsdom
import { describe, expect, it, vi } from "vite-plus/test";
import { type HostAdapter, mountRity, VERSION } from "../src/embed.ts";
import { getActiveHost } from "../src/host-adapter.ts";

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
  it("mounts and unmounts cleanly with no global PluginAPI", async () => {
    expect("PluginAPI" in globalThis).toBe(false);
    expect(typeof VERSION).toBe("string");

    const container = document.createElement("div");
    document.body.appendChild(container);
    const mockHost = createMockHost();

    const handle = mountRity(container, { host: mockHost, theme: "dark" });
    expect(getActiveHost()).toBe(mockHost);
    expect(container.dataset.theme).toBe("dark");
    expect(container.querySelector(".app-shell")).not.toBeNull();

    handle.setTheme("light");
    expect(container.dataset.theme).toBe("light");

    handle.unmount();
    await Promise.resolve();
    expect(getActiveHost()).toBeNull();
    expect(container.querySelector(".app-shell")).toBeNull();
    container.remove();
  });
});
