import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { QuotaEstimator, WINDOW_5H_MS, WINDOW_WEEKLY_MS } from './calibration.mjs';
import { estimateCallCost } from './pricing.mjs';
import { UsageStore } from './usage_store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');

function cleanupTempDir(dir) {
  try {
    execFileSync('/usr/bin/trash', [dir]);
  } catch {
    // ignore if trash unavailable
  }
}

function verifyLogo() {
  const svg = readFileSync(join(PLUGIN_ROOT, 'assets', 'logo.svg'), 'utf-8');
  assert.ok(svg.includes('#FFFFFF'), 'Logo must support pure white #FFFFFF in dark mode');
  assert.ok(svg.includes('#1F2937'), 'Logo must support dark slate #1F2937 in light mode');
  assert.ok(svg.includes('prefers-color-scheme: dark'), 'Logo must adapt to light/dark color scheme');
  console.log('[verify:logo] Adaptive light/dark SVG verified');
}

async function verifyDataLayer() {
  const store = new UsageStore();
  const t0 = performance.now();
  const calls = store.refresh();
  const t1 = performance.now();

  assert.ok(calls.length > 0, 'Expected at least 1 LLM call in AGY DBs');

  let mismatches = 0;
  let otherCount = 0;
  let tsPresent = 0;
  for (const c of calls) {
    if (c.thinking + c.response !== c.output) mismatches++;
    if (c.pool === 'other') otherCount++;
    if (c.timestampMs > 0) tsPresent++;
  }
  assert.equal(mismatches, 0, `Expected thinking + response === output, got ${mismatches} mismatches`);
  assert.equal(otherCount, 0, `Expected 0 unclassified 'other' pool calls, got ${otherCount}`);
  assert.ok(tsPresent / calls.length > 0.95, 'Expected >95% timestamp presence');

  const estimator = new QuotaEstimator();
  const ov = store.getOverview({ range: 'all' }, estimator);
  assert.ok(ov.kpi.totalCostUsd > 0, 'Expected positive Est. API Value ($)');
  assert.ok(ov.kpi.totalCacheSavedUsd > 0, 'Expected positive cache savings ($)');
  assert.ok(ov.projects.length > 0, 'Expected By Project breakdown to be populated');
  assert.ok(ov.projects.every((p) => typeof p.name === 'string' && p.name.length > 0), 'Expected non-empty project names');

  for (const k of ['gemini_5h', 'gemini_weekly', 'claude_gpt_5h', 'claude_gpt_weekly']) {
    const r = ov.quotaRings[k];
    assert.ok(r, `Missing ring ${k}`);
    assert.ok(r.remainingPct >= 0 && r.remainingPct <= 100, `Invalid remainingPct for ${k}`);
    assert.ok(r.limitUsd > 0, `Invalid limitUsd for ${k}`);
  }

  const firstProj = ov.projects[0];
  const filteredOv = store.getOverview({ range: 'all', projectId: firstProj.projectId }, estimator);
  assert.ok(
    filteredOv.conversations.every((c) => c.projectId === firstProj.projectId),
    'projectId filter must scope conversations to selected project'
  );

  const t2 = performance.now();
  store.refresh();
  const t3 = performance.now();

  console.log(
    `[verify:data] calls=${calls.length}, projects=${ov.projects.length}, totalUsd=$${ov.kpi.totalCostUsd.toFixed(
      2
    )}, gemini5h=${ov.quotaRings.gemini_5h.remainingPct}%, geminiWk=${ov.quotaRings.gemini_weekly.remainingPct}%, coldScan=${(
      t1 - t0
    ).toFixed(1)}ms, cachedScan=${(t3 - t2).toFixed(1)}ms`
  );
  return calls;
}

function verifyPricingAnd4RingQuota(tmpDir) {
  const { costUsd, cacheSavedUsd } = estimateCallCost({
    model: 'gemini-4-neon-high',
    uncached: 1_000_000,
    cached: 1_000_000,
    output: 100_000,
  });
  assert.equal(Math.round(costUsd * 10000) / 10000, 2.5625);
  assert.equal(Math.round(cacheSavedUsd * 10000) / 10000, 0.9375);

  const est = new QuotaEstimator(tmpDir);
  const now = 1_800_000_000_000;
  const mockCalls = [
    { pool: 'gemini', timestampMs: now - 2 * 3600 * 1000, costUsd: 5.0, uncached: 100, cached: 0, output: 10 },
    { pool: 'gemini', timestampMs: now - 2 * 86400 * 1000, costUsd: 20.0, uncached: 100, cached: 0, output: 10 },
    { pool: 'claude_gpt', timestampMs: now - 1 * 3600 * 1000, costUsd: 2.0, uncached: 100, cached: 0, output: 10 },
  ];

  // Auto-seeded defaults: gemini_5h >= 25, gemini_weekly >= 120
  const st1 = est.getAllStatuses(mockCalls, now);
  assert.equal(st1.gemini_5h.usedUsd, 5);
  assert.equal(st1.gemini_weekly.usedUsd, 25);
  assert.equal(st1.gemini_5h.nextRecoverMs, now - 2 * 3600 * 1000 + WINDOW_5H_MS);
  assert.equal(st1.gemini_weekly.nextRecoverMs, now - 2 * 86400 * 1000 + WINDOW_WEEKLY_MS);

  // Save custom limits (e.g. solving $5 used at 80% remaining -> $25 limit, and weekly $100)
  est.saveLimits({ gemini_5h: 25, gemini_weekly: 100, claude_gpt_5h: 10, claude_gpt_weekly: 50 });
  const estReloaded = new QuotaEstimator(tmpDir);
  const st2 = estReloaded.getAllStatuses(mockCalls, now);
  assert.equal(st2.gemini_5h.isCustomLimit, true);
  assert.equal(st2.gemini_5h.remainingPct, 80);
  assert.equal(st2.gemini_weekly.remainingPct, 75);
  assert.equal(st2.claude_gpt_5h.remainingPct, 80);

  estReloaded.resetLimits();
  const st3 = estReloaded.getAllStatuses(mockCalls, now);
  assert.equal(st3.gemini_5h.isCustomLimit, false);

  console.log('[verify:quota+pricing] 4-ring compute-$ estimator & custom limit persistence passed');
}

async function verifyMcpServer(tmpDir, sampleConvId) {
  const proc = spawn(process.execPath, [join(PLUGIN_ROOT, 'dist', 'server.mjs'), `--data-dir=${tmpDir}`], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stdoutBuf = '';
  const pending = new Map();

  proc.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf-8');
    let nl;
    while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    }
  });

  let stderrBuf = '';
  proc.stderr.on('data', (d) => {
    stderrBuf += d.toString('utf-8');
  });

  let nextId = 1;
  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

  const notify = (method, params = {}) => {
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  };

  try {
    const initRes = await rpc('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'verify-client', version: '1.0.0' },
    });
    assert.ok(initRes.capabilities.tools);
    assert.ok(initRes.capabilities.resources);
    notify('notifications/initialized');

    const toolsRes = await rpc('tools/list');
    assert.equal(toolsRes.tools.length, 5, 'Expected 5 tools');
    const openTool = toolsRes.tools.find((t) => t.name === 'open_token_usage');
    assert.ok(openTool);
    assert.equal(openTool._meta?.ui?.resourceUri, 'ui://token-usage/app.html');
    assert.deepEqual(openTool._meta?.['com.google.antigravity/ui']?.entrypoints, [
      { type: 'global', title: 'Usage' },
    ]);

    for (const appToolName of [
      'get_usage_overview',
      'get_conversation_detail',
      'save_estimated_limits',
      'reset_estimated_limits',
    ]) {
      const t = toolsRes.tools.find((x) => x.name === appToolName);
      assert.ok(t);
      assert.deepEqual(t._meta?.ui?.visibility, ['app']);
    }

    const resRead = await rpc('resources/read', { uri: 'ui://token-usage/app.html' });
    const html = resRead.contents[0].text;
    assert.equal(resRead.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.ok(html.includes('Estimated Usage Limit'));
    assert.ok(html.includes('[data-theme="dark"]') || html.includes('[data-theme=dark]'));
    assert.ok(html.includes('[data-theme="light"]') || html.includes('[data-theme=light]'));
    assert.ok(html.includes('prefers-color-scheme: dark') || html.includes('prefers-color-scheme:dark'));

    const openCall = await rpc('tools/call', { name: 'open_token_usage', arguments: {} });
    const scBytes = Buffer.byteLength(JSON.stringify(openCall.structuredContent), 'utf-8');
    assert.ok(scBytes < 1_048_576, `structuredContent (${scBytes} B) must be < 1 MiB`);
    assert.ok(openCall.structuredContent.quotaRings.gemini_5h);
    assert.ok(openCall.structuredContent.quotaRings.gemini_weekly);
    assert.ok(openCall.structuredContent.quotaRings.claude_gpt_5h);
    assert.ok(openCall.structuredContent.quotaRings.claude_gpt_weekly);

    const detailCall = await rpc('tools/call', {
      name: 'get_conversation_detail',
      arguments: { conversationId: sampleConvId },
    });
    assert.ok(detailCall.structuredContent.turns.length > 0);

    console.log(
      `[verify:mcp] tools=${toolsRes.tools.length}, htmlBytes=${html.length}, openPayloadBytes=${scBytes}`
    );
  } finally {
    proc.kill('SIGTERM');
    if (stderrBuf.trim()) {
      console.log('[verify:mcp:stderr]', stderrBuf.trim());
    }
  }
}

const tmpDir = mkdtempSync(join(tmpdir(), 'token-usage-verify-'));
try {
  verifyLogo();
  const calls = await verifyDataLayer();
  verifyPricingAnd4RingQuota(tmpDir);
  await verifyMcpServer(tmpDir, calls[0].conversationId);
  console.log('ALL VERIFICATIONS PASSED');
} finally {
  cleanupTempDir(tmpDir);
}
