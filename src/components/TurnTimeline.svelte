<script lang="ts">
  import { READ_ONLY_TOOLS } from "../tools/schemas.ts";
  import type { TurnStep, UndoPayload } from "../types.ts";
  import MarkdownBody from "./MarkdownBody.svelte";

  interface Props {
    steps: TurnStep[];
    showThoughts?: boolean;
    showToolCalls?: boolean;
    liveThought?: { text: string; ms: number; isActive: boolean } | null;
    liveStatus?: string;
    onRevertStep?: ((payload: UndoPayload) => Promise<boolean>) | null;
    onUndoSuccess?: ((toolName: string) => void | Promise<void>) | null;
    onSelectTask?: ((taskId: string) => void | Promise<void>) | null;
    onMarkStepReverted?: ((stepIdx: number) => void) | null;
  }

  let {
    steps,
    showThoughts = true,
    showToolCalls = true,
    liveThought = null,
    liveStatus = "",
    onRevertStep = null,
    onUndoSuccess = null,
    onSelectTask = null,
    onMarkStepReverted = null,
  }: Props = $props();

  let turnRevertState = $state<"idle" | "busy" | "done">("idle");
  let turnRevertLabel = $state("");
  let stepStatus = $state<
    Record<number, "idle" | "busy" | "reverted" | "failed">
  >({});

  function formatThinkingLabel(thinkingMs: number, isActive: boolean): string {
    const secs =
      thinkingMs && thinkingMs > 0
        ? Math.max(1, Math.round(thinkingMs / 1000))
        : 0;
    if (isActive) {
      return secs > 0 ? `Thinking… (${secs}s)` : "Thinking…";
    }
    if (thinkingMs && thinkingMs > 0) {
      return secs === 1
        ? "Thought for 1 second"
        : `Thought for ${secs} seconds`;
    }
    return "Thought";
  }

  function isStepError(step: Extract<TurnStep, { type: "tool" }>): boolean {
    const resObj =
      step.result && typeof step.result === "object"
        ? (step.result as Record<string, unknown>)
        : null;
    return step.ok === false || Boolean(resObj?.error);
  }

  function extractStepUndo(
    step: Extract<TurnStep, { type: "tool" }>,
    isErr: boolean,
  ): UndoPayload | null {
    if (isErr) return null;
    if (step.undo) return step.undo;
    if (
      step.result &&
      typeof step.result === "object" &&
      "_undo" in step.result
    ) {
      return (
        ((step.result as Record<string, unknown>)
          ._undo as UndoPayload | null) || null
      );
    }
    return null;
  }

  function extractUndoTaskId(u: UndoPayload | null | undefined): string | null {
    if (!u) return null;
    if (u.type === "delete_created_task" || u.type === "restore_task") {
      return u.taskId || null;
    }
    if (u.type === "batch" && Array.isArray(u.items)) {
      for (const item of u.items) {
        const tid = extractUndoTaskId(item);
        if (tid) return tid;
      }
    }
    return null;
  }

  const TASK_LINKABLE_TOOLS = new Set([
    "create_task",
    "update_task",
    "complete_task",
    "get_task",
    "plan_tasks_for_today",
    "manage_repeating_task",
  ]);

  function extractStepTaskId(
    step: Extract<TurnStep, { type: "tool" }>,
    undoPayload: UndoPayload | null,
  ): string | null {
    if (!step.name || !TASK_LINKABLE_TOOLS.has(step.name)) return null;
    const fromUndo = extractUndoTaskId(undoPayload);
    if (fromUndo) return fromUndo;
    const res =
      step.result &&
      typeof step.result === "object" &&
      !Array.isArray(step.result)
        ? (step.result as Record<string, unknown>)
        : null;
    if (res) {
      if (typeof res.task_id === "string" && res.task_id) return res.task_id;
      if (typeof res.id === "string" && res.id) return res.id;
      for (const key of ["created", "updated", "results"]) {
        const arr = res[key];
        if (Array.isArray(arr) && arr.length > 0) {
          const first = arr[0] as Record<string, unknown> | undefined;
          if (first && typeof first.task_id === "string" && first.task_id) {
            return first.task_id;
          }
          if (first && typeof first.id === "string" && first.id) {
            return first.id;
          }
        }
      }
    }
    if (
      step.args &&
      typeof step.args.task_id === "string" &&
      step.args.task_id
    ) {
      return step.args.task_id;
    }
    return null;
  }

  const visibleSteps = $derived(
    steps.filter(
      (s) =>
        (s.type === "thought" && showThoughts && s.text) ||
        (s.type === "tool" && showToolCalls),
    ),
  );
  const hasLiveThought = $derived(Boolean(showThoughts && liveThought?.text));
  const hasLiveStatus = $derived(Boolean(liveStatus));

  const undoableEntries = $derived.by(() => {
    const entries: Array<{
      idx: number;
      step: Extract<TurnStep, { type: "tool" }>;
      undoPayload: UndoPayload;
    }> = [];
    if (!liveThought && !liveStatus) {
      steps.forEach((step, idx) => {
        if (step.type !== "tool" || !showToolCalls) return;
        const isErr = isStepError(step);
        const undoPayload = extractStepUndo(step, isErr);
        const st = stepStatus[idx];
        if (!isErr && undoPayload && !step._reverted && st !== "reverted") {
          entries.push({ idx, step, undoPayload });
        }
      });
    }
    return entries;
  });

  async function handleStepUndo(
    ev: MouseEvent,
    idx: number,
    step: Extract<TurnStep, { type: "tool" }>,
    undoPayload: UndoPayload,
  ): Promise<void> {
    ev.stopPropagation();
    if (!onRevertStep || stepStatus[idx] === "busy") return;
    stepStatus = { ...stepStatus, [idx]: "busy" };
    const ok = await onRevertStep(undoPayload);
    if (ok) {
      if (onMarkStepReverted) onMarkStepReverted(idx);
      else step._reverted = true;
      stepStatus = { ...stepStatus, [idx]: "reverted" };
      if (onUndoSuccess) await onUndoSuccess(step.name);
    } else {
      stepStatus = { ...stepStatus, [idx]: "failed" };
    }
  }

  const nonUndoableCount = $derived.by(() => {
    let count = 0;
    steps.forEach((step) => {
      if (step.type !== "tool") return;
      const isErr = isStepError(step);
      if (isErr || step._reverted) return;
      if (READ_ONLY_TOOLS.includes(step.name)) return;
      const undoPayload = extractStepUndo(step, isErr);
      if (!undoPayload) count++;
    });
    return count;
  });

  async function handleUndoTurn(ev: MouseEvent): Promise<void> {
    ev.stopPropagation();
    if (!onRevertStep || turnRevertState !== "idle") return;
    const snapshot = undoableEntries.slice();
    turnRevertState = "busy";
    let revertedCount = 0;
    const nextStatus = { ...stepStatus };
    for (let i = snapshot.length - 1; i >= 0; i--) {
      const entry = snapshot[i];
      if (!entry || entry.step._reverted) continue;
      const ok = await onRevertStep(entry.undoPayload);
      if (ok) {
        if (onMarkStepReverted) onMarkStepReverted(entry.idx);
        else entry.step._reverted = true;
        nextStatus[entry.idx] = "reverted";
        revertedCount++;
      }
    }
    stepStatus = nextStatus;
    turnRevertLabel =
      revertedCount === snapshot.length
        ? nonUndoableCount > 0
          ? `Reverted ${revertedCount} (${nonUndoableCount} not undoable)`
          : "Turn Reverted"
        : nonUndoableCount > 0
          ? `Reverted ${revertedCount}/${snapshot.length} (${nonUndoableCount} not undoable)`
          : `Reverted ${revertedCount}/${snapshot.length}`;
    turnRevertState = "done";
    if (revertedCount > 0 && onUndoSuccess) {
      await onUndoSuccess("turn");
    }
  }
</script>

{#if visibleSteps.length > 0 || hasLiveThought || hasLiveStatus}
  <div class="turn-timeline">
    {#each steps as step, idx (`${step.type}_${idx}`)}
      {#if step.type === "thought"}
        {#if showThoughts && step.text}
          <details class="thinking-block" open={false}>
            <summary class="thinking-summary">
              <span class="thinking-sparkle" aria-hidden="true">✦</span>
              <span class="thinking-label">
                {formatThinkingLabel(step.ms || 0, false)}
              </span>
            </summary>
            <MarkdownBody text={step.text} className="thinking-body md-body" />
          </details>
        {/if}
      {:else if showToolCalls}
        {const isErr = $derived(isStepError(step))}
        {const undoPayload = $derived(extractStepUndo(step, isErr))}
        {const st = $derived(
          stepStatus[idx] ?? (step._reverted ? "reverted" : "idle"),
        )}
        {const isReverted = $derived(
          st === "reverted" || Boolean(step._reverted),
        )}
        {const stepTaskId = $derived(
          !isErr ? extractStepTaskId(step, undoPayload) : null,
        )}
        <div
          class="tool-step {isErr ? 'error' : 'success'}{isReverted
            ? ' reverted'
            : ''}"
        >
          <div class="tool-step-row">
            <span class="tool-step-icon">{isErr ? "✗" : "✓"}</span>
            <span class="tool-step-name">{step.name || "tool"}</span>
            {#if step.summary}
              {#if stepTaskId && onSelectTask && !isReverted}
                <button
                  type="button"
                  class="tool-step-summary tool-step-task-link"
                  title="Open task in Super Productivity"
                  onclick={() => void onSelectTask(stepTaskId)}
                >
                  {step.summary}
                </button>
              {:else}
                <span class="tool-step-summary">{step.summary}</span>
              {/if}
            {/if}
            {#if !isErr && undoPayload}
              <button
                type="button"
                class="action-undo-btn"
                disabled={isReverted || st === "busy"}
                onclick={(ev) =>
                  void handleStepUndo(ev, idx, step, undoPayload)
                }
              >
                {isReverted ? "Reverted" : st === "failed" ? "Failed" : "Undo"}
              </button>
            {/if}
          </div>
        </div>
      {/if}
    {/each}

    {#if hasLiveThought && liveThought}
      <details
        class="thinking-block{liveThought.isActive
          ? ' is-thinking'
          : ''} live-thought"
        open={liveThought.isActive}
      >
        <summary class="thinking-summary">
          <span class="thinking-sparkle" aria-hidden="true">✦</span>
          <span class="thinking-label">
            {formatThinkingLabel(liveThought.ms, liveThought.isActive)}
          </span>
        </summary>
        <MarkdownBody
          text={liveThought.text}
          className="thinking-body md-body"
        />
      </details>
    {/if}

    {#if hasLiveStatus}
      <div class="timeline-live-status">
        <span class="thinking-pulse"></span>
        <span class="timeline-live-label">{liveStatus}</span>
      </div>
    {/if}

    {#if undoableEntries.length >= 2 || turnRevertState !== "idle"}
      <div class="turn-undo-bar">
        <button
          type="button"
          class="action-undo-btn turn-undo-all-btn"
          disabled={turnRevertState !== "idle"}
          onclick={(ev) => void handleUndoTurn(ev)}
        >
          {turnRevertLabel || `Undo Turn (${undoableEntries.length})`}
        </button>
      </div>
    {/if}
  </div>
{/if}

<style>
  .turn-timeline {
    display: flex;
    flex-direction: column;
    gap: 5px;
    margin-bottom: 10px;
  }

  .thinking-block {
    margin-bottom: 0;
    border: 1px solid var(--chat-border-subtle);
    border-radius: 8px;
    background: var(--chat-surface-hover);
    font-size: 12px;
    max-width: 100%;
  }

  .thinking-block > summary {
    cursor: pointer;
    list-style: none;
    padding: 6px 10px;
    font-size: 11.5px;
    font-weight: 500;
    color: var(--chat-text-muted);
    display: flex;
    align-items: center;
    gap: 6px;
    user-select: none;
  }

  .thinking-block > summary::-webkit-details-marker {
    display: none;
  }

  .thinking-block > summary::after {
    content: "▾";
    margin-left: auto;
    font-size: 11px;
    color: var(--chat-text-dim);
    transition: transform 0.14s ease;
  }

  .thinking-block:not([open]) > summary::after {
    transform: rotate(-90deg);
  }

  .thinking-sparkle {
    color: var(--chat-primary);
    font-size: 12px;
    line-height: 1;
  }

  .thinking-block.is-thinking .thinking-sparkle {
    animation: thinkingPulse 1.2s ease-in-out infinite;
  }

  @keyframes thinkingPulse {
    0%,
    100% {
      opacity: 0.35;
      transform: scale(0.92);
    }
    50% {
      opacity: 1;
      transform: scale(1.12);
    }
  }

  .thinking-block > summary:hover {
    color: var(--chat-text);
  }

  .thinking-block :global(.thinking-body) {
    padding: 8px 12px 10px;
    border-top: 1px solid var(--chat-border-subtle);
    color: var(--chat-text-muted);
    font-size: 12px;
    line-height: 1.55;
    max-height: 320px;
    overflow-y: auto;
  }

  .tool-step {
    border: 1px solid var(--chat-border-subtle);
    border-radius: 7px;
    background: var(--chat-surface-hover);
    overflow: hidden;
    transition: border-color 0.12s ease;
  }

  .tool-step:hover {
    border-color: var(--chat-border);
  }

  .tool-step.reverted {
    opacity: 0.72;
  }

  .tool-step.reverted .action-undo-btn {
    color: var(--chat-text);
  }

  .tool-step-row {
    display: flex;
    align-items: center;
    gap: 7px;
    padding: 5px 10px;
    font-size: 11.5px;
  }

  .tool-step-icon {
    font-family: var(--font-mono);
    font-size: 11px;
    font-weight: 700;
    flex-shrink: 0;
  }

  .tool-step.success .tool-step-icon {
    color: var(--chat-accent);
  }

  .tool-step.error .tool-step-icon {
    color: var(--chat-danger);
  }

  .tool-step-name {
    font-family: var(--font-mono);
    font-size: 11px;
    font-weight: 600;
    color: var(--chat-text);
    flex-shrink: 0;
  }

  .tool-step-summary {
    color: var(--chat-text-muted);
    font-size: 11px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    flex: 1;
    min-width: 0;
  }

  .tool-step-task-link {
    background: transparent;
    border: none;
    padding: 0;
    font: inherit;
    font-size: 11px;
    color: var(--chat-primary);
    text-align: left;
    text-decoration: underline;
    text-underline-offset: 2px;
    cursor: pointer;
  }

  .tool-step-task-link:hover {
    text-decoration: none;
  }

  .turn-undo-bar {
    display: flex;
    justify-content: flex-end;
    padding-top: 2px;
  }

  .timeline-live-status {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 4px 8px;
    font-family: var(--font-mono);
    font-size: 11px;
    color: var(--chat-text-muted);
  }
</style>
