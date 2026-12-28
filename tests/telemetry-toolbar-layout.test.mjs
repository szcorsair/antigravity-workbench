/**
 * tests/telemetry-toolbar-layout.test.mjs — Topbar 3 Capsules, Bottom 4-Segment Fused Bar,
 * 4 Detail Cards (250ms debounce / 350ms fast switch), Per-Turn Trailing Badges,
 * Toolbar Discovery, Hysteresis & Light/Dark Style Hygiene Tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

class FakeClassList {
  constructor(el) {
    this.el = el;
  }
  _list() {
    return String(this.el.className || '')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
  }
  contains(cls) {
    return this._list().includes(cls);
  }
  add(...names) {
    const set = new Set(this._list());
    for (const n of names) if (n) set.add(n);
    this.el.className = Array.from(set).join(' ');
  }
  remove(...names) {
    const removeSet = new Set(names);
    this.el.className = this._list()
      .filter((c) => !removeSet.has(c))
      .join(' ');
  }
  toggle(cls, force) {
    const has = this.contains(cls);
    const shouldAdd = typeof force === 'boolean' ? force : !has;
    if (shouldAdd) this.add(cls);
    else this.remove(cls);
    return shouldAdd;
  }
}

function parseLightweightHtmlChildren(parent, html) {
  // Parse simple button/span/div elements with data-* / class / id attributes for interactive DOM tests
  const s = String(html || '');
  parent.children.length = 0;
  const tagRe = /<(div|span|button)\b([^>]*)>/gi;
  let match;
  while ((match = tagRe.exec(s)) !== null) {
    const tag = match[1].toUpperCase();
    const attrStr = match[2] || '';
    const attrs = {};
    const attrRe = /([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g;
    let am;
    while ((am = attrRe.exec(attrStr)) !== null) {
      attrs[am[1]] = am[2] !== undefined ? am[2] : '';
    }
    const child = new FakeElement(tag, {
      id: attrs.id || '',
      className: attrs.class || '',
      attrs,
      scrollWidth: attrs.class && attrs.class.includes('ag-live-metrics-text') ? 190 : 40,
      width: 48
    });
    parent.appendChild(child);
  }
}

class FakeElement {
  constructor(tag, opts = {}) {
    this.nodeType = 1;
    this.tagName = String(tag || 'DIV').toUpperCase();
    this.id = opts.id || '';
    this.className = opts.className || '';
    this.attrs = new Map(Object.entries(opts.attrs || {}));
    if (this.id) this.attrs.set('id', this.id);
    this.children = [];
    this.parentElement = null;
    this.parentNode = null;
    this.style = { display: '' };
    this._computedStyle = Object.assign(
      { display: 'block', flexDirection: 'row' },
      opts.computedStyle || {}
    );
    this._width = typeof opts.width === 'number' ? opts.width : 0;
    this._height = typeof opts.height === 'number' ? opts.height : 28;
    this._top = typeof opts.top === 'number' ? opts.top : 600;
    this._left = typeof opts.left === 'number' ? opts.left : 100;
    this._scrollWidth = typeof opts.scrollWidth === 'number' ? opts.scrollWidth : 0;
    this._innerHTML = '';
    this.textContent = opts.textContent || '';
    this._listeners = new Map();
    this.classList = new FakeClassList(this);
  }

  get isConnected() {
    let cur = this;
    while (cur) {
      if (cur._isRoot) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  get firstElementChild() {
    return this.children[0] || null;
  }

  get firstChild() {
    return this.children[0] || null;
  }

  get lastElementChild() {
    return this.children[this.children.length - 1] || null;
  }

  get nextSibling() {
    return this.nextElementSibling;
  }

  get nextElementSibling() {
    if (!this.parentElement) return null;
    const idx = this.parentElement.children.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentElement.children.length
      ? this.parentElement.children[idx + 1]
      : null;
  }

  get scrollWidth() {
    return this._scrollWidth;
  }

  set scrollWidth(v) {
    this._scrollWidth = v;
  }

  get offsetWidth() {
    return this._width || 300;
  }

  get offsetHeight() {
    return this._height || 180;
  }

  get innerHTML() {
    return this._innerHTML;
  }

  set innerHTML(html) {
    this._innerHTML = String(html || '');
    if (
      this.id === 'ag-live-metrics-pill' ||
      this.classList.contains('ag-live-metrics-pill') ||
      this.classList.contains('ag-live-metrics-text') ||
      this.id === 'ag-live-metrics-tooltip' ||
      this.id === 'ag-topbar-tooltip'
    ) {
      parseLightweightHtmlChildren(this, this._innerHTML);
    }
  }

  appendChild(child) {
    if (child.parentElement) child.parentElement.removeChild(child);
    child.parentElement = this;
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  insertBefore(child, refNode) {
    if (child.parentElement) child.parentElement.removeChild(child);
    child.parentElement = this;
    child.parentNode = this;
    if (!refNode) {
      this.children.push(child);
      return child;
    }
    const idx = this.children.indexOf(refNode);
    if (idx === -1) {
      this.children.push(child);
    } else {
      this.children.splice(idx, 0, child);
    }
    return child;
  }

  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx !== -1) this.children.splice(idx, 1);
    child.parentElement = null;
    child.parentNode = null;
    return child;
  }

  remove() {
    if (this.parentElement) this.parentElement.removeChild(this);
  }

  prepend(child) {
    return this.insertBefore(child, this.children[0] || null);
  }

  contains(target) {
    let cur = target;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  setAttribute(k, v) {
    const val = String(v);
    this.attrs.set(k, val);
    if (k === 'id') this.id = val;
    if (k === 'class') this.className = val;
  }

  getAttribute(k) {
    if (k === 'id') return this.id || null;
    if (k === 'class') return this.className || null;
    return this.attrs.has(k) ? this.attrs.get(k) : null;
  }

  hasAttribute(k) {
    return this.getAttribute(k) !== null;
  }

  removeAttribute(k) {
    this.attrs.delete(k);
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }

  removeEventListener(type, fn) {
    const list = this._listeners.get(type);
    if (!list) return;
    const idx = list.indexOf(fn);
    if (idx >= 0) list.splice(idx, 1);
  }

  dispatchEvent(ev) {
    const event = Object.assign(
      {
        target: this,
        currentTarget: this,
        relatedTarget: null,
        bubbles: true,
        stopPropagation() {
          this._stopped = true;
        },
        preventDefault() {}
      },
      ev
    );
    let cur = this;
    while (cur) {
      event.currentTarget = cur;
      const list = cur._listeners.get(event.type) || [];
      for (const fn of list.slice()) fn(event);
      if (event._stopped || !event.bubbles || event.type === 'mouseenter' || event.type === 'mouseleave') break;
      cur = cur.parentElement;
    }
  }

  getBoundingClientRect() {
    return {
      width: this._width,
      height: this._height,
      top: this._top,
      bottom: this._top + this._height,
      left: this._left,
      right: this._left + this._width
    };
  }

  _matchSimple(sel) {
    let rest = sel.trim();
    if (!rest) return false;
    // Tag prefix (e.g. button.ag-bar-seg[data-ag-card="speed"])
    const tagMatch = rest.match(/^([a-zA-Z0-9]+)/);
    if (tagMatch) {
      if (this.tagName !== tagMatch[1].toUpperCase()) return false;
      rest = rest.slice(tagMatch[1].length);
    }
    const tokenRe = /(#[^\.\[\s:]+|\.[^#\.\[\s:]+|\[[^\]]+\])/g;
    let m;
    let matchedAny = Boolean(tagMatch);
    while ((m = tokenRe.exec(rest)) !== null) {
      matchedAny = true;
      const tok = m[1];
      if (tok.startsWith('#')) {
        if (this.id !== tok.slice(1).replace(/\\/g, '')) return false;
      } else if (tok.startsWith('.')) {
        if (!this.classList.contains(tok.slice(1))) return false;
      } else if (tok.startsWith('[') && tok.endsWith(']')) {
        const inner = tok.slice(1, -1);
        const starEq = inner.indexOf('*=');
        const eq = inner.indexOf('=');
        if (starEq !== -1) {
          const attrName = inner.slice(0, starEq).trim();
          const attrVal = inner.slice(starEq + 2).trim().replace(/^["']|["']$/g, '');
          const actual = this.getAttribute(attrName) || '';
          if (!actual.includes(attrVal)) return false;
        } else if (eq === -1) {
          if (!this.hasAttribute(inner)) return false;
        } else {
          const attrName = inner.slice(0, eq).trim();
          const attrVal = inner.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
          if (this.getAttribute(attrName) !== attrVal) return false;
        }
      }
    }
    return matchedAny;
  }

  matches(selector) {
    const parts = String(selector || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const rawSel of parts) {
      if (rawSel.startsWith(':scope > ')) {
        if (this._matchSimple(rawSel.slice(':scope > '.length))) return true;
        continue;
      }
      // Handle simple descendant selector "A B"
      const chain = rawSel.split(/\s+/).filter(Boolean);
      if (chain.length === 1) {
        if (this._matchSimple(chain[0])) return true;
      } else if (chain.length === 2) {
        if (this._matchSimple(chain[1])) {
          let p = this.parentElement;
          while (p) {
            if (p._matchSimple(chain[0])) return true;
            p = p.parentElement;
          }
        }
      }
    }
    return false;
  }

  closest(selector) {
    let cur = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(selector) {
    const out = [];
    const trimmed = String(selector || '').trim();
    if (trimmed.startsWith(':scope > ')) {
      const sub = trimmed.slice(':scope > '.length).trim();
      if (sub.includes(' > ')) return out;
      for (const ch of this.children) {
        if (ch._matchSimple(sub)) out.push(ch);
      }
      return out;
    }
    const visit = (node) => {
      for (const ch of node.children) {
        if (ch.matches(trimmed)) out.push(ch);
        visit(ch);
      }
    };
    visit(this);
    return out;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

function buildComposerDom({
  withExplicitFooter = true,
  withTitlebar = true,
  titlebarWidth = 900,
  boxWidth = 768,
  footerWidth = 754,
  modelWidth = 174,
  rightWidth = 256,
  withCid = true
} = {}) {
  const body = new FakeElement('BODY');
  body._isRoot = true;

  let titlebar = null;
  let titlebarRight = null;
  let openIdeBtn = null;
  if (withTitlebar) {
    titlebar = new FakeElement('DIV', {
      className: 'flex items-center justify-between @container/titlebar px-3',
      computedStyle: { display: 'flex', flexDirection: 'row' },
      width: titlebarWidth,
      height: 36,
      top: 0,
      left: 0
    });
    const titleText = new FakeElement('DIV', {
      className: 'truncate font-medium',
      width: 140,
      scrollWidth: 140,
      textContent: 'Conversation Title'
    });
    titlebarRight = new FakeElement('DIV', {
      className: 'flex items-center gap-1 shrink-0',
      width: 140
    });
    openIdeBtn = new FakeElement('BUTTON', {
      className: 'open-ide-btn',
      width: 82,
      textContent: 'Open IDE'
    });
    const auxBtn = new FakeElement('BUTTON', {
      attrs: { 'data-testid': 'toggle-aux-sidebar' },
      width: 28
    });
    titlebarRight.appendChild(openIdeBtn);
    titlebarRight.appendChild(auxBtn);
    titlebar.appendChild(titleText);
    titlebar.appendChild(titlebarRight);
    body.appendChild(titlebar);
  }

  const cid = withCid ? '58b8db37-d172-4d42-b1dd-19915dba962e' : '';
  const convView = new FakeElement('DIV', {
    attrs: withCid ? { 'data-testid': 'conversation-view', 'data-cascade-id': cid } : { 'data-testid': 'home-greeting' }
  });
  body.appendChild(convView);

  const inputBox = new FakeElement('DIV', {
    id: 'antigravity.agentSidePanelInputBox',
    className: 'surface-composer relative flex flex-col',
    computedStyle: { display: 'flex', flexDirection: 'column' },
    width: boxWidth
  });
  convView.appendChild(inputBox);

  const card = new FakeElement('DIV', {
    className: 'surface-composer-card relative flex flex-col',
    computedStyle: { display: 'flex', flexDirection: 'column' },
    width: boxWidth - 4
  });
  inputBox.appendChild(card);

  const editorRow = new FakeElement('DIV', {
    className: 'relative w-full',
    computedStyle: { display: 'block' },
    width: footerWidth
  });
  card.appendChild(editorRow);

  const footer = new FakeElement('DIV', {
    className: withExplicitFooter
      ? 'agy-composer-footer flex w-full items-center justify-between gap-1 p-0.5'
      : 'flex w-full items-center justify-between gap-1 p-0.5',
    attrs: withExplicitFooter ? { 'data-agent-composer-root': '' } : {},
    computedStyle: { display: 'flex', flexDirection: 'row' },
    width: footerWidth
  });
  card.appendChild(footer);

  const leftGroup = new FakeElement('DIV', {
    className: 'flex min-w-0 flex-1 items-center gap-0',
    computedStyle: { display: 'flex', flexDirection: 'row' },
    width: footerWidth - rightWidth - 8
  });
  footer.appendChild(leftGroup);

  const plusBtn = new FakeElement('BUTTON', { width: 28 });
  const hiddenInput = new FakeElement('INPUT', { className: 'hidden', width: 0 });
  leftGroup.appendChild(plusBtn);
  leftGroup.appendChild(hiddenInput);

  // Antigravity 2.34.0's 4 nested wrappers around [data-testid="model-selector-trigger"]
  const depth4 = new FakeElement('DIV', {
    className: 'flex items-center gap-0 min-w-0',
    computedStyle: { display: 'flex', flexDirection: 'row' },
    width: modelWidth
  });
  const depth3 = new FakeElement('DIV', {
    className: 'flex items-center gap-1 min-w-0',
    computedStyle: { display: 'flex', flexDirection: 'row' },
    width: modelWidth
  });
  const depth2 = new FakeElement('DIV', {
    className: 'min-w-0 no-focus-agent-input',
    computedStyle: { display: 'block', flexDirection: 'row' },
    width: modelWidth
  });
  const depth1 = new FakeElement('DIV', {
    className: 'min-w-0',
    computedStyle: { display: 'block', flexDirection: 'row' },
    width: modelWidth
  });
  const modelTrigger = new FakeElement('BUTTON', {
    attrs: { 'data-testid': 'model-selector-trigger' },
    computedStyle: { display: 'flex', flexDirection: 'row' },
    width: modelWidth,
    textContent: 'Gemini 4 Neon Extra High'
  });

  leftGroup.appendChild(depth4);
  depth4.appendChild(depth3);
  depth3.appendChild(depth2);
  depth2.appendChild(depth1);
  depth1.appendChild(modelTrigger);

  const rightGroup = new FakeElement('DIV', {
    className: 'shrink-0 flex items-center gap-0.5',
    computedStyle: { display: 'flex', flexDirection: 'row' },
    width: rightWidth
  });
  footer.appendChild(rightGroup);

  return {
    body,
    cid,
    convView,
    titlebar,
    titlebarRight,
    openIdeBtn,
    inputBox,
    card,
    footer,
    leftGroup,
    rightGroup,
    depth4,
    depth3,
    depth2,
    depth1,
    modelTrigger
  };
}

function mountTelemetryBundle(dom, { lang = 'en', ...bootOverrides } = {}) {
  const runtimeDir = path.join(ROOT_DIR, 'core', 'runtime');
  const parts = ['00-head.js', '20-theme-sync.js', '30-antigravity-probe.js', '40-status-machine.js', '50-telemetry-ui.js', '90-tail.js'];
  const head = new FakeElement('HEAD');
  head._isRoot = true;

  const docListeners = new Map();
  const fakeDocument = {
    head,
    body: dom.body,
    hidden: false,
    documentElement: new FakeElement('HTML'),
    getElementById(id) {
      if (head.id === id) return head;
      const inHead = head.querySelector('#' + id);
      if (inHead) return inHead;
      return dom.body.querySelector('#' + id);
    },
    createElement(tag) {
      return new FakeElement(tag);
    },
    querySelector(sel) {
      return dom.body.querySelector(sel);
    },
    querySelectorAll(sel) {
      return dom.body.querySelectorAll(sel);
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = docListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchDocEvent(type, ev) {
      for (const fn of (docListeners.get(type) || []).slice()) fn(ev);
    }
  };

  let nowMs = 1764000000000;
  let timerId = 1;
  const timers = new Map();
  const fakeSetTimeout = (fn, delay = 0) => {
    const id = timerId++;
    timers.set(id, { fn, due: nowMs + Math.max(0, Number(delay) || 0) });
    return id;
  };
  const fakeClearTimeout = (id) => {
    timers.delete(id);
  };
  const advanceTime = (ms) => {
    nowMs += ms;
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const [id, t] of Array.from(timers.entries())) {
        if (t.due <= nowMs) {
          timers.delete(id);
          t.fn();
          progressed = true;
        }
      }
    }
  };

  fakeDocument.documentElement.lang = lang;
  const roCallbacks = [];
  let rafQueue = [];
  const settingsPatches = [];
  const quotaRefreshCalls = [];
  const bootPayload = Object.assign(
    {
      version: 'test',
      modules: {
        metrics: true,
        topbarCapsules: true,
        bottomStatusBar: true,
        turnMetrics: true,
        promptSuggestions: false,
        deadlockHealer: false
      },
      telemetryLayout: 'compact',
      telemetrySpeedView: 'waveform',
      telemetryQuotaDisplay: 'both',
      css: '',
    },
    bootOverrides
  );

  const winListeners = new Map();
  const fakeWindow = {
    document: fakeDocument,
    location: { pathname: dom.cid ? '/c/' + dom.cid : '/' },
    navigator: { onLine: true },
    innerWidth: 1280,
    innerHeight: 800,
    history: { pushState() {}, replaceState() {} },
    getComputedStyle: (el) => (el && el._computedStyle) || { display: 'block', flexDirection: 'row' },
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = winListeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchWinEvent(type, ev) {
      for (const fn of (winListeners.get(type) || []).slice()) fn(ev);
    },
    requestAnimationFrame: (fn) => {
      rafQueue.push(fn);
      return rafQueue.length;
    },
    cancelAnimationFrame: () => {},
    ResizeObserver: class {
      constructor(cb) {
        this._cb = cb;
        roCallbacks.push(cb);
      }
      observe() {}
      disconnect() {}
    },
    __agUpdateSettings: (raw) => {
      settingsPatches.push(JSON.parse(raw));
    },
    __agRequestQuotaRefresh: (raw) => {
      quotaRefreshCalls.push(JSON.parse(raw));
    },
    __ag_boot: bootPayload
  };
  fakeWindow.top = fakeWindow;

  const FakeDate = class extends Date {
    constructor(...args) {
      if (args.length === 0) super(nowMs);
      else super(...args);
    }
    static now() {
      return nowMs;
    }
  };

  const moCallbacks = [];
  const intervals = new Map();
  const sandbox = {
    __AG_BOOT_PAYLOAD__: bootPayload,
    Date: FakeDate,
    window: fakeWindow,
    document: fakeDocument,
    location: fakeWindow.location,
    navigator: fakeWindow.navigator,
    history: fakeWindow.history,
    getComputedStyle: fakeWindow.getComputedStyle,
    requestAnimationFrame: fakeWindow.requestAnimationFrame,
    cancelAnimationFrame: fakeWindow.cancelAnimationFrame,
    ResizeObserver: fakeWindow.ResizeObserver,
    MutationObserver: class {
      constructor(cb) {
        this._cb = cb;
      }
      observe() {
        moCallbacks.push(this._cb);
      }
      disconnect() {}
    },
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    setInterval: (fn, ms) => {
      const id = intervals.size + 1;
      intervals.set(id, ms);
      return id;
    },
    clearInterval: (id) => intervals.delete(id),
    console
  };

  const code = parts.map((p) => fs.readFileSync(path.join(runtimeDir, p), 'utf8')).join('\n');
  vm.runInNewContext(code, sandbox);

  const flushRaf = () => {
    const q = rafQueue.slice();
    rafQueue = [];
    for (const fn of q) fn();
  };

  return {
    win: fakeWindow,
    doc: fakeDocument,
    intervals,
    docListeners,
    advanceTime,
    settingsPatches,
    quotaRefreshCalls,
    emitMutations: (records) => {
      for (const cb of moCallbacks) cb(records);
    },
    flushRaf,
    triggerResize: () => {
      for (const cb of roCallbacks) cb();
      flushRaf();
    }
  };
}

function makeUnifiedSnapshot(cid, overrides = {}) {
  const base = {
    cid,
    cascadeId: cid,
    hasData: Boolean(cid),
    sig: 'sig-1',
    updatedAtMs: 1764000000000,
    session: {
      id: cid,
      model: 'Gemini 4 Neon (High)',
      status: 'ready',
      compacting: false,
      compactedPending: false,
      compactSummaryKb: 0,
      compactionCount: 1,
      contextUsed: 399360,
      contextLimit: 512000,
      contextPct: 78.0,
      contextLevel: 'warning',
      rounds: 6,
      steps: 16,
      stepBuckets: [
        { key: 'user', label: '用户', count: 3 },
        { key: 'planner', label: '规划', count: 4 },
        { key: 'tool', label: '工具', count: 7 },
        { key: 'compaction', label: '压缩', count: 1 },
        { key: 'other', label: '其他', count: 1 }
      ],
      composition: {
        mode: 'sqlite-fallback',
        usedTokens: 399360,
        maxTokens: 512000,
        source: 'sqlite-fallback',
        items: [
          { key: 'cacheRead', label: '缓存读取', tokens: 320000, pct: 80.1, limitPct: 62.5 },
          { key: 'uncachedInput', label: '新增输入', tokens: 60000, pct: 15.0, limitPct: 11.7 },
          { key: 'output', label: '思考与输出', tokens: 19360, pct: 4.9, limitPct: 3.8 }
        ]
      },
      contextTrend: [80000, 160000, 290000, 399360]
    },
    speed: {
      latestDecodeTps: 145.1,
      sessionDecodeTps: 132.4,
      e2eTps: 118.2,
      latestE2eTps: 121.0,
      ttftLatestMs: 850,
      ttftP50Ms: 1120,
      peakDecodeTps: 168.5,
      modelDurationMs: 24500,
      toolDurationMs: 6200,
      outputTokens: 19360,
      thinkingTokens: 8200,
      responseTokens: 11160,
      samples: [98.2, 121.4, 145.1]
    },
    tokens: {
      totalTokens: 589500,
      inputAll: 570140,
      cacheRead: 477777,
      cacheWrite: 0,
      uncachedInput: 92363,
      output: 19360,
      thinking: 8200,
      response: 11160,
      cacheHitRate: 83.8,
      latestCacheHitRate: 86.2,
      todayTotal: null,
      monthTotal: null
    },
    quota: {
      source: 'ls-daemon-json',
      lsVersion: '2.35.0',
      fetchedAtMs: 1764000000000,
      activePoolKey: 'gemini',
      error: null,
      pools: {
        gemini: {
          key: 'gemini',
          id: 'gemini',
          label: 'Gemini',
          displayName: 'Gemini Models',
          description: '',
          '5h': {
            window: '5h',
            available: true,
            disabled: false,
            expired: false,
            remainingFraction: 0.481,
            remainingPct: 48.1,
            usedPct: 51.9,
            level: 'ok',
            resetAtMs: 1764007200000,
            countdownMs: 7200000,
            burnPrediction: {
              pace: 'steady',
              outlook: 'ok',
              willExhaust: false,
              critical: false,
              projectedRemainingPct: 32.4,
              etaText: '—'
            },
            cycleTokens: null
          },
          weekly: {
            window: 'weekly',
            available: true,
            disabled: false,
            expired: false,
            remainingFraction: 0.867,
            remainingPct: 86.7,
            usedPct: 13.3,
            level: 'ok',
            resetAtMs: 1764400000000,
            countdownMs: 400000000,
            burnPrediction: {
              pace: 'idle',
              outlook: 'idle',
              warmingUp: false,
              willExhaust: false,
              critical: false,
              projectedRemainingPct: 100,
              etaText: '—'
            },
            cycleTokens: null
          },
          pace: { outlook: 'ok', window: '5h', critical: false, delta: 0.08 }
        },
        claude: {
          key: 'claude',
          id: 'claude',
          label: 'Claude',
          displayName: 'Claude and GPT models',
          description: '',
          '5h': {
            window: '5h',
            available: true,
            disabled: false,
            expired: false,
            remainingFraction: 1.0,
            remainingPct: 100,
            usedPct: 0,
            level: 'ok',
            resetAtMs: 1764018000000,
            countdownMs: 18000000,
            burnPrediction: {
              pace: 'idle',
              outlook: 'idle',
              warmingUp: true,
              willExhaust: false,
              critical: false,
              projectedRemainingPct: null,
              etaText: '—'
            },
            cycleTokens: null
          },
          weekly: {
            window: 'weekly',
            available: true,
            disabled: false,
            expired: false,
            remainingFraction: 0.207,
            remainingPct: 20.7,
            usedPct: 79.3,
            level: 'warn',
            resetAtMs: 1764300000000,
            countdownMs: 300000000,
            burnPrediction: {
              pace: 'fast',
              outlook: 'exhaust',
              willExhaust: true,
              critical: false,
              exhaustInMs: 54000000,
              earlyByMs: 246000000,
              projectedRemainingPct: 0,
              etaText: '15h'
            },
            cycleTokens: null
          },
          pace: { outlook: 'exhaust', window: 'weekly', critical: false, delta: -0.25 }
        },
        argon: null
      }
    },
    status: { pendingKind: 'idle', totalSteps: 16, totalGenerations: 6 },
    turns: [
      {
        turnIndex: 1,
        startStepIdx: 1,
        endStepIdx: 16,
        minGenIdx: 0,
        maxGenIdx: 5,
        model: 'Gemini 4 Neon',
        stepCount: 16,
        contextUsed: 399360,
        contextLimit: 512000,
        contextPct: 78.0,
        contextLevel: 'warning',
        decodeTps: 145.1,
        e2eTps: 118.2,
        ttftMs: 850,
        streamDurationMs: 12300,
        totalDurationMs: 15200,
        totalTokens: 589500,
        cacheRead: 477777,
        cacheWrite: 0,
        uncachedInput: 92363,
        output: 19360,
        thinking: 8200,
        response: 11160,
        cacheHitRate: 83.8
      }
    ]
  };
  return Object.assign(base, overrides);
}

test('Opening model selector dropdown or tooltip never hijacks toolbar row or moves pill into inner wrappers', () => {
  const dom = buildComposerDom({ withExplicitFooter: true });
  const env = mountTelemetryBundle(dom, { telemetryLayout: 'compact' });

  env.win.__ag_on_route_change();
  const pill = env.doc.getElementById('ag-live-metrics-pill');
  assert.ok(pill, 'pill should be mounted');
  assert.equal(pill.parentElement, dom.leftGroup);
  assert.equal(pill.getAttribute('data-ag-row-mode'), 'middle');
  assert.equal(dom.footer.getAttribute('data-ag-row-mode'), 'middle');

  const focusGuard = new FakeElement('SPAN', { attrs: { 'data-base-ui-focus-guard': '' }, width: 0 });
  const agentBadge = new FakeElement('DIV', { className: 'agent-badge', width: 20 });
  dom.depth1.appendChild(focusGuard);
  dom.depth3.appendChild(agentBadge);

  for (let i = 0; i < 6; i++) {
    env.win.__ag_on_route_change();
    env.triggerResize();
  }

  assert.equal(pill.parentElement, dom.leftGroup, 'pill must stay inside canonical leftGroup');
  assert.equal(pill.getAttribute('data-ag-row-mode'), 'middle');
  assert.equal(dom.footer.getAttribute('data-ag-row-mode'), 'middle');
  for (const wrapper of [dom.depth1, dom.depth2, dom.depth3, dom.depth4]) {
    assert.equal(wrapper.getAttribute('data-ag-row-mode'), null, 'inner wrapper must never get data-ag-row-mode');
  }
});

test('Bundle initialization heals stale data-ag-row-mode attributes left on inner model-selector wrappers', () => {
  const dom = buildComposerDom({ withExplicitFooter: true });
  for (const wrapper of [dom.depth1, dom.depth2, dom.depth3, dom.depth4]) {
    wrapper.setAttribute('data-ag-row-mode', 'bottom');
  }

  const env = mountTelemetryBundle(dom, { telemetryLayout: 'compact' });
  env.win.__ag_on_route_change();

  for (const wrapper of [dom.depth1, dom.depth2, dom.depth3, dom.depth4]) {
    assert.equal(wrapper.getAttribute('data-ag-row-mode'), null, 'stale inner data-ag-row-mode must be stripped');
  }
  const pill = env.doc.getElementById('ag-live-metrics-pill');
  assert.equal(pill.parentElement, dom.leftGroup);
  assert.equal(dom.footer.getAttribute('data-ag-row-mode'), 'middle');
});

test('Structural fallback skips inner flex-row wrappers even if canonical footer class/attr are renamed', () => {
  const dom = buildComposerDom({ withExplicitFooter: false });
  const focusGuard = new FakeElement('SPAN', { attrs: { 'data-base-ui-focus-guard': '' }, width: 0 });
  const agentBadge = new FakeElement('DIV', { width: 24 });
  dom.depth1.appendChild(focusGuard);
  dom.depth3.appendChild(agentBadge);

  const env = mountTelemetryBundle(dom, { telemetryLayout: 'compact' });
  env.win.__ag_on_route_change();

  const pill = env.doc.getElementById('ag-live-metrics-pill');
  assert.ok(pill);
  assert.equal(pill.parentElement, dom.leftGroup);
  assert.equal(dom.footer.getAttribute('data-ag-row-mode'), 'middle');
  for (const wrapper of [dom.depth1, dom.depth2, dom.depth3, dom.depth4]) {
    assert.equal(wrapper.getAttribute('data-ag-row-mode'), null);
  }
});

test('Detailed mode always mounts in dedicated centered bottom row while compact mode adapts with hysteresis', () => {
  const dom = buildComposerDom({ withExplicitFooter: true, boxWidth: 960, footerWidth: 946, modelWidth: 174, rightWidth: 256 });
  const env = mountTelemetryBundle(dom, { telemetryLayout: 'detailed' });

  env.win.__ag_on_route_change();
  const pill = env.doc.getElementById('ag-live-metrics-pill');
  const textEl = pill.querySelector('.ag-live-metrics-text');
  textEl.scrollWidth = 316;

  env.win.__ag_render_metrics(makeUnifiedSnapshot(dom.cid));

  assert.equal(pill.getAttribute('data-ag-row-mode'), 'bottom');
  assert.equal(dom.footer.getAttribute('data-ag-row-mode'), 'bottom');
  assert.equal(pill.parentElement, dom.card, 'detailed bottom-mode pill must sit in vertical card below footer');
  assert.equal(dom.footer.nextElementSibling, pill);

  const compactDom = buildComposerDom({ withExplicitFooter: true, boxWidth: 768, footerWidth: 754, modelWidth: 174, rightWidth: 256 });
  const compactEnv = mountTelemetryBundle(compactDom, { telemetryLayout: 'compact' });
  compactEnv.win.__ag_on_route_change();
  const compactPill = compactEnv.doc.getElementById('ag-live-metrics-pill');
  const compactText = compactPill.querySelector('.ag-live-metrics-text');
  compactText.scrollWidth = 200; // neededWidth = 208; freeWidth = footerWidth - 202 - 256 - 8 = footerWidth - 466

  compactEnv.triggerResize();
  assert.equal(compactPill.getAttribute('data-ag-row-mode'), 'middle');
  assert.equal(compactPill.parentElement, compactDom.leftGroup);

  compactDom.inputBox._width = 664;
  compactDom.footer._width = 650; // freeWidth = 184 < 208 -> drops to bottom
  compactEnv.triggerResize();
  assert.equal(compactPill.getAttribute('data-ag-row-mode'), 'bottom');
  assert.equal(compactPill.parentElement, compactDom.card);

  compactDom.inputBox._width = 702;
  compactDom.footer._width = 688; // freeWidth = 222 (208 <= 222 < 208+24=232) -> hysteresis holds bottom
  compactEnv.triggerResize();
  assert.equal(compactPill.getAttribute('data-ag-row-mode'), 'bottom', 'hysteresis must hold bottom mode until headroom >= needed+24');

  compactDom.inputBox._width = 720;
  compactDom.footer._width = 706; // freeWidth = 240 >= 232 -> returns to middle
  compactEnv.triggerResize();
  assert.equal(compactPill.getAttribute('data-ag-row-mode'), 'middle');
  assert.equal(compactPill.parentElement, compactDom.leftGroup);

  compactDom.inputBox._width = 702;
  compactDom.footer._width = 688; // freeWidth = 222 >= 208 -> hysteresis holds middle
  compactEnv.triggerResize();
  assert.equal(compactPill.getAttribute('data-ag-row-mode'), 'middle', 'hysteresis must hold middle mode without flip-flopping');
});

test('Wide desktop composer (768px/754px) keeps 4-segment bar centered inline via snug density, drops cleanly on narrow screens, and localizes 上下文 vs Ctx', () => {
  // Exact live Antigravity desktop geometry (2048px window -> 768px composer, 754px footer, left=202px, right=217px -> 327px freeWidth)
  const domZh = buildComposerDom({ withExplicitFooter: true, boxWidth: 768, footerWidth: 754, modelWidth: 174, rightWidth: 217 });
  const envZh = mountTelemetryBundle(domZh, {
    lang: 'zh-CN',
    telemetryLayout: 'compact',
    telemetryQuotaDisplay: 'both',
    modules: {
      metrics: true,
      topbarCapsules: true,
      bottomStatusBar: true,
      turnMetrics: true,
      promptSuggestions: false,
      deadlockHealer: false
    }
  });

  const snap = makeUnifiedSnapshot(domZh.cid);
  snap.session.contextPct = 15.2;
  snap.session.contextLevel = 'normal';
  envZh.win.__ag_render_metrics(snap);

  const pillZh = envZh.doc.getElementById('ag-live-metrics-pill');
  const textZh = pillZh.querySelector('.ag-live-metrics-text');

  // 1) Official Chinese active -> must render "上下文 15%" (never mixed "Ctx 15%") and "周 87%"
  assert.match(textZh.innerHTML, />上下文<\/span><strong>15%<\/strong>/, 'Chinese mode must show 上下文 15%');
  assert.doesNotMatch(textZh.innerHTML, />Ctx<\/span>/, 'Chinese mode must not leak English Ctx abbreviation');
  assert.match(textZh.innerHTML, /周 87%/, 'Chinese mode must show 周 for weekly quota');

  // Simulate realistic 4-segment rendered widths: 336px normal -> 292px under snug inline density
  Object.defineProperty(textZh, 'scrollWidth', {
    configurable: true,
    get() {
      return pillZh.getAttribute('data-ag-inline-density') === 'snug' ? 292 : 336;
    }
  });

  // 2) Initial wide desktop layout (freeWidth = 754 - 202 - 217 - 8 = 327px >= 292+6=298px): stays centered inline in leftGroup!
  envZh.triggerResize();
  assert.equal(pillZh.getAttribute('data-ag-row-mode'), 'middle', 'wide desktop composer must stay inline on toolbar row');
  assert.equal(pillZh.getAttribute('data-ag-inline-density'), 'snug', 'snug inline density must activate when normal width slightly exceeds freeWidth');
  assert.equal(pillZh.parentElement, domZh.leftGroup, 'inline bar must mount inside leftGroup between left and right controls');
  assert.equal(domZh.footer.getAttribute('data-ag-row-mode'), 'middle');

  // 3) Narrow screen / split pane (boxWidth=560, footerWidth=546 -> freeWidth=119px): drops cleanly to centered bottom row without snug attr
  domZh.inputBox._width = 560;
  domZh.footer._width = 546;
  envZh.triggerResize();
  assert.equal(pillZh.getAttribute('data-ag-row-mode'), 'bottom', 'narrow screen must drop cleanly to dedicated bottom row');
  assert.equal(pillZh.getAttribute('data-ag-inline-density'), null, 'bottom row must clear snug inline density');
  assert.equal(pillZh.parentElement, domZh.card);
  assert.equal(domZh.footer.nextElementSibling, pillZh);

  // 4) Expanding back to wide desktop (freeWidth=327px >= 298+24=322px): returns cleanly to inline middle row
  domZh.inputBox._width = 768;
  domZh.footer._width = 754;
  envZh.triggerResize();
  assert.equal(pillZh.getAttribute('data-ag-row-mode'), 'middle', 'returning to wide screen must restore inline toolbar row');
  assert.equal(pillZh.getAttribute('data-ag-inline-density'), 'snug');
  assert.equal(pillZh.parentElement, domZh.leftGroup);

  // 5) English mode falls back cleanly to Ctx & Wk
  const domEn = buildComposerDom({ withExplicitFooter: true, boxWidth: 768, footerWidth: 754, modelWidth: 174, rightWidth: 217 });
  const envEn = mountTelemetryBundle(domEn, {
    telemetryLayout: 'compact',
    telemetryQuotaDisplay: 'both',
    modules: {
      metrics: true,
      topbarCapsules: true,
      bottomStatusBar: true,
      turnMetrics: true,
      promptSuggestions: false,
      deadlockHealer: false
    }
  });
  envEn.win.__ag_render_metrics(snap);
  const textEn = envEn.doc.getElementById('ag-live-metrics-pill').querySelector('.ag-live-metrics-text');
  assert.match(textEn.innerHTML, />Ctx<\/span><strong>15%<\/strong>/, 'English mode must fall back to Ctx');
  assert.match(textEn.innerHTML, /Wk 87%/, 'English mode must use Wk for weekly quota');
});

test('Topbar mounts strictly 3 capsules (Gemini / Claude / Speed) before right-side native controls with anti-occlusion collapse', () => {
  const dom = buildComposerDom({ withTitlebar: true, titlebarWidth: 900, withCid: false });
  const env = mountTelemetryBundle(dom);

  // Home page snapshot with cid === '' and hasData === false MUST still populate topbar quota capsules!
  const homeSnap = makeUnifiedSnapshot('', { hasData: false, speed: null, tokens: null, session: null, turns: [] });
  env.win.__ag_render_metrics(homeSnap);

  const host = env.doc.getElementById('ag-topbar-capsules');
  assert.ok(host, 'topbar capsules host should mount into titlebar');
  assert.equal(host.parentElement, dom.titlebarRight, 'should mount inside right native control group');
  assert.equal(host.nextElementSibling, dom.openIdeBtn, 'should mount strictly BEFORE native Open IDE control');

  const capsules = host.querySelectorAll('.ag-top-capsule');
  assert.equal(capsules.length, 3, 'topbar MUST render strictly 3 capsules');
  assert.deepEqual(
    capsules.map((c) => c.getAttribute('data-ag-top-capsule')),
    ['gemini', 'claude', 'speed']
  );

  // Verify zero extraneous context / token / CLI capsules
  assert.equal(host.querySelector('[data-ag-top-capsule="context"]'), null);
  assert.equal(host.querySelector('[data-ag-top-capsule="tokens"]'), null);
  assert.equal(host.querySelector('[data-ag-top-capsule="cli"]'), null);
  assert.match(capsules[0].innerHTML, /Gemini/);
  assert.match(capsules[0].innerHTML, /48%/);
  assert.match(capsules[1].innerHTML, /Claude/);
  assert.match(capsules[1].innerHTML, /21%/);
  assert.match(capsules[2].innerHTML, /tok\/s/);

  assert.equal(env.intervals.get(env.win.__ag_metrics_route_watcher), 3000);
  assert.equal(env.intervals.get(env.win.__ag_live_probe_timer), 2000);
  const writes = [];
  for (const el of [host, ...capsules]) {
    const original = el.setAttribute.bind(el);
    el.setAttribute = (name, value) => {
      if (['data-quota-level', 'aria-label', 'data-running', 'data-top-density'].includes(name)) writes.push(name);
      original(name, value);
    };
  }
  env.win.__ag_render_metrics(homeSnap);
  env.triggerResize();
  assert.deepEqual(writes, []);

  // Responsive anti-occlusion collapse when titlebar narrows
  dom.titlebar._width = 450; // avail = 450 - 140 - 110 - 24 = 176 -> compact
  env.triggerResize();
  assert.equal(host.getAttribute('data-top-density'), 'compact');
  assert.deepEqual(writes, ['data-top-density']);

  dom.titlebar._width = 320; // avail = 320 - 140 - 110 - 24 = 46 -> hidden (prevents overlapping native controls)
  env.triggerResize();
  assert.equal(host.getAttribute('data-top-density'), 'hidden');

  // Clicking topbar Gemini capsule pins its quota detail card; Argon hidden when null
  capsules[0].dispatchEvent({ type: 'click' });
  const topTt = env.doc.getElementById('ag-topbar-tooltip');
  assert.ok(topTt);
  assert.equal(topTt.getAttribute('data-visible'), '1');
  assert.equal(topTt.getAttribute('data-ag-card-type'), 'gemini');
  assert.match(topTt.innerHTML, /Gemini Models/);
  assert.match(topTt.innerHTML, /48\.1%/);
  assert.doesNotMatch(topTt.innerHTML, /Argon/, 'Argon row must remain hidden when quota.pools.argon === null');

  // Escape closes pinned topbar card
  env.win.dispatchWinEvent('keydown', { key: 'Escape' });
  assert.equal(topTt.getAttribute('data-visible'), null);

  // When topbarCapsules module is disabled, topbar does not mount
  const domOff = buildComposerDom({ withTitlebar: true });
  const envOff = mountTelemetryBundle(domOff, {
    modules: { metrics: true, topbarCapsules: false, bottomStatusBar: true, turnMetrics: true }
  });
  envOff.win.__ag_render_metrics(makeUnifiedSnapshot(domOff.cid));
  assert.equal(envOff.doc.getElementById('ag-topbar-capsules'), null);
  assert.ok(envOff.doc.getElementById('ag-live-metrics-pill'), 'bottom bar stays mounted when only topbar is disabled');
});

test('Bottom bar renders 4 segments, enforces 250ms hover debounce & 350ms fast switch, waveform<->cat, cache pill, quota modes, step drawer & sqlite-fallback', () => {
  const dom = buildComposerDom();
  const env = mountTelemetryBundle(dom, {
    telemetryLayout: 'compact',
    telemetrySpeedView: 'waveform',
    telemetryQuotaDisplay: 'both'
  });

  const snap = makeUnifiedSnapshot(dom.cid);
  env.win.__ag_render_metrics(snap);

  const pill = env.doc.getElementById('ag-live-metrics-pill');
  const textEl = pill.querySelector('.ag-live-metrics-text');
  assert.ok(textEl, 'bottom fused bar text wrapper must exist');
  assert.match(textEl.innerHTML, /ag-ctx-pending-dot ag-dot-idle/, 'Codex 4-state status dot preserved');
  assert.match(textEl.innerHTML, /\/compact/, '>=75% context must display /compact hint');

  const segs = textEl.querySelectorAll('.ag-bar-seg');
  assert.equal(segs.length, 4, 'bottom bar must render exactly 4 independent segments');
  assert.deepEqual(
    segs.map((s) => s.getAttribute('data-ag-card')),
    ['speed', 'tokens', 'quota', 'context']
  );

  // 1) 250ms hover debounce on Speed segment
  segs[0].dispatchEvent({ type: 'mouseover' });
  env.advanceTime(200);
  let tt = env.doc.getElementById('ag-live-metrics-tooltip');
  assert.ok(!tt || tt.getAttribute('data-visible') !== '1', 'must NOT open before 250ms debounce');

  env.advanceTime(60);
  tt = env.doc.getElementById('ag-live-metrics-tooltip');
  assert.ok(tt);
  assert.equal(tt.getAttribute('data-visible'), '1');
  assert.equal(tt.getAttribute('data-ag-card-type'), 'speed');
  assert.match(tt.innerHTML, /ag-speed-trail-wave/, 'default speed view should render waveform');
  assert.match(tt.innerHTML, /118\.2/, 'speed card hero must lead with end-to-end speed');
  assert.match(tt.innerHTML, /纯吐字均速.*132\.4/, 'speed card must retain sustained decode average');
  assert.match(tt.innerHTML, /纯吐字峰值.*168\.5/, 'speed card must retain sustained decode peak');
  assert.match(tt.innerHTML, /最新单步体感.*121\.0/, 'speed card must show latest single-step e2e speed');

  // Toggle waveform -> pixel cat inside Speed card
  const catBtn = tt.querySelector('[data-ag-speed-view="cat"]');
  assert.ok(catBtn, 'speed card should contain pixel cat toggle button');
  catBtn.dispatchEvent({ type: 'click' });
  assert.match(tt.innerHTML, /ag-speed-trail-cat/, 'toggling to cat must render pixel cat trail');
  assert.equal(env.settingsPatches[env.settingsPatches.length - 1].patch.telemetrySpeedView, 'cat');

  // 2) Fast card switch (0ms while open, and within 350ms warm window after leaving)
  segs[1].dispatchEvent({ type: 'mouseover' });
  assert.equal(tt.getAttribute('data-ag-card-type'), 'tokens', 'hovering another segment while open switches immediately');
  assert.match(tt.innerHTML, /缓存命中 83\.8%/, 'tokens card must display explicit cache hit rate capsule');
  assert.match(tt.innerHTML, /589,500/);

  // Leave pill -> closes after 120ms, warm window lasts 350ms from leave
  pill.dispatchEvent({ type: 'mouseleave' });
  env.advanceTime(130);
  assert.equal(tt.getAttribute('data-visible'), null, 'card closes after leave grace');

  // Re-enter Quota segment within 350ms warm window -> opens immediately (0ms!)
  env.advanceTime(100); // total 230ms < 350ms warm window
  segs[2].dispatchEvent({ type: 'mouseover' });
  assert.equal(tt.getAttribute('data-visible'), '1', 'warm window (350ms) enables instant card switch');
  assert.equal(tt.getAttribute('data-ag-card-type'), 'quota');
  assert.doesNotMatch(tt.innerHTML, /Argon/, 'Argon folding row must be hidden when quota.pools.argon === null');
  assert.match(tt.innerHTML, /重置前预计余 32\.4%/, 'non-exhausting etaText="—" must render projectedRemainingPct');
  assert.match(tt.innerHTML, /本周期暂无消耗/, 'idle outlook must render idle forecast copy');

  // Switch quota display mode to compact (角标) and verify corner badge dot on Claude pool (weekly 20.7% <= 25%)
  const compactModeBtn = tt.querySelector('[data-ag-quota-display="compact"]');
  assert.ok(compactModeBtn);
  compactModeBtn.dispatchEvent({ type: 'click' });
  assert.equal(env.settingsPatches[env.settingsPatches.length - 1].patch.telemetryQuotaDisplay, 'compact');

  // Switch active pool to Claude (5h 100%, weekly 20.7%) -> compact mode must show data-quota-dot="warn" & full exhaust copy
  const claudeSib = tt.querySelector('[data-ag-quota-pool="claude"]');
  assert.ok(claudeSib);
  claudeSib.dispatchEvent({ type: 'click' });
  assert.match(tt.innerHTML, /预计 15h 后耗尽（提前 2天 20h）/, 'exhausting bare etaText="15h" must render full Chinese exhaust forecast');
  assert.match(tt.innerHTML, /预热采样中/, 'warmingUp burnPrediction must render warming label');
  const updatedQuotaSeg = textEl.querySelector('[data-ag-card="quota"]');
  assert.equal(updatedQuotaSeg.getAttribute('data-quota-dot'), 'warn', 'compact mode must show warning dot when hidden weekly window <= 25%');

  // 3) Context card: honest sqlite-fallback display + 5-category step breakdown drawer + >=90% critical threshold
  const freshCtxSeg = textEl.querySelector('[data-ag-card="context"]');
  freshCtxSeg.dispatchEvent({ type: 'click' });
  assert.equal(tt.getAttribute('data-ag-card-type'), 'context');
  assert.equal(tt.getAttribute('data-level'), 'warning', '78% context must be warning level (>=75%)');
  assert.match(tt.innerHTML, /本地实测构成（降级）/, 'sqlite-fallback must be honestly labelled');
  assert.doesNotMatch(tt.innerHTML, /data-ag-steps-drawer="1"/, 'step drawer closed initially');

  const stepsToggle = tt.querySelector('[data-ag-toggle-steps="1"]');
  assert.ok(stepsToggle, 'rounds/steps drawer trigger must exist');
  stepsToggle.dispatchEvent({ type: 'click' });
  assert.match(tt.innerHTML, /data-ag-steps-drawer="1"/, 'clicking rounds/steps pill opens 5-category drawer');
  assert.match(tt.innerHTML, /步数 5 分类统计/);
  assert.match(tt.innerHTML, /规划/);
  assert.match(tt.innerHTML, /工具/);

  // Update snapshot with contextPct = 92% (>=90% critical), host-8cat composition, running status, and argon non-null
  const critSnap = makeUnifiedSnapshot(dom.cid);
  critSnap.session.contextPct = 92.4;
  critSnap.session.contextLevel = 'critical';
  critSnap.session.composition = {
    mode: 'host-8cat',
    usedTokens: 473088,
    maxTokens: 512000,
    source: 'host-token-groups',
    items: [
      { key: 'systemPrompt', label: '系统提示词', tokens: 12000, pct: 2.5, limitPct: 2.3 },
      { key: 'mcpTools', label: 'MCP 工具', tokens: 8000, pct: 1.7, limitPct: 1.6 },
      { key: 'chatMessages', label: '对话消息', tokens: 453088, pct: 95.8, limitPct: 88.5 }
    ]
  };
  critSnap.status = { pendingKind: 'llm', totalSteps: 17, totalGenerations: 7 };
  critSnap.quota.pools.argon = {
    key: 'argon',
    id: 'argon',
    label: 'Argon',
    displayName: 'Gemini Argon',
    '5h': null,
    weekly: { window: 'weekly', available: true, disabled: false, remainingFraction: 0.65, remainingPct: 65, level: 'ok', resetAtMs: 1764500000000 }
  };
  env.win.__ag_render_metrics(critSnap);
  assert.equal(tt.getAttribute('data-level'), 'critical', '92.4% context must trigger critical level (>=90%)');
  assert.match(tt.innerHTML, /建议立即 \/compact/);
  assert.match(tt.innerHTML, /宿主 8 分类精确构成/, 'host-8cat mode should show exact host composition badge');
  assert.match(textEl.innerHTML, /ag-dot-running/, 'active llm step must drive Codex running status dot');

  // Re-open quota card and confirm Argon sibling row now appears when non-null
  textEl.querySelector('[data-ag-card="quota"]').dispatchEvent({ type: 'click' });
  assert.match(tt.innerHTML, /Gemini Argon/, 'Argon folding row must appear when quota.pools.argon !== null');
});

test('Per-turn trailing badges render agy-context-dashboard format, omit missing fields cleanly, and share >=75%/90% thresholds', () => {
  const dom = buildComposerDom();
  const toolbarFull = new FakeElement('DIV', {
    attrs: { 'data-testid': 'cascade-system-message-toolbar' }
  });
  const leadingSpacerDiv = new FakeElement('DIV');
  const rowFull = new FakeElement('DIV');
  const copyBtnFull = new FakeElement('BUTTON', { textContent: 'Copy' });
  rowFull.appendChild(copyBtnFull);
  toolbarFull.appendChild(leadingSpacerDiv);
  toolbarFull.appendChild(rowFull);
  toolbarFull.__reactFiber$test = {
    memoizedProps: {
      showThumbsUpDown: true,
      steps: [{ metadata: { sourceTrajectoryStepInfo: { stepIndex: 12, metadataIndex: 3 } } }]
    },
    return: {
      memoizedProps: { cascadeId: dom.cid, trajectorySteps: [], trajectoryLength: 16 }
    }
  };
  dom.convView.appendChild(toolbarFull);

  const toolbarPartial = new FakeElement('DIV', {
    attrs: { 'data-testid': 'cascade-system-message-toolbar' }
  });
  const rowPartial = new FakeElement('DIV');
  rowPartial.appendChild(new FakeElement('BUTTON', { textContent: 'Copy' }));
  toolbarPartial.appendChild(rowPartial);
  toolbarPartial.__reactFiber$test = {
    memoizedProps: {
      showThumbsUpDown: true,
      steps: [{ metadata: { sourceTrajectoryStepInfo: { stepIndex: 20, metadataIndex: 6 } } }]
    },
    return: {
      memoizedProps: { cascadeId: dom.cid, trajectorySteps: [], trajectoryLength: 22 }
    }
  };
  dom.convView.appendChild(toolbarPartial);

  const env = mountTelemetryBundle(dom);
  const snap = makeUnifiedSnapshot(dom.cid);
  snap.turns.push({
    turnIndex: 2,
    startStepIdx: 17,
    endStepIdx: 22,
    minGenIdx: 6,
    maxGenIdx: 6,
    model: 'Claude Opus',
    stepCount: 4,
    contextUsed: 465000,
    contextLimit: 512000,
    contextPct: 90.8,
    contextLevel: 'critical',
    decodeTps: null,
    e2eTps: null,
    ttftMs: null,
    streamDurationMs: 0,
    totalDurationMs: 0,
    totalTokens: 12000,
    cacheRead: 0,
    cacheWrite: 0,
    uncachedInput: 10000,
    output: 2000,
    thinking: 0,
    response: 2000,
    cacheHitRate: null
  });
  env.win.__ag_render_metrics(snap);

  const badge1 = rowFull.firstElementChild;
  assert.equal(leadingSpacerDiv.children.length, 0, '2.35.1+ multi-div toolbar must mount badge into last direct div, not leading div');
  assert.equal(rowFull.getAttribute('data-ag-turn-row'), '1', 'action row must receive data-ag-turn-row="1"');
  assert.ok(badge1 && badge1.classList.contains('ag-turn-metrics'), 'badge must prepend to left of toolbar buttons');
  assert.match(badge1.innerHTML, /Gemini 4 Neon/);
  assert.match(badge1.innerHTML, /∿ 118\.2 tok\/s/);
  assert.match(badge1.__agTurnTtHtml, /纯吐字 145\.1 tok\/s/);
  assert.match(badge1.innerHTML, /⛁ 589\.5K tok/);
  assert.match(badge1.innerHTML, /缓存 83\.8%/);
  assert.match(badge1.innerHTML, /16步/);
  assert.match(badge1.__agTurnTtHtml, /ag-tmt-ctx-warn/, '78% turn context must use unified warning class');

  const badge2 = rowPartial.firstElementChild;
  assert.ok(badge2 && badge2.classList.contains('ag-turn-metrics'));
  assert.match(badge2.innerHTML, /Claude Opus/);
  assert.match(badge2.innerHTML, /⛁ 12\.0K tok/);
  assert.match(badge2.innerHTML, /4步/);
  assert.doesNotMatch(badge2.innerHTML, /tok\/s|缓存|NaN|undefined|null/, 'missing fields must be gracefully omitted without fake numbers');
  assert.match(badge2.__agTurnTtHtml, /ag-tmt-ctx-crit/, '90.8% turn context must use unified critical class');
});

test('Cross-session cid isolation prevents leaking data to new/side panes, picks freshest quota by fetchedAtMs, and avoids 0/0 empty output labels', () => {
  const dom = buildComposerDom({ withTitlebar: true });
  const cidA = dom.cid;
  const cidB = '99999999-1111-4222-8333-444444444444';
  const cidS = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

  // Mount a coexisting Side Question pane with uncached cidS
  const sideContent = new FakeElement('DIV', {
    attrs: { 'data-testid': 'side-question-tab-content' }
  });
  const sideConv = new FakeElement('DIV', {
    attrs: { 'data-testid': 'side-question-tab-conversation', 'data-cascade-id': cidS }
  });
  const sideBox = new FakeElement('DIV', {
    id: 'antigravity.agentSidePanelInputBox',
    computedStyle: { display: 'flex', flexDirection: 'column' },
    width: 480
  });
  const sideCard = new FakeElement('DIV', {
    computedStyle: { display: 'flex', flexDirection: 'column' },
    width: 476
  });
  const sideFooter = new FakeElement('DIV', {
    className: 'agy-composer-footer flex w-full items-center justify-between',
    attrs: { 'data-agent-composer-root': '' },
    computedStyle: { display: 'flex', flexDirection: 'row' },
    width: 470
  });
  const sideLeft = new FakeElement('DIV', { computedStyle: { display: 'flex', flexDirection: 'row' }, width: 220 });
  sideLeft.appendChild(new FakeElement('BUTTON', { attrs: { 'data-testid': 'model-selector-trigger' }, width: 120 }));
  const sideRight = new FakeElement('DIV', { computedStyle: { display: 'flex', flexDirection: 'row' }, width: 100 });
  sideFooter.appendChild(sideLeft);
  sideFooter.appendChild(sideRight);
  sideCard.appendChild(sideFooter);
  sideBox.appendChild(sideCard);
  sideContent.appendChild(sideConv);
  sideContent.appendChild(sideBox);
  dom.body.appendChild(sideContent);

  const env = mountTelemetryBundle(dom);
  const snapA = makeUnifiedSnapshot(cidA);
  snapA.quota.fetchedAtMs = 1000;
  snapA.quota.pools.gemini['5h'].remainingPct = 48.1;
  env.win.__ag_render_metrics(snapA);

  // Side pane (cidS, uncached) MUST NOT inherit cidA's speed/tokens/context!
  const sidePill = env.doc.getElementById('ag-side-metrics-pill');
  assert.ok(sidePill, 'side pane pill should mount');
  const sideText = sidePill.querySelector('.ag-live-metrics-text');
  assert.doesNotMatch(sideText.innerHTML, /118\.2|145\.1|589\.5K|78%/, 'uncached side pane must not leak cidA session metrics');

  // Switch main route to uncached cidB -> main bar & topbar speed must reset to empty, never showing cidA's metrics!
  env.win.location.pathname = '/c/' + cidB;
  dom.convView.setAttribute('data-cascade-id', cidB);
  env.win.__ag_on_route_change();

  const mainText = env.doc.getElementById('ag-live-metrics-pill').querySelector('.ag-live-metrics-text');
  assert.doesNotMatch(mainText.innerHTML, /118\.2|145\.1|589\.5K|78%/, 'switching to uncached cidB must not leak cidA metrics');
  const topSpeed = env.doc.getElementById('ag-topbar-capsules').querySelector('[data-ag-top-capsule="speed"]');
  assert.doesNotMatch(topSpeed.innerHTML, /118\.2|145\.1/, 'topbar speed must not leak cidA speed into uncached cidB');

  // Push empty zero-output snapshot for cidB with FRESHER quota (fetchedAtMs: 2000, gemini 5h = 33.9%)
  const snapB = makeUnifiedSnapshot(cidB, {
    hasData: false,
    speed: {
      latestDecodeTps: null,
      sessionDecodeTps: null,
      e2eTps: null,
      ttftLatestMs: null,
      ttftP50Ms: null,
      peakDecodeTps: null,
      modelDurationMs: 0,
      toolDurationMs: 0,
      outputTokens: 0,
      thinkingTokens: 0,
      responseTokens: 0,
      samples: []
    },
    tokens: {
      totalTokens: 0,
      inputAll: 0,
      cacheRead: 0,
      cacheWrite: 0,
      uncachedInput: 0,
      output: 0,
      thinking: 0,
      response: 0,
      cacheHitRate: null,
      latestCacheHitRate: null,
      todayTotal: null,
      monthTotal: null
    }
  });
  snapB.quota.fetchedAtMs = 2000;
  snapB.quota.pools.gemini['5h'].remainingPct = 33.9;
  env.win.__ag_render_metrics(snapB);

  // Verify 0/0 output breakdown shows clean empty state instead of "正文 0 / 思考 0" or "思考 0 · 正文 0"
  mainText.querySelector('[data-ag-card="speed"]').dispatchEvent({ type: 'click' });
  const tt = env.doc.getElementById('ag-live-metrics-tooltip');
  assert.doesNotMatch(tt.innerHTML, /正文 0|思考 0/, 'speed card must not display 0/0 output breakdown on empty session');

  mainText.querySelector('[data-ag-card="tokens"]').dispatchEvent({ type: 'click' });
  assert.doesNotMatch(tt.innerHTML, /思考 0|正文 0/, 'tokens card must not display 0/0 breakdown on empty session');
  assert.match(tt.innerHTML, /本会话实测 Token 累计/);

  // Switch BACK to cached cidA (whose cached quota has OLDER fetchedAtMs: 1000 / 48.1%) -> MUST keep fresher 34% (33.9%)!
  env.win.location.pathname = '/c/' + cidA;
  dom.convView.setAttribute('data-cascade-id', cidA);
  env.win.__ag_on_route_change();

  const topGem = env.doc.getElementById('ag-topbar-capsules').querySelector('[data-ag-top-capsule="gemini"]');
  assert.match(topGem.innerHTML, /34%/, 'topbar must retain fresher quota (fetchedAtMs 2000 -> 34%) over stale cached cidA quota (48%)');
  assert.match(mainText.innerHTML, /5h 34%/, 'bottom bar must retain fresher quota over stale cached cidA quota');
});

test('Telemetry & settings CSS support official appearance and contain zero legacy Antigravity-Token-Context or telemetryCacheMode references', () => {
  const telemetryCss = fs.readFileSync(path.join(ROOT_DIR, 'core', 'styles', '30-telemetry.css'), 'utf8');
  const settingsCss = fs.readFileSync(path.join(ROOT_DIR, 'core', 'styles', '45-settings-ui.css'), 'utf8');
  const telemetryJs = fs.readFileSync(path.join(ROOT_DIR, 'core', 'runtime', '50-telemetry-ui.js'), 'utf8');
  const settingsJs = fs.readFileSync(path.join(ROOT_DIR, 'core', 'runtime', '75-settings-ui.js'), 'utf8');

  for (const [name, content] of [
    ['30-telemetry.css', telemetryCss],
    ['45-settings-ui.css', settingsCss],
    ['50-telemetry-ui.js', telemetryJs],
    ['75-settings-ui.js', settingsJs]
  ]) {
    assert.doesNotMatch(content, /Antigravity-Token-Context/i, `${name} must not reference legacy Antigravity-Token-Context`);
    assert.doesNotMatch(content, /telemetryCacheMode/, `${name} must not reference removed telemetryCacheMode`);
  }

  assert.match(telemetryCss, /#ag-topbar-capsules/);
  assert.match(telemetryCss, /html\[data-ag-theme-mode="dark"\]/);
  assert.match(telemetryCss, /#FFFFFF/i);
  assert.match(telemetryCss, /#232323/i);
  assert.match(telemetryCss, /\.ag-ctx-pending-dot/);
  assert.match(telemetryCss, /\.ag-speed-trail-cat/);
  assert.match(telemetryCss, /\.ag-comp-seg-other/);
  assert.match(telemetryCss, /div\[data-ag-row-mode\]:not\(#ag-live-metrics-pill\):not\(\.ag-live-metrics-pill\) > div:last-child/, 'bottom-row pill text must not inherit margin-left:auto right-alignment');
  assert.match(telemetryCss, /\[data-ag-inline-density="snug"\]/);
  assert.match(telemetryCss, /html\.dark body/);
  assert.match(settingsCss, /is-muted-group/);

  const baseCss = fs.readFileSync(path.join(ROOT_DIR, 'core', 'styles', '00-base.css'), 'utf8');
  for (const label of ['Search', '搜索']) {
    assert.ok(baseCss.includes('input[placeholder*="' + label + '"]:is(:focus, :focus-visible)'));
  }
  assert.doesNotMatch(baseCss, /font|background|(?:^|\s)color:|#[\da-f]{3,8}|backdrop-filter|composer|voice-live-pill/i);
  assert.doesNotMatch(settingsCss, /data-ag-preset/);
});

test('v2.36.0 Swarm iframe skips telemetry timers/listeners and guards; Orchestrator/Hydrogen/Argon resolve to gemini pool', () => {
  const runtimeDir = path.join(ROOT_DIR, 'core', 'runtime');
  const parts = ['00-head.js', '10-guards.js', '20-theme-sync.js', '30-antigravity-probe.js', '40-status-machine.js', '50-telemetry-ui.js', '90-tail.js'];
  const src = parts.map((f) => fs.readFileSync(path.join(runtimeDir, f), 'utf8')).join('\n');

  let intervalCalls = 0;
  let winListeners = 0;
  let docListeners = 0;
  const htmlEl = new FakeElement('HTML');
  const headEl = new FakeElement('HEAD');
  const bodyEl = new FakeElement('BODY');
  const fakeDoc = {
    documentElement: htmlEl,
    head: headEl,
    body: bodyEl,
    hidden: false,
    getElementById: () => null,
    createElement: (tag) => new FakeElement(tag),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => { docListeners += 1; },
    removeEventListener: () => {}
  };
  const fakeHistory = { pushState() {}, replaceState() {} };
  const origPush = fakeHistory.pushState;
  const sandbox = {
    document: fakeDoc,
    history: fakeHistory,
    location: { protocol: 'plugin:', hostname: 'swarm--swarm_board-59926', pathname: '/', search: '', href: 'plugin://swarm--swarm_board-59926/' },
    navigator: { platform: 'MacIntel', onLine: true },
    setInterval: () => { intervalCalls += 1; return intervalCalls; },
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    addEventListener: () => { winListeners += 1; },
    removeEventListener: () => {},
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    console: { log() {}, warn() {}, error() {} }
  };
  sandbox.window = sandbox;
  sandbox.top = {};
  sandbox.__AG_BOOT_PAYLOAD__ = {
    version: '1.4.0-swarm-guard',
    enabled: true,
    modules: { metrics: true, topbarCapsules: true, bottomStatusBar: true, turnMetrics: true, deadlockHealer: true }
  };
  vm.createContext(sandbox);
  vm.runInContext(src, sandbox);

  assert.equal(intervalCalls, 0, 'Swarm iframe must not start telemetry setInterval loops');
  assert.equal(winListeners, 0, 'Swarm iframe must not attach telemetry/zoom window listeners');
  assert.equal(docListeners, 0, 'Swarm iframe must not attach telemetry/deadlock document listeners');
  assert.equal(fakeHistory.pushState, origPush, 'Swarm iframe must not monkey-patch history.pushState');

  // Verify v2.36.0 model pool inference: Orchestrator / Hydrogen / Argon (when pools.argon is null) map to gemini
  const dom = buildComposerDom({ withTitlebar: true });
  const env = mountTelemetryBundle(dom);
  const cid = dom.cid;
  const snap = makeUnifiedSnapshot(cid);
  snap.quota.activePoolKey = null;
  snap.quota.pools.argon = null;
  snap.quota.pools.gemini['5h'].remainingPct = 88;
  snap.quota.pools.claude['5h'].remainingPct = 100;
  for (const label of ['Orchestrator (Neon)', 'Gemini 4 Hydrogen (Extra High)', 'Gemini 4 Argon (High)']) {
    dom.modelTrigger.setAttribute('aria-label', 'Select model, current: ' + label);
    snap.session.model = label;
    env.win.__ag_render_metrics(snap);
    const pillText = env.doc.getElementById('ag-live-metrics-pill').querySelector('.ag-live-metrics-text');
    assert.match(pillText.innerHTML, /5h 88%/, `${label} must resolve to gemini pool (88%)`);
  }
});

test('v2.40.0 split panes mount topbar capsules on top-right pane and bind bottom bar to route-matching conversation-view', () => {
  const cidLeft = '11111111-2222-3333-4444-555555555555';
  const cidRight = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const body = new FakeElement('BODY');
  body._isRoot = true;

  const splitRoot = new FakeElement('DIV', { attrs: { 'data-split-panes': 'true' } });
  const makePane = (paneCid, isTopRight, tbWidth, annWidth) => {
    const paneAttrs = { 'data-tiling-pane': 'top' };
    if (isTopRight) paneAttrs['data-edge-right'] = '';
    const pane = new FakeElement('DIV', { attrs: paneAttrs });

    const tb = new FakeElement('DIV', {
      className: 'flex w-full items-center justify-between @container/titlebar',
      computedStyle: { display: 'flex', flexDirection: 'row' },
      left: isTopRight ? 500 : 0,
      top: 0,
      width: tbWidth,
      height: 40
    });
    const titleSlot = new FakeElement('DIV', { width: 120, height: 24 });
    tb.appendChild(titleSlot);
    if (annWidth > 0) {
      const ann = new FakeElement('DIV', {
        attrs: { 'data-testid': 'titlebar-service-announcement-slot' },
        width: annWidth,
        height: 24
      });
      tb.appendChild(ann);
    }
    const rightGroup = new FakeElement('DIV', {
      className: 'shrink-0 flex items-center gap-1',
      computedStyle: { display: 'flex', flexDirection: 'row' },
      width: 80,
      height: 28
    });
    const nativeBtn = new FakeElement('BUTTON', { width: 28, height: 28 });
    rightGroup.appendChild(nativeBtn);
    tb.appendChild(rightGroup);
    pane.appendChild(tb);

    const view = new FakeElement('DIV', {
      attrs: { 'data-testid': 'conversation-view', 'data-cascade-id': paneCid }
    });
    const box = new FakeElement('DIV', {
      id: 'antigravity.agentSidePanelInputBox',
      width: 760,
      height: 100
    });
    const footer = new FakeElement('DIV', {
      className: 'flex items-center justify-between gap-2 px-2 py-1',
      computedStyle: { display: 'flex', flexDirection: 'row' },
      width: 740,
      height: 32
    });
    const leftGroup = new FakeElement('DIV', {
      className: 'flex items-center gap-1',
      computedStyle: { display: 'flex', flexDirection: 'row' },
      width: 210,
      height: 28
    });
    const modelTrigger = new FakeElement('BUTTON', {
      attrs: {
        'data-testid': 'model-selector-trigger',
        'aria-label': 'Select model, current: Gemini 4 Neon (Extra High)'
      },
      width: 174,
      height: 28
    });
    leftGroup.appendChild(modelTrigger);
    const rightControls = new FakeElement('DIV', {
      className: 'flex items-center gap-1',
      computedStyle: { display: 'flex', flexDirection: 'row' },
      width: 140,
      height: 28
    });
    const sendBtn = new FakeElement('BUTTON', {
      attrs: { 'data-testid': 'send-button' },
      width: 28,
      height: 28
    });
    rightControls.appendChild(sendBtn);
    footer.appendChild(leftGroup);
    footer.appendChild(rightControls);
    box.appendChild(footer);
    view.appendChild(box);
    pane.appendChild(view);

    return { pane, tb, rightGroup, box, view, modelTrigger };
  };

  const left = makePane(cidLeft, false, 480, 0);
  const right = makePane(cidRight, true, 520, 190);
  splitRoot.appendChild(left.pane);
  splitRoot.appendChild(right.pane);
  body.appendChild(splitRoot);

  const env = mountTelemetryBundle({ body, cid: cidRight });
  const snapRight = makeUnifiedSnapshot(cidRight);
  env.win.__ag_render_metrics(snapRight);

  const topbarHost = env.doc.getElementById('ag-topbar-capsules');
  assert.ok(topbarHost, 'Topbar capsules must mount in split pane mode');
  assert.equal(topbarHost.parentElement, right.rightGroup, 'Topbar capsules must prefer top-right split pane titlebar');
  assert.equal(
    topbarHost.getAttribute('data-top-density'),
    'tight',
    'Service announcement slot width (190px) must reduce available topbar width (520-120-28-190-24=158 -> tight)'
  );

  const pill = env.doc.getElementById('ag-live-metrics-pill');
  assert.ok(pill, 'Bottom metrics pill must mount in split pane mode');
  assert.ok(
    right.box.contains(pill),
    'Bottom metrics pill must mount inside the split pane matching route cidRight, not the first DOM pane cidLeft'
  );
  assert.equal(left.box.contains(pill), false);
});

for (const control of ['fg-stage-exit-split-button', 'rc-status-pill']) {
  test(control + ' in titlebar right cluster triggers density adaptation', () => {
    const dom = buildComposerDom({ withTitlebar: true, titlebarWidth: 620 });
    const env = mountTelemetryBundle(dom);
    env.win.__ag_render_metrics(makeUnifiedSnapshot(dom.cid));

    const host = env.doc.getElementById('ag-topbar-capsules');
    assert.ok(host, 'Topbar capsules must mount');
    assert.equal(host.getAttribute('data-top-density'), 'wide', '620px titlebar without extra controls starts wide');

    const button = new FakeElement('BUTTON', {
      attrs: { 'data-testid': control },
      width: 96,
      height: 24
    });
    const rightGroup = host.parentElement;
    rightGroup.appendChild(button);
    env.emitMutations([{ type: 'childList', target: rightGroup, addedNodes: [button], removedNodes: [] }]);
    env.flushRaf();

    assert.equal(
      host.getAttribute('data-top-density'),
      'compact',
      'Adding a 96px control must re-measure topbar width and downgrade density from wide to compact'
    );
  });
}

test('Remote device route and DOM IDs select the correct telemetry snapshot', () => {
  const cid = 'rc~Instance-1~Native.ID:42';
  const sideCid = 'rc~Instance-2~Native.ID:43';
  const dom = buildComposerDom();
  dom.cid = cid;
  dom.convView.setAttribute('data-cascade-id', cid);
  const sideContent = new FakeElement('DIV', { attrs: { 'data-testid': 'side-question-tab-content' } });
  sideContent.appendChild(new FakeElement('DIV', {
    attrs: { 'data-testid': 'side-question-tab-conversation', 'data-cascade-id': sideCid }
  }));
  dom.body.appendChild(sideContent);
  const toolbar = new FakeElement('DIV', { attrs: { 'data-testid': 'cascade-system-message-toolbar' } });
  const row = new FakeElement('DIV');
  row.appendChild(new FakeElement('BUTTON', { textContent: 'Copy' }));
  toolbar.appendChild(row);
  toolbar.__reactFiber$test = {
    memoizedProps: {
      showThumbsUpDown: true,
      steps: [{ metadata: { sourceTrajectoryStepInfo: { stepIndex: 12, metadataIndex: 3 } } }]
    }
  };
  dom.convView.appendChild(toolbar);
  const env = mountTelemetryBundle(dom);
  env.win.location.pathname = '/c/' + encodeURIComponent(cid);
  assert.deepEqual(Array.from(env.win.__ag_get_watched_cascade_ids()), [cid, sideCid]);
  env.win.__ag_render_metrics(makeUnifiedSnapshot(cid));
  const text = env.doc.getElementById('ag-live-metrics-pill').querySelector('.ag-live-metrics-text');
  assert.match(text.innerHTML, /118\.2/);
  assert.match(text.innerHTML, /589\.5K/);
  assert.match(text.innerHTML, /78%/);
  assert.match(row.firstElementChild.innerHTML, /118\.2 tok\/s/);
  assert.match(row.firstElementChild.innerHTML, /589\.5K tok/);
  env.win.location.pathname = '/';
  assert.deepEqual(Array.from(env.win.__ag_get_watched_cascade_ids()), [cid, sideCid]);
  dom.convView.setAttribute('data-cascade-id', 'rc~Instance~..invalid');
  assert.deepEqual(Array.from(env.win.__ag_get_watched_cascade_ids()), [sideCid]);
});

test('Open final turn hides metrics during background work and displays only the latest toolbar when idle', () => {
  const dom = buildComposerDom();
  const asp = { conversationId: dom.cid, status: 1, trajectorySlice: {}, backgroundCommands: [{ status: 'running' }] };
  dom.inputBox.__reactFiber$test = {
    memoizedProps: { value: { agentStateProvider: { getState: () => asp } } }
  };
  const rows = [12, 15, 14, 15].map(stepIndex => {
    const tb = new FakeElement('DIV', { attrs: { 'data-testid': 'cascade-system-message-toolbar' } });
    const row = new FakeElement('DIV');
    row.appendChild(new FakeElement('BUTTON'));
    tb.appendChild(row);
    tb.__reactFiber$test = {
      memoizedProps: { showThumbsUpDown: true, steps: [{ metadata: { sourceTrajectoryStepInfo: { stepIndex } } }] },
      return: { memoizedProps: { cascadeId: dom.cid, trajectorySteps: [], trajectoryLength: 16 } }
    };
    dom.convView.appendChild(tb);
    return row;
  });
  const env = mountTelemetryBundle(dom);
  const snap = makeUnifiedSnapshot(dom.cid);
  snap.turns[0].endStepIdx = -1;
  const badges = () => rows.map(row => Boolean(row.querySelector(':scope > .ag-turn-metrics')));
  env.win.__ag_render_metrics(snap);
  assert.deepEqual(badges(), [false, false, false, false]);
  asp.backgroundCommands = [{ status: 'completed' }];
  env.win.__ag_refresh_wait_ui();
  assert.deepEqual(badges(), [false, false, false, true]);
  // A later toolbar becomes the winner and removes the previously mounted badge.
  const previousWinner = rows[3].parentElement;
  previousWinner.__reactFiber$test.memoizedProps.steps[0].metadata.sourceTrajectoryStepInfo.stepIndex = 13;
  env.win.__ag_render_metrics(snap);
  assert.deepEqual(badges(), [false, true, false, false]);
  asp.backgroundCommands = [{ status: 'running' }];
  env.win.__ag_refresh_wait_ui();
  assert.deepEqual(badges(), [false, false, false, false]);
});

test('窗口隐藏时暂停插件，恢复与卸载清除标记', () => {
  const { win, doc, docListeners } = mountTelemetryBundle(buildComposerDom());
  const root = doc.documentElement;
  const mark = 'data-ag-window-hidden';
  doc.hidden = true;
  doc.dispatchDocEvent('visibilitychange', {});
  assert.equal(root.getAttribute(mark), '1');
  doc.hidden = false;
  doc.dispatchDocEvent('visibilitychange', {});
  assert.equal(root.getAttribute(mark), null);
  doc.hidden = true;
  doc.dispatchDocEvent('visibilitychange', {});
  for (const cleanup of win.__ag_cleanup_fns.splice(0)) cleanup();
  assert.equal(root.getAttribute(mark), null);
  assert.equal(docListeners.get('visibilitychange').length, 0);
});

test('常驻组件使用静态状态，循环动画仅限可见的悬浮详情', () => {
  const css = name => fs.readFileSync(path.join(ROOT_DIR, 'core/styles', name + '.css'), 'utf8');
  const organizer = css('42-project-organizer');
  const settings = css('45-settings-ui');
  assert.doesNotMatch(organizer + settings + css('40-prompt-suggestions'), /infinite|@keyframes [^ {]*(?:breathe|pulse)/i);
  assert.match(organizer, /\.ag-po-icon-btn\.is-spinning svg\s*\{\s*animation: ag-po-spin/);
  assert.match(settings, /animation: agSettingsSpinOnce/);
  const loops = css('30-telemetry').match(/[^{}]+\{[^{}]*animation:[^{}]*infinite[^{}]*\}/g);
  assert.equal(loops.length, 5);
  for (const rule of loops) {
    assert.ok(rule.trim().startsWith(':where(#ag-topbar-tooltip[data-visible="1"], #ag-live-metrics-tooltip[data-visible="1"]) '));
  }
  assert.match(css('00-base'), /html\[data-ag-window-hidden="1"\][^{]*\{\s*animation-play-state: paused !important/);
});

test('Remote device live agentStateProvider contextWindowUsage overrides stale/fallback daemon context and syncs via onDidChange', () => {
  const rcCid = 'rc~Office-Mac~11111111-2222-3333-4444-555555555555';
  const nativeCid = '11111111-2222-3333-4444-555555555555';
  const dom = buildComposerDom({ withExplicitFooter: true });
  dom.cid = rcCid;
  dom.convView.setAttribute('data-cascade-id', rcCid);

  const listeners = new Set();
  let aspState = {
    conversationId: nativeCid,
    status: 1,
    fullyIdle: true,
    contextWindowUsage: {
      estimatedTokensUsed: 124600, // 12.46% of 1M -> Math.round = 12% (not double-rounded 13%)
      maxContextTokens: 1000000,
      lastStepIndex: 10,
      generatorMetadataIndex: 4,
      tokenGroups: [
        { name: 'System Prompt', type: 1, numTokens: 4600 },
        { name: 'Tools', type: 2, numTokens: 10000 },
        { name: 'Chat Messages', type: 7, numTokens: 110000 }
      ]
    },
    trajectorySlice: { stepsInSlice: [] }
  };
  const provider = {
    getState: () => aspState,
    onDidChange: (cb) => {
      listeners.add(cb);
      return { dispose: () => listeners.delete(cb) };
    }
  };
  const registry = {
    peek: (id) => (id === rcCid ? provider : null),
    getAgentStates: () => new Map([[rcCid, { provider }]])
  };
  dom.inputBox.__reactFiber$test = {
    memoizedProps: { value: {} },
    return: { memoizedProps: { value: registry } }
  };

  const env = mountTelemetryBundle(dom, { lang: 'zh-CN' });
  env.win.location.pathname = '/c/' + encodeURIComponent(rcCid);
  env.win.__ag_on_route_change();

  // 1) Even before any daemon snapshot arrives (e.g. remote SSH without sshRemote), live context shows exact 12%
  const pill = env.doc.getElementById('ag-live-metrics-pill');
  const textEl = pill.querySelector('.ag-live-metrics-text');
  assert.match(textEl.innerHTML, />上下文<\/span><strong>12%<\/strong>/);

  // 2) Stale/degraded daemon snapshot (wrong 256K fallback -> 78%) must NOT override live host context
  const staleSnap = makeUnifiedSnapshot(rcCid);
  staleSnap.session.contextUsed = 200000;
  staleSnap.session.contextLimit = 256000;
  staleSnap.session.contextPct = 78.1;
  env.win.__ag_render_metrics(staleSnap);
  assert.match(textEl.innerHTML, />上下文<\/span><strong>12%<\/strong>/);

  // 3) Live update via agentStateProvider.onDidChange immediately updates pill without waiting for daemon poll
  aspState = {
    ...aspState,
    contextWindowUsage: {
      estimatedTokensUsed: 340000,
      maxContextTokens: 1000000,
      lastStepIndex: 14,
      generatorMetadataIndex: 6,
      tokenGroups: [
        { name: 'System Prompt', type: 1, numTokens: 5000 },
        { name: 'Chat Messages', type: 7, numTokens: 335000 }
      ]
    }
  };
  for (const cb of listeners) cb();
  env.flushRaf();
  assert.match(textEl.innerHTML, />上下文<\/span><strong>34%<\/strong>/);

  // 4) Streaming updates that do not change contextWindowUsage or hidden window do not trigger redraws
  let htmlWrites = 0;
  const origDesc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(textEl), 'innerHTML');
  Object.defineProperty(textEl, 'innerHTML', {
    configurable: true,
    get() { return origDesc.get.call(this); },
    set(v) { htmlWrites += 1; origDesc.set.call(this, v); }
  });
  aspState = { ...aspState, status: 2 };
  for (const cb of listeners) cb();
  env.flushRaf();
  assert.equal(htmlWrites, 0);

  env.doc.hidden = true;
  aspState = {
    ...aspState,
    contextWindowUsage: { ...aspState.contextWindowUsage, estimatedTokensUsed: 500000 }
  };
  for (const cb of listeners) cb();
  env.flushRaf();
  assert.equal(htmlWrites, 0);
  env.doc.hidden = false;

  // 5) Cleanup disposes the onDidChange listener and cached registry cleanly
  for (const cleanup of env.win.__ag_cleanup_fns.splice(0)) cleanup();
  assert.equal(listeners.size, 0);
  assert.equal(env.win.__ag_trajectories_registry, undefined);
});

test('Conversation switch isolates stale DOM fiber during transition and attaches delayed AgentStateProvider rapidly without waiting 2s poll', async () => {
  const cidA = 'aaaaaaaa-1111-2222-3333-444444444444';
  const cidB = 'rc~Remote-Host~bbbbbbbb-1111-2222-3333-444444444444';
  const nativeCidB = 'bbbbbbbb-1111-2222-3333-444444444444';
  const dom = buildComposerDom({ withExplicitFooter: true });
  dom.cid = cidA;
  dom.convView.setAttribute('data-cascade-id', cidA);

  const aspA = {
    // Deliberately omit conversationId to ensure stale convView mismatch still blocks cross-talk
    status: 1,
    fullyIdle: true,
    contextWindowUsage: {
      estimatedTokensUsed: 650000,
      maxContextTokens: 1000000,
      tokenGroups: [{ name: 'Chat Messages', type: 7, numTokens: 650000 }]
    },
    trajectorySlice: { stepsInSlice: [] }
  };
  const providerA = { getState: () => aspA, onDidChange: () => ({ dispose() {} }) };

  let providerBReady = false;
  const listenersB = new Set();
  const aspB = {
    conversationId: nativeCidB,
    status: 1,
    fullyIdle: true,
    contextWindowUsage: {
      estimatedTokensUsed: 220000,
      maxContextTokens: 1000000,
      tokenGroups: [{ name: 'Chat Messages', type: 7, numTokens: 220000 }]
    },
    trajectorySlice: { stepsInSlice: [] }
  };
  const providerB = {
    getState: () => aspB,
    onDidChange: (cb) => {
      listenersB.add(cb);
      return { dispose: () => listenersB.delete(cb) };
    }
  };
  const registry = {
    peek: (id) => (id === cidA ? providerA : null),
    // Expose B only inside getAgentStates() under native UUID once hydrated
    getAgentStates: () => (providerBReady ? new Map([[nativeCidB, providerB]]) : new Map([[cidA, providerA]]))
  };
  dom.inputBox.__reactFiber$test = {
    memoizedProps: { value: { agentStateProvider: providerA } },
    return: { memoizedProps: { value: registry } }
  };

  const env = mountTelemetryBundle(dom, { lang: 'zh-CN' });
  env.win.location.pathname = '/c/' + encodeURIComponent(cidA);
  env.win.__ag_on_route_change();

  const pill = env.doc.getElementById('ag-live-metrics-pill');
  const textEl = pill.querySelector('.ag-live-metrics-text');
  assert.match(textEl.innerHTML, />上下文<\/span><strong>65%<\/strong>/);

  // Switch route to B while DOM convView is still stuck on A and providerB is not hydrated yet
  env.win.location.pathname = '/c/' + encodeURIComponent(cidB);
  env.win.__ag_on_route_change();

  // Must NOT leak conversation A's 65% context onto conversation B during transition
  assert.doesNotMatch(textEl.innerHTML, /65%/);

  // 40ms later React finishes swapping convView & hydrating providerB in getAgentStates()
  env.advanceTime(30);
  dom.convView.setAttribute('data-cascade-id', cidB);
  providerBReady = true;

  // Fast follow-up timer (60ms) must pick up B automatically well under 100ms (no 2000ms wait)
  env.advanceTime(40);
  env.flushRaf();
  assert.match(textEl.innerHTML, />上下文<\/span><strong>22%<\/strong>/);
  assert.equal(listenersB.size, 1);

  for (const cleanup of env.win.__ag_cleanup_fns.splice(0)) cleanup();
});
