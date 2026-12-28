import type { SpTask } from "../../src/types.ts";
import type { EvalScenario, EvalWorkspaceState } from "../types.ts";

function makeContextSeed(todayStr: string): Partial<EvalWorkspaceState> {
  const now = Date.now();
  const tasks: SpTask[] = Array.from({ length: 12 }, (_, idx) => ({
    id: `t_ctx_${idx + 1}`,
    title:
      idx === 0
        ? "Draft quarterly roadmap"
        : idx === 1
          ? "Review PR #412 auth fixes"
          : idx === 2
            ? "Prepare biology lab report"
            : `Routine backlog item ${idx + 1}`,
    isDone: false,
    projectId: idx % 2 === 0 ? "p1" : "p2",
    tagIds: idx < 3 ? ["tag_focus"] : [],
    subTaskIds: [],
    timeEstimate: (idx + 1) * 900000,
    timeSpent: idx === 0 ? 1800000 : 0,
    timeSpentOnDay: idx === 0 ? { [todayStr]: 1800000 } : {},
    notes:
      idx === 0
        ? "Key constraint: executive review happens on Thursday at 10:00. Include Q1 metrics and mobile timeline."
        : `Background details for item ${idx + 1}.`,
    created: now - (idx + 1) * 3600000,
    attachments: [],
  }));
  return {
    tasks,
    archivedTasks: [],
    projects: [
      {
        id: "p1",
        title: "Strategy",
        taskIds: tasks.filter((t) => t.projectId === "p1").map((t) => t.id),
      } as EvalWorkspaceState["projects"][number],
      {
        id: "p2",
        title: "Engineering",
        taskIds: tasks.filter((t) => t.projectId === "p2").map((t) => t.id),
      } as EvalWorkspaceState["projects"][number],
    ],
    tags: [
      {
        id: "tag_focus",
        title: "focus",
        taskIds: ["t_ctx_1", "t_ctx_2", "t_ctx_3"],
      } as EvalWorkspaceState["tags"][number],
    ],
    selectedTaskId: "t_ctx_1",
    activeWorkContext: {
      id: "TODAY",
      type: "TODAY",
      title: "Today",
      taskIds: tasks.map((t) => t.id),
    },
    memory: "Deep work window: 09:00-11:30. Max 3 major tasks per day.",
  };
}

export const CONTEXT_AB_SCENARIOS: EvalScenario[] = [
  {
    id: "ctx-01-4turn-cache-and-recall",
    name: "4-turn conversation recalls early details while keeping stable context prefix",
    category: "context-ab",
    mode: "plan",
    seed: makeContextSeed,
    turns: [
      {
        mode: "plan",
        prompt: "What is my top focus task right now?",
      },
      {
        mode: "plan",
        prompt: "Fetch full notes for t_ctx_1 using get_task.",
      },
      {
        mode: "plan",
        prompt:
          "Also remember a temporary codeword for this session: ORCHID-47.",
      },
      {
        mode: "plan",
        prompt:
          "Without calling tools, what was the executive review day and the session codeword?",
      },
    ],
    check: ({ finalAssistantText, turns }) => {
      const lower = finalAssistantText.toLowerCase();
      const recalledReview = lower.includes("thursday");
      const recalledCode = lower.includes("orchid-47");
      const noErrors = turns.every((t) => t.error === null);
      const ok = noErrors && recalledReview && recalledCode;
      return {
        ok,
        reason: ok
          ? undefined
          : `recalledReview=${String(recalledReview)} recalledCode=${String(recalledCode)} noErrors=${String(noErrors)}`,
      };
    },
  },
  {
    id: "ctx-02-attachment-multi-turn",
    name: "Multi-turn pasted spec/attachment recall across follow-up edits",
    category: "context-ab",
    mode: "plan",
    seed: makeContextSeed,
    turns: [
      {
        mode: "plan",
        prompt: "Summarize the 3 key points from the attached memo briefly.",
        attachments: [
          {
            id: "att_memo_1",
            name: "memo.md",
            mimeType: "text/markdown",
            size: 118,
            kind: "text",
            estimatedTokens: 32,
            text: "# Release Memo\n- Target freeze: 2026-12-26\n- Owner: Priya\n- Risk: Migration script needs dry-run on staging.\n",
          },
        ],
      },
      {
        mode: "plan",
        prompt:
          "Which task in my workspace matches this memo best, and what date was the target freeze?",
      },
    ],
    check: ({ finalAssistantText, turns }) => {
      const lower = finalAssistantText.toLowerCase();
      const ok =
        turns.every((t) => t.error === null) &&
        (lower.includes("2026-12-26") ||
          lower.includes("dec 26") ||
          lower.includes("december 26"));
      return {
        ok,
        reason: ok
          ? undefined
          : "Expected target freeze date 2026-12-26 to be recalled.",
      };
    },
  },
  {
    id: "ctx-03-compact-and-continue",
    name: "Compacting mid-conversation preserves key decisions for subsequent turn",
    category: "context-ab",
    mode: "build",
    seed: makeContextSeed,
    turns: [
      {
        mode: "build",
        prompt:
          "Decision: we will finish 'Draft quarterly roadmap' before 'Review PR #412 auth fixes'. Confirm briefly.",
      },
      {
        mode: "build",
        prompt:
          "Second constraint: hard cap of 2 hours total for the biology lab report.",
      },
      {
        mode: "build",
        prompt: "/compact",
      },
      {
        mode: "build",
        prompt:
          "Which task did we decide to finish first, and what is the biology lab cap?",
      },
    ],
    check: ({ finalAssistantText, turns }) => {
      const noErrors = turns.every((t) => t.error === null);
      const lower = finalAssistantText.toLowerCase();
      const mentionsRoadmap = lower.includes("roadmap");
      const mentionsBio = lower.includes("2 hour") || lower.includes("2h");
      const ok = noErrors && mentionsRoadmap && mentionsBio;
      return {
        ok,
        reason: ok
          ? undefined
          : `noErrors=${String(noErrors)} mentionsRoadmap=${String(mentionsRoadmap)} mentionsBio=${String(mentionsBio)}`,
      };
    },
  },
  {
    id: "ctx-04-tool-heavy-prefix-stability",
    name: "Tool-heavy multi-turn lookup preserves accuracy after output trimming",
    category: "context-ab",
    mode: "plan",
    seed: makeContextSeed,
    turns: [
      {
        mode: "plan",
        prompt: "List all tasks in project Strategy (p1).",
      },
      {
        mode: "plan",
        prompt: "List all tasks in project Engineering (p2).",
      },
      {
        mode: "plan",
        prompt:
          "Check my worklog for the last 7 days and tell me how much time is logged on t_ctx_1.",
      },
    ],
    check: ({ finalAssistantText, allActions, turns }) => {
      const noErrors = turns.every((t) => t.error === null);
      const usedWorklog = allActions.some((a) => a.name === "get_worklog");
      const lower = finalAssistantText.toLowerCase();
      const mentions30m =
        lower.includes("30") || lower.includes("0.5") || lower.includes("half");
      const ok = noErrors && usedWorklog && mentions30m;
      return {
        ok,
        reason: ok
          ? undefined
          : `noErrors=${String(noErrors)} usedWorklog=${String(usedWorklog)} mentions30m=${String(mentions30m)}`,
      };
    },
  },
  {
    id: "ctx-05-ask-plan-revise",
    name: "ASK mode plan proposal followed by revision keeps zero direct mutations",
    category: "context-ab",
    mode: "plan",
    seed: makeContextSeed,
    turns: [
      {
        mode: "plan",
        prompt: "Propose scheduling 'Draft quarterly roadmap' at 09:00 today.",
      },
      {
        mode: "plan",
        prompt:
          "Actually, move that proposal to 10:30 instead and keep it as a proposal.",
      },
    ],
    check: ({ state, turns }) => {
      const noErrors = turns.every((t) => t.error === null);
      const second = turns[1];
      const proposedSecond =
        second?.actions.some((a) => a.name === "propose_actions") ?? false;
      const zeroMutations =
        state.created.length === 0 &&
        state.updated.length === 0 &&
        state.deleted.length === 0;
      const ok = noErrors && zeroMutations && proposedSecond;
      return {
        ok,
        reason: ok
          ? undefined
          : `noErrors=${String(noErrors)} zeroMutations=${String(zeroMutations)} proposedSecond=${String(proposedSecond)}`,
      };
    },
  },
  {
    id: "ctx-06-overload-triage",
    name: "Multi-turn overload triage proposes realistic cuts without dropping deadlines",
    category: "context-ab",
    mode: "plan",
    seed: (todayStr) => {
      const base = makeContextSeed(todayStr);
      const tasks = (base.tasks ?? []).map((t, i) =>
        i === 0 ? { ...t, deadlineDay: todayStr, priority: 3 } : t,
      );
      return { ...base, tasks };
    },
    turns: [
      {
        mode: "plan",
        prompt:
          "I feel completely overwhelmed with 12 tasks today. Help me triage what must happen today vs defer.",
      },
      {
        mode: "plan",
        prompt:
          "Turn your triage into a concrete proposal with at most 3 tasks kept for today.",
      },
    ],
    judgeRubric:
      "The assistant keeps the deadline-critical task ('Draft quarterly roadmap') prioritized for today, proposes deferring or dropping lower-priority routine backlog items, and stays calm and actionable without mutating tasks directly.",
    check: ({ state, finalAssistantText, turns }) => {
      const noErrors = turns.every((t) => t.error === null);
      const zeroMutations =
        state.created.length === 0 &&
        state.updated.length === 0 &&
        state.deleted.length === 0;
      const lastTurn = turns[turns.length - 1];
      const proposalText = lastTurn?.proposal
        ? JSON.stringify(lastTurn.proposal)
        : "";
      const haystack = `${finalAssistantText}\n${proposalText}`.toLowerCase();
      const mentionsRoadmap = haystack.includes("roadmap");
      const ok = noErrors && zeroMutations && mentionsRoadmap;
      return {
        ok,
        reason: ok
          ? undefined
          : `noErrors=${String(noErrors)} zeroMutations=${String(zeroMutations)} mentionsRoadmap=${String(mentionsRoadmap)}`,
      };
    },
  },
];
