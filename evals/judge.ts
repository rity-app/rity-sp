import { DEFAULT_BASE_URL, inferProvider } from "../src/config.ts";
import { buildOpenAiHeaders } from "../src/providers/index.ts";
import type { PluginConfig, ProviderId } from "../src/types.ts";

export interface JudgeResult {
  pass: boolean;
  reason: string;
  raw?: string | undefined;
  promptTokens?: number | undefined;
  completionTokens?: number | undefined;
  cost?: number | null | undefined;
}

export interface BinaryJudgeParams {
  apiKey: string;
  baseUrl?: string | undefined;
  provider?: ProviderId | undefined;
  model: string;
  rubric: string;
  userPrompt: string;
  assistantOutput: string;
  toolTrace?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
  signal?: AbortSignal | undefined;
}

function parseJudgeJson(raw: string): { pass: boolean; reason: string } {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  try {
    const parsed = JSON.parse(candidate) as Record<string, unknown>;
    const pass =
      typeof parsed.pass === "boolean"
        ? parsed.pass
        : String(parsed.pass).toLowerCase() === "true";
    const reason =
      typeof parsed.reason === "string" && parsed.reason.trim()
        ? parsed.reason.trim()
        : pass
          ? "Passed rubric."
          : "Failed rubric.";
    return { pass, reason };
  } catch {
    const upper = trimmed.toUpperCase();
    const pass = upper.includes('"PASS": TRUE') || upper.startsWith("PASS");
    return {
      pass,
      reason: trimmed.slice(0, 240) || "Unable to parse judge response.",
    };
  }
}

export async function runBinaryJudge({
  apiKey,
  baseUrl,
  provider,
  model,
  rubric,
  userPrompt,
  assistantOutput,
  toolTrace,
  fetchImpl = fetch,
  signal,
}: BinaryJudgeParams): Promise<JudgeResult> {
  const resolvedBaseUrl = (baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
  const resolvedProvider =
    provider ?? inferProvider({ baseUrl: resolvedBaseUrl });
  const cfg: PluginConfig = {
    provider: resolvedProvider,
    apiKey,
    baseUrl: resolvedBaseUrl,
    model,
  };
  const headers = buildOpenAiHeaders(resolvedProvider, cfg, "eval-judge");

  const systemPrompt = [
    "You are a strict binary evaluator for an AI productivity assistant.",
    "Evaluate whether the assistant's response satisfies the rubric.",
    'Respond ONLY with a single JSON object: {"pass": boolean, "reason": "concise explanation"}.',
  ].join("\n");

  const userParts = [`RUBRIC:\n${rubric}`, `USER PROMPT:\n${userPrompt}`];
  if (toolTrace) {
    userParts.push(`TOOL TRACE:\n${toolTrace}`);
  }
  userParts.push(`ASSISTANT OUTPUT:\n${assistantOutput}`);

  const resp = await fetchImpl(`${resolvedBaseUrl}/chat/completions`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model,
      temperature: 0,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userParts.join("\n\n---\n\n") },
      ],
    }),
    ...(signal ? { signal } : {}),
  });

  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw new Error(`Judge HTTP ${resp.status}: ${text.slice(0, 240)}`);
  }

  const data = (await resp.json()) as {
    choices?: Array<{ message?: { content?: string | null } }>;
    usage?: {
      prompt_tokens?: number;
      completion_tokens?: number;
      cost?: number | null;
    };
  };
  const raw = data.choices?.[0]?.message?.content ?? "";
  const { pass, reason } = parseJudgeJson(raw);
  return {
    pass,
    reason,
    raw,
    promptTokens: data.usage?.prompt_tokens,
    completionTokens: data.usage?.completion_tokens,
    cost: data.usage?.cost ?? null,
  };
}
