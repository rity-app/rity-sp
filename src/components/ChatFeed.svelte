<script lang="ts">
  import IconCopy from "~icons/lucide/copy";
  import IconMoreVertical from "~icons/lucide/more-vertical";
  import IconPencil from "~icons/lucide/pencil";
  import IconRotateCcw from "~icons/lucide/rotate-ccw";
  import { formatTokens } from "../models.ts";
  import { getAllSkills } from "../skills.ts";
  import {
    type ChatFeedActions,
    openSettingsModal,
    ui,
  } from "../state.svelte.ts";
  import type { ChatMessage, TurnMeta, TurnStep } from "../types.ts";
  import AttachmentChips from "./AttachmentChips.svelte";
  import MarkdownBody from "./MarkdownBody.svelte";
  import PlanDiffCard from "./PlanDiffCard.svelte";
  import TurnTimeline from "./TurnTimeline.svelte";

  let { actions }: { actions: ChatFeedActions } = $props();

  let containerEl = $state<HTMLDivElement | null>(null);
  let userScrolledUp = $state(false);
  let editingIdx = $state<number | null>(null);
  let editDraft = $state("");
  let editEl = $state<HTMLTextAreaElement | null>(null);
  let openMenuIdx = $state<number | null>(null);

  const showThoughts = $derived(ui.config?.showThoughts !== false);
  const showToolCalls = $derived(ui.config?.showToolCalls !== false);
  const featuredSkills = $derived(
    getAllSkills(ui.config)
      .filter((s) => s.command !== "/compact")
      .slice(0, 4),
  );

  const lastUserIdx = $derived.by(() => {
    for (let i = ui.messages.length - 1; i >= 0; i--) {
      if (ui.messages[i]?.role === "user") return i;
    }
    return -1;
  });

  $effect(() => {
    if (editingIdx !== null && editEl) {
      editEl.focus();
      const len = editEl.value.length;
      editEl.setSelectionRange(len, len);
    }
  });

  $effect(() => {
    void ui.messages.length;
    void ui.streamingRun?.partialMarkdown;
    void ui.streamingRun?.partialReasoning;
    void ui.streamingRun?.steps.length;
    void ui.thinkingLabel;
    void ui.errorBanner;
    const el = containerEl;
    if (!el || userScrolledUp) return;
    el.scrollTop = el.scrollHeight;
  });

  let lastHandledScrollSeq = 0;

  $effect(() => {
    const seq = ui.scrollToBottomSeq;
    const el = containerEl;
    if (!el || seq <= lastHandledScrollSeq) return;
    lastHandledScrollSeq = seq;
    userScrolledUp = false;
    el.scrollTop = el.scrollHeight;
  });

  function scrollToBottom(): void {
    const el = containerEl;
    userScrolledUp = false;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }

  function formatFooterMeta(meta: TurnMeta | null | undefined): string[] {
    if (!meta) return [];
    const parts: string[] = [];
    if (meta.model) {
      const shortModel = meta.model.includes("/")
        ? meta.model.split("/").slice(1).join("/")
        : meta.model;
      parts.push(shortModel);
    }
    const inTok = meta.promptTokens || 0;
    const outTok = meta.completionTokens || 0;
    if (inTok > 0 || outTok > 0) {
      let tokStr = `${formatTokens(inTok)} in / ${formatTokens(outTok)} out`;
      if (meta.reasoningTokens && meta.reasoningTokens > 0) {
        tokStr += ` (${formatTokens(meta.reasoningTokens)} think)`;
      }
      if (meta.cachedTokens && meta.cachedTokens > 0) {
        tokStr += ` · ${formatTokens(meta.cachedTokens)} cached`;
      }
      parts.push(tokStr);
    }
    if (
      meta.cost !== null &&
      meta.cost !== undefined &&
      Number.isFinite(meta.cost)
    ) {
      parts.push(`$${meta.cost.toFixed(4)}`);
    }
    return parts;
  }

  function normalizeSteps(msg: ChatMessage): TurnStep[] {
    if (Array.isArray(msg.steps) && msg.steps.length > 0) return msg.steps;
    if (msg.reasoning) {
      return [
        {
          type: "thought",
          text: msg.reasoning,
          ms: msg.meta?.thinkingMs || 0,
        },
      ];
    }
    return [];
  }

  function rawTextOf(msg: ChatMessage): string {
    return msg.role === "user"
      ? msg.displayContent || msg.content || ""
      : msg.content || "(No response)";
  }

  function formatTime(ts: number | undefined): string {
    return (ts ? new Date(ts) : new Date()).toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
    });
  }
</script>

<svelte:window
  onclick={() => {
    openMenuIdx = null;
  }}
  onkeydown={(e) => {
    if (e.key === "Escape" && openMenuIdx !== null) {
      openMenuIdx = null;
    }
  }}
/>

<div class="chat-stage">
  <div
    id="chat-container"
    class="chat-container"
    bind:this={containerEl}
    onscroll={() => {
      const el = containerEl;
      if (!el) return;
      userScrolledUp = el.scrollHeight - el.scrollTop - el.clientHeight > 120;
    }}
  >
    {#if ui.messages.length === 0 && !ui.streamingRun && !ui.thinkingLabel}
      {#if ui.configWarning}
        <div class="config-warning">
          <h3 class="config-warning-title">Set up Rity</h3>
          <p>
            Connect a provider in Settings to start planning and editing tasks:
          </p>
          <ol class="config-warning-steps">
            <li>
              Get a free or pay-as-you-go API key from
              <a
                href="https://openrouter.ai/keys"
                target="_blank"
                rel="noopener noreferrer"
              >
                OpenRouter
              </a>
              or
              <a
                href="https://aistudio.google.com/apikey"
                target="_blank"
                rel="noopener noreferrer"
              >
                Google AI Studio
              </a>
              — or choose <strong>Custom / Ollama</strong> locally (no key
              needed).
            </li>
            <li>Open Settings, pick your provider, and paste your key.</li>
            <li>Select a model and save to start chatting.</li>
          </ol>
          <button
            type="button"
            class="btn-save config-warning-btn"
            onclick={() => openSettingsModal("connection")}
          >
            Open Settings
          </button>
        </div>
      {:else}
        <div class="welcome">
          <div class="welcome-badge">
            <svg
              aria-hidden="true"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2"
              width="13"
              height="13"
            >
              <path
                d="M12 2L14.5 9.5L22 12L14.5 14.5L12 22L9.5 14.5L2 12L9.5 9.5L12 2Z"
              />
            </svg>
            <span>Rity</span>
          </div>
          <h2 class="welcome-title">What are you working on?</h2>
          <p class="welcome-subtitle">
            Schedule tasks, break down projects, and plan your day directly in
            Super Productivity.
          </p>
          <div class="welcome-grid">
            {#each featuredSkills as sk (sk.command)}
              <button
                type="button"
                class="welcome-card"
                onclick={() => void actions.onSendQuickPrompt(sk.command)}
              >
                <div class="welcome-card-header">
                  <span class="welcome-card-cmd">{sk.command}</span>
                  <span
                    class="welcome-card-tag {sk.mode === 'build'
                      ? 'build'
                      : 'plan'}"
                  >
                    {sk.mode === "build" ? "AUTO" : "ASK"}
                  </span>
                </div>
                <div class="welcome-card-desc">{sk.description}</div>
              </button>
            {/each}
          </div>
          <div class="welcome-hint">
            Press <kbd>Shift</kbd> + <kbd>Tab</kbd> to switch between
            <strong>ASK</strong> (supervised) and <strong>AUTO</strong>
            (direct) permissions
          </div>
          <p class="welcome-ai-notice">
            AI-powered assistant using your configured model — review proposed
            actions before applying.
          </p>
        </div>
      {/if}
    {/if}

    {#each ui.messages as m, idx (`msg_${idx}_${m?.timestamp || idx}`)}
      {#if
        m &&
        (m.role === "user" ||
          (m.role === "assistant" && (m.content || !m.tool_calls)))
      }
        {@const rawText = rawTextOf(m)}
        {@const hasText = String(rawText).trim().length > 0}
        {@const isEditing = editingIdx === idx}
        {@const footerParts =
          m.role === "assistant" ? formatFooterMeta(m.meta) : []}
        <div class="msg-wrapper">
          {#if m.isCompactDigest}
            <div class="compact-divider" role="separator">
              <span>
                ▲ Everything above this line is excluded from AI context
              </span>
            </div>
            <div class="compact-summary-card">
              <div class="compact-summary-header">
                <div class="compact-summary-meta">
                  <span class="compact-summary-badge">
                    ACTIVE CONTEXT SUMMARY
                  </span>
                  <span class="compact-summary-hint">
                    Sent to the AI in place of earlier messages
                  </span>
                </div>
                {#if m.timestamp}
                  <span class="msg-time">{formatTime(m.timestamp)}</span>
                {/if}
              </div>
              <MarkdownBody
                text={rawText.replace(
                  /^\*\*\[Active Context Digest\]\*\*\n?/,
                  "",
                )}
                className="compact-summary-body md-body"
              />
            </div>
          {:else}
            <div
              class="message {m.role}{m.compacted ? ' compacted' : ''}{isEditing
                ? ' is-editing'
                : ''}"
            >
              <div class="turn-header">
                <div class="turn-meta-left">
                  <span class="turn-role {m.role}">
                    <span class="turn-role-dot"></span>
                    <span>{m.role === "assistant" ? "Model" : "User"}</span>
                  </span>
                  <span class="msg-time">{formatTime(m.timestamp)}</span>
                </div>

                <div class="turn-actions">
                  <button
                    type="button"
                    class="turn-icon-btn"
                    title="Edit message"
                    aria-label="Edit message"
                    onclick={(e) => {
                      e.stopPropagation();
                      editDraft = rawText;
                      editingIdx = idx;
                    }}
                  >
                    <IconPencil width={13} height={13} aria-hidden="true" />
                  </button>

                  <button
                    type="button"
                    class="turn-icon-btn"
                    title="Rerun from here (deletes below)"
                    aria-label="Rerun from here (deletes below)"
                    onclick={(e) => {
                      e.stopPropagation();
                      void actions.onRerunMessage(idx);
                    }}
                  >
                    <IconRotateCcw width={13} height={13} aria-hidden="true" />
                  </button>

                  <button
                    type="button"
                    class="turn-icon-btn"
                    title="Copy markdown"
                    aria-label="Copy markdown"
                    onclick={(e) => {
                      e.stopPropagation();
                      void actions.onCopyMessage(idx, rawText);
                    }}
                  >
                    <IconCopy width={13} height={13} aria-hidden="true" />
                  </button>

                  <div class="msg-menu-wrap">
                    <button
                      type="button"
                      class="msg-menu-btn"
                      aria-label="More actions"
                      title="More actions"
                      aria-expanded={openMenuIdx === idx}
                      aria-haspopup="menu"
                      onclick={(e) => {
                        e.stopPropagation();
                        openMenuIdx = openMenuIdx === idx ? null : idx;
                      }}
                    >
                      <IconMoreVertical
                        width={14}
                        height={14}
                        aria-hidden="true"
                      />
                    </button>
                    {#if openMenuIdx === idx}
                      <div class="msg-menu open" role="menu">
                        <button
                          type="button"
                          class="msg-menu-item danger"
                          role="menuitem"
                          onclick={(e) => {
                            e.stopPropagation();
                            openMenuIdx = null;
                            void actions.onDeleteMessage(idx);
                          }}
                        >
                          Delete message
                        </button>
                        <button
                          type="button"
                          class="msg-menu-item danger"
                          role="menuitem"
                          onclick={(e) => {
                            e.stopPropagation();
                            openMenuIdx = null;
                            void actions.onDeleteBelow(idx);
                          }}
                        >
                          Delete from here
                        </button>
                      </div>
                    {/if}
                  </div>
                </div>
              </div>

              {#if m.role === "assistant"}
                <TurnTimeline
                  steps={normalizeSteps(m)}
                  {showThoughts}
                  {showToolCalls}
                  onRevertStep={actions.onRevertStep}
                  onUndoSuccess={actions.onUndoSuccess}
                  onMarkStepReverted={(stepIdx) =>
                    actions.onMarkStepReverted?.(idx, stepIdx)
                  }
                  onSelectTask={actions.onSelectTask ?? null}
                />
              {/if}

              {#if
                m.role === "user" && m.attachments && m.attachments.length > 0
              }
                <div class="msg-attachments">
                  <AttachmentChips attachments={m.attachments} compact={true} />
                </div>
              {/if}

              {#if isEditing}
                <div class="msg-edit-box">
                  <textarea
                    bind:this={editEl}
                    class="msg-edit-textarea"
                    rows={2}
                    bind:value={editDraft}
                    onkeydown={(e) => {
                      if (e.key === "Escape") {
                        e.preventDefault();
                        editingIdx = null;
                      } else if (
                        e.key === "Enter" &&
                        (e.ctrlKey || e.metaKey)
                      ) {
                        e.preventDefault();
                        const val = editDraft;
                        editingIdx = null;
                        if (m.role === "user") {
                          void actions.onEditAndRerun(idx, val);
                        } else {
                          void actions.onEditMessage(idx, val);
                        }
                      }
                    }}
                  ></textarea>
                  <div class="msg-edit-actions">
                    <span class="msg-edit-hint">
                      {m.role === "user"
                        ? "Ctrl+Enter to save & rerun · Esc to cancel"
                        : "Ctrl+Enter to save · Esc to cancel"}
                    </span>
                    <div class="msg-edit-btns">
                      <button
                        type="button"
                        class="btn-cancel"
                        onclick={() => {
                          editingIdx = null;
                        }}
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        class="btn-secondary"
                        onclick={() => {
                          const val = editDraft;
                          editingIdx = null;
                          void actions.onEditMessage(idx, val);
                        }}
                      >
                        Save
                      </button>
                      {#if m.role === "user"}
                        <button
                          type="button"
                          class="btn-save"
                          onclick={() => {
                            const val = editDraft;
                            editingIdx = null;
                            void actions.onEditAndRerun(idx, val);
                          }}
                        >
                          Save &amp; Rerun
                        </button>
                      {/if}
                    </div>
                  </div>
                </div>
              {:else if m.role === "assistant"}
                <MarkdownBody text={rawText} className="msg-bubble md-body" />
              {:else}
                <div class={hasText ? "msg-bubble" : "msg-bubble hidden"}>
                  {hasText ? rawText : ""}
                </div>
              {/if}

              {#if m.role === "assistant" && m.proposal}
                <div class="plan-diff-host">
                  {#key m.proposal.id}
                    <PlanDiffCard
                      proposal={m.proposal}
                      {...actions.proposalHandlers}
                    />
                  {/key}
                </div>
              {/if}

              {#if footerParts.length > 0}
                <div class="msg-footer">
                  <span class="msg-usage">{footerParts.join(" · ")}</span>
                </div>
              {/if}
            </div>
          {/if}
        </div>
      {/if}
    {/each}

    {#if ui.streamingRun}
      <div class="message assistant streaming">
        <div class="turn-header">
          <div class="turn-meta-left">
            <span class="turn-role assistant">
              <span class="turn-role-dot"></span>
              <span>Model</span>
            </span>
          </div>
        </div>
        <TurnTimeline
          steps={ui.streamingRun.steps}
          {showThoughts}
          {showToolCalls}
          liveThought={
            ui.streamingRun.partialReasoning
              ? {
                  text: ui.streamingRun.partialReasoning,
                  ms: ui.streamingRun.thinkingMs,
                  isActive: ui.streamingRun.isThinkingActive,
                }
              : null
          }
          liveStatus={ui.streamingRun.liveStatus}
          onRevertStep={actions.onRevertStep}
          onUndoSuccess={actions.onUndoSuccess}
          onSelectTask={actions.onSelectTask ?? null}
        />
        {#if ui.streamingRun.partialMarkdown}
          <MarkdownBody
            text={ui.streamingRun.partialMarkdown}
            className="msg-bubble md-body"
          />
        {/if}
      </div>
    {/if}

    {#if !ui.streamingRun && ui.thinkingLabel}
      <div class="message assistant thinking">
        <span class="thinking-pulse"></span>
        <span class="thinking-label">{ui.thinkingLabel}</span>
      </div>
    {/if}

    {#if ui.errorBanner}
      <div class="error-banner" role="alert">
        <span>{ui.errorBanner}</span>
        <div class="error-banner-actions">
          {#if lastUserIdx >= 0 && !ui.isProcessing}
            <button
              type="button"
              class="error-retry-btn"
              onclick={() => {
                ui.errorBanner = null;
                void actions.onRerunMessage(lastUserIdx);
              }}
            >
              Retry
            </button>
          {/if}
          <button
            type="button"
            class="inspector-text-btn"
            onclick={() => {
              ui.errorBanner = null;
            }}
          >
            Dismiss
          </button>
        </div>
      </div>
    {/if}
  </div>

  {#if userScrolledUp && (ui.streamingRun || ui.messages.length > 0)}
    <button type="button" class="scroll-to-new-btn" onclick={scrollToBottom}>
      &#8595; Jump to bottom
    </button>
  {/if}
</div>

<style>
  .chat-stage {
    position: relative;
    flex: 1;
    min-height: 0;
    min-width: 0;
    max-width: 100%;
    display: flex;
    flex-direction: column;
  }

  .chat-container {
    flex: 1;
    overflow-y: auto;
    overflow-x: hidden;
    min-width: 0;
    max-width: 860px;
    width: 100%;
    padding: 16px 20px;
    margin: 0 auto;
  }

  .msg-wrapper {
    min-width: 0;
    max-width: 100%;
  }

  .welcome {
    text-align: center;
    padding: 24px 12px;
    color: var(--chat-text-muted);
    max-width: 620px;
    margin: 0 auto;
  }

  .welcome-badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 10px;
    border-radius: 12px;
    background: var(--chat-primary-dim);
    border: 1px solid color-mix(in srgb, var(--chat-primary) 25%, transparent);
    color: var(--chat-primary);
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.2px;
    margin-bottom: 10px;
  }

  .welcome-title {
    font-size: 19px;
    font-weight: 600;
    color: var(--chat-text);
    margin-bottom: 6px;
    letter-spacing: -0.02em;
  }

  .welcome-subtitle {
    font-size: 12.5px;
    color: var(--chat-text-muted);
    line-height: 1.5;
  }

  .welcome-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
    gap: 10px;
    margin-top: 14px;
    text-align: left;
  }

  .welcome-card {
    background: var(--chat-surface);
    border: 1px solid var(--chat-border);
    border-radius: 8px;
    padding: 11px 13px;
    cursor: pointer;
    text-align: left;
    width: 100%;
    font: inherit;
    transition: all 0.12s ease;
  }

  .welcome-card:hover {
    background: var(--chat-surface-raised);
    border-color: color-mix(in srgb, var(--chat-primary) 35%, transparent);
    transform: translateY(-1px);
  }

  .welcome-card-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 5px;
  }

  .welcome-card-cmd {
    font-family: var(--font-mono);
    font-weight: 600;
    color: var(--chat-primary);
    font-size: 12.5px;
  }

  .welcome-card-desc {
    font-size: 11.5px;
    color: var(--chat-text-muted);
    line-height: 1.4;
  }

  .welcome-hint {
    margin-top: 20px;
    font-size: 11px;
    color: var(--chat-text-dim);
  }

  .welcome-hint kbd {
    font-family: var(--font-mono);
    background: var(--chat-surface-active);
    border: 1px solid var(--chat-border);
    border-radius: 3px;
    padding: 1px 4px;
    font-size: 10px;
  }

  .welcome-ai-notice {
    margin-top: 8px;
    font-size: 10.5px;
    line-height: 1.4;
    color: var(--chat-text-dim);
  }

  .config-warning {
    text-align: center;
    padding: 36px 20px;
    max-width: 520px;
    margin: 0 auto;
  }

  .config-warning-title {
    font-size: 16px;
    font-weight: 600;
    color: var(--chat-text);
    margin: 0 0 8px;
  }

  .config-warning p {
    font-size: 13px;
    color: var(--chat-text-muted);
    line-height: 1.5;
  }

  .config-warning-steps {
    text-align: left;
    margin: 12px auto 14px;
    padding-left: 20px;
    font-size: 12.5px;
    line-height: 1.6;
    color: var(--chat-text-muted);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  .config-warning-steps a {
    color: var(--chat-primary);
    text-decoration: underline;
  }

  .config-warning-btn {
    margin-top: 8px;
  }

  .message {
    width: 100%;
    min-width: 0;
    max-width: min(820px, 100%);
    margin: 0 auto 12px;
    display: flex;
    flex-direction: column;
    align-items: stretch;
    padding: 10px 14px 12px;
    border-radius: 10px;
    border: 1px solid transparent;
    transition:
      background 0.14s ease,
      border-color 0.14s ease;
  }

  .message:hover {
    border-color: var(--chat-border-subtle);
  }

  .message.user {
    background: var(--chat-surface-hover);
    border-color: var(--chat-border-subtle);
  }

  .message.assistant {
    background: transparent;
  }

  .message.compacted {
    opacity: 0.72;
  }

  .message.is-editing {
    background: var(--chat-surface);
    border-color: color-mix(in srgb, var(--chat-primary) 45%, transparent);
  }

  .message.is-editing .turn-actions {
    display: none;
  }

  .msg-bubble,
  .message :global(.msg-bubble) {
    width: 100%;
    min-width: 0;
    max-width: 100%;
    font-size: 13.5px;
    line-height: 1.62;
    overflow-wrap: anywhere;
    word-break: break-word;
  }

  .message.user .msg-bubble {
    white-space: pre-wrap;
    background: transparent;
    color: var(--chat-user-text);
    border: none;
    border-radius: 0;
    padding: 2px 0 0;
  }

  .message.assistant :global(.msg-bubble) {
    overflow-x: auto;
    background: transparent;
    border: none;
    padding: 2px 0 0;
    color: var(--chat-text);
  }

  .msg-attachments {
    margin: 2px 0 6px;
  }

  .turn-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 6px;
    min-height: 22px;
  }

  .turn-meta-left {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .turn-role {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.02em;
    color: var(--chat-text-muted);
    user-select: none;
  }

  .turn-role-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--chat-text-dim);
  }

  .turn-role.user .turn-role-dot {
    background: var(--chat-plan);
  }

  .turn-role.assistant .turn-role-dot {
    background: var(--chat-primary);
  }

  .msg-time {
    font-family: var(--font-mono);
    font-size: 10px;
    color: var(--chat-text-dim);
    margin-top: 0;
    padding: 0 2px;
    font-variant-numeric: tabular-nums;
  }

  .turn-actions {
    display: flex;
    align-items: center;
    gap: 2px;
    opacity: 0;
    transition: opacity 0.12s ease;
  }

  .message:hover .turn-actions,
  .message:focus-within .turn-actions,
  .turn-actions:has(.msg-menu.open) {
    opacity: 1;
  }

  @media (hover: none) {
    .turn-actions {
      opacity: 0.65;
    }
  }

  .turn-icon-btn {
    background: transparent;
    border: 1px solid transparent;
    color: var(--chat-text-muted);
    width: 24px;
    height: 22px;
    border-radius: 5px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    transition:
      color 0.12s ease,
      background 0.12s ease,
      border-color 0.12s ease;
  }

  .turn-icon-btn :global(svg) {
    width: 13px;
    height: 13px;
  }

  .turn-icon-btn:hover {
    color: var(--chat-text);
    background: var(--chat-surface-hover);
    border-color: var(--chat-border);
  }

  .msg-menu-wrap {
    position: relative;
    display: inline-flex;
    align-items: center;
  }

  .msg-menu-btn {
    background: transparent;
    border: 1px solid transparent;
    color: var(--chat-text-muted);
    width: 24px;
    height: 22px;
    border-radius: 5px;
    font-size: 14px;
    line-height: 1;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    transition:
      color 0.12s ease,
      background 0.12s ease,
      border-color 0.12s ease;
  }

  .msg-menu-btn:hover {
    color: var(--chat-text);
    background: var(--chat-surface-hover);
    border-color: var(--chat-border);
  }

  .msg-menu {
    display: none;
    position: absolute;
    top: calc(100% + 4px);
    right: 0;
    min-width: 148px;
    background: var(--chat-surface-raised);
    border: 1px solid var(--chat-border-strong);
    border-radius: 7px;
    padding: 4px;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
    z-index: 40;
    flex-direction: column;
    gap: 2px;
  }

  .msg-menu.open {
    display: flex;
  }

  .msg-menu-item {
    background: transparent;
    border: none;
    color: var(--chat-text);
    font-size: 11.5px;
    text-align: left;
    padding: 5px 8px;
    border-radius: 5px;
    cursor: pointer;
    white-space: nowrap;
    transition: background 0.1s ease;
  }

  .msg-menu-item:hover {
    background: var(--chat-surface-active);
  }

  .msg-menu-item.danger {
    color: var(--chat-danger);
  }

  .msg-menu-item.danger:hover {
    background: var(--chat-danger-dim);
    color: var(--chat-danger);
  }

  .msg-edit-box {
    width: 100%;
    display: flex;
    flex-direction: column;
    gap: 8px;
    margin-top: 2px;
  }

  .msg-edit-textarea {
    width: 100%;
    padding: 8px 10px;
    background: var(--chat-bg);
    border: 1px solid var(--chat-border-strong);
    border-radius: 7px;
    color: var(--chat-text);
    font-size: 13px;
    font-family: var(--font-sans);
    line-height: 1.55;
    resize: vertical;
    transition: border-color 0.12s ease;
  }

  .msg-edit-textarea:focus {
    border-color: var(--chat-primary);
  }

  .msg-edit-actions {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }

  .msg-edit-hint {
    font-size: 10.5px;
    color: var(--chat-text-dim);
  }

  .msg-edit-btns {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .msg-edit-actions button {
    padding: 5px 11px;
    border-radius: 6px;
    font-size: 11.5px;
    cursor: pointer;
  }

  .msg-footer {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-top: 8px;
  }

  .msg-usage {
    font-family: var(--font-mono);
    font-size: 10px;
    color: var(--chat-text-dim);
    background: transparent;
    border: none;
    padding: 0;
    cursor: default;
    transition: color 0.12s ease;
  }

  .msg-usage:hover {
    color: var(--chat-text-muted);
  }

  .message.assistant.thinking {
    display: inline-flex;
    flex-direction: row;
    align-items: center;
    gap: 8px;
    padding: 6px 12px;
    background: var(--chat-surface);
    border: 1px solid var(--chat-border);
    border-radius: 6px;
    font-size: 12px;
    color: var(--chat-text-muted);
    margin: 4px 0 12px 0;
    width: fit-content;
  }

  .thinking-label {
    font-family: var(--font-mono);
    font-size: 11px;
  }

  .error-banner {
    display: flex;
    align-items: center;
    justify-content: center;
    flex-wrap: wrap;
    gap: 10px;
    padding: 7px 12px;
    background: var(--chat-danger-dim);
    border: 1px solid rgba(239, 68, 68, 0.3);
    border-radius: 7px;
    margin: 4px auto 10px;
    max-width: 820px;
    color: var(--chat-danger);
    font-size: 11.5px;
    text-align: center;
  }

  .error-banner-actions {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }

  .error-retry-btn {
    padding: 3px 9px;
    border-radius: 5px;
    border: 1px solid color-mix(in srgb, var(--chat-danger) 45%, transparent);
    background: color-mix(in srgb, var(--chat-danger) 14%, transparent);
    color: var(--chat-danger);
    font-size: 11px;
    font-weight: 600;
    cursor: pointer;
    transition: background 0.12s ease;
  }

  .error-retry-btn:hover {
    background: color-mix(in srgb, var(--chat-danger) 24%, transparent);
  }

  .compact-divider {
    display: flex;
    align-items: center;
    gap: 10px;
    margin: 20px 0 12px;
    color: var(--chat-primary);
    font-size: 10.5px;
    font-weight: 600;
    font-family: var(--font-mono);
    text-transform: uppercase;
    letter-spacing: 0.4px;
    text-align: center;
  }

  .compact-divider::before,
  .compact-divider::after {
    content: "";
    flex: 1;
    height: 1px;
    background: color-mix(in srgb, var(--chat-primary) 35%, var(--chat-border));
  }

  .compact-summary-card {
    width: 100%;
    min-width: 0;
    max-width: min(820px, 100%);
    margin: 0 auto 14px;
    padding: 11px 14px;
    border-radius: 10px;
    background: color-mix(in srgb, var(--chat-primary) 5%, var(--chat-surface));
    border: 1px solid
      color-mix(in srgb, var(--chat-primary) 26%, var(--chat-border));
  }

  .compact-summary-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
    margin-bottom: 8px;
  }

  .compact-summary-meta {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
  }

  .compact-summary-badge {
    display: inline-flex;
    align-items: center;
    padding: 2px 7px;
    border-radius: 999px;
    background: var(--chat-primary-dim);
    color: var(--chat-primary);
    font-family: var(--font-mono);
    font-size: 9.5px;
    font-weight: 700;
    letter-spacing: 0.04em;
  }

  .compact-summary-hint {
    font-size: 11px;
    color: var(--chat-text-muted);
  }

  .compact-summary-card :global(.compact-summary-body) {
    font-size: 12.5px;
    line-height: 1.55;
    color: var(--chat-text);
  }

  .scroll-to-new-btn {
    position: absolute;
    bottom: 12px;
    left: 50%;
    transform: translateX(-50%);
    z-index: 20;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 5px 12px;
    border-radius: 999px;
    border: 1px solid var(--chat-border-strong);
    background: var(--chat-surface-raised);
    color: var(--chat-primary);
    font-size: 11.5px;
    font-weight: 600;
    cursor: pointer;
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.45);
    transition:
      background 0.12s ease,
      transform 0.12s ease;
  }

  .scroll-to-new-btn:hover {
    background: var(--chat-surface-active);
    transform: translateX(-50%) translateY(-1px);
  }
</style>
