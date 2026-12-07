import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

type RingKey = 'gemini_5h' | 'gemini_weekly' | 'claude_gpt_5h' | 'claude_gpt_weekly';

interface QuotaSample {
  id: string;
  timestampMs: number;
  nativeRemainingPct: number;
  blockStartMs: number | null;
}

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
  samples: QuotaSample[];
  fittedPairsCount: number;
  fittedWeights: [number, number, number] | null;
  burnUsdPerHr: number;
  burnPctPerHr: number;
  burnLevel: 'idle' | 'normal' | 'moderate' | 'high';
  projectedEndRemainingPct: number | null;
  etaExhaustMs: number | null;
}

interface BuddyCreditsStatus {
  hasData: boolean;
  anchored: boolean;
  resetApplied: boolean;
  anchoredBalance: number | null;
  anchoredAtMs: number | null;
  monthlyCap: number;
  refreshDay: number;
  autoResetOnRefresh: boolean;
  lastRefreshMs: number;
  nextRefreshMs: number;
  daysUntilRefresh: number;
  spentSinceAnchor: number;
  spentSinceCycle: number;
  remainingCredits: number;
  ringFillPct: number;
  spentToday: number;
  spent7d: number;
  spent30d: number;
  spentAll: number;
  avgDailyBurn7d: number;
  estDaysLeft: number | null;
}

interface OverviewData {
  generatedAtMs: number;
  filters: {
    range: string;
    source: string;
    workspace: string;
    pool: string;
    projectId: string;
    search: string;
    sortBy: string;
  };
  workspaces: string[];
  quotaRings: Record<RingKey, QuotaRing>;
  buddyCredits: BuddyCreditsStatus;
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
    buddyTokens: number;
    totalCostUsd: number;
    totalCacheSavedUsd: number;
    geminiCostUsd: number;
    claudeGptCostUsd: number;
    totalCredits: number;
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
      credits: number;
    }>;
  };
  models: Array<{
    model: string;
    pool: string;
    source: string;
    calls: number;
    uncached: number;
    cached: number;
    thinking: number;
    response: number;
    output: number;
    total: number;
    costUsd: number;
    credits: number;
    cacheHitPct: number;
  }>;
  projects: Array<{
    projectId: string;
    name: string;
    source: string;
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
    credits: number;
    cacheHitPct: number;
    geminiTokens: number;
    claudeGptTokens: number;
    buddyTokens: number;
    lastActiveMs: number;
  }>;
  conversations: Array<{
    conversationId: string;
    title: string;
    source: string;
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
    credits: number;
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
    credits: number;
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
let expandedModelPools = new Set<string>();
type DialogMode =
  | null
  | { kind: 'ring'; ringKey: RingKey }
  | { kind: 'codebuddy' }
  | { kind: 'all'; tab: 'agy' | 'codebuddy' };

let showAllProjects = false;
let activeDialog: DialogMode = null;
let dialogFeedback: { type: 'ok' | 'err'; text: string } | null = null;
let dialogAdvancedOpen = false;

const filters = {
  range: '7d',
  source: 'all',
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

function fmtCredits(v: number | null | undefined): string {
  const n = Number(v) || 0;
  return `${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} cr`;
}

function sourceBar(src: string): string {
  const cls = src === 'codebuddy' ? 'cb' : 'agy';
  const lbl = src === 'codebuddy' ? 'CodeBuddy' : 'Antigravity';
  return `<span class="src-bar ${cls}" title="${lbl}" aria-hidden="true"></span>`;
}

function fmtShortDate(ms: number): string {
  const d = new Date(ms);
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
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

function methodBadgeHtml(ring: QuotaRing): string {
  if (ring.isWeeklyCapped) {
    return `<span class="badge badge-amber ring-badge">Weekly Cap</span>`;
  }
  switch (ring.method) {
    case 'ridge_regression':
      return `<span class="ring-tag-muted">Fitted · ${ring.sampleCount} pts</span>`;
    case 'anchored_single':
      return `<span class="ring-tag-muted">Anchored · 1 pt</span>`;
    case 'observed_429':
      return `<span class="badge badge-amber ring-badge">429 Cap</span>`;
    case 'custom_limit':
      return `<span class="ring-tag-muted">Custom</span>`;
    case 'p90_blocks':
      return `<span class="ring-tag-muted">P90</span>`;
    case 'peak_fallback':
      return `<span class="ring-tag-muted">Peak</span>`;
    default:
      return `<span class="ring-tag-muted">Default</span>`;
  }
}

function renderRingCard(ring: QuotaRing): string {
  const r = 13.5;
  const circ = 2 * Math.PI * r;
  const pct = Math.max(0, Math.min(100, ring.remainingPct));
  const offset = circ * (1 - pct / 100);
  const color = ringColor(pct);
  const mTag = methodBadgeHtml(ring);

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
    <button type="button" class="ring-card" data-open-card="${ring.key}" title="Click to calibrate ${esc(ring.label)}">
      <div class="ring-col">
        <svg class="ring-svg" viewBox="0 0 36 36" aria-hidden="true">
          <circle class="ring-track" cx="18" cy="18" r="${r}" />
          <circle class="ring-fill" cx="18" cy="18" r="${r}"
            stroke="${color}"
            stroke-dasharray="${circ.toFixed(2)}"
            stroke-dashoffset="${offset.toFixed(2)}" />
        </svg>
        <span class="ring-under-val" style="color:${color}">${Math.round(pct)}%</span>
      </div>
      <div class="ring-info" style="flex:1">
        <div class="ring-top">
          <div class="ring-title-group">
            <span class="ring-name">${esc(ring.label)}</span>
            ${mTag}
          </div>
        </div>
        <span class="ring-sub">${esc(subLine)}</span>
        <span class="ring-recover">${esc(recoverStr)}</span>
        ${burnHtml}
      </div>
    </button>
  `;
}

function renderCodeBuddyRingCard(bc: BuddyCreditsStatus | undefined): string {
  if (!bc) return '';
  const r = 13.5;
  const circ = 2 * Math.PI * r;
  const fillPct = Math.max(0, Math.min(100, bc.ringFillPct));
  const offset = circ * (1 - fillPct / 100);
  const color = ringColor(fillPct);
  const underVal = Math.round(bc.remainingCredits).toLocaleString('en-US');
  const subLine = `${bc.remainingCredits.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} / ${Math.round(bc.monthlyCap).toLocaleString('en-US')} cr`;
  const recoverStr = `Resets ${fmtShortDate(bc.nextRefreshMs)} (${bc.daysUntilRefresh}d left)`;
  const burnStr = `Today -${bc.spentToday.toFixed(2)} · 7d -${bc.spent7d.toFixed(2)} cr`;

  return `
    <button type="button" class="ring-card" data-open-card="codebuddy" title="Click to update CodeBuddy credits">
      <div class="ring-col">
        <svg class="ring-svg" viewBox="0 0 36 36" aria-hidden="true">
          <circle class="ring-track" cx="18" cy="18" r="${r}" />
          <circle class="ring-fill" cx="18" cy="18" r="${r}"
            stroke="${color}"
            stroke-dasharray="${circ.toFixed(2)}"
            stroke-dashoffset="${offset.toFixed(2)}" />
        </svg>
        <span class="ring-under-val" style="color:${color}">${esc(underVal)}</span>
      </div>
      <div class="ring-info" style="flex:1">
        <div class="ring-top">
          <div class="ring-title-group">
            <span class="ring-name">CodeBuddy</span>
            <span class="ring-tag-muted">${bc.anchored ? 'Credits' : 'Cycle'}</span>
          </div>
        </div>
        <span class="ring-sub">${esc(subLine)}</span>
        <span class="ring-recover">${esc(recoverStr)}</span>
        <span class="ring-burn normal">${esc(burnStr)}</span>
      </div>
    </button>
  `;
}

function renderLimitsSection(overview: OverviewData): string {
  const cards =
    RING_ORDER.map((k) => renderRingCard(overview.quotaRings[k])).join('') +
    renderCodeBuddyRingCard(overview.buddyCredits);
  const hasFitted = RING_ORDER.some((k) => overview.quotaRings[k].method === 'ridge_regression');
  return `
    <section class="limits-section">
      <div class="limits-head">
        <div class="limits-title-wrap">
          <h2 class="limits-title">Estimated Usage Limit</h2>
          <span class="badge">5h Fixed Block + Weekly Cap</span>
          <span class="badge">${hasFitted ? 'Ridge Fitted + P90' : 'P90 Baseline'}</span>
        </div>
        <button type="button" class="btn" id="btn-edit-limits">✎ Calibrate</button>
      </div>
      <div class="rings-grid">${cards}</div>
    </section>
  `;
}

function renderChart(overview: OverviewData): string {
  const buckets = overview.chart.buckets;
  if (!buckets.length) {
    return `<div class="empty-state">No usage records in the selected range</div>`;
  }

  const series = [
    { key: 'cached', label: 'Cached Input', color: 'var(--chart-cached)' },
    { key: 'uncached', label: 'Uncached Input', color: 'var(--chart-uncached)' },
    { key: 'thinking', label: 'Thinking', color: 'var(--chart-thinking)' },
    { key: 'response', label: 'Response', color: 'var(--chart-response)' },
  ];

  const activeSeries = series.filter((s) => !hiddenSeries.has(s.key));
  const totals = buckets.map((b) =>
    activeSeries.reduce((acc, s) => acc + (b[s.key as keyof typeof b] as number), 0)
  );
  const maxVal = Math.max(1, ...totals);

  const W = 1000;
  const H = 180;
  const barStep = W / buckets.length;
  const barW = Math.max(4, Math.min(36, barStep * 0.62));

  const gridLines = [0, 0.25, 0.5, 0.75, 1]
    .map((f) => {
      const y = H * (1 - f);
      return `<line x1="0" y1="${y.toFixed(1)}" x2="${W}" y2="${y.toFixed(1)}" stroke="var(--brd-2)" stroke-width="1" vector-effect="non-scaling-stroke" />`;
    })
    .join('');

  const yTicks = [1, 0.75, 0.5, 0.25, 0]
    .map((f) => `<span>${fmtCompact(Math.round(maxVal * f))}</span>`)
    .join('');

  const labelEvery = Math.max(1, Math.ceil(buckets.length / 8));
  const xLabels: string[] = [];

  const bars = buckets
    .map((b, i) => {
      const x = i * barStep + (barStep - barW) / 2;
      let yBottom = H;
      const segs = activeSeries
        .map((s) => {
          const val = b[s.key as keyof typeof b] as number;
          if (val <= 0) return '';
          const h = (val / maxVal) * H;
          yBottom -= h;
          return `<rect x="${x.toFixed(1)}" y="${yBottom.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1, h).toFixed(1)}" fill="${s.color}" rx="1.5" />`;
        })
        .join('');

      if (i % labelEvery === 0 || i === buckets.length - 1) {
        const leftPct = ((i + 0.5) / buckets.length) * 100;
        xLabels.push(`<span class="chart-x-label" style="left:${leftPct.toFixed(2)}%">${esc(b.label)}</span>`);
      }

      return `
        <g class="bar-col" data-bucket-idx="${i}">
          <rect x="${(i * barStep).toFixed(1)}" y="0" width="${barStep.toFixed(1)}" height="${H}" fill="transparent" />
          ${segs}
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
      <div class="chart-y-axis">${yTicks}</div>
      <div class="chart-plot" id="chart-plot">
        <svg class="chart-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
          ${gridLines}
          ${bars}
        </svg>
      </div>
      <div class="chart-x-axis">${xLabels.join('')}</div>
      <div class="chart-tooltip" id="chart-tooltip"></div>
    </div>
  `;
}

function renderModels(overview: OverviewData): string {
  const geminiModels = overview.models.filter((m) => m.pool === 'gemini');
  const claudeModels = overview.models.filter((m) => m.pool === 'claude_gpt');
  const buddyModels = overview.models.filter((m) => m.pool === 'codebuddy');
  const maxTotal = Math.max(1, ...overview.models.map((m) => m.total));

  const renderGroup = (
    poolKey: string,
    title: string,
    list: OverviewData['models'],
    color: string,
    isBuddy = false
  ) => {
    const groupTotal = list.reduce((a, m) => a + m.total, 0);
    const groupCost = list.reduce((a, m) => a + m.costUsd, 0);
    const groupCr = list.reduce((a, m) => a + m.credits, 0);
    const isExpanded = expandedModelPools.has(poolKey);
    const rightSummary =
      list.length === 0
        ? '0'
        : isBuddy
          ? `${fmtCompact(groupTotal)} · ${fmtCredits(groupCr)}`
          : `${fmtCompact(groupTotal)} · ${fmtUsd(groupCost)}`;

    const bodyHtml = !isExpanded
      ? ''
      : list.length === 0
        ? `<div class="ws-tag" style="padding:2px 0 10px;">No calls in selected range</div>`
        : list
            .map((m) => {
              const pct = Math.max(3, Math.round((m.total / maxTotal) * 100));
              const valStr = m.pool === 'codebuddy' ? fmtCredits(m.credits) : fmtUsd(m.costUsd);
              return `
                <div class="model-row">
                  <div class="model-top">
                    <span class="model-name">${esc(m.model)}</span>
                    <span class="model-total">${m.total > 0 ? `${fmtCompact(m.total)} · ` : ''}${valStr}</span>
                  </div>
                  <div class="model-bar-bg">
                    <div class="model-bar-fill" style="width:${pct}%;background:${color}"></div>
                  </div>
                  <div class="model-meta">
                    <span>${m.calls} calls</span>
                    ${m.thinking > 0 ? `<span>Think ${fmtCompact(m.thinking)}</span>` : ''}
                    ${m.uncached + m.cached > 0 ? `<span>Cache ${m.cacheHitPct}%</span>` : ''}
                  </div>
                </div>
              `;
            })
            .join('');

    return `
      <div class="pool-section">
        <button type="button" class="pool-toggle" data-pool-toggle="${poolKey}">
          <span class="pool-toggle-left">
            <span>${isExpanded ? '▾' : '▸'}</span>
            <span class="pool-dot" style="background:${color}"></span>
            <span>${esc(title)}</span>
            <span class="badge">${list.length}</span>
          </span>
          <span class="num">${rightSummary}</span>
        </button>
        ${bodyHtml}
      </div>
    `;
  };

  return (
    renderGroup('gemini', 'Gemini', geminiModels, 'var(--green)') +
    renderGroup('claude_gpt', 'Claude and GPT models', claudeModels, 'var(--violet)') +
    (buddyModels.length ? renderGroup('codebuddy', 'CodeBuddy', buddyModels, 'var(--teal)', true) : '')
  );
}

function renderProjectsSection(overview: OverviewData): string {
  const maxTotal = Math.max(1, ...overview.projects.map((p) => p.total));
  const limit = 8;
  let visibleProjects = showAllProjects ? overview.projects : overview.projects.slice(0, limit);
  if (!showAllProjects && filters.projectId && !visibleProjects.some((p) => p.projectId === filters.projectId)) {
    const sel = overview.projects.find((p) => p.projectId === filters.projectId);
    if (sel) visibleProjects = [...visibleProjects, sel];
  }

  const rows = visibleProjects.length
    ? visibleProjects
        .map((p) => {
          const isSel = filters.projectId === p.projectId;
          const barW = Math.max(4, Math.round((p.total / maxTotal) * 100));
          const gemShare = p.total > 0 ? Math.round((p.geminiTokens / p.total) * 100) : 100;
          const valCell = p.source === 'antigravity' ? fmtUsd(p.costUsd) : fmtCredits(p.credits);
          return `
            <tr class="proj-row ${isSel ? 'selected' : ''}" data-project-id="${esc(p.projectId)}" title="Click to filter conversations by this project">
              <td>
                <div class="src-cell">
                  ${sourceBar(p.source)}
                  <div style="min-width:0;flex:1">
                    <div class="conv-title-wrap">
                      <span class="conv-title">${esc(p.name)}</span>
                      ${p.subagentCount > 0 ? `<span class="badge">+${p.subagentCount} subagents</span>` : ''}
                    </div>
                    <div class="ws-tag">${esc(p.workspace)}</div>
                    <div class="proj-bar-bg" style="width:${barW}%">
                      <div class="split-seg-gemini" style="width:${gemShare}%"></div>
                      <div class="split-seg-claude" style="width:${100 - gemShare}%"></div>
                    </div>
                  </div>
                </div>
              </td>
              <td class="right" data-label="Convs">${p.conversationsCount}</td>
              <td class="right" data-label="Calls">${p.calls}</td>
              <td class="right" data-label="Input (Cache)">${fmtCompact(p.uncached + p.cached)} <span class="ws-tag">(${p.cacheHitPct}%)</span></td>
              <td class="right" data-label="Output (Think)">${fmtCompact(p.output)} <span class="ws-tag">(${fmtCompact(p.thinking)} think)</span></td>
              <td class="right" data-label="Total"><strong>${fmtCompact(p.total)}</strong></td>
              <td class="right" data-label="Value / Credits">${valCell}</td>
              <td class="right" data-label="Last Active">${fmtTime(p.lastActiveMs)}</td>
            </tr>`;
        })
        .join('')
    : `<tr><td colspan="8" class="empty-state">No projects in selected range</td></tr>`;

  const toggleBtn =
    overview.projects.length > limit
      ? `<div class="table-footer">
          <button type="button" class="btn" id="btn-toggle-projects">
            ${showAllProjects ? 'Show top 8' : `Show all ${overview.projects.length} projects`}
          </button>
        </div>`
      : '';

  return `
    <section class="card">
      <div class="card-header">
        <div class="card-title-group">
          <h2 class="card-title">By Project (${overview.projects.length})</h2>
          <span class="ws-tag">Click any project row to filter conversations below</span>
        </div>
        ${
          filters.projectId
            ? `<button type="button" class="badge-btn" id="btn-clear-project">Project: ${esc(
                overview.projects.find((p) => p.projectId === filters.projectId)?.name || filters.projectId
              )} ✕</button>`
            : ''
        }
      </div>
      <div class="table-wrap" tabindex="0" role="region" aria-label="Usage by project">
        <table class="responsive-table">
          <thead>
            <tr>
              <th>Project</th>
              <th class="right">Convs</th>
              <th class="right">Calls</th>
              <th class="right">Input (Cache)</th>
              <th class="right">Output (Think)</th>
              <th class="right">Total</th>
              <th class="right">Value / Credits</th>
              <th class="right">Last Active</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
      ${toggleBtn}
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
        <td class="right">${t.credits > 0 ? fmtCredits(t.credits) : fmtUsd(t.costUsd)}</td>
        <td class="right">${fmtLatency(t.latencyMs)}</td>
      </tr>`
    )
    .join('');

  return `
    <div class="detail-panel">
      ${subHtml}
      <div class="table-wrap" tabindex="0" role="region" aria-label="Conversation turn details">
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
          ? `<div class="ws-tag">Showing latest ${detail.turns.length} of ${detail.totalTurnsCount} calls</div>`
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
                <div class="src-cell">
                  ${sourceBar(c.source)}
                  <div style="min-width:0;flex:1">
                    <div class="conv-title-wrap">
                      <span>${isExp ? '▾' : '▸'}</span>
                      <span class="conv-title">${esc(c.title)}</span>
                      ${c.subagentCount > 0 ? `<span class="badge">+${c.subagentCount} subagents</span>` : ''}
                    </div>
                    <div class="ws-tag">${esc(c.projectName)} · ${esc(c.workspace)}</div>
                  </div>
                </div>
              </td>
              <td class="right" data-label="Last Active">${fmtTime(c.lastActiveMs)}</td>
              <td class="right" data-label="Calls">${c.calls}</td>
              <td class="right" data-label="Input">${fmtCompact(c.uncached + c.cached)}</td>
              <td class="right" data-label="Thinking">${fmtCompact(c.thinking)}</td>
              <td class="right" data-label="Response">${fmtCompact(c.response)}</td>
              <td class="right" data-label="Total"><strong>${fmtCompact(c.total)}</strong></td>
              <td class="right" data-label="Value / Credits">${c.source === 'antigravity' ? fmtUsd(c.costUsd) : fmtCredits(c.credits)}</td>
            </tr>`;
          const detailRow = isExp
            ? `<tr class="detail-row"><td colspan="8">${
                detail ? renderConversationDetailHtml(detail) : '<div class="ws-tag">Loading per-turn call details…</div>'
              }</td></tr>`
            : '';
          return mainRow + detailRow;
        })
        .join('')
    : `<tr><td colspan="8" class="empty-state">No matching conversations</td></tr>`;

function ringMethodSummary(ring: QuotaRing): string {
  if (ring.isWeeklyCapped) return 'Weekly Cap';
  switch (ring.method) {
    case 'ridge_regression':
      return `Calibrated (${ring.sampleCount} pts)`;
    case 'anchored_single':
      return 'Calibrated (1 pt)';
    case 'observed_429':
      return 'Observed 429';
    case 'custom_limit':
      return 'Custom $ Limit';
    default:
      return 'Auto Baseline';
  }
}

function renderFeedbackHtml(): string {
  if (!dialogFeedback) return '';
  const cls = dialogFeedback.type === 'err' ? 'cp-msg err' : 'cp-msg';
  return `<div class="${cls}">${esc(dialogFeedback.text)}</div>`;
}

function renderCodeBuddyDialogBody(ov: OverviewData): string {
  const bc = ov.buddyCredits;
  if (!bc) {
    return `<div class="field-hint">No CodeBuddy credit data available.</div>`;
  }
  const modeStr = bc.anchored ? 'Manual anchor' : 'Cycle estimate';
  return `
    <div class="dlg-summary">
      Current: <strong>${bc.remainingCredits.toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })}</strong> / ${Math.round(bc.monthlyCap).toLocaleString('en-US')} cr · ${modeStr}
    </div>
    <form id="cb-balance-form" class="dlg-section">
      <div class="field">
        <label for="cb-rem-input">Current remaining credits</label>
        <div class="field-hint">Enter the remaining credits shown in CodeBuddy to anchor tracking.</div>
      </div>
      <div class="cal-primary-row">
        <input class="input num" id="cb-rem-input" type="number" min="0" step="0.01"
          value="" placeholder="Current: ${bc.remainingCredits.toFixed(2)}" required />
        <button type="submit" class="btn btn-primary">Update Balance</button>
      </div>
      ${renderFeedbackHtml()}
    </form>

    <details class="adv-details" id="dialog-adv" ${dialogAdvancedOpen ? 'open' : ''}>
      <summary>Cycle settings</summary>
      <div class="adv-body">
        <form id="cb-cycle-form" class="dlg-section">
          <div class="checkpoint-row">
            <div class="field">
              <label for="cb-cap-input">Monthly Cap</label>
              <input class="input num" id="cb-cap-input" type="number" min="1" step="1" style="width:115px;"
                value="${bc.monthlyCap}" required />
            </div>
            <div class="field">
              <label for="cb-day-input">Refresh Day (1-28)</label>
              <input class="input num" id="cb-day-input" type="number" min="1" max="28" step="1" style="width:110px;"
                value="${bc.refreshDay}" required />
            </div>
            <button type="submit" class="btn" style="align-self:end;">Save Cycle Settings</button>
          </div>
          <label class="dlg-check">
            <input type="checkbox" id="cb-auto-input" ${bc.autoResetOnRefresh !== false ? 'checked' : ''} />
            Auto-reset remaining credits to Monthly Cap on refresh day
          </label>
        </form>
        ${
          bc.anchored
            ? `<div class="adv-actions">
                <button type="button" class="btn" id="btn-cb-clear-anchor">Clear Manual Anchor</button>
               </div>`
            : ''
        }
      </div>
    </details>
  `;
}

function renderSingleRingDialog(ov: OverviewData, ringKey: RingKey): string {
  const ring = ov.quotaRings[ringKey];
  const samplesHtml = ring.samples.length
    ? `<div class="sample-list">${ring.samples
        .slice(-6)
        .map(
          (s) =>
            `<span class="sample-chip">${fmtTime(s.timestampMs)} → ${s.nativeRemainingPct}%<button type="button" class="chip-del" data-del-sample-ring="${ring.key}" data-del-sample-id="${esc(
              s.id
            )}" title="Delete checkpoint" aria-label="Delete checkpoint">×</button></span>`
        )
        .join('')}</div>`
    : `<div class="field-hint">No checkpoints recorded for this quota yet.</div>`;

  return `
    <div class="dialog-head">
      <div class="dlg-head-title">
        <h3>${esc(ring.label)}</h3>
        <span class="ring-tag-muted">${Math.round(ring.remainingPct)}% · ${esc(ringMethodSummary(ring))}</span>
      </div>
      <button type="button" class="btn" id="limits-close" aria-label="Close">✕</button>
    </div>
    <div class="dialog-body">
      <form id="ring-calibrate-form" class="dlg-section">
        <div class="field">
          <label for="ring-pct-input">Current remaining %</label>
          <div class="field-hint">Enter the remaining % shown in Antigravity to calibrate this quota.</div>
        </div>
        <div class="cal-primary-row">
          <input class="input num" id="ring-pct-input" type="number" min="0" max="100" step="0.1"
            placeholder="e.g. 85" required />
          <button type="submit" class="btn btn-primary">Calibrate</button>
        </div>
        ${renderFeedbackHtml()}
      </form>

      <details class="adv-details" id="dialog-adv" ${dialogAdvancedOpen ? 'open' : ''}>
        <summary>Advanced: Custom limit &amp; history</summary>
        <div class="adv-body">
          <form id="ring-limit-form" class="dlg-section">
            <div class="field">
              <label for="ring-limit-input">Custom limit ($)</label>
              <div class="field-hint">Used ${fmtUsd(ring.usedUsd)} · Auto baseline $${ring.autoSeedLimitUsd}${
                ring.sampleCount > 0 ? ' · Saving a custom limit overrides checkpoint calibration.' : ''
              }</div>
            </div>
            <div class="cal-primary-row">
              <input class="input num" id="ring-limit-input" type="number" min="1" step="0.5"
                value="${ring.limitUsd}" required />
              <button type="submit" class="btn">Save Limit</button>
            </div>
          </form>

          <div class="dlg-section">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
              <span class="field-label-sm">Checkpoints (${ring.samples.length})</span>
              ${
                ring.samples.length > 0
                  ? `<button type="button" class="btn btn-sm" data-clear-ring="${ring.key}">Clear history</button>`
                  : ''
              }
            </div>
            ${samplesHtml}
          </div>

          <div class="adv-actions">
            <button type="button" class="btn" id="btn-reset-ring" data-reset-ring="${ring.key}">Reset to Auto</button>
          </div>
        </div>
      </details>
    </div>
  `;
}

function renderAllDialog(ov: OverviewData, tab: 'agy' | 'codebuddy'): string {
  const agyTabHtml = `
    ${renderFeedbackHtml()}
    <div class="all-rings-list">
      ${RING_ORDER.map((k) => {
        const r = ov.quotaRings[k];
        return `
          <div class="all-ring-row">
            <div class="all-ring-info">
              <div style="font-weight:600;font-size:12.5px;">${esc(r.label)}</div>
              <div class="field-hint">${Math.round(r.remainingPct)}% left · ${fmtUsd(r.usedUsd)} / ${fmtUsd(r.limitUsd)} · ${esc(
                ringMethodSummary(r)
              )}</div>
            </div>
            <form class="inline-cal-form" data-cal-ring="${r.key}">
              <input class="input num" type="number" min="0" max="100" step="0.1" placeholder="Rem %" aria-label="${esc(
                r.label
              )} remaining %" required />
              <button type="submit" class="btn btn-primary">Calibrate</button>
              <button type="button" class="btn" data-open-card="${r.key}" title="Open ${esc(r.label)} details">Details ›</button>
            </form>
          </div>
        `;
      }).join('')}
    </div>

    <details class="adv-details" id="dialog-adv" ${dialogAdvancedOpen ? 'open' : ''}>
      <summary>Advanced: Custom $ limits</summary>
      <div class="adv-body">
        <form id="limits-all-form" class="dlg-section">
          <div class="field-hint">Set explicit compute-$ limits (overrides checkpoint calibration when saved).</div>
          <div class="all-limits-grid">
            ${RING_ORDER.map((k) => {
              const r = ov.quotaRings[k];
              return `
                <div class="field">
                  <label for="lim-${k}">${esc(r.label)} ($)</label>
                  <input class="input num" id="lim-${k}" type="number" min="1" step="0.5" value="${r.limitUsd}" required />
                </div>
              `;
            }).join('')}
          </div>
          <div class="adv-actions" style="justify-content:space-between;">
            <button type="button" class="btn" id="limits-reset">Reset All to Auto</button>
            <button type="submit" class="btn btn-primary">Save Limits</button>
          </div>
        </form>
      </div>
    </details>
  `;

  return `
    <div class="dialog-head">
      <h3>Calibrate Quotas &amp; Credits</h3>
      <button type="button" class="btn" id="limits-close" aria-label="Close">✕</button>
    </div>
    <div class="dlg-tabs" role="tablist">
      <button type="button" class="dlg-tab ${tab === 'agy' ? 'active' : ''}" data-dlg-tab="agy">Antigravity</button>
      <button type="button" class="dlg-tab ${tab === 'codebuddy' ? 'active' : ''}" data-dlg-tab="codebuddy">CodeBuddy</button>
    </div>
    <div class="dialog-body">
      ${tab === 'agy' ? agyTabHtml : renderCodeBuddyDialogBody(ov)}
    </div>
  `;
}

function renderDialogHtml(ov: OverviewData): string {
  if (!activeDialog) {
    return `<dialog class="limits-dialog" id="limits-dialog"></dialog>`;
  }
  const isCompact = activeDialog.kind !== 'all';
  let inner = '';
  if (activeDialog.kind === 'ring') {
    inner = renderSingleRingDialog(ov, activeDialog.ringKey);
  } else if (activeDialog.kind === 'codebuddy') {
    inner = `
      <div class="dialog-head">
        <h3>CodeBuddy Credits</h3>
        <button type="button" class="btn" id="limits-close" aria-label="Close">✕</button>
      </div>
      <div class="dialog-body">${renderCodeBuddyDialogBody(ov)}</div>
    `;
  } else {
    inner = renderAllDialog(ov, activeDialog.tab);
  }
  return `<dialog class="limits-dialog ${isCompact ? 'compact' : ''}" id="limits-dialog">${inner}</dialog>`;
}

  root.innerHTML = `
    <div class="app-shell">
      <header class="header-bar">
        <div class="header-left">
          <h1 class="page-title">Usage</h1>
          <div class="segmented" aria-label="Source Filter">
            ${[
              ['all', 'All'],
              ['antigravity', 'AGY'],
              ['codebuddy', 'CodeBuddy'],
            ]
              .map(
                ([val, lbl]) =>
                  `<button type="button" class="seg-btn ${filters.source === val ? 'active' : ''}" data-source="${val}">${lbl}</button>`
              )
              .join('')}
          </div>
          <span class="sync-meta num">Synced ${fmtTime(ov.generatedAtMs)}</span>
        </div>
        <div class="header-actions">
          <button type="button" class="btn" id="btn-refresh">↻ Refresh</button>
          <button type="button" class="btn ${autoRefreshEnabled ? 'active' : ''}" id="btn-auto">Auto 30s</button>
        </div>
      </header>

      ${renderLimitsSection(ov)}

      <section class="stats-strip">
        <div class="stat-cell">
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

        <div class="stat-cell">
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

        <div class="stat-cell">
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

        <div class="stat-cell">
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

        <div class="stat-cell">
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

        <div class="card models-card">
          <div class="card-header">
            <h2 class="card-title">Models by Quota Pool</h2>
            <button type="button" class="btn" id="btn-toggle-all-pools" style="padding:3px 8px;font-size:11px;">
              ${expandedModelPools.size > 0 ? 'Collapse All' : 'Expand All'}
            </button>
          </div>
          <div class="models-scroll">
            ${renderModels(ov)}
          </div>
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
              <option value="codebuddy" ${filters.pool === 'codebuddy' ? 'selected' : ''}>CodeBuddy</option>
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
        <div class="table-wrap" tabindex="0" role="region" aria-label="Usage by conversation">
          <table class="responsive-table">
            <thead>
              <tr>
                <th>Conversation</th>
                <th class="right">Last Active</th>
                <th class="right">Calls</th>
                <th class="right">Input</th>
                <th class="right">Thinking</th>
                <th class="right">Response</th>
                <th class="right">Total</th>
                <th class="right">Value / Credits</th>
              </tr>
            </thead>
            <tbody>${convRows}</tbody>
          </table>
        </div>
      </section>

      <div class="footnote">
        * Est. API Value is estimated from public API rates; Estimated Usage Limit uses 5h fixed blocks, P90 baseline, Ridge regression checkpoints, and CodeBuddy monthly credit cycles.
      </div>
    </div>

    ${renderDialogHtml(ov)}
  `;

  bindEvents();

  if (activeDialog !== null) {
    const dlg = document.getElementById('limits-dialog') as HTMLDialogElement | null;
    if (dlg && !dlg.open) {
      dlg.showModal();
    }
  }
}

async function callToolChecked(name: string, args: Record<string, unknown>): Promise<boolean> {
  try {
    const res = (await app.callServerTool({ name, arguments: args })) as {
      isError?: boolean;
      content?: Array<{ text?: string }>;
    };
    if (res?.isError) {
      const msg = res.content?.[0]?.text || `Action failed (${name}).`;
      dialogFeedback = { type: 'err', text: msg };
      return false;
    }
    return true;
  } catch (err) {
    dialogFeedback = {
      type: 'err',
      text: err instanceof Error ? err.message : String(err),
    };
    return false;
  }
}

function closeDialog() {
  const dlg = document.getElementById('limits-dialog') as HTMLDialogElement | null;
  if (dlg?.open) dlg.close();
  activeDialog = null;
  dialogFeedback = null;
  dialogAdvancedOpen = false;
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
      autoRefreshTimer = window.setInterval(() => {
        if (activeDialog === null) void fetchOverview();
      }, 30_000);
    }
    renderApp();
  });

  const dlg = document.getElementById('limits-dialog') as HTMLDialogElement | null;
  document.getElementById('btn-edit-limits')?.addEventListener('click', () => {
    activeDialog = { kind: 'all', tab: 'agy' };
    dialogFeedback = null;
    dialogAdvancedOpen = false;
    renderApp();
  });

  document.querySelectorAll<HTMLElement>('[data-open-card]').forEach((el) => {
    el.addEventListener('click', () => {
      const target = el.dataset.openCard;
      if (!target) return;
      dialogFeedback = null;
      dialogAdvancedOpen = false;
      activeDialog = target === 'codebuddy' ? { kind: 'codebuddy' } : { kind: 'ring', ringKey: target as RingKey };
      renderApp();
    });
  });

  document.getElementById('limits-close')?.addEventListener('click', () => {
    closeDialog();
  });

  dlg?.addEventListener('click', (e) => {
    if (e.target === dlg) {
      closeDialog();
    }
  });

  dlg?.addEventListener('cancel', (e) => {
    e.preventDefault();
    closeDialog();
  });

  document.getElementById('dialog-adv')?.addEventListener('toggle', (e) => {
    dialogAdvancedOpen = (e.currentTarget as HTMLDetailsElement).open;
  });

  document.querySelectorAll<HTMLElement>('[data-dlg-tab]').forEach((el) => {
    el.addEventListener('click', () => {
      const tab = el.dataset.dlgTab as 'agy' | 'codebuddy';
      activeDialog = { kind: 'all', tab };
      dialogFeedback = null;
      dialogAdvancedOpen = false;
      renderApp();
    });
  });

  // Single-ring % calibration
  document.getElementById('ring-calibrate-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (activeDialog?.kind !== 'ring') return;
    const ringKey = activeDialog.ringKey;
    const rawStr = (document.getElementById('ring-pct-input') as HTMLInputElement)?.value;
    const pctVal = Number(rawStr);
    if (rawStr === '' || !Number.isFinite(pctVal) || pctVal < 0 || pctVal > 100) {
      dialogFeedback = { type: 'err', text: 'Please enter a number between 0 and 100.' };
      renderApp();
      return;
    }
    const rounded = Math.round(pctVal * 10) / 10;
    const ok = await callToolChecked('record_quota_sample', { ringKey, nativeRemainingPct: rounded });
    if (!ok) {
      renderApp();
      return;
    }
    dialogFeedback = {
      type: 'ok',
      text: `Calibrated ${currentOverview?.quotaRings[ringKey]?.label || ringKey} to ${rounded}%`,
    };
    await fetchOverview();
  });

  // Single-ring custom $ limit
  document.getElementById('ring-limit-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (activeDialog?.kind !== 'ring') return;
    const ringKey = activeDialog.ringKey;
    const val = Number((document.getElementById('ring-limit-input') as HTMLInputElement)?.value);
    if (!Number.isFinite(val) || val < 1) {
      dialogFeedback = { type: 'err', text: 'Limit must be at least $1.' };
      renderApp();
      return;
    }
    const ok = await callToolChecked('save_estimated_limits', { [ringKey]: val });
    if (!ok) {
      renderApp();
      return;
    }
    dialogFeedback = { type: 'ok', text: `Saved custom limit $${val.toFixed(2)}.` };
    await fetchOverview();
  });

  // Delete single checkpoint chip
  document.querySelectorAll<HTMLElement>('[data-del-sample-id]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const ringKey = btn.dataset.delSampleRing as RingKey;
      const sampleId = btn.dataset.delSampleId;
      if (!ringKey || !sampleId) return;
      const ok = await callToolChecked('clear_quota_samples', { ringKey, sampleId });
      if (!ok) {
        renderApp();
        return;
      }
      dialogFeedback = { type: 'ok', text: 'Deleted checkpoint.' };
      await fetchOverview();
    });
  });

  // Clear history for one ring
  document.querySelectorAll<HTMLElement>('[data-clear-ring]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const ringKey = btn.dataset.clearRing as RingKey;
      if (!ringKey) return;
      const ok = await callToolChecked('clear_quota_samples', { ringKey });
      if (!ok) {
        renderApp();
        return;
      }
      dialogFeedback = { type: 'ok', text: 'Cleared checkpoints for this quota.' };
      await fetchOverview();
    });
  });

  // Reset single ring to Auto
  document.getElementById('btn-reset-ring')?.addEventListener('click', async (e) => {
    const ringKey = (e.currentTarget as HTMLElement).dataset.resetRing as RingKey;
    if (!ringKey) return;
    const ok = await callToolChecked('reset_estimated_limits', { ringKey, includeSamples: true });
    if (!ok) {
      renderApp();
      return;
    }
    dialogFeedback = { type: 'ok', text: 'Reset this quota to auto baseline.' };
    await fetchOverview();
  });

  // Full dialog inline % calibration per ring
  document.querySelectorAll<HTMLFormElement>('.inline-cal-form').forEach((form) => {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const ringKey = form.dataset.calRing as RingKey;
      const inp = form.querySelector('input') as HTMLInputElement | null;
      const rawStr = inp?.value ?? '';
      const pctVal = Number(rawStr);
      if (!ringKey || rawStr === '' || !Number.isFinite(pctVal) || pctVal < 0 || pctVal > 100) {
        dialogFeedback = { type: 'err', text: 'Please enter a number between 0 and 100.' };
        renderApp();
        return;
      }
      const rounded = Math.round(pctVal * 10) / 10;
      const ok = await callToolChecked('record_quota_sample', { ringKey, nativeRemainingPct: rounded });
      if (!ok) {
        renderApp();
        return;
      }
      dialogFeedback = {
        type: 'ok',
        text: `Calibrated ${currentOverview?.quotaRings[ringKey]?.label || ringKey} to ${rounded}%`,
      };
      await fetchOverview();
    });
  });

  // Full dialog save all custom $ limits
  document.getElementById('limits-all-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload: Record<string, number> = {};
    for (const key of RING_ORDER) {
      const val = Number((document.getElementById(`lim-${key}`) as HTMLInputElement)?.value);
      if (!Number.isFinite(val) || val < 1) {
        dialogFeedback = { type: 'err', text: 'All limits must be at least $1.' };
        renderApp();
        return;
      }
      payload[key] = val;
    }
    const ok = await callToolChecked('save_estimated_limits', payload);
    if (!ok) {
      renderApp();
      return;
    }
    dialogFeedback = { type: 'ok', text: 'Saved custom limits.' };
    await fetchOverview();
  });

  // Full dialog reset all
  document.getElementById('limits-reset')?.addEventListener('click', async () => {
    const ok = await callToolChecked('reset_estimated_limits', { ringKey: 'all', includeSamples: true });
    if (!ok) {
      renderApp();
      return;
    }
    dialogFeedback = { type: 'ok', text: 'Reset all quotas to auto baseline.' };
    await fetchOverview();
  });

  // CodeBuddy balance anchor form
  document.getElementById('cb-balance-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const remStr = (document.getElementById('cb-rem-input') as HTMLInputElement)?.value;
    const remVal = Number(remStr);
    if (remStr === '' || !Number.isFinite(remVal) || remVal < 0) {
      dialogFeedback = { type: 'err', text: 'Please enter a valid credit balance (>= 0).' };
      renderApp();
      return;
    }
    const ok = await callToolChecked('save_buddy_credits', {
      remainingCredits: remVal,
      monthlyCap: null,
      refreshDay: null,
      autoResetOnRefresh: currentOverview?.buddyCredits?.autoResetOnRefresh !== false,
    });
    if (!ok) {
      renderApp();
      return;
    }
    dialogFeedback = { type: 'ok', text: `Anchored CodeBuddy balance at ${remVal.toFixed(2)} cr.` };
    await fetchOverview();
  });

  // CodeBuddy cycle settings form (never re-anchors balance)
  document.getElementById('cb-cycle-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const capVal = Number((document.getElementById('cb-cap-input') as HTMLInputElement)?.value);
    const dayVal = Number((document.getElementById('cb-day-input') as HTMLInputElement)?.value);
    const autoResetOnRefresh = Boolean((document.getElementById('cb-auto-input') as HTMLInputElement)?.checked);
    if (!Number.isFinite(capVal) || capVal < 1) {
      dialogFeedback = { type: 'err', text: 'Monthly cap must be at least 1.' };
      renderApp();
      return;
    }
    if (!Number.isFinite(dayVal) || dayVal < 1 || dayVal > 28) {
      dialogFeedback = { type: 'err', text: 'Refresh day must be between 1 and 28.' };
      renderApp();
      return;
    }
    const ok = await callToolChecked('save_buddy_credits', {
      remainingCredits: null,
      monthlyCap: capVal,
      refreshDay: Math.round(dayVal),
      autoResetOnRefresh,
    });
    if (!ok) {
      renderApp();
      return;
    }
    dialogFeedback = { type: 'ok', text: 'Saved cycle settings.' };
    await fetchOverview();
  });

  // CodeBuddy clear manual anchor
  document.getElementById('btn-cb-clear-anchor')?.addEventListener('click', async () => {
    const ok = await callToolChecked('save_buddy_credits', { clearAnchor: true });
    if (!ok) {
      renderApp();
      return;
    }
    dialogFeedback = { type: 'ok', text: 'Cleared manual anchor.' };
    await fetchOverview();
  });

  document.querySelectorAll<HTMLElement>('[data-source]').forEach((el) => {
    el.addEventListener('click', () => {
      filters.source = el.dataset.source || 'all';
      filters.projectId = '';
      filters.workspace = '';
      void fetchOverview();
    });
  });

  document.querySelectorAll<HTMLElement>('[data-pool-toggle]').forEach((el) => {
    el.addEventListener('click', () => {
      const k = el.dataset.poolToggle;
      if (!k) return;
      if (expandedModelPools.has(k)) expandedModelPools.delete(k);
      else expandedModelPools.add(k);
      renderApp();
    });
  });

  document.getElementById('btn-toggle-all-pools')?.addEventListener('click', () => {
    if (expandedModelPools.size > 0) {
      expandedModelPools.clear();
    } else {
      expandedModelPools = new Set(['gemini', 'claude_gpt', 'codebuddy']);
    }
    renderApp();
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
  const plot = document.getElementById('chart-plot');
  let pinnedBarIdx: number | null = null;

  const hideBarTooltip = () => {
    pinnedBarIdx = null;
    plot?.classList.remove('hovering');
    document.querySelectorAll('.bar-col.active').forEach((n) => n.classList.remove('active'));
    tt?.classList.remove('visible');
  };

  const showBarTooltip = (col: SVGGElement, clientX: number) => {
    if (!tt || !wrap || !currentOverview) return;
    plot?.classList.add('hovering');
    document.querySelectorAll('.bar-col.active').forEach((n) => n.classList.remove('active'));
    col.classList.add('active');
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
    tt.classList.add('visible');
    const rect = wrap.getBoundingClientRect();
    const ttW = tt.offsetWidth || 185;
    const left = Math.min(Math.max(8, rect.width - ttW - 8), Math.max(8, clientX - rect.left + 12));
    tt.style.left = `${left}px`;
    tt.style.top = '8px';
  };

  document.querySelectorAll<SVGGElement>('.bar-col').forEach((col) => {
    col.addEventListener('mousemove', (e) => {
      if (pinnedBarIdx !== null) return;
      showBarTooltip(col, e.clientX);
    });
    col.addEventListener('mouseleave', () => {
      if (pinnedBarIdx !== null) return;
      hideBarTooltip();
    });
    col.addEventListener('click', (e) => {
      e.stopPropagation();
      const idx = Number(col.dataset.bucketIdx);
      if (pinnedBarIdx === idx) {
        hideBarTooltip();
        return;
      }
      pinnedBarIdx = idx;
      const colRect = col.getBoundingClientRect();
      const clientX = (e as MouseEvent).clientX || colRect.left + colRect.width / 2;
      showBarTooltip(col, clientX);
    });
  });

  document.addEventListener('click', (e) => {
    if (pinnedBarIdx !== null && !(e.target as Element)?.closest('.bar-col')) {
      hideBarTooltip();
    }
  });

  document.getElementById('btn-toggle-projects')?.addEventListener('click', () => {
    showAllProjects = !showAllProjects;
    renderApp();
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
