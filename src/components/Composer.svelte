<script lang="ts">
  import IconArrowUp from "~icons/lucide/arrow-up";
  import IconPaperclip from "~icons/lucide/paperclip";
  import IconSquare from "~icons/lucide/square";
  import { getLlmMessages } from "../agent.ts";
  import {
    estimateDiscussionTokens,
    MAX_ATTACHMENTS_PER_MESSAGE,
    readFileAsAttachment,
  } from "../attachments.ts";
  import { formatModeLabel } from "../config.ts";
  import { formatTokens } from "../models.ts";
  import { getAllSkills } from "../skills.ts";
  import { setInspectorOpen, showSnack, ui } from "../state.svelte.ts";
  import AttachmentChips from "./AttachmentChips.svelte";

  interface Props {
    onSend: (text: string) => void | Promise<void>;
    onStop: () => void;
    onToggleMode: () => void;
  }

  let { onSend, onStop, onToggleMode }: Props = $props();

  let textareaEl = $state<HTMLTextAreaElement | null>(null);
  let fileInputEl = $state<HTMLInputElement | null>(null);
  let dragOver = $state(false);
  let slashIdx = $state(0);
  let lastEscAt = 0;
  let suppressNewlineUntil = 0;

  const slashQuery = $derived(
    ui.composerDraft.startsWith("/") && !ui.composerDraft.includes(" ")
      ? ui.composerDraft.toLowerCase()
      : null,
  );
  const slashMatches = $derived(
    slashQuery !== null
      ? getAllSkills(ui.config).filter((sk) =>
          sk.command.toLowerCase().startsWith(slashQuery),
        )
      : [],
  );

  $effect(() => {
    void ui.composerDraft;
    const ta = textareaEl;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${Math.min(ta.scrollHeight, 150)}px`;
  });

  $effect(() => {
    const onGlobalKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && ui.isProcessing) {
        const now = Date.now();
        if (now - lastEscAt < 800) {
          lastEscAt = 0;
          onStop();
        } else {
          lastEscAt = now;
          showSnack("Press Esc again to stop", "INFO");
        }
        return;
      }
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.shiftKey &&
        !e.altKey &&
        e.key.toLowerCase() === "b"
      ) {
        e.preventDefault();
        setInspectorOpen(!ui.inspectorOpen);
        return;
      }
      if (
        e.key === "Tab" &&
        e.shiftKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !ui.settingsOpen &&
        !ui.memoryModalOpen &&
        !ui.lightboxImage &&
        !ui.debugViewer
      ) {
        e.preventDefault();
        onToggleMode();
      }
    };
    window.addEventListener("keydown", onGlobalKeyDown);
    return () => window.removeEventListener("keydown", onGlobalKeyDown);
  });

  async function stageFiles(files: FileList | File[]): Promise<void> {
    const arr = Array.from(files || []);
    if (!arr.length) return;
    const current = ui.stagedAttachments.slice();
    for (const f of arr) {
      if (current.length >= MAX_ATTACHMENTS_PER_MESSAGE) {
        showSnack(
          `Maximum ${MAX_ATTACHMENTS_PER_MESSAGE} attachments per message`,
          "ERROR",
        );
        break;
      }
      try {
        const att = await readFileAsAttachment(f);
        current.push(att);
      } catch (err) {
        showSnack(
          err instanceof Error ? err.message : "Could not read file",
          "ERROR",
        );
      }
    }
    ui.stagedAttachments = current;
  }

  function triggerSend(): void {
    if (ui.isProcessing) {
      onStop();
      return;
    }
    const text = ui.composerDraft.trim();
    if (!text && ui.stagedAttachments.length === 0) return;
    ui.composerDraft = "";
    void onSend(text);
  }

  const sendWithEnter = $derived(ui.config?.sendWithEnter !== false);
  const shortModel = $derived(
    ui.config?.model
      ? ui.config.model.includes("/")
        ? ui.config.model.split("/").slice(1).join("/")
        : ui.config.model
      : "No model",
  );
  const displayTok = $derived.by(() => {
    const llmMsgs = getLlmMessages(ui.messages, {
      trimPriorHistory: ui.config?.trimPriorHistory !== false,
    });
    const estTokens = estimateDiscussionTokens(
      llmMsgs,
      ui.composerDraft,
      ui.stagedAttachments,
    ).total;
    return Math.max(ui.tokenStats.totalTokens || 0, estTokens);
  });
</script>

<div class="input-dock">
  {#if slashMatches.length > 0}
    <div id="slash-menu" class="slash-menu">
      {#each slashMatches as sk, idx (sk.command)}
        <button
          type="button"
          class="slash-item{idx === slashIdx ? ' active' : ''}"
          onmousedown={(e) => {
            e.preventDefault();
            ui.composerDraft = `${sk.command} `;
            slashIdx = 0;
            textareaEl?.focus();
          }}
        >
          <span class="slash-cmd">{sk.command}</span>
          <span class="slash-desc">{sk.description}</span>
        </button>
      {/each}
    </div>
  {/if}

  <form
    id="input-capsule"
    class="input-capsule{dragOver ? ' is-dragover' : ''}"
    onsubmit={(e) => {
      e.preventDefault();
    }}
    ondragover={(e) => {
      e.preventDefault();
      dragOver = true;
    }}
    ondragleave={() => {
      dragOver = false;
    }}
    ondrop={(e) => {
      e.preventDefault();
      dragOver = false;
      if (e.dataTransfer?.files?.length) {
        void stageFiles(e.dataTransfer.files);
      }
    }}
  >
    {#if ui.stagedAttachments.length > 0}
      <div id="staged-attachments" class="staged-attachments">
        <AttachmentChips
          attachments={ui.stagedAttachments}
          onRemove={(id) => {
            ui.stagedAttachments = ui.stagedAttachments.filter(
              (a) => a.id !== id,
            );
          }}
        />
      </div>
    {/if}

    <div class="input-area">
      <input
        bind:this={fileInputEl}
        id="file-input"
        type="file"
        class="hidden"
        multiple
        accept=".txt,.md,.markdown,.csv,.tsv,.json,.yaml,.yml,.xml,.html,.htm,.css,.js,.mjs,.ts,.tsx,.jsx,.py,.java,.c,.cpp,.h,.rs,.go,.rb,.sh,.sql,.log,.tex,.pdf,image/*"
        onchange={(e) => {
          const inp = e.currentTarget;
          if (inp.files?.length) {
            void stageFiles(inp.files);
            inp.value = "";
          }
        }}
      />
      <button
        type="button"
        id="attach-btn"
        class="attach-btn"
        title="Attach files (PDF, images, text, code)"
        aria-label="Attach files"
        onclick={() => fileInputEl?.click()}
      >
        <IconPaperclip width={16} height={16} aria-hidden="true" />
      </button>

      <textarea
        bind:this={textareaEl}
        id="input"
        rows={1}
        placeholder="Ask anything, drop files, or type / for skills…"
        value={ui.composerDraft}
        oninput={(e) => {
          const ta = e.currentTarget;
          let val = ta.value;
          if (suppressNewlineUntil > Date.now()) {
            suppressNewlineUntil = 0;
            if (val.endsWith("\n")) {
              val = val.slice(0, -1);
              ta.value = val;
            }
          }
          ui.composerDraft = val;
          slashIdx = 0;
        }}
        onpaste={(e) => {
          const files = e.clipboardData?.files;
          if (files && files.length > 0) {
            e.preventDefault();
            void stageFiles(files);
          }
        }}
        onkeydown={(e) => {
          if (slashMatches.length > 0) {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              slashIdx = (slashIdx + 1) % slashMatches.length;
              return;
            }
            if (e.key === "ArrowUp") {
              e.preventDefault();
              slashIdx =
                (slashIdx - 1 + slashMatches.length) % slashMatches.length;
              return;
            }
            if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
              const pick = slashMatches[slashIdx];
              if (pick) {
                e.preventDefault();
                e.stopPropagation();
                const nextVal = `${pick.command} `;
                suppressNewlineUntil = Date.now() + 100;
                ui.composerDraft = nextVal;
                if (textareaEl) {
                  textareaEl.value = nextVal;
                }
                slashIdx = 0;
                return;
              }
            }
          }
          if (e.key === "Enter" && !e.isComposing) {
            if (e.ctrlKey || e.metaKey || (sendWithEnter && !e.shiftKey)) {
              e.preventDefault();
              triggerSend();
            }
          }
        }}
      ></textarea>

      <button
        type="button"
        id="send"
        class="send-btn{ui.isProcessing ? ' stop' : ''}"
        title={
          ui.isProcessing
            ? "Stop (Esc Esc)"
            : sendWithEnter
              ? "Run (Enter · Shift+Enter for newline)"
              : "Run (Ctrl+Enter)"
        }
        onclick={triggerSend}
      >
        {#if ui.isProcessing}
          <span class="send-btn-label">Stop</span>
          <IconSquare
            width={12}
            height={12}
            fill="currentColor"
            aria-hidden="true"
          />
        {:else}
          <span class="send-btn-label">Run</span>
          <IconArrowUp width={14} height={14} aria-hidden="true" />
        {/if}
      </button>
    </div>

    <div class="status-footer">
      <div class="status-left">
        <button
          type="button"
          id="mode-indicator"
          class="mode-indicator {ui.currentMode}"
          title={
            ui.currentMode === "plan"
              ? "ASK (Supervised) — reads run freely, writes propose a Plan Diff card (Shift+Tab)"
              : "AUTO (Direct) — writes apply immediately with 1-click Undo (Shift+Tab)"
          }
          onclick={onToggleMode}
        >
          <span class="mode-dot"></span>
          <span id="mode-text">{formatModeLabel(ui.currentMode)}</span>
          <span class="mode-shortcut">&#8679;Tab</span>
        </button>

        <button
          type="button"
          id="footer-model-chip"
          class="footer-chip"
          title="Click to change model in Run Settings"
          onclick={() => setInspectorOpen(true, { tab: "run" })}
        >
          {shortModel}
        </button>
      </div>

      <div class="status-right">
        <button
          type="button"
          id="footer-token-chip"
          class="footer-chip subtle"
          title="Click to inspect Context & Cost"
          onclick={() => setInspectorOpen(true, { tab: "context" })}
        >
          {formatTokens(displayTok)} tok{ui.tokenStats.sessionCost !== null &&
          ui.tokenStats.sessionCost > 0
            ? ` · $${ui.tokenStats.sessionCost.toFixed(4)}`
            : ""}
        </button>
      </div>
    </div>
  </form>
</div>

<style>
  .input-dock {
    position: relative;
    padding: 8px 16px 12px;
    background: transparent;
    flex-shrink: 0;
    max-width: 860px;
    width: 100%;
    margin: 0 auto;
  }

  .input-capsule {
    background: var(--chat-surface);
    border: 1px solid var(--chat-border);
    border-radius: 8px;
    transition: border-color 0.15s ease;
    display: flex;
    flex-direction: column;
  }

  .input-capsule:focus-within {
    border-color: var(--chat-primary);
  }

  .input-capsule.is-dragover {
    border-color: var(--chat-primary);
    box-shadow: 0 0 0 2px
      color-mix(in srgb, var(--chat-primary) 22%, transparent);
    background: color-mix(in srgb, var(--chat-primary) 5%, transparent);
  }

  .slash-menu {
    position: absolute;
    bottom: 100%;
    left: 16px;
    right: 16px;
    background: var(--chat-surface-raised);
    border: 1px solid var(--chat-border-strong);
    border-radius: 8px;
    box-shadow: 0 -6px 20px rgba(0, 0, 0, 0.4);
    max-height: 200px;
    overflow-y: auto;
    z-index: 60;
    margin-bottom: 6px;
  }

  .slash-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    width: 100%;
    background: transparent;
    border: none;
    border-bottom: 1px solid var(--chat-border-subtle);
    color: inherit;
    font-family: inherit;
    text-align: left;
    padding: 7px 12px;
    cursor: pointer;
    font-size: 12px;
    transition: background 0.1s ease;
  }

  .slash-item:last-child {
    border-bottom: none;
  }

  .slash-item:hover,
  .slash-item.active {
    background: var(--chat-primary-dim);
  }

  .slash-cmd {
    font-weight: 600;
    color: var(--chat-primary);
    font-family: var(--font-mono);
    margin-right: 10px;
  }

  .slash-desc {
    color: var(--chat-text-muted);
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .staged-attachments {
    padding: 8px 10px 4px;
    border-bottom: 1px solid var(--chat-border-subtle);
  }

  .input-area {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 10px 8px 12px;
  }

  .attach-btn {
    width: 28px;
    height: 28px;
    padding: 0;
    flex-shrink: 0;
    border-radius: 6px;
    border: 1px solid transparent;
    background: transparent;
    color: var(--chat-text-muted);
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    transition:
      color 0.12s ease,
      background 0.12s ease,
      border-color 0.12s ease;
  }

  .attach-btn:hover {
    color: var(--chat-text);
    background: var(--chat-surface-active);
    border-color: var(--chat-border-subtle);
  }

  .attach-btn :global(svg) {
    width: 15px;
    height: 15px;
  }

  .input-area textarea {
    flex: 1;
    background: transparent;
    border: none;
    outline: none;
    box-shadow: none;
    -webkit-appearance: none;
    appearance: none;
    color: var(--chat-text);
    font-size: 13px;
    font-family: var(--font-sans);
    resize: none;
    min-height: 20px;
    max-height: 240px;
    line-height: 20px;
    padding: 1px 0;
    caret-color: var(--chat-primary);
  }

  #input:focus,
  #input:focus-visible {
    border: none;
    outline: none;
    box-shadow: none;
  }

  .input-area textarea::placeholder {
    color: var(--chat-text-dim);
  }

  .send-btn {
    height: 28px;
    padding: 0 9px;
    gap: 5px;
    flex-shrink: 0;
    border-radius: 6px;
    border: none;
    background: var(--chat-primary);
    color: var(--chat-on-primary);
    font-size: 11.5px;
    font-weight: 600;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    transition:
      transform 0.1s ease,
      background 0.15s ease;
  }

  .send-btn:hover:not(:disabled) {
    transform: scale(1.05);
    filter: brightness(1.08);
  }

  .send-btn.stop {
    background: rgba(239, 68, 68, 0.16);
    border: 1px solid var(--chat-danger);
    color: var(--chat-danger);
  }

  .send-btn.stop:hover {
    background: rgba(239, 68, 68, 0.28);
  }

  .send-btn:disabled {
    opacity: 0.35;
    cursor: not-allowed;
  }

  .send-btn :global(svg) {
    width: 14px;
    height: 14px;
  }

  .status-footer {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 4px 10px 6px;
    border-top: 1px solid var(--chat-border-subtle);
    color: var(--chat-text-muted);
    font-size: 10.5px;
    gap: 8px;
    user-select: none;
  }

  .status-left,
  .status-right {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .mode-indicator {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-family: var(--font-mono);
    font-size: 10px;
    font-weight: 700;
    padding: 2px 7px;
    border-radius: 4px;
    background: var(--chat-surface-hover);
    border: 1px solid var(--chat-border);
    cursor: pointer;
    transition: all 0.12s ease;
  }

  .mode-indicator:hover {
    background: var(--chat-surface-active);
  }

  .mode-indicator .mode-dot {
    width: 5px;
    height: 5px;
    border-radius: 50%;
  }

  .mode-indicator.build {
    color: var(--chat-accent);
    border-color: rgba(16, 185, 129, 0.3);
  }

  .mode-indicator.build .mode-dot {
    background: var(--chat-accent);
  }

  .mode-indicator.plan {
    color: var(--chat-plan);
    border-color: color-mix(in srgb, var(--chat-plan) 35%, transparent);
  }

  .mode-indicator.plan .mode-dot {
    background: var(--chat-plan);
  }

  .mode-shortcut {
    font-weight: 400;
    color: var(--chat-text-muted);
    font-size: 9.5px;
  }

  .footer-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    background: transparent;
    border: 1px solid transparent;
    color: var(--chat-text-muted);
    font-family: var(--font-mono);
    font-size: 10.5px;
    padding: 2px 7px;
    border-radius: 5px;
    cursor: pointer;
    max-width: 240px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    transition:
      color 0.12s ease,
      background 0.12s ease,
      border-color 0.12s ease;
  }

  .footer-chip:hover {
    color: var(--chat-text);
    background: var(--chat-surface-hover);
    border-color: var(--chat-border);
  }

  .footer-chip.subtle {
    color: var(--chat-text-dim);
    font-size: 10px;
  }

  .footer-chip.subtle:hover {
    color: var(--chat-text-muted);
  }
</style>
