/**
 * tests/unified-snapshot.test.mjs — End-to-End SQLite -> UnifiedTelemetrySnapshot & Sidecar i18n Bundle Tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const { DatabaseSync } = await import('node:sqlite');
const { createMetricsReader } = await import('../core/daemon/sqlite-metrics.mjs');
const { buildComposition } = await import('../core/daemon/telemetry-renderer.mjs');
const { buildSidecarI18nScript } = await import('../core/daemon/paths.mjs');
const { parseHostContextUsage } = await import('../core/daemon/quota-client.mjs');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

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

function fieldVarint(fn, val) {
  return Buffer.concat([encodeVarint((fn << 3) | 0), encodeVarint(val)]);
}

function fieldBytes(fn, bufOrStr) {
  const buf = Buffer.isBuffer(bufOrStr) ? bufOrStr : Buffer.from(String(bufOrStr), 'utf8');
  return Buffer.concat([encodeVarint((fn << 3) | 2), encodeVarint(buf.length), buf]);
}

function encodeTimestamp(ms) {
  const sec = Math.floor(ms / 1000);
  const nanos = (ms % 1000) * 1e6;
  return Buffer.concat([fieldVarint(1, sec), fieldVarint(2, nanos)]);
}

function encodeStepMeta(startMs, completedMs = 0) {
  const parts = [fieldBytes(1, encodeTimestamp(startMs))];
  if (completedMs > 0) parts.push(fieldBytes(8, encodeTimestamp(completedMs)));
  return Buffer.concat(parts);
}

function encodeGenRow({ inTok, outTok, cacheWrite = 0, cacheRead = 0, thinkTok = 0, respTok = 0, estCtx = 0, maxCtx = 200000, ttftSec = 1, streamSec = 2, model = 'Gemini 4 Carbon (High)', stepIdx = 1 }) {
  const usage = Buffer.concat([
    fieldVarint(2, inTok),
    fieldVarint(3, outTok),
    fieldVarint(4, cacheWrite),
    fieldVarint(5, cacheRead),
    fieldVarint(9, thinkTok),
    fieldVarint(10, respTok)
  ]);
  const ctxParts = [fieldVarint(4, maxCtx)];
  if (estCtx > 0) ctxParts.push(fieldVarint(1, estCtx));
  const chatStart = fieldBytes(10, Buffer.concat(ctxParts));
  const ttft = Buffer.concat([fieldVarint(1, Math.floor(ttftSec)), fieldVarint(2, Math.round((ttftSec % 1) * 1e9))]);
  const stream = Buffer.concat([fieldVarint(1, Math.floor(streamSec)), fieldVarint(2, Math.round((streamSec % 1) * 1e9))]);
  const chat = Buffer.concat([
    fieldBytes(4, usage),
    fieldBytes(9, chatStart),
    fieldBytes(11, ttft),
    fieldBytes(12, stream),
    fieldBytes(21, model)
  ]);
  return Buffer.concat([fieldBytes(1, chat), fieldVarint(2, stepIdx)]);
}

test('createMetricsReader produces complete UnifiedTelemetrySnapshot with stepBuckets, toolDurationMs, P50 TTFT, host-8cat & sqlite-fallback', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-snap-test-'));
  try {
    const cid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const dbPath = path.join(tmpDir, `${cid}.db`);
    const nowMs = Date.now();
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, error_details BLOB, step_payload BLOB, metadata BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, size INTEGER, data BLOB);
    `);

    const insertStep = db.prepare('INSERT INTO steps VALUES (?, ?, ?, NULL, NULL, ?)');
    // Turn 1: user(14), planner(15), two overlapping tools(132), compaction(23), system(101)
    insertStep.run(1, 14, 3, encodeStepMeta(nowMs - 20000));
    insertStep.run(2, 15, 3, encodeStepMeta(nowMs - 19000));
    insertStep.run(3, 132, 3, encodeStepMeta(nowMs - 18000, nowMs - 16500)); // 1500ms
    insertStep.run(4, 132, 3, encodeStepMeta(nowMs - 17000, nowMs - 15000)); // overlaps -> union = 3000ms
    insertStep.run(5, 23, 3, encodeStepMeta(nowMs - 14000));
    insertStep.run(6, 101, 3, encodeStepMeta(nowMs - 13000));
    // Turn 2: user(14), planner(15)
    insertStep.run(7, 14, 3, encodeStepMeta(nowMs - 10000));
    insertStep.run(8, 15, 3, encodeStepMeta(nowMs - 8000));

    const row0 = encodeGenRow({
      inTok: 4000,
      outTok: 400,
      cacheWrite: 1000,
      cacheRead: 15000,
      thinkTok: 150,
      respTok: 250,
      estCtx: 20000,
      maxCtx: 200000,
      ttftSec: 0.6,
      streamSec: 2.0,
      stepIdx: 2
    });
    const row1 = encodeGenRow({
      inTok: 6000,
      outTok: 600,
      cacheWrite: 0,
      cacheRead: 174000,
      thinkTok: 200,
      respTok: 400,
      estCtx: 182000,
      maxCtx: 200000,
      ttftSec: 1.4,
      streamSec: 4.0,
      stepIdx: 8
    });
    const insertGen = db.prepare('INSERT INTO gen_metadata VALUES (?, ?, ?)');
    insertGen.run(0, row0.length, row0);
    insertGen.run(1, row1.length, row1);
    db.close();

    const reader = createMetricsReader({
      getDatabaseSync: () => DatabaseSync,
      getConfig: () => ({ manualContextLimit: 0, fallbackContextLimit: 256000 })
    });

    // 1. Without hostContext -> honest sqlite-fallback
    const fallbackSnap = reader.parseConversationMetrics(cid, tmpDir, { nowMs });
    assert.equal(fallbackSnap.hasData, true);
    assert.equal(fallbackSnap.session.id, cid);
    assert.equal(fallbackSnap.session.model, 'Gemini 4 Carbon (High)');
    assert.equal(fallbackSnap.session.status, 'ready');
    assert.equal(fallbackSnap.session.compactionCount, 1);
    assert.equal(fallbackSnap.session.rounds, 2);
    assert.equal(fallbackSnap.session.steps, 8);
    assert.equal(fallbackSnap.session.contextUsed, 182000);
    assert.equal(fallbackSnap.session.contextLimit, 200000);
    assert.equal(fallbackSnap.session.contextPct, 91);
    assert.equal(fallbackSnap.session.contextLevel, 'critical');
    assert.deepEqual(
      fallbackSnap.session.stepBuckets.map((b) => [b.key, b.count]),
      [
        ['user', 2],
        ['planner', 2],
        ['tool', 2],
        ['compaction', 1],
        ['other', 1]
      ]
    );
    assert.equal(fallbackSnap.session.composition.mode, 'sqlite-fallback');
    assert.ok(fallbackSnap.session.composition.items.some((it) => it.key === 'cacheRead' && it.tokens === 174000));
    assert.deepEqual(fallbackSnap.session.contextTrend, [20000, 182000]);

    assert.equal(fallbackSnap.speed.latestDecodeTps, 150);
    assert.equal(fallbackSnap.speed.sessionDecodeTps, 166.7);
    assert.equal(fallbackSnap.speed.e2eTps, 125);
    assert.equal(fallbackSnap.speed.ttftLatestMs, 1400);
    assert.equal(fallbackSnap.speed.ttftP50Ms, 1000);
    assert.equal(fallbackSnap.speed.peakDecodeTps, 200);
    assert.equal(fallbackSnap.speed.toolDurationMs, 3000);
    assert.deepEqual(fallbackSnap.speed.samples, [153.8, 111.1]);

    assert.equal(fallbackSnap.tokens.uncachedInput, 10000);
    assert.equal(fallbackSnap.tokens.cacheWrite, 1000);
    assert.equal(fallbackSnap.tokens.cacheRead, 189000);
    assert.equal(fallbackSnap.tokens.inputAll, 200000);
    assert.equal(fallbackSnap.tokens.output, 1000);
    assert.equal(fallbackSnap.tokens.totalTokens, 201000);
    assert.equal(fallbackSnap.tokens.cacheHitRate, 94.5);
    assert.equal(fallbackSnap.tokens.todayTotal, 201000);
    assert.equal(fallbackSnap.tokens.monthTotal, 201000);

    assert.equal(fallbackSnap.turns.length, 2);
    assert.equal(fallbackSnap.turns[0].turnIndex, 1);
    assert.equal(fallbackSnap.turns[0].stepCount, 1);
    assert.equal(fallbackSnap.turns[1].turnIndex, 2);
    assert.equal(fallbackSnap.turns[1].contextLevel, 'critical');

    // 2. With hostContext -> authoritative host-8cat mode
    const hostContext = parseHostContextUsage({
      contextWindowUsage: {
        estimatedTokensUsed: 160000,
        maxContextTokens: 200000,
        tokenGroups: [
          { name: 'System Prompt', type: 'TOKEN_TYPE_SYSTEM_PROMPT', numTokens: 8000 },
          { name: 'Tools', type: 'TOKEN_TYPE_TOOLS', numTokens: 12000 },
          { name: 'Chat Messages', type: 'TOKEN_TYPE_CHAT_MESSAGES', numTokens: 140000 }
        ]
      }
    });
    const hostSnap = reader.parseConversationMetrics(cid, tmpDir, { nowMs, hostContext });
    assert.equal(hostSnap.session.composition.mode, 'host-8cat');
    assert.equal(hostSnap.session.contextUsed, 160000);
    assert.equal(hostSnap.session.contextPct, 80);
    assert.equal(hostSnap.session.contextLevel, 'warning');
    assert.deepEqual(
      hostSnap.session.composition.items.map((it) => [it.key, it.tokens]),
      [
        ['systemPrompt', 8000],
        ['tools', 12000],
        ['chatMessages', 140000]
      ]
    );

    // 3. sqlite-fallback with aggregate outTok > 0 when thinkTok & respTok are not split
    const unsplitOutComp = buildComposition({
      hostContext: null,
      latestGen: { inTok: 1200, cacheRead: 8800, cacheWrite: 0, thinkTok: 0, respTok: 0, outTok: 650 },
      contextUsed: 10000,
      contextLimit: 200000
    });
    assert.equal(unsplitOutComp.mode, 'sqlite-fallback');
    assert.deepEqual(
      unsplitOutComp.items.map((it) => [it.key, it.label, it.tokens]),
      [
        ['uncachedInput', '新增输入', 1200],
        ['cacheRead', '缓存读取', 8800],
        ['output', '模型输出', 650]
      ]
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('buildSidecarI18nScript translates sub-frame DOM, sets __ag_i18n_patch_version, and restores cleanly when disabled', () => {
  const engineSrc = fs.readFileSync(path.join(ROOT_DIR, 'core', 'runtime', '60-i18n-engine.js'), 'utf8');

  const textNode = { nodeType: 3, nodeValue: 'Settings', parentElement: null };
  const btnEl = {
    nodeType: 1,
    tagName: 'BUTTON',
    isConnected: true,
    attributes: new Map([['title', 'Settings']]),
    textContent: 'Settings',
    matches: () => false,
    closest: () => null,
    getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; },
    setAttribute(k, v) { this.attributes.set(k, String(v)); },
    hasAttribute(k) { return this.attributes.has(k); },
    removeAttribute(k) { this.attributes.delete(k); },
    querySelectorAll: () => []
  };
  textNode.parentElement = btnEl;

  const nodes = [btnEl, textNode];
  let treeWalkerCalls = 0;
  const fakeDoc = {
    body: {
      nodeType: 1,
      tagName: 'BODY',
      isConnected: true,
      matches: () => false,
      closest: () => null,
      querySelectorAll: () => [btnEl]
    },
    createTreeWalker(_root, whatToShow, filter) {
      treeWalkerCalls += 1;
      const list = whatToShow === 4 ? [textNode] : nodes;
      let idx = -1;
      return {
        currentNode: null,
        nextNode() {
          while (++idx < list.length) {
            const node = list[idx];
            const accepted = filter?.acceptNode ? filter.acceptNode(node) : 1;
            if (accepted === 1) {
              this.currentNode = node;
              return true;
            }
          }
          return false;
        }
      };
    }
  };

  const sandbox = {
    document: fakeDoc,
    location: { protocol: 'plugin:', hostname: 'custom-sidecar--panel-57126', href: 'plugin://custom-sidecar--panel-57126/' },
    Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 },
    NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 },
    MutationObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: (fn) => { fn(); return 1; },
    cancelAnimationFrame() {},
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout() {},
    addEventListener() {},
    removeEventListener() {}
  };
  sandbox.window = sandbox;
  sandbox.top = {}; // Simulate non-Swarm child iframe (window.top !== window)!
  vm.createContext(sandbox);

  const enableScript = buildSidecarI18nScript(engineSrc, {
    version: '1.4.0-test',
    enabled: true,
    i18nDict: { Settings: '设置' },
    modules: { i18n: true },
    selectors: {}
  });
  vm.runInContext(enableScript, sandbox);
  assert.equal(sandbox.__ag_i18n_patch_version, '1.4.0-test');
  assert.equal(treeWalkerCalls, 1, 'buildSidecarI18nScript must scan document.body once instead of double-scanning');
  assert.equal(textNode.nodeValue, '设置');
  assert.equal(btnEl.getAttribute('title'), '设置');

  // Verify deferred DOMContentLoaded mount when document.body is initially null (new-doc script)
  let dclHandler = null;
  const deferredDoc = {
    body: null,
    createTreeWalker: fakeDoc.createTreeWalker
  };
  const deferredSandbox = {
    document: deferredDoc,
    location: sandbox.location,
    Node: sandbox.Node,
    NodeFilter: sandbox.NodeFilter,
    MutationObserver: sandbox.MutationObserver,
    requestAnimationFrame: sandbox.requestAnimationFrame,
    cancelAnimationFrame: sandbox.cancelAnimationFrame,
    setTimeout: sandbox.setTimeout,
    clearTimeout: sandbox.clearTimeout,
    addEventListener(type, fn) { if (type === 'DOMContentLoaded') dclHandler = fn; },
    removeEventListener() {}
  };
  deferredSandbox.window = deferredSandbox;
  deferredSandbox.top = {};
  vm.createContext(deferredSandbox);
  vm.runInContext(enableScript, deferredSandbox);
  assert.equal(
    deferredSandbox.__ag_i18n_patch_version,
    undefined,
    'must not set __ag_i18n_patch_version before document.body is ready'
  );
  assert.equal(typeof dclHandler, 'function');
  deferredDoc.body = fakeDoc.body;
  dclHandler();
  assert.equal(deferredSandbox.__ag_i18n_patch_version, '1.4.0-test');

  const disableScript = buildSidecarI18nScript(engineSrc, {
    version: '1.4.0-test',
    enabled: true,
    i18nDict: {},
    modules: { i18n: false },
    selectors: {}
  });
  vm.runInContext(disableScript, sandbox);
  assert.equal(sandbox.__ag_i18n_patch_version, '1.4.0-test-off');
  assert.equal(textNode.nodeValue, 'Settings');
  assert.equal(btnEl.getAttribute('title'), 'Settings');
});

test('createMetricsReader retains pendingKind=tool when an active background tool step precedes a DONE interim PLANNER_RESPONSE in the same turn', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-bgstep-test-'));
  try {
    const cid = 'bbbbbbbb-cccc-dddd-eeee-ffffffffffff';
    const dbPath = path.join(tmpDir, `${cid}.db`);
    const nowMs = Date.now();
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, error_details BLOB, step_payload BLOB, metadata BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, size INTEGER, data BLOB);
    `);

    const insertStep = db.prepare('INSERT INTO steps VALUES (?, ?, ?, NULL, NULL, ?)');
    // Earlier turn with a stale running tool step (must be ignored once a new user turn begins)
    insertStep.run(1, 14, 3, encodeStepMeta(nowMs - 60000));
    insertStep.run(2, 132, 2, encodeStepMeta(nowMs - 55000));
    insertStep.run(3, 15, 3, encodeStepMeta(nowMs - 50000));
    // Current turn: user(14) -> planner(15) -> background tool(132, status=2 RUNNING) -> interim planner(15, status=3 DONE)
    insertStep.run(10, 14, 3, encodeStepMeta(nowMs - 20000));
    insertStep.run(11, 15, 3, encodeStepMeta(nowMs - 18000));
    insertStep.run(12, 132, 2, encodeStepMeta(nowMs - 15000)); // still RUNNING in background
    insertStep.run(13, 15, 3, encodeStepMeta(nowMs - 10000)); // interim reply "完成后立刻汇报"

    const row0 = encodeGenRow({ inTok: 1000, outTok: 200, estCtx: 2000, stepIdx: 11 });
    const row1 = encodeGenRow({ inTok: 1200, outTok: 80, estCtx: 2400, stepIdx: 13 });
    const insertGen = db.prepare('INSERT INTO gen_metadata VALUES (?, ?, ?)');
    insertGen.run(0, row0.length, row0);
    insertGen.run(1, row1.length, row1);

    const reader = createMetricsReader({
      getDatabaseSync: () => DatabaseSync,
      getConfig: () => ({ manualContextLimit: 0, fallbackContextLimit: 256000 })
    });

    const snapDuringBg = reader.parseConversationMetrics(cid, tmpDir, { nowMs });
    assert.equal(snapDuringBg.status.pendingKind, 'tool');
    assert.equal(snapDuringBg.status.pendingStepIdx, 12);
    assert.equal(snapDuringBg.session.status, 'running');

    // A completed checkpoint in the same user turn must not hide the still-active tool.
    insertStep.run(14, 23, 3, encodeStepMeta(nowMs - 5000));
    const snapAfterCheckpoint = reader.parseConversationMetrics(cid, tmpDir, { nowMs, rawDbSig: 'checkpoint' });
    assert.equal(snapAfterCheckpoint.status.pendingKind, 'tool');
    assert.equal(snapAfterCheckpoint.status.pendingStepIdx, 12);
    assert.equal(snapAfterCheckpoint.session.status, 'running');

    // Once background task finishes (status=3), stale step 2 from previous turn must NOT keep pendingKind active
    db.prepare('UPDATE steps SET status = 3 WHERE idx = 12').run();
    const snapAfterBg = reader.parseConversationMetrics(cid, tmpDir, { nowMs: nowMs + 5000, rawDbSig: 'after-bg' });
    assert.equal(snapAfterBg.status.pendingKind, 'idle');
    assert.equal(snapAfterBg.session.status, 'ready');
    db.close();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
