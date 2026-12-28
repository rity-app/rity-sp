<script lang="ts">
  import type { Snippet } from "svelte";

  interface Props {
    open: boolean;
    ariaLabel: string;
    overlayId?: string;
    panelClass?: string;
    onClose: () => void;
    children: Snippet;
  }

  let {
    open,
    ariaLabel,
    overlayId,
    panelClass = "settings-panel",
    onClose,
    children,
  }: Props = $props();

  let dialogEl = $state<HTMLDialogElement | null>(null);

  $effect(() => {
    const el = dialogEl;
    if (!el) return;
    if (open) {
      if (!el.open) {
        if (typeof el.showModal === "function") {
          el.showModal();
        } else {
          el.setAttribute("open", "");
        }
      }
    } else if (el.open || el.hasAttribute("open")) {
      if (typeof el.close === "function") {
        el.close();
      } else {
        el.removeAttribute("open");
      }
    }
  });
</script>

{#if open}
  <dialog
    bind:this={dialogEl}
    id={overlayId}
    class="sp-native-dialog"
    aria-label={ariaLabel}
    oncancel={(e) => {
      e.preventDefault();
      onClose();
    }}
    onclick={(e) => {
      if (e.target === dialogEl) onClose();
    }}
  >
    <div class={panelClass}>
      {@render children()}
    </div>
  </dialog>
{/if}

<style>
  .sp-native-dialog {
    margin: auto;
    padding: 0;
    border: none;
    background: transparent;
    color: inherit;
    max-width: min(92vw, 560px);
    width: min(92vw, 540px);
    max-height: 88vh;
    overflow: visible;
  }

  .sp-native-dialog::backdrop {
    background: rgba(0, 0, 0, 0.65);
    backdrop-filter: blur(2px);
  }
</style>
