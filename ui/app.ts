import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

type RingKey = 'gemini_5h' | 'gemini_weekly' | 'claude_gpt_5h' | 'claude_gpt_weekly';

interface QuotaRing {
  key: RingKey;
  pool: 'gemini' | 'claude_gpt';
  window: '5h' | 'weekly';
  label: string;
  poolLabel: string;
  remainingPct: number;
  rawRemainingPct: number;
  isWeeklyCapped: boolean;
  method: string;
  usedUsd: number;
  limitUsd: number;
  isCustomLimit: boolean;
  autoSeedLimitUsd: number;
  p90BaselineUsd: number;
  callsInWindow: number;
  usedTokens: number;
  blockStartMs: number | null;
  blockResetMs: number | null;
  nextRecoverMs: number | null;
  observedHit5hUsd: number | null;
  sampleCount: number;
  fittedPairsCount: number;
  fittedWeights: [number, number, number] | null;
  burnUsdPerHr: number;
  burnPctPerHr: number;
  burnLevel: 'idle' | 'normal' | 'moderate' | 'high';
  projectedEndRemainingPct: number | null;
  etaExhaustMs: number | null;
}

interface OverviewData {
  generatedAtMs: number;
  filters: {
    range: string;
    workspace: string;
    pool: string;
    projectId: string;
    search: string;
    sortBy: string;
  };
  workspaces: string[];
  quotaRings: Record<RingKey, QuotaRing>;
  kpi: {
    totalTokens: number;
    totalInput: number;
    totalUncached: number;
    totalCached: number;
    cacheHitPct: number;
    totalOutput: number;
    totalThinking: number;
    totalResponse: number;
    calls: number;
    avgLatencyMs: number;
    activeConversations: number;
    geminiTokens: number;
    claudeGptTokens: number;
    totalCostUsd: number;
    totalCacheSavedUsd: number;
    geminiCostUsd: number;
    claudeGptCostUsd: number;
  };
  chart: {
    granularity: 'hour' | 'day';
    buckets: Array<{
      key: string;
      label: string;
      uncached: number;
      cached: number;
      thinking: number;
      response: number;
      calls: number;
      costUsd: number;
    }>;
  };
  models: Array<{
    model: string;
    pool: string;
    calls: number;
    uncached: number;
    cached: number;
    thinking: number;
    response: number;
    output: number;
    total: number;
    costUsd: number;
    cacheHitPct: number;
  }>;
  projects: Array<{
    projectId: string;
    name: string;
    workspace: string;
    conversationsCount: number;
    subagentCount: number;
    calls: number;
    uncached: number;
    cached: number;
    thinking: number;
    response: number;
    output: number;
    total: number;
    costUsd: number;
    cacheHitPct: number;
    geminiTokens: number;
    claudeGptTokens: number;
    lastActiveMs: number;
  }>;
  conversations: Array<{
    conversationId: string;
    title: string;
    projectId: string;
    projectName: string;
    workspace: string;
    lastActiveMs: number;
    calls: number;
    uncached: number;
    cached: number;
    thinking: number;
    response: number;
    output: number;
    total: number;
    costUsd: number;
    subagentCount: number;
    subagentTokens: number;
    pools: string[];
  }>;
  totalConversationsCount: number;
}

interface ConversationDetail {
  conversationId: string;
  title: string;
  workspace: string;
  subagents: Array<{
    conversationId: string;
    title: string;
    calls: number;
    uncached: number;
    cached: number;
    thinking: number;
    response: number;
    output: number;
    total: number;
    costUsd: number;
  }>;
  turns: Array<{
    idx: number;
    conversationId: string;
    isSubagent: boolean;
    subagentTitle: string | null;
    timestampMs: number;
    model: string;
    pool: string;
    uncached: number;
    cached: number;
    thinking: number;
    response: number;
    output: number;
    total: number;
    costUsd: number;
    latencyMs: number;
  }>;
  totalTurnsCount: number;
}

const app = new App({ name: 'Usage', version: '1.0.0' }, {});

let currentOverview: OverviewData | null = null;
let autoRefreshEnabled = false;
let autoRefreshTimer: number | null = null;
let expandedConvId: string | null = null;
const detailCache = new Map<string, ConversationDetail>();
let hiddenSeries = new Set<string>();

const filters = {
  range: '7d',
  workspace: '',
  pool: 'all',
  projectId: '',
  search: '',
  sortBy: 'tokens',
};

const RING_ORDER: RingKey[] = ['gemini_5h', 'gemini_weekly', 'claude_gpt_5h', 'claude_gpt_weekly'];

function fmtCompact(n: number): string {
  if (!Number.isFinite(n)) return '0';
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

function fmtExact(n: number): string {
  return Math.round(n || 0).toLocaleString('en-US');
}

function fmtUsd(v: number): string {
  const n = Number(v) || 0;
  if (n === 0) return '$0.00';
  if (n < 0.01) return `$${n.toFixed(4)}`;
  return `$${n.toFixed(2)}`;
}

function fmtLatency(ms: number): string {
  if (!ms || ms <= 0) return '—';
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.round(ms)}ms`;
}

function fmtTime(ms: number): string {
  if (!ms) return '—';
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

function fmtClock(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function esc(s: string): string {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function ringColor(pct: number): string {
  if (pct >= 30) return 'var(--green)';
  if (pct >= 10) return 'var(--amber)';
  return 'var(--red)';
}

function fmtDurationLeft(targetMs: number): string {
  const diff = Math.max(0, targetMs - Date.now());
  const totalMin = Math.floor(diff / 60000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return `${h}h ${m}m left`;
}

function methodBadgeText(ring: QuotaRing): { text: string; cls: string } {
  if (ring.isWeeklyCapped) return { text: 'Weekly Cap', cls: 'badge badge-amber' };
  switch (ring.method) {
    case 'ridge_regression':
      return { text: `Fitted · ${ring.sampleCount} pts`, cls: 'badge badge-green' };
    case 'anchored_single':
      return { text: 'Anchored · 1 pt', cls: 'badge badge-green' };
    case 'observed_429':
      return { text: '429 Cap', cls: 'badge badge-amber' };
    case 'custom_limit':
      return { text: 'Custom', cls: 'badge' };
    case 'p90_blocks':
      return { text: 'P90', cls: 'badge' };
    case 'peak_fallback':
      return { text: 'Peak', cls: 'badge' };
    default:
      return { text: 'Default', cls: 'badge' };
  }
}

function renderRingCard(ring: QuotaRing): string {
  const r = 13.5;
  const circ = 2 * Math.PI * r;
  const pct = Math.max(0, Math.min(100, ring.remainingPct));
  const offset = circ * (1 - pct / 100);
  const color = ringColor(pct);
  const mBadge = methodBadgeText(ring);

  let recoverStr = 'Idle · 100% ready';
  if (ring.window === '5h') {
    recoverStr = ring.blockResetMs
      ? `Resets ${fmtClock(ring.blockResetMs)} (${fmtDurationLeft(ring.blockResetMs)})`
      : 'No active 5h block';
  } else if (ring.nextRecoverMs) {
    recoverStr = `Oldest expires ${fmtTime(ring.nextRecoverMs)}`;
  }

  let burnHtml = '';
  if (ring.burnPctPerHr > 0) {
    const projPart =
      ring.etaExhaustMs !== null
        ? ` · ETA ${fmtClock(ring.etaExhaustMs)}`
        : ring.projectedEndRemainingPct !== null
          ? ` · Proj ${Math.round(ring.projectedEndRemainingPct)}%`
          : '';
    burnHtml = `<span class="ring-burn ${ring.burnLevel}">Burn ${Math.round(ring.burnPctPerHr)}%/h (${fmtUsd(
      ring.burnUsdPerHr
    )}/h)${esc(projPart)}</span>`;
  }

  const subLine =
    ring.method === 'ridge_regression'
      ? `${fmtCompact(ring.usedTokens)} tok · ${ring.callsInWindow} calls`
      : `${fmtUsd(ring.usedUsd)} / ${fmtUsd(ring.limitUsd)} (${ring.callsInWindow} calls)`;

  return `
    <button type="button" class="ring-card" data-open-limits="1" title="点击编辑 ${esc(ring.label)} 上限或录入原生 % 校准点">
      <svg class="ring-svg" viewBox="0 0 36 36" aria-hidden="true">
        <circle class="ring-track" cx="18" cy="18" r="${r}" />
        <circle class="ring-fill" cx="18" cy="18" r="${r}"
          stroke="${color}"
          stroke-dasharray="${circ.toFixed(2)}"
          stroke-dashoffset="${offset.toFixed(2)}" />
      </svg>
      <div class="ring-info" style="flex:1">
        <div class="ring-top">
          <div class="ring-title-group">
            <span class="ring-name">${esc(ring.label)}</span>
            <span class="${mBadge.cls} ring-badge">${esc(mBadge.text)}</span>
          </div>
          <span class="ring-pct" style="color:${color}">${Math.round(pct)}%</span>
        </div>
        <span class="ring-sub">${esc(subLine)}</span>
        <span class="ring-recover">${esc(recoverStr)}</span>
        ${burnHtml}
      </div>
    </button>
  `;
}

function renderLimitsSection(overview: OverviewData): string {
  const cards = RING_ORDER.map((k) => renderRingCard(overview.quotaRings[k])).join('');
  const hasFitted = RING_ORDER.some((k) => overview.quotaRings[k].method === 'ridge_regression');
  return `
    <section class="limits-section">
      <div class="limits-head">
        <div class="limits-title-wrap">
          <h2 class="limits-title">Estimated Usage Limit</h2>
          <span class="badge">5h Fixed Block + Weekly Cap</span>
          <span class="badge">${hasFitted ? 'Ridge Fitted + P90' : 'P90 Baseline'}</span>
        </div>
        <button type="button" class="btn" id="btn-edit-limits">✎ Limits &amp; Calibrate</button>
      </div>
      <div class="rings-grid">${cards}</div>
    </section>
  `;
}

function renderChart(overview: OverviewData): string {
  const buckets = overview.chart.buckets;
  if (!buckets.length) {
    return `<div class="empty-state">当前筛选范围内无调用记录</div>`;
  }

  const series = [
    { key: 'cached', label: 'Cached Input', color: 'var(--teal)' },
    { key: 'uncached', label: 'Uncached Input', color: 'var(--blue)' },
    { key: 'thinking', label: 'Thinking', color: 'var(--violet)' },
    { key: 'response', label: 'Response', color: 'var(--green)' },
  ];

  const activeSeries = series.filter((s) => !hiddenSeries.has(s.key));
  const totals = buckets.map((b) =>
    activeSeries.reduce((acc, s) => acc + (b[s.key as keyof typeof b] as number), 0)
  );
  const maxVal = Math.max(1, ...totals);

  const W = 680;
  const H = 200;
  const padL = 46;
  const padR = 12;
  const padT = 10;
  const padB = 26;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const barStep = plotW / buckets.length;
  const barW = Math.max(4, Math.min(28, barStep * 0.64));

  const gridLines = [0, 0.25, 0.5, 0.75, 1]
    .map((f) => {
      const y = padT + plotH * (1 - f);
      const val = Math.round(maxVal * f);
      return `
        <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="var(--brd-2)" stroke-width="1" />
        <text x="${padL - 6}" y="${(y + 3.5).toFixed(1)}" text-anchor="end" fill="var(--txt-3)" font-size="10">${fmtCompact(val)}</text>
      `;
    })
    .join('');

  const labelEvery = Math.max(1, Math.ceil(buckets.length / 8));
  const bars = buckets
    .map((b, i) => {
      const x = padL + i * barStep + (barStep - barW) / 2;
      let yBottom = padT + plotH;
      const segs = activeSeries
        .map((s) => {
          const val = b[s.key as keyof typeof b] as number;
          if (val <= 0) return '';
          const h = (val / maxVal) * plotH;
          yBottom -= h;
          return `<rect x="${x.toFixed(1)}" y="${yBottom.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1, h).toFixed(1)}" fill="${s.color}" rx="1.5" />`;
        })
        .join('');

      const xLabel =
        i % labelEvery === 0 || i === buckets.length - 1
          ? `<text x="${(x + barW / 2).toFixed(1)}" y="${H - 6}" text-anchor="middle" fill="var(--txt-3)" font-size="10">${esc(b.label)}</text>`
          : '';

      return `
        <g class="bar-col" data-bucket-idx="${i}">
          <rect x="${(padL + i * barStep).toFixed(1)}" y="${padT}" width="${barStep.toFixed(1)}" height="${plotH}" fill="transparent" />
          ${segs}
          ${xLabel}
        </g>
      `;
    })
    .join('');

  const legend = series
    .map(
      (s) => `
      <button type="button" class="legend-item ${hiddenSeries.has(s.key) ? 'muted' : ''}" data-series="${s.key}">
        <span class="dot" style="background:${s.color}"></span>
        <span>${s.label}</span>
      </button>`
    )
    .join('');

  return `
    <div class="legend-row">${legend}</div>
    <div class="chart-wrap">
      <svg class="chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
        ${gridLines}
        ${bars}
      </svg>
      <div class="chart-tooltip" id="chart-tooltip"></div>
    </div>
  `;
}

function renderModels(overview: OverviewData): string {
  const geminiModels = overview.models.filter((m) => m.pool === 'gemini');
  const claudeModels = overview.models.filter((m) => m.pool === 'claude_gpt');
  const otherModels = overview.models.filter((m) => m.pool !== 'gemini' && m.pool !== 'claude_gpt');
  const maxTotal = Math.max(1, ...overview.models.map((m) => m.total));

  const renderGroup = (title: string, list: OverviewData['models'], color: string) => {
    const groupTotal = list.reduce((a, m) => a + m.total, 0);
    const groupCost = list.reduce((a, m) => a + m.costUsd, 0);
    if (list.length === 0) {
      return `
        <div class="pool-section">
          <div class="pool-heading"><span>${esc(title)}</span><span class="num">0</span></div>
          <div class="ws-tag" style="padding:4px 0 8px;">当前范围无调用</div>
        </div>
      `;
    }
    return `
      <div class="pool-section">
        <div class="pool-heading"><span>${esc(title)}</span><span class="num">${fmtCompact(groupTotal)} · ${fmtUsd(groupCost)}</span></div>
        ${list
          .map((m) => {
            const pct = Math.max(3, Math.round((m.total / maxTotal) * 100));
            return `
              <div class="model-row">
                <div class="model-top">
                  <span class="model-name">${esc(m.model)}</span>
                  <span class="model-total">${fmtCompact(m.total)} · ${fmtUsd(m.costUsd)}</span>
                </div>
                <div class="model-bar-bg">
                  <div class="model-bar-fill" style="width:${pct}%;background:${color}"></div>
                </div>
                <div class="model-meta">
                  <span>${m.calls} calls</span>
                  <span>Think ${fmtCompact(m.thinking)}</span>
                  <span>Cache ${m.cacheHitPct}%</span>
                </div>
              </div>
            `;
          })
          .join('')}
      </div>
    `;
  };

  return (
    renderGroup('Gemini', geminiModels, 'var(--green)') +
    renderGroup('Claude and GPT models', claudeModels, 'var(--violet)') +
    (otherModels.length ? renderGroup('Other', otherModels, 'var(--txt-3)') : '')
  );
}

function renderProjectsSection(overview: OverviewData): string {
  const maxTotal = Math.max(1, ...overview.projects.map((p) => p.total));
  const rows = overview.projects.length
    ? overview.projects
        .map((p) => {
          const isSel = filters.projectId === p.projectId;
          const barW = Math.max(4, Math.round((p.total / maxTotal) * 100));
          const gemShare = p.total > 0 ? Math.round((p.geminiTokens / p.total) * 100) : 100;
          return `
            <tr class="proj-row ${isSel ? 'selected' : ''}" data-project-id="${esc(p.projectId)}" title="点击筛选该项目下的会话">
              <td>
                <div class="conv-title-wrap">
                  <span class="conv-title">${esc(p.name)}</span>
                  ${p.subagentCount > 0 ? `<span class="badge">+${p.subagentCount} subagents</span>` : ''}
                </div>
                <div class="ws-tag">${esc(p.workspace)}</div>
                <div class="proj-bar-bg" style="width:${barW}%">
                  <div class="split-seg-gemini" style="width:${gemShare}%"></div>
                  <div class="split-seg-claude" style="width:${100 - gemShare}%"></div>
                </div>
              </td>
              <td class="right">${p.conversationsCount}</td>
              <td class="right">${p.calls}</td>
              <td class="right">${fmtCompact(p.uncached + p.cached)} <span class="ws-tag">(${p.cacheHitPct}%)</span></td>
              <td class="right">${fmtCompact(p.output)} <span class="ws-tag">(${fmtCompact(p.thinking)} think)</span></td>
              <td class="right"><strong>${fmtCompact(p.total)}</strong></td>
              <td class="right">${fmtUsd(p.costUsd)}</td>
              <td class="right">${fmtTime(p.lastActiveMs)}</td>
            </tr>`;
        })
        .join('')
    : `<tr><td colspan="8" class="empty-state">当前范围无项目记录</td></tr>`;

  return `
    <section class="card">
      <div class="card-header">
        <div class="card-title-group">
          <h2 class="card-title">By Project (${overview.projects.length})</h2>
          <span class="ws-tag">点击任意项目行可联动筛选下方会话</span>
        </div>
        ${
          filters.projectId
            ? `<button type="button" class="badge-btn" id="btn-clear-project">Project: ${esc(
                overview.projects.find((p) => p.projectId === filters.projectId)?.name || filters.projectId
              )} ✕</button>`
            : ''
        }
      </div>
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Project</th>
              <th class="right">Convs</th>
              <th class="right">Calls</th>
              <th class="right">Input (Cache)</th>
              <th class="right">Output (Think)</th>
              <th class="right">Total</th>
              <th class="right">Value ($)</th>
              <th class="right">Last Active</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </section>
  `;
}

function renderConversationDetailHtml(detail: ConversationDetail): string {
  const subHtml = detail.subagents.length
    ? `
      <div>
        <div style="font-size:11.5px;font-weight:600;color:var(--txt-2);margin-bottom:6px;">Subagents (${detail.subagents.length})</div>
        <div class="subagent-chips">
          ${detail.subagents
            .map(
              (s) => `
            <div class="subagent-chip">
              <strong>${esc(s.title)}</strong>
              <span class="ws-tag num"> · ${s.calls} calls · ${fmtCompact(s.total)} · ${fmtUsd(s.costUsd)}</span>
            </div>`
            )
            .join('')}
        </div>
      </div>`
    : '';

  const turnsRows = detail.turns
    .map(
      (t) => `
      <tr>
        <td class="num">${fmtTime(t.timestampMs)}</td>
        <td>
          ${esc(t.model)}
          ${t.isSubagent ? `<span class="badge">${esc(t.subagentTitle || 'subagent')}</span>` : ''}
        </td>
        <td class="right">${fmtExact(t.uncached)}</td>
        <td class="right">${fmtExact(t.cached)}</td>
        <td class="right">${fmtExact(t.thinking)}</td>
        <td class="right">${fmtExact(t.response)}</td>
        <td class="right">${fmtUsd(t.costUsd)}</td>
        <td class="right">${fmtLatency(t.latencyMs)}</td>
      </tr>`
    )
    .join('');

  return `
    <div class="detail-panel">
      ${subHtml}
      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Time</th>
              <th>Model</th>
              <th class="right">Uncached</th>
              <th class="right">Cached</th>
              <th class="right">Thinking</th>
              <th class="right">Response</th>
              <th class="right">Value ($)</th>
              <th class="right">Latency</th>
            </tr>
          </thead>
          <tbody>${turnsRows || '<tr><td colspan="8" class="empty-state">No turn data</td></tr>'}</tbody>
        </table>
      </div>
      ${
        detail.totalTurnsCount > detail.turns.length
          ? `<div class="ws-tag">显示最近 ${detail.turns.length} / ${detail.totalTurnsCount} 次调用</div>`
          : ''
      }
    </div>
  `;
}

function renderApp() {
  const root = document.getElementById('app');
  if (!root || !currentOverview) return;
  const ov = currentOverview;
  const k = ov.kpi;
  const geminiPct = k.totalTokens > 0 ? Math.round((k.geminiTokens / k.totalTokens) * 100) : 50;
  const claudePct = 100 - geminiPct;

  const wsOptions = [
    `<option value="">All Workspaces</option>`,
    ...ov.workspaces.map(
      (w) => `<option value="${esc(w)}" ${filters.workspace === w ? 'selected' : ''}>${esc(w)}</option>`
    ),
  ].join('');

  const convRows = ov.conversations.length
    ? ov.conversations
        .map((c) => {
          const isExp = expandedConvId === c.conversationId;
          const detail = isExp ? detailCache.get(c.conversationId) : null;
          const mainRow = `
            <tr class="conv-row" data-conv-id="${esc(c.conversationId)}">
              <td>
                <div class="conv-title-wrap">
                  <span>${isExp ? '▾' : '▸'}</span>
                  <span class="conv-title">${esc(c.title)}</span>
                  <span class="badge">${esc(c.projectName)}</span>
                  ${c.subagentCount > 0 ? `<span class="badge">+${c.subagentCount} subagents</span>` : ''}
                </div>
                <div class="ws-tag">${esc(c.workspace)}</div>
              </td>
              <td class="right">${fmtTime(c.lastActiveMs)}</td>
              <td class="right">${c.calls}</td>
              <td class="right">${fmtCompact(c.uncached + c.cached)}</td>
              <td class="right">${fmtCompact(c.thinking)}</td>
              <td class="right">${fmtCompact(c.response)}</td>
              <td class="right"><strong>${fmtCompact(c.total)}</strong></td>
              <td class="right">${fmtUsd(c.costUsd)}</td>
            </tr>`;
          const detailRow = isExp
            ? `<tr class="detail-row"><td colspan="8">${
                detail ? renderConversationDetailHtml(detail) : '<div class="ws-tag">加载逐轮调用明细中…</div>'
              }</td></tr>`
            : '';
          return mainRow + detailRow;
        })
        .join('')
    : `<tr><td colspan="8" class="empty-state">无匹配的会话记录</td></tr>`;

  const limitEditRows = RING_ORDER.map((key) => {
    const ring = ov.quotaRings[key];
    const wInfo = ring.fittedWeights
      ? ` · 已拟合权重 [${ring.fittedWeights.join(', ')}]%/1M`
      : '';
    return `
      <div class="limit-edit-row">
        <div>
          <div style="font-weight:600;font-size:12.5px;">${esc(ring.label)}</div>
          <div class="field-hint">当前已用 ${fmtUsd(ring.usedUsd)} · P90建议 $${ring.autoSeedLimitUsd}${esc(wInfo)}</div>
          ${ring.observedHit5hUsd ? `<div class="field-hint">历史 429 峰值 $${ring.observedHit5hUsd}</div>` : ''}
        </div>
        <div class="field">
          <label for="lim-${key}">Limit ($)</label>
          <input class="input num" id="lim-${key}" type="number" min="1" step="0.5" value="${ring.limitUsd}" required />
        </div>
        <div class="field">
          <label for="fit-${key}">快速单点反推 (%)</label>
          <input class="input num" id="fit-${key}" data-fit-key="${key}" type="number" min="0" max="99.9" step="0.1"
            placeholder="${ring.usedUsd > 0 ? '如 82' : '无消耗'}" ${ring.usedUsd <= 0 ? 'disabled' : ''} />
        </div>
      </div>
    `;
  }).join('');

  const totalSamples = RING_ORDER.reduce((a, k) => a + ov.quotaRings[k].sampleCount, 0);

  root.innerHTML = `
    <div class="app-shell">
      <header class="header-bar">
        <div class="header-left">
          <h1 class="page-title">Usage</h1>
          <span class="sync-meta num">Synced ${fmtTime(ov.generatedAtMs)}</span>
        </div>
        <div class="header-actions">
          <button type="button" class="btn" id="btn-refresh">↻ Refresh</button>
          <button type="button" class="btn ${autoRefreshEnabled ? 'active' : ''}" id="btn-auto">Auto 30s</button>
        </div>
      </header>

      ${renderLimitsSection(ov)}

      <section class="kpi-grid">
        <div class="card">
          <div class="kpi-label">
            <span>Total Tokens</span>
            <span class="badge">${esc(filters.range)}</span>
          </div>
          <div class="kpi-value">${fmtCompact(k.totalTokens)}</div>
          <div class="kpi-sub">
            <span>Gemini ${fmtCompact(k.geminiTokens)}</span>
            <span>·</span>
            <span>Claude/GPT ${fmtCompact(k.claudeGptTokens)}</span>
          </div>
          <div class="split-bar" title="Gemini ${geminiPct}% / Claude & GPT ${claudePct}%">
            <div class="split-seg-gemini" style="width:${geminiPct}%"></div>
            <div class="split-seg-claude" style="width:${claudePct}%"></div>
          </div>
        </div>

        <div class="card">
          <div class="kpi-label">
            <span>Est. API Value</span>
            <span class="badge badge-green">Saved ${fmtUsd(k.totalCacheSavedUsd)}</span>
          </div>
          <div class="kpi-value">${fmtUsd(k.totalCostUsd)}</div>
          <div class="kpi-sub">
            <span>Gemini ${fmtUsd(k.geminiCostUsd)}</span>
            <span>·</span>
            <span>Claude/GPT ${fmtUsd(k.claudeGptCostUsd)}</span>
          </div>
        </div>

        <div class="card">
          <div class="kpi-label">
            <span>Input Tokens</span>
            <span class="badge badge-green">Cache ${k.cacheHitPct}%</span>
          </div>
          <div class="kpi-value">${fmtCompact(k.totalInput)}</div>
          <div class="kpi-sub">
            <span>Uncached ${fmtCompact(k.totalUncached)}</span>
            <span>·</span>
            <span>Cached ${fmtCompact(k.totalCached)}</span>
          </div>
        </div>

        <div class="card">
          <div class="kpi-label">
            <span>Output Tokens</span>
          </div>
          <div class="kpi-value">${fmtCompact(k.totalOutput)}</div>
          <div class="kpi-sub">
            <span>Thinking ${fmtCompact(k.totalThinking)}</span>
            <span>·</span>
            <span>Response ${fmtCompact(k.totalResponse)}</span>
          </div>
        </div>

        <div class="card">
          <div class="kpi-label">
            <span>LLM Calls</span>
            <span class="badge">${k.activeConversations} convs</span>
          </div>
          <div class="kpi-value">${fmtExact(k.calls)}</div>
          <div class="kpi-sub">
            <span>Avg latency ${fmtLatency(k.avgLatencyMs)}</span>
          </div>
        </div>
      </section>

      <section class="analytics-grid">
        <div class="card">
          <div class="card-header">
            <h2 class="card-title">Token Trend (${ov.chart.granularity === 'hour' ? 'Hourly' : 'Daily'})</h2>
            <div class="segmented">
              ${['5h', 'today', '7d', '30d', 'all']
                .map(
                  (r) =>
                    `<button type="button" class="seg-btn ${filters.range === r ? 'active' : ''}" data-range="${r}">${
                      r === 'today' ? 'Today' : r === 'all' ? 'All' : r
                    }</button>`
                )
                .join('')}
            </div>
          </div>
          ${renderChart(ov)}
        </div>

        <div class="card">
          <div class="card-header">
            <h2 class="card-title">Models by Quota Pool</h2>
          </div>
          ${renderModels(ov)}
        </div>
      </section>

      ${renderProjectsSection(ov)}

      <section class="card">
        <div class="card-header">
          <div class="card-title-group">
            <h2 class="card-title">By Conversation (${ov.totalConversationsCount})</h2>
          </div>
          <div class="controls-row">
            <select class="select" id="sel-workspace" aria-label="Workspace">${wsOptions}</select>
            <select class="select" id="sel-pool" aria-label="Model Pool">
              <option value="all" ${filters.pool === 'all' ? 'selected' : ''}>All Pools</option>
              <option value="gemini" ${filters.pool === 'gemini' ? 'selected' : ''}>Gemini</option>
              <option value="claude_gpt" ${filters.pool === 'claude_gpt' ? 'selected' : ''}>Claude and GPT models</option>
            </select>
            <select class="select" id="sel-sort" aria-label="Sort By">
              <option value="tokens" ${filters.sortBy === 'tokens' ? 'selected' : ''}>Sort: Total Tokens</option>
              <option value="recent" ${filters.sortBy === 'recent' ? 'selected' : ''}>Sort: Most Recent</option>
              <option value="output" ${filters.sortBy === 'output' ? 'selected' : ''}>Sort: Output</option>
              <option value="calls" ${filters.sortBy === 'calls' ? 'selected' : ''}>Sort: Calls</option>
            </select>
            <input class="input" id="inp-search" type="search" placeholder="Search title, project, path…" value="${esc(filters.search)}" />
          </div>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Conversation</th>
                <th class="right">Last Active</th>
                <th class="right">Calls</th>
                <th class="right">Input</th>
                <th class="right">Thinking</th>
                <th class="right">Response</th>
                <th class="right">Total</th>
                <th class="right">Value ($)</th>
              </tr>
            </thead>
            <tbody>${convRows}</tbody>
          </table>
        </div>
      </section>

      <div class="footnote">
        * Est. API Value 按公开 API 参考价估算；Estimated Usage Limit 基于 5h / 7d 滚动算力价值 ($) 自动估算（点击圆环可调整上限或输入原生 % 自动反推）。
      </div>
    </div>

    <dialog class="limits-dialog" id="limits-dialog">
      <form method="dialog" id="limits-form">
        <div class="dialog-head">
          <h3>Estimated Usage Limits &amp; Calibration</h3>
          <button type="button" class="btn" id="limits-close">✕</button>
        </div>
        <div class="dialog-body">
          <div class="checkpoint-box">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
              <strong style="font-size:12px;">多点样本拟合 (Ridge Regression · 已存 ${totalSamples} 点)</strong>
              ${
                totalSamples > 0
                  ? `<button type="button" class="btn" id="btn-clear-samples" style="padding:3px 8px;font-size:11px;">清除样本</button>`
                  : ''
              }
            </div>
            <div class="field-hint">在不同时间点录入 2–3 次原生面板剩余 %，系统将自动回归拟合 Uncached / Cached / Output 真实权重并跨重置周期生效。</div>
            <div class="checkpoint-row">
              <select class="select" id="cp-ring">
                ${RING_ORDER.map((k) => `<option value="${k}">${esc(ov.quotaRings[k].label)}</option>`).join('')}
              </select>
              <input class="input num" id="cp-pct" type="number" min="0" max="100" step="0.1" placeholder="原生剩余 % (如 76)" style="width:155px;" />
              <button type="button" class="btn btn-primary" id="btn-record-sample">记录样本点</button>
            </div>
          </div>
          <div class="field-hint">或直接修改各窗口的算力上限 ($)：</div>
          ${limitEditRows}
        </div>
        <div class="dialog-foot">
          <button type="button" class="btn" id="limits-reset">恢复 P90 自动默认</button>
          <div style="display:flex;gap:8px;">
            <button type="button" class="btn" id="limits-cancel">取消</button>
            <button type="submit" class="btn btn-primary">保存上限</button>
          </div>
        </div>
      </form>
    </dialog>
  `;

  bindEvents();
}

function bindEvents() {
  document.getElementById('btn-refresh')?.addEventListener('click', () => void fetchOverview());

  document.getElementById('btn-auto')?.addEventListener('click', () => {
    autoRefreshEnabled = !autoRefreshEnabled;
    if (autoRefreshTimer !== null) {
      window.clearInterval(autoRefreshTimer);
      autoRefreshTimer = null;
    }
    if (autoRefreshEnabled) {
      autoRefreshTimer = window.setInterval(() => void fetchOverview(), 30_000);
    }
    renderApp();
  });

  const dlg = document.getElementById('limits-dialog') as HTMLDialogElement | null;
  const openDlg = () => dlg?.showModal();
  document.getElementById('btn-edit-limits')?.addEventListener('click', openDlg);
  document.querySelectorAll<HTMLElement>('[data-open-limits]').forEach((el) => {
    el.addEventListener('click', openDlg);
  });
  document.getElementById('limits-close')?.addEventListener('click', () => dlg?.close());
  document.getElementById('limits-cancel')?.addEventListener('click', () => dlg?.close());

  document.querySelectorAll<HTMLInputElement>('[data-fit-key]').forEach((inp) => {
    inp.addEventListener('input', () => {
      if (!currentOverview) return;
      const key = inp.dataset.fitKey as RingKey;
      const ring = currentOverview.quotaRings[key];
      const pct = Number(inp.value);
      const limEl = document.getElementById(`lim-${key}`) as HTMLInputElement | null;
      if (limEl && ring && ring.usedUsd > 0 && Number.isFinite(pct) && pct >= 0 && pct < 100) {
        const solved = Math.max(1, Math.round((ring.usedUsd / (1 - pct / 100)) * 100) / 100);
        limEl.value = String(solved);
      }
    });
  });

  document.getElementById('limits-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload: Record<string, number> = {};
    for (const key of RING_ORDER) {
      const val = Number((document.getElementById(`lim-${key}`) as HTMLInputElement)?.value);
      if (Number.isFinite(val) && val > 0) payload[key] = val;
    }
    await app.callServerTool({ name: 'save_estimated_limits', arguments: payload });
    dlg?.close();
    await fetchOverview();
  });

  document.getElementById('limits-reset')?.addEventListener('click', async () => {
    await app.callServerTool({ name: 'reset_estimated_limits', arguments: {} });
    dlg?.close();
    await fetchOverview();
  });

  document.getElementById('btn-record-sample')?.addEventListener('click', async () => {
    const ringKey = (document.getElementById('cp-ring') as HTMLSelectElement)?.value;
    const pctVal = Number((document.getElementById('cp-pct') as HTMLInputElement)?.value);
    if (!ringKey || !Number.isFinite(pctVal) || pctVal < 0 || pctVal > 100) return;
    await app.callServerTool({
      name: 'record_quota_sample',
      arguments: { ringKey, nativeRemainingPct: pctVal },
    });
    dlg?.close();
    await fetchOverview();
  });

  document.getElementById('btn-clear-samples')?.addEventListener('click', async () => {
    await app.callServerTool({
      name: 'clear_quota_samples',
      arguments: { ringKey: 'all' },
    });
    dlg?.close();
    await fetchOverview();
  });

  document.querySelectorAll<HTMLElement>('[data-range]').forEach((el) => {
    el.addEventListener('click', () => {
      filters.range = el.dataset.range || '7d';
      void fetchOverview();
    });
  });

  document.querySelectorAll<HTMLElement>('[data-series]').forEach((el) => {
    el.addEventListener('click', () => {
      const key = el.dataset.series;
      if (!key) return;
      if (hiddenSeries.has(key)) hiddenSeries.delete(key);
      else hiddenSeries.add(key);
      renderApp();
    });
  });

  const tt = document.getElementById('chart-tooltip');
  const wrap = document.querySelector('.chart-wrap') as HTMLElement | null;
  document.querySelectorAll<SVGGElement>('.bar-col').forEach((col) => {
    col.addEventListener('mousemove', (e) => {
      if (!tt || !wrap || !currentOverview) return;
      const idx = Number(col.dataset.bucketIdx);
      const b = currentOverview.chart.buckets[idx];
      if (!b) return;
      const total = b.uncached + b.cached + b.thinking + b.response;
      tt.innerHTML = `
        <div style="font-weight:600;margin-bottom:4px;">${esc(b.key)} (${b.calls} calls · ${fmtUsd(b.costUsd)})</div>
        <div class="tt-row"><span>Cached</span><span>${fmtExact(b.cached)}</span></div>
        <div class="tt-row"><span>Uncached</span><span>${fmtExact(b.uncached)}</span></div>
        <div class="tt-row"><span>Thinking</span><span>${fmtExact(b.thinking)}</span></div>
        <div class="tt-row"><span>Response</span><span>${fmtExact(b.response)}</span></div>
        <div class="tt-row" style="border-top:1px solid var(--brd-2);padding-top:3px;margin-top:4px;font-weight:600;">
          <span>Total</span><span>${fmtExact(total)}</span>
        </div>
      `;
      const rect = wrap.getBoundingClientRect();
      const left = Math.min(rect.width - 185, Math.max(8, e.clientX - rect.left + 12));
      tt.style.left = `${left}px`;
      tt.style.top = '8px';
      tt.classList.add('visible');
    });
    col.addEventListener('mouseleave', () => {
      tt?.classList.remove('visible');
    });
  });

  document.querySelectorAll<HTMLTableRowElement>('tr.proj-row').forEach((row) => {
    row.addEventListener('click', () => {
      const pid = row.dataset.projectId || '';
      filters.projectId = filters.projectId === pid ? '' : pid;
      void fetchOverview();
    });
  });

  document.getElementById('btn-clear-project')?.addEventListener('click', () => {
    filters.projectId = '';
    void fetchOverview();
  });

  document.getElementById('sel-workspace')?.addEventListener('change', (e) => {
    filters.workspace = (e.target as HTMLSelectElement).value;
    void fetchOverview();
  });
  document.getElementById('sel-pool')?.addEventListener('change', (e) => {
    filters.pool = (e.target as HTMLSelectElement).value;
    void fetchOverview();
  });
  document.getElementById('sel-sort')?.addEventListener('change', (e) => {
    filters.sortBy = (e.target as HTMLSelectElement).value;
    void fetchOverview();
  });
  let searchDebounce: number | null = null;
  document.getElementById('inp-search')?.addEventListener('input', (e) => {
    filters.search = (e.target as HTMLInputElement).value;
    if (searchDebounce !== null) window.clearTimeout(searchDebounce);
    searchDebounce = window.setTimeout(() => void fetchOverview(), 220);
  });

  document.querySelectorAll<HTMLTableRowElement>('tr.conv-row').forEach((row) => {
    row.addEventListener('click', () => {
      const cid = row.dataset.convId;
      if (!cid) return;
      if (expandedConvId === cid) {
        expandedConvId = null;
        renderApp();
        return;
      }
      expandedConvId = cid;
      renderApp();
      if (!detailCache.has(cid)) {
        void fetchDetail(cid);
      }
    });
  });
}

async function fetchOverview() {
  try {
    const res = await app.callServerTool({
      name: 'get_usage_overview',
      arguments: { ...filters },
    });
    if (res?.structuredContent) {
      currentOverview = res.structuredContent as unknown as OverviewData;
      renderApp();
    }
  } catch (err) {
    console.error('Failed to load usage overview:', err);
  }
}

async function fetchDetail(conversationId: string) {
  try {
    const res = await app.callServerTool({
      name: 'get_conversation_detail',
      arguments: { conversationId },
    });
    if (res?.structuredContent) {
      detailCache.set(conversationId, res.structuredContent as unknown as ConversationDetail);
      renderApp();
    }
  } catch (err) {
    console.error('Failed to load conversation detail:', err);
  }
}

function applyHostContext(ctx: ReturnType<App['getHostContext']>) {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
}

app.ontoolinput = () => {
  const root = document.getElementById('app');
  if (root && !currentOverview) {
    root.innerHTML = `<div class="app-shell"><div class="empty-state">Loading token usage…</div></div>`;
  }
};

app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    currentOverview = result.structuredContent as unknown as OverviewData;
    renderApp();
  }
};

app.onhostcontextchanged = (ctx) => {
  applyHostContext(ctx);
};

async function init() {
  await app.connect();
  applyHostContext(app.getHostContext());

  if (!currentOverview) {
    await fetchOverview();
  }
}

void init();
