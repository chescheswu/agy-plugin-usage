import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const WINDOW_5H_MS = 5 * 3600 * 1000;
export const WINDOW_WEEKLY_MS = 7 * 86400 * 1000;
const DAY_MS = 86400 * 1000;
const BURN_LOOKBACK_MS = 3600 * 1000;

export const RING_DEFS = [
  {
    key: 'gemini_5h',
    pool: 'gemini',
    window: '5h',
    windowMs: WINDOW_5H_MS,
    label: 'Gemini · 5h',
    poolLabel: 'Gemini',
    minFloor: 25,
    step: 5,
    priorRates: [1.25, 0.3125, 10.0],
  },
  {
    key: 'gemini_weekly',
    pool: 'gemini',
    window: 'weekly',
    windowMs: WINDOW_WEEKLY_MS,
    label: 'Gemini · Weekly',
    poolLabel: 'Gemini',
    minFloor: 120,
    step: 10,
    priorRates: [1.25, 0.3125, 10.0],
  },
  {
    key: 'claude_gpt_5h',
    pool: 'claude_gpt',
    window: '5h',
    windowMs: WINDOW_5H_MS,
    label: 'Claude & GPT · 5h',
    poolLabel: 'Claude and GPT models',
    minFloor: 10,
    step: 2,
    priorRates: [3.0, 0.3, 15.0],
  },
  {
    key: 'claude_gpt_weekly',
    pool: 'claude_gpt',
    window: 'weekly',
    windowMs: WINDOW_WEEKLY_MS,
    label: 'Claude & GPT · Weekly',
    poolLabel: 'Claude and GPT models',
    minFloor: 40,
    step: 5,
    priorRates: [3.0, 0.3, 15.0],
  },
];

function ceilStep(val, step) {
  if (!Number.isFinite(val) || val <= 0) return step;
  return Math.ceil(val / step) * step;
}

function round1(v) {
  return Math.round((Number(v) || 0) * 10) / 10;
}

function round2(v) {
  return Math.round((Number(v) || 0) * 100) / 100;
}

function round4(v) {
  return Math.round((Number(v) || 0) * 10000) / 10000;
}

function localStartOfTodayMs(nowMs) {
  const d = new Date(nowMs);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function percentile(sortedAsc, p) {
  if (!sortedAsc || sortedAsc.length === 0) return 0;
  if (sortedAsc.length === 1) return sortedAsc[0];
  const idx = (sortedAsc.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sortedAsc[lo];
  return sortedAsc[lo] + (sortedAsc[hi] - sortedAsc[lo]) * (idx - lo);
}

/**
 * Partition pool calls (sorted ascending by timestampMs) into fixed-start 5h session blocks.
 */
export function partition5hBlocks(sortedPoolCalls) {
  const blocks = [];
  let cur = null;
  for (const c of sortedPoolCalls) {
    const ts = Number(c.timestampMs) || 0;
    if (ts <= 0) continue;
    if (!cur || ts >= cur.endMs) {
      cur = {
        startMs: ts,
        endMs: ts + WINDOW_5H_MS,
        costUsd: 0,
        uncached: 0,
        cached: 0,
        thinking: 0,
        response: 0,
        output: 0,
        calls: 0,
      };
      blocks.push(cur);
    }
    cur.costUsd += Number(c.costUsd) || 0;
    cur.uncached += Number(c.uncached) || 0;
    cur.cached += Number(c.cached) || 0;
    cur.thinking += Number(c.thinking) || 0;
    cur.response += Number(c.response) || 0;
    cur.output += Number(c.output) || 0;
    cur.calls += 1;
  }
  return blocks;
}

function computeWeeklyP90Usd(sortedPoolCalls, nowMs) {
  if (sortedPoolCalls.length === 0) return { p90: 0, sampleCount: 0 };
  const minTs = sortedPoolCalls[0].timestampMs;
  const maxTs = Math.min(nowMs, sortedPoolCalls[sortedPoolCalls.length - 1].timestampMs);
  if (maxTs - minTs < DAY_MS) {
    const total = sortedPoolCalls.reduce((a, c) => a + (Number(c.costUsd) || 0), 0);
    return { p90: total, sampleCount: total > 0 ? 1 : 0 };
  }
  const totals = [];
  for (let end = minTs + WINDOW_WEEKLY_MS; end <= maxTs + DAY_MS; end += DAY_MS) {
    const start = end - WINDOW_WEEKLY_MS;
    let sum = 0;
    for (const c of sortedPoolCalls) {
      if (c.timestampMs >= start && c.timestampMs <= end) {
        sum += Number(c.costUsd) || 0;
      }
    }
    if (sum > 0) totals.push(sum);
  }
  if (totals.length === 0) return { p90: 0, sampleCount: 0 };
  totals.sort((a, b) => a - b);
  return { p90: percentile(totals, 0.9), sampleCount: totals.length };
}

function computeHit5hUsd(sortedPoolCalls, hitTimestamps) {
  if (!hitTimestamps || hitTimestamps.length === 0 || sortedPoolCalls.length === 0) return null;
  const blocks = partition5hBlocks(sortedPoolCalls);
  let maxAtHit = 0;
  for (const hitTs of hitTimestamps) {
    const blk = blocks.find((b) => hitTs >= b.startMs && hitTs <= b.endMs);
    if (blk && blk.costUsd > maxAtHit) {
      maxAtHit = blk.costUsd;
    }
  }
  return maxAtHit > 0 ? round2(maxAtHit) : null;
}

function solveLinear3x3(A, b) {
  const M = [
    [A[0][0], A[0][1], A[0][2], b[0]],
    [A[1][0], A[1][1], A[1][2], b[1]],
    [A[2][0], A[2][1], A[2][2], b[2]],
  ];
  for (let col = 0; col < 3; col++) {
    let pivot = col;
    for (let row = col + 1; row < 3; row++) {
      if (Math.abs(M[row][col]) > Math.abs(M[pivot][col])) pivot = row;
    }
    if (Math.abs(M[pivot][col]) < 1e-12) return null;
    if (pivot !== col) {
      const tmp = M[col];
      M[col] = M[pivot];
      M[pivot] = tmp;
    }
    const div = M[col][col];
    for (let j = col; j < 4; j++) M[col][j] /= div;
    for (let row = 0; row < 3; row++) {
      if (row === col) continue;
      const factor = M[row][col];
      for (let j = col; j < 4; j++) M[row][j] -= factor * M[col][j];
    }
  }
  return [M[0][3], M[1][3], M[2][3]];
}

export function solvePriorRidge3x3(pairs, priorRates, lambda = 0.5) {
  if (!pairs || pairs.length === 0) return null;

  let sumY = 0;
  let sumCost = 0;
  for (const p of pairs) {
    sumY += p.y;
    sumCost += p.deltaCostUsd;
  }
  if (sumCost <= 0 || sumY <= 0) return null;

  const scale = sumY / sumCost;
  const w0 = [priorRates[0] * scale, priorRates[1] * scale, priorRates[2] * scale];

  const XtX = [
    [lambda, 0, 0],
    [0, lambda, 0],
    [0, 0, lambda],
  ];
  const Xtr = [0, 0, 0];

  for (const p of pairs) {
    const x = p.x;
    const pred0 = x[0] * w0[0] + x[1] * w0[1] + x[2] * w0[2];
    const r = p.y - pred0;
    for (let i = 0; i < 3; i++) {
      Xtr[i] += x[i] * r;
      for (let j = 0; j < 3; j++) {
        XtX[i][j] += x[i] * x[j];
      }
    }
  }

  const deltaW = solveLinear3x3(XtX, Xtr);
  if (!deltaW) {
    return w0.map((v) => Math.max(0, round4(v)));
  }

  const w = [
    Math.max(0, w0[0] + deltaW[0]),
    Math.max(0, w0[1] + deltaW[1]),
    Math.max(0, w0[2] + deltaW[2]),
  ];
  if (w.some((v) => !Number.isFinite(v))) {
    return w0.map((v) => Math.max(0, round4(v)));
  }
  return w.map((v) => round4(v));
}

function predictPctFromCalls(calls, weights) {
  let u = 0;
  let ca = 0;
  let o = 0;
  for (const c of calls) {
    u += Number(c.uncached) || 0;
    ca += Number(c.cached) || 0;
    o += Number(c.output) || 0;
  }
  return (u / 1e6) * weights[0] + (ca / 1e6) * weights[1] + (o / 1e6) * weights[2];
}

function normalizeBlockStartMs(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function dedupSamples(list) {
  const out = [];
  for (const item of list) {
    const prev = out[out.length - 1];
    if (
      prev &&
      prev.nativeRemainingPct === item.nativeRemainingPct &&
      prev.blockStartMs === item.blockStartMs
    ) {
      out[out.length - 1] = item;
    } else {
      out.push(item);
    }
  }
  return out.slice(-10);
}

export class QuotaEstimator {
  #filePath;
  #customLimits;
  #samples;
  #buddyCredits;

  constructor(dataDir) {
    this.#filePath = dataDir ? join(dataDir, 'estimated_limits.json') : null;
    const loaded = this.#load();
    this.#customLimits = loaded.customLimits;
    this.#samples = loaded.samples;
    this.#buddyCredits = loaded.buddyCredits;
  }

  get filePath() {
    return this.#filePath;
  }

  #load() {
    const empty = { customLimits: {}, samples: {}, buddyCredits: null };
    if (!this.#filePath || !existsSync(this.#filePath)) return empty;
    try {
      const parsed = JSON.parse(readFileSync(this.#filePath, 'utf-8'));
      const customLimits = {};
      const samples = {};

      const rawLimits =
        parsed?.customLimits && typeof parsed.customLimits === 'object' ? parsed.customLimits : parsed;
      for (const def of RING_DEFS) {
        const val = Number(rawLimits?.[def.key]);
        if (Number.isFinite(val) && val > 0) {
          customLimits[def.key] = round2(val);
        }
        const rawList = parsed?.samples?.[def.key];
        if (Array.isArray(rawList)) {
          const cleanList = rawList
            .filter(
              (s) =>
                s &&
                Number.isFinite(Number(s.timestampMs)) &&
                Number.isFinite(Number(s.nativeRemainingPct))
            )
            .map((s) => ({
              id: String(s.id || `${s.timestampMs}`),
              timestampMs: Number(s.timestampMs),
              nativeRemainingPct: Math.max(0, Math.min(100, Number(s.nativeRemainingPct))),
              blockStartMs: normalizeBlockStartMs(s.blockStartMs),
            }))
            .sort((a, b) => a.timestampMs - b.timestampMs);
          samples[def.key] = dedupSamples(cleanList);
        }
      }

      let buddyCredits = null;
      const rawBc = parsed?.buddyCredits;
      if (rawBc && typeof rawBc === 'object') {
        const hasRawBal =
          rawBc.anchoredBalance !== null &&
          rawBc.anchoredBalance !== undefined &&
          rawBc.anchoredBalance !== '';
        const bal = hasRawBal ? Number(rawBc.anchoredBalance) : NaN;
        const hasRawAt =
          rawBc.anchoredAtMs !== null &&
          rawBc.anchoredAtMs !== undefined &&
          rawBc.anchoredAtMs !== '';
        const at = hasRawAt ? Number(rawBc.anchoredAtMs) : NaN;
        const mCap = Number(rawBc.monthlyCap ?? rawBc.budgetCredits);
        const rDay = Number(rawBc.refreshDay);
        buddyCredits = {
          anchoredBalance: Number.isFinite(bal) && bal >= 0 ? round2(bal) : null,
          anchoredAtMs: Number.isFinite(at) && at > 0 ? at : null,
          monthlyCap: Number.isFinite(mCap) && mCap > 0 ? round2(mCap) : 4000,
          refreshDay: Number.isFinite(rDay) ? Math.max(1, Math.min(28, Math.round(rDay))) : 4,
          autoResetOnRefresh: rawBc.autoResetOnRefresh !== false,
        };
      }

      return { customLimits, samples, buddyCredits };
    } catch {
      return empty;
    }
  }

  #persist() {
    if (!this.#filePath) return;
    mkdirSync(dirname(this.#filePath), { recursive: true });
    const tmp = `${this.#filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(
      tmp,
      JSON.stringify(
        {
          customLimits: this.#customLimits,
          samples: this.#samples,
          buddyCredits: this.#buddyCredits,
        },
        null,
        2
      ),
      'utf-8'
    );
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

  resetLimits({ ringKey = 'all', includeSamples = false } = {}) {
    if (ringKey === 'all') {
      this.#customLimits = {};
      if (includeSamples) {
        this.#samples = {};
      }
    } else if (RING_DEFS.some((d) => d.key === ringKey)) {
      delete this.#customLimits[ringKey];
      if (includeSamples) {
        delete this.#samples[ringKey];
      }
    }
    this.#persist();
    return this.#customLimits;
  }

  recordSample({ ringKey, nativeRemainingPct }, allCalls, nowMs = Date.now()) {
    const def = RING_DEFS.find((d) => d.key === ringKey);
    if (!def) throw new Error(`Invalid ringKey: ${ringKey}`);
    const pct = Number(nativeRemainingPct);
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
      throw new Error('nativeRemainingPct must be between 0 and 100');
    }

    // Recording a native % checkpoint supersedes any prior manual $ limit on this ring.
    delete this.#customLimits[ringKey];

    let blockStartMs = null;
    if (def.window === '5h') {
      const poolCalls = allCalls
        .filter((c) => c.pool === def.pool && c.timestampMs <= nowMs)
        .sort((a, b) => a.timestampMs - b.timestampMs);
      const blocks = partition5hBlocks(poolCalls);
      const last = blocks[blocks.length - 1];
      if (last && nowMs < last.endMs) {
        blockStartMs = last.startMs;
      }
    }

    const list = Array.isArray(this.#samples[ringKey]) ? [...this.#samples[ringKey]] : [];
    const entry = {
      id: `${nowMs}-${Math.random().toString(36).slice(2, 7)}`,
      timestampMs: nowMs,
      nativeRemainingPct: round1(pct),
      blockStartMs,
    };
    list.push(entry);
    list.sort((a, b) => a.timestampMs - b.timestampMs);
    this.#samples[ringKey] = dedupSamples(list);
    this.#persist();
    return this.#samples[ringKey];
  }

  clearSamples({ ringKey = 'all', sampleId = null } = {}) {
    if (sampleId && RING_DEFS.some((d) => d.key === ringKey)) {
      const existing = Array.isArray(this.#samples[ringKey]) ? this.#samples[ringKey] : [];
      const filtered = existing.filter((s) => s.id !== sampleId);
      if (filtered.length > 0) {
        this.#samples[ringKey] = filtered;
      } else {
        delete this.#samples[ringKey];
      }
    } else if (ringKey === 'all') {
      this.#samples = {};
    } else if (RING_DEFS.some((d) => d.key === ringKey)) {
      delete this.#samples[ringKey];
    }
    this.#persist();
    return this.#samples;
  }

  saveBuddyCredits(
    {
      remainingCredits = null,
      monthlyCap = null,
      refreshDay = null,
      autoResetOnRefresh = true,
      clearAnchor = false,
    },
    nowMs = Date.now()
  ) {
    const prev = this.#buddyCredits || {
      anchoredBalance: null,
      anchoredAtMs: null,
      monthlyCap: 4000,
      refreshDay: 4,
      autoResetOnRefresh: true,
    };

    const nextCap =
      monthlyCap !== null && monthlyCap !== undefined && monthlyCap !== '' && Number(monthlyCap) > 0
        ? round2(Number(monthlyCap))
        : prev.monthlyCap || 4000;
    const nextDay =
      refreshDay !== null && refreshDay !== undefined && refreshDay !== ''
        ? Math.max(1, Math.min(28, Math.round(Number(refreshDay))))
        : prev.refreshDay || 4;
    const nextAuto = typeof autoResetOnRefresh === 'boolean' ? autoResetOnRefresh : prev.autoResetOnRefresh !== false;

    let nextBal = prev.anchoredBalance;
    let nextAt = prev.anchoredAtMs;
    if (clearAnchor === true) {
      nextBal = null;
      nextAt = null;
    } else if (remainingCredits !== null && remainingCredits !== undefined && remainingCredits !== '') {
      const bal = Number(remainingCredits);
      if (!Number.isFinite(bal) || bal < 0) {
        throw new Error('remainingCredits must be >= 0');
      }
      nextBal = round2(bal);
      nextAt = nowMs;
    }

    this.#buddyCredits = {
      anchoredBalance: nextBal,
      anchoredAtMs: nextAt,
      monthlyCap: nextCap,
      refreshDay: nextDay,
      autoResetOnRefresh: nextAuto,
    };
    this.#persist();
    return this.#buddyCredits;
  }

  #computeRefreshCycle(refreshDay, nowMs) {
    const d = new Date(nowMs);
    const y = d.getFullYear();
    const m = d.getMonth();
    const thisMonthRefresh = new Date(y, m, refreshDay, 0, 0, 0, 0).getTime();
    let lastRefreshMs;
    let nextRefreshMs;
    if (nowMs >= thisMonthRefresh) {
      lastRefreshMs = thisMonthRefresh;
      nextRefreshMs = new Date(y, m + 1, refreshDay, 0, 0, 0, 0).getTime();
    } else {
      lastRefreshMs = new Date(y, m - 1, refreshDay, 0, 0, 0, 0).getTime();
      nextRefreshMs = thisMonthRefresh;
    }
    const daysUntilRefresh = Math.max(0, Math.ceil((nextRefreshMs - nowMs) / DAY_MS));
    return { lastRefreshMs, nextRefreshMs, daysUntilRefresh };
  }

  computeBuddyStatus(buddyCalls, nowMs = Date.now()) {
    const todayStart = localStartOfTodayMs(nowMs);
    const d7Start = nowMs - WINDOW_WEEKLY_MS;
    const d30Start = nowMs - 30 * DAY_MS;

    const monthlyCap = this.#buddyCredits?.monthlyCap || 4000;
    const refreshDay = this.#buddyCredits?.refreshDay || 4;
    const autoResetOnRefresh = this.#buddyCredits?.autoResetOnRefresh !== false;
    const { lastRefreshMs, nextRefreshMs, daysUntilRefresh } = this.#computeRefreshCycle(refreshDay, nowMs);

    const hasAnchor =
      this.#buddyCredits !== null &&
      this.#buddyCredits.anchoredBalance !== null &&
      this.#buddyCredits.anchoredAtMs !== null;

    let effectiveAnchorBal = null;
    let effectiveAnchorMs = null;
    let resetApplied = false;

    if (hasAnchor) {
      if (autoResetOnRefresh && this.#buddyCredits.anchoredAtMs < lastRefreshMs) {
        effectiveAnchorBal = monthlyCap;
        effectiveAnchorMs = lastRefreshMs;
        resetApplied = true;
      } else {
        effectiveAnchorBal = this.#buddyCredits.anchoredBalance;
        effectiveAnchorMs = this.#buddyCredits.anchoredAtMs;
      }
    }

    let spentToday = 0;
    let spent7d = 0;
    let spent30d = 0;
    let spentAll = 0;
    let spentSinceCycle = 0;
    let spentSinceAnchor = 0;

    for (const c of buddyCalls) {
      const cr = Number(c.credits) || 0;
      if (cr <= 0) continue;
      spentAll += cr;
      if (c.timestampMs >= d30Start) spent30d += cr;
      if (c.timestampMs >= d7Start) spent7d += cr;
      if (c.timestampMs >= todayStart) spentToday += cr;
      if (c.timestampMs >= lastRefreshMs) spentSinceCycle += cr;
      if (effectiveAnchorMs !== null && c.timestampMs > effectiveAnchorMs) {
        spentSinceAnchor += cr;
      }
    }

    const remainingCredits =
      effectiveAnchorBal !== null
        ? round2(Math.max(0, effectiveAnchorBal - spentSinceAnchor))
        : round2(Math.max(0, monthlyCap - spentSinceCycle));

    const ringFillPct = Math.round(Math.max(0, Math.min(100, (remainingCredits / monthlyCap) * 100)));

    const avgDailyBurn7d = round2(spent7d / 7);
    const estDaysLeft =
      avgDailyBurn7d > 0.01 ? Math.floor(remainingCredits / avgDailyBurn7d) : null;

    return {
      hasData: buddyCalls.length > 0,
      anchored: hasAnchor,
      resetApplied,
      anchoredBalance: effectiveAnchorBal,
      anchoredAtMs: effectiveAnchorMs,
      monthlyCap,
      refreshDay,
      autoResetOnRefresh,
      lastRefreshMs,
      nextRefreshMs,
      daysUntilRefresh,
      spentSinceAnchor: round2(spentSinceAnchor),
      spentSinceCycle: round2(spentSinceCycle),
      remainingCredits,
      ringFillPct,
      spentToday: round2(spentToday),
      spent7d: round2(spent7d),
      spent30d: round2(spent30d),
      spentAll: round2(spentAll),
      avgDailyBurn7d,
      estDaysLeft,
    };
  }

  #buildDeltaPairs(samplesList, sortedPoolCalls, is5h) {
    const pairs = [];
    for (let i = 1; i < samplesList.length; i++) {
      const prev = samplesList[i - 1];
      const curr = samplesList[i];
      if (is5h) {
        const sameBlock = prev.blockStartMs !== null && prev.blockStartMs === curr.blockStartMs;
        const idleToBlock =
          prev.blockStartMs === null &&
          prev.nativeRemainingPct === 100 &&
          curr.blockStartMs !== null &&
          prev.timestampMs <= curr.blockStartMs;
        if (!sameBlock && !idleToBlock) continue;
      } else {
        if (curr.timestampMs - prev.timestampMs > WINDOW_WEEKLY_MS) continue;
      }
      const deltaPct = prev.nativeRemainingPct - curr.nativeRemainingPct;
      if (deltaPct < 0.3) continue;

      let dU = 0;
      let dC = 0;
      let dO = 0;
      let dCost = 0;
      for (const c of sortedPoolCalls) {
        if (c.timestampMs > prev.timestampMs && c.timestampMs <= curr.timestampMs) {
          dU += Number(c.uncached) || 0;
          dC += Number(c.cached) || 0;
          dO += Number(c.output) || 0;
          dCost += Number(c.costUsd) || 0;
        }
      }
      if (dCost <= 0 || dU + dC + dO <= 0) continue;
      pairs.push({
        x: [dU / 1e6, dC / 1e6, dO / 1e6],
        y: deltaPct,
        deltaCostUsd: dCost,
      });
    }
    return pairs;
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

    const blocksByPool = {
      gemini: partition5hBlocks(byPoolSorted.gemini),
      claude_gpt: partition5hBlocks(byPoolSorted.claude_gpt),
    };

    const observedHit5hUsd = {
      gemini: computeHit5hUsd(byPoolSorted.gemini, quotaHitTimestampsMs),
      claude_gpt: computeHit5hUsd(byPoolSorted.claude_gpt, quotaHitTimestampsMs),
    };

    const out = {};
    for (const def of RING_DEFS) {
      const poolCalls = byPoolSorted[def.pool];
      const samplesList = this.#samples[def.key] || [];
      const is5h = def.window === '5h';

      let autoSeedLimitUsd = def.minFloor;
      let seedSource = 'default_floor';
      let p90BaselineUsd = 0;

      if (is5h) {
        const completed = blocksByPool[def.pool]
          .filter((b) => b.endMs <= nowMs && b.costUsd > 0)
          .map((b) => b.costUsd)
          .sort((a, b) => a - b);
        if (completed.length >= 3) {
          p90BaselineUsd = round2(percentile(completed, 0.9));
          autoSeedLimitUsd = Math.max(def.minFloor, ceilStep(p90BaselineUsd * 1.25, def.step));
          seedSource = 'p90_blocks';
        } else if (completed.length > 0) {
          p90BaselineUsd = round2(completed[completed.length - 1]);
          autoSeedLimitUsd = Math.max(def.minFloor, ceilStep(p90BaselineUsd * 1.25, def.step));
          seedSource = 'peak_fallback';
        }
        const hitUsd = observedHit5hUsd[def.pool];
        if (hitUsd && hitUsd > 0) {
          autoSeedLimitUsd = hitUsd;
          seedSource = 'observed_429';
        }
      } else {
        const { p90, sampleCount } = computeWeeklyP90Usd(poolCalls, nowMs);
        if (sampleCount > 0) {
          p90BaselineUsd = round2(p90);
          autoSeedLimitUsd = Math.max(def.minFloor, ceilStep(p90 * 1.25, def.step));
          seedSource = sampleCount >= 3 ? 'p90_blocks' : 'peak_fallback';
        }
      }

      const customVal = this.#customLimits[def.key];
      const isCustomLimit = Number.isFinite(customVal) && customVal > 0;
      const limitUsd = isCustomLimit ? customVal : autoSeedLimitUsd;

      let activeStartMs = nowMs - def.windowMs;
      let blockStartMs = null;
      let blockResetMs = null;
      let activeCalls = [];

      if (is5h) {
        const blocks = blocksByPool[def.pool];
        const last = blocks[blocks.length - 1];
        if (last && nowMs < last.endMs) {
          blockStartMs = last.startMs;
          blockResetMs = last.endMs;
          activeStartMs = last.startMs;
          activeCalls = poolCalls.filter((c) => c.timestampMs >= last.startMs && c.timestampMs <= nowMs);
        }
      } else {
        activeCalls = poolCalls.filter((c) => c.timestampMs >= activeStartMs && c.timestampMs <= nowMs);
      }

      let usedUsd = 0;
      let usedTokens = 0;
      for (const c of activeCalls) {
        usedUsd += Number(c.costUsd) || 0;
        usedTokens += (Number(c.uncached) || 0) + (Number(c.cached) || 0) + (Number(c.output) || 0);
      }
      const usedUsdRounded = round2(usedUsd);

      const pairs = this.#buildDeltaPairs(samplesList, poolCalls, is5h);
      const fittedWeights = pairs.length >= 1 ? solvePriorRidge3x3(pairs, def.priorRates) : null;
      const lastSample = samplesList.length > 0 ? samplesList[samplesList.length - 1] : null;
      const lastSampleInActiveWindow =
        lastSample !== null &&
        (is5h ? blockStartMs !== null && lastSample.blockStartMs === blockStartMs : lastSample.timestampMs >= activeStartMs);

      let rawRemainingPct = 100;
      let method = isCustomLimit ? 'custom_limit' : seedSource;

      if (isCustomLimit) {
        rawRemainingPct = 100 - (usedUsd / limitUsd) * 100;
      } else if (fittedWeights !== null) {
        method = 'ridge_regression';
        if (lastSampleInActiveWindow && lastSample) {
          const callsSince = activeCalls.filter((c) => c.timestampMs > lastSample.timestampMs);
          rawRemainingPct = lastSample.nativeRemainingPct - predictPctFromCalls(callsSince, fittedWeights);
        } else {
          rawRemainingPct = 100 - predictPctFromCalls(activeCalls, fittedWeights);
        }
      } else if (lastSampleInActiveWindow && lastSample && lastSample.nativeRemainingPct < 100) {
        let usedAtSample = 0;
        for (const c of activeCalls) {
          if (c.timestampMs <= lastSample.timestampMs) usedAtSample += Number(c.costUsd) || 0;
        }
        if (usedAtSample > 0) {
          const impliedLimit = usedAtSample / (1 - lastSample.nativeRemainingPct / 100);
          rawRemainingPct = 100 - (usedUsd / impliedLimit) * 100;
          method = 'anchored_single';
        } else {
          rawRemainingPct = 100 - (usedUsd / limitUsd) * 100;
        }
      } else {
        rawRemainingPct = 100 - (usedUsd / limitUsd) * 100;
      }

      rawRemainingPct = round1(Math.max(0, Math.min(100, rawRemainingPct)));

      const burnLookbackStart = Math.max(activeStartMs, nowMs - BURN_LOOKBACK_MS);
      const burnCalls = activeCalls.filter((c) => c.timestampMs >= burnLookbackStart && c.timestampMs <= nowMs);
      let burnUsd = 0;
      for (const c of burnCalls) burnUsd += Number(c.costUsd) || 0;

      let burnUsdPerHr = 0;
      let burnPctPerHr = 0;
      if (burnCalls.length > 0) {
        const elapsedHours = Math.max(5 / 60, (nowMs - burnLookbackStart) / 3600000);
        burnUsdPerHr = round2(burnUsd / elapsedHours);
        if (!isCustomLimit && fittedWeights !== null) {
          burnPctPerHr = round1(predictPctFromCalls(burnCalls, fittedWeights) / elapsedHours);
        } else {
          burnPctPerHr = round1(((burnUsd / limitUsd) * 100) / elapsedHours);
        }
      }

      let burnLevel = 'idle';
      if (burnPctPerHr > 35) burnLevel = 'high';
      else if (burnPctPerHr >= 15) burnLevel = 'moderate';
      else if (burnPctPerHr > 0) burnLevel = 'normal';

      let projectedEndRemainingPct = null;
      let etaExhaustMs = null;
      if (is5h && blockResetMs !== null) {
        const hoursLeft = Math.max(0, (blockResetMs - nowMs) / 3600000);
        projectedEndRemainingPct = round1(Math.max(0, Math.min(100, rawRemainingPct - burnPctPerHr * hoursLeft)));
        if (burnPctPerHr > 0.2 && projectedEndRemainingPct === 0 && rawRemainingPct > 0) {
          etaExhaustMs = Math.round(nowMs + (rawRemainingPct / burnPctPerHr) * 3600000);
        }
      }

      const oldestInActive = activeCalls.length > 0 ? activeCalls[0].timestampMs : null;
      const nextRecoverMs = is5h
        ? blockResetMs
        : oldestInActive !== null && rawRemainingPct < 100
          ? oldestInActive + def.windowMs
          : null;

      out[def.key] = {
        key: def.key,
        pool: def.pool,
        window: def.window,
        label: def.label,
        poolLabel: def.poolLabel,
        remainingPct: rawRemainingPct,
        rawRemainingPct,
        isWeeklyCapped: false,
        method,
        usedUsd: usedUsdRounded,
        limitUsd,
        isCustomLimit,
        autoSeedLimitUsd,
        p90BaselineUsd,
        callsInWindow: activeCalls.length,
        usedTokens,
        blockStartMs,
        blockResetMs,
        nextRecoverMs,
        observedHit5hUsd: is5h ? observedHit5hUsd[def.pool] : null,
        sampleCount: samplesList.length,
        samples: samplesList,
        fittedPairsCount: pairs.length,
        fittedWeights,
        burnUsdPerHr,
        burnPctPerHr,
        burnLevel,
        projectedEndRemainingPct,
        etaExhaustMs,
      };
    }

    // Dual-layer cap: only cap 5h if weekly is exhausted OR weekly remaining $ capacity < 5h remaining $ capacity
    for (const [k5h, kWk] of [
      ['gemini_5h', 'gemini_weekly'],
      ['claude_gpt_5h', 'claude_gpt_weekly'],
    ]) {
      const r5 = out[k5h];
      const rW = out[kWk];
      if (!r5 || !rW) continue;
      if (rW.remainingPct <= 0) {
        r5.remainingPct = 0;
        r5.isWeeklyCapped = true;
      } else {
        const weeklyRemUsd = (rW.remainingPct / 100) * rW.limitUsd;
        const fiveHourRemUsd = (r5.rawRemainingPct / 100) * r5.limitUsd;
        if (weeklyRemUsd < fiveHourRemUsd) {
          r5.remainingPct = round1(Math.max(0, Math.min(r5.rawRemainingPct, (weeklyRemUsd / r5.limitUsd) * 100)));
          r5.isWeeklyCapped = true;
        }
      }
    }

    return out;
  }
}
