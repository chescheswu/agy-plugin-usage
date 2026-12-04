import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  QuotaEstimator,
  WINDOW_5H_MS,
  partition5hBlocks,
  percentile,
} from './calibration.mjs';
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
  assert.ok(
    ov.projects.every((p) => typeof p.name === 'string' && p.name.length > 0),
    'Expected non-empty project names'
  );

  for (const k of ['gemini_5h', 'gemini_weekly', 'claude_gpt_5h', 'claude_gpt_weekly']) {
    const r = ov.quotaRings[k];
    assert.ok(r, `Missing ring ${k}`);
    assert.ok(r.remainingPct >= 0 && r.remainingPct <= 100, `Invalid remainingPct for ${k}`);
    assert.ok(r.limitUsd > 0, `Invalid limitUsd for ${k}`);
  }

  const t2 = performance.now();
  store.refresh();
  const t3 = performance.now();

  console.log(
    `[verify:data] calls=${calls.length}, projects=${ov.projects.length}, totalUsd=$${ov.kpi.totalCostUsd.toFixed(
      2
    )}, gemini5h=${ov.quotaRings.gemini_5h.remainingPct}% (${ov.quotaRings.gemini_5h.method}), geminiWk=${
      ov.quotaRings.gemini_weekly.remainingPct
    }%, coldScan=${(t1 - t0).toFixed(1)}ms, cachedScan=${(t3 - t2).toFixed(1)}ms`
  );
  return calls;
}

function verifyAlgorithms(tmpDir) {
  const { costUsd, cacheSavedUsd } = estimateCallCost({
    model: 'gemini-4-neon-high',
    uncached: 1_000_000,
    cached: 1_000_000,
    output: 100_000,
  });
  assert.equal(Math.round(costUsd * 10000) / 10000, 2.5625);
  assert.equal(Math.round(cacheSavedUsd * 10000) / 10000, 0.9375);

  // 1. Fixed-start 5h block partitioning
  const base = 1_800_000_000_000;
  const blockCalls = [
    { pool: 'gemini', timestampMs: base, costUsd: 10, uncached: 1e6, cached: 0, output: 1e5 },
    { pool: 'gemini', timestampMs: base + 3600_000, costUsd: 5, uncached: 5e5, cached: 0, output: 5e4 },
    { pool: 'gemini', timestampMs: base + WINDOW_5H_MS + 1000, costUsd: 8, uncached: 8e5, cached: 0, output: 8e4 },
  ];
  const blocks = partition5hBlocks(blockCalls);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].costUsd, 15);
  assert.equal(blocks[1].costUsd, 8);

  // 2. Percentile P90
  assert.equal(percentile([10, 20, 30, 40, 50], 0.9), 46);

  // 3. Multi-point Ridge regression + persistence across block reset + dual-layer weekly cap + burn rate
  const est = new QuotaEstimator(tmpDir);
  const t0 = base;
  const mockCalls = [
    // Completed historical blocks for P90
    { pool: 'gemini', timestampMs: t0 - 40 * 3600_000, costUsd: 20, uncached: 1e6, cached: 0, output: 1e5 },
    { pool: 'gemini', timestampMs: t0 - 30 * 3600_000, costUsd: 22, uncached: 1e6, cached: 0, output: 1e5 },
    { pool: 'gemini', timestampMs: t0 - 20 * 3600_000, costUsd: 24, uncached: 1e6, cached: 0, output: 1e5 },
    // Active block starting at t0 - 2h
    { pool: 'gemini', timestampMs: t0 - 2 * 3600_000, costUsd: 4, uncached: 1_000_000, cached: 2_000_000, output: 200_000 },
    { pool: 'gemini', timestampMs: t0 - 1 * 3600_000, costUsd: 4, uncached: 1_000_000, cached: 2_000_000, output: 200_000 },
    { pool: 'gemini', timestampMs: t0 - 10 * 60_000, costUsd: 4, uncached: 1_000_000, cached: 2_000_000, output: 200_000 },
  ];

  // Record 2 samples inside active block: at t0 - 90m (90%), at t0 - 30m (80%)
  est.recordSample({ ringKey: 'gemini_5h', nativeRemainingPct: 90 }, mockCalls, t0 - 90 * 60_000);
  est.recordSample({ ringKey: 'gemini_5h', nativeRemainingPct: 80 }, mockCalls, t0 - 30 * 60_000);

  const stFitted = est.getAllStatuses(mockCalls, t0);
  assert.equal(stFitted.gemini_5h.method, 'ridge_regression');
  assert.ok(stFitted.gemini_5h.fittedWeights !== null, 'Expected fitted weights');
  // Since 1 call happened after t0 - 30m (at t0 - 10m), rawRemainingPct should be ~70%
  assert.ok(
    stFitted.gemini_5h.rawRemainingPct >= 65 && stFitted.gemini_5h.rawRemainingPct <= 75,
    `Expected ~70% rawRemainingPct, got ${stFitted.gemini_5h.rawRemainingPct}`
  );
  // And because weekly used $78 out of $120 floor = 35% remaining, dual-layer weekly cap caps 5h to 35%
  assert.equal(stFitted.gemini_5h.isWeeklyCapped, true);
  assert.equal(stFitted.gemini_5h.remainingPct, 35);
  assert.ok(stFitted.gemini_5h.burnPctPerHr > 0, 'Expected positive burnPctPerHr');
  assert.ok(stFitted.gemini_5h.projectedEndRemainingPct !== null, 'Expected projectedEndRemainingPct');

  // Dual-layer weekly cap test: set weekly limit very low so weekly < 5h
  est.saveLimits({ gemini_weekly: 80 });
  const stCapped = est.getAllStatuses(mockCalls, t0);
  assert.equal(stCapped.gemini_5h.isWeeklyCapped, true, 'Expected 5h ring to be capped by weekly ring');
  assert.equal(stCapped.gemini_5h.remainingPct, stCapped.gemini_weekly.remainingPct);

  est.resetLimits();
  est.clearSamples({ ringKey: 'all' });
  console.log('[verify:algorithms] 5h blocks, P90, Ridge regression, weekly cap, and burn rate passed');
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
    assert.equal(toolsRes.tools.length, 7, 'Expected 7 tools');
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
      'record_quota_sample',
      'clear_quota_samples',
    ]) {
      const t = toolsRes.tools.find((x) => x.name === appToolName);
      assert.ok(t, `Missing tool ${appToolName}`);
      assert.deepEqual(t._meta?.ui?.visibility, ['app']);
    }

    const resRead = await rpc('resources/read', { uri: 'ui://token-usage/app.html' });
    const html = resRead.contents[0].text;
    assert.equal(resRead.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.ok(html.includes('Estimated Usage Limit'));
    assert.ok(html.includes('record_quota_sample'));

    const openCall = await rpc('tools/call', { name: 'open_token_usage', arguments: {} });
    const scBytes = Buffer.byteLength(JSON.stringify(openCall.structuredContent), 'utf-8');
    assert.ok(scBytes < 1_048_576, `structuredContent (${scBytes} B) must be < 1 MiB`);
    assert.ok(openCall.structuredContent.quotaRings.gemini_5h);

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
  verifyAlgorithms(tmpDir);
  await verifyMcpServer(tmpDir, calls[0].conversationId);
  console.log('ALL VERIFICATIONS PASSED');
} finally {
  cleanupTempDir(tmpDir);
}
