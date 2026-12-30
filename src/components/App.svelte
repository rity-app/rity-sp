<script lang="ts">
  import { untrack } from "svelte";
  import { estimateTokenCount } from "../config.ts";
  import { type AppControllerActions, ui } from "../state.svelte.ts";
  import ChatFeed from "./ChatFeed.svelte";
  import Composer from "./Composer.svelte";
  import HeaderTabs from "./HeaderTabs.svelte";
  import Inspector from "./Inspector.svelte";
  import Modal from "./Modal.svelte";
  import SettingsModal from "./SettingsModal.svelte";

  let { actions }: { actions: AppControllerActions } = $props();

  let memoryDraft = $state("");
  const memoryTokens = $derived(estimateTokenCount(memoryDraft));

  $effect(() => {
    if (ui.memoryModalOpen) {
      untrack(() => {
        memoryDraft = ui.workingMemory;
      });
    }
  });
</script>

<div class="app-shell">
  <HeaderTabs
    onNewConversation={actions.onNewConversation}
    onSwitchConversation={actions.onSwitchConversation}
    onCloseConversation={actions.onCloseConversation}
    onRenameConversation={actions.onRenameConversation}
  />

  <div class="workspace-body">
    <main class="main-column">
      <ChatFeed {actions} />
      <Composer
        onSend={actions.onSend}
        onStop={actions.onStop}
        onToggleMode={actions.onToggleMode}
      />
    </main>

    <Inspector
      onRefreshContext={actions.onRefreshContext}
      onCompact={actions.onCompact}
    />
  </div>

  <SettingsModal onImportConversations={actions.onImportConversations} />

  <datalist id="model-options">
    {#each ui.modelCatalog as m (m.id)}
      <option value={m.id}>{m.name}</option>
    {/each}
  </datalist>

  <Modal
    open={ui.memoryModalOpen}
    overlayId="memory-overlay"
    ariaLabel="Working Memory"
    onClose={() => {
      ui.memoryModalOpen = false;
    }}
  >
    <h3>Working Memory</h3>
    <div class="settings-field">
      <div class="field-header-row">
        <label for="memory-textarea">
          Persistent second system prompt (self-maintained by the assistant)
        </label>
        <span class="model-info">~{memoryTokens} tok</span>
      </div>
      <textarea
        id="memory-textarea"
        rows={8}
        bind:value={memoryDraft}
      ></textarea>
      <p class="model-info">
        Sent in the system prompt on every turn. Avoid storing sensitive IDs or
        financial numbers you do not want sent to your LLM provider.
      </p>
    </div>
    <div class="settings-actions">
      <button
        type="button"
        class="btn-cancel"
        onclick={() => {
          ui.memoryModalOpen = false;
        }}
      >
        Cancel
      </button>
      <button
        type="button"
        class="btn-save"
        onclick={() => {
          ui.memoryModalOpen = false;
          void actions.onSaveMemory(memoryDraft);
        }}
      >
        Save Memory
      </button>
    </div>
  </Modal>

  <Modal
    open={Boolean(ui.lightboxImage)}
    overlayId="image-lightbox-overlay"
    panelClass="lightbox-panel"
    ariaLabel={ui.lightboxImage?.name || "Image preview"}
    onClose={() => {
      ui.lightboxImage = null;
    }}
  >
    {#if ui.lightboxImage}
      <div class="lightbox-header">
        <span class="lightbox-title">{ui.lightboxImage.name}</span>
        <button
          type="button"
          class="btn-secondary"
          onclick={() => {
            ui.lightboxImage = null;
          }}
        >
          Close
        </button>
      </div>
      <div class="lightbox-body">
        <img
          class="lightbox-img"
          src={ui.lightboxImage.src}
          alt={ui.lightboxImage.name}
        />
      </div>
    {/if}
  </Modal>

  {#if ui.snack}
    <div class="toast-snack type-{ui.snack.type.toLowerCase()}">
      {ui.snack.msg}
    </div>
  {/if}
</div>

<style>
  .app-shell {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-height: 0;
    height: 100%;
    overflow: hidden;
  }

  .workspace-body {
    display: flex;
    flex: 1;
    min-height: 0;
    overflow: hidden;
  }

  .main-column {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-width: 0;
    height: 100%;
  }

  .toast-snack {
    position: fixed;
    bottom: 18px;
    left: 50%;
    transform: translateX(-50%);
    padding: 7px 14px;
    border-radius: 7px;
    font-size: 12px;
    font-weight: 500;
    background: var(--chat-surface-raised);
    color: var(--chat-text);
    border: 1px solid var(--chat-border-strong);
    box-shadow: 0 6px 24px rgba(0, 0, 0, 0.35);
    z-index: 200;
    pointer-events: none;
  }

  .toast-snack.type-error {
    border-color: var(--chat-danger);
    color: var(--chat-danger);
  }

  :global(dialog#image-lightbox-overlay.sp-native-dialog) {
    width: fit-content;
    max-width: min(94vw, 980px);
  }

  :global(.lightbox-panel) {
    max-width: min(94vw, 980px);
    width: auto;
    padding: 12px;
    background: var(--chat-surface-raised);
    border: 1px solid var(--chat-border-strong);
    border-radius: 10px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  .lightbox-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }

  .lightbox-title {
    font-size: 12.5px;
    font-weight: 600;
    color: var(--chat-text);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .lightbox-body {
    display: flex;
    align-items: center;
    justify-content: center;
    max-height: 78vh;
    overflow: auto;
  }

  .lightbox-img {
    max-width: 100%;
    max-height: 76vh;
    object-fit: contain;
    border-radius: 6px;
  }
</style>
