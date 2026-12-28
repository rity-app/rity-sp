(() => {
  const params = new URLSearchParams(location.search);
  const isLight = params.get("theme") === "light";
  const isEmpty = params.get("empty") === "1";
  const demo = params.get("demo") || "";
  const isDemoPlan = demo === "plan";
  const isDemoOverload = demo === "overload";
  const isDemoStreaming = demo === "streaming";
  const isDemoErrors = demo === "errors";
  if (isEmpty || demo) {
    try {
      localStorage.clear();
    } catch {
      /* ignore */
    }
  }
  document.documentElement.style.setProperty(
    "--is-dark-theme",
    isLight ? "0" : "1",
  );
  const synced = {};
  if (!isEmpty) {
    synced.config = JSON.stringify({
      provider: "openrouter",
      model: "openai/gpt-4o-mini",
      showThoughts: true,
      showToolCalls: true,
    });
  }
  if (isDemoPlan) {
    const demoConvId = "conv_demo_plan";
    const samplePhotoSvg =
      "data:image/svg+xml;utf8," +
      encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="180" viewBox="0 0 320 180"><rect width="320" height="180" fill="#1e293b"/><text x="160" y="84" fill="#f8fafc" font-family="sans-serif" font-size="16" text-anchor="middle">Schedule Board Preview</text><text x="160" y="110" fill="#94a3b8" font-family="monospace" font-size="12" text-anchor="middle">14:00 Deep Work · 15:00 Changelog</text></svg>',
      );
    synced["conv-meta"] = JSON.stringify({
      activeId: demoConvId,
      metaUpdatedAt: Date.now(),
      order: [demoConvId],
    });
    synced[`conv:${demoConvId}`] = JSON.stringify({
      id: demoConvId,
      title: "Afternoon Plan",
      createdAt: Date.now() - 120000,
      updatedAt: Date.now(),
      messages: [
        {
          role: "user",
          content: "Earlier morning check-in before compaction.",
          compacted: true,
          timestamp: Date.now() - 110000,
        },
        {
          role: "assistant",
          content:
            "**[Active Context Digest]**\nCompleted morning triage. Focus this afternoon is TypeScript migration review and launch changelog.",
          isCompactDigest: true,
          timestamp: Date.now() - 90000,
        },
        {
          role: "user",
          content: "/today Plan my afternoon focus blocks",
          timestamp: Date.now() - 50000,
          attachments: [
            {
              id: "att_demo_board",
              name: "schedule-board.svg",
              mimeType: "image/svg+xml",
              size: 42000,
              kind: "image",
              estimatedTokens: 320,
              dataUrl: samplePhotoSvg,
            },
          ],
        },
        {
          role: "assistant",
          content:
            "Here is a realistic afternoon schedule based on your active tasks. Uncheck anything you want to skip, tweak times inline with **±15m**, and click **Apply Selected**.\n\n| Time | Focus Block | Project / Context | Duration | Notes |\n| --- | --- | --- | --- | --- |\n| 14:00 | Review TypeScript migration | Core Engineering (#deep-work) | 45m | Verify strict null checks and bundle size |\n| 15:00 | Write launch changelog | Release Prep (#writing) | 30m | Summarize user-facing UX upgrades |\n| 15:45 | Draft release notes | Release Prep (#admin) | 20m | Finalize checklist before tagging |",
          timestamp: Date.now() - 10000,
          proposal: {
            id: "prop_demo_1",
            summary: "Afternoon focus schedule (2h 15m)",
            status: "pending",
            actions: [
              {
                id: "a1",
                label: "Schedule Review TypeScript migration",
                detail: "14:00 · 45m",
                tool: "update_task",
                args: {
                  task_id: "t1",
                  due_day: new Date().toISOString().slice(0, 10),
                  planned_time: "14:00",
                },
              },
              {
                id: "a2",
                label: "Write launch changelog",
                detail: "15:00 · 30m",
                tool: "create_task",
                args: {
                  title: "Write launch changelog",
                  planned_time: "15:00",
                  time_estimate: 1800000,
                },
              },
              {
                id: "a3",
                label: "Plan Draft release notes for today",
                detail: "Today",
                tool: "plan_tasks_for_today",
                args: { task_ids: ["t2"] },
              },
            ],
          },
        },
      ],
    });
  }
  if (isDemoStreaming) {
    const cid = "conv_demo_streaming";
    synced["conv-meta"] = JSON.stringify({
      activeId: cid,
      metaUpdatedAt: Date.now(),
      order: [cid],
    });
    synced[`conv:${cid}`] = JSON.stringify({
      id: cid,
      title: "Thought & Tool Timeline",
      createdAt: Date.now() - 45000,
      updatedAt: Date.now(),
      messages: [
        {
          role: "user",
          content: "/triage Sort my active tasks and flag today's focus block",
          timestamp: Date.now() - 40000,
        },
        {
          role: "assistant",
          content:
            "I reviewed your active tasks and scheduled the top two items for today with a clear 17:30 finish line.",
          timestamp: Date.now() - 5000,
          steps: [
            {
              type: "thought",
              text: "Checking active tasks and worklog capacity before proposing a bounded schedule.",
              ms: 1420,
            },
            {
              type: "tool",
              name: "get_tasks",
              summary: "2 active tasks",
              ok: true,
            },
            {
              type: "tool",
              name: "plan_tasks_for_today",
              summary: "Review TypeScript migration",
              ok: true,
              undo: {
                type: "restore_task",
                taskId: "t1",
                snapshot: { dueDay: null },
              },
            },
          ],
          meta: {
            model: "openai/gpt-4o-mini",
            promptTokens: 1840,
            completionTokens: 215,
            reasoningTokens: 96,
            cachedTokens: 1200,
            cost: 0.0004,
            thinkingMs: 1420,
          },
        },
      ],
    });
  }
  if (isDemoErrors) {
    const cid = "conv_demo_errors";
    synced["conv-meta"] = JSON.stringify({
      activeId: cid,
      metaUpdatedAt: Date.now(),
      order: [cid],
    });
    synced[`conv:${cid}`] = JSON.stringify({
      id: cid,
      title: "Error Recovery Demo",
      createdAt: Date.now() - 45000,
      updatedAt: Date.now(),
      messages: [
        {
          role: "user",
          content: "Create a 3rd-level subtask and schedule it for 2026-02-30",
          timestamp: Date.now() - 40000,
        },
        {
          role: "assistant",
          content:
            "Super Productivity rejected 3-level nesting and `2026-02-30` is not a valid calendar date. Pick a valid date or attach the task under a top-level parent.",
          timestamp: Date.now() - 5000,
          steps: [
            {
              type: "tool",
              name: "create_task",
              summary: "Super Productivity only supports 2 task levels",
              ok: false,
            },
          ],
        },
      ],
    });
  }
  const todayIso = new Date().toISOString().slice(0, 10);
  const demoTasks = isDemoOverload
    ? Array.from({ length: 25 }, (_, i) => {
        const d = new Date(Date.now() - (i + 1) * 86400000)
          .toISOString()
          .slice(0, 10);
        return {
          id: `ov_${i + 1}`,
          title: `Overdue task #${i + 1}: ${i % 3 === 0 ? "Deep work block" : i % 3 === 1 ? "Admin follow-up" : "Exam prep review"}`,
          isDone: false,
          projectId: "p1",
          tagIds: i % 2 === 0 ? ["tag_focus"] : [],
          subTaskIds: [],
          dueDay: d,
          deadlineDay: i < 5 ? todayIso : undefined,
          priority: i < 4 ? 3 : i < 10 ? 2 : 1,
          timeEstimate: 1800000,
          timeSpent: i % 4 === 0 ? 900000 : 0,
          timeSpentOnDay: i % 4 === 0 ? { [d]: 900000 } : {},
          created: Date.now() - (i + 2) * 86400000,
        };
      })
    : [
        {
          id: "t1",
          title: "Review TypeScript migration",
          isDone: false,
          projectId: "p1",
          tagIds: [],
          subTaskIds: [],
          timeEstimate: 1800000,
          timeSpent: 0,
          created: Date.now(),
        },
        {
          id: "t2",
          title: "Draft release notes",
          isDone: false,
          projectId: "p1",
          tagIds: [],
          subTaskIds: [],
          timeEstimate: 900000,
          timeSpent: 0,
          created: Date.now(),
        },
      ];
  const secrets = isEmpty ? {} : { "apiKey:openrouter": "sk-preview-mock" };
  window.PluginAPI = {
    cfg: {
      theme: isLight ? "light" : "dark",
      appVersion: "20.3.2",
      platform: "web",
      isDev: true,
    },
    Hooks: {
      DATA_CHANGED: "dataChanged",
      DAY_CHANGE: "dayChange",
      CURRENT_TASK_CHANGE: "currentTaskChange",
      WORK_CONTEXT_CHANGE: "workContextChange",
      PERSISTED_DATA_CHANGED: "persistedDataChanged",
    },
    registerHook() {},
    showSnack: ({ msg, type }) => console.log("[Snack]", type || "INFO", msg),
    openDialog: async ({ title, buttons }) => {
      const ok = window.confirm(title || "Confirm?");
      return ok ? buttons?.[buttons.length - 1]?.label : buttons?.[0]?.label;
    },
    getTasks: async () => demoTasks,
    addTask: async () =>
      `demo_created_${Math.random().toString(36).slice(2, 6)}`,
    updateTask: async () => {},
    deleteTask: async () => {},
    dispatchAction: () => {},
    getAllProjects: async () => [
      {
        id: "p1",
        title: "AI Plugin",
        taskIds: ["t1", "t2"],
        backlogTaskIds: [],
        noteIds: [],
        theme: {},
        advancedCfg: {},
      },
    ],
    getAllTags: async () => [],
    getSelectedTask: async () => null,
    getActiveWorkContext: async () => ({
      id: "TODAY",
      type: "TODAY",
      title: "Today",
      taskIds: ["t1", "t2"],
    }),
    getDayContext: async () => ({
      todayStr: new Date().toISOString().slice(0, 10),
      startOfNextDayDiffMs: 0,
    }),
    loadSyncedData: async (k) => (k ? (synced[k] ?? null) : null),
    persistDataSynced: async (v, k) => {
      if (k) synced[k] = v;
    },
    listSyncedDataKeys: async (p = "") =>
      Object.keys(synced)
        .filter((k) => k.startsWith(p))
        .sort(),
    getSecret: async (k) => secrets[k] ?? null,
    setSecret: async (k, v) => {
      secrets[k] = v;
    },
    deleteSecret: async (k) => {
      delete secrets[k];
    },
  };
})();
