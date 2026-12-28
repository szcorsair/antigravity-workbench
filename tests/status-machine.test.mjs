/**
 * tests/status-machine.test.mjs — Unit tests evaluating core/runtime/30 & 40 state machine via node:vm
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

function loadPureRuntimeHelpers(ctx = {}) {
  const part30 = fs.readFileSync(path.join(ROOT_DIR, 'core', 'runtime', '30-antigravity-probe.js'), 'utf8');
  const part40 = fs.readFileSync(path.join(ROOT_DIR, 'core', 'runtime', '40-status-machine.js'), 'utf8');
  vm.createContext(ctx);
  vm.runInContext(
    part30 +
      '\n' +
      part40 +
      '\nthis.__exports = { cleanModelLabel, getSelectedModelLabel, normalizeModelMatchKey, isSupersededStepError, selectBestLoadingText, countActiveNonDaemonBackgroundTasks, countActivePendingAgentMessages, findProbeReduxStore, readLiveCascadeRuntimeState, WAIT_DEFAULTS, fmtWaitDuration, isUserCancelError, escapeStatusHtml, computeStatusSnapshot };',
    ctx
  );
  return ctx.__exports;
}

const {
  cleanModelLabel,
  getSelectedModelLabel,
  normalizeModelMatchKey,
  isSupersededStepError,
  selectBestLoadingText,
  countActiveNonDaemonBackgroundTasks,
  countActivePendingAgentMessages,
  fmtWaitDuration,
  isUserCancelError,
  computeStatusSnapshot
} = loadPureRuntimeHelpers();

const NOW = 1_700_000_000_000;

test('Part 30 helpers normalize model labels, detect superseded step errors, and prioritize retry text', () => {
  assert.equal(normalizeModelMatchKey('Gemini 4 Hydrogen Extra'), normalizeModelMatchKey('Gemini 4 Hydrogen (XHigh)'));
  assert.equal(normalizeModelMatchKey('Gemini 4 Neon Extra High'), normalizeModelMatchKey('Gemini 4 Neon (XHigh)'));
  assert.equal(normalizeModelMatchKey('Gemini 4 Neon Extra High'), normalizeModelMatchKey('Gemini 4 Neon (Extra High)'));
  assert.equal(
    cleanModelLabel('Model, current: Gemini 4 Neon Extra High, Model cannot be changed while the agent is running'),
    'Gemini 4 Neon Extra High'
  );
  assert.equal(
    cleanModelLabel('模型，当前：Gemini 4 Neon Extra High（智能体运行期间无法切换模型）'),
    'Gemini 4 Neon Extra High'
  );
  assert.equal(
    normalizeModelMatchKey('Gemini 4 Neon Extra High, Model cannot be changed while the agent is running'),
    normalizeModelMatchKey('Gemini 4 Neon (Extra High)')
  );
  assert.equal(
    isSupersededStepError({
      lastStepType: 15,
      stepsTail: [{ type: 15, status: 3 }],
      totalStepsLen: 20,
      errorId: 'conv-uuid-12'
    }),
    true
  );
  assert.equal(
    isSupersededStepError({
      lastStepType: 17,
      stepsTail: [{ type: 17, status: 7 }],
      totalStepsLen: 13,
      errorId: 'conv-uuid-12'
    }),
    false
  );
  assert.equal(
    selectBestLoadingText(['Thinking...', 'Model unavailable, retrying in 13s (attempt 6/9)']),
    'Model unavailable, retrying in 13s (attempt 6/9)'
  );
});

test('Idle state stays steady blue even when fullyIdle is false after DONE turn', () => {
  const snap = computeStatusSnapshot({
    now: NOW,
    st: { pendingKind: 'llm', lastModelLabel: 'Gemini 4 Hydrogen (XHigh)' },
    live: {
      matched: true,
      hasProvider: true,
      aspStatus: 1,
      effRunStatus: 1,
      fullyIdle: false,
      hasTrajectory: true,
      execCase: '',
      loadingText: '',
      stopBtnActive: false
    },
    lastHb: NOW - 2000,
    visibleSince: NOW - 60000,
    curModel: 'Gemini 4 Hydrogen Extra'
  });
  assert.equal(snap.visualState, 'idle');
  assert.equal(snap.isExecuting, false);
  assert.equal(snap.chipText, '');
  assert.ok(snap.dotTitle.startsWith('会话状态：就绪'));
});

test('Active execution pulses blue during normal generation and compacting', () => {
  const runSnap = computeStatusSnapshot({
    now: NOW,
    st: { pendingKind: 'llm' },
    live: { matched: true, hasProvider: true, hasTrajectory: true, effRunStatus: 2, stopBtnActive: true },
    waitSec: 12,
    lastHb: NOW - 1000
  });
  assert.equal(runSnap.visualState, 'running');
  assert.equal(runSnap.chipText, '新步执行中...');
  assert.ok(runSnap.dotTitle.startsWith('会话状态：执行中'));

  const compactSnap = computeStatusSnapshot({
    now: NOW,
    st: { pendingKind: 'compact' },
    live: { matched: true, hasProvider: true, hasTrajectory: true, effRunStatus: 2 },
    waitSec: 25,
    lastHb: NOW - 1000
  });
  assert.equal(compactSnap.visualState, 'running');
  assert.equal(compactSnap.chipText, '正在压缩...');
});

test('Waiting >= 60s transitions to amber slow pulse and notes model switch cold prefill', () => {
  const snap = computeStatusSnapshot({
    now: NOW,
    st: { pendingKind: 'compact', lastModelLabel: 'Gemini 4 Hydrogen (XHigh)' },
    live: { matched: true, hasProvider: true, hasTrajectory: true, effRunStatus: 2 },
    waitSec: 75,
    lastHb: NOW - 1000,
    curModel: 'Gemini 4 Carbon (Medium)'
  });
  assert.equal(snap.visualState, 'slow');
  assert.equal(snap.chipClass, 'is-slow');
  assert.equal(snap.chipText, '压缩中 · 1m15s');
  assert.ok(snap.noteHtml.includes('无法复用原 KV 缓存'));
  assert.ok(snap.noteHtml.includes('Gemini 4 Hydrogen (Extra High)'));
  assert.ok(snap.noteHtml.includes('Gemini 4 Carbon (Medium)'));

  // Same model with Extra High vs legacy (XHigh) label and Antigravity 2.35.1 running-state aria suffix must NOT trigger false model-switch warning
  const sameModelSnap = computeStatusSnapshot({
    now: NOW,
    st: { pendingKind: 'llm', lastModelLabel: 'Gemini 4 Neon (XHigh)' },
    live: { matched: true, hasProvider: true, hasTrajectory: true, effRunStatus: 2 },
    waitSec: 120,
    lastHb: NOW - 1000,
    curModel: 'Gemini 4 Neon Extra High, Model cannot be changed while the agent is running'
  });
  assert.equal(sameModelSnap.visualState, 'slow');
  assert.ok(!sameModelSnap.noteHtml.includes('模型已切换'), 'Extra High + running-state suffix must match as the same model');
  assert.ok(!sameModelSnap.noteHtml.includes('Model cannot be changed'), 'running-state suffix must never leak into tooltip');
  assert.ok(sameModelSnap.noteHtml.includes('长上下文预填充或后端排队耗时较长'));
});

test('Model retry transitions to amber slow pulse with live countdown', () => {
  const snap = computeStatusSnapshot({
    now: NOW,
    st: { pendingKind: 'llm', pendingRetrying: true, retryReason: 'Model unavailable' },
    live: {
      matched: true,
      hasProvider: true,
      hasTrajectory: true,
      effRunStatus: 2,
      execCase: 'modelRequest',
      execAttempt: 6,
      execMaxAttempts: 9,
      execRetryAtMs: NOW + 13000,
      loadingText: 'Model unavailable, retrying in 13s (attempt 6/9)',
      stopBtnActive: true
    },
    lastHb: NOW - 1000
  });
  assert.equal(snap.visualState, 'slow');
  assert.equal(snap.isRetrying, true);
  assert.equal(snap.chipText, '重试连接中 · 13s');
  assert.ok(snap.noteHtml.includes('Model unavailable'));

  // Normal first-attempt modelRequest (attempt 0 or 1, no retryAt) and stale live step error must NOT false-trigger retry
  const normalModelReq = computeStatusSnapshot({
    now: NOW,
    st: { pendingKind: 'llm', pendingRetrying: false },
    live: {
      matched: true,
      hasProvider: true,
      hasTrajectory: true,
      effRunStatus: 2,
      execCase: 'modelRequest',
      execAttempt: 1,
      execMaxAttempts: 0,
      execRetryAtMs: 0,
      lastStepErrorMsg: 'previous tool step failed',
      loadingText: '',
      stopBtnActive: true
    },
    waitSec: 8,
    lastHb: NOW - 1000
  });
  assert.equal(normalModelReq.visualState, 'running');
  assert.equal(normalModelReq.isRetrying, false);
  assert.equal(normalModelReq.chipText, '新步执行中...');

  // Explicit attempt > 1 or future retryAt on modelRequest still triggers retry
  const retryByAttempt = computeStatusSnapshot({
    now: NOW,
    st: { pendingKind: 'llm', pendingRetrying: false },
    live: {
      matched: true,
      hasProvider: true,
      hasTrajectory: true,
      effRunStatus: 2,
      execCase: 'modelRequest',
      execAttempt: 2,
      execMaxAttempts: 5,
      execRetryAtMs: 0,
      stopBtnActive: true
    },
    lastHb: NOW - 1000
  });
  assert.equal(retryByAttempt.visualState, 'slow');
  assert.equal(retryByAttempt.isRetrying, true);
  assert.ok(retryByAttempt.noteHtml.includes('attempt 2/5'));
});

test('Unconnected stream escalates blue (<3s) -> amber (3s-11s) -> red (>=12s)', () => {
  const live = { matched: true, hasProvider: true, aspStatus: 0, hasTrajectory: false };
  const s2 = computeStatusSnapshot({ now: NOW, live, unconnSec: 2, lastHb: NOW });
  assert.equal(s2.visualState, 'idle');
  assert.equal(s2.shouldStartWaitTimer, true);

  const s5 = computeStatusSnapshot({ now: NOW, live, unconnSec: 5, lastHb: NOW });
  assert.equal(s5.visualState, 'slow');
  assert.equal(s5.chipText, '重连中 · 5s');

  const s14 = computeStatusSnapshot({ now: NOW, live, unconnSec: 14, lastHb: NOW });
  assert.equal(s14.visualState, 'error');
  assert.equal(s14.chipClass, 'is-error');
  assert.equal(s14.chipText, '未连接 · 14s');

  const homeSplash = computeStatusSnapshot({ now: NOW, live, hasConversation: false, unconnSec: 14, lastHb: NOW });
  assert.equal(homeSplash.visualState, 'idle');
  assert.equal(homeSplash.isStreamUnconnected, false);
});

test('Offline, real terminal error, and daemon timeout turn red while user cancellation stays idle', () => {
  const offline = computeStatusSnapshot({ now: NOW, navigatorOnline: false, lastHb: NOW });
  assert.equal(offline.visualState, 'error');
  assert.equal(offline.chipText, '网络离线');

  const canceled = computeStatusSnapshot({
    now: NOW,
    st: { pendingKind: 'idle', lastErrorMsg: 'context canceled' },
    lastHb: NOW
  });
  assert.equal(canceled.visualState, 'idle');

  const xssErr = computeStatusSnapshot({
    now: NOW,
    st: { pendingKind: 'idle', lastErrorMsg: '<img src=x onerror=alert(1)>' },
    lastHb: NOW
  });
  assert.equal(xssErr.visualState, 'error');
  assert.ok(!xssErr.noteHtml.includes('<img'));
  assert.ok(xssErr.noteHtml.includes('&lt;img'));

  const wakeGrace = computeStatusSnapshot({
    now: NOW,
    lastHb: NOW - 120000,
    visibleSince: NOW - 5000,
    documentHidden: false
  });
  assert.equal(wakeGrace.visualState, 'idle');

  const daemonDead = computeStatusSnapshot({
    now: NOW,
    lastHb: NOW - 120000,
    visibleSince: NOW - 30000,
    documentHidden: false
  });
  assert.equal(daemonDead.visualState, 'error');
  assert.equal(daemonDead.chipText, '后台断连');
  assert.equal(fmtWaitDuration(65), '1m05s');
  assert.equal(isUserCancelError('Cancelled by user'), true);
});

test('v2.40.0 Compacting hook timer text (EN and localized ZH) promotes running/slow state to compact kind', () => {
  const enCompact = computeStatusSnapshot({
    now: NOW,
    st: { pendingKind: 'idle' },
    live: { hasProvider: true, matched: true, aspStatus: 2, effRunStatus: 2, hasTrajectory: true, loadingText: 'Compacting · 39s' },
    waitSec: 39,
    lastHb: NOW
  });
  assert.equal(enCompact.visualState, 'running');
  assert.equal(enCompact.effKind, 'compact');
  assert.equal(enCompact.chipText, '正在压缩...');

  const zhSlowCompact = computeStatusSnapshot({
    now: NOW,
    st: { pendingKind: 'idle' },
    live: { hasProvider: true, matched: true, aspStatus: 2, effRunStatus: 2, hasTrajectory: true, loadingText: '正在压缩上下文 · 1 分钟 20 秒' },
    waitSec: 80,
    lastHb: NOW
  });
  assert.equal(zhSlowCompact.visualState, 'slow');
  assert.equal(zhSlowCompact.effKind, 'compact');
  assert.equal(zhSlowCompact.chipText, '压缩中 · 1m20s');
});

test('Active non-daemon background tasks and running subagents keep session running even when effRunStatus is IDLE (1)', () => {
  assert.equal(
    countActiveNonDaemonBackgroundTasks({
      backgroundTasks: [
        { taskSnapshot: { taskId: 'c/task-1', isDaemon: true } },
        { taskSnapshot: { taskId: 'c/task-2', isDaemon: false } }
      ]
    }),
    1
  );
  assert.equal(
    countActiveNonDaemonBackgroundTasks({
      backgroundTasks: [{ taskSnapshot: { taskId: 'c/task-daemon', isDaemon: true } }]
    }),
    0
  );

  // Non-daemon background task active after interim PLANNER_RESPONSE (effRunStatus=1, no stop button)
  const bgRunning = computeStatusSnapshot({
    now: NOW,
    st: { pendingKind: 'idle' },
    live: {
      matched: true,
      hasProvider: true,
      hasTrajectory: true,
      aspStatus: 1,
      effRunStatus: 1,
      fullyIdle: false,
      activeBgTaskCount: 1,
      hasActiveBackgroundTasks: true,
      hasBackgroundWork: true,
      stopBtnActive: false
    },
    waitSec: 14,
    lastHb: NOW - 1000
  });
  assert.equal(bgRunning.visualState, 'running');
  assert.equal(bgRunning.isExecuting, true);
  assert.equal(bgRunning.effKind, 'tool');
  assert.equal(bgRunning.chipText, '工具执行中...');

  // Running subagent keeps session running/slow even without stop button
  const subSlow = computeStatusSnapshot({
    now: NOW,
    st: { pendingKind: 'idle' },
    live: {
      matched: true,
      hasProvider: true,
      hasTrajectory: true,
      aspStatus: 1,
      effRunStatus: 1,
      fullyIdle: false,
      activeBgTaskCount: 0,
      hasRunningSubagents: true,
      hasBackgroundWork: true,
      stopBtnActive: false
    },
    waitSec: 70,
    lastHb: NOW - 1000
  });
  assert.equal(subSlow.visualState, 'slow');
  assert.equal(subSlow.effKind, 'tool');
  assert.equal(subSlow.chipText, '工具等待 · 1m10s');

  // Daemon-only task (activeBgTaskCount=0, hasBackgroundWork=false) stays idle
  const daemonOnly = computeStatusSnapshot({
    now: NOW,
    st: { pendingKind: 'tool' },
    live: {
      matched: true,
      hasProvider: true,
      hasTrajectory: true,
      aspStatus: 1,
      effRunStatus: 1,
      fullyIdle: false,
      activeBgTaskCount: 0,
      hasActiveBackgroundTasks: false,
      hasBackgroundWork: false,
      stopBtnActive: false
    },
    lastHb: NOW - 1000
  });
  assert.equal(daemonOnly.visualState, 'idle');
  assert.equal(daemonOnly.isExecuting, false);
});

test('v2.41.1 data-model-selected anchor, empty placeholder filtering, and official zh-CN Compacting support', () => {
  assert.equal(cleanModelLabel('选择模型，当前：Gemini 4 Neon Extra High'), 'Gemini 4 Neon Extra High');
  assert.equal(cleanModelLabel('No Model Selected'), '');
  assert.equal(cleanModelLabel('未选择模型'), '');
  assert.equal(cleanModelLabel('Choose model'), '');

  const fakeScope = (attrs) => ({
    querySelector: (sel) =>
      sel === '[data-testid="model-selector-trigger"]'
        ? {
            getAttribute: (name) => (Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null),
            innerText: attrs.innerText || ''
          }
        : null
  });
  assert.equal(
    getSelectedModelLabel(fakeScope({ 'data-model-selected': 'false', 'data-model-label': 'No Model Selected' })),
    '',
    'data-model-selected="false" must immediately return empty model label'
  );
  assert.equal(
    getSelectedModelLabel(fakeScope({ 'data-model-selected': 'true', 'data-model-label': 'Gemini 4 Neon Extra High' })),
    'Gemini 4 Neon Extra High'
  );

  // Official zh-CN translates Compacting as "正在压缩" (without "上下文")
  const officialZhCompact = computeStatusSnapshot({
    now: NOW,
    st: { pendingKind: 'idle' },
    live: {
      matched: true,
      hasProvider: true,
      hasTrajectory: true,
      aspStatus: 2,
      effRunStatus: 2,
      loadingText: '正在压缩 · 15s',
      stopBtnActive: true
    },
    waitSec: 15,
    lastHb: NOW - 1000
  });
  assert.equal(officialZhCompact.visualState, 'running');
  assert.equal(officialZhCompact.effKind, 'compact');
  assert.equal(officialZhCompact.chipText, '正在压缩...');
});

test('Live probe discovers Redux through context dependencies and cache, and recognizes official background signals', () => {
  const asp = { conversationId: 'cid', status: 1, fullyIdle: false, trajectorySlice: {} };
  const redux = { trajectorySummaries: { summaries: { cid: {} }, indexes: {} } };
  const store = { getState: () => redux };
  const box = {
    querySelector: () => null,
    __reactFiber$test: {
      memoizedProps: { value: { agentStateProvider: { getState: () => asp } } },
      return: {
        dependencies: {
          firstContext: {
            memoizedValue: { getState: () => asp },
            next: { memoizedValue: { store } }
          }
        }
      }
    }
  };
  const window = {};
  const document = { getElementById: () => box, querySelector: () => null, querySelectorAll: () => [] };
  const { findProbeReduxStore, readLiveCascadeRuntimeState } = loadPureRuntimeHelpers({
    window, document, SELECTORS: { inputBoxId: 'input' }
  });
  assert.equal(findProbeReduxStore(box), store);
  assert.equal(window.__ag_redux_store, store);
  delete box.__reactFiber$test.return;
  assert.equal(findProbeReduxStore(box), store);
  const read = () => readLiveCascadeRuntimeState('cid');
  assert.equal(read().hasBackgroundWork, false, 'Residual fullyIdle=false is insufficient');
  // Daemon-only background tasks keep backgroundTaskCount > 0 while notFullyIdle=false and not in active index
  redux.trajectorySummaries.summaries.cid = { status: 1, notFullyIdle: false, backgroundTaskCount: 1 };
  redux.trajectorySummaries.indexes = { byBackgroundTaskCount: { 1: { cid: true } } };
  assert.equal(read().activeBgTaskCount, 0);
  assert.equal(read().hasBackgroundWork, false);
  // Real non-daemon background task sets notFullyIdle=true (and/or indexes.active)
  redux.trajectorySummaries.summaries.cid = { status: 1, notFullyIdle: true, backgroundTaskCount: 3 };
  assert.equal(read().activeBgTaskCount, 3);
  assert.equal(read().hasBackgroundWork, true);
  redux.trajectorySummaries.summaries.cid = { notFullyIdle: true };
  assert.equal(read().hasBackgroundWork, true);
  redux.trajectorySummaries.summaries.cid = {};
  redux.trajectorySummaries.indexes = { active: { cid: true } };
  assert.equal(read().hasBackgroundWork, true);
  redux.trajectorySummaries.summaries.cid = { killed: true, notFullyIdle: true, backgroundTaskCount: 2 };
  assert.equal(read().hasBackgroundWork, false);
  redux.trajectorySummaries.indexes = {};
  asp.backgroundTasks = [{ taskSnapshot: { isDaemon: true } }];
  asp.backgroundCommands = [
    { isDaemon: true }, { isRunning: false },
    ...['done', 'completed', 'exited', 'failed', 'cancelled'].map(status => ({ status }))
  ];
  assert.equal(read().hasBackgroundWork, false);
  asp.backgroundCommands.push({ status: 'running' });
  assert.equal(read().activeBgTaskCount, 1);
  assert.equal(read().hasBackgroundWork, true);
});

test('Redux store discovery falls back to shallow root Fiber and degrades without browser globals', () => {
  const store = { getState: () => ({ trajectorySummaries: {} }) };
  const root = { __reactContainer$test: { child: { memoizedProps: { store } } } };
  const { findProbeReduxStore } = loadPureRuntimeHelpers({
    document: { querySelector: selector => selector === '#root' ? root : null }
  });
  assert.equal(findProbeReduxStore(null), store);
  assert.equal(loadPureRuntimeHelpers().findProbeReduxStore(null), null);
});

test('Low-priority/passive pendingAgentMessages and terminal backgroundTasks do not trigger false running state', () => {
  assert.equal(
    countActivePendingAgentMessages({
      fullyIdle: true,
      pendingAgentMessages: [{ priority: 3, content: 'even high priority ignored when fullyIdle=true' }]
    }),
    0
  );
  assert.equal(
    countActivePendingAgentMessages({
      fullyIdle: false,
      pendingAgentMessages: [
        { priority: 1, hideFromUser: true, content: 'canceled task notice (enum LOW)' },
        { priority: 'MESSAGE_PRIORITY_LOW', hideFromUser: true },
        { priority: 2, deliveryStrategy: 1 },
        { priority: 0, hideFromUser: true }
      ]
    }),
    0
  );
  assert.equal(
    countActivePendingAgentMessages({
      fullyIdle: false,
      pendingAgentMessages: [
        { priority: 1, hideFromUser: true },
        { priority: 3, content: 'high priority wakeup' }
      ]
    }),
    1
  );
  assert.equal(
    countActiveNonDaemonBackgroundTasks({
      backgroundTasks: [
        { taskSnapshot: { taskId: 'c/task-done', isDaemon: false }, step: { status: 3 } },
        { taskSnapshot: { taskId: 'c/task-canceled', isDaemon: false }, step: { status: 6 } },
        { taskSnapshot: { taskId: 'c/task-error', isDaemon: false }, step: { status: 7 } },
        { taskDetails: { isDaemon: true }, step: { status: 2 } },
        { taskSnapshot: { taskId: 'c/task-active', isDaemon: false }, step: { status: 2 } }
      ]
    }),
    1
  );

  // Real regression: completed conversation with leftover canceled-task low-priority pendingAgentMessage
  const asp = {
    conversationId: 'cid-done',
    status: 1,
    executorLoopStatus: 1,
    fullyIdle: true,
    trajectorySlice: {},
    backgroundTasks: [],
    pendingAgentMessages: [
      {
        id: 'msg-1',
        priority: 1,
        hideFromUser: true,
        content: 'Task id "cid-done/task-91" was canceled'
      }
    ]
  };
  const box = {
    querySelector: () => null,
    __reactFiber$test: {
      memoizedProps: { value: { agentStateProvider: { getState: () => asp } } }
    }
  };
  const { readLiveCascadeRuntimeState } = loadPureRuntimeHelpers({
    window: {},
    document: { getElementById: () => box, querySelector: () => null, querySelectorAll: () => [] },
    SELECTORS: { inputBoxId: 'input' }
  });
  const idleLive = readLiveCascadeRuntimeState('cid-done');
  assert.equal(idleLive.hasActiveBackgroundTasks, false);
  assert.equal(idleLive.hasBackgroundWork, false);

  // When genuinely waking up on a high-priority message (fullyIdle=false), keep active
  asp.fullyIdle = false;
  asp.pendingAgentMessages = [{ id: 'msg-2', priority: 3, content: 'Subagent finished' }];
  const wakingLive = readLiveCascadeRuntimeState('cid-done');
  assert.equal(wakingLive.hasActiveBackgroundTasks, true);
  assert.equal(wakingLive.hasBackgroundWork, true);
});
