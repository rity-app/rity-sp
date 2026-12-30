// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/svelte";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import App from "../src/components/App.svelte";
import ChatFeed from "../src/components/ChatFeed.svelte";
import Composer from "../src/components/Composer.svelte";
import Inspector from "../src/components/Inspector.svelte";
import PlanDiffCard from "../src/components/PlanDiffCard.svelte";
import SettingsModal from "../src/components/SettingsModal.svelte";
import TurnTimeline from "../src/components/TurnTimeline.svelte";
import { preserveInMemoryAttachments } from "../src/conversations.ts";
import {
  type AppControllerActions,
  type ChatFeedActions,
  openSettingsModal,
  ui,
} from "../src/state.svelte.ts";

afterEach(() => {
  ui.settingsOpen = false;
  ui.memoryModalOpen = false;
  ui.lightboxImage = null;
  ui.inspectorOpen = false;
  ui.streamingRun = null;
  ui.thinkingLabel = null;
  ui.messages = [];
  ui.isProcessing = false;
  ui.scrollToBottomSeq = 0;
  cleanup();
});

function makeFeedActions(
  overrides: Partial<ChatFeedActions> = {},
): ChatFeedActions {
  return {
    onSendQuickPrompt: () => {},
    onCopyMessage: () => {},
    onEditMessage: () => {},
    onEditAndRerun: () => {},
    onRerunMessage: () => {},
    onDeleteMessage: () => {},
    onDeleteBelow: () => {},
    onRevertStep: async () => true,
    onUndoSuccess: () => {},
    proposalHandlers: {
      onExecuteAction: async () => ({ ok: true }),
      onRevertBatch: async () => true,
      onProposalChange: () => {},
    },
    ...overrides,
  };
}

function makeAppActions(): AppControllerActions {
  return {
    ...makeFeedActions(),
    onNewConversation: () => {},
    onSwitchConversation: () => {},
    onCloseConversation: () => {},
    onRenameConversation: () => {},
    onSend: () => {},
    onStop: () => {},
    onToggleMode: () => {},
    onRefreshContext: () => {},
    onCompact: () => {},
    onSaveMemory: () => {},
    onImportConversations: async () => ({
      added: 0,
      evictedIds: [],
    }),
  };
}

describe("Svelte 5 UI DOM tests", () => {
  test("ChatFeed renders Welcome skill cards and triggers onSendQuickPrompt when clicked", async () => {
    ui.messages = [];
    ui.streamingRun = null;
    ui.thinkingLabel = null;
    ui.configWarning = false;
    ui.config = null;

    let sent: string | null = null;
    const { container } = render(ChatFeed, {
      props: {
        actions: makeFeedActions({
          onSendQuickPrompt: (cmd) => {
            sent = cmd;
          },
        }),
      },
    });

    const cards =
      container.querySelectorAll<HTMLButtonElement>(".welcome-card");
    expect(cards.length).toBeGreaterThanOrEqual(4);
    const firstCard = cards[0];
    if (firstCard) await fireEvent.click(firstCard);
    expect(sent).toBe("/today");
  });

  test("ChatFeed renders sanitized markdown and Undo Turn reverts multiple tool steps in reverse order", async () => {
    const deletedIds: string[] = [];
    let undoCallbackArg: string | null = null;
    ui.currentMode = "build";
    ui.config = { showThoughts: true, showToolCalls: true };
    ui.messages = [
      {
        role: "assistant",
        content: "Created **2 tasks**.<script>window.__xss=1</script>",
        steps: [
          {
            type: "tool",
            name: "create_task",
            summary: "First",
            ok: true,
            undo: { type: "delete_created_task", taskId: "task-1" },
          },
          {
            type: "tool",
            name: "create_task",
            summary: "Second",
            ok: true,
            undo: { type: "delete_created_task", taskId: "task-2" },
          },
        ],
      },
    ];

    const { container } = render(ChatFeed, {
      props: {
        actions: makeFeedActions({
          onRevertStep: async (payload) => {
            if (payload.type === "delete_created_task") {
              deletedIds.push(payload.taskId);
              return true;
            }
            return false;
          },
          onUndoSuccess: (name) => {
            undoCallbackArg = name;
          },
        }),
      },
    });

    const bubble = container.querySelector(".msg-bubble");
    expect(bubble).toBeTruthy();
    expect(bubble?.innerHTML.includes("<strong>2 tasks</strong>")).toBe(true);
    expect(bubble?.innerHTML.includes("<script")).toBe(false);

    const undoTurnBtn =
      container.querySelector<HTMLButtonElement>(".turn-undo-all-btn");
    expect(undoTurnBtn).toBeTruthy();
    expect(undoTurnBtn?.textContent?.trim()).toBe("Undo Turn (2)");

    if (undoTurnBtn) await fireEvent.click(undoTurnBtn);
    await waitFor(() =>
      expect(undoTurnBtn?.textContent?.trim()).toBe("Turn Reverted"),
    );

    expect(deletedIds).toEqual(["task-2", "task-1"]);
    expect(undoCallbackArg).toBe("turn");
  });

  test("SettingsModal Skills tab supports creating, deleting, and resetting skills to defaults", async () => {
    ui.config = { provider: "openrouter", model: "openai/gpt-5" };
    openSettingsModal("skills");

    render(SettingsModal, {
      props: {
        onImportConversations: async () => ({ added: 0, evictedIds: [] }),
      },
    });

    await waitFor(() =>
      expect(
        document.querySelectorAll(".skill-card-row").length,
      ).toBeGreaterThanOrEqual(5),
    );
    const initialCount = document.querySelectorAll(".skill-card-row").length;

    const newBtn = document.querySelector<HTMLButtonElement>("#cfg-new-skill");
    expect(newBtn).toBeTruthy();
    if (newBtn) await fireEvent.click(newBtn);

    const cmdInput = document.querySelector<HTMLInputElement>("#cfg-skill-cmd");
    const promptInput =
      document.querySelector<HTMLTextAreaElement>("#cfg-skill-prompt");
    expect(cmdInput && promptInput).toBeTruthy();
    if (cmdInput) {
      await fireEvent.input(cmdInput, { target: { value: "/deepwork" } });
    }
    if (promptInput) {
      await fireEvent.input(promptInput, {
        target: { value: "Block 90 minutes of deep work." },
      });
    }

    const applyBtn =
      document.querySelector<HTMLButtonElement>("#cfg-skill-apply");
    expect(applyBtn).toBeTruthy();
    if (applyBtn) await fireEvent.click(applyBtn);

    await waitFor(() =>
      expect(document.querySelectorAll(".skill-card-row").length).toBe(
        initialCount + 1,
      ),
    );

    const resetBtn =
      document.querySelector<HTMLButtonElement>("#cfg-reset-skills");
    expect(resetBtn).toBeTruthy();
    if (resetBtn) await fireEvent.click(resetBtn);

    await waitFor(() =>
      expect(document.querySelectorAll(".skill-card-row").length).toBe(
        initialCount,
      ),
    );
  });

  test("Composer uses .send-btn.stop, Ctrl+Enter tooltip, and global Ctrl+B / Shift+Tab shortcuts", async () => {
    ui.isProcessing = false;
    ui.inspectorOpen = false;
    ui.settingsOpen = false;

    let toggled = 0;
    const { container } = render(Composer, {
      props: {
        onSend: () => {},
        onStop: () => {},
        onToggleMode: () => {
          toggled++;
        },
      },
    });

    const sendBtn = container.querySelector<HTMLButtonElement>("#send");
    expect(sendBtn).toBeTruthy();
    expect(sendBtn?.title).toBe("Run (Enter · Shift+Enter for newline)");
    expect(sendBtn?.classList.contains("stop")).toBe(false);

    ui.config = { ...ui.config, sendWithEnter: false };
    await waitFor(() => expect(sendBtn?.title).toBe("Run (Ctrl+Enter)"));
    ui.config = { ...ui.config, sendWithEnter: true };

    ui.isProcessing = true;
    await waitFor(() => expect(sendBtn?.classList.contains("stop")).toBe(true));
    ui.isProcessing = false;

    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "b", ctrlKey: true, bubbles: true }),
    );
    expect(ui.inspectorOpen).toBe(true);

    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey: true,
        bubbles: true,
      }),
    );
    expect(toggled).toBe(1);
  });

  test("ChatFeed renders message menu, resets PlanDiffCard when proposal id changes, and renders live thinking block", async () => {
    ui.currentMode = "plan";
    ui.config = { showThoughts: true, showToolCalls: true };
    ui.streamingRun = null;
    ui.thinkingLabel = null;
    ui.messages = [
      {
        role: "user",
        content: "Plan my morning",
        timestamp: 1000,
      },
      {
        role: "assistant",
        content: "Here is plan A",
        timestamp: 2000,
        meta: {
          model: "openai/gpt-5",
          promptTokens: 100,
          completionTokens: 50,
          reasoningTokens: 0,
          cachedTokens: 0,
          cost: null,
          thinkingMs: 0,
        },
        proposal: {
          id: "prop_A",
          summary: "Plan A",
          status: "pending",
          actions: [
            {
              id: "a1",
              label: "Task A1",
              tool: "create_task",
              args: { title: "A1" },
              checked: true,
            },
          ],
        },
      },
    ];

    const { container } = render(ChatFeed, {
      props: { actions: makeFeedActions() },
    });

    // Verify footer class alignment
    expect(container.querySelector(".msg-footer .msg-usage")).toBeTruthy();

    // Verify message menu triggers exist for each message
    const menuBtns =
      container.querySelectorAll<HTMLButtonElement>(".msg-menu-btn");
    expect(menuBtns.length).toBe(2);

    // Uncheck Plan A checkbox, then swap to Plan B at the same index -> should reset to checked
    const cbA = container.querySelector<HTMLInputElement>(
      '.plan-diff-card input[type="checkbox"]',
    );
    expect(cbA).toBeTruthy();
    if (cbA) await fireEvent.click(cbA);
    expect(cbA?.checked).toBe(false);

    ui.messages = [
      { role: "user", content: "Plan afternoon", timestamp: 3000 },
      {
        role: "assistant",
        content: "Here is plan B",
        timestamp: 4000,
        proposal: {
          id: "prop_B",
          summary: "Plan B",
          status: "pending",
          actions: [
            {
              id: "b1",
              label: "Task B1",
              tool: "create_task",
              args: { title: "B1" },
              checked: true,
            },
          ],
        },
      },
    ];

    await waitFor(() => {
      const cbB = container.querySelector<HTMLInputElement>(
        '.plan-diff-card input[type="checkbox"]',
      );
      expect(cbB?.checked).toBe(true);
    });

    // Live thinking block uses .is-thinking + .thinking-sparkle
    ui.streamingRun = {
      partialMarkdown: "",
      partialReasoning: "Checking schedule...",
      thinkingMs: 1200,
      isThinkingActive: true,
      steps: [],
      liveStatus: "",
    };
    await waitFor(() =>
      expect(
        container.querySelector(
          ".thinking-block.is-thinking .thinking-sparkle",
        ),
      ).toBeTruthy(),
    );
  });

  test("SettingsModal renders modal shell, OpenRouter routing controls, and Export/Debug buttons", async () => {
    ui.config = {
      provider: "openrouter",
      model: "openai/gpt-5",
      orWebSearch: true,
    };
    openSettingsModal("model");

    render(SettingsModal, {
      props: {
        onImportConversations: async () => ({ added: 0, evictedIds: [] }),
      },
    });

    await waitFor(() =>
      expect(
        document.querySelector(".settings-panel.settings-modal-shell"),
      ).toBeTruthy(),
    );
    expect(document.querySelector(".settings-modal-header")).toBeTruthy();
    expect(document.querySelector(".settings-modal-body")).toBeTruthy();
    expect(document.querySelector(".settings-modal-footer")).toBeTruthy();
    expect(document.querySelector("#cfg-orOrderProviders")).toBeTruthy();
    expect(document.querySelector("#cfg-orRequireParams")).toBeTruthy();
    expect(document.querySelector("#cfg-orAllowFallbacks")).toBeTruthy();
    expect(document.querySelector("#cfg-orWebEngine")).toBeTruthy();

    // Switch to export tab and verify minimal Export/Import, Download & debug-log-textarea
    const exportTab = document.querySelector<HTMLButtonElement>(
      '[data-settings-tab="export"]',
    );
    expect(exportTab).toBeTruthy();
    if (exportTab) await fireEvent.click(exportTab);

    await waitFor(() =>
      expect(document.querySelector("#cfg-export-sessions")).toBeTruthy(),
    );
    expect(document.querySelector("#cfg-import-sessions")).toBeTruthy();
    expect(document.querySelector("#cfg-export-copy-md")).toBeNull();
    expect(document.querySelector("#cfg-debug-download")).toBeTruthy();
    expect(
      document.querySelector("textarea#debug-log-content.debug-log-textarea"),
    ).toBeTruthy();
  });

  test("preserveInMemoryAttachments retains binary payloads when synced storage returns ephemeral stubs", () => {
    const prev = [
      {
        role: "user" as const,
        content: "Check this PDF",
        attachments: [
          {
            id: "att_1",
            name: "syllabus.pdf",
            mimeType: "application/pdf",
            size: 4096,
            kind: "pdf" as const,
            estimatedTokens: 800,
            base64: "JVBERi0xLjQK",
          },
        ],
      },
    ];
    const synced = [
      {
        role: "user" as const,
        content: "Check this PDF",
        attachments: [
          {
            id: "att_1",
            name: "syllabus.pdf",
            mimeType: "application/pdf",
            size: 4096,
            kind: "pdf" as const,
            estimatedTokens: 800,
            ephemeral: true,
          },
        ],
      },
    ];
    const merged = preserveInMemoryAttachments(prev, synced);
    const att = merged[0]?.attachments?.[0];
    expect(att).toBeTruthy();
    expect(att?.base64).toBe("JVBERi0xLjQK");
    expect(att?.ephemeral).toBeUndefined();
  });

  test("SettingsModal preserves typed API key, provider switch, and MCP token Show/Hide without $effect resetting draft state", async () => {
    const prevPluginApi = (globalThis as Record<string, unknown>).PluginAPI;
    (globalThis as Record<string, unknown>).PluginAPI = {
      getSecret: async (k: string) =>
        k === "apiKey:google" ? "AIza-saved-google" : null,
      setSecret: async () => {},
      deleteSecret: async () => {},
      persistDataSynced: async () => {},
      loadSyncedData: async () => null,
      showSnack: () => {},
    };
    try {
      ui.config = {
        provider: "openrouter",
        apiKey: "",
        model: "openai/gpt-5",
        mcpAuthTokens: { "http://127.0.0.1:3876/mcp": "tok-secret-123" },
      };
      openSettingsModal("connection");

      render(SettingsModal, {
        props: {
          onImportConversations: async () => ({ added: 0, evictedIds: [] }),
        },
      });

      const apiKeyInput = await waitFor(() => {
        const el = document.querySelector<HTMLInputElement>("#cfg-apiKey");
        expect(el).toBeTruthy();
        return el;
      });
      if (apiKeyInput) {
        await fireEvent.input(apiKeyInput, {
          target: { value: "sk-or-v1-typed-key" },
        });
      }
      // Flush reactive effects and verify the typed API key is NOT wiped back to ""
      await new Promise((r) => setTimeout(r, 20));
      expect(
        document.querySelector<HTMLInputElement>("#cfg-apiKey")?.value,
      ).toBe("sk-or-v1-typed-key");

      // Switch provider to Google -> must stay "google" and load Google API key
      const providerSel =
        document.querySelector<HTMLSelectElement>("#cfg-provider");
      expect(providerSel).toBeTruthy();
      if (providerSel) {
        await fireEvent.change(providerSel, { target: { value: "google" } });
      }
      await waitFor(() =>
        expect(
          document.querySelector<HTMLSelectElement>("#cfg-provider")?.value,
        ).toBe("google"),
      );
      await waitFor(() =>
        expect(
          document.querySelector<HTMLInputElement>("#cfg-apiKey")?.value,
        ).toBe("AIza-saved-google"),
      );

      // Switch to Prompt & Tools tab -> verify MCP token masking Show/Hide toggle
      const promptTab = document.querySelector<HTMLButtonElement>(
        '[data-settings-tab="prompt"]',
      );
      expect(promptTab).toBeTruthy();
      if (promptTab) await fireEvent.click(promptTab);

      const mcpTextarea = await waitFor(() => {
        const el =
          document.querySelector<HTMLTextAreaElement>("#cfg-mcpTokens");
        expect(el).toBeTruthy();
        return el;
      });
      expect(mcpTextarea?.classList.contains("masked")).toBe(true);
      const toggleBtn = document.querySelector<HTMLButtonElement>(
        "#cfg-mcpTokens-toggle",
      );
      expect(toggleBtn?.textContent?.trim()).toBe("Show");
      if (toggleBtn) await fireEvent.click(toggleBtn);
      await waitFor(() =>
        expect(
          document
            .querySelector<HTMLTextAreaElement>("#cfg-mcpTokens")
            ?.classList.contains("masked"),
        ).toBe(false),
      );
      expect(toggleBtn?.textContent?.trim()).toBe("Hide");
    } finally {
      if (prevPluginApi === undefined) {
        delete (globalThis as Record<string, unknown>).PluginAPI;
      } else {
        (globalThis as Record<string, unknown>).PluginAPI = prevPluginApi;
      }
    }
  });

  test("SettingsModal active tab indicator immediately tracks selected tab across switches", async () => {
    ui.config = {
      provider: "openrouter",
      model: "openai/gpt-4o-mini",
    };
    openSettingsModal("connection");

    render(SettingsModal, {
      props: {
        onImportConversations: async () => ({ added: 0, evictedIds: [] }),
      },
    });

    await waitFor(() =>
      expect(
        document.querySelector('[data-settings-pane="connection"]'),
      ).toBeTruthy(),
    );

    const assertActiveTab = (expectedId: string) => {
      const tabs = Array.from(
        document.querySelectorAll<HTMLButtonElement>("[data-settings-tab]"),
      );
      expect(tabs.length).toBe(5);
      for (const tab of tabs) {
        const id = tab.getAttribute("data-settings-tab");
        const shouldBeActive = id === expectedId;
        expect(tab.classList.contains("active")).toBe(shouldBeActive);
        expect(tab.getAttribute("aria-selected")).toBe(
          shouldBeActive ? "true" : "false",
        );
      }
      expect(
        document.querySelector(`[data-settings-pane="${expectedId}"]`),
      ).toBeTruthy();
    };

    assertActiveTab("connection");

    // Connection -> Prompt & Tools
    const promptTab = document.querySelector<HTMLButtonElement>(
      '[data-settings-tab="prompt"]',
    );
    expect(promptTab).toBeTruthy();
    if (promptTab) await fireEvent.click(promptTab);
    await waitFor(() => assertActiveTab("prompt"));

    // Prompt & Tools -> Import & Export
    const exportTab = document.querySelector<HTMLButtonElement>(
      '[data-settings-tab="export"]',
    );
    expect(exportTab).toBeTruthy();
    if (exportTab) await fireEvent.click(exportTab);
    await waitFor(() => assertActiveTab("export"));

    // Import & Export -> Connection
    const connTab = document.querySelector<HTMLButtonElement>(
      '[data-settings-tab="connection"]',
    );
    expect(connTab).toBeTruthy();
    if (connTab) await fireEvent.click(connTab);
    await waitFor(() => assertActiveTab("connection"));
  });

  test("ChatFeed renders compact digest with exclusion divider and summary card without duplicate bubble", () => {
    ui.config = { showThoughts: true, showToolCalls: true };
    ui.messages = [
      {
        role: "user",
        content: "Old turn before compaction",
        compacted: true,
        timestamp: 1000,
      },
      {
        role: "assistant",
        content:
          "**[Active Context Digest]**\nScheduled ski trip tasks and dinner at 19:30.",
        isCompactDigest: true,
        timestamp: 2000,
      },
      {
        role: "user",
        content: "What is next?",
        timestamp: 3000,
      },
    ];

    const { container } = render(ChatFeed, {
      props: { actions: makeFeedActions() },
    });

    const divider = container.querySelector(".compact-divider");
    expect(divider?.textContent).toMatch(/excluded from AI context/i);

    const card = container.querySelector(".compact-summary-card");
    expect(card).toBeTruthy();
    expect(card?.textContent).toContain("ACTIVE CONTEXT SUMMARY");
    expect(card?.textContent).toContain(
      "Scheduled ski trip tasks and dinner at 19:30.",
    );
    // Should not duplicate the digest as a normal .message.assistant bubble
    expect(container.querySelectorAll(".message.assistant").length).toBe(0);
    expect(container.querySelectorAll(".message.user").length).toBe(2);
  });

  test("Composer sends on Enter by default (Shift+Enter newline) and requires Ctrl+Enter when sendWithEnter is false", async () => {
    const sent: string[] = [];
    ui.config = { sendWithEnter: true };
    ui.composerDraft = "Hello world";

    const { container } = render(Composer, {
      props: {
        onSend: (text: string) => {
          sent.push(text);
        },
        onStop: () => {},
        onToggleMode: () => {},
      },
    });

    const ta = container.querySelector<HTMLTextAreaElement>("#input");
    expect(ta).toBeTruthy();

    // Shift+Enter should NOT send
    if (ta) {
      await fireEvent.keyDown(ta, { key: "Enter", shiftKey: true });
    }
    expect(sent).toEqual([]);

    // Plain Enter SHOULD send when sendWithEnter is true
    if (ta) {
      await fireEvent.keyDown(ta, { key: "Enter" });
    }
    expect(sent).toEqual(["Hello world"]);

    // When sendWithEnter is false, plain Enter should NOT send, Ctrl+Enter SHOULD
    ui.config = { sendWithEnter: false };
    ui.composerDraft = "Long form draft";
    if (ta) {
      await fireEvent.keyDown(ta, { key: "Enter" });
    }
    expect(sent).toEqual(["Hello world"]);

    if (ta) {
      await fireEvent.keyDown(ta, { key: "Enter", ctrlKey: true });
    }
    expect(sent).toEqual(["Hello world", "Long form draft"]);
  });

  test("AttachmentChips opens image lightbox modal when thumbnail is clicked", async () => {
    ui.lightboxImage = null;
    ui.messages = [
      {
        role: "user",
        content: "Check this photo",
        timestamp: 1000,
        attachments: [
          {
            id: "img_1",
            name: "board.png",
            mimeType: "image/png",
            size: 1024,
            kind: "image",
            estimatedTokens: 100,
            dataUrl: "data:image/png;base64,iVBORw0KGgo=",
          },
        ],
      },
    ];

    const { container } = render(App, {
      props: { actions: makeAppActions() },
    });

    const thumbBtn = container.querySelector<HTMLButtonElement>(
      ".attachment-thumb-btn",
    );
    expect(thumbBtn).toBeTruthy();
    if (thumbBtn) await fireEvent.click(thumbBtn);

    await waitFor(() =>
      expect(ui.lightboxImage).toEqual({
        src: "data:image/png;base64,iVBORw0KGgo=",
        name: "board.png",
      }),
    );
    expect(document.querySelector("#image-lightbox-overlay")).toBeTruthy();
  });

  test("TurnTimeline makes created tasks clickable but skips deleted tasks and non-task tools", async () => {
    const selected: string[] = [];
    ui.config = { showThoughts: true, showToolCalls: true };
    ui.messages = [
      {
        role: "assistant",
        content: "Done.",
        timestamp: 2000,
        steps: [
          {
            type: "tool",
            name: "create_task",
            summary: "Buy goggles",
            args: { title: "Buy goggles" },
            result: { success: true, task_id: "t_goggles" },
          },
          {
            type: "tool",
            name: "delete_task",
            summary: "Old task",
            args: { task_id: "t_deleted" },
            result: { success: true },
          },
          {
            type: "tool",
            name: "manage_project",
            summary: "Ski Trip",
            args: { action: "create", title: "Ski Trip" },
            result: { success: true, id: "proj_99" },
          },
        ],
      },
    ];

    const { container } = render(ChatFeed, {
      props: {
        actions: {
          ...makeFeedActions(),
          onSelectTask: (id: string) => {
            selected.push(id);
          },
        },
      },
    });

    const links = container.querySelectorAll<HTMLButtonElement>(
      ".tool-step-task-link",
    );
    expect(links.length).toBe(1);
    expect(links[0]?.textContent?.trim()).toBe("Buy goggles");
    if (links[0]) await fireEvent.click(links[0]);
    expect(selected).toEqual(["t_goggles"]);
  });

  test("error-banner renders 1-click Retry button that clears the banner and reruns the last user turn", async () => {
    const rerunIndices: number[] = [];
    ui.config = { showThoughts: true, showToolCalls: true };
    ui.isProcessing = false;
    ui.messages = [
      { role: "user", content: "First question", timestamp: 1000 },
      { role: "assistant", content: "First answer", timestamp: 1500 },
      { role: "user", content: "Dropped Wi-Fi prompt", timestamp: 2000 },
    ];
    ui.errorBanner = "NetworkError: Failed to fetch";

    const { container } = render(ChatFeed, {
      props: {
        actions: {
          ...makeFeedActions(),
          onRerunMessage: (idx: number) => {
            rerunIndices.push(idx);
          },
        },
      },
    });

    const retryBtn =
      container.querySelector<HTMLButtonElement>(".error-retry-btn");
    expect(retryBtn).toBeTruthy();
    expect(retryBtn?.textContent?.trim()).toBe("Retry");
    if (retryBtn) await fireEvent.click(retryBtn);
    expect(ui.errorBanner).toBeNull();
    expect(rerunIndices).toEqual([2]);
  });

  test("Inspector disables Compact Context button while processing, shows Compacting…, and closes drawer on narrow viewports", async () => {
    let compactClicks = 0;
    ui.inspectorOpen = true;
    ui.inspectorTab = "context";
    ui.isProcessing = false;
    ui.thinkingLabel = null;

    const origWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 720,
    });
    try {
      const { container } = render(Inspector, {
        props: {
          onRefreshContext: () => {},
          onCompact: () => {
            compactClicks++;
          },
        },
      });

      const btn =
        container.querySelector<HTMLButtonElement>("#insp-compact-btn");
      expect(btn).toBeTruthy();
      expect(btn?.disabled).toBe(false);
      expect(btn?.textContent?.trim()).toBe("Compact Context");

      if (btn) await fireEvent.click(btn);
      expect(compactClicks).toBe(1);
      expect(ui.inspectorOpen).toBe(false);

      ui.inspectorOpen = true;
      ui.isProcessing = true;
      ui.thinkingLabel = "Compacting conversation...";
      await waitFor(() => {
        const updatedBtn =
          container.querySelector<HTMLButtonElement>("#insp-compact-btn");
        expect(updatedBtn?.disabled).toBe(true);
        expect(updatedBtn?.textContent?.trim()).toBe("Compacting…");
      });
    } finally {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: origWidth,
      });
    }
  });

  test("ChatFeed scrolls to bottom on scrollToBottomSeq increment even when user scrolled up", async () => {
    ui.messages = [
      {
        role: "user",
        content: "Old message",
        compacted: true,
        timestamp: 1000,
      },
      {
        role: "assistant",
        content: "**[Active Context Digest]**\nSummary text",
        isCompactDigest: true,
        timestamp: 2000,
      },
    ];
    const { container } = render(ChatFeed, {
      props: { actions: makeFeedActions() },
    });

    const chatEl = container.querySelector<HTMLDivElement>("#chat-container");
    expect(chatEl).toBeTruthy();
    expect(container.querySelector(".compact-divider")).toBeTruthy();
    if (chatEl) {
      Object.defineProperty(chatEl, "scrollHeight", {
        configurable: true,
        value: 1200,
      });
      Object.defineProperty(chatEl, "clientHeight", {
        configurable: true,
        value: 400,
      });
      chatEl.scrollTop = 100;
      await fireEvent.scroll(chatEl);
      expect(chatEl.scrollTop).toBe(100);

      ui.scrollToBottomSeq += 1;
      await waitFor(() => {
        expect(chatEl.scrollTop).toBe(1200);
      });

      // After a forced scroll, subsequent user scroll-up must still be respected
      // when new messages arrive (regression check for scrollToBottomSeq effect).
      chatEl.scrollTop = 100;
      await fireEvent.scroll(chatEl);
      ui.messages = [
        ...ui.messages,
        { role: "user", content: "Follow-up message", timestamp: 3000 },
      ];
      await waitFor(() => {
        expect(container.textContent).toContain("Follow-up message");
      });
      expect(chatEl.scrollTop).toBe(100);
    }
  });

  test("Welcome screen renders EU AI Act Art. 50 disclosure line", () => {
    ui.messages = [];
    ui.streamingRun = null;
    ui.thinkingLabel = null;
    ui.configWarning = false;
    ui.config = null;

    const { container } = render(ChatFeed, {
      props: { actions: makeFeedActions() },
    });

    const notice = container.querySelector(".welcome-ai-notice");
    expect(notice).toBeTruthy();
    expect(notice?.textContent).toMatch(/AI-powered assistant/i);
  });

  test("datalist#model-options exists in App outside .context-inspector even when Inspector is closed", () => {
    ui.inspectorOpen = false;
    ui.modelCatalog = [
      {
        id: "openai/gpt-5",
        name: "GPT-5",
        contextLength: null,
        maxOutput: null,
        modality: null,
        pricing: null,
        reasoning: null,
      },
    ];

    const { container } = render(App, {
      props: { actions: makeAppActions() },
    });

    const datalist = container.querySelector("datalist#model-options");
    expect(datalist).toBeTruthy();
    expect(datalist?.closest(".context-inspector")).toBeNull();
  });

  test("ChatFeed keeps intermediate assistant explanation visible once during tool execution and renders terminal propose_actions card cleanly", async () => {
    ui.currentMode = "plan";
    ui.config = { showThoughts: true, showToolCalls: true };
    ui.messages = [
      { role: "user", content: "Plan Alpha", timestamp: 1000 },
      {
        role: "assistant",
        content: "Here is the plan I recommend:",
        timestamp: 2000,
        tool_calls: [
          {
            id: "tc_prop_dom",
            type: "function",
            function: { name: "propose_actions", arguments: "{}" },
          },
        ],
      },
    ];
    ui.streamingRun = null;
    ui.thinkingLabel = "Running tools...";

    const { container } = render(ChatFeed, {
      props: { actions: makeFeedActions() },
    });

    const bubbles = container.querySelectorAll(".msg-bubble");
    const matching = [...bubbles].filter((el) =>
      el.textContent?.includes("Here is the plan I recommend:"),
    );
    expect(matching.length).toBe(1);
    expect(container.querySelector(".thinking-label")?.textContent).toBe(
      "Running tools...",
    );

    ui.thinkingLabel = null;
    ui.messages = [
      { role: "user", content: "Plan Alpha", timestamp: 1000 },
      {
        role: "assistant",
        content: "Here is the plan I recommend:",
        timestamp: 2000,
        tool_calls: [
          {
            id: "tc_prop_dom",
            type: "function",
            function: { name: "propose_actions", arguments: "{}" },
          },
        ],
        steps: [
          {
            type: "tool",
            name: "propose_actions",
            summary: "Proposed 1 action",
            ok: true,
          },
        ],
        proposal: {
          id: "prop_dom_1",
          summary: "Create Alpha",
          status: "pending",
          actions: [
            {
              id: "act_1",
              label: "Create Alpha",
              tool: "create_task",
              args: { title: "Alpha" },
              status: "pending",
            },
          ],
        },
      },
      {
        role: "tool",
        tool_call_id: "tc_prop_dom",
        content: JSON.stringify({ proposed: true }),
      },
    ];

    await waitFor(() => {
      expect(container.textContent).toContain("Create Alpha");
    });
    expect(container.textContent?.includes('{"proposed":true}')).toBe(false);
    const finalBubbles = container.querySelectorAll(".msg-bubble");
    const finalMatching = [...finalBubbles].filter((el) =>
      el.textContent?.includes("Here is the plan I recommend:"),
    );
    expect(finalMatching.length).toBe(1);
  });

  test("TurnTimeline reports non-undoable mutating steps on Undo Turn", async () => {
    const { container } = render(TurnTimeline, {
      props: {
        steps: [
          {
            type: "tool",
            name: "create_task",
            summary: "Task 1",
            ok: true,
            undo: { type: "delete_created_task", taskId: "t1" },
          },
          {
            type: "tool",
            name: "create_task",
            summary: "Task 2",
            ok: true,
            undo: { type: "delete_created_task", taskId: "t2" },
          },
          {
            type: "tool",
            name: "delete_task",
            summary: "Deleted old task",
            ok: true,
          },
        ],
        onRevertStep: async () => true,
      },
    });

    const undoAllBtn =
      container.querySelector<HTMLButtonElement>(".turn-undo-all-btn");
    expect(undoAllBtn).toBeTruthy();
    if (undoAllBtn) await fireEvent.click(undoAllBtn);
    await waitFor(() => {
      expect(undoAllBtn?.textContent?.trim()).toBe(
        "Reverted 2 (1 not undoable)",
      );
    });
  });

  test("PlanDiffCard reports non-undoable applied actions on Undo Turn", async () => {
    const { container } = render(PlanDiffCard, {
      props: {
        proposal: {
          id: "prop_partial",
          summary: "Mixed edits",
          status: "applied",
          actions: [
            {
              id: "a1",
              label: "Create task",
              tool: "create_task",
              args: { title: "New" },
              status: "applied",
              undo: { type: "delete_created_task", taskId: "t1" },
            },
            {
              id: "a2",
              label: "Delete old task",
              tool: "delete_task",
              args: { task_id: "t_old" },
              status: "applied",
            },
          ],
        },
        onExecuteAction: async () => ({ ok: true }),
        onRevertBatch: async () => true,
        onProposalChange: () => {},
        onSelectTask: () => {},
      },
    });

    const undoBtn =
      container.querySelector<HTMLButtonElement>(".action-undo-btn");
    expect(undoBtn).toBeTruthy();
    if (undoBtn) await fireEvent.click(undoBtn);
    await waitFor(() => {
      expect(
        container.querySelector(".plan-diff-done-note")?.textContent?.trim(),
      ).toBe("Reverted 1; 1 not undoable.");
    });
  });
});

describe("app.ts pendingAction & modeOverride regressions", () => {
  async function bootAppWithHost(options: {
    initialMode: "plan" | "build";
    pendingAction: Record<string, unknown>;
    activeRun?: {
      status: "running";
      convId: string;
      messages: Array<Record<string, unknown>>;
    } | null;
  }) {
    vi.resetModules();
    const g = globalThis as Record<string, unknown>;
    const prevPluginAPI = g.PluginAPI;
    document.body.innerHTML = '<div id="app"></div>';

    const convId = "c_boot_1";
    const synced: Record<string, string> = {
      config: JSON.stringify({
        provider: "openrouter",
        model: "test/model",
        mode: options.initialMode,
      }),
      "pending-action": JSON.stringify({
        timestamp: Date.now(),
        ...options.pendingAction,
      }),
      [`conv:${convId}`]: JSON.stringify({
        id: convId,
        title: "Test Chat",
        messages: [],
        createdAt: 1000,
        updatedAt: 1000,
      }),
      "conv:meta": JSON.stringify({
        activeId: convId,
        order: [convId],
        metaUpdatedAt: 1000,
      }),
    };
    const posted: Array<Record<string, unknown>> = [];

    const dispatchHostMsg = (data: Record<string, unknown>) => {
      const ev = new MessageEvent("message", {
        data: { channel: "sp-ai-assistant", ...data },
      });
      window.dispatchEvent(ev);
    };

    const mockParent = {
      postMessage(msg: unknown) {
        if (msg && typeof msg === "object") {
          const rec = msg as Record<string, unknown>;
          posted.push(rec);
          if (rec.type === "handshake") {
            queueMicrotask(() => {
              dispatchHostMsg({
                type: "host-state",
                mcpSummary: [],
                activeRun: options.activeRun ?? null,
              });
            });
          }
        }
      },
    };
    Object.defineProperty(window, "parent", {
      configurable: true,
      value: mockParent,
    });

    g.PluginAPI = {
      loadSyncedData: async (k = "__default__") => synced[k] ?? null,
      persistDataSynced: async (val: string, k = "__default__") => {
        synced[k] = val;
      },
      listSyncedDataKeys: async (prefix = "") =>
        Object.keys(synced).filter((k) => k.startsWith(prefix)),
      getSecret: async () => "sk-test-key",
      setSecret: async () => {},
      deleteSecret: async () => {},
      getTasks: async () => [],
      getAllProjects: async () => [],
      getAllTags: async () => [],
      showSnack: () => {},
    };

    const appMod = await import("../src/app.ts");
    const stateMod = await import("../src/state.svelte.ts");
    stateMod.ui.currentMode = options.initialMode;
    appMod.startBootstrap();

    const restore = () => {
      g.PluginAPI = prevPluginAPI;
      Object.defineProperty(window, "parent", {
        configurable: true,
        value: window,
      });
      document.body.innerHTML = "";
    };

    return { posted, ui: stateMod.ui, convId, dispatchHostMsg, restore };
  }

  test("pendingAction mode:'plan' overrides one turn without mutating ui.currentMode", async () => {
    const ctx = await bootAppWithHost({
      initialMode: "build",
      pendingAction: {
        taskId: "t-1",
        mode: "plan",
        prompt: "Triage this safely.",
      },
    });
    try {
      await waitFor(() => {
        const runTurn = ctx.posted.find((m) => m.type === "run-turn");
        expect(runTurn).toBeTruthy();
        expect(runTurn?.currentMode).toBe("plan");
      });
      expect(ctx.ui.currentMode).toBe("build");
    } finally {
      ctx.restore();
    }
  });

  test("pendingAction mode:'build' never escalates ASK mode ('plan') to AUTO", async () => {
    const ctx = await bootAppWithHost({
      initialMode: "plan",
      pendingAction: {
        taskId: "t-2",
        mode: "build",
        prompt: "Break down task.",
      },
    });
    try {
      await waitFor(() => {
        const runTurn = ctx.posted.find((m) => m.type === "run-turn");
        expect(runTurn).toBeTruthy();
        expect(runTurn?.currentMode).toBe("plan");
      });
      expect(ctx.ui.currentMode).toBe("plan");
    } finally {
      ctx.restore();
    }
  });

  test("pendingAction queued during an active turn dispatches after complete", async () => {
    const ctx = await bootAppWithHost({
      initialMode: "plan",
      pendingAction: {
        taskId: "t-queued",
        prompt: "Follow-up task action.",
      },
      activeRun: {
        status: "running",
        convId: "c_boot_1",
        messages: [],
      },
    });
    try {
      await waitFor(() => {
        expect(ctx.ui.isProcessing).toBe(true);
      });
      // Give init() time to consume pendingAction and queue it.
      await new Promise((r) => setTimeout(r, 30));
      expect(ctx.posted.filter((m) => m.type === "run-turn").length).toBe(0);

      // Complete the active run cleanly -> queued action should now dispatch.
      ctx.dispatchHostMsg({
        type: "complete",
        convId: ctx.convId,
        messages: [],
      });

      await waitFor(() => {
        const runTurn = ctx.posted.find((m) => m.type === "run-turn");
        expect(runTurn).toBeTruthy();
        expect(
          typeof runTurn?.outboundPrompt === "string"
            ? runTurn.outboundPrompt
            : "",
        ).toContain("t-queued");
      });
    } finally {
      ctx.restore();
    }
  });

  test("pendingAction queued during an active turn moves to composer on error", async () => {
    const ctx = await bootAppWithHost({
      initialMode: "plan",
      pendingAction: {
        taskId: "t-err",
        prompt: "Run after failure.",
      },
      activeRun: {
        status: "running",
        convId: "c_boot_1",
        messages: [],
      },
    });
    try {
      await waitFor(() => {
        expect(ctx.ui.isProcessing).toBe(true);
      });
      await new Promise((r) => setTimeout(r, 30));
      expect(ctx.posted.filter((m) => m.type === "run-turn").length).toBe(0);

      ctx.dispatchHostMsg({
        type: "error",
        convId: ctx.convId,
        message: "Network dropped",
      });
      ctx.dispatchHostMsg({
        type: "complete",
        convId: ctx.convId,
        messages: [],
      });

      await waitFor(() => {
        expect(ctx.ui.composerDraft).toContain("t-err");
        expect(ctx.ui.composerDraft).toContain("Run after failure.");
      });
      expect(ctx.posted.filter((m) => m.type === "run-turn").length).toBe(0);
    } finally {
      ctx.restore();
    }
  });

  test("onNewConversation confirms LRU eviction at 20-chat cap and mentions synced deletion", async () => {
    vi.resetModules();
    const g = globalThis as Record<string, unknown>;
    const prevPluginAPI = g.PluginAPI;
    document.body.innerHTML = '<div id="app"></div>';

    const order: string[] = [];
    const synced: Record<string, string> = {};
    for (let i = 1; i <= 20; i++) {
      const id = `c_${i}`;
      order.push(id);
      synced[`conv:${id}`] = JSON.stringify({
        id,
        title: i === 2 ? "Oldest <LRU> Chat" : `Chat ${i}`,
        messages: [],
        createdAt: i === 2 ? 100 : 1000 + i,
        updatedAt: i === 2 ? 100 : 1000 + i,
      });
    }
    synced["conv:meta"] = JSON.stringify({
      activeId: "c_1",
      order,
      metaUpdatedAt: 2000,
    });
    synced.config = JSON.stringify({
      provider: "openrouter",
      model: "test/model",
      syncConversations: true,
    });

    const dialogCalls: Array<{ title: string; htmlContent: string }> = [];
    let dialogResult = "Cancel";
    Object.defineProperty(window, "parent", {
      configurable: true,
      value: { postMessage() {} },
    });

    g.PluginAPI = {
      loadSyncedData: async (k = "__default__") => synced[k] ?? null,
      persistDataSynced: async (val: string, k = "__default__") => {
        synced[k] = val;
      },
      listSyncedDataKeys: async (prefix = "") =>
        Object.keys(synced).filter((k) => k.startsWith(prefix)),
      getSecret: async () => "sk-test-key",
      setSecret: async () => {},
      deleteSecret: async () => {},
      getTasks: async () => [],
      getAllProjects: async () => [],
      getAllTags: async () => [],
      showSnack: () => {},
      openDialog: async (opts: { title?: string; htmlContent?: string }) => {
        dialogCalls.push({
          title: opts.title ?? "",
          htmlContent: opts.htmlContent ?? "",
        });
        return dialogResult;
      },
    };

    try {
      const appMod = await import("../src/app.ts");
      const stateMod = await import("../src/state.svelte.ts");
      appMod.startBootstrap();

      await waitFor(() => {
        expect(stateMod.ui.conversations?.list.length).toBe(20);
      });

      const newBtn = document.querySelector<HTMLButtonElement>("#new-chat-btn");
      expect(newBtn).toBeTruthy();

      // Cancel preserves all 20 chats and escapes HTML in victim title
      if (newBtn) await fireEvent.click(newBtn);
      await waitFor(() => {
        expect(dialogCalls.length).toBe(1);
      });
      expect(dialogCalls[0]?.title).toContain("Chat Limit Reached (20)");
      expect(dialogCalls[0]?.htmlContent).toContain("Oldest &lt;LRU&gt; Chat");
      expect(dialogCalls[0]?.htmlContent).toContain(
        "deleted across synced devices",
      );
      expect(stateMod.ui.conversations?.list.length).toBe(20);
      expect(stateMod.ui.conversations?.list.some((c) => c.id === "c_2")).toBe(
        true,
      );

      // Confirm evicts the LRU chat and creates the new chat
      dialogResult = "Delete & Create";
      if (newBtn) await fireEvent.click(newBtn);
      await waitFor(() => {
        expect(dialogCalls.length).toBe(2);
        expect(
          stateMod.ui.conversations?.list.some((c) => c.id === "c_2"),
        ).toBe(false);
      });
      expect(stateMod.ui.conversations?.list.length).toBe(20);

      // When syncConversations is false, confirmation omits synced deletion wording
      if (stateMod.ui.config) {
        stateMod.ui.config.syncConversations = false;
      }
      dialogResult = "Cancel";
      if (newBtn) await fireEvent.click(newBtn);
      await waitFor(() => {
        expect(dialogCalls.length).toBe(3);
      });
      expect(dialogCalls[2]?.htmlContent).not.toContain(
        "deleted across synced devices",
      );
    } finally {
      if (typeof localStorage !== "undefined") localStorage.clear();
      g.PluginAPI = prevPluginAPI;
      Object.defineProperty(window, "parent", {
        configurable: true,
        value: window,
      });
      document.body.innerHTML = "";
    }
  });

  test("scheduleDataChangedRefresh throttles to 10s and skips when document.hidden", async () => {
    vi.resetModules();
    if (typeof localStorage !== "undefined") localStorage.clear();
    const g = globalThis as Record<string, unknown>;
    const prevPluginAPI = g.PluginAPI;
    const prevHidden = Object.getOwnPropertyDescriptor(document, "hidden");
    const dateSpy = vi.spyOn(Date, "now");
    let nowMs = 1_000_000;
    dateSpy.mockImplementation(() => nowMs);
    let getTasksCalls = 0;
    let hidden = false;

    Object.defineProperty(document, "hidden", {
      configurable: true,
      get: () => hidden,
    });
    document.body.innerHTML = '<div id="app"></div>';

    const convId = "c_throttle_1";
    const synced: Record<string, string> = {
      config: JSON.stringify({ provider: "openrouter", model: "test/model" }),
      [`conv:${convId}`]: JSON.stringify({
        id: convId,
        title: "Throttle Test",
        messages: [],
        createdAt: 1000,
        updatedAt: 1000,
      }),
      "conv:meta": JSON.stringify({
        activeId: convId,
        order: [convId],
        metaUpdatedAt: 1000,
      }),
    };

    Object.defineProperty(window, "parent", {
      configurable: true,
      value: {
        postMessage(msg: unknown) {
          if (
            msg &&
            typeof msg === "object" &&
            (msg as Record<string, unknown>).type === "handshake"
          ) {
            queueMicrotask(() => {
              window.dispatchEvent(
                new MessageEvent("message", {
                  data: {
                    channel: "sp-ai-assistant",
                    type: "host-state",
                    mcpSummary: [],
                    activeRun: null,
                  },
                }),
              );
            });
          }
        },
      },
    });

    g.PluginAPI = {
      loadSyncedData: async (k = "__default__") => synced[k] ?? null,
      persistDataSynced: async (val: string, k = "__default__") => {
        synced[k] = val;
      },
      listSyncedDataKeys: async (prefix = "") =>
        Object.keys(synced).filter((k) => k.startsWith(prefix)),
      getSecret: async () => "sk-test-key",
      setSecret: async () => {},
      deleteSecret: async () => {},
      getTasks: async () => {
        getTasksCalls++;
        return [];
      },
      getAllProjects: async () => [],
      getAllTags: async () => [],
      showSnack: () => {},
    };

    const origAddEventListener = window.addEventListener.bind(window);
    const capturedMsgListeners: Array<EventListenerOrEventListenerObject> = [];
    const addListenerSpy = vi
      .spyOn(window, "addEventListener")
      .mockImplementation((type, listener, options) => {
        if (type === "message" && listener) {
          capturedMsgListeners.push(listener);
        }
        origAddEventListener(type, listener, options);
      });

    const sendDataChanged = () => {
      const ev = new MessageEvent("message", {
        data: { channel: "sp-ai-assistant", type: "host-data-changed" },
      });
      for (const l of capturedMsgListeners) {
        if (typeof l === "function") l(ev);
        else l.handleEvent(ev);
      }
    };

    try {
      const appMod = await import("../src/app.ts");
      const stateMod = await import("../src/state.svelte.ts");
      appMod.startBootstrap();
      await waitFor(() => {
        expect(stateMod.ui.conversations?.activeId).toBe(convId);
        expect(stateMod.ui.hostAvailable).toBe(true);
      });
      const baseline = getTasksCalls;

      // Hidden tab skips refresh
      hidden = true;
      nowMs += 20_000;
      sendDataChanged();
      await new Promise((r) => setTimeout(r, 20));
      expect(getTasksCalls).toBe(baseline);

      // Visible tab refreshes once, then throttles subsequent call within 10s
      hidden = false;
      nowMs += 20_000;
      sendDataChanged();
      await waitFor(() => {
        expect(getTasksCalls).toBe(baseline + 1);
      });

      nowMs += 2_000;
      sendDataChanged();
      await new Promise((r) => setTimeout(r, 20));
      expect(getTasksCalls).toBe(baseline + 1);

      // After 10s window elapses, next event refreshes immediately
      nowMs += 10_000;
      sendDataChanged();
      await waitFor(() => {
        expect(getTasksCalls).toBe(baseline + 2);
      });
    } finally {
      addListenerSpy.mockRestore();
      for (const l of capturedMsgListeners) {
        window.removeEventListener("message", l);
      }
      dateSpy.mockRestore();
      if (prevHidden) {
        Object.defineProperty(document, "hidden", prevHidden);
      }
      g.PluginAPI = prevPluginAPI;
      Object.defineProperty(window, "parent", {
        configurable: true,
        value: window,
      });
      document.body.innerHTML = "";
    }
  });
});
