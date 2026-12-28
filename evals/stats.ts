export interface BootstrapCI {
  mean: number;
  low: number;
  high: number;
  level: number;
  resamples: number;
}

export interface McNemarResult {
  n00: number;
  n01: number;
  n10: number;
  n11: number;
  discordant: number;
  pValue: number;
  diff: number;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function logFactorial(n: number): number {
  let sum = 0;
  for (let i = 2; i <= n; i++) {
    sum += Math.log(i);
  }
  return sum;
}

function logBinomPmf(n: number, k: number, p: number): number {
  return (
    logFactorial(n) -
    logFactorial(k) -
    logFactorial(n - k) +
    k * Math.log(p) +
    (n - k) * Math.log(1 - p)
  );
}

/**
 * Exact two-sided McNemar p-value via binomial(b + c, 0.5).
 */
export function exactMcNemarPValue(b: number, c: number): number {
  const n = b + c;
  if (n === 0) return 1;
  const kMin = Math.min(b, c);
  let tail = 0;
  for (let k = 0; k <= kMin; k++) {
    tail += Math.exp(logBinomPmf(n, k, 0.5));
  }
  return Math.min(1, 2 * tail);
}

/**
 * Compute paired McNemar contingency table and exact p-value.
 * `aOutcomes` = baseline, `bOutcomes` = candidate.
 * `n01` = baseline fail & candidate pass; `n10` = baseline pass & candidate fail.
 */
export function computeMcNemar(
  aOutcomes: readonly boolean[],
  bOutcomes: readonly boolean[],
): McNemarResult {
  const len = Math.min(aOutcomes.length, bOutcomes.length);
  let n00 = 0;
  let n01 = 0;
  let n10 = 0;
  let n11 = 0;
  for (let i = 0; i < len; i++) {
    const a = Boolean(aOutcomes[i]);
    const b = Boolean(bOutcomes[i]);
    if (!a && !b) n00++;
    else if (!a && b) n01++;
    else if (a && !b) n10++;
    else n11++;
  }
  const discordant = n01 + n10;
  const pValue = exactMcNemarPValue(n01, n10);
  const diff = len > 0 ? (n01 - n10) / len : 0;
  return { n00, n01, n10, n11, discordant, pValue, diff };
}

/**
 * Paired percentile bootstrap confidence interval using a seeded PRNG.
 */
export function pairedBootstrapCI(
  diffs: readonly number[],
  {
    resamples = 2000,
    seed = 42,
    alpha = 0.05,
  }: { resamples?: number; seed?: number; alpha?: number } = {},
): BootstrapCI {
  const n = diffs.length;
  const level = 1 - alpha;
  if (n === 0) {
    return { mean: 0, low: 0, high: 0, level, resamples: 0 };
  }
  const mean = diffs.reduce((acc, v) => acc + v, 0) / n;
  const rng = mulberry32(seed);
  const samples: number[] = [];
  for (let r = 0; r < resamples; r++) {
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const idx = Math.floor(rng() * n);
      sum += diffs[idx] ?? 0;
    }
    samples.push(sum / n);
  }
  samples.sort((a, b) => a - b);
  const lowIdx = Math.max(
    0,
    Math.min(resamples - 1, Math.floor((alpha / 2) * resamples)),
  );
  const highIdx = Math.max(
    0,
    Math.min(resamples - 1, Math.ceil((1 - alpha / 2) * resamples) - 1),
  );
  return {
    mean,
    low: samples[lowIdx] ?? mean,
    high: samples[highIdx] ?? mean,
    level,
    resamples,
  };
}

/**
 * Compute passRate, pass@k (at least 1 trial passes), and pass^k (all trials pass).
 */
export function computePassMetrics(outcomes: readonly boolean[]): {
  k: number;
  passed: number;
  passRate: number;
  passAtK: number;
  passPowK: number;
} {
  const k = outcomes.length;
  if (k === 0) {
    return { k: 0, passed: 0, passRate: 0, passAtK: 0, passPowK: 0 };
  }
  let passed = 0;
  for (const ok of outcomes) {
    if (ok) passed++;
  }
  return {
    k,
    passed,
    passRate: passed / k,
    passAtK: passed > 0 ? 1 : 0,
    passPowK: passed === k ? 1 : 0,
  };
}
