/**
 * tests/scroll-position-healer.test.mjs — Conversation switch scroll-position healer regression tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

function createMockReduxStore(initialConversationState = {}) {
  let state = {
    conversation: {
      convoState: { type: 'idle' },
      deletingCascadeCounts: {},
      notFoundCascadeIds: [],
      scrollPositions: {},
      ...initialConversationState
    }
  };
  const listeners = new Set();
  const dispatched = [];

  const store = {
    dispatched,
    listeners,
    getState() {
      return state;
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    dispatch(action) {
      dispatched.push(action);
      if (action && action.type === 'conversation/setConversationScrollPosition') {
        const p = action.payload || {};
        const cid = p.cascadeId;
        const conv = state.conversation;
        if (
          cid &&
          Number.isFinite(p.scrollTop) &&
          Number.isFinite(p.firstStepIndex) &&
          Number.isFinite(p.totalStepsLength) &&
          !((conv.deletingCascadeCounts[cid] ?? 0) > 0) &&
          !conv.notFoundCascadeIds.includes(cid)
        ) {
          const nextSp = { ...conv.scrollPositions };
          delete nextSp[cid];
          nextSp[cid] = {
            scrollTop: Math.max(0, p.scrollTop),
            firstStepIndex: Math.max(0, p.firstStepIndex),
            wasFollowingBottomAtIdle: Boolean(p.wasFollowingBottomAtIdle),
            totalStepsLength: Math.max(0, p.totalStepsLength)
          };
          state = {
            ...state,
            conversation: {
              ...conv,
              scrollPositions: nextSp
            }
          };
        }
      } else if (action && action.type === 'other/unrelatedTick') {
        state = { ...state, tick: (state.tick || 0) + 1 };
      }
      for (const fn of [...listeners]) {
        fn();
      }
      return action;
    }
  };

  return store;
}

function runGuardsBundle({ store, viewport = null, deadlockHealer = true, enabled = true } = {}) {
  const head = fs.readFileSync(path.join(ROOT_DIR, 'core/runtime/00-head.js'), 'utf8');
  const guards = fs.readFileSync(path.join(ROOT_DIR, 'core/runtime/10-guards.js'), 'utf8');
  const themeSync = fs.readFileSync(path.join(ROOT_DIR, 'core/runtime/20-theme-sync.js'), 'utf8');
  const tail = fs.readFileSync(path.join(ROOT_DIR, 'core/runtime/90-tail.js'), 'utf8');

  const styleEl = { id: 'ag-codex-theme', textContent: '', parentNode: null, remove() {} };
  const headEl = {
    appendChild(el) {
      el.parentNode = headEl;
    }
  };
  const bodyEl = {
    classList: { contains: () => false },
    style: { removeProperty() {} }
  };
  const docListeners = new Map();
  const doc = {
    hidden: false,
    head: headEl,
    body: bodyEl,
    documentElement: {
      lang: 'zh-CN',
      classList: { contains: () => false },
      style: { removeProperty() {} },
      getAttribute: () => null,
      setAttribute() {},
      removeAttribute() {}
    },
    createElement: () => ({ id: '', textContent: '', remove() {} }),
    getElementById: (id) => (id === 'ag-codex-theme' ? styleEl : null),
    getElementsByTagName: () => [headEl],
    querySelectorAll: () => [],
    querySelector: (sel) => (sel === '[data-testid="autoscroll-viewport"]' ? viewport : null),
    addEventListener(type, fn) {
      docListeners.set(type, fn);
    },
    removeEventListener(type, fn) {
      if (docListeners.get(type) === fn) docListeners.delete(type);
    }
  };

  const win = {
    __ag_redux_store: store || undefined,
    document: doc,
    navigator: { platform: 'MacIntel' },
    location: { protocol: 'http:', hostname: '127.0.0.1', href: 'http://127.0.0.1/', search: '' },
    history: { state: null, replaceState() {} },
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle: () => ({ backgroundColor: 'rgb(20, 20, 20)', colorScheme: 'dark' }),
    setInterval,
    clearInterval
  };
  win.window = win;
  win.top = win;

  const boot = {
    version: '1.6.3',
    enabled,
    cssText: '/* test */',
    modules: {
      metrics: false,
      projectOrganizer: false,
      usageAnalytics: false,
      promptSuggestions: false,
      deadlockHealer
    }
  };

  const fullCode = [head, guards, themeSync, tail]
    .join('\n')
    .replace('})(__AG_BOOT_PAYLOAD__);', '})(__TEST_BOOT__);');

  const ctx = vm.createContext({
    ...win,
    window: win,
    document: doc,
    navigator: win.navigator,
    __TEST_BOOT__: boot,
    URL,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval
  });

  vm.runInContext(fullCode, ctx);
  return { win, doc, reInject: (nextBoot) => {
    ctx.__TEST_BOOT__ = nextBoot;
    vm.runInContext(fullCode, ctx);
  }};
}

// Simulates official Antigravity ConversationView `storedScrollPosition` computation:
// `var wa = !oa || oa.firstStepIndex !== ra || (oa.wasFollowingBottomAtIdle && oa.totalStepsLength === ea) ? undefined : oa.scrollTop;`
function officialComputeStoredScrollPosition(scrollPositions, cascadeId, firstStepIndex, totalStepsLength) {
  const oa = scrollPositions[cascadeId];
  return !oa ||
    oa.firstStepIndex !== firstStepIndex ||
    (oa.wasFollowingBottomAtIdle && oa.totalStepsLength === totalStepsLength)
    ? undefined
    : oa.scrollTop;
}

test('Heals pre-existing corrupted scrollPositions on mount and rescues pinned-top active viewport once', () => {
  const viewportCalls = [];
  const viewport = {
    scrollTop: 0,
    scrollHeight: 1600,
    clientHeight: 900,
    scrollTo(opts) {
      viewportCalls.push(opts);
      this.scrollTop = opts.top;
    }
  };

  const store = createMockReduxStore({
    convoState: { type: 'active', cascadeId: 'conv-pinned-top' },
    deletingCascadeCounts: { 'conv-deleting': 1 },
    notFoundCascadeIds: ['conv-missing'],
    scrollPositions: {
      'conv-pinned-top': {
        scrollTop: 0,
        firstStepIndex: 0,
        wasFollowingBottomAtIdle: false,
        totalStepsLength: 150
      },
      'conv-mid-stream': {
        scrollTop: 1487,
        firstStepIndex: 438,
        wasFollowingBottomAtIdle: false,
        totalStepsLength: 611
      },
      'conv-deleting': {
        scrollTop: 0,
        firstStepIndex: 0,
        wasFollowingBottomAtIdle: false,
        totalStepsLength: 10
      },
      'conv-missing': {
        scrollTop: 0,
        firstStepIndex: 0,
        wasFollowingBottomAtIdle: false,
        totalStepsLength: 10
      }
    }
  });

  const { win } = runGuardsBundle({ store, viewport });

  // Active conversation pinned at top due to corrupted scrollTop=0 entry is rescued once
  assert.equal(viewportCalls.length, 1);
  assert.equal(viewportCalls[0].top, 1600);
  assert.equal(viewport.scrollTop, 1600);

  const sp = store.getState().conversation.scrollPositions;
  assert.equal(
    officialComputeStoredScrollPosition(sp, 'conv-pinned-top', 0, 160),
    undefined,
    'Official ConversationView must compute storedScrollPosition === undefined so initialAutoScroll stays true'
  );
  assert.equal(
    officialComputeStoredScrollPosition(sp, 'conv-mid-stream', 438, 650),
    undefined,
    'Paginated conversation with grown step count must also start in auto-scroll bottom mode'
  );

  // Deleting/notFound conversations must not be endlessly re-dispatched
  const beforeCount = store.dispatched.length;
  store.dispatch({ type: 'other/unrelatedTick' });
  store.dispatch({ type: 'other/unrelatedTick' });
  assert.equal(store.dispatched.length, beforeCount + 2, 'Unrelated Redux actions must incur zero extra dispatches');

  // New unmount write from official client is immediately healed without recursion
  store.dispatch({
    type: 'conversation/setConversationScrollPosition',
    payload: {
      cascadeId: 'conv-newly-switched-away',
      scrollTop: 0,
      firstStepIndex: 0,
      wasFollowingBottomAtIdle: false,
      totalStepsLength: 52
    }
  });
  const afterSp = store.getState().conversation.scrollPositions;
  assert.equal(
    officialComputeStoredScrollPosition(afterSp, 'conv-newly-switched-away', 0, 88),
    undefined,
    'Newly saved unmount scroll entry must heal immediately so switching back lands on latest message'
  );

  // Cleanup on disable unsubscribes cleanly
  win.__ag_cleanup_fns.forEach((fn) => fn());
  assert.equal(store.listeners.size, 0);
});

test('Respects deadlockHealer: false without subscribing or modifying scrollPositions', () => {
  const store = createMockReduxStore({
    scrollPositions: {
      'conv-1': {
        scrollTop: 0,
        firstStepIndex: 0,
        wasFollowingBottomAtIdle: false,
        totalStepsLength: 42
      }
    }
  });

  const { win } = runGuardsBundle({ store, deadlockHealer: false });
  assert.equal(store.listeners.size, 0);
  assert.equal(store.dispatched.length, 0);
  assert.equal(store.getState().conversation.scrollPositions['conv-1'].firstStepIndex, 0);
  win.__ag_cleanup_fns.forEach((fn) => fn());
});
