import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BuddyStore } from './buddy_store.mjs';
import { estimateCallCost } from './pricing.mjs';
import {
  classifyPool,
  parseGenMetadata,
  parseStepMetadata,
  resolveModelName,
} from './protobuf.mjs';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BUDDY_ID_RE = /^(?:cb|wb):[A-Za-z0-9_.-]{4,128}$/;
const QUOTA_ERR_RE = /RESOURCE_EXHAUSTED|quota|\b429\b|exhausted your capacity|rate.?limit/i;
const TEXT_DECODER = new TextDecoder('utf-8', { fatal: false });

function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function formatWorkspaceLabel(workspaceUrisJson) {
  if (!workspaceUrisJson) return 'No Workspace';
  let uris = [];
  try {
    const parsed = JSON.parse(workspaceUrisJson);
    if (Array.isArray(parsed)) uris = parsed;
  } catch {
    return 'No Workspace';
  }
  if (uris.length === 0) return 'No Workspace';
  const home = homedir();
  const labels = uris
    .map((u) => {
      const raw = String(u).replace(/^file:\/\//, '');
      const p = safeDecode(raw);
      if (p === home) return '~';
      if (p.startsWith(home + '/')) return '~/' + p.slice(home.length + 1);
      return p;
    })
    .filter(Boolean);
  return labels.join(', ') || 'No Workspace';
}

function localDateKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function localHourKey(ms) {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  const h = String(d.getHours()).padStart(2, '0');
  return `${y}-${m}-${day} ${h}:00`;
}

function localStartOfTodayMs(nowMs) {
  const d = new Date(nowMs);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function round2(v) {
  return Math.round((Number(v) || 0) * 100) / 100;
}

function roundUsd(v) {
  return Math.round((Number(v) || 0) * 10000) / 10000;
}

export class UsageStore {
  #agyDir;
  #configDir;
  #buddyStore;
  #dbCache = new Map();
  #summaries = new Map();
  #projectNames = new Map();
  #agyCalls = [];
  #buddyCalls = [];
  #allCalls = [];
  #quotaHitTimestampsMs = [];
  #lastRefreshMs = 0;

  constructor({ agyDir, configDir, codebuddyDir, workbuddyDir } = {}) {
    this.#agyDir = agyDir || process.env.AGY_DATA_DIR || join(homedir(), '.gemini', 'antigravity');
    this.#configDir = configDir || process.env.AGY_CONFIG_DIR || join(homedir(), '.gemini', 'config');
    this.#buddyStore = new BuddyStore({ codebuddyDir, workbuddyDir });
  }

  get agyDir() {
    return this.#agyDir;
  }

  #readProjectNames() {
    const projectsDir = join(this.#configDir, 'projects');
    const map = new Map([
      ['default-cli-project', 'CLI Project'],
      ['outside-of-project', 'Outside of Project'],
    ]);
    if (!existsSync(projectsDir)) return map;
    try {
      const files = readdirSync(projectsDir).filter((f) => f.endsWith('.json'));
      for (const f of files) {
        try {
          const data = JSON.parse(readFileSync(join(projectsDir, f), 'utf-8'));
          const id = data?.id || basename(f, '.json');
          if (data?.name) map.set(id, data.name);
        } catch {
          // ignore malformed project json
        }
      }
    } catch {
      // ignore directory read errors
    }
    return map;
  }

  #readSummaries() {
    const sumPath = join(this.#agyDir, 'conversation_summaries.db');
    if (!existsSync(sumPath)) return new Map();
    const map = new Map();
    let db;
    try {
      db = new DatabaseSync(sumPath, { readOnly: true });
      const rows = db
        .prepare(
          `SELECT conversation_id, title, workspace_uris, project_id, parent_conversation_id, step_count, last_modified_time
           FROM conversation_summaries`
        )
        .all();
      for (const r of rows) {
        const lastModMs = r.last_modified_time ? Date.parse(r.last_modified_time) : 0;
        map.set(r.conversation_id, {
          conversationId: r.conversation_id,
          title: r.title || '(Untitled)',
          workspace: formatWorkspaceLabel(r.workspace_uris),
          projectId: r.project_id || 'outside-of-project',
          parentConversationId: r.parent_conversation_id || '',
          stepCount: Number(r.step_count) || 0,
          lastModifiedMs: Number.isFinite(lastModMs) ? lastModMs : 0,
        });
      }
    } catch {
      // Ignore transient lock on summaries DB
    } finally {
      try {
        db?.close();
      } catch {}
    }
    return map;
  }

  #parseConversationDb(dbPath, convId, fallbackTsMs) {
    let db;
    const enumNames = new Map();
    const calls = [];
    const quotaHits = [];
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });

      const turnTimestamps = new Map();
      try {
        const stepRows = db
          .prepare('SELECT metadata, error_details FROM steps WHERE metadata IS NOT NULL')
          .all();
        for (const r of stepRows) {
          const { turnId, timestampMs } = parseStepMetadata(r.metadata);
          if (turnId && timestampMs > 0) {
            let arr = turnTimestamps.get(turnId);
            if (!arr) {
              arr = [];
              turnTimestamps.set(turnId, arr);
            }
            arr.push(timestampMs);
          }
          if (r.error_details && timestampMs > 0) {
            const errTxt = TEXT_DECODER.decode(r.error_details);
            if (QUOTA_ERR_RE.test(errTxt)) {
              quotaHits.push(timestampMs);
            }
          }
        }
        for (const arr of turnTimestamps.values()) {
          arr.sort((a, b) => a - b);
        }
      } catch {
        // steps table may be absent
      }

      const turnCallCursor = new Map();
      let lastKnownTs = fallbackTsMs;

      const genRows = db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx ASC').all();
      for (const r of genRows) {
        if (!r.data) continue;
        const g = parseGenMetadata(r.data);
        if (g.modelEnum !== null && g.modelNameF3) {
          enumNames.set(g.modelEnum, g.modelNameF3);
        }

        let ts = 0;
        if (g.turnId && turnTimestamps.has(g.turnId)) {
          const arr = turnTimestamps.get(g.turnId);
          const cursor = turnCallCursor.get(g.turnId) || 0;
          ts = arr[Math.min(cursor, arr.length - 1)];
          turnCallCursor.set(g.turnId, cursor + 1);
        }
        if (ts > 0) {
          lastKnownTs = ts;
        } else {
          ts = lastKnownTs;
        }

        calls.push({
          source: 'antigravity',
          conversationId: convId,
          idx: Number(r.idx),
          turnId: g.turnId,
          timestampMs: ts,
          modelEnum: g.modelEnum,
          modelNameF3: g.modelNameF3,
          modelNameF19: g.modelNameF19,
          uncached: g.uncached,
          cached: g.cached,
          output: g.output,
          thinking: g.thinking,
          response: g.response,
          latencyMs: g.latencyMs,
          credits: 0,
        });
      }
    } catch {
      return null;
    } finally {
      try {
        db?.close();
      } catch {}
    }
    return { calls, enumNames, quotaHits };
  }

  refresh() {
    const convDir = join(this.#agyDir, 'conversations');
    const summaries = this.#readSummaries();
    this.#summaries = summaries;
    this.#projectNames = this.#readProjectNames();

    const dynamicEnumMap = new Map();
    const agyCalls = [];
    const quotaHitTimestampsMs = [];
    const seenPaths = new Set();

    if (existsSync(convDir)) {
      const files = readdirSync(convDir).filter((f) => f.endsWith('.db'));
      for (const file of files) {
        const dbPath = join(convDir, file);
        seenPaths.add(dbPath);
        const convId = basename(file, '.db');
        let st;
        try {
          st = statSync(dbPath);
        } catch {
          continue;
        }

        const cached = this.#dbCache.get(dbPath);
        let parsed;
        if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
          parsed = cached;
        } else {
          const sum = summaries.get(convId);
          const fallbackTsMs = sum?.lastModifiedMs || st.mtimeMs;
          const res = this.#parseConversationDb(dbPath, convId, fallbackTsMs);
          if (res) {
            parsed = { mtimeMs: st.mtimeMs, size: st.size, ...res };
            this.#dbCache.set(dbPath, parsed);
          } else if (cached) {
            parsed = cached;
          } else {
            continue;
          }
        }

        for (const [k, v] of parsed.enumNames.entries()) {
          dynamicEnumMap.set(k, v);
        }
        for (const c of parsed.calls) {
          agyCalls.push(c);
        }
        if (parsed.quotaHits) {
          for (const ts of parsed.quotaHits) quotaHitTimestampsMs.push(ts);
        }
      }
    }

    for (const cachedPath of this.#dbCache.keys()) {
      if (!seenPaths.has(cachedPath)) {
        this.#dbCache.delete(cachedPath);
      }
    }

    const rootParentMap = new Map();
    const resolveRootParent = (cid) => {
      if (rootParentMap.has(cid)) return rootParentMap.get(cid);
      let curr = cid;
      const visited = new Set([cid]);
      while (true) {
        const s = summaries.get(curr);
        const pid = s?.parentConversationId;
        if (!pid || visited.has(pid)) break;
        visited.add(pid);
        curr = pid;
      }
      rootParentMap.set(cid, curr);
      return curr;
    };

    for (const c of agyCalls) {
      c.model = resolveModelName(c.modelNameF3, c.modelNameF19, c.modelEnum, dynamicEnumMap);
      c.pool = classifyPool(c.model, c.modelEnum);
      c.rootConversationId = resolveRootParent(c.conversationId);
      const { costUsd, cacheSavedUsd } = estimateCallCost(c);
      c.costUsd = costUsd;
      c.cacheSavedUsd = cacheSavedUsd;
    }

    const buddyCalls = this.#buddyStore.refresh();

    this.#agyCalls = agyCalls;
    this.#buddyCalls = buddyCalls;
    this.#allCalls = agyCalls.concat(buddyCalls);
    this.#quotaHitTimestampsMs = quotaHitTimestampsMs;
    this.#lastRefreshMs = Date.now();
    return this.#allCalls;
  }

  getAllCalls() {
    if (this.#lastRefreshMs === 0) {
      this.refresh();
    }
    return this.#allCalls;
  }

  getBuddyCalls() {
    if (this.#lastRefreshMs === 0) {
      this.refresh();
    }
    return this.#buddyCalls;
  }

  #getRangeStartMs(range, nowMs) {
    switch (range) {
      case '5h':
        return nowMs - 5 * 3600 * 1000;
      case 'today':
        return localStartOfTodayMs(nowMs);
      case '7d':
        return nowMs - 7 * 86400 * 1000;
      case '30d':
        return nowMs - 30 * 86400 * 1000;
      case 'all':
      default:
        return 0;
    }
  }

  #resolveMeta(c) {
    if (c.source === 'codebuddy') {
      return {
        source: 'codebuddy',
        projectId: c.projectId,
        projectName: c.projectName,
        workspace: c.workspace,
        title: c.title,
      };
    }
    const rootId = c.rootConversationId;
    const rootSum = this.#summaries.get(rootId) || this.#summaries.get(c.conversationId);
    const projectId = rootSum?.projectId || 'outside-of-project';
    const workspace = rootSum?.workspace || 'No Workspace';
    let name = this.#projectNames.get(projectId);
    if (!name) {
      name = workspace !== 'No Workspace' ? workspace : projectId;
    }
    return {
      source: 'antigravity',
      projectId,
      projectName: name,
      workspace,
      title: rootSum?.title || rootId.slice(0, 8),
    };
  }

  getOverview(
    {
      range = '7d',
      source = 'all',
      workspace = '',
      pool = 'all',
      projectId = '',
      search = '',
      sortBy = 'tokens',
    } = {},
    quotaEstimator
  ) {
    const nowMs = Date.now();
    const allCalls = this.refresh();
    const startMs = this.#getRangeStartMs(range, nowMs);
    const searchLower = (search || '').trim().toLowerCase();

    const workspaceSet = new Set();
    for (const c of allCalls) {
      if (source !== 'all' && c.source !== source) continue;
      const { workspace: ws } = this.#resolveMeta(c);
      if (ws) workspaceSet.add(ws);
    }
    const workspaces = Array.from(workspaceSet).sort();

    const filteredCalls = [];
    for (const c of allCalls) {
      if (source !== 'all' && c.source !== source) continue;
      if (startMs > 0 && c.timestampMs < startMs) continue;
      if (pool !== 'all' && c.pool !== pool) continue;
      const { workspace: ws } = this.#resolveMeta(c);
      if (workspace && ws !== workspace) continue;
      filteredCalls.push(c);
    }

    let totalUncached = 0;
    let totalCached = 0;
    let totalOutput = 0;
    let totalThinking = 0;
    let totalResponse = 0;
    let totalLatencyMs = 0;
    let latencyCount = 0;
    let geminiTokens = 0;
    let claudeGptTokens = 0;
    let buddyTokens = 0;
    let totalCostUsd = 0;
    let totalCacheSavedUsd = 0;
    let geminiCostUsd = 0;
    let claudeGptCostUsd = 0;
    let totalCredits = 0;
    const activeConvs = new Set();

    const useHourly = range === '5h' || range === 'today';
    const bucketMap = new Map();
    const modelMap = new Map();
    const projectMap = new Map();
    const convMap = new Map();

    for (const c of filteredCalls) {
      const total = c.uncached + c.cached + c.output;
      const cr = Number(c.credits) || 0;
      const meta = this.#resolveMeta(c);

      totalUncached += c.uncached;
      totalCached += c.cached;
      totalOutput += c.output;
      totalThinking += c.thinking;
      totalResponse += c.response;
      totalCostUsd += c.costUsd;
      totalCacheSavedUsd += c.cacheSavedUsd;
      totalCredits += cr;

      if (c.latencyMs > 0) {
        totalLatencyMs += c.latencyMs;
        latencyCount++;
      }
      if (c.pool === 'gemini') {
        geminiTokens += total;
        geminiCostUsd += c.costUsd;
      } else if (c.pool === 'claude_gpt') {
        claudeGptTokens += total;
        claudeGptCostUsd += c.costUsd;
      } else if (c.pool === 'codebuddy') {
        buddyTokens += total;
      }
      activeConvs.add(c.rootConversationId);

      // Bucket
      const bKey = useHourly ? localHourKey(c.timestampMs) : localDateKey(c.timestampMs);
      let b = bucketMap.get(bKey);
      if (!b) {
        b = {
          key: bKey,
          label: useHourly ? bKey.slice(11) : bKey.slice(5),
          uncached: 0,
          cached: 0,
          thinking: 0,
          response: 0,
          calls: 0,
          costUsd: 0,
          credits: 0,
        };
        bucketMap.set(bKey, b);
      }
      b.uncached += c.uncached;
      b.cached += c.cached;
      b.thinking += c.thinking;
      b.response += c.response;
      b.calls += 1;
      b.costUsd += c.costUsd;
      b.credits += cr;

      // Model
      const mKey = `${c.pool}::${c.source}::${c.model}`;
      let m = modelMap.get(mKey);
      if (!m) {
        m = {
          model: c.model,
          pool: c.pool,
          source: c.source,
          calls: 0,
          uncached: 0,
          cached: 0,
          thinking: 0,
          response: 0,
          output: 0,
          total: 0,
          costUsd: 0,
          credits: 0,
        };
        modelMap.set(mKey, m);
      }
      m.calls += 1;
      m.uncached += c.uncached;
      m.cached += c.cached;
      m.thinking += c.thinking;
      m.response += c.response;
      m.output += c.output;
      m.total += total;
      m.costUsd += c.costUsd;
      m.credits += cr;

      // By Project
      let proj = projectMap.get(meta.projectId);
      if (!proj) {
        proj = {
          projectId: meta.projectId,
          name: meta.projectName,
          source: meta.source,
          workspace: meta.workspace,
          rootConvIds: new Set(),
          subagentIds: new Set(),
          calls: 0,
          uncached: 0,
          cached: 0,
          thinking: 0,
          response: 0,
          output: 0,
          total: 0,
          costUsd: 0,
          credits: 0,
          geminiTokens: 0,
          claudeGptTokens: 0,
          buddyTokens: 0,
          lastActiveMs: c.timestampMs,
        };
        projectMap.set(meta.projectId, proj);
      }
      proj.rootConvIds.add(c.rootConversationId);
      if (c.conversationId !== c.rootConversationId) {
        proj.subagentIds.add(c.conversationId);
      }
      proj.calls += 1;
      proj.uncached += c.uncached;
      proj.cached += c.cached;
      proj.thinking += c.thinking;
      proj.response += c.response;
      proj.output += c.output;
      proj.total += total;
      proj.costUsd += c.costUsd;
      proj.credits += cr;
      if (c.pool === 'gemini') proj.geminiTokens += total;
      else if (c.pool === 'claude_gpt') proj.claudeGptTokens += total;
      else if (c.pool === 'codebuddy') proj.buddyTokens += total;
      if (c.timestampMs > proj.lastActiveMs) proj.lastActiveMs = c.timestampMs;

      if (projectId && meta.projectId !== projectId) continue;

      const rootId = c.rootConversationId;
      let conv = convMap.get(rootId);
      if (!conv) {
        conv = {
          conversationId: rootId,
          title: meta.title,
          source: meta.source,
          projectId: meta.projectId,
          projectName: meta.projectName,
          workspace: meta.workspace,
          lastActiveMs: c.timestampMs,
          calls: 0,
          uncached: 0,
          cached: 0,
          thinking: 0,
          response: 0,
          output: 0,
          total: 0,
          costUsd: 0,
          credits: 0,
          subagentIds: new Set(),
          subagentTokens: 0,
          pools: new Set(),
        };
        convMap.set(rootId, conv);
      }
      conv.calls += 1;
      conv.uncached += c.uncached;
      conv.cached += c.cached;
      conv.thinking += c.thinking;
      conv.response += c.response;
      conv.output += c.output;
      conv.total += total;
      conv.costUsd += c.costUsd;
      conv.credits += cr;
      conv.pools.add(c.pool);
      if (c.timestampMs > conv.lastActiveMs) conv.lastActiveMs = c.timestampMs;
      if (c.conversationId !== rootId) {
        conv.subagentIds.add(c.conversationId);
        conv.subagentTokens += total;
      }
    }

    const totalInput = totalUncached + totalCached;
    const totalTokens = totalInput + totalOutput;
    const cacheHitPct = totalInput > 0 ? Math.round((totalCached / totalInput) * 1000) / 10 : 0;

    const chart = Array.from(bucketMap.values())
      .map((b) => ({ ...b, costUsd: roundUsd(b.costUsd), credits: round2(b.credits) }))
      .sort((a, b) => a.key.localeCompare(b.key));

    const models = Array.from(modelMap.values())
      .map((m) => {
        const mIn = m.uncached + m.cached;
        return {
          ...m,
          costUsd: roundUsd(m.costUsd),
          credits: round2(m.credits),
          cacheHitPct: mIn > 0 ? Math.round((m.cached / mIn) * 1000) / 10 : 0,
        };
      })
      .sort((a, b) => b.total - a.total || b.credits - a.credits);

    const projects = Array.from(projectMap.values())
      .map((p) => {
        const pIn = p.uncached + p.cached;
        return {
          projectId: p.projectId,
          name: p.name,
          source: p.source,
          workspace: p.workspace,
          conversationsCount: p.rootConvIds.size,
          subagentCount: p.subagentIds.size,
          calls: p.calls,
          uncached: p.uncached,
          cached: p.cached,
          thinking: p.thinking,
          response: p.response,
          output: p.output,
          total: p.total,
          costUsd: roundUsd(p.costUsd),
          credits: round2(p.credits),
          cacheHitPct: pIn > 0 ? Math.round((p.cached / pIn) * 1000) / 10 : 0,
          geminiTokens: p.geminiTokens,
          claudeGptTokens: p.claudeGptTokens,
          buddyTokens: p.buddyTokens,
          lastActiveMs: p.lastActiveMs,
        };
      })
      .sort((a, b) => b.total - a.total || b.credits - a.credits);

    let conversations = Array.from(convMap.values()).map((cv) => ({
      conversationId: cv.conversationId,
      title: cv.title,
      source: cv.source,
      projectId: cv.projectId,
      projectName: cv.projectName,
      workspace: cv.workspace,
      lastActiveMs: cv.lastActiveMs,
      calls: cv.calls,
      uncached: cv.uncached,
      cached: cv.cached,
      thinking: cv.thinking,
      response: cv.response,
      output: cv.output,
      total: cv.total,
      costUsd: roundUsd(cv.costUsd),
      credits: round2(cv.credits),
      subagentCount: cv.subagentIds.size,
      subagentTokens: cv.subagentTokens,
      pools: Array.from(cv.pools),
    }));

    if (searchLower) {
      conversations = conversations.filter(
        (cv) =>
          cv.title.toLowerCase().includes(searchLower) ||
          cv.projectName.toLowerCase().includes(searchLower) ||
          cv.workspace.toLowerCase().includes(searchLower) ||
          cv.conversationId.toLowerCase().includes(searchLower)
      );
    }

    conversations.sort((a, b) => {
      if (sortBy === 'recent') return b.lastActiveMs - a.lastActiveMs;
      if (sortBy === 'output') return b.output - a.output;
      if (sortBy === 'calls') return b.calls - a.calls;
      return b.total - a.total || b.credits - a.credits;
    });

    const quotaRings = quotaEstimator
      ? quotaEstimator.getAllStatuses(this.#agyCalls, nowMs, this.#quotaHitTimestampsMs)
      : null;
    const buddyCredits = quotaEstimator
      ? quotaEstimator.computeBuddyStatus(this.#buddyCalls, nowMs)
      : null;

    return {
      generatedAtMs: nowMs,
      filters: { range, source, workspace, pool, projectId, search, sortBy },
      workspaces,
      quotaRings,
      buddyCredits,
      kpi: {
        totalTokens,
        totalInput,
        totalUncached,
        totalCached,
        cacheHitPct,
        totalOutput,
        totalThinking,
        totalResponse,
        calls: filteredCalls.length,
        avgLatencyMs: latencyCount > 0 ? Math.round(totalLatencyMs / latencyCount) : 0,
        activeConversations: activeConvs.size,
        geminiTokens,
        claudeGptTokens,
        buddyTokens,
        totalCostUsd: roundUsd(totalCostUsd),
        totalCacheSavedUsd: roundUsd(totalCacheSavedUsd),
        geminiCostUsd: roundUsd(geminiCostUsd),
        claudeGptCostUsd: roundUsd(claudeGptCostUsd),
        totalCredits: round2(totalCredits),
      },
      chart: {
        granularity: useHourly ? 'hour' : 'day',
        buckets: chart,
      },
      models,
      projects,
      conversations: conversations.slice(0, 100),
      totalConversationsCount: conversations.length,
    };
  }

  getConversationDetail(conversationId) {
    if (!UUID_RE.test(conversationId || '') && !BUDDY_ID_RE.test(conversationId || '')) {
      throw new Error('Invalid conversationId');
    }
    const allCalls = this.getAllCalls();
    const sum = this.#summaries.get(conversationId);

    const matching = allCalls
      .filter((c) => c.rootConversationId === conversationId || c.conversationId === conversationId)
      .sort((a, b) => a.timestampMs - b.timestampMs || a.idx - b.idx);

    const firstMeta = matching[0] ? this.#resolveMeta(matching[0]) : null;
    const subagentMap = new Map();
    const turns = matching.map((c) => {
      const isSub = c.conversationId !== conversationId;
      const subSum = isSub ? this.#summaries.get(c.conversationId) : null;
      const total = c.uncached + c.cached + c.output;
      const cr = Number(c.credits) || 0;
      if (isSub) {
        let sa = subagentMap.get(c.conversationId);
        if (!sa) {
          sa = {
            conversationId: c.conversationId,
            title: subSum?.title || c.conversationId.slice(0, 8),
            calls: 0,
            uncached: 0,
            cached: 0,
            thinking: 0,
            response: 0,
            output: 0,
            total: 0,
            costUsd: 0,
            credits: 0,
          };
          subagentMap.set(c.conversationId, sa);
        }
        sa.calls += 1;
        sa.uncached += c.uncached;
        sa.cached += c.cached;
        sa.thinking += c.thinking;
        sa.response += c.response;
        sa.output += c.output;
        sa.total += total;
        sa.costUsd += c.costUsd;
        sa.credits += cr;
      }

      return {
        idx: c.idx,
        source: c.source,
        conversationId: c.conversationId,
        isSubagent: isSub,
        subagentTitle: isSub ? subSum?.title || c.conversationId.slice(0, 8) : null,
        timestampMs: c.timestampMs,
        model: c.model,
        pool: c.pool,
        uncached: c.uncached,
        cached: c.cached,
        thinking: c.thinking,
        response: c.response,
        output: c.output,
        total,
        costUsd: roundUsd(c.costUsd),
        credits: round2(cr),
        latencyMs: c.latencyMs,
      };
    });

    return {
      conversationId,
      title: sum?.title || firstMeta?.title || conversationId.slice(0, 8),
      workspace: sum?.workspace || firstMeta?.workspace || 'No Workspace',
      subagents: Array.from(subagentMap.values())
        .map((s) => ({ ...s, costUsd: roundUsd(s.costUsd), credits: round2(s.credits) }))
        .sort((a, b) => b.total - a.total || b.credits - a.credits),
      turns: turns.slice(-250),
      totalTurnsCount: turns.length,
    };
  }
}
