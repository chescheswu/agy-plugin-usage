import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const WINDOW_5H_MS = 5 * 3600 * 1000;
export const WINDOW_WEEKLY_MS = 7 * 86400 * 1000;

export const RING_DEFS = [
  {
    key: 'gemini_5h',
    pool: 'gemini',
    window: '5h',
    windowMs: WINDOW_5H_MS,
    label: 'Gemini · 5h',
    poolLabel: 'Gemini',
    minFloor: 25,
    multiplier: 1.25,
    step: 5,
  },
  {
    key: 'gemini_weekly',
    pool: 'gemini',
    window: 'weekly',
    windowMs: WINDOW_WEEKLY_MS,
    label: 'Gemini · Weekly',
    poolLabel: 'Gemini',
    minFloor: 120,
    multiplier: 1.35,
    step: 10,
  },
  {
    key: 'claude_gpt_5h',
    pool: 'claude_gpt',
    window: '5h',
    windowMs: WINDOW_5H_MS,
    label: 'Claude & GPT · 5h',
    poolLabel: 'Claude and GPT models',
    minFloor: 10,
    multiplier: 1.25,
    step: 2,
  },
  {
    key: 'claude_gpt_weekly',
    pool: 'claude_gpt',
    window: 'weekly',
    windowMs: WINDOW_WEEKLY_MS,
    label: 'Claude & GPT · Weekly',
    poolLabel: 'Claude and GPT models',
    minFloor: 40,
    multiplier: 1.35,
    step: 5,
  },
];

function ceilStep(val, step) {
  if (!Number.isFinite(val) || val <= 0) return step;
  return Math.ceil(val / step) * step;
}

function round2(v) {
  return Math.round((Number(v) || 0) * 100) / 100;
}

function computeSlidingPeakUsd(sortedPoolCalls, windowMs) {
  let j = 0;
  let curUsd = 0;
  let peakUsd = 0;
  for (let i = 0; i < sortedPoolCalls.length; i++) {
    curUsd += Number(sortedPoolCalls[i].costUsd) || 0;
    while (sortedPoolCalls[i].timestampMs - sortedPoolCalls[j].timestampMs > windowMs) {
      curUsd -= Number(sortedPoolCalls[j].costUsd) || 0;
      j += 1;
    }
    if (curUsd > peakUsd) peakUsd = curUsd;
  }
  return peakUsd;
}

function computeHit5hUsd(sortedPoolCalls, hitTimestamps) {
  if (!hitTimestamps || hitTimestamps.length === 0 || sortedPoolCalls.length === 0) return null;
  let maxAtHit = 0;
  for (const hitTs of hitTimestamps) {
    const start = hitTs - WINDOW_5H_MS;
    let sum = 0;
    for (const c of sortedPoolCalls) {
      if (c.timestampMs >= start && c.timestampMs <= hitTs) {
        sum += Number(c.costUsd) || 0;
      }
    }
    if (sum > maxAtHit) maxAtHit = sum;
  }
  return maxAtHit > 0 ? round2(maxAtHit) : null;
}

export class QuotaEstimator {
  #filePath;
  #customLimits;

  constructor(dataDir) {
    this.#filePath = dataDir ? join(dataDir, 'estimated_limits.json') : null;
    this.#customLimits = this.#load();
  }

  get filePath() {
    return this.#filePath;
  }

  #load() {
    if (!this.#filePath || !existsSync(this.#filePath)) return {};
    try {
      const parsed = JSON.parse(readFileSync(this.#filePath, 'utf-8'));
      const out = {};
      for (const def of RING_DEFS) {
        const val = Number(parsed?.[def.key]);
        if (Number.isFinite(val) && val > 0) {
          out[def.key] = round2(val);
        }
      }
      return out;
    } catch {
      return {};
    }
  }

  #persist() {
    if (!this.#filePath) return;
    mkdirSync(dirname(this.#filePath), { recursive: true });
    const tmp = `${this.#filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.#customLimits, null, 2), 'utf-8');
    renameSync(tmp, this.#filePath);
  }

  saveLimits(limitsObj) {
    if (!limitsObj || typeof limitsObj !== 'object') {
      throw new Error('Invalid limits payload');
    }
    const next = { ...this.#customLimits };
    for (const def of RING_DEFS) {
      if (limitsObj[def.key] !== undefined && limitsObj[def.key] !== null && limitsObj[def.key] !== '') {
        const val = Number(limitsObj[def.key]);
        if (!Number.isFinite(val) || val <= 0) {
          throw new Error(`Invalid limitUsd for ${def.key}`);
        }
        next[def.key] = round2(val);
      }
    }
    this.#customLimits = next;
    this.#persist();
    return this.#customLimits;
  }

  resetLimits() {
    this.#customLimits = {};
    this.#persist();
    return this.#customLimits;
  }

  getAllStatuses(allCalls, nowMs = Date.now(), quotaHitTimestampsMs = []) {
    const byPoolSorted = {
      gemini: [],
      claude_gpt: [],
    };
    for (const c of allCalls) {
      if (c.pool === 'gemini' || c.pool === 'claude_gpt') {
        byPoolSorted[c.pool].push(c);
      }
    }
    byPoolSorted.gemini.sort((a, b) => a.timestampMs - b.timestampMs);
    byPoolSorted.claude_gpt.sort((a, b) => a.timestampMs - b.timestampMs);

    const observedHit5hUsd = {
      gemini: computeHit5hUsd(byPoolSorted.gemini, quotaHitTimestampsMs),
      claude_gpt: computeHit5hUsd(byPoolSorted.claude_gpt, quotaHitTimestampsMs),
    };

    const out = {};
    for (const def of RING_DEFS) {
      const poolCalls = byPoolSorted[def.pool];
      const peakUsd = computeSlidingPeakUsd(poolCalls, def.windowMs);
      const autoSeedLimitUsd = Math.max(def.minFloor, ceilStep(peakUsd * def.multiplier, def.step));
      const customVal = this.#customLimits[def.key];
      const isCustomLimit = Number.isFinite(customVal) && customVal > 0;
      const limitUsd = isCustomLimit ? customVal : autoSeedLimitUsd;

      const windowStartMs = nowMs - def.windowMs;
      let usedUsd = 0;
      let usedTokens = 0;
      let callsInWindow = 0;
      let oldestTsInWindow = null;

      for (const c of poolCalls) {
        if (c.timestampMs >= windowStartMs && c.timestampMs <= nowMs) {
          usedUsd += Number(c.costUsd) || 0;
          usedTokens += (Number(c.uncached) || 0) + (Number(c.cached) || 0) + (Number(c.output) || 0);
          callsInWindow += 1;
          if (oldestTsInWindow === null || c.timestampMs < oldestTsInWindow) {
            oldestTsInWindow = c.timestampMs;
          }
        }
      }

      const usedUsdRounded = round2(usedUsd);
      const rawRemaining = Math.max(0, Math.min(100, (1 - usedUsd / limitUsd) * 100));
      const remainingPct = Math.round(rawRemaining * 10) / 10;
      const nextRecoverMs =
        callsInWindow > 0 && remainingPct < 100 && oldestTsInWindow !== null
          ? oldestTsInWindow + def.windowMs
          : null;

      out[def.key] = {
        key: def.key,
        pool: def.pool,
        window: def.window,
        label: def.label,
        poolLabel: def.poolLabel,
        remainingPct,
        usedUsd: usedUsdRounded,
        limitUsd,
        isCustomLimit,
        autoSeedLimitUsd,
        callsInWindow,
        usedTokens,
        nextRecoverMs,
        observedHit5hUsd: def.window === '5h' ? observedHit5hUsd[def.pool] : null,
      };
    }

    return out;
  }
}
