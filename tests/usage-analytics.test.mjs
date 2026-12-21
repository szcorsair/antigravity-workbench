/**
 * tests/usage-analytics.test.mjs — Usage Analytics Rollups, Caching, Remote & Model Routing Prediction Tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createCdpManager } from '../core/daemon/cdp-bridge.mjs';
import {
  CACHE_SCHEMA_VERSION,
  WEEKLY_LEDGER_SCHEMA_VERSION,
  canonicalModelFamily,
  extractExplicitEffort,
  detectModelFieldMismatch,
  classifyModelTierRank,
  resolveQuotaPoolKey,
  computeWeightedTokens,
  resolveModelPricingUsd,
  estimateRequestCostUsd,
  buildWeeklyQuotaLedger,
  computeRoutingAnalysis,
  createUsageAnalyticsReader
} from '../core/daemon/usage-analytics.mjs';

function encodeVarint(num) {
  const bytes = [];
  let n = BigInt(num);
  while (n >= 0x80n) {
    bytes.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  bytes.push(Number(n));
  return Buffer.from(bytes);
}

function fVarint(fn, val) {
  return Buffer.concat([encodeVarint((fn << 3) | 0), encodeVarint(val)]);
}

function fBytes(fn, bufOrStr) {
  const buf = Buffer.isBuffer(bufOrStr) ? bufOrStr : Buffer.from(String(bufOrStr), 'utf8');
  return Buffer.concat([encodeVarint((fn << 3) | 2), encodeVarint(buf.length), buf]);
}

function buildStepMeta(ms) {
  const sec = Math.floor(ms / 1000);
  const nanos = (ms % 1000) * 1e6;
  return fBytes(1, Buffer.concat([fVarint(1, sec), fVarint(2, nanos)]));
}

function buildTrajMeta({ createdMs, projectId = 'proj-alpha', rootId = '', parentId = '' }) {
  const sec = Math.floor(createdMs / 1000);
  const parts = [fBytes(2, fVarint(1, sec))];
  if (parentId) parts.push(fBytes(5, parentId));
  if (rootId) parts.push(fBytes(6, rootId));
  if (projectId) parts.push(fBytes(18, projectId));
  return Buffer.concat(parts);
}

function buildGenProto({
  inTok = 1000,
  outTok = 500,
  cacheWrite = 0,
  cacheRead = 8000,
  thinkTok = 250,
  respTok = 250,
  hasThinking = true,
  maxCtx = 256000,
  ttftSec = 5.0,
  streamSec = 3.5,
  displayModel = 'Gemini 4 Neon (XHigh)',
  modelId = 'gemini-4-neon',
  plannerModel = '',
  maxStepIdx = 2,
  errCode = 0,
  errMsg = ''
} = {}) {
  const usageParts = [
    fVarint(2, inTok),
    fVarint(3, outTok),
    fVarint(5, cacheRead)
  ];
  if (cacheWrite > 0) usageParts.push(fVarint(4, cacheWrite));
  if (hasThinking) usageParts.push(fVarint(9, thinkTok));
  if (respTok > 0) usageParts.push(fVarint(10, respTok));

  const ctxMeta = Buffer.concat([fVarint(1, inTok + cacheWrite + cacheRead), fVarint(4, maxCtx)]);
  const ttftS = Math.floor(ttftSec);
  const ttftNs = Math.round((ttftSec - ttftS) * 1e9);
  const stS = Math.floor(streamSec);
  const stNs = Math.round((streamSec - stS) * 1e9);

  const chatParts = [
    fBytes(4, Buffer.concat(usageParts)),
    fBytes(9, fBytes(10, ctxMeta)),
    fBytes(11, Buffer.concat([fVarint(1, ttftS), fVarint(2, ttftNs)])),
    fBytes(12, Buffer.concat([fVarint(1, stS), fVarint(2, stNs)]))
  ];
  if (modelId) chatParts.push(fBytes(19, modelId));
  if (displayModel) chatParts.push(fBytes(21, displayModel));
  if (errCode || errMsg) {
    const eParts = [];
    if (errMsg) eParts.push(fBytes(3, errMsg));
    if (errCode) eParts.push(fVarint(5, errCode));
    chatParts.push(fBytes(17, Buffer.concat(eParts)));
  }

  const topParts = [fBytes(1, Buffer.concat(chatParts)), fVarint(2, maxStepIdx)];
  if (plannerModel) topParts.push(fBytes(3, fBytes(28, plannerModel)));
  return Buffer.concat(topParts);
}

function createConvDb(dbPath, { createdMs, projectId, steps = [], gens = [], parentRefs = [], rootId = '' }) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE trajectory_meta (trajectory_type INTEGER);
    CREATE TABLE trajectory_metadata_blob (data BLOB);
    CREATE TABLE parent_references (data BLOB);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, metadata BLOB, step_payload BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
  `);
  db.prepare('INSERT INTO trajectory_meta (trajectory_type) VALUES (?)').run(4);
  db.prepare('INSERT INTO trajectory_metadata_blob (data) VALUES (?)').run(
    buildTrajMeta({ createdMs, projectId, rootId })
  );
  for (const ref of parentRefs) {
    const buf = Buffer.concat([fVarint(2, ref.forkStepIdx), fBytes(6, ref.refCascadeId)]);
    db.prepare('INSERT INTO parent_references (data) VALUES (?)').run(buf);
  }
  const insStep = db.prepare('INSERT INTO steps (idx, step_type, metadata, step_payload) VALUES (?, ?, ?, ?)');
  for (const s of steps) {
    insStep.run(s.idx, s.type, s.ms ? buildStepMeta(s.ms) : null, s.payload || null);
  }
  const insGen = db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)');
  for (const g of gens) {
    insGen.run(g.idx, buildGenProto(g));
  }
  db.close();
}

test('canonicalModelFamily & detectModelFieldMismatch produce zero false positives on real Antigravity tuples and catch genuine mismatches', () => {
  const validTuples = [
    ['Gemini 4 Neon (XHigh)', 'gemini-4-neon', ''],
    ['Gemini 4 Neon (XHigh)', 'gemini-4-neon', 'gemini-4-neon-xhigh'],
    ['Gemini 4 Neon (Extra High)', 'gemini-4-neon', 'gemini-4-neon-xhigh'],
    ['Gemini Neon (High)', 'gemini-4-neon', ''],
    ['Gemini Neon (High)', 'gemini-4-neon', 'gemini-4-neon-high'],
    ['Gemini Neon (XHigh)', 'gemini-4-neon', 'gemini-4-neon-xhigh'],
    ['Gemini Carbon (High)', 'gemini-4-carbon', 'gemini-4-carbon-high'],
    ['Gemini Helium (High)', 'gemini-4-helium', ''],
    ['Gemini Helium (High)', 'gemini-4-helium', 'gemini-helium-high'],
    ['Gemini Hydrogen (High)', 'gemini-4-hydrogen', 'gemini-4-hydrogen-high'],
    ['Gemini Argon (Medium)', 'gemini-4-argon', 'gemini-4-argon-medium'],
    ['Gemini 4 Hydrogen (High)', 'gemini-4-hydrogen-tiered-high', 'gemini-4-hydrogen-tiered-high'],
    ['Gemini 3.8 Flash (High)', 'gemini-3.8-flash-n', ''],
    ['Claude Opus 5.5 (Medium)', 'claude-opus-5-5-medium', 'claude-opus-5-5-medium'],
    ['Claude Sonnet 5.5 (Medium)', 'claude-sonnet-5-5-medium', ''],
    ['Gemini 4 Argon (Medium)', 'gemini-4-argon', 'gemini-4-argon-medium']
  ];
  for (const [f21, f19, p28] of validTuples) {
    assert.equal(
      detectModelFieldMismatch(f21, f19, p28),
      null,
      `Real tuple [${f21}, ${f19}, ${p28}] must not trigger mismatch`
    );
  }

  assert.equal(canonicalModelFamily('Gemini 4 Hydrogen (High)'), 'gemini-4-hydrogen');
  assert.equal(canonicalModelFamily('gemini-4-hydrogen-tiered-high'), 'gemini-4-hydrogen');
  assert.equal(extractExplicitEffort('gemini-4-neon'), '');
  assert.equal(extractExplicitEffort('Gemini 4 Neon (Extra High)'), 'xhigh');

  const famMismatch = detectModelFieldMismatch('Gemini 4 Neon (XHigh)', 'gemini-4-hydrogen-tiered-high', '');
  assert.ok(famMismatch && famMismatch.reason === 'family_mismatch');

  const effortMismatch = detectModelFieldMismatch('Gemini 4 Neon (XHigh)', 'gemini-4-neon', 'gemini-4-neon-low');
  assert.ok(effortMismatch && effortMismatch.reason === 'effort_mismatch');

  assert.ok(classifyModelTierRank('Gemini 4 Neon (Extra High)').familyRank > classifyModelTierRank('Gemini 3.8 Flash (High)').familyRank);
});

test('createUsageAnalyticsReader scans local DBs, deduplicates forks, classifies Plan Mode vs unexplained switches, and caches incrementally', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ua-test-'));
  const convDir = path.join(tmpDir, 'conversations');
  const cacheFile = path.join(tmpDir, 'cache', 'usage-analytics.json');
  fs.mkdirSync(convDir, { recursive: true });
  try {
    const nowMs = Date.UTC(2026, 11, 9, 10, 0, 0);
    const parentId = '11111111-1111-4111-8111-111111111111';
    const forkId = '22222222-2222-4222-8222-222222222222';
    const unexplainedId = '33333333-3333-4333-8333-333333333333';

    // Parent conv: 12 normal Neon XHigh calls + 4 short-stream batch burst calls + 1 Plan Mode handoff to Medium
    const parentSteps = [
      { idx: 1, type: 14, ms: nowMs - 3600000, payload: fBytes(19, fBytes(2, 'Refactor analytics')) }
    ];
    const parentGens = [];
    for (let i = 0; i < 12; i++) {
      const stepIdx = 2 + i * 2;
      parentSteps.push({ idx: stepIdx, type: 15, ms: nowMs - 3500000 + i * 60000 });
      parentGens.push({
        idx: i,
        maxStepIdx: stepIdx,
        outTok: 900,
        thinkTok: 450,
        respTok: 450,
        ttftSec: 5.5,
        streamSec: 6.0, // 150 tok/s
        displayModel: 'Gemini 4 Neon (XHigh)',
        modelId: 'gemini-4-neon'
      });
    }
    // 4 short-stream batch flush samples (~400 tok/s, same TTFT ~5.6s, stream 0.9s)
    for (let i = 0; i < 4; i++) {
      const stepIdx = 30 + i * 2;
      parentSteps.push({ idx: stepIdx, type: 15, ms: nowMs - 2000000 + i * 60000 });
      parentGens.push({
        idx: 12 + i,
        maxStepIdx: stepIdx,
        outTok: 360,
        thinkTok: 160,
        respTok: 200,
        ttftSec: 5.6,
        streamSec: 0.9,
        displayModel: 'Gemini 4 Neon (XHigh)',
        modelId: 'gemini-4-neon'
      });
    }
    // Official Plan Mode handoff step (type=101) -> Neon Medium
    parentSteps.push({
      idx: 40,
      type: 101,
      ms: nowMs - 1000000,
      payload: Buffer.from('Plan mode is off: plan_mode_handoff', 'utf8')
    });
    parentSteps.push({ idx: 41, type: 15, ms: nowMs - 900000 });
    parentGens.push({
      idx: 16,
      maxStepIdx: 41,
      outTok: 600,
      thinkTok: 240,
      respTok: 360,
      ttftSec: 5.1,
      streamSec: 4.0,
      displayModel: 'Gemini 4 Neon (Medium)',
      modelId: 'gemini-4-neon'
    });

    createConvDb(path.join(convDir, `${parentId}.db`), {
      createdMs: nowMs - 3600000,
      projectId: 'proj-alpha',
      steps: parentSteps,
      gens: parentGens
    });

    // Fork DB referencing parent up to step 41 + 1 new call at step 45
    createConvDb(path.join(convDir, `${forkId}.db`), {
      createdMs: nowMs - 3600000,
      projectId: 'proj-alpha',
      parentRefs: [{ refCascadeId: parentId, forkStepIdx: 41 }],
      steps: [
        { idx: 2, type: 15, ms: nowMs - 3500000 },
        { idx: 45, type: 15, ms: nowMs - 500000 }
      ],
      gens: [
        { idx: 0, maxStepIdx: 2, outTok: 900, ttftSec: 5.5, streamSec: 6.0, displayModel: 'Gemini 4 Neon (XHigh)', modelId: 'gemini-4-neon' },
        { idx: 1, maxStepIdx: 45, outTok: 750, thinkTok: 350, respTok: 400, ttftSec: 5.4, streamSec: 5.0, displayModel: 'Gemini 4 Neon (XHigh)', modelId: 'gemini-4-neon' }
      ]
    });

    const reader = createUsageAnalyticsReader({ getDatabaseSync: () => DatabaseSync, cacheFile });
    const res1 = await reader.getUsageAnalytics(convDir, {
      nowMs,
      range: '7d',
      localEnv: { promptSuggestionsEnabled: true, promptSuggestionModel: 'gemini-4-hydrogen-medium' }
    });

    assert.equal(res1.ok, true);
    assert.equal(res1.kpis.calls, 18, 'Fork must deduplicate step <= 41, keeping 17 parent + 1 post-fork call');
    assert.equal(res1.routingAnalysis.verdict, 'clean', 'Batch burst + Plan Mode handoff + local promptSuggestions must stay clean');
    assert.equal(res1.routingAnalysis.summary.planModeSwitches, 1);
    assert.equal(res1.routingAnalysis.summary.unexplainedSwitches, 0);
    assert.equal(res1.routingAnalysis.summary.fieldMismatchCount, 0);
    assert.equal(res1.routingAnalysis.models[0].fastAudit.status, 'batch_burst');
    const bgSig = res1.routingAnalysis.signals.find((s) => s.id === 'local_bg_trace');
    assert.equal(bgSig.status, 'info');
    assert.equal(bgSig.metrics.promptSuggestionModel, 'gemini-4-hydrogen-medium');

    // Second query should hit cache
    const resCached = await reader.getUsageAnalytics(convDir, { nowMs, range: '7d' });
    assert.equal(resCached.scanStats.cachedDbs, 2);
    assert.equal(resCached.scanStats.parsedDbs, 0);
    const savedCache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    assert.equal(savedCache.version, CACHE_SCHEMA_VERSION);

    // Add a DB with an unexplained mid-turn downgrade + a field mismatch row
    createConvDb(path.join(convDir, `${unexplainedId}.db`), {
      createdMs: nowMs - 200000,
      projectId: 'proj-beta',
      steps: [
        { idx: 1, type: 14, ms: nowMs - 200000 },
        { idx: 2, type: 15, ms: nowMs - 190000 },
        { idx: 3, type: 15, ms: nowMs - 180000 }
      ],
      gens: [
        { idx: 0, maxStepIdx: 2, outTok: 500, ttftSec: 5.0, streamSec: 3.5, displayModel: 'Gemini 4 Neon (XHigh)', modelId: 'gemini-4-neon' },
        { idx: 1, maxStepIdx: 3, outTok: 500, ttftSec: 1.0, streamSec: 2.0, displayModel: 'Gemini 4 Neon (XHigh)', modelId: 'gemini-3.8-flash' }
      ]
    });

    const res2 = await reader.getUsageAnalytics(convDir, { nowMs, range: '7d', logFilter: 'error' });
    assert.equal(res2.routingAnalysis.verdict, 'detected');
    assert.equal(res2.routingAnalysis.fieldMismatches.count, 1);
    assert.equal(res2.logs.errorCount, 1, 'fieldMismatch must be included in error filter count');
    assert.ok(res2.logs.items[0].fieldMismatch);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('computeRoutingAnalysis detects suspect lightweight cluster, daily drift, and unexplained mid-turn downgrade', () => {
  const baseMs = Date.UTC(2026, 11, 1, 12, 0, 0);
  const dayMs = 86400000;

  // 1. Suspect lightweight cluster: 20 normal calls (TTFT 5.5s, 140 tok/s, think 55%) + 8 fast sustained calls (TTFT 1.1s, 360 tok/s, stream 3.0s, think 10%)
  const clusterReqs = [];
  for (let i = 0; i < 20; i++) {
    clusterReqs.push({
      req: {
        ms: baseMs + i * 60000,
        model: 'Gemini 4 Neon (Extra High)',
        effort: 'xhigh',
        outTok: 840,
        thinkTok: 460,
        hasThinking: true,
        ttft: 5.5,
        stream: 6.0
      }
    });
  }
  for (let i = 0; i < 8; i++) {
    clusterReqs.push({
      req: {
        ms: baseMs + (20 + i) * 60000,
        model: 'Gemini 4 Neon (Extra High)',
        effort: 'xhigh',
        outTok: 1080,
        thinkTok: 108,
        hasThinking: true,
        ttft: 1.1,
        stream: 3.0
      }
    });
  }
  const clusterRes = computeRoutingAnalysis({ scopedReqs: clusterReqs });
  assert.equal(clusterRes.verdict, 'suspect');
  assert.equal(clusterRes.models[0].fastAudit.status, 'suspect_lightweight');

  // 2. Daily baseline drift: 4 baseline days (140 tok/s, TTFT 5.5s, think 55%) + latest day (240 tok/s, TTFT 1.5s, think 15%)
  const driftReqs = [];
  for (let d = 0; d < 4; d++) {
    for (let i = 0; i < 5; i++) {
      driftReqs.push({
        req: {
          ms: baseMs + d * dayMs + i * 60000,
          model: 'Gemini 4 Neon (Extra High)',
          effort: 'xhigh',
          outTok: 700,
          thinkTok: 385,
          hasThinking: true,
          ttft: 5.5,
          stream: 5.0
        }
      });
    }
  }
  for (let i = 0; i < 10; i++) {
    driftReqs.push({
      req: {
        ms: baseMs + 4 * dayMs + i * 60000,
        model: 'Gemini 4 Neon (Extra High)',
        effort: 'xhigh',
        outTok: 960,
        thinkTok: 144,
        hasThinking: true,
        ttft: 1.5,
        stream: 4.0
      }
    });
  }
  const driftRes = computeRoutingAnalysis({ scopedReqs: driftReqs, historyReqs: driftReqs });
  assert.equal(driftRes.verdict, 'suspect');
  assert.equal(driftRes.models[0].drift.status, 'suspect_drift');

  // 3. Secondary model triggering drift: 'watch' must be attributed in daily_drift signal (not primary stable model)
  const mixedDriftReqs = [];
  for (let d = 0; d < 5; d++) {
    for (let i = 0; i < 10; i++) {
      mixedDriftReqs.push({
        req: {
          ms: baseMs + d * dayMs + i * 60000,
          model: 'Gemini 4 Neon (Extra High)',
          effort: 'xhigh',
          outTok: 700,
          thinkTok: 385,
          hasThinking: true,
          ttft: 5.5,
          stream: 5.0
        }
      });
    }
  }
  for (let d = 0; d < 4; d++) {
    for (let i = 0; i < 4; i++) {
      mixedDriftReqs.push({
        req: {
          ms: baseMs + d * dayMs + (20 + i) * 60000,
          model: 'Gemini 4 Neon (Medium)',
          effort: 'medium',
          outTok: 600,
          thinkTok: 300,
          hasThinking: true,
          ttft: 5.0,
          stream: 4.0
        }
      });
    }
  }
  for (let i = 0; i < 9; i++) {
    mixedDriftReqs.push({
      req: {
        ms: baseMs + 4 * dayMs + (20 + i) * 60000,
        model: 'Gemini 4 Neon (Medium)',
        effort: 'medium',
        outTok: 900,
        thinkTok: 180,
        hasThinking: true,
        ttft: 4.8,
        stream: 4.0
      }
    });
  }
  const mixedRes = computeRoutingAnalysis({ scopedReqs: mixedDriftReqs, historyReqs: mixedDriftReqs });
  assert.equal(mixedRes.verdict, 'watch');
  const driftSig = mixedRes.signals.find((s) => s.id === 'daily_drift');
  assert.equal(driftSig.status, 'warn');
  assert.equal(driftSig.metrics.model, 'Gemini 4 Neon (Medium)');

  // 4. Unexplained mid-turn downgrade
  const trRes = computeRoutingAnalysis({
    scopedReqs: clusterReqs.slice(0, 12),
    transitions: [
      {
        chatId: 'aaaa',
        ms: baseMs,
        fromModel: 'Gemini 4 Neon (Extra High)',
        toModel: 'Gemini 3.8 Flash (High)',
        cause: 'unexplained',
        direction: 'downgrade'
      }
    ]
  });
  assert.equal(trRes.verdict, 'suspect');
  assert.equal(trRes.transitions.unexplainedDowngrades, 1);
});

test('createCdpManager handles __agRequestUsageAnalytics via resolveCurrentQuota and replies with merged quota', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ua-cdp-test-'));
  const portFile = path.join(tmpDir, 'DevToolsActivePort');
  let targetList = [];

  const server = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(targetList));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  fs.writeFileSync(portFile, `${port}\n/devtools/browser/test\n`, 'utf8');

  const socketsByUrl = new Map();
  const evalExpressions = [];
  const OrigWebSocket = globalThis.WebSocket;

  class FakeWebSocket {
    static OPEN = 1;
    static CLOSED = 3;
    constructor(url) {
      this.url = url;
      this.readyState = FakeWebSocket.OPEN;
      this.listeners = new Map();
      socketsByUrl.set(url, this);
      queueMicrotask(() => this._emit('open', {}));
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, new Set());
      this.listeners.get(type).add(fn);
    }
    _emit(type, evt) {
      const fns = this.listeners.get(type);
      if (!fns) return;
      for (const fn of [...fns]) fn(evt);
    }
    emitCdpEvent(payload) {
      this._emit('message', { data: JSON.stringify(payload) });
    }
    send(raw) {
      const req = JSON.parse(raw);
      queueMicrotask(() => {
        if (this.readyState !== FakeWebSocket.OPEN) return;
        let result = {};
        if (req.method === 'Runtime.evaluate') {
          const expr = String(req.params?.expression || '');
          evalExpressions.push(expr);
          if (expr.includes('window.__APP_CONFIG__')) {
            result = { result: { value: true } };
          } else if (expr.includes('data-ag-theme-mode')) {
            result = { result: { value: 'light' } };
          } else {
            result = { result: { value: true } };
          }
        } else if (req.method === 'Page.addScriptToEvaluateOnNewDocument') {
          result = { identifier: `doc-${req.id}` };
        }
        this._emit('message', { data: JSON.stringify({ id: req.id, result }) });
      });
    }
    close() {
      if (this.readyState === FakeWebSocket.CLOSED) return;
      this.readyState = FakeWebSocket.CLOSED;
      this._emit('close', {});
    }
  }

  const waitUntil = async (pred, timeoutMs = 1500) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.fail(`Timed out waiting for condition after ${timeoutMs}ms`);
  };

  let manager = null;
  try {
    globalThis.WebSocket = FakeWebSocket;
    targetList = [
      {
        id: 'HOST_PAGE_UA',
        type: 'page',
        title: 'Antigravity',
        url: `https://127.0.0.1:${port}/c/conv-ua`,
        webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/HOST_PAGE_UA`
      }
    ];

    const analyticsCalls = [];
    const quotaCalls = [];
    const bundleCtrl = {
      rebuildBundleIfNeeded: () => false,
      getState: () => ({
        cachedInjectScript: 'window.__ag_test = 1;',
        cachedPatchVersion: '1.4.2-test',
        activeConfig: {
          enabled: true,
          allowedOrigins: ['http://127.0.0.1', 'https://127.0.0.1', 'vscode-file://', 'plugin://swarm--'],
          promptSuggestionModel: 'gemini-4-hydrogen-medium',
          modules: { usageAnalytics: true, promptSuggestions: true, metrics: false, sshRemote: false },
          endpoints: [
            {
              channel: 'stable',
              portFile,
              fallbackPort: null,
              channelInstalled: true,
              conversationsDir: tmpDir,
              lsLogFile: ''
            }
          ]
        }
      })
    };

    const usageAnalyticsReader = {
      async getUsageAnalytics(dir, opts) {
        analyticsCalls.push({ dir, opts });
        return { ok: true, range: opts.range, kpis: { calls: 7 } };
      },
      syncRemoteHosts() {}
    };

    const quotaClient = {
      async refreshQuota(opts) {
        quotaCalls.push(opts);
        return {
          source: 'ls',
          fetchedAtMs: 1700000000000,
          pools: { gemini: { '5h': { remainingPct: 70 } }, claude: null, argon: null }
        };
      },
      getCachedQuota() {
        return null;
      },
      stop() {}
    };

    manager = createCdpManager({
      bundleCtrl,
      metricsReader: { parseConversationMetrics: () => null },
      quotaClient,
      usageAnalyticsReader,
      hasSqlite: () => true,
      runOnce: false,
      safeMode: true
    });

    await manager.sync();
    const hostWs = socketsByUrl.get(`ws://127.0.0.1:${port}/devtools/page/HOST_PAGE_UA`);
    assert.ok(hostWs, 'Host page WebSocket should be attached');

    hostWs.emitCdpEvent({
      method: 'Runtime.bindingCalled',
      params: {
        name: '__agRequestUsageAnalytics',
        executionContextId: 1,
        payload: JSON.stringify({ reqId: 'ua-test-1', range: 'today', forceQuota: true })
      }
    });

    await waitUntil(() =>
      evalExpressions.some((e) => e.includes('window.__ag_on_usage_analytics("ua-test-1",'))
    );

    assert.equal(analyticsCalls.length, 1);
    assert.equal(analyticsCalls[0].dir, tmpDir);
    assert.deepEqual(analyticsCalls[0].opts.localEnv, {
      promptSuggestionsEnabled: true,
      promptSuggestionModel: 'gemini-4-hydrogen-medium'
    });
    assert.equal(analyticsCalls[0].opts.quota?.source, 'ls');

    assert.equal(quotaCalls.length, 1);
    assert.deepEqual(quotaCalls[0], { force: true, activeModel: '' });

    const replyExpr = evalExpressions.find((e) => e.includes('window.__ag_on_usage_analytics("ua-test-1",'));
    const match = replyExpr.match(/window\.__ag_on_usage_analytics\("ua-test-1",\s*(\{[\s\S]*\})\);\s*\}/);
    assert.ok(match, 'Reply expression should pass serialized JSON payload');
    const payload = JSON.parse(match[1]);
    assert.equal(payload.ok, true);
    assert.equal(payload.kpis.calls, 7);
    assert.equal(payload.quota.source, 'ls');
  } finally {
    if (manager) manager.closeAll();
    globalThis.WebSocket = OrigWebSocket;
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveQuotaPoolKey & computeWeightedTokens map pools accurately and compute transparent weighted units', () => {
  assert.equal(resolveQuotaPoolKey('Gemini 4 Neon (Extra High)'), 'gemini');
  assert.equal(resolveQuotaPoolKey('Gemini 4 Carbon (High)'), 'gemini');
  assert.equal(resolveQuotaPoolKey('Gemini 4 Helium (High)'), 'gemini');
  assert.equal(resolveQuotaPoolKey('gemini-helium-tiered-xhigh'), 'gemini');
  assert.equal(resolveQuotaPoolKey('Orchestrator (Neon)'), 'gemini');
  assert.equal(resolveQuotaPoolKey('Orchestrator (Carbon)'), 'gemini');
  assert.equal(resolveQuotaPoolKey('Gemini 4 Argon (High)', false), 'gemini');
  assert.equal(resolveQuotaPoolKey('Gemini 4 Argon (High)', true), 'argon');
  assert.equal(resolveQuotaPoolKey('Claude Opus 5.5 (Medium)'), 'claude');
  assert.equal(resolveQuotaPoolKey('Claude Sonnet 5.5 (High)'), 'claude');
  assert.equal(resolveQuotaPoolKey('GPT-5.2'), 'claude');
  assert.equal(resolveQuotaPoolKey('GPT-6.3 Astra'), 'claude');
  assert.equal(resolveQuotaPoolKey('gpt-oss-120b'), 'claude');
  assert.equal(resolveQuotaPoolKey('Unknown'), null);

  assert.equal(
    computeWeightedTokens({ inTok: 1000, cacheWrite: 400, cacheRead: 10000, outTok: 200 }),
    1000 + 500 + 1000 + 1000
  );
});

test('createUsageAnalyticsReader builds official-cycle weekly ledger, persists anchors, deduplicates jitter, and freezes closed weeks', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ua-ledger-test-'));
  const ledgerFile = path.join(tmpDir, 'weekly-quota-ledger.json');
  const ONE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;
  const geminiResetMs = Date.UTC(2026, 11, 13, 1, 48, 46);
  const geminiStartMs = geminiResetMs - ONE_WEEK_MS;
  const claudeResetMs = Date.UTC(2026, 11, 12, 17, 0, 55);
  const claudeStartMs = claudeResetMs - ONE_WEEK_MS;
  const nowMs = Date.UTC(2026, 11, 9, 5, 0, 0);

  try {
    const cid = '22222222-3333-4444-8555-666666666666';
    createConvDb(path.join(tmpDir, `${cid}.db`), {
      createdMs: geminiStartMs - 120000,
      projectId: 'proj-ledger',
      steps: [
        { idx: 1, type: 15, ms: geminiStartMs - 60000 },
        { idx: 2, type: 15, ms: geminiStartMs + 60000 },
        { idx: 3, type: 15, ms: claudeStartMs + 120000 }
      ],
      gens: [
        // 1 minute BEFORE Gemini current cycle start -> belongs to previous projected week
        {
          idx: 0,
          maxStepIdx: 1,
          displayModel: 'Gemini 4 Neon (Extra High)',
          modelId: 'gemini-4-neon',
          inTok: 2000,
          outTok: 500,
          thinkTok: 200,
          respTok: 300,
          cacheRead: 10000,
          ttftSec: 3,
          streamSec: 2
        },
        // 1 minute AFTER Gemini current cycle start -> belongs to current official Gemini week
        {
          idx: 1,
          maxStepIdx: 2,
          displayModel: 'Gemini 4 Neon (Extra High)',
          modelId: 'gemini-4-neon',
          inTok: 4000,
          outTok: 1000,
          thinkTok: 400,
          respTok: 600,
          cacheRead: 20000,
          ttftSec: 4,
          streamSec: 3
        },
        // Claude call inside current official Claude week (different reset anchor!)
        {
          idx: 2,
          maxStepIdx: 3,
          displayModel: 'Claude Opus 5.5 (Medium)',
          modelId: 'claude-opus-5-5-medium',
          inTok: 3000,
          outTok: 800,
          thinkTok: 300,
          respTok: 500,
          cacheRead: 15000,
          ttftSec: 2.5,
          streamSec: 3
        }
      ]
    });

    const quotaSnap = {
      source: 'ls-daemon-json',
      fetchedAtMs: nowMs,
      activePoolKey: 'gemini',
      pools: {
        gemini: { weekly: { resetAtMs: geminiResetMs, remainingPct: 31, usedPct: 69 } },
        claude: { weekly: { resetAtMs: claudeResetMs, remainingPct: 54, usedPct: 46 } },
        argon: null
      }
    };

    const reader = createUsageAnalyticsReader({ getDatabaseSync: () => DatabaseSync, cacheFile: null, ledgerFile });
    const res = await reader.getUsageAnalytics(tmpDir, { range: 'today', nowMs, quota: quotaSnap });
    assert.ok(res.weeklyLedger, 'Local analytics response must include weeklyLedger');
    assert.equal(res.weeklyLedger.activePoolKey, 'gemini');

    // Gemini pool strictly splits around geminiStartMs (even though range='today'!)
    const gPool = res.weeklyLedger.pools.gemini;
    assert.equal(gPool.hasOfficialAnchor, true);
    assert.equal(gPool.current.anchorSource, 'official_quota');
    assert.equal(gPool.current.calls, 1);
    assert.equal(gPool.current.outTok, 1000);
    assert.equal(gPool.current.poolUsedPct, 69);
    assert.equal(gPool.current.poolRemainingPct, 31);
    assert.equal(gPool.cycles[1].anchorSource, 'projected_from_anchor');
    assert.equal(gPool.cycles[1].calls, 1);
    assert.equal(gPool.cycles[1].outTok, 500);
    assert.equal(gPool.cycles[1].poolUsedPct, null);
    assert.equal(gPool.current.weightedDeltaPct, 100);

    // Claude pool strictly uses its own reset anchor and only includes Claude calls
    const cPool = res.weeklyLedger.pools.claude;
    assert.equal(cPool.current.calls, 1);
    assert.equal(cPool.current.outTok, 800);
    assert.equal(cPool.current.poolUsedPct, 46);

    // Jitter within ±10 minutes must update existing official cycle instead of creating duplicates
    reader.recordQuotaSnapshot({
      source: 'ls-daemon-json',
      fetchedAtMs: nowMs + 60000,
      pools: {
        gemini: { weekly: { resetAtMs: geminiResetMs + 3 * 60000, remainingPct: 29, usedPct: 71 } },
        claude: null,
        argon: null
      }
    }, nowMs + 60000);

    // Next week arrives -> previous official week closes and freezes archivedMetrics
    const nextWeekNowMs = geminiResetMs + 3600000;
    const nextGeminiResetMs = geminiResetMs + ONE_WEEK_MS;
    await reader.getUsageAnalytics(tmpDir, {
      range: '7d',
      nowMs: nextWeekNowMs,
      quota: {
        source: 'ls-daemon-json',
        fetchedAtMs: nextWeekNowMs,
        activePoolKey: 'gemini',
        pools: {
          gemini: { weekly: { resetAtMs: nextGeminiResetMs, remainingPct: 98, usedPct: 2 } },
          claude: { weekly: { resetAtMs: claudeResetMs + ONE_WEEK_MS, remainingPct: 100, usedPct: 0 } },
          argon: null
        }
      }
    });

    // Reload from disk with a fresh reader instance and verify persisted official cycles & frozen archivedMetrics
    const persistedRaw = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'));
    assert.equal(persistedRaw.version, WEEKLY_LEDGER_SCHEMA_VERSION);
    assert.equal(persistedRaw.pools.gemini.cycles.length, 2, 'Jitter should be deduplicated; only 2 weekly cycles stored');
    const closedCycle = persistedRaw.pools.gemini.cycles.find((c) => c.endMs === geminiResetMs);
    assert.ok(closedCycle?.archivedMetrics, 'Closed official cycle must freeze archivedMetrics');
    assert.equal(closedCycle.archivedMetrics.calls, 1);
    assert.equal(closedCycle.poolUsedPct, 71);

    // Offline fallback when quota is unavailable produces calendar_fallback without throwing
    const offlineReader = createUsageAnalyticsReader({ getDatabaseSync: () => DatabaseSync, cacheFile: null, ledgerFile: null });
    const offlineRes = await offlineReader.getUsageAnalytics(tmpDir, { range: '7d', nowMs, quota: null });
    assert.equal(offlineRes.weeklyLedger.pools.gemini.current.anchorSource, 'calendar_fallback');
    assert.equal(offlineRes.weeklyLedger.pools.gemini.current.poolUsedPct, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveModelPricingUsd & estimateRequestCostUsd apply official USD rates, promo date cutovers, and null for unknown models', () => {
  const beforeDec = Date.UTC(2026, 10, 30, 23, 59, 0);
  const onDec1 = Date.UTC(2026, 11, 1, 0, 0, 0);
  const beforeJan27 = Date.UTC(2026, 11, 31, 23, 59, 0);
  const onJan27 = Date.UTC(2027, 0, 1, 0, 0, 0);

  // Gemini 4 Carbon & Argon promo -> standard on Dec 1, 2026
  assert.deepEqual(resolveModelPricingUsd('Gemini 4 Carbon (High)', beforeDec), {
    in: 2.0, cacheWrite: 2.0, cacheRead: 0.1, out: 10.0, provider: 'google', tier: 'promo'
  });
  assert.deepEqual(resolveModelPricingUsd('Gemini 4 Carbon (High)', onDec1), {
    in: 4.0, cacheWrite: 4.0, cacheRead: 0.2, out: 20.0, provider: 'google', tier: 'standard'
  });
  assert.equal(resolveModelPricingUsd('gemini-4-argon', beforeDec).tier, 'promo');
  assert.equal(resolveModelPricingUsd('gemini-4-argon', onDec1).tier, 'standard');

  // Gemini 4 Neon & Hydrogen flat standard
  assert.equal(resolveModelPricingUsd('Gemini 4 Neon (Extra High)', onDec1).in, 3.0);
  assert.equal(resolveModelPricingUsd('Gemini 4 Neon (Extra High)', onDec1).out, 15.0);
  assert.equal(resolveModelPricingUsd('gemini-4-hydrogen-tiered-high', onDec1).in, 1.5);
  assert.equal(resolveModelPricingUsd('gemini-4-hydrogen-tiered-high', onDec1).cacheRead, 0.075);

  // Gemini 3.8 Flash promo -> standard on Jan 1, 2027
  assert.equal(resolveModelPricingUsd('Gemini 3.8 Flash (High)', beforeJan27).in, 0.75);
  assert.equal(resolveModelPricingUsd('Gemini 3.8 Flash (High)', onJan27).in, 1.5);

  // Newly added Gemini Helium, 3.5 Flash Lite, Orchestrator & OpenAI models
  assert.equal(canonicalModelFamily('Orchestrator (Neon)'), 'orchestrator-neon');
  assert.equal(canonicalModelFamily('Orchestrator (Carbon)'), 'orchestrator-carbon');
  assert.equal(canonicalModelFamily('Gemini Neon (High)'), 'gemini-4-neon');
  assert.equal(canonicalModelFamily('Gemini Carbon (High)'), 'gemini-4-carbon');
  assert.equal(canonicalModelFamily('Gemini Helium (Extra High)'), 'gemini-4-helium');
  assert.equal(canonicalModelFamily('gemini-helium-tiered-xhigh'), 'gemini-4-helium');
  assert.equal(canonicalModelFamily('GPT-6.3 Astra'), 'gpt-6-3-astra');
  assert.equal(resolveModelPricingUsd('Gemini Neon (High)', onDec1).in, 3.0);
  assert.equal(resolveModelPricingUsd('Gemini Carbon (High)', onDec1).in, 4.0);

  assert.deepEqual(resolveModelPricingUsd('gemini-4-helium', onDec1), {
    in: 1.5, cacheWrite: 1.5, cacheRead: 0.075, out: 7.5, provider: 'google', tier: 'standard'
  });
  assert.deepEqual(resolveModelPricingUsd('gemini-helium-tiered-xhigh', onDec1), {
    in: 1.5, cacheWrite: 1.5, cacheRead: 0.075, out: 7.5, provider: 'google', tier: 'standard'
  });
  assert.deepEqual(resolveModelPricingUsd('gemini-3.5-flash-lite', onDec1), {
    in: 0.3, cacheWrite: 0.3, cacheRead: 0.03, out: 2.5, provider: 'google', tier: 'standard'
  });
  assert.deepEqual(resolveModelPricingUsd('Orchestrator (Neon)', onDec1), {
    in: 3.0, cacheWrite: 3.0, cacheRead: 0.15, out: 15.0, provider: 'google', tier: 'standard'
  });
  assert.deepEqual(resolveModelPricingUsd('Orchestrator (Carbon)', beforeDec), {
    in: 2.0, cacheWrite: 2.0, cacheRead: 0.1, out: 10.0, provider: 'google', tier: 'promo'
  });
  assert.deepEqual(resolveModelPricingUsd('Orchestrator (Carbon)', onDec1), {
    in: 4.0, cacheWrite: 4.0, cacheRead: 0.2, out: 20.0, provider: 'google', tier: 'standard'
  });
  assert.deepEqual(resolveModelPricingUsd('GPT-6.3 Astra', onDec1), {
    in: 4.0, cacheWrite: 4.0, cacheRead: 0.2, out: 20.0, provider: 'openai', tier: 'standard'
  });
  assert.deepEqual(resolveModelPricingUsd('gpt-5.4', onDec1), {
    in: 2.5, cacheWrite: 2.5, cacheRead: 0.25, out: 15.0, provider: 'openai', tier: 'standard'
  });
  assert.deepEqual(resolveModelPricingUsd('gemini-helium-tiered-preview', onDec1), {
    in: 1.5, cacheWrite: 1.5, cacheRead: 0.075, out: 7.5, provider: 'google', tier: 'standard'
  });
  assert.deepEqual(resolveModelPricingUsd('gpt-5-mini-high-20261001', onDec1), {
    in: 0.25, cacheWrite: 0.25, cacheRead: 0.025, out: 2.0, provider: 'openai', tier: 'standard'
  });
  assert.deepEqual(resolveModelPricingUsd('gpt-oss-120b', onDec1), {
    in: 0.15, cacheWrite: 0.15, cacheRead: 0.075, out: 0.6, provider: 'openai', tier: 'standard'
  });

  // Claude 5.5 family
  assert.deepEqual(resolveModelPricingUsd('Claude Opus 5.5 (Medium)', onDec1), {
    in: 4.0, cacheWrite: 5.0, cacheRead: 0.2, out: 20.0, provider: 'anthropic', tier: 'standard'
  });
  assert.deepEqual(resolveModelPricingUsd('claude-sonnet-5-5-20260901', onDec1), {
    in: 2.0, cacheWrite: 2.5, cacheRead: 0.1, out: 10.0, provider: 'anthropic', tier: 'standard'
  });

  // Unknown models never fall back to fabricated prices
  assert.equal(resolveModelPricingUsd('Mystery-Model-9000', onDec1), null);
  assert.equal(estimateRequestCostUsd({ model: 'Mystery-Model-9000', inTok: 100000, outTok: 50000 }), null);

  // Exact USD calculation: 1M in ($3) + 1M cacheRead ($0.15) + 1M out ($15) = $18.15
  const neonCost = estimateRequestCostUsd({
    model: 'Gemini 4 Neon (Extra High)',
    ms: onDec1,
    inTok: 1_000_000,
    cacheRead: 1_000_000,
    outTok: 1_000_000
  });
  assert.ok(Math.abs(neonCost - 18.15) < 1e-9);
});

test('getUsageAnalytics aggregates USD estimates across KPIs, distributions, logs, weekly ledger, and tracks unpriced models', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-ua-cost-test-'));
  const ONE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;
  const geminiResetMs = Date.UTC(2026, 11, 13, 1, 0, 0);
  const geminiStartMs = geminiResetMs - ONE_WEEK_MS;
  const nowMs = Date.UTC(2026, 11, 9, 12, 0, 0);

  try {
    const cid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    createConvDb(path.join(tmpDir, `${cid}.db`), {
      createdMs: geminiStartMs - 120000,
      projectId: 'proj-cost',
      steps: [
        { idx: 1, type: 15, ms: geminiStartMs - 60000 }, // previous week
        { idx: 2, type: 15, ms: nowMs - 3600000 },       // current week Neon
        { idx: 3, type: 15, ms: nowMs - 1800000 },       // current week Claude Opus 5.5 (no cacheWrite)
        { idx: 4, type: 15, ms: nowMs - 600000 }         // current week unpriced model
      ],
      gens: [
        {
          idx: 0,
          maxStepIdx: 1,
          displayModel: 'Gemini 4 Neon (Extra High)',
          modelId: 'gemini-4-neon',
          inTok: 100000,
          outTok: 10000,
          cacheRead: 0,
          ttftSec: 2,
          streamSec: 2
        },
        {
          idx: 1,
          maxStepIdx: 2,
          displayModel: 'Gemini 4 Neon (Extra High)',
          modelId: 'gemini-4-neon',
          inTok: 200000,
          outTok: 20000,
          cacheRead: 1000000,
          ttftSec: 2,
          streamSec: 2
        },
        {
          idx: 2,
          maxStepIdx: 3,
          displayModel: 'Claude Opus 5.5 (Medium)',
          modelId: 'claude-opus-5-5-medium',
          inTok: 100000,
          outTok: 10000,
          cacheRead: 500000,
          ttftSec: 2,
          streamSec: 2
        },
        {
          idx: 3,
          maxStepIdx: 4,
          displayModel: 'Experimental-Unpriced-X',
          modelId: 'experimental-unpriced-x',
          inTok: 50000,
          outTok: 5000,
          cacheRead: 0,
          ttftSec: 1,
          streamSec: 1
        }
      ]
    });

    const reader = createUsageAnalyticsReader({ getDatabaseSync: () => DatabaseSync, cacheFile: null, ledgerFile: null });
    const res = await reader.getUsageAnalytics(tmpDir, {
      range: '7d',
      nowMs,
      quota: {
        source: 'ls-daemon-json',
        fetchedAtMs: nowMs,
        activePoolKey: 'gemini',
        pools: {
          gemini: { weekly: { resetAtMs: geminiResetMs, remainingPct: 40, usedPct: 60 } },
          claude: { weekly: { resetAtMs: geminiResetMs, remainingPct: 80, usedPct: 20 } },
          argon: null
        }
      }
    });

    // Current 7d includes idx 0 (Dec 6 00:59 UTC), idx 1, idx 2, idx 3:
    // idx 0 Neon: (0.1*3 + 0.01*15) = $0.45
    // idx 1 Neon: (0.2*3 + 1.0*0.15 + 0.02*15) = 0.6 + 0.15 + 0.3 = $1.05
    // idx 2 Opus 5.5: (0.1*4 + 0.5*0.2 + 0.01*20) = 0.4 + 0.1 + 0.2 = $0.70
    // idx 3 unpriced -> null
    assert.equal(res.kpis.estCostUsd, 2.2);
    assert.equal(res.kpis.pricedCalls, 3);
    assert.equal(res.kpis.unpricedCalls, 1);
    assert.deepEqual(res.kpis.unpricedModels, ['Experimental-Unpriced-X']);
    assert.equal(res.kpis.hasClaudeNoCacheWrite, true);

    const neonDist = res.distributions.model.find((m) => m.key === 'Gemini 4 Neon');
    const opusDist = res.distributions.model.find((m) => m.key === 'Claude Opus 5.5');
    const unpricedDist = res.distributions.model.find((m) => m.key === 'Experimental-Unpriced-X');
    assert.equal(neonDist.estCostUsd, 1.5);
    assert.equal(opusDist.estCostUsd, 0.7);
    assert.equal(unpricedDist.estCostUsd, null);
    assert.equal(unpricedDist.unpricedCalls, 1);

    const unpricedLog = res.logs.items.find((l) => l.model === 'Experimental-Unpriced-X');
    const opusLog = res.logs.items.find((l) => l.model === 'Claude Opus 5.5');
    assert.equal(unpricedLog.estCostUsd, null);
    assert.equal(opusLog.estCostUsd, 0.7);

    // Weekly ledger splits idx 0 ($0.45) to previous week and idx 1 ($1.05) to current week -> +133.3%
    const gPool = res.weeklyLedger.pools.gemini;
    assert.equal(gPool.current.estCostUsd, 1.05);
    assert.equal(gPool.cycles[1].estCostUsd, 0.45);
    assert.equal(gPool.current.costDeltaPct, 133.3);
    assert.equal(gPool.current.models[0].estCostUsd, 1.05);

    const cPool = res.weeklyLedger.pools.claude;
    assert.equal(cPool.current.estCostUsd, 0.7);
    assert.equal(cPool.current.hasClaudeNoCacheWrite, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
