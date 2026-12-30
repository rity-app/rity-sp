<script lang="ts">
  import { untrack } from "svelte";
  import type { PlanDiffHandlers } from "../state.svelte.ts";
  import type {
    ActionProposal,
    ProposedAction,
    UndoPayload,
  } from "../types.ts";

  interface Props extends PlanDiffHandlers {
    proposal: ActionProposal;
  }

  let {
    proposal,
    onExecuteAction,
    onRevertBatch,
    onProposalChange,
    onSelectTask,
  }: Props = $props();

  const TOOL_LABELS: Record<string, string> = {
    create_task: "Create",
    update_task: "Update",
    complete_task: "Complete",
    delete_task: "Delete",
    plan_tasks_for_today: "Today",
    reorder_tasks: "Reorder",
    manage_project: "Project",
    manage_tag: "Tag",
    manage_repeating_task: "Repeat",
    update_counter: "Habit",
    update_memory: "Memory",
  };

  function isDestructiveAction(act: ProposedAction): boolean {
    return (
      act.tool === "delete_task" ||
      (act.tool === "manage_project" && act.args.action === "delete")
    );
  }

  function getActionBadge(act: ProposedAction): string {
    if (act.tool === "manage_project" && act.args.action === "delete") {
      return "Delete Project";
    }
    return TOOL_LABELS[act.tool] || act.tool;
  }

  let actions = $state<ProposedAction[]>([]);
  let status = $state<ActionProposal["status"]>("pending");
  let busy = $state(false);
  let editingId = $state<string | null>(null);
  let editTitleDraft = $state("");

  const TASK_LINKABLE_TOOLS = new Set([
    "create_task",
    "update_task",
    "complete_task",
    "plan_tasks_for_today",
    "manage_repeating_task",
  ]);

  function focusOnMount(node: HTMLInputElement): void {
    node.focus();
    node.select();
  }

  function shiftHHMM(hhmm: string, deltaMin: number): string | null {
    const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
    if (!m) return null;
    const h = Number.parseInt(m[1] ?? "0", 10);
    const min = Number.parseInt(m[2] ?? "0", 10);
    if (h > 23 || min > 59) return null;
    const total = h * 60 + min + deltaMin;
    const clamped = Math.max(0, Math.min(23 * 60 + 59, total));
    return `${String(Math.floor(clamped / 60)).padStart(2, "0")}:${String(clamped % 60).padStart(2, "0")}`;
  }

  function getPlannedTime(act: ProposedAction): string | null {
    const args = act.args;
    if (typeof args.planned_time === "string" && args.planned_time.trim()) {
      return args.planned_time.trim();
    }
    if (Array.isArray(args.tasks) && args.tasks.length > 0) {
      const first = args.tasks[0] as Record<string, unknown> | undefined;
      if (
        first &&
        typeof first.planned_time === "string" &&
        first.planned_time.trim()
      ) {
        return first.planned_time.trim();
      }
    }
    if (Array.isArray(args.updates) && args.updates.length > 0) {
      const first = args.updates[0] as Record<string, unknown> | undefined;
      if (
        first &&
        typeof first.planned_time === "string" &&
        first.planned_time.trim()
      ) {
        return first.planned_time.trim();
      }
    }
    return null;
  }

  function nudgeTime(actId: string, deltaMin: number): void {
    if (busy || !isPending) return;
    actions = actions.map((a) => {
      if (a.id !== actId) return a;
      const current = getPlannedTime(a);
      if (!current) return a;
      const next = shiftHHMM(current, deltaMin);
      if (!next || next === current) return a;

      const nextArgs: Record<string, unknown> = { ...a.args };
      if (typeof nextArgs.planned_time === "string") {
        nextArgs.planned_time = next;
      } else if (Array.isArray(nextArgs.tasks) && nextArgs.tasks.length > 0) {
        const cloned = nextArgs.tasks.slice();
        cloned[0] = {
          ...(cloned[0] as Record<string, unknown>),
          planned_time: next,
        };
        nextArgs.tasks = cloned;
      } else if (
        Array.isArray(nextArgs.updates) &&
        nextArgs.updates.length > 0
      ) {
        const cloned = nextArgs.updates.slice();
        cloned[0] = {
          ...(cloned[0] as Record<string, unknown>),
          planned_time: next,
        };
        nextArgs.updates = cloned;
      }

      const nextLabel = a.label.includes(current)
        ? a.label.replace(current, next)
        : a.label;
      const nextDetail =
        a.detail && a.detail.includes(current)
          ? a.detail.replace(current, next)
          : a.detail;
      return {
        ...a,
        label: nextLabel,
        args: nextArgs,
        ...(nextDetail !== undefined ? { detail: nextDetail } : {}),
      };
    });
    persistSnapshot(actions, status);
  }

  function startEditLabel(act: ProposedAction): void {
    if (busy || !isPending) return;
    editingId = act.id;
    editTitleDraft = act.label;
  }

  function commitEditLabel(actId: string): void {
    if (editingId !== actId) return;
    const trimmed = editTitleDraft.trim();
    editingId = null;
    if (!trimmed) return;
    actions = actions.map((a) => {
      if (a.id !== actId || a.label === trimmed) return a;
      const nextArgs: Record<string, unknown> = { ...a.args };
      if (typeof nextArgs.title === "string") {
        nextArgs.title = trimmed;
      } else if (Array.isArray(nextArgs.tasks) && nextArgs.tasks.length === 1) {
        const first = nextArgs.tasks[0] as Record<string, unknown>;
        if (first && typeof first.title === "string") {
          nextArgs.tasks = [{ ...first, title: trimmed }];
        }
      } else if (
        Array.isArray(nextArgs.updates) &&
        nextArgs.updates.length === 1
      ) {
        const first = nextArgs.updates[0] as Record<string, unknown>;
        if (first && typeof first.title === "string") {
          nextArgs.updates = [{ ...first, title: trimmed }];
        }
      }
      return { ...a, label: trimmed, args: nextArgs };
    });
    persistSnapshot(actions, status);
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

  function getActionTaskId(act: ProposedAction): string | null {
    if (!TASK_LINKABLE_TOOLS.has(act.tool)) return null;
    if (act.taskId) return act.taskId;
    const fromUndo = extractUndoTaskId(act.undo);
    if (fromUndo) return fromUndo;
    if (typeof act.args.task_id === "string" && act.args.task_id) {
      return act.args.task_id;
    }
    if (Array.isArray(act.args.updates) && act.args.updates.length > 0) {
      const first = act.args.updates[0] as Record<string, unknown> | undefined;
      if (first && typeof first.task_id === "string" && first.task_id) {
        return first.task_id;
      }
    }
    return null;
  }

  $effect(() => {
    const incomingActions = proposal.actions;
    const incomingStatus = proposal.status;
    if (untrack(() => busy)) return;
    actions = incomingActions.map((a) => ({
      ...a,
      checked: a.checked !== false,
      status: a.status ?? "pending",
    }));
    status = incomingStatus;
  });

  const selectedCount = $derived(
    actions.filter((a) => a.checked !== false).length,
  );
  const hasCheckedDestructive = $derived(
    actions.some((a) => a.checked !== false && isDestructiveAction(a)),
  );
  const undoableItems = $derived(
    actions
      .filter((a) => a.status === "applied" && a.undo)
      .map((a) => a.undo)
      .filter((u): u is UndoPayload => Boolean(u)),
  );
  const nonUndoableAppliedCount = $derived(
    actions.filter((a) => a.status === "applied" && !a.undo).length,
  );
  const revertedCount = $derived(
    actions.filter((a) => a.status === "reverted").length,
  );
  const isPending = $derived(status === "pending");

  function persistSnapshot(
    nextActions: ProposedAction[],
    nextStatus: ActionProposal["status"],
  ): void {
    void onProposalChange({
      ...proposal,
      actions: nextActions,
      status: nextStatus,
    });
  }

  function toggleItem(id: string): void {
    if (busy || !isPending) return;
    actions = actions.map((a) =>
      a.id === id ? { ...a, checked: a.checked === false } : a,
    );
    persistSnapshot(actions, status);
  }

  function toggleAll(): void {
    if (busy || !isPending) return;
    const allChecked = selectedCount === actions.length;
    actions = actions.map((a) => ({ ...a, checked: !allChecked }));
    persistSnapshot(actions, status);
  }

  async function handleApply(): Promise<void> {
    if (editingId) commitEditLabel(editingId);
    if (busy || !isPending || selectedCount === 0) return;
    busy = true;
    const working = actions.map((a) => ({ ...a }));

    for (let i = 0; i < working.length; i++) {
      const act = working[i];
      if (!act) continue;
      if (act.checked === false) {
        working[i] = { ...act, status: "skipped" };
        continue;
      }
      try {
        const res = await onExecuteAction(act);
        working[i] = res.ok
          ? {
              ...act,
              status: "applied",
              ...(res.undo ? { undo: res.undo } : {}),
              ...(res.taskId ? { taskId: res.taskId } : {}),
            }
          : { ...act, status: "failed", error: res.error || "Action failed" };
      } catch (err) {
        working[i] = {
          ...act,
          status: "failed",
          error: err instanceof Error ? err.message : String(err),
        };
      }
      actions = working.slice();
    }

    status = "applied";
    busy = false;
    persistSnapshot(working, "applied");
  }

  async function handleUndoAll(): Promise<void> {
    const items = undoableItems;
    if (busy || items.length === 0) return;
    busy = true;
    const ok = await onRevertBatch(items);
    if (ok) {
      actions = actions.map((a) =>
        a.status === "applied" && a.undo
          ? { ...a, status: "reverted" as const }
          : a,
      );
      status = "reverted";
      persistSnapshot(actions, "reverted");
    }
    busy = false;
  }
</script>

<div class="plan-diff-card status-{status}">
  <div class="plan-diff-header">
    <div class="plan-diff-title-wrap">
      <span class="plan-diff-badge">PLAN DIFF</span>
      <strong class="plan-diff-summary">{proposal.summary}</strong>
    </div>
    {#if isPending && actions.length > 1}
      <button
        type="button"
        class="inspector-text-btn"
        disabled={busy}
        onclick={toggleAll}
      >
        {selectedCount === actions.length ? "Unselect all" : "Select all"}
      </button>
    {/if}
  </div>

  <ul class="plan-diff-list">
    {#each actions as act (act.id)}
      {const badge = $derived(getActionBadge(act))}
      {const destructive = $derived(isDestructiveAction(act))}
      {const st = $derived(act.status || "pending")}
      {const plannedTime = $derived(getPlannedTime(act))}
      {const taskId = $derived(getActionTaskId(act))}
      {const hasMeta = $derived(
        destructive ||
          Boolean(plannedTime && isPending && !busy) ||
          Boolean(act.detail) ||
          st !== "pending",
      )}
      <li
        class="plan-diff-row item-{st}{destructive ? ' item-destructive' : ''}"
      >
        <div class="plan-diff-check">
          <input
            type="checkbox"
            aria-label={act.label}
            checked={act.checked !== false}
            disabled={!isPending || busy}
            onchange={() => toggleItem(act.id)}
          />
          <span class="plan-diff-tool-tag{destructive ? ' danger' : ''}">
            {badge}
          </span>
          {#if editingId === act.id}
            <input
              type="text"
              class="plan-diff-label-input"
              aria-label="Edit action title"
              {@attach focusOnMount}
              bind:value={editTitleDraft}
              onblur={() => commitEditLabel(act.id)}
              onkeydown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  commitEditLabel(act.id);
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  editingId = null;
                }
              }}
            />
          {:else if isPending && !busy}
            <button
              type="button"
              class="plan-diff-label-btn"
              title="Click to edit title"
              onclick={() => startEditLabel(act)}
            >
              {act.label}
            </button>
          {:else if taskId && onSelectTask && st === "applied"}
            <button
              type="button"
              class="plan-diff-task-link"
              title="Open task in Super Productivity"
              onclick={() => void onSelectTask(taskId)}
            >
              {act.label}
            </button>
          {:else}
            <span class="plan-diff-label">{act.label}</span>
          {/if}
        </div>
        {#if hasMeta}
          <div class="plan-diff-meta">
            {#if destructive && st === "pending"}
              <span class="plan-diff-danger-pill">Permanent</span>
            {/if}
            {#if plannedTime && isPending && !busy}
              <span class="plan-diff-time-nudge">
                <button
                  type="button"
                  class="plan-diff-nudge-btn"
                  title="Shift 15 minutes earlier"
                  onclick={() => nudgeTime(act.id, -15)}
                >
                  −15m
                </button>
                <span class="plan-diff-time-pill">{plannedTime}</span>
                <button
                  type="button"
                  class="plan-diff-nudge-btn"
                  title="Shift 15 minutes later"
                  onclick={() => nudgeTime(act.id, 15)}
                >
                  +15m
                </button>
              </span>
            {/if}
            {#if act.detail}
              <span class="plan-diff-detail">{act.detail}</span>
            {/if}
            {#if st !== "pending"}
              <span class="plan-diff-status status-{st}">
                {#if st === "applied"}
                  ✓
                {:else if st === "failed"}
                  ✗ {act.error || "failed"}
                {:else if st === "reverted"}
                  Reverted
                {:else}
                  Skipped
                {/if}
              </span>
            {/if}
          </div>
        {/if}
      </li>
    {/each}
  </ul>

  <div class="plan-diff-footer">
    {#if isPending}
      <button
        type="button"
        class="plan-exec-btn{hasCheckedDestructive ? ' danger' : ''}"
        disabled={busy || selectedCount === 0}
        onclick={() => void handleApply()}
      >
        {busy
          ? "Applying..."
          : `Apply Selected (${selectedCount}/${actions.length})`}
      </button>
    {:else if status === "applied" && undoableItems.length > 0}
      <button
        type="button"
        class="action-undo-btn"
        disabled={busy}
        onclick={() => void handleUndoAll()}
      >
        {busy ? "Reverting..." : `Undo Turn (${undoableItems.length})`}
      </button>
    {:else}
      <span class="plan-diff-done-note">
        {status === "reverted"
          ? nonUndoableAppliedCount > 0
            ? `Reverted ${revertedCount}; ${nonUndoableAppliedCount} not undoable.`
            : "All applied changes reverted."
          : "Changes applied."}
      </span>
    {/if}
  </div>
</div>

<style>
  .plan-diff-card {
    margin-top: 10px;
    border: 1px solid color-mix(in srgb, var(--chat-plan) 32%, transparent);
    background: color-mix(in srgb, var(--chat-plan) 6%, var(--chat-surface));
    border-radius: 8px;
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    min-width: 0;
    max-width: 100%;
  }

  .plan-diff-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 4px 8px;
  }

  .plan-diff-title-wrap {
    display: flex;
    align-items: center;
    gap: 7px;
    min-width: 0;
    flex: 1 1 180px;
  }

  .plan-diff-badge {
    font-family: var(--font-mono);
    font-size: 9.5px;
    font-weight: 700;
    padding: 2px 6px;
    border-radius: 4px;
    background: var(--chat-plan-dim);
    color: var(--chat-plan);
    flex-shrink: 0;
  }

  .plan-diff-summary {
    font-size: 12px;
    font-weight: 600;
    color: var(--chat-text);
    line-height: 1.3;
    min-width: 0;
    overflow-wrap: break-word;
  }

  .plan-diff-header .inspector-text-btn {
    white-space: nowrap;
    flex-shrink: 0;
    margin-left: auto;
  }

  .plan-diff-list {
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  .plan-diff-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px 8px;
    padding: 6px 8px;
    border-radius: 6px;
    background: var(--chat-surface);
    border: 1px solid var(--chat-border-subtle);
    font-size: 12px;
  }

  .plan-diff-row.item-destructive {
    border-color: color-mix(in srgb, var(--chat-danger) 42%, transparent);
    background: color-mix(in srgb, var(--chat-danger) 6%, var(--chat-surface));
  }

  .plan-diff-row.item-skipped,
  .plan-diff-row.item-reverted {
    opacity: 0.6;
  }

  .plan-diff-check {
    display: flex;
    align-items: center;
    gap: 7px;
    flex: 1 1 220px;
    min-width: 0;
    cursor: pointer;
  }

  .plan-diff-check input[type="checkbox"] {
    accent-color: var(--chat-primary);
    flex-shrink: 0;
  }

  .plan-diff-tool-tag {
    font-family: var(--font-mono);
    font-size: 10px;
    font-weight: 600;
    padding: 1px 5px;
    border-radius: 4px;
    background: var(--chat-primary-dim);
    color: var(--chat-primary);
    flex-shrink: 0;
  }

  .plan-diff-tool-tag.danger {
    background: var(--chat-danger-dim);
    color: var(--chat-danger);
  }

  .plan-diff-danger-pill {
    font-family: var(--font-mono);
    font-size: 9.5px;
    font-weight: 700;
    padding: 1px 5px;
    border-radius: 4px;
    background: var(--chat-danger-dim);
    color: var(--chat-danger);
    flex-shrink: 0;
  }

  .plan-diff-footer :global(.plan-exec-btn.danger) {
    background: var(--chat-danger);
  }

  .plan-diff-label {
    color: var(--chat-text);
    min-width: 0;
    line-height: 1.35;
    overflow-wrap: break-word;
  }

  .plan-diff-label-btn {
    background: transparent;
    border: none;
    padding: 1px 3px;
    margin: -1px -3px;
    border-radius: 4px;
    color: var(--chat-text);
    font: inherit;
    line-height: 1.35;
    text-align: left;
    cursor: text;
    min-width: 0;
    max-width: 100%;
    overflow-wrap: break-word;
  }

  .plan-diff-label-btn:hover {
    background: var(--chat-surface-hover);
  }

  .plan-diff-label-input {
    flex: 1;
    min-width: 80px;
    padding: 2px 6px;
    border-radius: 4px;
    border: 1px solid var(--chat-primary);
    background: var(--chat-bg);
    color: var(--chat-text);
    font: inherit;
    font-size: 12px;
  }

  .plan-diff-task-link {
    background: transparent;
    border: none;
    padding: 0;
    font: inherit;
    line-height: 1.35;
    color: var(--chat-primary);
    text-decoration: underline;
    text-underline-offset: 2px;
    cursor: pointer;
    text-align: left;
    min-width: 0;
    max-width: 100%;
    overflow-wrap: break-word;
  }

  .plan-diff-task-link:hover {
    text-decoration: none;
  }

  .plan-diff-meta {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px 8px;
    margin-left: auto;
    flex: 0 1 auto;
    min-width: 0;
    max-width: 100%;
  }

  .plan-diff-time-nudge {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    flex-shrink: 0;
  }

  .plan-diff-nudge-btn {
    background: var(--chat-surface-hover);
    border: 1px solid var(--chat-border);
    color: var(--chat-text-muted);
    border-radius: 4px;
    padding: 1px 5px;
    font-family: var(--font-mono);
    font-size: 10px;
    cursor: pointer;
    line-height: 1.3;
  }

  .plan-diff-nudge-btn:hover {
    color: var(--chat-text);
    border-color: var(--chat-primary);
    background: var(--chat-surface-active);
  }

  .plan-diff-time-pill {
    font-family: var(--font-mono);
    font-size: 10.5px;
    font-weight: 600;
    color: var(--chat-text);
    padding: 0 3px;
    font-variant-numeric: tabular-nums;
  }

  .plan-diff-detail {
    font-family: var(--font-mono);
    font-size: 10.5px;
    color: var(--chat-text-muted);
    min-width: 0;
    max-width: 100%;
    overflow-wrap: break-word;
  }

  .plan-diff-status {
    font-family: var(--font-mono);
    font-size: 10.5px;
    font-weight: 600;
    min-width: 0;
    max-width: 100%;
    overflow-wrap: break-word;
  }

  .plan-diff-status.status-applied {
    color: var(--chat-accent);
  }

  .plan-diff-status.status-failed {
    color: var(--chat-danger);
  }

  .plan-diff-footer {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 8px;
  }

  .plan-diff-done-note {
    font-size: 11px;
    color: var(--chat-text-muted);
  }
</style>
