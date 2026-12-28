#!/usr/bin/env node
/**
 * LLM tool-calling eval & paired A/B benchmark runner.
 *
 * Examples:
 *   node evals/runner.ts --suite regression
 *   node evals/runner.ts --suite context-ab --trials 3 --ab-builtin trim-vs-keep
 *   node evals/runner.ts --suite all --models openai/gpt-4o-mini --judge
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  type AgentActionRecord,
  restoreStats,
  runAgentTurn,
  runCompactTurn,
} from "../src/agent.ts";
import type {
  ActionProposal,
  ConversationsStore,
  PluginConfig,
  ProviderId,
} from "../src/types.ts";
import { runBinaryJudge } from "./judge.ts";
import { createEvalMockHost } from "./mock-host.ts";
import {
  computeMcNemar,
  computePassMetrics,
  pairedBootstrapCI,
} from "./stats.ts";
import { CONTEXT_AB_SCENARIOS } from "./suites/context-ab.ts";
import { REGRESSION_SCENARIOS } from "./suites/regression.ts";
import type {
  EvalScenario,
  EvalSummary,
  EvalTrialResult,
  EvalTurnOutcome,
  EvalVariant,
} from "./types.ts";

if (existsSync(".env.local") && typeof process.loadEnvFile === "function") {
  process.loadEnvFile(".env.local");
}

const BUILTIN_AB_PRESETS: Record<string, [EvalVariant, EvalVariant]> = {
  "trim-vs-keep": [
    {
      id: "trim",
      label: "Trim prior history",
      configOverrides: { trimPriorHistory: true },
    },
    {
      id: "keep",
      label: "Keep full history",
      configOverrides: { trimPriorHistory: false },
    },
  ],
  "ctx-placement": [
    {
      id: "before-last-user",
      label: "Context before last user",
      contextStrategy: { contextPlacement: "before-last-user" },
    },
    {
      id: "system-tail",
      label: "Context in system tail",
      contextStrategy: { contextPlacement: "system-tail" },
    },
  ],
  "tool-trim-cap": [
    {
      id: "trim-700",
      label: "Tool output cap 700",
      contextStrategy: { toolOutputTrimThreshold: 700 },
    },
    {
      id: "trim-2000",
      label: "Tool output cap 2000",
      contextStrategy: { toolOutputTrimThreshold: 2000 },
    },
  ],
  effort: [
    {
      id: "effort-low",
      label: "Reasoning effort low",
      configOverrides: { reasoningEffort: "low" },
    },
    {
      id: "effort-high",
      label: "Reasoning effort high",
      configOverrides: { reasoningEffort: "high" },
    },
  ],
  "tasks-cap": [
    {
      id: "cap-15",
      label: "Active tasks cap 15",
      contextStrategy: { activeTasksCap: 15 },
    },
    {
      id: "cap-35",
      label: "Active tasks cap 35",
      contextStrategy: { activeTasksCap: 35 },
    },
  ],
};

function resolveBaseConfig(modelOverride?: string): PluginConfig {
  const orKey = process.env.OPENROUTER_API_KEY || "";
  const googleKey = process.env.GOOGLE_API_KEY || "";
  const oaiKey = process.env.OPENAI_API_KEY || "";
  let provider: ProviderId = "openrouter";
  let apiKey = orKey;
  let baseUrl = process.env.EVAL_BASE_URL || "https://openrouter.ai/api/v1";
  let defaultModel = "openai/gpt-4o-mini";

  if (!apiKey && oaiKey) {
    provider = "custom";
    apiKey = oaiKey;
    baseUrl = process.env.EVAL_BASE_URL || "https://api.openai.com/v1";
    defaultModel = "gpt-4o-mini";
  } else if (!apiKey && googleKey) {
    provider = "google";
    apiKey = googleKey;
    baseUrl =
      process.env.EVAL_BASE_URL ||
      "https://generativelanguage.googleapis.com/v1beta";
    defaultModel = "gemini-2.5-flash";
  }

  return {
    provider,
    apiKey,
    baseUrl,
    model: modelOverride || process.env.EVAL_MODEL || defaultModel,
    temperature: 0,
  };
}

async function loadLocalScenarios(): Promise<EvalScenario[]> {
  const localDir = resolve("evals/local");
  if (!existsSync(localDir)) return [];
  const files = readdirSync(localDir).filter((f) => f.endsWith(".ts"));
  const loaded: EvalScenario[] = [];
  for (const file of files) {
    const mod = (await import(pathToFileURL(resolve(localDir, file)).href)) as {
      default?: EvalScenario[];
      SCENARIOS?: EvalScenario[];
    };
    const items = mod.default ?? mod.SCENARIOS ?? [];
    for (const item of items) {
      loaded.push(item);
    }
  }
  return loaded;
}

function quantile(values: readonly number[], q: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.max(
    0,
    Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1))),
  );
  return sorted[idx] ?? 0;
}

function summarize(
  variant: EvalVariant,
  results: readonly EvalTrialResult[],
): EvalSummary {
  const byScenario = new Map<string, boolean[]>();
  const byCategoryMap = new Map<string, { passed: number; total: number }>();
  let totalPromptTokens = 0;
  let totalCompletionTokens = 0;
  let totalCachedTokens = 0;
  let totalCost = 0;
  let hasCost = false;
  let totalToolCalls = 0;
  let totalToolErrors = 0;
  const latencies: number[] = [];
  const firstBytes: number[] = [];

  for (const r of results) {
    const arr = byScenario.get(r.scenarioId) ?? [];
    arr.push(r.passed);
    byScenario.set(r.scenarioId, arr);

    const cat = byCategoryMap.get(r.category) ?? { passed: 0, total: 0 };
    cat.total++;
    if (r.passed) cat.passed++;
    byCategoryMap.set(r.category, cat);

    totalPromptTokens += r.promptTokens;
    totalCompletionTokens += r.completionTokens;
    totalCachedTokens += r.cachedTokens;
    if (r.cost !== null) {
      totalCost += r.cost;
      hasCost = true;
    }
    totalToolCalls += r.toolCalls;
    totalToolErrors += r.toolErrors;
    latencies.push(r.durationMs);
    if (r.httpFirstByteMs !== null) {
      firstBytes.push(r.httpFirstByteMs);
    }
  }

  let passAtKSum = 0;
  let passPowKSum = 0;
  for (const outcomes of byScenario.values()) {
    const pm = computePassMetrics(outcomes);
    passAtKSum += pm.passAtK;
    passPowKSum += pm.passPowK;
  }

  const scenarioCount = byScenario.size;
  const passed = results.filter((r) => r.passed).length;
  const byCategory: EvalSummary["byCategory"] = {};
  for (const [cat, counts] of byCategoryMap.entries()) {
    byCategory[cat] = {
      passed: counts.passed,
      total: counts.total,
      passRate: counts.total > 0 ? counts.passed / counts.total : 0,
    };
  }

  const meanLatencyMs =
    latencies.length > 0
      ? latencies.reduce((a, b) => a + b, 0) / latencies.length
      : 0;
  const meanHttpFirstByteMs =
    firstBytes.length > 0
      ? firstBytes.reduce((a, b) => a + b, 0) / firstBytes.length
      : null;

  return {
    variantId: variant.id,
    label: variant.label,
    trials: results.length,
    scenarios: scenarioCount,
    passed,
    passRate: results.length > 0 ? passed / results.length : 0,
    passAtK: scenarioCount > 0 ? passAtKSum / scenarioCount : 0,
    passPowK: scenarioCount > 0 ? passPowKSum / scenarioCount : 0,
    totalPromptTokens,
    totalCompletionTokens,
    totalCachedTokens,
    cacheHitRate:
      totalPromptTokens > 0 ? totalCachedTokens / totalPromptTokens : 0,
    totalCost: hasCost ? totalCost : null,
    meanLatencyMs,
    meanHttpFirstByteMs,
    p50LatencyMs: quantile(latencies, 0.5),
    p95LatencyMs: quantile(latencies, 0.95),
    meanToolCalls: results.length > 0 ? totalToolCalls / results.length : 0,
    meanToolErrors: results.length > 0 ? totalToolErrors / results.length : 0,
    byCategory,
  };
}

async function runPool<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let cursor = 0;
  const runners = Array.from(
    { length: Math.max(1, Math.min(concurrency, items.length)) },
    async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        const item = items[idx];
        if (item !== undefined) {
          results[idx] = await worker(item, idx);
        }
      }
    },
  );
  await Promise.all(runners);
  return results;
}

async function runSingleTrial(
  scenario: EvalScenario,
  variant: EvalVariant,
  baseConfig: PluginConfig,
  trialIndex: number,
  useJudge: boolean,
  timeoutMs: number,
): Promise<EvalTrialResult> {
  const todayStr = new Date().toISOString().slice(0, 10);
  const seed = scenario.seed ? scenario.seed(todayStr) : {};
  const mock = createEvalMockHost(seed, {
    todayStr,
    ...(scenario.autoConfirm ? { autoConfirm: true } : {}),
  });
  const tokenStats = restoreStats();
  const convId = `eval_${scenario.id}_${variant.id}_${trialIndex}`;
  const conversations: ConversationsStore = {
    activeId: convId,
    list: [{ id: convId, title: scenario.name, messages: [] }],
  };
  const cfg: PluginConfig = {
    ...baseConfig,
    ...variant.configOverrides,
  };

  const turnOutcomes: EvalTurnOutcome[] = [];
  const allActions: AgentActionRecord[] = [];
  let trialError: string | null = null;
  const startAll = performance.now();

  for (const turn of scenario.turns) {
    const mode = variant.modeOverride ?? turn.mode ?? scenario.mode ?? "plan";
    const tStart = performance.now();
    const prevCost = tokenStats.sessionCost ?? 0;
    const memoryBefore = mock.getMemory();
    let assistantText = "";
    let reasoning = "";
    let turnActions: AgentActionRecord[] = [];
    let proposal: ActionProposal | null = null;
    let turnError: string | null = null;
    let toolRounds = 0;
    let turnPromptTokens = 0;
    let turnCompletionTokens = 0;
    let turnCachedTokens = 0;
    let turnTotalTokens = 0;

    const ac = new AbortController();
    const timer = setTimeout(
      () =>
        ac.abort(
          new Error(
            `Eval turn timed out after ${Math.round(timeoutMs / 1000)}s`,
          ),
        ),
      timeoutMs,
    );
    try {
      if (turn.prompt.trim().startsWith("/compact")) {
        const res = await runCompactTurn({
          pluginAPI: {} as PluginAPI,
          host: mock.host,
          conversations,
          convId,
          extraInstruction: turn.prompt.replace(/^\/compact\s*/i, ""),
          config: cfg,
          workingMemory: mock.getMemory(),
          tokenStats,
          abortController: ac,
        });
        assistantText = res.summary ?? "";
        if (res.usage) {
          turnPromptTokens = res.usage.promptTokens || 0;
          turnCompletionTokens = res.usage.completionTokens || 0;
          turnCachedTokens = res.usage.cachedTokens || 0;
          turnTotalTokens =
            res.usage.totalTokens || turnPromptTokens + turnCompletionTokens;
        }
      } else {
        await runAgentTurn({
          pluginAPI: {} as PluginAPI,
          host: mock.host,
          conversations,
          convId,
          outboundPrompt: turn.prompt,
          ...(turn.attachments ? { attachments: turn.attachments } : {}),
          config: cfg,
          currentMode: mode,
          currentTaskId: turn.currentTaskId ?? null,
          workingMemory: mock.getMemory(),
          getWorkingMemory: mock.getMemory,
          tokenStats,
          abortController: ac,
          ...(variant.contextStrategy
            ? { contextStrategy: variant.contextStrategy }
            : {}),
          onEvent(ev) {
            if (ev.type === "tool-round") {
              toolRounds++;
            }
            if (ev.type === "assistant-final") {
              assistantText = ev.content ?? "";
              reasoning = ev.reasoning ?? "";
              turnActions = ev.allActions ?? [];
              proposal = ev.proposal ?? null;
              if (ev.meta) {
                turnPromptTokens = ev.meta.promptTokens || 0;
                turnCompletionTokens = ev.meta.completionTokens || 0;
                turnCachedTokens = ev.meta.cachedTokens || 0;
                turnTotalTokens = turnPromptTokens + turnCompletionTokens;
              }
            }
            if (ev.type === "aborted") {
              turnActions = ev.allActions ?? turnActions;
              if (ev.meta) {
                turnPromptTokens = ev.meta.promptTokens || 0;
                turnCompletionTokens = ev.meta.completionTokens || 0;
                turnCachedTokens = ev.meta.cachedTokens || 0;
                turnTotalTokens = turnPromptTokens + turnCompletionTokens;
              }
              const reason = ac.signal.reason;
              turnError =
                reason instanceof Error
                  ? reason.message
                  : typeof reason === "string" && reason
                    ? reason
                    : "Eval turn aborted";
              trialError = turnError;
            }
            if (ev.type === "error") {
              if (ev.meta) {
                turnPromptTokens = ev.meta.promptTokens || 0;
                turnCompletionTokens = ev.meta.completionTokens || 0;
                turnCachedTokens = ev.meta.cachedTokens || 0;
                turnTotalTokens = turnPromptTokens + turnCompletionTokens;
              }
              turnError = ev.message ?? "Agent turn error";
              trialError = turnError;
            }
          },
        });
      }
    } catch (err) {
      turnError = err instanceof Error ? err.message : String(err);
      trialError = turnError;
    } finally {
      clearTimeout(timer);
    }

    for (const act of turnActions) {
      allActions.push(act);
    }

    const turnCost =
      tokenStats.sessionCost !== null
        ? tokenStats.sessionCost - prevCost
        : null;
    turnOutcomes.push({
      prompt: turn.prompt,
      mode,
      assistantText,
      reasoning,
      actions: turnActions,
      error: turnError,
      promptTokens: turnPromptTokens,
      completionTokens: turnCompletionTokens,
      cachedTokens: turnCachedTokens,
      totalTokens: turnTotalTokens,
      cost: turnCost,
      durationMs: performance.now() - tStart,
      toolRounds,
      proposal,
      memoryBefore,
      memoryAfter: mock.getMemory(),
    });
  }

  const finalAssistantText =
    turnOutcomes[turnOutcomes.length - 1]?.assistantText ?? "";

  let judgeResult: { pass: boolean; reason: string } | undefined;
  const invokeJudge = async (
    rubric: string,
    extraContext?: string,
  ): Promise<{ pass: boolean; reason: string }> => {
    const res = await runBinaryJudge({
      apiKey: cfg.apiKey ?? "",
      baseUrl: cfg.baseUrl,
      provider: cfg.provider,
      model: process.env.EVAL_JUDGE_MODEL || cfg.model || "openai/gpt-4o-mini",
      rubric,
      userPrompt: scenario.turns.map((t) => t.prompt).join("\n---\n"),
      assistantOutput: finalAssistantText,
      toolTrace: extraContext ?? JSON.stringify(allActions).slice(0, 4000),
    });
    return { pass: res.pass, reason: res.reason };
  };

  let passed = false;
  let reason = "";
  try {
    const checkOut = await scenario.check({
      state: mock.getState(),
      initialState: mock.getInitialState(),
      turns: turnOutcomes,
      allActions,
      finalAssistantText,
      judge: invokeJudge,
    });
    if (typeof checkOut === "boolean") {
      passed = checkOut;
      reason = checkOut ? "ok" : "check returned false";
    } else {
      passed = checkOut.ok;
      reason = checkOut.reason ?? (checkOut.ok ? "ok" : "check failed");
    }

    if (passed && useJudge && scenario.judgeRubric) {
      judgeResult = await invokeJudge(scenario.judgeRubric);
      if (!judgeResult.pass) {
        passed = false;
        reason = `judge: ${judgeResult.reason}`;
      }
    }
  } catch (err) {
    passed = false;
    reason = err instanceof Error ? err.message : String(err);
  }

  const toolErrors = allActions.filter((a) => {
    const res = a.result;
    return Boolean(
      res &&
      typeof res === "object" &&
      "error" in res &&
      (res as Record<string, unknown>).error,
    );
  }).length;

  const trialPromptTokens = turnOutcomes.reduce(
    (sum, t) => sum + t.promptTokens,
    0,
  );
  const trialCompletionTokens = turnOutcomes.reduce(
    (sum, t) => sum + t.completionTokens,
    0,
  );
  const trialCachedTokens = turnOutcomes.reduce(
    (sum, t) => sum + t.cachedTokens,
    0,
  );
  const trialTotalTokens = turnOutcomes.reduce(
    (sum, t) => sum + t.totalTokens,
    0,
  );

  const httpLatencies = mock.collector.latenciesMs;
  const httpFirstByteMs =
    httpLatencies.length > 0
      ? httpLatencies.reduce((a, b) => a + b, 0) / httpLatencies.length
      : null;

  return {
    scenarioId: scenario.id,
    scenarioName: scenario.name,
    category: scenario.category,
    variantId: variant.id,
    trialIndex,
    passed,
    reason,
    error: trialError,
    promptTokens: trialPromptTokens,
    completionTokens: trialCompletionTokens,
    cachedTokens: trialCachedTokens,
    totalTokens: trialTotalTokens,
    cost: tokenStats.sessionCost,
    durationMs: performance.now() - startAll,
    httpFirstByteMs,
    httpRequests: mock.collector.requests,
    toolCalls: allActions.length,
    toolErrors,
    turns: turnOutcomes,
    ...(judgeResult ? { judgeResult } : {}),
  };
}

function parseVariantSpec(spec: string, fallbackId: string): EvalVariant {
  const raw =
    !spec.startsWith("{") && existsSync(spec)
      ? readFileSync(spec, "utf8").trim()
      : spec;
  if (raw.startsWith("{")) {
    const parsed = JSON.parse(raw) as Partial<EvalVariant>;
    return {
      id: parsed.id ?? fallbackId,
      label: parsed.label ?? fallbackId,
      ...(parsed.configOverrides
        ? { configOverrides: parsed.configOverrides }
        : {}),
      ...(parsed.contextStrategy
        ? { contextStrategy: parsed.contextStrategy }
        : {}),
      ...(parsed.modeOverride ? { modeOverride: parsed.modeOverride } : {}),
    };
  }
  return { id: spec, label: spec };
}

function buildMarkdownReport(
  summaries: readonly EvalSummary[],
  abComparison: string,
): string {
  const lines = [
    "# LLM Eval Report",
    "",
    "| Variant | Passed | Pass Rate | pass@k | pass^k | Cache Hit | Cost | Mean TTFT ms | p50 ms |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const s of summaries) {
    const costStr = s.totalCost !== null ? `$${s.totalCost.toFixed(4)}` : "—";
    const ttftStr =
      s.meanHttpFirstByteMs !== null ? s.meanHttpFirstByteMs.toFixed(0) : "—";
    lines.push(
      `| ${s.label} | ${s.passed}/${s.trials} | ${(s.passRate * 100).toFixed(1)}% | ${(s.passAtK * 100).toFixed(1)}% | ${(s.passPowK * 100).toFixed(1)}% | ${(s.cacheHitRate * 100).toFixed(1)}% | ${costStr} | ${ttftStr} | ${s.p50LatencyMs.toFixed(0)} |`,
    );
  }
  if (abComparison) {
    lines.push("", abComparison);
  }
  return lines.join("\n") + "\n";
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      suite: { type: "string", default: "regression" },
      trials: { type: "string", default: "1" },
      concurrency: { type: "string", default: "2" },
      timeout: { type: "string", default: "90000" },
      models: { type: "string", default: "" },
      filter: { type: "string", default: "" },
      "ab-builtin": { type: "string", default: "" },
      "ab-a": { type: "string", default: "" },
      "ab-b": { type: "string", default: "" },
      judge: { type: "boolean", default: false },
    },
    strict: false,
  });

  const suiteName = String(values.suite || "regression");
  const trials = Math.max(
    1,
    Number.parseInt(String(values.trials || "1"), 10) || 1,
  );
  const concurrency = Math.max(
    1,
    Number.parseInt(String(values.concurrency || "2"), 10) || 2,
  );
  const timeoutMs = Math.max(
    10_000,
    Number.parseInt(String(values.timeout || "90000"), 10) || 90_000,
  );
  const filter = String(values.filter || "")
    .trim()
    .toLowerCase();
  const abBuiltin = String(values["ab-builtin"] || "").trim();
  const abA = String(values["ab-a"] || "").trim();
  const abB = String(values["ab-b"] || "").trim();
  const useJudge = Boolean(values.judge);

  let variants: EvalVariant[] = [];
  if (abBuiltin) {
    const preset = BUILTIN_AB_PRESETS[abBuiltin];
    if (!preset) {
      console.error(
        `Unknown --ab-builtin preset "${abBuiltin}". Valid presets: ${Object.keys(BUILTIN_AB_PRESETS).join(", ")}`,
      );
      process.exit(2);
    }
    variants = [preset[0], preset[1]];
  } else if (abA && abB) {
    variants = [parseVariantSpec(abA, "A"), parseVariantSpec(abB, "B")];
  } else {
    variants = [{ id: "default", label: "default" }];
  }

  const localScenarios = await loadLocalScenarios();
  let scenarios: EvalScenario[] = [];
  if (suiteName === "regression") {
    scenarios = [...REGRESSION_SCENARIOS];
  } else if (suiteName === "context-ab") {
    scenarios = [...CONTEXT_AB_SCENARIOS];
  } else if (suiteName === "local") {
    scenarios = [...localScenarios];
  } else if (suiteName === "all") {
    scenarios = [
      ...REGRESSION_SCENARIOS,
      ...CONTEXT_AB_SCENARIOS,
      ...localScenarios,
    ];
  } else {
    console.error(
      `Unknown --suite "${suiteName}". Valid suites: regression, context-ab, local, all`,
    );
    process.exit(2);
  }

  if (filter) {
    scenarios = scenarios.filter(
      (s) =>
        s.id.toLowerCase().includes(filter) ||
        s.name.toLowerCase().includes(filter) ||
        s.category.toLowerCase().includes(filter),
    );
  }

  const modelsArg = String(values.models || "").trim();
  const modelList = modelsArg
    ? modelsArg
        .split(",")
        .map((m) => m.trim())
        .filter(Boolean)
    : [""];

  const probeCfg = resolveBaseConfig(modelList[0] || undefined);
  if (!probeCfg.apiKey) {
    console.error(
      "Missing API key. Set OPENROUTER_API_KEY, OPENAI_API_KEY, or GOOGLE_API_KEY (or add to .env.local).",
    );
    process.exit(2);
  }

  const allResults: EvalTrialResult[] = [];
  const allSummaries: EvalSummary[] = [];
  const variantResults = new Map<string, EvalTrialResult[]>();

  for (const modelName of modelList) {
    const baseCfg = resolveBaseConfig(modelName || undefined);
    const effectiveVariants: EvalVariant[] = variants.map((variant) =>
      modelList.length > 1
        ? {
            ...variant,
            id: `${modelName || baseCfg.model}:${variant.id}`,
            label: `${modelName || baseCfg.model} (${variant.label})`,
          }
        : variant,
    );

    // Interleave A/B jobs per (scenario, trial) to prevent KV-cache warmth
    // and time-of-day ordering bias between Arm A and Arm B.
    const jobs: Array<{
      scenario: EvalScenario;
      variant: EvalVariant;
      trialIndex: number;
    }> = [];
    for (const scenario of scenarios) {
      for (let t = 0; t < trials; t++) {
        for (const variant of effectiveVariants) {
          jobs.push({ scenario, variant, trialIndex: t });
        }
      }
    }

    const results = await runPool(jobs, concurrency, async (job) => {
      const r = await runSingleTrial(
        job.scenario,
        job.variant,
        baseCfg,
        job.trialIndex,
        useJudge,
        timeoutMs,
      );
      const tag = r.passed ? "PASS" : "FAIL";
      const detail = r.error
        ? r.reason
          ? `${r.error} (${r.reason})`
          : r.error
        : r.reason;
      console.log(
        `${tag}  [${job.variant.id}] ${r.scenarioId} #${r.trialIndex + 1} (${r.durationMs.toFixed(0)}ms)${r.passed ? "" : ` — ${detail}`}`,
      );
      return r;
    });

    allResults.push(...results);
    for (const variant of effectiveVariants) {
      const vResults = results.filter((r) => r.variantId === variant.id);
      variantResults.set(variant.id, vResults);
      allSummaries.push(summarize(variant, vResults));
    }
  }

  const abSections: string[] = [];
  if (variants.length === 2 && variants[0] && variants[1]) {
    for (const modelName of modelList) {
      const baseCfg = resolveBaseConfig(modelName || undefined);
      const modelLabel = modelName || baseCfg.model || "default";
      const idA =
        modelList.length > 1
          ? `${modelLabel}:${variants[0].id}`
          : variants[0].id;
      const idB =
        modelList.length > 1
          ? `${modelLabel}:${variants[1].id}`
          : variants[1].id;
      const resA = variantResults.get(idA) ?? [];
      const resB = variantResults.get(idB) ?? [];
      const mapB = new Map(
        resB.map((r) => [`${r.scenarioId}#${r.trialIndex}`, r]),
      );
      const aPass: boolean[] = [];
      const bPass: boolean[] = [];
      const costDiffs: number[] = [];
      const cacheDiffs: number[] = [];
      const ttftDiffs: number[] = [];
      const durationDiffs: number[] = [];

      for (const a of resA) {
        const b = mapB.get(`${a.scenarioId}#${a.trialIndex}`);
        if (!b) continue;
        aPass.push(a.passed);
        bPass.push(b.passed);
        if (a.cost !== null && b.cost !== null) {
          costDiffs.push(b.cost - a.cost);
        }
        const aCache = a.promptTokens > 0 ? a.cachedTokens / a.promptTokens : 0;
        const bCache = b.promptTokens > 0 ? b.cachedTokens / b.promptTokens : 0;
        cacheDiffs.push(bCache - aCache);
        if (a.httpFirstByteMs !== null && b.httpFirstByteMs !== null) {
          ttftDiffs.push(b.httpFirstByteMs - a.httpFirstByteMs);
        }
        durationDiffs.push(b.durationMs - a.durationMs);
      }

      const mcnemar = computeMcNemar(aPass, bPass);
      const costCI = pairedBootstrapCI(costDiffs);
      const cacheCI = pairedBootstrapCI(cacheDiffs);
      const ttftCI = pairedBootstrapCI(ttftDiffs);
      const durationCI = pairedBootstrapCI(durationDiffs);
      const heading =
        modelList.length > 1
          ? `## Paired A/B (${modelLabel}): ${variants[0].label} vs ${variants[1].label}`
          : `## Paired A/B: ${variants[0].label} vs ${variants[1].label}`;

      const section = [
        heading,
        `- McNemar: n01=${mcnemar.n01}, n10=${mcnemar.n10}, diff=${(mcnemar.diff * 100).toFixed(1)}%, p=${mcnemar.pValue.toFixed(4)}`,
        `- Cost delta (B - A): mean $${costCI.mean.toFixed(5)} [95% CI $${costCI.low.toFixed(5)}, $${costCI.high.toFixed(5)}]`,
        `- Cache hit delta (B - A): mean ${(cacheCI.mean * 100).toFixed(1)}% [95% CI ${(cacheCI.low * 100).toFixed(1)}%, ${(cacheCI.high * 100).toFixed(1)}%]`,
        ...(ttftDiffs.length > 0
          ? [
              `- HTTP TTFT delta (B - A): mean ${ttftCI.mean.toFixed(0)}ms [95% CI ${ttftCI.low.toFixed(0)}ms, ${ttftCI.high.toFixed(0)}ms]`,
            ]
          : []),
        `- End-to-end duration delta (B - A): mean ${durationCI.mean.toFixed(0)}ms [95% CI ${durationCI.low.toFixed(0)}ms, ${durationCI.high.toFixed(0)}ms]`,
      ].join("\n");
      abSections.push(section);
      console.log(`\n${section}`);
    }
  }
  const abComparison = abSections.join("\n\n");

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const outDir = resolve("evals/results");
  mkdirSync(outDir, { recursive: true });
  const jsonPath = resolve(outDir, `eval-${stamp}.json`);
  const mdPath = resolve(outDir, `eval-${stamp}.md`);
  const md = buildMarkdownReport(allSummaries, abComparison);

  writeFileSync(
    jsonPath,
    JSON.stringify({ summaries: allSummaries, results: allResults }, null, 2),
    "utf8",
  );
  writeFileSync(mdPath, md, "utf8");
  console.log(`\nSaved artifacts: ${jsonPath} and ${mdPath}`);

  const ghSummary = process.env.GITHUB_STEP_SUMMARY;
  if (ghSummary) {
    appendFileSync(ghSummary, md, "utf8");
  }

  const singleVariant = allSummaries.length === 1;
  const firstSummary = allSummaries[0];
  if (singleVariant && firstSummary && firstSummary.passAtK < 1) {
    process.exit(1);
  }
  process.exit(0);
}

void main();
