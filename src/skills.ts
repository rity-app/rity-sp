import type { AgentMode, PluginConfig, SkillDefinition } from "./types.ts";

export const DEFAULT_SKILLS: SkillDefinition[] = [
  {
    command: "/today",
    name: "Plan Today",
    description: "Pick a realistic short list for today from active tasks",
    mode: "plan",
    prompt:
      "Inspect today's and overdue tasks, then propose a realistic short plan for today without overpacking.",
  },
  {
    command: "/unstick",
    name: "Get Unstuck",
    description: "Find what is blocking a task and suggest one tiny first step",
    mode: "plan",
    prompt:
      "I am stuck on this task. Inspect the current or selected task, pinpoint what is blocking progress, and suggest one concrete low-friction first step.",
  },
  {
    command: "/triage",
    name: "Triage Backlog",
    description:
      "Sort overdue and unscheduled tasks into today, defer, or drop",
    mode: "plan",
    prompt:
      "Inspect overdue, unscheduled, and today's tasks (call get_tasks if totalActiveTaskCount is shown). Propose what belongs today, what to defer or drop, and any cleanup.",
  },
  {
    command: "/exam",
    name: "Study & Milestone Plan",
    description: "Plan prep blocks backwards from an exam or hard deadline",
    mode: "plan",
    prompt:
      "Inspect deadlines, active tasks, and Working Memory. Propose concrete prep sessions worked backwards from the deadline.",
  },
  {
    command: "/prep",
    name: "Plan Tomorrow",
    description: "Wrap up today and line up tomorrow's first step",
    mode: "plan",
    prompt:
      "Review today's remaining tasks and propose what to carry over, defer, or queue first for tomorrow.",
  },
  {
    command: "/compact",
    name: "Compact Chat",
    description:
      "Summarize this chat into a compact context digest (leaves Working Memory untouched)",
    builtin: true,
  },
];

export interface EditableSkill {
  command: string;
  name: string;
  description: string;
  mode: AgentMode;
  prompt: string;
}

export type ResolvedSlashCommand =
  | { type: "compact"; skill: SkillDefinition; argsText: string }
  | { type: "skill"; skill: SkillDefinition; expandedPrompt: string };

export function normalizeSkillCommand(raw: unknown): string {
  const cleaned = (typeof raw === "string" ? raw : "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-");
  if (!cleaned) return "";
  return cleaned.startsWith("/") ? cleaned : `/${cleaned}`;
}

function isSameAsDefaultSkill(
  skill: Partial<SkillDefinition> | null | undefined,
): boolean {
  if (!skill?.command) return false;
  const cmd = normalizeSkillCommand(skill.command);
  const def = DEFAULT_SKILLS.find((d) => !d.builtin && d.command === cmd);
  if (!def) return false;
  return (
    (skill.name || "") === (def.name || "") &&
    (skill.description || "") === (def.description || "") &&
    (skill.mode || "plan") === (def.mode || "plan") &&
    (skill.prompt || "") === (def.prompt || "")
  );
}

function parseCustomSkills(
  raw: string | SkillDefinition[] | null | undefined,
): EditableSkill[] {
  const custom: EditableSkill[] = [];
  if (!raw) return custom;
  try {
    const parsed: unknown = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (Array.isArray(parsed)) {
      for (const s of parsed) {
        if (
          s &&
          typeof s === "object" &&
          "command" in s &&
          "prompt" in s &&
          s.command &&
          s.prompt
        ) {
          const item = s as Partial<SkillDefinition>;
          const cmd = normalizeSkillCommand(item.command);
          if (!cmd || cmd === "/compact") continue;
          custom.push({
            command: cmd,
            name: String(item.name || cmd).trim(),
            description: String(item.description || "").trim(),
            mode: item.mode === "build" ? "build" : "plan",
            prompt: String(item.prompt).trim(),
          });
        }
      }
    }
  } catch (e) {
    console.warn("[AI] Failed to parse customSkills:", e);
  }
  return custom;
}

function parseDisabledDefaultSkills(
  raw: string | string[] | null | undefined,
): Set<string> {
  const set = new Set<string>();
  if (!raw) return set;
  try {
    const parsed: unknown = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        const cmd = normalizeSkillCommand(item);
        if (cmd && cmd !== "/compact") set.add(cmd);
      }
    }
  } catch {}
  return set;
}

export function getAllSkills(
  config: PluginConfig | null | undefined,
): SkillDefinition[] {
  const disabled = parseDisabledDefaultSkills(config?.disabledDefaultSkills);
  const custom = parseCustomSkills(config?.customSkills);

  const map = new Map<string, SkillDefinition>();
  for (const s of DEFAULT_SKILLS) {
    if (!s.builtin && disabled.has(s.command)) continue;
    if (!s.builtin) map.set(s.command, { ...s });
  }
  for (const s of custom) {
    map.set(s.command, {
      ...s,
      description: s.description || "Custom skill workflow",
    });
  }
  for (const s of DEFAULT_SKILLS) {
    if (s.builtin) map.set(s.command, { ...s });
  }
  return Array.from(map.values());
}

export function getEditableSkills(
  config: PluginConfig | null | undefined,
): EditableSkill[] {
  return getAllSkills(config)
    .filter((s) => !s.builtin)
    .map((s) => ({
      command: s.command,
      name: s.name || s.command,
      description: s.description || "",
      mode: s.mode === "build" ? "build" : "plan",
      prompt: s.prompt || "",
    }));
}

export function serializeSkillsDraft(
  activeSkills: Array<Partial<SkillDefinition>> | null | undefined,
): { customSkills: string; disabledDefaultSkills: string[] } {
  const list = Array.isArray(activeSkills) ? activeSkills : [];
  const activeCmds = new Set<string>();
  const customOut: EditableSkill[] = [];

  for (const raw of list) {
    if (!raw) continue;
    const command = normalizeSkillCommand(raw.command);
    const prompt = String(raw.prompt || "").trim();
    if (!command || command === "/compact" || !prompt) continue;
    activeCmds.add(command);
    const normalized: EditableSkill = {
      command,
      name: String(raw.name || command).trim(),
      description: String(raw.description || "").trim(),
      mode: raw.mode === "build" ? "build" : "plan",
      prompt,
    };
    if (!isSameAsDefaultSkill(normalized)) {
      customOut.push(normalized);
    }
  }

  const disabledDefaultSkills = DEFAULT_SKILLS.filter(
    (d) => !d.builtin && !activeCmds.has(d.command),
  ).map((d) => d.command);

  return {
    customSkills: customOut.length > 0 ? JSON.stringify(customOut) : "",
    disabledDefaultSkills,
  };
}

export function resolveSlashCommand(
  inputText: string,
  config: PluginConfig | null | undefined,
): ResolvedSlashCommand | null {
  const trimmed = inputText.trim();
  if (!trimmed.startsWith("/")) return null;

  const [firstToken = ""] = trimmed.split(/\s+/);
  const cmd = firstToken.toLowerCase();
  const rest = trimmed.slice(firstToken.length).trim();

  const skills = getAllSkills(config);
  const matched = skills.find((s) => s.command === cmd);
  if (!matched) return null;

  if (matched.builtin && cmd === "/compact") {
    return { type: "compact", skill: matched, argsText: rest };
  }

  const expandedPrompt = rest
    ? `[Skill ${matched.command}: ${matched.name}]\nDirective: ${matched.prompt}\n\nUser Input:\n${rest}`
    : `[Skill ${matched.command}: ${matched.name}]\nDirective: ${matched.prompt}`;

  return { type: "skill", skill: matched, expandedPrompt };
}
