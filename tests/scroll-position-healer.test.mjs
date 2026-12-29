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
      if (action && action.type === 'conversation/setCascadeId') {
        const cid = action.payload && action.payload.cascadeId;
        state = {
          ...state,
          conversation: {
            ...state.conversation,
            convoState: cid ? { type: 'active', cascadeId: cid } : { type: 'idle' }
          }
        };
      } else if (action && action.type === 'conversation/setConversationScrollPosition') {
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

function createMockConversationDom({ cascadeId = 'conv-1', scrollTop = 0, scrollHeight = 2000, clientHeight = 900 } = {}) {
  const viewportCalls = [];
  const convView = {
    cascadeId,
    getAttribute(name) {
      if (name === 'data-testid') return 'conversation-view';
      if (name === 'data-cascade-id') return this.cascadeId;
      return null;
    },
    closest(sel) {
      if (sel === '[data-testid="conversation-view"]' || sel === '[data-cascade-id]') return convView;
      return null;
    },
    querySelector(sel) {
      if (sel === '[data-testid="autoscroll-viewport"]') return viewport;
      return null;
    }
  };

  const viewport = {
    scrollTop,
    scrollHeight,
    clientHeight,
    offsetWidth: 800,
    clientWidth: 800,
    viewportCalls,
    getAttribute(name) {
      if (name === 'data-testid') return 'autoscroll-viewport';
      return null;
    },
    closest(sel) {
      if (sel === '[data-testid="autoscroll-viewport"]') return viewport;
      if (sel === '[data-testid="conversation-view"]' || sel === '[data-cascade-id]') return convView;
      return null;
    },
    scrollTo(opts) {
      viewportCalls.push(opts);
      this.scrollTop = opts.top;
    }
  };

  const inputBox = {
    tagName: 'TEXTAREA',
    isContentEditable: false,
    getAttribute: () => null,
    closest(sel) {
      if (sel === '[data-testid="agent-input-box"]') return inputBox;
      if (sel === '[data-testid="conversation-view"]' || sel === '[data-cascade-id]') return convView;
      return null;
    }
  };

  const customScrollbarThumb = {
    tagName: 'DIV',
    getAttribute: () => null,
    closest(sel) {
      if (sel === '[data-testid="conversation-view"]' || sel === '[data-cascade-id]') return convView;
      return null;
    }
  };

  return { convView, viewport, inputBox, customScrollbarThumb, viewportCalls };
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
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      const set = docListeners.get(type);
      if (set) {
        set.delete(fn);
        if (set.size === 0) docListeners.delete(type);
      }
    },
    emit(type, event) {
      const set = docListeners.get(type);
      if (!set) return;
      for (const fn of [...set]) {
        fn(event);
      }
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
  return { win, doc };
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
  const { viewport, viewportCalls } = createMockConversationDom({
    cascadeId: 'conv-pinned-top',
    scrollTop: 0,
    scrollHeight: 1600,
    clientHeight: 900
  });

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

  assert.equal(viewportCalls.length, 1);
  assert.equal(viewportCalls[0].top, 1600);
  assert.equal(viewport.scrollTop, 1600);

  const sp = store.getState().conversation.scrollPositions;
  assert.equal(officialComputeStoredScrollPosition(sp, 'conv-pinned-top', 0, 160), undefined);
  assert.equal(officialComputeStoredScrollPosition(sp, 'conv-mid-stream', 438, 650), undefined);

  const beforeCount = store.dispatched.length;
  store.dispatch({ type: 'other/unrelatedTick' });
  store.dispatch({ type: 'other/unrelatedTick' });
  assert.equal(store.dispatched.length, beforeCount + 2, 'Unrelated Redux actions must incur zero extra dispatches');

  // Unmount without user midway scroll-up heals immediately so return switch lands on latest message
  store.dispatch({
    type: 'conversation/setConversationScrollPosition',
    payload: {
      cascadeId: 'conv-running-at-bottom',
      scrollTop: 0,
      firstStepIndex: 0,
      wasFollowingBottomAtIdle: false,
      totalStepsLength: 52
    }
  });
  assert.equal(
    officialComputeStoredScrollPosition(store.getState().conversation.scrollPositions, 'conv-running-at-bottom', 0, 88),
    undefined
  );

  win.__ag_cleanup_fns.forEach((fn) => fn());
  assert.equal(store.listeners.size, 0);
});

test('Preserves genuine midway reading position across switches and resumes bottom-follow once user returns to bottom or submits', () => {
  const { convView, viewport, inputBox, customScrollbarThumb } = createMockConversationDom({
    cascadeId: 'conv-long-read',
    scrollTop: 3100,
    scrollHeight: 4000,
    clientHeight: 900
  });

  const store = createMockReduxStore({
    convoState: { type: 'active', cascadeId: 'conv-long-read' },
    scrollPositions: {}
  });

  const { win, doc } = runGuardsBundle({ store, viewport });

  // 1. User wheels up to read halfway (scrollTop = 1350, distFromBottom = 1750 > 120)
  doc.emit('wheel', { target: viewport, deltaY: -400 });
  viewport.scrollTop = 1350;
  doc.emit('scroll', { target: viewport });

  // Switch away from conv-long-read -> official unmount saves scrollTop = 1350
  store.dispatch({
    type: 'conversation/setConversationScrollPosition',
    payload: {
      cascadeId: 'conv-long-read',
      scrollTop: 1350,
      firstStepIndex: 0,
      wasFollowingBottomAtIdle: false,
      totalStepsLength: 180
    }
  });

  // Official ConversationView must receive 1350 on switch-back (even if background step count changed)
  assert.equal(
    officialComputeStoredScrollPosition(store.getState().conversation.scrollPositions, 'conv-long-read', 0, 180),
    1350
  );
  assert.equal(
    officialComputeStoredScrollPosition(store.getState().conversation.scrollPositions, 'conv-long-read', 0, 195),
    1350
  );

  // 2. Switching back into conv-long-read fires an initial programmatic scroll at 0 while DOM mounts (before V4b restores 1350);
  //    this transient mount scroll must NOT wipe out the saved 1350 bookmark!
  viewport.scrollHeight = 950;
  viewport.scrollTop = 0;
  doc.emit('scroll', { target: viewport });
  viewport.scrollHeight = 4000;
  viewport.scrollTop = 1350;
  doc.emit('scroll', { target: viewport });

  // Switch away a second time without touching wheel -> bookmark 1350 still preserved!
  store.dispatch({
    type: 'conversation/setConversationScrollPosition',
    payload: {
      cascadeId: 'conv-long-read',
      scrollTop: 1350,
      firstStepIndex: 0,
      wasFollowingBottomAtIdle: false,
      totalStepsLength: 180
    }
  });
  assert.equal(
    officialComputeStoredScrollPosition(store.getState().conversation.scrollPositions, 'conv-long-read', 0, 180),
    1350
  );

  // 3. User drags custom scrollbar all the way to the absolute top (scrollTop = 0) of this long chat
  doc.emit('pointerdown', { target: customScrollbarThumb });
  viewport.scrollTop = 0;
  doc.emit('scroll', { target: viewport });
  doc.emit('pointerup', { target: customScrollbarThumb });

  store.dispatch({
    type: 'conversation/setConversationScrollPosition',
    payload: {
      cascadeId: 'conv-long-read',
      scrollTop: 0,
      firstStepIndex: 0,
      wasFollowingBottomAtIdle: false,
      totalStepsLength: 180
    }
  });
  assert.equal(
    officialComputeStoredScrollPosition(store.getState().conversation.scrollPositions, 'conv-long-read', 0, 180),
    1,
    'Intentional scroll to very top of a long chat clamps to 1px so V4b restores top rather than falling into bottom follow'
  );

  // 4. User finishes reading and scrolls back to the bottom (scrollTop = 3080, distFromBottom = 20 <= 120)
  doc.emit('wheel', { target: viewport, deltaY: 800 });
  viewport.scrollTop = 3080;
  doc.emit('scroll', { target: viewport });

  // Now switching away must heal to bottom-follow sentinel (undefined)
  store.dispatch({
    type: 'conversation/setConversationScrollPosition',
    payload: {
      cascadeId: 'conv-long-read',
      scrollTop: 3080,
      firstStepIndex: 0,
      wasFollowingBottomAtIdle: false,
      totalStepsLength: 180
    }
  });
  assert.equal(
    officialComputeStoredScrollPosition(store.getState().conversation.scrollPositions, 'conv-long-read', 0, 185),
    undefined,
    'Once user returns to bottom, switching back lands on latest message again'
  );

  // 5. Scroll halfway again, then press Enter in composer to send a new message -> clears midway bookmark
  doc.emit('wheel', { target: viewport, deltaY: -500 });
  viewport.scrollTop = 1500;
  doc.emit('scroll', { target: viewport });
  doc.emit('keydown', {
    key: 'Enter',
    shiftKey: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    isComposing: false,
    target: inputBox
  });
  store.dispatch({
    type: 'conversation/setConversationScrollPosition',
    payload: {
      cascadeId: 'conv-long-read',
      scrollTop: 1500,
      firstStepIndex: 0,
      wasFollowingBottomAtIdle: false,
      totalStepsLength: 181
    }
  });
  assert.equal(
    officialComputeStoredScrollPosition(store.getState().conversation.scrollPositions, 'conv-long-read', 0, 190),
    undefined,
    'Submitting a new message in composer resets conversation back to follow-latest mode'
  );

  // Multi-chat check: switch convView to conv-other and park at 820
  convView.cascadeId = 'conv-other';
  doc.emit('wheel', { target: viewport, deltaY: -300 });
  viewport.scrollTop = 820;
  doc.emit('scroll', { target: viewport });
  store.dispatch({
    type: 'conversation/setConversationScrollPosition',
    payload: {
      cascadeId: 'conv-other',
      scrollTop: 820,
      firstStepIndex: 0,
      wasFollowingBottomAtIdle: false,
      totalStepsLength: 90
    }
  });
  assert.equal(
    officialComputeStoredScrollPosition(store.getState().conversation.scrollPositions, 'conv-other', 0, 90),
    820
  );
  assert.equal(
    officialComputeStoredScrollPosition(store.getState().conversation.scrollPositions, 'conv-long-read', 0, 190),
    undefined
  );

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
