<script lang="ts">
  import IconPanelRight from "~icons/lucide/panel-right";
  import IconPlus from "~icons/lucide/plus";
  import IconSettings from "~icons/lucide/settings";
  import { openSettingsModal, setInspectorOpen, ui } from "../state.svelte.ts";

  interface Props {
    onNewConversation: () => void | Promise<void>;
    onSwitchConversation: (id: string) => void | Promise<void>;
    onCloseConversation: (id: string) => void | Promise<void>;
    onRenameConversation: (id: string, title: string) => void | Promise<void>;
  }

  let {
    onNewConversation,
    onSwitchConversation,
    onCloseConversation,
    onRenameConversation,
  }: Props = $props();

  const list = $derived(ui.conversations?.list || []);
  const activeId = $derived(ui.conversations?.activeId || null);

  let editingId = $state<string | null>(null);
  let draftTitle = $state("");
  let inputEl = $state<HTMLInputElement | null>(null);

  $effect(() => {
    if (editingId && inputEl) {
      inputEl.focus();
      inputEl.select();
    }
  });

  function commitRename(): void {
    const id = editingId;
    if (!id) return;
    const next = draftTitle;
    editingId = null;
    void onRenameConversation(id, next);
  }
</script>

<header class="header">
  <div class="header-brand" title="Rity">
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
    >
      <path
        d="M12 2L14.5 9.5L22 12L14.5 14.5L12 22L9.5 14.5L2 12L9.5 9.5L12 2Z"
      />
    </svg>
  </div>

  <div id="conv-tabs" class="conv-tabs">
    {#each list as conv (conv.id)}
      {const isActive = $derived(conv.id === activeId)}
      {const isEditing = $derived(editingId === conv.id)}
      <div
        role="tab"
        tabindex="0"
        aria-selected={isActive}
        class="conv-tab{isActive ? ' active' : ''}"
        onclick={() => {
          if (!isEditing) void onSwitchConversation(conv.id);
        }}
        onkeydown={(e) => {
          if (!isEditing && (e.key === "Enter" || e.key === " ")) {
            e.preventDefault();
            void onSwitchConversation(conv.id);
          }
        }}
      >
        {#if isEditing}
          <input
            bind:this={inputEl}
            type="text"
            class="conv-tab-rename-input"
            bind:value={draftTitle}
            maxlength={48}
            onclick={(e) => e.stopPropagation()}
            onkeydown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") {
                e.preventDefault();
                commitRename();
              } else if (e.key === "Escape") {
                editingId = null;
              }
            }}
            onblur={commitRename}
          />
        {:else}
          <span class="conv-tab-title">{conv.title || "Chat"}</span>
          {#if isActive}
            <button
              type="button"
              class="conv-tab-rename"
              title="Rename chat"
              aria-label="Rename chat"
              onclick={(e) => {
                e.stopPropagation();
                draftTitle = conv.title || "";
                editingId = conv.id;
              }}
            >
              &#9998;
            </button>
          {/if}
        {/if}
        {#if list.length > 1}
          <button
            type="button"
            class="conv-tab-close"
            title="Close tab"
            onclick={(e) => {
              e.stopPropagation();
              void onCloseConversation(conv.id);
            }}
          >
            &times;
          </button>
        {/if}
      </div>
    {/each}
  </div>

  <div class="header-actions">
    <button
      type="button"
      id="new-chat-btn"
      class="header-icon-btn"
      title="New Chat"
      onclick={() => void onNewConversation()}
    >
      <IconPlus width={15} height={15} aria-hidden="true" />
    </button>

    <button
      type="button"
      id="settings-btn"
      class="header-icon-btn"
      title="Settings"
      onclick={() => openSettingsModal("connection")}
    >
      <IconSettings width={15} height={15} aria-hidden="true" />
    </button>

    <button
      type="button"
      id="inspector-toggle-btn"
      class="inspector-toggle-btn{ui.inspectorOpen ? ' active' : ''}"
      title="Toggle Context Inspector"
      onclick={() => setInspectorOpen(!ui.inspectorOpen)}
    >
      <IconPanelRight width={14} height={14} aria-hidden="true" />
      <span>Inspector</span>
    </button>
  </div>
</header>

<style>
  .header {
    display: flex;
    align-items: center;
    padding: 0 12px;
    border-bottom: 1px solid var(--chat-border);
    background: var(--chat-surface);
    flex-shrink: 0;
    gap: 8px;
    height: 42px;
    user-select: none;
  }

  .header-brand {
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    color: var(--chat-primary);
  }

  .header-brand :global(svg) {
    width: 17px;
    height: 17px;
  }

  .conv-tabs {
    display: flex;
    align-items: center;
    gap: 3px;
    flex: 1;
    min-width: 0;
    overflow-x: auto;
    height: 100%;
    padding: 3px 0;
  }

  .conv-tab {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 4px 10px;
    background: transparent;
    border: 1px solid transparent;
    border-radius: 6px;
    color: var(--chat-text-muted);
    font-size: 11.5px;
    font-weight: 500;
    cursor: pointer;
    white-space: nowrap;
    max-width: 180px;
    transition: all 0.12s ease;
  }

  .conv-tab:hover {
    color: var(--chat-text);
    background: var(--chat-surface-hover);
  }

  .conv-tab.active {
    color: var(--chat-text);
    background: var(--chat-surface-raised);
    border-color: var(--chat-border);
  }

  .conv-tab-title {
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .conv-tab-rename {
    background: none;
    border: none;
    color: var(--chat-text-muted);
    cursor: pointer;
    font-size: 11px;
    line-height: 1;
    padding: 0 2px;
    border-radius: 3px;
    opacity: 0;
    transition:
      opacity 0.12s ease,
      color 0.12s ease;
  }

  .conv-tab.active:hover .conv-tab-rename,
  .conv-tab-rename:focus-visible {
    opacity: 0.75;
  }

  .conv-tab.active:hover .conv-tab-rename:hover,
  .conv-tab-rename:hover {
    opacity: 1;
    color: var(--chat-primary);
  }

  .conv-tab-rename-input {
    width: 110px;
    background: var(--chat-bg);
    color: var(--chat-text);
    border: 1px solid var(--chat-primary);
    border-radius: 4px;
    padding: 1px 5px;
    font-size: 11.5px;
    font-family: inherit;
  }

  .conv-tab-close {
    background: none;
    border: none;
    color: var(--chat-text-muted);
    cursor: pointer;
    font-size: 13px;
    line-height: 1;
    padding: 0 2px;
    border-radius: 3px;
    opacity: 0.6;
  }

  .conv-tab-close:hover {
    opacity: 1;
    color: var(--chat-danger);
  }

  .header-icon-btn {
    background: none;
    border: 1px solid transparent;
    color: var(--chat-text-muted);
    cursor: pointer;
    width: 28px;
    height: 28px;
    padding: 0;
    border-radius: 6px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    transition: all 0.12s ease;
  }

  .header-icon-btn :global(svg) {
    width: 15px;
    height: 15px;
    display: block;
  }

  .header-icon-btn:hover {
    color: var(--chat-text);
    background: var(--chat-surface-hover);
    border-color: var(--chat-border);
  }

  .header-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }

  .inspector-toggle-btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    background: transparent;
    border: 1px solid var(--chat-border);
    color: var(--chat-text-muted);
    cursor: pointer;
    padding: 4px 9px;
    border-radius: 6px;
    font-size: 11px;
    font-weight: 500;
    transition: all 0.12s ease;
  }

  .inspector-toggle-btn :global(svg) {
    width: 13px;
    height: 13px;
  }

  .inspector-toggle-btn:hover {
    color: var(--chat-text);
    background: var(--chat-surface-hover);
  }

  .inspector-toggle-btn.active {
    background: var(--chat-primary-dim);
    border-color: color-mix(in srgb, var(--chat-primary) 35%, transparent);
    color: var(--chat-primary);
  }

  @media (hover: none) {
    .conv-tab-rename {
      opacity: 0.65;
    }
  }

  @media (max-width: 520px) {
    .inspector-toggle-btn {
      padding: 4px 7px;
    }

    .inspector-toggle-btn span {
      display: none;
    }
  }
</style>
