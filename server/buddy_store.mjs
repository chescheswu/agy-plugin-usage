import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function collapseHome(p) {
  if (!p) return 'No Workspace';
  const home = homedir();
  if (p === home) return '~';
  if (p.startsWith(home + '/')) return '~/' + p.slice(home.length + 1);
  return p;
}

function decodeUuidV7Ms(id, fallbackMs) {
  if (typeof id === 'string' && /^[0-9a-f]{12}/i.test(id)) {
    const ms = parseInt(id.slice(0, 12), 16);
    if (Number.isFinite(ms) && ms >= 1_577_836_800_000 && ms <= 2_051_222_400_000) {
      return ms;
    }
  }
  return fallbackMs;
}

function extractTextSnippet(msg) {
  if (!msg) return '';
  if (typeof msg.content === 'string') return msg.content.trim().slice(0, 80);
  if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if (part && typeof part.text === 'string' && part.text.trim()) {
        return part.text.trim().slice(0, 80);
      }
    }
  }
  return '';
}

export class BuddyStore {
  #codebuddyDir;
  #workbuddyDir;
  #cbCache = new Map(); // filePath -> { mtimeMs, size, calls, convMeta }
  #wbCache = null; // { key, calls, convMeta }

  constructor({ codebuddyDir, workbuddyDir } = {}) {
    this.#codebuddyDir = codebuddyDir || process.env.CODEBUDDY_DIR || join(homedir(), '.codebuddy');
    this.#workbuddyDir = workbuddyDir || process.env.WORKBUDDY_DIR || join(homedir(), '.workbuddy');
  }

  #parseCodeBuddyFile(filePath) {
    const calls = [];
    let sessionId = basename(filePath, '.jsonl');
    let cwd = '';
    let title = '';

    let text;
    try {
      text = readFileSync(filePath, 'utf-8');
    } catch {
      return null;
    }

    const lines = text.split('\n');
    for (const line of lines) {
      if (!line) continue;
      if (!line.includes('rawUsage') && title && cwd) continue;

      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }

      if (!cwd && obj.cwd) cwd = String(obj.cwd);
      if (obj.sessionId) sessionId = String(obj.sessionId);
      if (!title && (obj.type === 'user' || obj.message?.role === 'user')) {
        const snip = extractTextSnippet(obj.message || obj);
        if (snip) title = snip.replace(/\s+/g, ' ');
      }

      const pd = obj.providerData;
      const ru = pd?.rawUsage;
      if (!ru || typeof ru !== 'object') continue;

      const ts = Number(obj.timestamp) || 0;
      const cached = Number(
        ru.prompt_cache_hit_tokens ??
          ru.cache_read_input_tokens ??
          ru.prompt_tokens_details?.cached_tokens ??
          0
      );
      const promptTokens = Number(ru.prompt_tokens || 0);
      const uncached =
        ru.prompt_cache_miss_tokens !== undefined
          ? Number(ru.prompt_cache_miss_tokens) || 0
          : Math.max(0, promptTokens - cached);
      const output = Number(ru.completion_tokens || 0);
      const thinking = Number(
        ru.completion_thinking_tokens ?? ru.completion_tokens_details?.reasoning_tokens ?? 0
      );
      const response = Math.max(0, output - thinking);
      const latencyMs = Number(ru.model_calls?.[0]?.duration_ms || 0);
      const credits = Number(ru.credit) || 0;
      const model = String(pd.model || pd.requestModelName || 'codebuddy');
      const requestId = String(pd.conversationRequestId || obj.id || `${sessionId}:${calls.length}`);

      const ws = collapseHome(cwd);
      const projName = cwd ? basename(cwd) || 'CodeBuddy' : 'CodeBuddy';
      const convId = `cb:${sessionId}`;

      calls.push({
        source: 'codebuddy',
        pool: 'codebuddy',
        requestId,
        conversationId: convId,
        rootConversationId: convId,
        idx: calls.length,
        turnId: requestId,
        timestampMs: ts,
        model,
        uncached,
        cached,
        output,
        thinking,
        response,
        latencyMs,
        credits,
        costUsd: 0,
        cacheSavedUsd: 0,
        workspace: ws,
        projectId: `cb:${ws}`,
        projectName: projName,
        title: title || `CodeBuddy ${sessionId.slice(0, 8)}`,
      });
    }

    const ws = collapseHome(cwd);
    const convId = `cb:${sessionId}`;
    return {
      calls,
      convMeta: {
        conversationId: convId,
        title: title || `CodeBuddy ${sessionId.slice(0, 8)}`,
        workspace: ws,
        projectId: `cb:${ws}`,
        projectName: cwd ? basename(cwd) || 'CodeBuddy' : 'CodeBuddy',
      },
    };
  }

  #readCodeBuddy() {
    const projectsDir = join(this.#codebuddyDir, 'projects');
    const allCalls = [];
    const seenFiles = new Set();

    if (!existsSync(projectsDir)) return allCalls;

    let projDirs = [];
    try {
      projDirs = readdirSync(projectsDir, { withFileTypes: true }).filter((d) => d.isDirectory());
    } catch {
      return allCalls;
    }

    for (const dir of projDirs) {
      const fullDir = join(projectsDir, dir.name);
      let files = [];
      try {
        files = readdirSync(fullDir).filter((f) => f.endsWith('.jsonl'));
      } catch {
        continue;
      }
      for (const f of files) {
        const filePath = join(fullDir, f);
        seenFiles.add(filePath);
        let st;
        try {
          st = statSync(filePath);
        } catch {
          continue;
        }
        const cached = this.#cbCache.get(filePath);
        let parsed;
        if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
          parsed = cached;
        } else {
          const res = this.#parseCodeBuddyFile(filePath);
          if (res) {
            parsed = { mtimeMs: st.mtimeMs, size: st.size, ...res };
            this.#cbCache.set(filePath, parsed);
          } else if (cached) {
            parsed = cached;
          } else {
            continue;
          }
        }
        for (const c of parsed.calls) allCalls.push(c);
      }
    }

    for (const k of this.#cbCache.keys()) {
      if (!seenFiles.has(k)) this.#cbCache.delete(k);
    }
    return allCalls;
  }

  #readWorkBuddy() {
    const dbPath = join(this.#workbuddyDir, 'workbuddy.db');
    if (!existsSync(dbPath)) return [];

    let key = '';
    try {
      const st = statSync(dbPath);
      key = `${st.mtimeMs}:${st.size}`;
      const walPath = `${dbPath}-wal`;
      if (existsSync(walPath)) {
        const wst = statSync(walPath);
        key += `|${wst.mtimeMs}:${wst.size}`;
      }
    } catch {
      return [];
    }

    if (this.#wbCache && this.#wbCache.key === key) {
      return this.#wbCache.calls;
    }

    const calls = [];
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const rows = db
        .prepare(
          `SELECT u.session_id, u.updated_at, u.credit_json, s.title, s.custom_title, s.cwd, s.model
           FROM session_usage u
           LEFT JOIN sessions s ON u.session_id = s.id`
        )
        .all();

      for (const r of rows) {
        if (!r.credit_json) continue;
        let creditMap;
        try {
          creditMap = JSON.parse(r.credit_json);
        } catch {
          continue;
        }
        if (!creditMap || typeof creditMap !== 'object') continue;

        const fallbackMs = Number(r.updated_at) || 0;
        const cwd = r.cwd ? String(r.cwd) : '';
        const ws = collapseHome(cwd);
        const projName = cwd ? basename(cwd) || 'CodeBuddy' : 'CodeBuddy';
        const title = String(r.custom_title || r.title || String(r.session_id).slice(0, 8));
        const model = String(r.model || 'codebuddy');
        const convId = `wb:${r.session_id}`;

        let idx = 0;
        for (const [reqId, rawCr] of Object.entries(creditMap)) {
          const credits = Number(rawCr) || 0;
          if (credits <= 0) continue;
          const ts = decodeUuidV7Ms(reqId, fallbackMs);
          calls.push({
            source: 'codebuddy',
            pool: 'codebuddy',
            requestId: reqId,
            conversationId: convId,
            rootConversationId: convId,
            idx: idx++,
            turnId: reqId,
            timestampMs: ts,
            model,
            uncached: 0,
            cached: 0,
            output: 0,
            thinking: 0,
            response: 0,
            latencyMs: 0,
            credits,
            costUsd: 0,
            cacheSavedUsd: 0,
            workspace: ws,
            projectId: `cb:${ws}`,
            projectName: projName,
            title,
          });
        }
      }
      this.#wbCache = { key, calls };
    } catch {
      return this.#wbCache ? this.#wbCache.calls : [];
    } finally {
      try {
        db?.close();
      } catch {}
    }

    return calls;
  }

  refresh() {
    const cbCalls = this.#readCodeBuddy();
    const wbCalls = this.#readWorkBuddy();

    // Deduplicate by requestId across CodeBuddy & WorkBuddy
    const seen = new Set();
    const merged = [];
    for (const c of cbCalls) {
      if (c.requestId && seen.has(c.requestId)) continue;
      if (c.requestId) seen.add(c.requestId);
      merged.push(c);
    }
    for (const c of wbCalls) {
      if (c.requestId && seen.has(c.requestId)) continue;
      if (c.requestId) seen.add(c.requestId);
      merged.push(c);
    }
    return merged;
  }
}
