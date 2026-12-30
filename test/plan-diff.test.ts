// @vitest-environment jsdom
import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { describe, expect, test } from "vite-plus/test";
import { buildContextSnapshot, getLlmMessages } from "../src/agent.ts";
import PlanDiffCard from "../src/components/PlanDiffCard.svelte";
import { buildSessionsBundle, parseSessionImport } from "../src/sessions.ts";
import { executeTool, getActiveTools } from "../src/tools.ts";
import type {
  ActionProposal,
  ChatMessage,
  ConversationsStore,
  ProposedAction,
  UndoPayload,
} from "../src/types.ts";

describe("PlanDiffCard & propose_actions", () => {
  test("PlanDiffCard applies only checked actions directly and reverts via Undo Turn", async () => {
    const proposal: ActionProposal = {
      id: "prop_1",
      summary: "Morning schedule",
      status: "pending",
      actions: [
        {
          id: "a1",
          label: "Create Study block",
          detail: "09:00 · 1h",
          tool: "create_task",
          args: { title: "Study" },
        },
        {
          id: "a2",
          label: "Create Email block",
          tool: "create_task",
          args: { title: "Email" },
        },
      ],
    };

    const executed: string[] = [];
    const revertedBatches: UndoPayload[][] = [];
    let savedStatus: string | null = null;

    const { container } = render(PlanDiffCard, {
      props: {
        proposal,
        onExecuteAction: async (act: ProposedAction) => {
          executed.push(act.id);
          return {
            ok: true,
            undo: { type: "delete_created_task", taskId: `task_${act.id}` },
          };
        },
        onRevertBatch: async (items: UndoPayload[]) => {
          revertedBatches.push(items);
          return true;
        },
        onProposalChange: (updated: ActionProposal) => {
          savedStatus = updated.status;
        },
      },
    });

    const checkboxes = container.querySelectorAll<HTMLInputElement>(
      'input[type="checkbox"]',
    );
    expect(checkboxes.length).toBe(2);
    const second = checkboxes[1];
    expect(second).toBeTruthy();
    if (second) await fireEvent.click(second);

    const applyBtn =
      container.querySelector<HTMLButtonElement>(".plan-exec-btn");
    expect(applyBtn?.textContent?.trim()).toBe("Apply Selected (1/2)");
    if (applyBtn) await fireEvent.click(applyBtn);

    await waitFor(() => expect(savedStatus).toBe("applied"));
    expect(executed).toEqual(["a1"]);

    const undoBtn =
      container.querySelector<HTMLButtonElement>(".action-undo-btn");
    expect(undoBtn?.textContent?.trim()).toBe("Undo Turn (1)");
    if (undoBtn) await fireEvent.click(undoBtn);

    await waitFor(() => expect(savedStatus).toBe("reverted"));
    expect(revertedBatches).toEqual([
      [{ type: "delete_created_task", taskId: "task_a1" }],
    ]);
  });

  test("propose_actions allows destructive actions in ASK mode (unchecked when mixed) and strips undo on session export/import", async () => {
    const planTools = getActiveTools("plan").map((t) => t.function.name);
    expect(planTools).toContain("propose_actions");

    const okRes = (await executeTool(
      "propose_actions",
      {
        summary: "Afternoon plan",
        actions: [
          {
            label: "Schedule Deep Work",
            detail: "14:00",
            tool: "create_task",
            args: { title: "Deep Work" },
          },
        ],
      },
      {} as PluginAPI,
      "plan",
      null,
    )) as Record<string, unknown>;
    expect(okRes.proposed).toBe(true);
    expect(okRes.count).toBe(1);
    expect(okRes._proposal).toBeTruthy();

    // Mixed proposal: non-destructive + destructive -> destructive rows default unchecked
    const mixedRes = (await executeTool(
      "propose_actions",
      {
        summary: "Clean up & delete old items",
        actions: [
          {
            label: "Create Follow-up",
            tool: "create_task",
            args_json: JSON.stringify({ title: "Follow-up" }),
          },
          {
            label: "Delete 2 done tasks",
            tool: "delete_task",
            args_json: JSON.stringify({ task_ids: ["d1", "d2"] }),
          },
          {
            label: "Delete Old Project",
            tool: "manage_project",
            args_json: JSON.stringify({ action: "delete", project_id: "p1" }),
          },
        ],
      },
      {} as PluginAPI,
      "plan",
      null,
    )) as Record<string, unknown>;
    expect(mixedRes.proposed).toBe(true);
    const mixedProp = mixedRes._proposal as ActionProposal;
    expect(mixedProp.actions[0]?.checked).toBe(true);
    expect(mixedProp.actions[1]?.checked).toBe(false);
    expect(mixedProp.actions[2]?.checked).toBe(false);

    const store: ConversationsStore = {
      activeId: "c1",
      list: [
        {
          id: "c1",
          title: "Plan Chat",
          messages: [
            { role: "user", content: "Plan my day" },
            {
              role: "assistant",
              content: "Here is the plan.",
              proposal: {
                id: "prop_9",
                summary: "Day plan",
                status: "applied",
                actions: [
                  {
                    id: "a1",
                    label: "Create task",
                    tool: "create_task",
                    args: { title: "Task" },
                    status: "applied",
                    undo: {
                      type: "delete_created_task",
                      taskId: "secret_t1",
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
    };

    const bundle = buildSessionsBundle(store);
    const exportedAction =
      bundle.conversations[0]?.messages[1]?.proposal?.actions[0];
    expect(exportedAction).toBeTruthy();
    expect(exportedAction && "undo" in exportedAction).toBe(false);

    const reimported = parseSessionImport(JSON.stringify(bundle), {
      filename: "sessions.json",
    });
    const importedAction =
      reimported.conversations[0]?.messages[1]?.proposal?.actions[0];
    expect(importedAction).toBeTruthy();
    expect(importedAction?.label).toBe("Create task");
    expect(importedAction && "undo" in importedAction).toBe(false);
  });

  test("propose_actions parses args_json in PLAN/BUILD modes and rejects empty or invalid args", async () => {
    const buildRes = (await executeTool(
      "propose_actions",
      {
        summary: "Evening schedule",
        actions: [
          {
            label: "Schedule Call Lola",
            detail: "17:30",
            tool: "update_task",
            args_json: JSON.stringify({
              updates: [{ task_id: "t1", planned_time: "17:30" }],
            }),
          },
        ],
      },
      {} as PluginAPI,
      "build",
      null,
    )) as Record<string, unknown>;
    expect(buildRes.proposed).toBe(true);
    const proposal = buildRes._proposal as ActionProposal;
    expect(proposal.actions[0]?.args).toEqual({
      updates: [{ task_id: "t1", planned_time: "17:30" }],
    });

    const emptyRes = (await executeTool(
      "propose_actions",
      {
        summary: "Broken empty args",
        actions: [
          {
            label: "Empty create",
            tool: "create_task",
            args_json: "{}",
          },
        ],
      },
      {} as PluginAPI,
      "plan",
      null,
    )) as Record<string, unknown>;
    expect(typeof emptyRes.error === "string" ? emptyRes.error : "").toMatch(
      /empty arguments/i,
    );

    const badJsonRes = (await executeTool(
      "propose_actions",
      {
        summary: "Broken JSON",
        actions: [
          {
            label: "Bad JSON",
            tool: "create_task",
            args_json: "{not-json",
          },
        ],
      },
      {} as PluginAPI,
      "plan",
      null,
    )) as Record<string, unknown>;
    expect(
      typeof badJsonRes.error === "string" ? badJsonRes.error : "",
    ).toMatch(/invalid json/i);

    const missingFieldsRes = (await executeTool(
      "propose_actions",
      {
        summary: "Missing required fields",
        actions: [
          {
            label: "No title or tasks",
            tool: "create_task",
            args_json: JSON.stringify({ priority: 2 }),
          },
        ],
      },
      {} as PluginAPI,
      "plan",
      null,
    )) as Record<string, unknown>;
    expect(
      typeof missingFieldsRes.error === "string" ? missingFieldsRes.error : "",
    ).toMatch(/requires a non-empty tasks\[\] array or title/i);

    // Purely destructive proposal stays checked (with danger styling + confirm dialog on Apply)
    const deleteViaJsonRes = (await executeTool(
      "propose_actions",
      {
        summary: "Delete Old Project",
        actions: [
          {
            label: "Delete project",
            tool: "manage_project",
            args_json: JSON.stringify({ action: "delete", project_id: "p1" }),
          },
        ],
      },
      {} as PluginAPI,
      "plan",
      null,
    )) as Record<string, unknown>;
    expect(deleteViaJsonRes.proposed).toBe(true);
    const delProp = deleteViaJsonRes._proposal as ActionProposal;
    expect(delProp.actions[0]?.checked).toBe(true);
  });

  test("PlanDiffCard renders danger styling for destructive delete_task rows", () => {
    const proposal: ActionProposal = {
      id: "prop_del",
      summary: "Remove obsolete task",
      status: "pending",
      actions: [
        {
          id: "d1",
          label: "Delete old draft",
          tool: "delete_task",
          args: { task_ids: ["t_old"] },
          checked: true,
        },
      ],
    };

    const { container } = render(PlanDiffCard, {
      props: {
        proposal,
        onExecuteAction: async () => ({ ok: true }),
        onRevertBatch: async () => true,
        onProposalChange: () => {},
      },
    });

    expect(
      container.querySelector(".plan-diff-row.item-destructive"),
    ).toBeTruthy();
    expect(
      container
        .querySelector(".plan-diff-tool-tag.danger")
        ?.textContent?.trim(),
    ).toBe("Delete");
    expect(
      container.querySelector(".plan-diff-danger-pill")?.textContent?.trim(),
    ).toBe("Permanent");
    expect(container.querySelector(".plan-exec-btn.danger")).toBeTruthy();
  });

  test("askAutoApproveQuickWrites allows complete_task and update_memory in ASK mode while keeping create_task blocked", async () => {
    const defaultAskNames = getActiveTools("plan").map((t) => t.function.name);
    expect(defaultAskNames).not.toContain("complete_task");
    expect(defaultAskNames).not.toContain("update_memory");

    const quickAskNames = getActiveTools("plan", {
      askAutoApproveQuickWrites: true,
    }).map((t) => t.function.name);
    expect(quickAskNames).toContain("complete_task");
    expect(quickAskNames).toContain("update_memory");
    expect(quickAskNames).not.toContain("create_task");

    const updated: Array<{ id: string; isDone: boolean }> = [];
    const mockApi = {
      getTasks: async () => [{ id: "t1", title: "Buy milk", isDone: false }],
      updateTask: async (id: string, patch: { isDone?: boolean }) => {
        updated.push({ id, isDone: Boolean(patch.isDone) });
      },
    } as unknown as PluginAPI;

    const blockedRes = (await executeTool(
      "create_task",
      { title: "Blocked" },
      mockApi,
      "plan",
      null,
      { askAutoApproveQuickWrites: true },
    )) as Record<string, unknown>;
    expect(
      typeof blockedRes.error === "string" ? blockedRes.error : "",
    ).toMatch(/ASK mode/i);

    const allowedRes = (await executeTool(
      "complete_task",
      { task_id: "t1" },
      mockApi,
      "plan",
      null,
      { askAutoApproveQuickWrites: true },
    )) as Record<string, unknown>;
    expect(allowedRes.error).toBeUndefined();
    expect(updated).toEqual([{ id: "t1", isDone: true }]);
  });

  test("PlanDiffCard supports ±15m time nudge, inline title edit, and clickable task link after apply", async () => {
    const proposal: ActionProposal = {
      id: "prop_nudge",
      summary: "Evening tweaks",
      status: "pending",
      actions: [
        {
          id: "n1",
          label: "Beer at the bar",
          detail: "18:15 · 30m",
          tool: "create_task",
          args: { title: "Beer at the bar", planned_time: "18:15" },
        },
      ],
    };

    const executed: ProposedAction[] = [];
    const selectedTasks: string[] = [];
    let latestProposal: ActionProposal = proposal;

    const { container, getByText } = render(PlanDiffCard, {
      props: {
        proposal,
        onExecuteAction: async (act: ProposedAction) => {
          executed.push(act);
          return {
            ok: true,
            taskId: "created_beer_1",
            undo: { type: "delete_created_task", taskId: "created_beer_1" },
          };
        },
        onRevertBatch: async () => true,
        onProposalChange: (next: ActionProposal) => {
          latestProposal = next;
        },
        onSelectTask: (taskId: string) => {
          selectedTasks.push(taskId);
        },
      },
    });

    // Nudge +15m: 18:15 -> 18:30
    const plusBtn = getByText("+15m");
    await fireEvent.click(plusBtn);
    expect(container.querySelector(".plan-diff-time-pill")?.textContent).toBe(
      "18:30",
    );
    expect(latestProposal.actions[0]?.args.planned_time).toBe("18:30");
    expect(latestProposal.actions[0]?.detail).toBe("18:30 · 30m");

    // Inline title edit
    const labelBtn = container.querySelector<HTMLButtonElement>(
      ".plan-diff-label-btn",
    );
    expect(labelBtn).toBeTruthy();
    if (labelBtn) await fireEvent.click(labelBtn);
    const editInput = container.querySelector<HTMLInputElement>(
      ".plan-diff-label-input",
    );
    expect(editInput).toBeTruthy();
    expect(document.activeElement).toBe(editInput);
    if (editInput) {
      await fireEvent.input(editInput, {
        target: { value: "Dinner & drinks" },
      });
      await fireEvent.keyDown(editInput, { key: "Enter" });
    }
    expect(latestProposal.actions[0]?.label).toBe("Dinner & drinks");
    expect(latestProposal.actions[0]?.args.title).toBe("Dinner & drinks");

    // Apply and click task link
    await fireEvent.click(getByText("Apply Selected (1/1)"));
    await waitFor(() => expect(executed.length).toBe(1));
    expect(executed[0]?.args.planned_time).toBe("18:30");
    expect(executed[0]?.args.title).toBe("Dinner & drinks");

    const taskLink = container.querySelector<HTMLButtonElement>(
      ".plan-diff-task-link",
    );
    expect(taskLink).toBeTruthy();
    if (taskLink) await fireEvent.click(taskLink);
    expect(selectedTasks).toEqual(["created_beer_1"]);
  });

  test("PlanDiffCard nudges single-digit HH:MM in label and ignores task links for non-task tools", async () => {
    const proposal: ActionProposal = {
      id: "prop_non_task",
      summary: "Project + morning task",
      status: "pending",
      actions: [
        {
          id: "p1",
          label: "Morning standup · 9:30",
          tool: "create_task",
          args: { title: "Morning standup", planned_time: "9:30" },
        },
        {
          id: "p2",
          label: "Create Ski Trip project",
          tool: "manage_project",
          args: { action: "create", title: "Ski Trip" },
        },
      ],
    };

    const selectedTasks: string[] = [];
    const { container, getByText } = render(PlanDiffCard, {
      props: {
        proposal,
        onExecuteAction: async (act: ProposedAction) => ({
          ok: true,
          taskId: act.tool === "create_task" ? "t_morning" : "proj_1",
        }),
        onRevertBatch: async () => true,
        onProposalChange: () => {},
        onSelectTask: (taskId: string) => {
          selectedTasks.push(taskId);
        },
      },
    });

    // Timed row groups nudge + detail in .plan-diff-meta (separate from .plan-diff-check)
    const rows = container.querySelectorAll(".plan-diff-row");
    expect(
      rows[0]?.querySelector(".plan-diff-meta .plan-diff-time-nudge"),
    ).toBeTruthy();
    expect(
      rows[0]?.querySelector(".plan-diff-check .plan-diff-time-nudge"),
    ).toBeNull();
    expect(rows[1]?.querySelector(".plan-diff-meta")).toBeNull();

    await fireEvent.click(getByText("+15m"));
    expect(container.querySelector(".plan-diff-time-pill")?.textContent).toBe(
      "09:45",
    );
    expect(container.querySelector(".plan-diff-label-btn")?.textContent).toBe(
      "Morning standup · 09:45",
    );

    await fireEvent.click(getByText("Apply Selected (2/2)"));
    await waitFor(() =>
      expect(container.querySelectorAll(".plan-diff-task-link").length).toBe(1),
    );
    const link = container.querySelector<HTMLButtonElement>(
      ".plan-diff-task-link",
    );
    expect(link?.textContent).toContain("Morning standup");
    if (link) await fireEvent.click(link);
    expect(selectedTasks).toEqual(["t_morning"]);
  });

  test("getLlmMessages appends live proposal card status without mutating stored tool content", () => {
    const rawTool = JSON.stringify({
      proposed: true,
      count: 2,
      actions: [
        { tool: "create_task", label: "Siroko claim" },
        { tool: "update_memory", label: "Remember claim" },
      ],
    });
    const baseMsgs = (proposal: ActionProposal): ChatMessage[] => [
      { role: "user", content: "Create Siroko task" },
      {
        role: "assistant",
        content: "Here is the plan.",
        tool_calls: [
          {
            id: "call_prop_1",
            type: "function",
            function: { name: "propose_actions", arguments: "{}" },
          },
        ],
        proposal,
      },
      {
        role: "tool",
        tool_call_id: "call_prop_1",
        content: rawTool,
      },
      { role: "user", content: "Did that go through?" },
    ];

    const pendingMsgs = baseMsgs({
      id: "p_1",
      summary: "Siroko",
      status: "pending",
      actions: [
        {
          id: "a1",
          label: "Siroko claim",
          tool: "create_task",
          args: { title: "Siroko claim" },
        },
      ],
    });
    const pendingLlm = getLlmMessages(pendingMsgs);
    expect(pendingLlm[2]?.content).toBe(
      `${rawTool}\n[Card status: pending user click]`,
    );
    expect(pendingMsgs[2]?.content).toBe(rawTool);

    const appliedLlm = getLlmMessages(
      baseMsgs({
        id: "p_2",
        summary: "Siroko",
        status: "applied",
        actions: [
          {
            id: "a1",
            label: "Siroko claim",
            tool: "create_task",
            args: { title: "Siroko claim" },
            status: "applied",
            taskId: "GMTzRUBDHWerKamtnv0wJ",
          },
          {
            id: "a2",
            label: "Remember claim",
            tool: "update_memory",
            args: { content: "x" },
            status: "skipped",
          },
        ],
      }),
    );
    expect(appliedLlm[2]?.content).toBe(
      `${rawTool}\n[Card status: applied (created/updated task_ids: GMTzRUBDHWerKamtnv0wJ; 1 skipped; 0 failed)]`,
    );

    const memoryOnlyApplied = getLlmMessages(
      baseMsgs({
        id: "p_mem",
        summary: "Memory",
        status: "applied",
        actions: [
          {
            id: "a1",
            label: "Remember claim",
            tool: "update_memory",
            args: { content: "x" },
            status: "applied",
          },
          {
            id: "a2",
            label: "Fail row",
            tool: "create_task",
            args: { title: "Fail" },
            status: "failed",
          },
        ],
      }),
    );
    expect(memoryOnlyApplied[2]?.content).toBe(
      `${rawTool}\n[Card status: applied (1 applied; 0 skipped; 1 failed)]`,
    );

    const revertedLlm = getLlmMessages(
      baseMsgs({
        id: "p_3",
        summary: "Siroko",
        status: "reverted",
        actions: [
          {
            id: "a1",
            label: "Siroko claim",
            tool: "create_task",
            args: { title: "Siroko claim" },
            status: "reverted",
            taskId: "GMTzRUBDHWerKamtnv0wJ",
          },
        ],
      }),
    );
    expect(revertedLlm[2]?.content).toBe(
      `${rawTool}\n[Card status: reverted via Undo Turn]`,
    );
  });

  test("getLlmMessages links multi-round proposal status to latest propose_actions and survives trimming", () => {
    const longToolPayload = JSON.stringify({
      proposed: true,
      note: "x".repeat(900),
    });
    const msgs: ChatMessage[] = [
      { role: "user", content: "Plan this" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_prop_old",
            type: "function",
            function: { name: "propose_actions", arguments: "{}" },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "call_prop_old",
        content: JSON.stringify({ error: "invalid args" }),
      },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_prop_final",
            type: "function",
            function: { name: "propose_actions", arguments: "{}" },
          },
        ],
      },
      {
        role: "tool",
        tool_call_id: "call_prop_final",
        content: longToolPayload,
      },
      {
        role: "assistant",
        content: "Updated proposal ready.",
        proposal: {
          id: "p_final",
          summary: "Final",
          status: "applied",
          actions: [
            {
              id: "a1",
              label: "Task",
              tool: "create_task",
              args: { title: "Task" },
              status: "applied",
              taskId: "task_99",
            },
          ],
        },
      },
      { role: "user", content: "Next step?" },
    ];

    const llm = getLlmMessages(msgs, {
      trimPriorHistory: true,
      toolOutputTrimThreshold: 700,
    });
    expect(llm[2]?.content).toBe(JSON.stringify({ error: "invalid args" }));
    expect(llm[4]?.content).toContain("earlier-turn output trimmed");
    expect(llm[4]?.content).toContain(
      "\n[Card status: applied (created/updated task_ids: task_99; 0 skipped; 0 failed)]",
    );
  });

  test("buildContextSnapshot defaults activeTasksCap to 60", async () => {
    const makeApi = (count: number) =>
      ({
        getTasks: async () =>
          Array.from({ length: count }, (_, i) => ({
            id: `t_${i}`,
            title: `Task ${i}`,
            isDone: false,
          })),
        getAllProjects: async () => [],
        getAllTags: async () => [],
        getSelectedTask: async () => null,
      }) as unknown as PluginAPI;

    const snap55 = await buildContextSnapshot(makeApi(55));
    expect(snap55.activeTasks.length).toBe(55);
    expect(snap55.ctx.totalActiveTaskCount).toBeUndefined();

    const snap65 = await buildContextSnapshot(makeApi(65));
    expect(snap65.activeTasks.length).toBe(60);
    expect(snap65.ctx.totalActiveTaskCount).toBe(65);
  });

  test("getLlmMessages keeps proposal status on earlier succeeded propose_actions when a later call fails", () => {
    const okTool = JSON.stringify({ proposed: true, count: 1, actions: [] });
    const errTool = JSON.stringify({ error: "invalid args" });
    const msgs: ChatMessage[] = [
      { role: "user", content: "Plan this" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_prop_ok",
            type: "function",
            function: { name: "propose_actions", arguments: "{}" },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_prop_ok", content: okTool },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_prop_fail",
            type: "function",
            function: { name: "propose_actions", arguments: "{}" },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_prop_fail", content: errTool },
      {
        role: "assistant",
        content: "Here is the valid plan from before.",
        proposal: {
          id: "p_ok",
          summary: "Valid",
          status: "applied",
          actions: [
            {
              id: "a1",
              label: "Batch create",
              tool: "create_task",
              args: { tasks: [{ title: "A" }, { title: "B" }] },
              status: "applied",
              taskId: "t_1",
              undo: {
                type: "batch",
                items: [
                  { type: "delete_created_task", taskId: "t_1" },
                  { type: "delete_created_task", taskId: "t_2" },
                ],
              },
            },
            {
              id: "a2",
              label: "Update from undo",
              tool: "update_task",
              args: { task_id: "t_3" },
              status: "applied",
              undo: {
                type: "restore_task",
                taskId: "t_3",
                snapshot: { title: "Old" },
              },
            },
          ],
        },
      },
      { role: "user", content: "Did those go through?" },
    ];

    const llm = getLlmMessages(msgs);
    expect(llm[2]?.content).toBe(
      `${okTool}\n[Card status: applied (created/updated task_ids: t_1, t_2, t_3; 0 skipped; 0 failed)]`,
    );
    expect(llm[4]?.content).toBe(errTool);
  });

  test("getLlmMessages prefers message's own propose_actions call ID and includes reparent_task undo IDs", () => {
    const tool1 = JSON.stringify({ proposed: true, count: 1, actions: [] });
    const tool2 = JSON.stringify({ proposed: true, count: 1, actions: [] });
    const msgs: ChatMessage[] = [
      { role: "user", content: "Organize these tasks" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "propose_actions", arguments: "{}" },
          },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: tool1 },
      {
        role: "assistant",
        content: "Here is the updated plan.",
        tool_calls: [
          {
            id: "call_2",
            type: "function",
            function: { name: "propose_actions", arguments: "{}" },
          },
        ],
        proposal: {
          id: "p_2",
          summary: "Reparent",
          status: "applied",
          actions: [
            {
              id: "a1",
              label: "Adopt subtasks",
              tool: "create_task",
              args: { title: "Parent", adopt_task_ids: ["t_child"] },
              status: "applied",
              taskId: "t_parent",
              undo: {
                type: "batch",
                items: [
                  { type: "delete_created_task", taskId: "t_parent" },
                  {
                    type: "reparent_task",
                    projectId: "proj_1",
                    taskId: "t_child",
                    prevParentId: null,
                  },
                ],
              },
            },
          ],
        },
      },
      { role: "tool", tool_call_id: "call_2", content: tool2 },
      { role: "user", content: "Done?" },
    ];

    const llm = getLlmMessages(msgs);
    expect(llm[2]?.content).toBe(tool1);
    expect(llm[4]?.content).toBe(
      `${tool2}\n[Card status: applied (created/updated task_ids: t_parent, t_child; 0 skipped; 0 failed)]`,
    );
  });
});
