<script lang="ts">
  import { inferProvider } from "../../config.ts";
  import { getLocalTodayStr } from "../../date.ts";
  import {
    formatConversationMarkdown,
    formatConversationTraceJson,
  } from "../../markdown.ts";
  import { exportSessionsJson } from "../../sessions.ts";
  import { showSnack, ui } from "../../state.svelte.ts";
  import type { Conversation } from "../../types.ts";
  import type { SettingsDraft } from "./types.ts";

  interface Props {
    draft: SettingsDraft;
    activeConv: Conversation | undefined;
    onDownload: (
      filename: string,
      content: string,
      mimeType: string,
    ) => Promise<void>;
    onImportFile: (file: File) => Promise<void>;
    onGetDiagnostics: () => unknown;
    onRefreshDebug: () => void;
    onClearDebug: () => void;
  }

  let {
    draft = $bindable(),
    activeConv,
    onDownload,
    onImportFile,
    onGetDiagnostics,
    onRefreshDebug,
    onClearDebug,
  }: Props = $props();

  let importInputEl = $state<HTMLInputElement | null>(null);
</script>

<div class="settings-tab-pane" data-settings-pane="export">
  <div class="settings-field">
    <label class="checkbox-label">
      <input
        id="cfg-sync-conversations"
        type="checkbox"
        bind:checked={draft.syncConversations}
      />
      <span>Sync chat history across devices</span>
    </label>
    <p class="sync-hint">
      When off, chats stay local to this device and no chat data is written to
      Super Productivity sync (saves SuperSync storage space). Settings, skills
      and working memory still sync.
    </p>
  </div>

  <div class="settings-field">
    <label class="checkbox-label">
      <input
        id="cfg-export-include-tools"
        type="checkbox"
        bind:checked={draft.includeTools}
      />
      <span>Include thought &amp; tool traces in Markdown export</span>
    </label>
    <div class="export-btn-row">
      <button
        type="button"
        class="btn-secondary"
        onclick={async () => {
          if (!activeConv?.messages.length) {
            showSnack("Nothing to export in this chat.", "INFO");
            return;
          }
          const md = formatConversationMarkdown(activeConv, {
            includeTools: draft.includeTools,
          });
          await onDownload(
            `chat-${getLocalTodayStr()}.md`,
            md,
            "text/markdown",
          );
          showSnack("Markdown exported!");
        }}
      >
        Export Chat (.md)
      </button>
      <button
        type="button"
        id="cfg-export-copy-md"
        class="btn-secondary"
        onclick={async () => {
          if (!activeConv?.messages.length) {
            showSnack("Nothing to copy in this chat.", "INFO");
            return;
          }
          const md = formatConversationMarkdown(activeConv, {
            includeTools: draft.includeTools,
          });
          try {
            await navigator.clipboard?.writeText(md);
            showSnack("Markdown copied to clipboard!");
          } catch {
            showSnack("Could not copy to clipboard.", "ERROR");
          }
        }}
      >
        Copy Markdown
      </button>
      <button
        type="button"
        class="btn-secondary"
        onclick={async () => {
          if (!activeConv?.messages.length) {
            showSnack("Nothing to export in this chat.", "INFO");
            return;
          }
          const json = formatConversationTraceJson(activeConv, {
            mode: ui.currentMode === "plan" ? "ASK" : "AUTO",
            provider: inferProvider(ui.config),
            model: ui.config?.model || "",
            diagnostics: onGetDiagnostics(),
          });
          await onDownload(
            `chat-trace-${getLocalTodayStr()}.json`,
            json,
            "application/json",
          );
          showSnack("Full Trace JSON exported!");
        }}
      >
        Full Trace (.json)
      </button>
      <button
        type="button"
        class="btn-secondary"
        onclick={async () => {
          const json = exportSessionsJson(ui.conversations);
          await onDownload(
            `rity-sessions-${getLocalTodayStr()}.json`,
            json,
            "application/json",
          );
          showSnack("All sessions exported!");
        }}
      >
        Export All Sessions
      </button>
      <button
        type="button"
        class="btn-secondary"
        onclick={() => importInputEl?.click()}
      >
        Import (.json / .md)
      </button>
      <input
        bind:this={importInputEl}
        type="file"
        class="hidden"
        accept=".json,.md,.markdown"
        onchange={(e) => {
          const inp = e.currentTarget;
          const f = inp.files?.[0];
          if (f) {
            void onImportFile(f);
            inp.value = "";
          }
        }}
      />
    </div>
  </div>

  <div class="settings-field">
    <div class="field-header-row">
      <label for="debug-log-content">{draft.debugTitle}</label>
      <div class="export-btn-row">
        <button
          type="button"
          class="inspector-text-btn"
          onclick={onRefreshDebug}
        >
          Refresh
        </button>
        <button
          type="button"
          id="cfg-debug-clear"
          class="inspector-text-btn"
          onclick={() => {
            onClearDebug();
            showSnack("Diagnostic logs cleared.", "INFO");
          }}
        >
          Clear
        </button>
        <button
          type="button"
          class="inspector-text-btn"
          onclick={async () => {
            try {
              await navigator.clipboard?.writeText(draft.debugText);
              showSnack("Copied to clipboard!");
            } catch {
              showSnack("Select and copy manually.", "INFO");
            }
          }}
        >
          Copy
        </button>
        <button
          type="button"
          id="cfg-debug-download"
          class="inspector-text-btn"
          onclick={async () => {
            await onDownload(
              `rity-debug-${getLocalTodayStr()}.json`,
              draft.debugText,
              "application/json",
            );
            showSnack("Diagnostic JSON downloaded!");
          }}
        >
          Download Debug JSON
        </button>
      </div>
    </div>
    <textarea
      id="debug-log-content"
      class="debug-log-textarea"
      rows={8}
      readonly
      value={draft.debugText}
    ></textarea>
  </div>
</div>

<style>
  .sync-hint {
    margin: 4px 0 0 24px;
    font-size: 11px;
    line-height: 1.4;
    color: var(--chat-text-muted);
  }

  .export-btn-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
  }

  .debug-log-textarea {
    width: 100%;
    min-height: 220px;
    font-family: var(--font-mono);
    font-size: 11px;
    line-height: 1.45;
    white-space: pre;
    background: var(--chat-bg);
    color: var(--chat-text-muted);
    border: 1px solid var(--chat-border);
    border-radius: 6px;
    padding: 10px;
    resize: vertical;
  }
</style>
