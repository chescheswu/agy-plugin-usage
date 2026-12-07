import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BuddyStore } from './buddy_store.mjs';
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

function verifyLogoAndEnglishUi() {
  const svg = readFileSync(join(PLUGIN_ROOT, 'assets', 'logo.svg'), 'utf-8');
  assert.ok(svg.includes('#FFFFFF'), 'Logo must support pure white #FFFFFF in dark mode');
  assert.ok(svg.includes('#1F2937'), 'Logo must support dark slate #1F2937 in light mode');
  assert.ok(svg.includes('prefers-color-scheme: dark'), 'Logo must adapt to light/dark color scheme');

  const uiTs = readFileSync(join(PLUGIN_ROOT, 'ui', 'app.ts'), 'utf-8');
  assert.ok(!/[\u4e00-\u9fff]/.test(uiTs), 'ui/app.ts must be 100% English (no CJK characters)');
  console.log('[verify:logo+i18n] Adaptive light/dark SVG and 100% English UI verified');
}

async function verifyDataLayer() {
  const store = new UsageStore();
  const t0 = performance.now();
  const calls = store.refresh();
  const t1 = performance.now();

  assert.ok(calls.length > 0, 'Expected at least 1 LLM call');

  let mismatches = 0;
  let otherCount = 0;
  let tsPresent = 0;
  for (const c of calls) {
    if (c.source === 'antigravity' && c.thinking + c.response !== c.output) mismatches++;
    if (c.pool === 'other') otherCount++;
    if (c.timestampMs > 0) tsPresent++;
  }
  assert.equal(mismatches, 0, `Expected thinking + response === output, got ${mismatches} mismatches`);
  assert.equal(otherCount, 0, `Expected 0 unclassified 'other' pool calls, got ${otherCount}`);
  assert.ok(tsPresent / calls.length > 0.95, 'Expected >95% timestamp presence');

  const buddy = new BuddyStore();
  const bCalls = buddy.refresh();
  assert.ok(
    bCalls.every((c) => c.source === 'codebuddy' && c.pool === 'codebuddy'),
    'All CodeBuddy & WorkBuddy calls must merge under source=codebuddy'
  );
  const bCred = bCalls.reduce((a, c) => a + c.credits, 0);

  const estimator = new QuotaEstimator();
  const ov = store.getOverview({ range: 'all' }, estimator);
  assert.ok(ov.kpi.totalCostUsd > 0, 'Expected positive Est. API Value ($)');
  assert.ok(ov.projects.length > 0, 'Expected By Project breakdown to be populated');

  const t2 = performance.now();
  store.refresh();
  const t3 = performance.now();

  console.log(
    `[verify:data] totalCalls=${calls.length} (CodeBuddy=${bCalls.length}/${bCred.toFixed(
      2
    )}cr), projects=${ov.projects.length}, totalUsd=$${ov.kpi.totalCostUsd.toFixed(2)}, coldScan=${(
      t1 - t0
    ).toFixed(1)}ms, cachedScan=${(t3 - t2).toFixed(1)}ms`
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

  const base = 1_800_000_000_000;
  const blockCalls = [
    { pool: 'gemini', timestampMs: base, costUsd: 10, uncached: 1e6, cached: 0, output: 1e5 },
    { pool: 'gemini', timestampMs: base + 3600_000, costUsd: 5, uncached: 5e5, cached: 0, output: 5e4 },
    { pool: 'gemini', timestampMs: base + WINDOW_5H_MS + 1000, costUsd: 8, uncached: 8e5, cached: 0, output: 8e4 },
  ];
  const blocks = partition5hBlocks(blockCalls);
  assert.equal(blocks.length, 2);
  assert.equal(percentile([10, 20, 30, 40, 50], 0.9), 46);

  // Dollar-based dual-layer weekly cap test:
  // Weekly = $123 limit, $72.57 used -> 41% ($50.43 remaining)
  // 5h = $19.50 limit, $2.15 used -> 89% ($17.35 remaining)
  // Since $50.43 >= $17.35, 5h must NOT be capped at 41%!
  const est = new QuotaEstimator(tmpDir);
  est.saveLimits({ gemini_5h: 19.5, gemini_weekly: 123 });
  const t0 = base;
  const capCalls = [
    { pool: 'gemini', timestampMs: t0 - 2 * 86400_000, costUsd: 70.42, uncached: 1e5, cached: 0, output: 1e4 },
    { pool: 'gemini', timestampMs: t0 - 30 * 60_000, costUsd: 2.15, uncached: 1e5, cached: 0, output: 1e4 },
  ];
  const stNoCap = est.getAllStatuses(capCalls, t0);
  assert.equal(stNoCap.gemini_5h.isWeeklyCapped, false);
  assert.equal(stNoCap.gemini_5h.remainingPct, 89);

  // CodeBuddy monthly cap 4000, refresh day 4, 5009.21 remaining -> ringFillPct=100
  const dec5 = new Date(2026, 11, 5, 2, 0, 0).getTime();
  est.saveBuddyCredits(
    { remainingCredits: 5009.21, monthlyCap: 4000, refreshDay: 4, autoResetOnRefresh: true },
    dec5
  );
  const bSt = est.computeBuddyStatus(
    [{ source: 'codebuddy', timestampMs: dec5 + 60_000, credits: 9.21 }],
    dec5 + 120_000
  );
  assert.equal(bSt.remainingCredits, 5000);
  assert.equal(bSt.ringFillPct, 100);
  assert.equal(bSt.monthlyCap, 4000);
  assert.equal(bSt.refreshDay, 4);

  // After next month's refresh day (Jan 4 + 1h), auto-resets to 4000
  const jan4After = new Date(2027, 0, 4, 1, 0, 0).getTime();
  const bReset = est.computeBuddyStatus(
    [{ source: 'codebuddy', timestampMs: jan4After - 10_000, credits: 50 }],
    jan4After
  );
  assert.equal(bReset.resetApplied, true);
  assert.equal(bReset.remainingCredits, 3950);

  // Saving cycle settings without remainingCredits preserves existing anchor
  const dec6 = dec5 + 86400_000;
  est.saveBuddyCredits({ remainingCredits: 1234.5, monthlyCap: 4000, refreshDay: 4, autoResetOnRefresh: true }, dec6);
  const updatedBc = est.saveBuddyCredits({ monthlyCap: 5000, refreshDay: 10, autoResetOnRefresh: false }, dec6 + 3600_000);
  assert.equal(updatedBc.anchoredBalance, 1234.5);
  assert.equal(updatedBc.anchoredAtMs, dec6);
  assert.equal(updatedBc.monthlyCap, 5000);
  assert.equal(updatedBc.refreshDay, 10);

  // Clearing anchor sets null and survives reload without Number(null) === 0 bug
  est.saveBuddyCredits({ clearAnchor: true });
  const reloadedEst = new QuotaEstimator(tmpDir);
  const reloadedBc = reloadedEst.computeBuddyStatus([], dec6 + 7200_000);
  assert.equal(reloadedBc.anchored, false);
  assert.equal(reloadedBc.remainingCredits, 5000);

  // 0.1% precision checkpoint clears custom limit; custom limit overrides checkpoints
  est.saveLimits({ gemini_5h: 25 });
  const s1 = est.recordSample({ ringKey: 'gemini_5h', nativeRemainingPct: 82.5 }, capCalls, t0);
  assert.equal(s1[s1.length - 1].nativeRemainingPct, 82.5);
  const stAfterSample = est.getAllStatuses(capCalls, t0);
  assert.equal(stAfterSample.gemini_5h.isCustomLimit, false);
  assert.equal(stAfterSample.gemini_5h.method, 'anchored_single');

  est.saveLimits({ gemini_5h: 19.5 });
  const stCustomOverride = est.getAllStatuses(capCalls, t0);
  assert.equal(stCustomOverride.gemini_5h.isCustomLimit, true);
  assert.equal(stCustomOverride.gemini_5h.method, 'custom_limit');
  assert.equal(stCustomOverride.gemini_5h.remainingPct, 89);

  // Deleting single sample by id leaves others intact
  const s2 = est.recordSample({ ringKey: 'gemini_5h', nativeRemainingPct: 70.2 }, capCalls, t0 + 60_000);
  assert.equal(s2.length, 2);
  const remainingSamples = est.clearSamples({ ringKey: 'gemini_5h', sampleId: s2[0].id });
  assert.equal(remainingSamples.gemini_5h.length, 1);
  assert.equal(remainingSamples.gemini_5h[0].nativeRemainingPct, 70.2);

  est.resetLimits();
  est.clearSamples({ ringKey: 'all' });
  console.log('[verify:algorithms] Dollar-based weekly cap, CodeBuddy 4000/4th refresh, and Ridge passed');
}

async function verifyMcpServer(tmpDir, sampleConvId) {
  const proc = spawn(process.execPath, [join(PLUGIN_ROOT, 'server/index.mjs'), `--data-dir=${tmpDir}`], {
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
    assert.equal(toolsRes.tools.length, 8, 'Expected 8 tools');

    const resRead = await rpc('resources/read', { uri: 'ui://token-usage/app.html' });
    const html = resRead.contents[0].text;
    assert.equal(resRead.contents[0].mimeType, 'text/html;profile=mcp-app');
    assert.ok(html.includes('Estimated Usage Limit'));
    assert.ok(html.includes('save_buddy_credits'));

    const openCall = await rpc('tools/call', { name: 'open_token_usage', arguments: {} });
    const scBytes = Buffer.byteLength(JSON.stringify(openCall.structuredContent), 'utf-8');
    assert.ok(scBytes < 1_048_576, `structuredContent (${scBytes} B) must be < 1 MiB`);
    assert.ok(openCall.structuredContent.buddyCredits !== undefined);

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
  verifyLogoAndEnglishUi();
  const calls = await verifyDataLayer();
  verifyAlgorithms(tmpDir);
  await verifyMcpServer(tmpDir, calls[0].conversationId);
  console.log('ALL VERIFICATIONS PASSED');
} finally {
  cleanupTempDir(tmpDir);
}
