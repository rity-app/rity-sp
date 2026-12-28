<script lang="ts">
  import { formatFileSize } from "../attachments.ts";
  import { formatTokens } from "../models.ts";
  import { ui } from "../state.svelte.ts";
  import type { Attachment } from "../types.ts";

  interface Props {
    attachments: Attachment[];
    onRemove?: ((id: string) => void) | null;
    compact?: boolean;
  }

  let { attachments, onRemove = null, compact = false }: Props = $props();

  function buildTip(att: Attachment): string {
    const parts = [att.name || "file"];
    if (att.size) parts.push(formatFileSize(att.size));
    if (att.pageCount) {
      parts.push(`${att.pageCount} ${att.pageCount === 1 ? "page" : "pages"}`);
    }
    if (att.estimatedTokens) {
      parts.push(`~${att.estimatedTokens.toLocaleString()} tok`);
    }
    if (att.ephemeral) {
      parts.push("binary data not retained after reload");
    }
    return parts.join(" · ");
  }
</script>

{#if attachments.length > 0}
  <div class={compact ? "attachment-chips compact" : "attachment-chips"}>
    {#each attachments as att (att.id)}
      <div
        class="attachment-chip{att.ephemeral ? ' ephemeral' : ''}{att.kind
          ? ` kind-${att.kind}`
          : ''}"
        title={buildTip(att)}
      >
        {#if att.kind === "image" && att.dataUrl}
          <button
            type="button"
            class="attachment-thumb-btn"
            title="Click to zoom {att.name || 'image'}"
            aria-label="Zoom {att.name || 'image'}"
            onclick={(e) => {
              e.stopPropagation();
              ui.lightboxImage = {
                src: att.dataUrl || "",
                name: att.name || "image",
              };
            }}
          >
            <img
              class="attachment-thumb"
              src={att.dataUrl}
              alt={att.name || "image"}
            />
          </button>
        {:else}
          <span class="attachment-kind">
            {att.kind === "pdf" ? "PDF" : att.kind === "image" ? "IMG" : "DOC"}
          </span>
        {/if}
        <span class="attachment-name">{att.name || "file"}</span>
        {#if att.estimatedTokens > 0}
          <span class="attachment-tokens">
            ~{formatTokens(att.estimatedTokens)} tok
          </span>
        {/if}
        {#if onRemove}
          <button
            type="button"
            class="attachment-remove"
            title="Remove attachment"
            aria-label="Remove {att.name || 'attachment'}"
            onclick={(e) => {
              e.stopPropagation();
              onRemove(att.id);
            }}
          >
            &times;
          </button>
        {/if}
      </div>
    {/each}
  </div>
{/if}

<style>
  .attachment-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    align-items: center;
  }

  .attachment-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    max-width: 240px;
    padding: 3px 7px 3px 5px;
    border-radius: 6px;
    background: var(--chat-surface-hover);
    border: 1px solid var(--chat-border);
    font-size: 11px;
    color: var(--chat-text);
    line-height: 1.25;
  }

  .attachment-chip.ephemeral {
    opacity: 0.72;
    border-style: dashed;
  }

  .attachment-thumb-btn {
    padding: 0;
    margin: 0;
    border: none;
    background: transparent;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: zoom-in;
    flex-shrink: 0;
    border-radius: 3px;
  }

  .attachment-thumb {
    width: 20px;
    height: 20px;
    border-radius: 3px;
    object-fit: cover;
    flex-shrink: 0;
    border: 1px solid var(--chat-border-subtle);
  }

  .attachment-kind {
    font-family: var(--font-mono);
    font-size: 9px;
    font-weight: 700;
    padding: 1px 4px;
    border-radius: 3px;
    background: color-mix(in srgb, var(--chat-primary) 14%, transparent);
    color: var(--chat-primary);
    flex-shrink: 0;
  }

  .attachment-chip.kind-pdf .attachment-kind {
    background: rgba(248, 113, 113, 0.14);
    color: var(--chat-danger);
  }

  .attachment-chip.kind-image .attachment-kind {
    background: rgba(16, 185, 129, 0.14);
    color: var(--chat-accent);
  }

  .attachment-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: 500;
  }

  .attachment-tokens {
    font-family: var(--font-mono);
    font-size: 10px;
    color: var(--chat-text-dim);
    flex-shrink: 0;
  }

  .attachment-remove {
    background: none;
    border: none;
    color: var(--chat-text-dim);
    cursor: pointer;
    font-size: 13px;
    line-height: 1;
    padding: 0 2px;
    border-radius: 3px;
    flex-shrink: 0;
  }

  .attachment-remove:hover {
    color: var(--chat-danger);
    background: rgba(239, 68, 68, 0.12);
  }
</style>
