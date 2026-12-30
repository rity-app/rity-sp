<script lang="ts">
  import { getLocalTodayStr } from "../../date.ts";
  import { exportSessionsJson } from "../../sessions.ts";
  import { showSnack, ui } from "../../state.svelte.ts";
  import type { SettingsDraft } from "./types.ts";

  interface Props {
    draft: SettingsDraft;
    onDownload: (
      filename: string,
      content: string,
      mimeType: string,
    ) => Promise<void>;
    onImportFile: (file: File) => Promise<void>;
    onRefreshDebug: () => void;
    onClearDebug: () => void;
  }

  let {
    draft = $bindable(),
    onDownload,
    onImportFile,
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
      When off, chats stay local to this device (saves SuperSync storage space).
      Settings, skills and working memory still sync.
    </p>
  </div>

  <div class="settings-field">
    <div class="export-btn-row">
      <button
        type="button"
        id="cfg-export-sessions"
        class="btn-secondary"
        onclick={async () => {
          const json = exportSessionsJson(ui.conversations);
          await onDownload(
            `rity-sessions-${getLocalTodayStr()}.json`,
            json,
            "application/json",
          );
          showSnack("Sessions exported!");
        }}
      >
        Export (.json)
      </button>
      <button
        type="button"
        id="cfg-import-sessions"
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
            showSnack("Logs cleared.", "INFO");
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
            showSnack("Debug JSON downloaded!");
          }}
        >
          Download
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
