import assert from "node:assert";
import { test } from "vite-plus/test";
import { calculateCost, resolvePricing } from "../src/config.ts";
import {
  extractPricing,
  extractReasoningMeta,
  formatPrice,
  formatTokens,
  normalizeModels,
} from "../src/models.ts";

test("normalizeModels parses OpenRouter-shaped payloads with reasoning metadata", () => {
  const payload = {
    data: [
      {
        id: "google/gemini-3.8-flash",
        name: "Gemini 3.8 Flash",
        description: "Fast and cheap.",
        context_length: 1000000,
        top_provider: { max_completion_tokens: 8192, context_length: 1048576 },
        architecture: { modality: "text->text" },
        pricing: { prompt: "0.00000015", completion: "0.0000006" },
        supported_parameters: ["tools", "reasoning"],
        reasoning: {
          supported_efforts: ["low", "medium", "high"],
          default_effort: "medium",
          supports_max_tokens: true,
          mandatory: false,
        },
      },
    ],
  };
  const models = normalizeModels(payload);
  assert.strictEqual(models.length, 1);
  const m = models[0];
  assert.ok(m);
  assert.strictEqual(m.id, "google/gemini-3.8-flash");
  assert.strictEqual(m.name, "Gemini 3.8 Flash");
  assert.strictEqual(m.contextLength, 1000000);
  assert.strictEqual(m.maxOutput, 8192);
  assert.strictEqual(m.modality, "text->text");
  assert.deepStrictEqual(m.pricing, {
    input: 0.15,
    output: 0.6,
    cacheRead: 0.0375,
  });
  assert.deepStrictEqual(m.reasoning, {
    supportedEfforts: ["low", "medium", "high"],
    defaultEffort: "medium",
    defaultEnabled: null,
    supportsMaxTokens: true,
    mandatory: false,
    supportsReasoningParam: true,
  });
});

test("normalizeModels strips leading models/ prefix from Google-style IDs", () => {
  const models = normalizeModels({
    data: [{ id: "models/gemini-2.5-flash" }],
  });
  assert.strictEqual(models.length, 1);
  assert.strictEqual(models[0]?.id, "gemini-2.5-flash");
  assert.strictEqual(models[0]?.name, "gemini-2.5-flash");
});

test("normalizeModels accepts OpenAI-compatible minimal payloads", () => {
  const models = normalizeModels({
    data: [
      { id: "gpt-4o", object: "model", owned_by: "openai" },
      { id: "broken" },
    ],
  });
  assert.strictEqual(models.length, 2);
  const m = normalizeModels([{ id: "gpt-4o" }])[0];
  assert.ok(m);
  assert.strictEqual(m.id, "gpt-4o");
  assert.strictEqual(m.name, "gpt-4o");
  assert.strictEqual(m.contextLength, null);
  assert.strictEqual(m.pricing, null);
  assert.strictEqual(m.reasoning, null);
});

test("normalizeModels tolerates malformed payloads", () => {
  assert.deepStrictEqual(normalizeModels(null), []);
  assert.deepStrictEqual(normalizeModels({}), []);
  assert.deepStrictEqual(normalizeModels({ data: "nope" }), []);
  assert.deepStrictEqual(normalizeModels([{ no: "id" }]), []);
});

test("extractReasoningMeta returns null when model reports no reasoning support", () => {
  assert.strictEqual(extractReasoningMeta({ id: "plain" }), null);
  assert.strictEqual(
    extractReasoningMeta({ supported_parameters: ["temperature"] }),
    null,
  );
});

test("extractPricing normalizes per-token rates to USD per 1M", () => {
  assert.deepStrictEqual(
    extractPricing({
      pricing: {
        prompt: "0.0000001",
        completion: "0.0000002",
        input_cache_read: "0.00000005",
      },
    }),
    { input: 0.1, output: 0.2, cacheRead: 0.05 },
  );
  assert.strictEqual(extractPricing({}), null);
  assert.strictEqual(extractPricing({ pricing: {} }), null);
});

test("formatPrice formats per-1M USD rates", () => {
  assert.strictEqual(formatPrice(0.15), "$0.15");
  assert.strictEqual(formatPrice(0), "Free");
  assert.strictEqual(formatPrice(null), "—");
  assert.strictEqual(formatPrice(0.001), "<$0.01");
});

// Guards the unit contract between the catalog and the cost meter.
test("catalog pricing feeds calculateCost as USD per 1M", () => {
  const [m] = normalizeModels({
    data: [
      { id: "x", pricing: { prompt: "0.00000015", completion: "0.0000006" } },
    ],
  });
  assert.ok(m);
  const cost = calculateCost(1_000_000, 1_000_000, "x", 0, m.pricing);
  assert.strictEqual(cost, 0.75);
});

test("formatTokens renders compact counts", () => {
  assert.strictEqual(formatTokens(1000), "1k");
  assert.strictEqual(formatTokens(1048576), "1M");
  assert.strictEqual(formatTokens(128000), "128k");
  assert.strictEqual(formatTokens(null), "—");
});

test("calculateCost uses provider pricing override when supplied", () => {
  // 1M input + 1M output at $1 / $2 per 1M
  const cost = calculateCost(1_000_000, 1_000_000, "custom/model", 0, {
    input: 1,
    output: 2,
    cacheRead: 0.5,
  });
  assert.strictEqual(cost, 3);
});

test("calculateCost returns null when provider pricing is unknown (no hardcoded fallback)", () => {
  assert.strictEqual(
    calculateCost(1_000_000, 1_000_000, "gemini-2.5-flash", 0, null),
    null,
  );
  assert.strictEqual(resolvePricing("gemini-2.5-flash", null), null);
});

test("resolvePricing fills partial overrides sensibly", () => {
  const rates = resolvePricing("x", { input: 2 });
  assert.ok(rates);
  assert.strictEqual(rates.input, 2);
  assert.strictEqual(rates.output, 2);
  assert.strictEqual(rates.cacheRead, 0.5);

  const outOnly = resolvePricing("x", { output: 9 });
  assert.ok(outOnly);
  assert.strictEqual(outOnly.input, 9);
  assert.strictEqual(outOnly.output, 9);
  assert.strictEqual(outOnly.cacheRead, 2.25);
});

test("resolvePricing rescales legacy per-token overrides", () => {
  const rates = resolvePricing("x", {
    input: 0.00000015,
    output: 0.0000006,
    cacheRead: 0.0000000375,
  });
  assert.ok(rates);
  assert.strictEqual(rates.input, 0.15);
  assert.strictEqual(rates.output, 0.6);
  assert.strictEqual(rates.cacheRead, 0.0375);
});

test("calculateCost never bills more cached tokens than prompt tokens", () => {
  const pricing = { input: 0.15, output: 0.6, cacheRead: 0.0375 };
  assert.strictEqual(
    calculateCost(1000, 0, "x", 5000, pricing),
    calculateCost(1000, 0, "x", 1000, pricing),
  );
});
