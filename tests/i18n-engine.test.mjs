/**
 * tests/i18n-engine.test.mjs — Comprehensive Regression Suite for Merged i18n Dictionary & Pure-CDP Engine
 * Covers: 5,129+ dict count, Codex entry preservation, dynamic regex rules (quota/dates/permissions/model availability/Swarm),
 * attribute translation + Cancel guard, Shadow DOM penetration & dynamic attachShadow, content/code/path/telemetry isolation,
 * user/i18n.override.json precedence, live toggle-off lossless restore, and zero Electron preload dependencies.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { normalizeOverrideDict } from '../core/daemon/paths.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

const FULL_DICT = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'core', 'i18n.json'), 'utf8'));
const RUNTIME_PARTS = ['00-head.js', '60-i18n-engine.js', '90-tail.js'].map((f) =>
  fs.readFileSync(path.join(ROOT_DIR, 'core', 'runtime', f), 'utf8')
);
const FULL_BUNDLE_CODE = RUNTIME_PARTS.join('\n');
const ENGINE_ONLY_SRC = fs.readFileSync(path.join(ROOT_DIR, 'core', 'runtime', '60-i18n-engine.js'), 'utf8');

// ============================================================================
// Lightweight zero-dependency DOM + ShadowRoot + MutationObserver Test Harness
// ============================================================================
function splitTopSelectors(selStr) {
  const out = [];
  let cur = '';
  let br = 0;
  let par = 0;
  let q = '';
  for (let i = 0; i < selStr.length; i++) {
    const ch = selStr[i];
    if (q) {
      cur += ch;
      if (ch === q && selStr[i - 1] !== '\\') q = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      cur += ch;
    } else if (ch === '[') {
      br++;
      cur += ch;
    } else if (ch === ']') {
      if (br > 0) br--;
      cur += ch;
    } else if (ch === '(') {
      par++;
      cur += ch;
    } else if (ch === ')') {
      if (par > 0) par--;
      cur += ch;
    } else if (ch === ',' && br === 0 && par === 0) {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function tokenizeComplexSelector(sel) {
  const tokens = [];
  let cur = '';
  let br = 0;
  let par = 0;
  let q = '';
  const flush = () => {
    if (cur.trim()) tokens.push({ type: 'compound', value: cur.trim() });
    cur = '';
  };
  for (let i = 0; i < sel.length; i++) {
    const ch = sel[i];
    if (q) {
      cur += ch;
      if (ch === q && sel[i - 1] !== '\\') q = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      cur += ch;
    } else if (ch === '[') {
      br++;
      cur += ch;
    } else if (ch === ']') {
      if (br > 0) br--;
      cur += ch;
    } else if (ch === '(') {
      par++;
      cur += ch;
    } else if (ch === ')') {
      if (par > 0) par--;
      cur += ch;
    } else if (br === 0 && par === 0 && (ch === '>' || ch === '+' || ch === '~')) {
      flush();
      if (tokens.length > 0 && tokens[tokens.length - 1].type === 'comb' && tokens[tokens.length - 1].value === ' ') {
        tokens.pop();
      }
      tokens.push({ type: 'comb', value: ch });
    } else if (br === 0 && par === 0 && /\s/.test(ch)) {
      if (cur.trim()) {
        flush();
        tokens.push({ type: 'comb', value: ' ' });
      }
    } else {
      cur += ch;
    }
  }
  flush();
  if (tokens.length > 0 && tokens[tokens.length - 1].type === 'comb') tokens.pop();
  return tokens;
}

function matchesSimpleCompound(el, compound) {
  if (!el || el.nodeType !== 1) return false;
  if (compound === '*') return true;
  let i = 0;
  const len = compound.length;
  while (i < len) {
    const ch = compound[i];
    if (ch === '#') {
      let j = i + 1;
      while (j < len && !/[.#[:\s]/.test(compound[j])) j++;
      if (el.id !== compound.slice(i + 1, j)) return false;
      i = j;
    } else if (ch === '.') {
      let j = i + 1;
      while (j < len && !/[.#[:\s]/.test(compound[j])) j++;
      if (!el.classList.contains(compound.slice(i + 1, j))) return false;
      i = j;
    } else if (ch === '[') {
      let j = i + 1;
      let q = '';
      while (j < len) {
        if (q) {
          if (compound[j] === q && compound[j - 1] !== '\\') q = '';
        } else if (compound[j] === '"' || compound[j] === "'") {
          q = compound[j];
        } else if (compound[j] === ']') {
          break;
        }
        j++;
      }
      const expr = compound.slice(i + 1, j).trim();
      const m = expr.match(/^([^\s=~^$*|]+)(?:\s*([~^$*|]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+)))?$/);
      if (!m) return false;
      const attrName = m[1];
      const op = m[2] || '';
      const expected = m[3] ?? m[4] ?? m[5] ?? '';
      const actual = el.getAttribute(attrName);
      if (!op) {
        if (actual === null) return false;
      } else if (actual === null) {
        return false;
      } else if (op === '=') {
        if (actual !== expected) return false;
      } else if (op === '^=') {
        if (!actual.startsWith(expected)) return false;
      } else if (op === '*=') {
        if (!actual.includes(expected)) return false;
      } else if (op === '$=') {
        if (!actual.endsWith(expected)) return false;
      }
      i = j + 1;
    } else if (ch === ':') {
      if (compound.startsWith(':not(', i)) {
        let depth = 1;
        let j = i + 5;
        while (j < len && depth > 0) {
          if (compound[j] === '(') depth++;
          else if (compound[j] === ')') depth--;
          j++;
        }
        const inner = compound.slice(i + 5, j - 1).trim();
        if (matchesSelector(el, inner)) return false;
        i = j;
      } else if (compound.startsWith(':last-child', i)) {
        const siblings = el.parentElement ? el.parentElement.children : [];
        if (siblings[siblings.length - 1] !== el) return false;
        i += 11;
      } else {
        return false;
      }
    } else {
      let j = i;
      while (j < len && !/[.#[:\s]/.test(compound[j])) j++;
      const tag = compound.slice(i, j).toUpperCase();
      if (el.tagName !== tag) return false;
      i = j;
    }
  }
  return true;
}

function matchesComplexTokens(el, tokens, idx) {
  if (!el || el.nodeType !== 1) return false;
  if (!matchesSimpleCompound(el, tokens[idx].value)) return false;
  if (idx === 0) return true;
  const comb = tokens[idx - 1].value;
  if (comb === '>') {
    return el.parentElement ? matchesComplexTokens(el.parentElement, tokens, idx - 2) : false;
  }
  if (comb === ' ') {
    let p = el.parentElement;
    while (p) {
      if (matchesComplexTokens(p, tokens, idx - 2)) return true;
      p = p.parentElement;
    }
    return false;
  }
  if (comb === '+') {
    const prev = el.previousElementSibling;
    return prev ? matchesComplexTokens(prev, tokens, idx - 2) : false;
  }
  if (comb === '~') {
    let prev = el.previousElementSibling;
    while (prev) {
      if (matchesComplexTokens(prev, tokens, idx - 2)) return true;
      prev = prev.previousElementSibling;
    }
    return false;
  }
  return false;
}

function matchesSelector(el, selector) {
  if (!el || el.nodeType !== 1 || !selector) return false;
  const groups = splitTopSelectors(selector);
  for (const g of groups) {
    const tokens = tokenizeComplexSelector(g);
    if (tokens.length > 0 && matchesComplexTokens(el, tokens, tokens.length - 1)) return true;
  }
  return false;
}

function createMockEnv({ isSwarmFrame = false } = {}) {
  const observers = new Set();

  function notifyObservers(root, record) {
    for (const obs of observers) {
      for (const entry of obs._targets) {
        const target = entry.target;
        const opts = entry.opts || {};
        if (record.type === 'childList' && !opts.childList) continue;
        if (record.type === 'characterData' && !opts.characterData) continue;
        if (record.type === 'attributes') {
          if (!opts.attributes) continue;
          if (Array.isArray(opts.attributeFilter) && !opts.attributeFilter.includes(record.attributeName)) continue;
        }
        const matchesRoot =
          record.target === target || (opts.subtree && isDescendantOrSelf(record.target, target));
        if (matchesRoot) {
          obs._queue.push(record);
          break;
        }
      }
    }
  }

  function isDescendantOrSelf(node, ancestor) {
    let cur = node;
    while (cur) {
      if (cur === ancestor) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  class MockText {
    constructor(val) {
      this.nodeType = 3;
      this._nodeValue = String(val ?? '');
      this.parentNode = null;
      this.parentElement = null;
    }
    get nodeValue() {
      return this._nodeValue;
    }
    set nodeValue(v) {
      const next = String(v ?? '');
      if (next === this._nodeValue) return;
      this._nodeValue = next;
      notifyObservers(this.getRootNode(), { type: 'characterData', target: this });
    }
    get textContent() {
      return this._nodeValue;
    }
    set textContent(v) {
      this.nodeValue = v;
    }
    get isConnected() {
      const r = this.getRootNode();
      if (r === doc || r === body || r === docEl) return true;
      if (r && r.nodeType === 11 && r.host) return r.host.isConnected;
      return false;
    }
    getRootNode() {
      let cur = this;
      while (cur.parentNode) cur = cur.parentNode;
      return cur;
    }
  }

  class MockClassList {
    constructor(el) {
      this.el = el;
    }
    _list() {
      return String(this.el.className || '')
        .trim()
        .split(/\s+/)
        .filter(Boolean);
    }
    contains(c) {
      return this._list().includes(c);
    }
    add(...names) {
      const set = new Set(this._list());
      for (const n of names) if (n) set.add(n);
      this.el.setAttribute('class', Array.from(set).join(' '));
    }
    remove(...names) {
      const rm = new Set(names);
      this.el.setAttribute('class', this._list().filter((c) => !rm.has(c)).join(' '));
    }
  }

  class MockShadowRoot {
    constructor(host) {
      this.nodeType = 11;
      this.host = host;
      this.parentNode = null;
      this.childNodes = [];
    }
    get children() {
      return this.childNodes.filter((n) => n.nodeType === 1);
    }
    get textContent() {
      return this.childNodes.map((n) => n.textContent).join('');
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      child.parentElement = null;
      this.childNodes.push(child);
      notifyObservers(this, { type: 'childList', target: this, addedNodes: [child], removedNodes: [] });
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx !== -1) this.childNodes.splice(idx, 1);
      child.parentNode = null;
      child.parentElement = null;
      notifyObservers(this, { type: 'childList', target: this, addedNodes: [], removedNodes: [child] });
      return child;
    }
    querySelectorAll(sel) {
      const out = [];
      const visit = (node) => {
        for (const ch of node.childNodes || []) {
          if (ch.nodeType === 1) {
            if (matchesSelector(ch, sel)) out.push(ch);
            visit(ch);
          }
        }
      };
      visit(this);
      return out;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    getElementById(id) {
      return this.querySelector('#' + id);
    }
    getRootNode() {
      return this;
    }
  }

  class MockElement {
    constructor(tag, opts = {}) {
      this.nodeType = 1;
      this.tagName = String(tag || 'DIV').toUpperCase();
      this._attrs = new Map();
      this.childNodes = [];
      this.parentNode = null;
      this.parentElement = null;
      this.shadowRoot = null;
      this.style = { removeProperty() {} };
      this.classList = new MockClassList(this);
      if (opts.id) this._attrs.set('id', String(opts.id));
      if (opts.className) this._attrs.set('class', String(opts.className));
      if (opts.attrs) {
        for (const [k, v] of Object.entries(opts.attrs)) this._attrs.set(k, String(v));
      }
      if (typeof opts.text === 'string') {
        this.appendChild(new MockText(opts.text));
      }
      if (this.tagName === 'INPUT' || this.tagName === 'TEXTAREA') {
        this._value = opts.value ?? (this.tagName === 'TEXTAREA' && typeof opts.text === 'string' ? opts.text : '');
      }
    }
    get id() {
      return this._attrs.get('id') || '';
    }
    set id(v) {
      this.setAttribute('id', v);
    }
    get className() {
      return this._attrs.get('class') || '';
    }
    set className(v) {
      this.setAttribute('class', v);
    }
    get placeholder() {
      return this._attrs.get('placeholder') || '';
    }
    set placeholder(v) {
      this.setAttribute('placeholder', v);
    }
    get title() {
      return this._attrs.get('title') || '';
    }
    set title(v) {
      this.setAttribute('title', v);
    }
    get value() {
      if (this.tagName === 'OPTION') {
        return this.hasAttribute('value') ? this.getAttribute('value') : this.textContent;
      }
      return this._value ?? '';
    }
    set value(v) {
      this._value = String(v);
    }
    get isContentEditable() {
      const ce = this.getAttribute('contenteditable');
      if (ce === 'false') return false;
      if (ce !== null) return true;
      return Boolean(this.parentElement && this.parentElement.isContentEditable);
    }
    get children() {
      return this.childNodes.filter((n) => n.nodeType === 1);
    }
    get previousElementSibling() {
      if (!this.parentNode) return null;
      const elems = this.parentNode.children;
      const idx = elems.indexOf(this);
      return idx > 0 ? elems[idx - 1] : null;
    }
    get nextElementSibling() {
      if (!this.parentNode) return null;
      const elems = this.parentNode.children;
      const idx = elems.indexOf(this);
      return idx >= 0 && idx + 1 < elems.length ? elems[idx + 1] : null;
    }
    get textContent() {
      return this.childNodes.map((n) => n.textContent).join('');
    }
    set textContent(v) {
      const removed = this.childNodes.slice();
      for (const c of removed) {
        c.parentNode = null;
        c.parentElement = null;
      }
      this.childNodes = [];
      const added = [];
      if (v !== '' && v !== null && v !== undefined) {
        const tn = new MockText(v);
        tn.parentNode = this;
        tn.parentElement = this;
        this.childNodes.push(tn);
        added.push(tn);
      }
      notifyObservers(this.getRootNode(), { type: 'childList', target: this, addedNodes: added, removedNodes: removed });
    }
    get isConnected() {
      const r = this.getRootNode();
      if (r === doc || r === body || r === docEl) return true;
      if (r && r.nodeType === 11 && r.host) return r.host.isConnected;
      return false;
    }
    getRootNode() {
      let cur = this;
      while (cur.parentNode) cur = cur.parentNode;
      return cur;
    }
    setAttribute(k, v) {
      const sv = String(v);
      const prev = this._attrs.has(k) ? this._attrs.get(k) : null;
      this._attrs.set(k, sv);
      if (prev !== sv) {
        notifyObservers(this.getRootNode(), { type: 'attributes', target: this, attributeName: k });
      }
    }
    getAttribute(k) {
      return this._attrs.has(k) ? this._attrs.get(k) : null;
    }
    hasAttribute(k) {
      return this._attrs.has(k);
    }
    removeAttribute(k) {
      if (this._attrs.has(k)) {
        this._attrs.delete(k);
        notifyObservers(this.getRootNode(), { type: 'attributes', target: this, attributeName: k });
      }
    }
    appendChild(child) {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      child.parentElement = this;
      this.childNodes.push(child);
      notifyObservers(this.getRootNode(), { type: 'childList', target: this, addedNodes: [child], removedNodes: [] });
      return child;
    }
    insertBefore(child, ref) {
      if (!ref) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = this.childNodes.indexOf(ref);
      child.parentNode = this;
      child.parentElement = this;
      if (idx === -1) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
      notifyObservers(this.getRootNode(), { type: 'childList', target: this, addedNodes: [child], removedNodes: [] });
      return child;
    }
    removeChild(child) {
      const idx = this.childNodes.indexOf(child);
      if (idx !== -1) this.childNodes.splice(idx, 1);
      child.parentNode = null;
      child.parentElement = null;
      notifyObservers(this.getRootNode(), { type: 'childList', target: this, addedNodes: [], removedNodes: [child] });
      return child;
    }
    remove() {
      if (this.parentNode) this.parentNode.removeChild(this);
    }
    contains(target) {
      return isDescendantOrSelf(target, this);
    }
    matches(sel) {
      return matchesSelector(this, sel);
    }
    closest(sel) {
      let cur = this;
      while (cur && cur.nodeType === 1) {
        if (matchesSelector(cur, sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      const visit = (node) => {
        for (const ch of node.childNodes || []) {
          if (ch.nodeType === 1) {
            if (matchesSelector(ch, sel)) out.push(ch);
            visit(ch);
          }
        }
      };
      visit(this);
      return out;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
    attachShadow({ mode }) {
      const sr = new MockShadowRoot(this);
      if (mode === 'open') this.shadowRoot = sr;
      return sr;
    }
    addEventListener() {}
    removeEventListener() {}
  }

  class MockMutationObserver {
    constructor(cb) {
      this._cb = cb;
      this._targets = [];
      this._queue = [];
    }
    observe(target, opts) {
      this._targets.push({ target, opts: opts || {} });
      observers.add(this);
    }
    disconnect() {
      this._targets = [];
      this._queue = [];
      observers.delete(this);
    }
    _deliver() {
      if (this._queue.length === 0) return;
      const batch = this._queue.splice(0, this._queue.length);
      this._cb(batch, this);
    }
  }

  const docEl = new MockElement('HTML');
  Object.defineProperty(docEl, 'lang', {
    get() { return this.getAttribute('lang') || ''; },
    set(value) { this.setAttribute('lang', value); }
  });
  const head = new MockElement('HEAD');
  const body = new MockElement('BODY');
  docEl.appendChild(head);
  docEl.appendChild(body);

  const NodeFilter = {
    SHOW_ELEMENT: 1,
    SHOW_TEXT: 4,
    FILTER_ACCEPT: 1,
    FILTER_REJECT: 2,
    FILTER_SKIP: 3
  };

  function createTreeWalker(root, whatToShow, filter) {
    const collected = [];
    const acceptFn =
      typeof filter === 'function' ? filter : filter && typeof filter.acceptNode === 'function' ? filter.acceptNode : () => 1;
    const walk = (node) => {
      for (const ch of node.childNodes || []) {
        if (ch.nodeType === 1 && (whatToShow & NodeFilter.SHOW_ELEMENT)) {
          const decision = acceptFn(ch);
          if (decision === NodeFilter.FILTER_REJECT) continue;
          if (decision === NodeFilter.FILTER_ACCEPT) collected.push(ch);
          walk(ch);
        } else if (ch.nodeType === 3 && (whatToShow & NodeFilter.SHOW_TEXT)) {
          const decision = acceptFn(ch);
          if (decision === NodeFilter.FILTER_ACCEPT) collected.push(ch);
        } else if (ch.nodeType === 1) {
          walk(ch);
        }
      }
    };
    walk(root);
    let idx = -1;
    return {
      currentNode: root,
      nextNode() {
        idx += 1;
        if (idx >= collected.length) return false;
        this.currentNode = collected[idx];
        return true;
      }
    };
  }

  const doc = {
    nodeType: 9,
    documentElement: docEl,
    head,
    body,
    activeElement: body,
    hidden: false,
    getElementById(id) {
      return docEl.querySelector('#' + id);
    },
    createElement(tag) {
      return new MockElement(tag);
    },
    createElementNS(_ns, tag) {
      return new MockElement(tag);
    },
    createTextNode(txt) {
      return new MockText(txt);
    },
    getElementsByTagName(tag) {
      return docEl.querySelectorAll(tag);
    },
    querySelector(sel) {
      return docEl.querySelector(sel);
    },
    querySelectorAll(sel) {
      return docEl.querySelectorAll(sel);
    },
    createTreeWalker,
    addEventListener() {},
    removeEventListener() {}
  };

  const rafQueue = [];
  const timerMap = new Map();
  let nextTimerId = 1;

  const sandbox = {
    Element: MockElement,
    document: doc,
    location: isSwarmFrame
      ? { protocol: 'plugin:', hostname: 'swarm--demo', pathname: '/', href: 'plugin://swarm--demo/', search: '' }
      : { protocol: 'vscode-file:', hostname: 'vscode-app', pathname: '/', href: 'vscode-file://vscode-app/', search: '' },
    navigator: { platform: 'MacIntel', onLine: true },
    history: { pushState() {}, replaceState() {} },
    NodeFilter,
    MutationObserver: MockMutationObserver,
    WeakRef,
    addEventListener() {},
    removeEventListener() {},
    setInterval: () => 1,
    clearInterval() {},
    setTimeout(fn) {
      const id = nextTimerId++;
      timerMap.set(id, fn);
      return id;
    },
    clearTimeout(id) {
      timerMap.delete(id);
    },
    requestAnimationFrame(fn) {
      rafQueue.push(fn);
      return rafQueue.length;
    },
    cancelAnimationFrame() {},
    console
  };
  sandbox.window = sandbox;
  sandbox.top = isSwarmFrame ? {} : sandbox;
  vm.createContext(sandbox);

  function el(tag, opts = {}, children = []) {
    const node = new MockElement(tag, opts);
    for (const ch of children) {
      node.appendChild(typeof ch === 'string' ? new MockText(ch) : ch);
    }
    return node;
  }

  function inject({ enabled = true, i18n = true, dict = FULL_DICT, version = '1.4.0-test', selectors = {} } = {}) {
    sandbox.__AG_BOOT_PAYLOAD__ = {
      version,
      platform: 'darwin',
      enabled,
      cssText: '',
      customCss: '',
      themeVars: {},
      i18nDict: i18n ? dict : {},
      modules: {
        theme: false,
        i18n,
        metrics: false,
        promptSuggestions: false,
        deadlockHealer: false
      },
      selectors,
      userConfig: { modules: { i18n } },
      customJs: ''
    };
    const runnable = FULL_BUNDLE_CODE.replace('})(__AG_BOOT_PAYLOAD__);', '})(globalThis.__AG_BOOT_PAYLOAD__);');
    vm.runInContext(runnable, sandbox);
  }

  function flushMutations() {
    for (let pass = 0; pass < 4; pass++) {
      for (const obs of Array.from(observers)) obs._deliver();
      const pendingRaf = rafQueue.splice(0, rafQueue.length);
      for (const fn of pendingRaf) fn();
      const pendingTimers = Array.from(timerMap.entries());
      timerMap.clear();
      for (const [, fn] of pendingTimers) fn();
    }
  }

  return { sandbox, doc, body, el, Text: MockText, inject, flushMutations, observers };
}

// ============================================================================
// Tests
// ============================================================================

test('core/i18n.json contains >= 5,129 deduplicated entries, preserves Codex entries, and keeps model/brand labels in English', () => {
  const keys = Object.keys(FULL_DICT);
  assert.ok(keys.length >= 5129, `Expected >= 5129 i18n entries, found ${keys.length}`);

  // All values must be non-empty strings
  for (const k of keys) {
    assert.equal(typeof FULL_DICT[k], 'string', `Value for ${k} must be string`);
    assert.ok(FULL_DICT[k].length > 0, `Value for ${k} must not be empty`);
  }

  // Codex-specific unique & refined entries preserved
  assert.equal(FULL_DICT['See plans'], '查看套餐');
  assert.equal(FULL_DICT['Settings'], '系统设置');
  assert.equal(FULL_DICT['CLI Project'], 'CLI 项目');
  assert.equal(FULL_DICT['Gemini 4 Argon Weekly Limit'], 'Gemini 4 Argon 每周限额');
  assert.equal(FULL_DICT['Security preset'], '安全预设');
  assert.equal(FULL_DICT['Promote to Conversation'], '提升为独立会话');
  assert.equal(FULL_DICT['Too many requests, please try again in a bit!'], '请求过于频繁，请稍后再试！');

  // Merged upstream antigravity2-cn (v2.33 - v2.35) entries present
  assert.equal(FULL_DICT['Thinking effort'], '思考深度');
  assert.equal(FULL_DICT['Inbox Mode'], '收件箱模式');
  assert.equal(FULL_DICT['Working Section'], '进行中分区');
  assert.equal(FULL_DICT['Clear Browsing Data?'], '清除浏览数据？');
  assert.equal(FULL_DICT['Customize Sidebar'], '自定义侧边栏');
  assert.equal(FULL_DICT['Export GIF'], '导出 GIF');

  // Model effort tiers & brand name must remain untranslated
  for (const keepEn of [
    'Minimal',
    'Low',
    'Medium',
    'High',
    'Extra',
    'Extra High',
    'XHigh',
    'Max',
    'Orchestrator',
    'Orchestrator (Carbon)',
    'Orchestrator (Argon)',
    'Antigravity'
  ]) {
    assert.equal(Object.prototype.hasOwnProperty.call(FULL_DICT, keepEn), false, `"${keepEn}" must stay untranslated`);
  }
});

test('60-i18n-engine.js has zero Electron preload / ASAR / native menu dependencies', () => {
  const forbidden = [
    /require\s*\(\s*['"]electron['"]\s*\)/,
    /\belectron_1\b/,
    /\bipcRenderer\b/,
    /\bshowContextMenu\b/,
    /\bhookNativeContextMenu\b/,
    /\bwebFrameMain\b/,
    /app\.asar/,
    /DICT_PLACEHOLDER/,
    /__USE_TW_PLACEHOLDER__/
  ];
  for (const pat of forbidden) {
    assert.equal(pat.test(ENGINE_ONLY_SRC), false, `Found forbidden dependency/legacy token: ${pat}`);
  }
});

test('Dynamic regex rules translate quota/countdowns, English dates, permissions, model availability, Swarm & v2.35 prompts', () => {
  const env = createMockEnv();
  const cases = [
    ['q-limit', '5h limit', '5 小时限额'],
    ['q-pct', '83% left', '83% 剩余'],
    ['q-pct-bare', '% left', '% 剩余'],
    ['q-reset', 'Resets in 4d 9h', '4 天 9 小时 后重置'],
    ['q-combo', '5h limit, resets in 4d 9h', '5 小时限额，4 天 9 小时 后重置'],
    ['q-long-reset', 'Resets in 1 week, 2 days, 3 hours, 4 minutes', '1 周 2 天 3 小时 4 分钟 后重置'],
    ['q-short-reset', 'Resets in <1m', '不到 1 分钟后重置'],
    ['q-lt-reset', 'Resets in <5m', '<5 分钟 后重置'],
    ['q-unknown-reset', 'Resets in an unknown duration', 'Resets in an unknown duration'],
    ['q-bare-dur', '1w', '1周'],
    ['q-ago', '5h ago', '5小时前'],
    ['q-group', 'Models within this group: Gemini 4 Neon, Claude Sonnet', '此分组包含的模型：Gemini 4 Neon, Claude Sonnet'],
    [
      'q-hit',
      'You have hit your weekly limit, it refreshes in 2d 5h. If on a supported paid plan, you can use AI credits in the interim or upgrade to a higher tier.',
      '您已达到每周额度限制，将于 2 天 5 小时 刷新。若您使用受支持的付费计划，可在此期间使用 AI 额度，或升级至更高层级。'
    ],
    [
      'q-some',
      'You have used some of your 5-hour limit, it will fully refresh in 3h 15m.',
      '您已使用部分 5 小时限制，将于 3 小时 15 分钟 完全刷新。'
    ],
    [
      'm-avail-1',
      'Claude 3.7 Sonnet is currently available to Pro users.',
      'Claude 3.7 Sonnet 目前已向 Pro 用户 开放。'
    ],
    [
      'm-avail-2',
      'Gemini 2.5 Pro is now available on Google AI Pro. Third-party model access will no longer be available starting on May 15, 2026.',
      'Gemini 2.5 Pro 现已向 Google AI Pro 开放。第三方模型访问权限将自 2026 年 5 月 15 日 起不再提供。'
    ],
    [
      'm-dep-iso',
      'Claude 3.5 Sonnet will no longer be available on your current plan starting on 2026-06-01',
      'Claude 3.5 Sonnet 将自 2026 年 6 月 1 日 起不再在您当前的方案中提供'
    ],
    [
      'm-dep-dmy',
      'Third-party model access will no longer be available on your current plan starting on 15 July 2026.',
      '第三方模型访问权限将自 2026 年 7 月 15 日 起不再在您当前的方案中提供。'
    ],
    ['perm-q', 'Allow running this command outside the sandbox?', '是否允许在沙箱外运行此命令？'],
    [
      'perm-cmd-conv',
      `Yes, and always allow '$p="$HOME\\.gemini\\GEMINI.md"; Get-Content $p' in this conversation`,
      `是，且在此会话中始终允许运行 '$p="$HOME\\.gemini\\GEMINI.md"; Get-Content $p'`
    ],
    ['perm-save-rule', `Yes, save rule for 'npm test' globally`, `是，全局为 'npm test' 保存规则`],
    ['prog-worked', 'Worked for 3m · 1 update', '已工作 3 分钟 · 1 项更新'],
    ['prog-ms', 'Thought for 12ms', '已思考 12ms'],
    ['ephem-sum', 'Explored 3 files, edited 2 files', '已探索 3 个文件、已编辑 2 个文件'],
    ['v34-disc', "Couldn't disconnect GitHub: network timeout", '无法断开 GitHub 的连接：network timeout'],
    ['v34-proj', 'Available for demo-app project', '适用于 demo-app 项目'],
    ['v35-revoke', 'Revoke all: Write files', '全部撤销：Write files'],
    ['wl-safe', 'Delete Workspace', '删除工作区'],
    ['wl-unsafe', 'Delete MyCustomVar', 'Delete MyCustomVar']
  ];

  for (const [id, src] of cases) {
    env.body.appendChild(env.el('span', { id, text: src }));
  }

  // Sidebar bare duration gets "前" suffix
  env.body.appendChild(
    env.el('div', { attrs: { 'data-testid': 'conversation-row-sidebar' } }, [
      env.el('small', { id: 'sidebar-dur', text: '3d' })
    ])
  );

  // Swarm scoped UI & Hive composites
  const swarmBoard = env.el('div', { id: 'board', attrs: { 'data-testid': 'swarm-board' } }, [
    env.el('button', { id: 'sw-board', text: 'Board' }),
    env.el('button', { id: 'sw-graph', text: 'Graph' }),
    env.el('button', { id: 'sw-hive', text: 'Hive' }),
    env.el('div', { id: 'sw-quota', text: '@worker-2 ran out of quota — Rate limit exceeded' }),
    env.el('div', { id: 'sw-edge', text: 'coordinator → critic-architect: 5 direct, 2 via @all' }),
    env.el('div', { id: 'sw-wait', text: '2 waiting on @verifier' }),
    env.el('div', { id: 'sw-unread', attrs: { 'data-testid': 'swarm-unread-divider' }, text: 'New' }),
    env.el('div', { className: 'o2-progt', id: 'sw-progt' }, [env.el('b', { text: '3 of 10' }), ' tasks done']),
    env.el('div', { className: 'msg-body', id: 'sw-msg-body', text: 'Settings Overview Board Live' }),
    env.el('span', { className: 'node-label', id: 'sw-node-lbl', text: 'coordinator' })
  ]);
  env.body.appendChild(swarmBoard);

  env.inject();

  assert.equal(Object.getPrototypeOf(env.sandbox.__ag_i18n_dict), null, '__ag_i18n_dict must be null-prototype');
  assert.equal(env.sandbox.__ag_i18n_patch_version, '1.4.0-test');

  for (const [id, , expected] of cases) {
    assert.equal(env.doc.getElementById(id).textContent, expected, `Case ${id}`);
  }
  assert.equal(env.doc.getElementById('sidebar-dur').textContent, '3天前');
  assert.equal(env.doc.getElementById('sw-board').textContent, '看板');
  assert.equal(env.doc.getElementById('sw-graph').textContent, '关系图');
  assert.equal(env.doc.getElementById('sw-hive').textContent, '蜂巢');
  assert.equal(env.doc.getElementById('sw-quota').textContent, '@worker-2 配额已耗尽 — Rate limit exceeded');
  assert.equal(env.doc.getElementById('sw-edge').textContent, 'coordinator → critic-architect：5 次直接提及，2 次通过 @all');
  assert.equal(env.doc.getElementById('sw-wait').textContent, '2 位正在等待 @verifier');
  assert.equal(env.doc.getElementById('sw-unread').textContent, '新消息');
  assert.equal(env.doc.getElementById('sw-progt').textContent, '3 / 10 项任务已完成');
  assert.equal(env.doc.getElementById('sw-msg-body').textContent, 'Settings Overview Board Live');
  assert.equal(env.doc.getElementById('sw-node-lbl').textContent, 'coordinator');
});

test('Attribute translation handles title/placeholder/aria-label, protects aria-label="Cancel", and handles late model-menu labels', () => {
  const env = createMockEnv();
  const btnCancel = env.el('button', { id: 'cancel-btn', attrs: { 'aria-label': 'Cancel', title: 'Cancel' }, text: 'Cancel' });
  const btnModel = env.el('button', {
    id: 'model-btn',
    attrs: { 'aria-label': 'Select model, current: Gemini 4 Neon', title: 'Resets in 4d 9h' }
  });
  const btnLoc = env.el('button', {
    id: 'loc-btn',
    attrs: { 'aria-label': 'Where the agent runs, current: This computer' }
  });
  const btnTurn = env.el('button', { id: 'turn-btn', attrs: { 'aria-label': 'Go to turn 3 of 12' } });
  const iconRg = env.el('div', { id: 'icon-rg', attrs: { role: 'radiogroup', 'aria-label': 'Icon' } });
  const plainIcon = env.el('div', { id: 'plain-icon', attrs: { 'aria-label': 'Icon' } });
  const icoRobot = env.el('button', {
    id: 'ico-robot',
    attrs: { 'data-testid': 'coordinator-icon-option-robot', role: 'radio', 'aria-label': 'Robot' }
  });
  const searchInput = env.el('input', {
    id: 'search-input',
    value: 'Settings',
    attrs: { placeholder: 'Search tasks...', title: 'Search tasks...' }
  });
  const draftArea = env.el('textarea', {
    id: 'draft-area',
    text: 'Settings',
    attrs: { placeholder: 'Search conversations...' }
  });

  // Late model menu: initially without role="menu" or aria-labelledby
  const menuTrigger = env.el('button', { id: 'late-trigger', text: 'Example' });
  const menuBadge = env.el('span', { id: 'late-badge', text: 'New' });
  const lateMenu = env.el('div', { id: 'late-menu' }, [env.el('div', { attrs: { role: 'menuitem' } }, [menuBadge])]);
  const cmdNew = env.el('button', { id: 'cmd-new', text: 'New' });

  for (const n of [btnCancel, btnModel, btnLoc, btnTurn, iconRg, plainIcon, icoRobot, searchInput, draftArea, menuTrigger, lateMenu, cmdNew]) {
    env.body.appendChild(n);
  }

  env.inject();

  // aria-label="Cancel" MUST stay untouched for $Q permissions editor blur check
  assert.equal(btnCancel.getAttribute('aria-label'), 'Cancel');
  assert.equal(btnCancel.getAttribute('title'), '取消');
  assert.equal(btnCancel.textContent, '取消');

  // Dynamic ARIA + data-ag-orig-aria-label preservation
  assert.equal(btnModel.getAttribute('aria-label'), '模型，当前：Gemini 4 Neon');
  assert.equal(btnModel.getAttribute('data-ag-orig-aria-label'), 'Select model, current: Gemini 4 Neon');
  assert.equal(btnModel.getAttribute('title'), '4 天 9 小时 后重置');
  assert.equal(btnLoc.getAttribute('aria-label'), '智能体运行位置，当前：本机');
  assert.equal(btnTurn.getAttribute('aria-label'), '跳转到第 3 / 12 轮');
  assert.equal(iconRg.getAttribute('aria-label'), '图标');
  assert.equal(plainIcon.getAttribute('aria-label'), 'Icon');
  assert.equal(icoRobot.getAttribute('aria-label'), '机器人');

  // Standalone input/textarea attributes translated while values remain intact
  assert.equal(searchInput.getAttribute('placeholder'), '搜索任务...');
  assert.equal(searchInput.getAttribute('title'), '搜索任务...');
  assert.equal(searchInput.value, 'Settings');
  assert.equal(draftArea.getAttribute('placeholder'), '搜索会话...');
  assert.equal(draftArea.textContent, 'Settings');

  // Late model menu role & aria-labelledby mutation reclassifies New -> 新 without touching normal button
  assert.equal(menuBadge.textContent, '新建');
  assert.equal(cmdNew.textContent, '新建');
  lateMenu.setAttribute('role', 'menu');
  lateMenu.setAttribute('aria-labelledby', 'late-trigger');
  menuTrigger.setAttribute('aria-label', 'Select model, current: Example');
  env.flushMutations();
  assert.equal(menuBadge.textContent, '新');
  assert.equal(cmdNew.textContent, '新建');
});

test('Shadow DOM penetration translates pre-existing, nested, and late-attached shadow roots while isolating protected hosts', () => {
  const env = createMockEnv();

  // Pre-existing shadow root
  const hostA = env.el('div', { id: 'host-a' });
  const srA = hostA.attachShadow({ mode: 'open' });
  const btnA = env.el('button', { id: 'shadow-btn-a', attrs: { title: 'Settings' }, text: 'Settings' });
  srA.appendChild(btnA);

  // Nested shadow root (shadow inside shadow)
  const innerHost = env.el('div', { id: 'inner-host' });
  const srNested = innerHost.attachShadow({ mode: 'open' });
  const btnNested = env.el('button', { id: 'shadow-btn-nested', text: 'Knowledge' });
  srNested.appendChild(btnNested);
  srA.appendChild(innerHost);

  // Protected shadow hosts (contenteditable & data-file-uri)
  const hostEditor = env.el('div', { id: 'host-editor', attrs: { contenteditable: 'true' } });
  const srEditor = hostEditor.attachShadow({ mode: 'open' });
  const editorSpan = env.el('span', { text: 'Settings' });
  srEditor.appendChild(editorSpan);

  const hostFile = env.el('div', { id: 'host-file', attrs: { 'data-file-uri': 'file:///demo.ts' } });
  const srFile = hostFile.attachShadow({ mode: 'open' });
  const fileSpan = env.el('span', { text: 'Knowledge' });
  srFile.appendChild(fileSpan);

  // Late-attached shadow host
  const hostLate = env.el('div', { id: 'host-late' });

  for (const n of [hostA, hostEditor, hostFile, hostLate]) env.body.appendChild(n);

  env.inject();

  assert.equal(btnA.textContent, '系统设置');
  assert.equal(btnA.getAttribute('title'), '系统设置');
  assert.equal(btnNested.textContent, '知识库');
  assert.equal(editorSpan.textContent, 'Settings');
  assert.equal(fileSpan.textContent, 'Knowledge');

  // Dynamic text change inside existing shadow root
  btnA.childNodes[0].nodeValue = 'Cancel';
  fileSpan.childNodes[0].nodeValue = 'Cancel';
  env.flushMutations();
  assert.equal(btnA.textContent, '取消');
  assert.equal(fileSpan.textContent, 'Cancel', 'protected shadow host mutations must stay isolated');

  // Late attachShadow after engine startup
  const srLate = hostLate.attachShadow({ mode: 'open' });
  const lateBtn = env.el('button', { text: 'Settings' });
  srLate.appendChild(lateBtn);
  env.flushMutations();
  assert.equal(lateBtn.textContent, '系统设置');
});

test('Content isolation protects code, Monaco, terminal, file paths, implicit <option>, chat content, and custom telemetry capsules', () => {
  const env = createMockEnv();

  const codeEl = env.el('code', { id: 'iso-code', text: 'Settings' });
  const preEl = env.el('pre', { id: 'iso-pre', text: 'Yes, and always allow "rm -rf /"' });
  const monacoInput = env.el('input', { id: 'iso-monaco-input', attrs: { placeholder: 'Search', title: 'Settings' } });
  const monacoEl = env.el('div', { className: 'monaco-editor' }, [monacoInput]);
  const xtermEl = env.el('div', { className: 'xterm' }, [env.el('span', { id: 'iso-xterm', text: 'Settings' })]);
  const fileViewer = env.el('div', { attrs: { 'aria-label': 'File Viewer' } }, [
    env.el('span', { id: 'iso-fv', text: 'Settings' })
  ]);
  const aiResp = env.el('div', { attrs: { 'data-testid': 'planner-response-text' } }, [
    env.el('span', { id: 'iso-ai', attrs: { title: 'Open' }, text: 'Open' })
  ]);
  const winPath = env.el('div', { id: 'iso-win-path', text: 'C:\\Settings\\New Conversation' });
  const unixPath = env.el('div', { id: 'iso-unix-path', text: '/Users/demo/Settings/SKILL.md' });
  const fileUri = env.el('div', { id: 'iso-uri', text: 'file:///Settings/Knowledge' });
  const skeleton = env.el('span', { id: 'iso-skel', text: 'pack.info loading' });

  // Form <select> options: implicit value vs explicit value
  const optImplicit = env.el('option', { id: 'opt-implicit', text: 'Settings' });
  const optExplicit = env.el('option', { id: 'opt-explicit', attrs: { value: 'even' }, text: 'Even pacing' });
  const selectEl = env.el('select', {}, [optImplicit, optExplicit]);

  // Custom telemetry capsules, topbar, cards, per-turn badge & ignore flag
  const topbarCap = env.el('div', { id: 'ag-topbar-capsules' }, [
    env.el('span', { id: 'iso-topbar', text: 'Settings' }),
    env.el('span', { id: 'iso-topbar-tps', text: '145.1 tok/s' })
  ]);
  const topbarTip = env.el('div', { id: 'ag-topbar-tooltip' }, [
    env.el('span', { id: 'iso-topbar-tip', text: 'Settings' })
  ]);
  const telemCard = env.el('div', { className: 'ag-telemetry-card' }, [
    env.el('span', { id: 'iso-card', text: '5h limit' })
  ]);
  const ignoreAttr = env.el('div', { attrs: { 'data-ag-i18n-ignore': '1' } }, [
    env.el('span', { id: 'iso-ignore', text: 'Settings' })
  ]);
  const turnBadge = env.el('div', { className: 'ag-turn-metrics' }, [
    env.el('span', { id: 'iso-turn', text: 'Gemini 4 Neon · 145.1 tok/s' })
  ]);
  const normalUi = env.el('button', { id: 'normal-ui', text: 'Settings' });

  for (const n of [
    codeEl,
    preEl,
    monacoEl,
    xtermEl,
    fileViewer,
    aiResp,
    winPath,
    unixPath,
    fileUri,
    skeleton,
    selectEl,
    topbarCap,
    topbarTip,
    telemCard,
    ignoreAttr,
    turnBadge,
    normalUi
  ]) {
    env.body.appendChild(n);
  }

  env.inject();

  assert.equal(codeEl.textContent, 'Settings');
  assert.equal(preEl.textContent, 'Yes, and always allow "rm -rf /"');
  assert.equal(monacoInput.getAttribute('placeholder'), 'Search');
  assert.equal(monacoInput.getAttribute('title'), 'Settings');
  assert.equal(env.doc.getElementById('iso-xterm').textContent, 'Settings');
  assert.equal(env.doc.getElementById('iso-fv').textContent, 'Settings');
  assert.equal(env.doc.getElementById('iso-ai').textContent, 'Open');
  assert.equal(env.doc.getElementById('iso-ai').getAttribute('title'), 'Open');
  assert.equal(winPath.textContent, 'C:\\Settings\\New Conversation');
  assert.equal(unixPath.textContent, '/Users/demo/Settings/SKILL.md');
  assert.equal(fileUri.textContent, 'file:///Settings/Knowledge');
  assert.equal(skeleton.textContent, 'pack.info loading');
  assert.equal(skeleton.getAttribute('translate'), 'no');
  assert.equal(optImplicit.textContent, 'Settings');
  assert.equal(optImplicit.value, 'Settings');
  assert.equal(optExplicit.textContent, '匀速回放');
  assert.equal(optExplicit.value, 'even');
  assert.equal(env.doc.getElementById('iso-topbar').textContent, 'Settings');
  assert.equal(env.doc.getElementById('iso-topbar-tps').textContent, '145.1 tok/s');
  assert.equal(env.doc.getElementById('iso-topbar-tip').textContent, 'Settings');
  assert.equal(env.doc.getElementById('iso-card').textContent, '5h limit');
  assert.equal(env.doc.getElementById('iso-ignore').textContent, 'Settings');
  assert.equal(env.doc.getElementById('iso-turn').textContent, 'Gemini 4 Neon · 145.1 tok/s');
  assert.equal(normalUi.textContent, '系统设置');
});

test('Supports user/i18n.override.json overrides and lossless live toggle-off restore across main DOM and Shadow DOM', () => {
  const env = createMockEnv();
  const mainBtn = env.el('button', {
    id: 'main-btn',
    attrs: { title: 'Settings', 'aria-label': 'Select model, current: Gemini 4 Neon' },
    text: 'Settings'
  });
  const host = env.el('div', { id: 'shadow-host' });
  const sr = host.attachShadow({ mode: 'open' });
  const shadowBtn = env.el('button', { attrs: { title: 'Cancel' }, text: 'Knowledge' });
  sr.appendChild(shadowBtn);
  env.body.appendChild(mainBtn);
  env.body.appendChild(host);

  const overrideMerged = Object.assign(
    {},
    FULL_DICT,
    normalizeOverrideDict({
      _comment: 'user custom override',
      Settings: '我的自定义设置'
    })
  );

  // 1. Enable i18n with user override
  env.inject({ i18n: true, dict: overrideMerged, version: '1.4.0-v1' });
  assert.equal(mainBtn.textContent, '我的自定义设置');
  assert.equal(mainBtn.getAttribute('title'), '我的自定义设置');
  assert.equal(mainBtn.getAttribute('aria-label'), '模型，当前：Gemini 4 Neon');
  assert.equal(shadowBtn.textContent, '知识库');
  assert.equal(shadowBtn.getAttribute('title'), '取消');
  assert.equal(env.sandbox.__ag_i18n_patch_version, '1.4.0-v1');
  assert.equal(env.observers.size, 2);

  // 2. Toggle i18n off -> lossless restore of main DOM + Shadow DOM & observer cleanup
  env.inject({ i18n: false, dict: {}, version: '1.4.0-v2' });
  assert.equal(mainBtn.textContent, 'Settings');
  assert.equal(mainBtn.getAttribute('title'), 'Settings');
  assert.equal(mainBtn.getAttribute('aria-label'), 'Select model, current: Gemini 4 Neon');
  assert.equal(mainBtn.getAttribute('data-ag-orig-title'), null);
  assert.equal(mainBtn.getAttribute('data-ag-orig-aria-label'), null);
  assert.equal(shadowBtn.textContent, 'Knowledge');
  assert.equal(shadowBtn.getAttribute('title'), 'Cancel');
  assert.equal(shadowBtn.getAttribute('data-ag-orig-title'), null);
  assert.equal(env.sandbox.__ag_i18n_patch_version, '1.4.0-v2-off');
  assert.equal(env.observers.size, 0, 'All MutationObservers must disconnect when i18n is disabled');

  // 3. Toggle i18n back on -> re-applies cleanly without duplicating observers
  env.inject({ i18n: true, dict: FULL_DICT, version: '1.4.0-v3' });
  assert.equal(mainBtn.textContent, '系统设置');
  assert.equal(shadowBtn.textContent, '知识库');
  assert.equal(env.observers.size, 2);
  assert.equal(env.sandbox.__ag_i18n_patch_version, '1.4.0-v3');
});

test('Works cleanly inside Swarm plugin iframe and standalone Sidecar subframe wrapper', () => {
  // Swarm plugin iframe (window.top !== window, plugin://swarm--*)
  const swarmEnv = createMockEnv({ isSwarmFrame: true });
  swarmEnv.body.appendChild(swarmEnv.el('button', { id: 'hive-btn', text: 'Hive' }));
  swarmEnv.body.appendChild(swarmEnv.el('span', { id: 'st-lbl', text: 'Working for @coordinator' }));
  swarmEnv.inject({ version: '1.4.0-swarm' });
  assert.equal(swarmEnv.doc.getElementById('hive-btn').textContent, '蜂巢');
  assert.equal(swarmEnv.doc.getElementById('st-lbl').textContent, '正在为 @coordinator 工作');
  assert.equal(swarmEnv.sandbox.__ag_i18n_patch_version, '1.4.0-swarm');

  // Standalone Sidecar wrapper (without 00-head.js / 90-tail.js)
  const sidecarEnv = createMockEnv({ isSwarmFrame: false });
  sidecarEnv.body.appendChild(sidecarEnv.el('button', { id: 'sc-btn', text: 'Settings' }));
  sidecarEnv.body.appendChild(sidecarEnv.el('span', { id: 'sc-lim', text: '5h limit, resets in 2h 30m' }));
  const standaloneWrapper = `((boot) => {
    const PATCH_VERSION = boot.version;
    const ENABLED = boot.enabled !== false;
    const MODULES = boot.modules || { i18n: true };
    const IS_SWARM_PLUGIN_FRAME = false;
    const DEFAULT_EXCLUDE_I18N = 'code, pre';
    const SELECTORS = {};
    if (!window.__ag_orig_text_map) window.__ag_orig_text_map = new WeakMap();
    const origTextMap = window.__ag_orig_text_map;
    function restoreAllTranslations(root) {
      if (!root) return;
      const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      while (w.nextNode()) {
        const rec = origTextMap.get(w.currentNode);
        if (rec) {
          if (w.currentNode.nodeValue === rec.lastVal) w.currentNode.nodeValue = rec.origRaw;
          origTextMap.delete(w.currentNode);
        }
      }
    }
    ${ENGINE_ONLY_SRC}
  })(__AG_SIDECAR_BOOT__);`;
  sidecarEnv.sandbox.__AG_SIDECAR_BOOT__ = {
    version: '1.4.0-sidecar',
    enabled: true,
    modules: { i18n: true },
    i18nDict: FULL_DICT
  };
  vm.runInContext(
    `const __AG_SIDECAR_BOOT__ = globalThis.__AG_SIDECAR_BOOT__;\n${standaloneWrapper}`,
    sidecarEnv.sandbox
  );
  assert.equal(sidecarEnv.doc.getElementById('sc-btn').textContent, '系统设置');
  assert.equal(sidecarEnv.doc.getElementById('sc-lim').textContent, '5 小时限额，2 小时 30 分钟 后重置');
  assert.equal(sidecarEnv.sandbox.__ag_i18n_patch_version, '1.4.0-sidecar');
});

test('Live-discovered v2.35 UI chrome (step-plan-chip, navigator-turn aria-label, aux-pane close buttons, Inbox/Pinned, Swarm msg aria-label) translates cleanly', () => {
  const env = createMockEnv();

  // step-plan-chip text + aria-label variants
  const chipDone = env.el(
    'button',
    { id: 'chip-done', attrs: { 'data-testid': 'step-plan-chip', 'aria-label': '5/5 steps. Show plan' } },
    [env.el('span', { text: '5/5 steps' })]
  );
  const chipMixed = env.el(
    'button',
    {
      id: 'chip-mixed',
      attrs: { 'data-testid': 'step-plan-chip', 'aria-label': '2/5 steps · 1 failed · 1 skipped. Hide plan' }
    },
    [env.el('span', { text: '2/5 steps · 1 failed · 1 skipped' })]
  );

  // conversation-navigator-turn: aria-label translates, inner user message text remains isolated!
  const navTurn = env.el(
    'button',
    { id: 'nav-turn', attrs: { 'data-testid': 'conversation-navigator-turn', 'aria-label': 'Turn 2 of 3' } },
    [env.el('span', { id: 'nav-turn-text', text: 'Settings' })]
  );

  // aux-pane-split breadcrumb & close tab buttons
  const auxPane = env.el('div', { attrs: { 'data-testid': 'aux-pane-split' } }, [
    env.el('nav', { id: 'aux-bc', attrs: { 'aria-label': 'Breadcrumb' } }),
    env.el('button', { id: 'close-swarm', attrs: { 'aria-label': 'Close Swarm' } }),
    env.el('button', { id: 'close-custom', attrs: { 'aria-label': 'Close Token & Context' } })
  ]);

  // v2.35 Inbox Mode & sidebar labels
  const inboxLbl = env.el('span', { id: 'lbl-inbox', text: 'Inbox' });
  const resolvedLbl = env.el('span', { id: 'lbl-resolved', text: 'Resolved' });
  const autoResolveLbl = env.el('span', { id: 'lbl-auto-resolve', text: 'Auto-Resolve' });
  const pinnedLbl = env.el('span', { id: 'lbl-pinned', text: 'Pinned' });
  const uiPluginsLbl = env.el('span', { id: 'lbl-ui-plugins', text: 'UI plugins' });
  const copyCodeBtn = env.el('button', { id: 'btn-copy-code', attrs: { 'aria-label': 'Copy Code' }, text: 'Copy Code' });

  // Swarm msg aria-label
  const swarmBoard = env.el('div', { attrs: { 'data-testid': 'swarm-board' } }, [
    env.el('article', {
      id: 'swarm-msg-aria',
      className: 'msg',
      attrs: { 'aria-label': 'coordinator to daemon-data, frontend-ui, 16:15' }
    })
  ]);

  for (const n of [
    chipDone,
    chipMixed,
    navTurn,
    auxPane,
    inboxLbl,
    resolvedLbl,
    autoResolveLbl,
    pinnedLbl,
    uiPluginsLbl,
    copyCodeBtn,
    swarmBoard
  ]) {
    env.body.appendChild(n);
  }

  env.inject({ version: '1.4.1-live-gaps' });

  assert.equal(chipDone.textContent, '5/5 步');
  assert.equal(chipDone.getAttribute('aria-label'), '5/5 步。查看计划');
  assert.equal(chipMixed.textContent, '2/5 步 · 1 项失败 · 1 项跳过');
  assert.equal(chipMixed.getAttribute('aria-label'), '2/5 步 · 1 项失败 · 1 项跳过。收起计划');

  assert.equal(navTurn.getAttribute('aria-label'), '第 2 / 3 轮对话');
  assert.equal(env.doc.getElementById('nav-turn-text').textContent, 'Settings', 'navigator turn preview text must remain isolated');

  assert.equal(env.doc.getElementById('aux-bc').getAttribute('aria-label'), '面包屑导航');
  assert.equal(env.doc.getElementById('close-swarm').getAttribute('aria-label'), '关闭蜂群');
  assert.equal(env.doc.getElementById('close-custom').getAttribute('aria-label'), '关闭 Token & Context');

  assert.equal(inboxLbl.textContent, '收件箱');
  assert.equal(resolvedLbl.textContent, '已解决');
  assert.equal(autoResolveLbl.textContent, '自动解决');
  assert.equal(pinnedLbl.textContent, '已置顶');
  assert.equal(uiPluginsLbl.textContent, 'UI 插件');
  assert.equal(copyCodeBtn.textContent, '复制代码');
  assert.equal(copyCodeBtn.getAttribute('aria-label'), '复制代码');

  assert.equal(
    env.doc.getElementById('swarm-msg-aria').getAttribute('aria-label'),
    'coordinator 发给 daemon-data, frontend-ui，16:15'
  );

  // Verify lossless restore on toggle off
  env.inject({ i18n: false, dict: {}, version: '1.4.1-live-gaps-off' });
  assert.equal(chipDone.textContent, '5/5 steps');
  assert.equal(chipDone.getAttribute('aria-label'), '5/5 steps. Show plan');
  assert.equal(navTurn.getAttribute('aria-label'), 'Turn 2 of 3');
  assert.equal(env.doc.getElementById('close-custom').getAttribute('aria-label'), 'Close Token & Context');
});

test('Upstream v1.4.3 i18n rules translate 2.35.x suffixes, guard project/branch labels, and never patch Array.prototype.map', () => {
  const env = createMockEnv();
  const modelBtn = env.el('button', {
    id: 'model-running-btn',
    attrs: { 'aria-label': 'Select model, current: Gemini 4 Neon, Model cannot be changed while the agent is running' }
  });
  const projHdr = env.el('button', { attrs: { 'data-testid': 'project-header' } }, [
    env.el('span', { id: 'proj-name', text: 'History' })
  ]);
  const branchBtn = env.el('button', { attrs: { 'data-testid': 'branch-pill-trigger' } }, [
    env.el('span', { id: 'branch-name', text: 'main' })
  ]);
  const pinItem = env.el('div', { attrs: { 'data-testid': 'conversation-pin-menu-item' } }, [
    env.el('span', { id: 'pin-lbl', text: 'Pin' })
  ]);
  const dualEphemeral = env.el('span', { id: 'dual-eph', text: 'Explored 2 files and 1 artifact' });
  const moveGrp = env.el('span', { id: 'move-grp', text: 'Move to Group: Backend' });
  const remRecent = env.el('span', { id: 'rem-recent', text: 'Remove DemoApp from Recent' });
  const suffixDef = env.el('span', { id: 'suffix-def', text: 'Side Panel (default)' });

  for (const n of [modelBtn, projHdr, branchBtn, pinItem, dualEphemeral, moveGrp, remRecent, suffixDef]) {
    env.body.appendChild(n);
  }

  env.inject({ version: '1.4.3-i18n-delta' });

  assert.equal(modelBtn.getAttribute('aria-label'), '模型，当前：Gemini 4 Neon（智能体运行期间无法切换模型）');
  assert.equal(env.doc.getElementById('proj-name').textContent, 'History');
  assert.equal(env.doc.getElementById('branch-name').textContent, 'main');
  assert.equal(env.doc.getElementById('pin-lbl').textContent, '置顶');
  assert.equal(dualEphemeral.textContent, '已探索 2 个文件和 1 个交付工件');
  assert.equal(moveGrp.textContent, '移至分组：Backend');
  assert.equal(remRecent.textContent, '从最近记录移除 DemoApp');
  assert.equal(suffixDef.textContent, '右侧边栏（默认）');
  assert.equal((env.win || env.window)?.__ag_orig_array_map, undefined, 'must not monkey-patch Array.prototype.map');
});

test('v2.36.0 i18n fixes translate browser security/breadcrumb aria-labels, guard uppercase 3D/5M, and clean restore_page SVG', () => {
  const env = createMockEnv();
  const secBtn = env.el('button', {
    id: 'url-sec-btn',
    attrs: {
      'data-testid': 'url-security-indicator',
      'aria-label': 'Connection is secure. View site information'
    }
  });
  const bcProj = env.el('a', {
    id: 'bc-proj',
    attrs: {
      'data-testid': 'breadcrumb-segment',
      'aria-label': 'Project: 安全生产',
      href: '/?project=p1'
    },
    text: '安全生产'
  });
  const bcConv = env.el('span', {
    id: 'bc-conv',
    attrs: {
      'data-testid': 'breadcrumb-segment',
      'aria-label': 'Conversation: X Posts Check'
    },
    text: 'X Posts Check'
  });
  const bcNewConv = env.el('span', {
    id: 'bc-new-conv',
    attrs: {
      'data-testid': 'breadcrumb-segment',
      'aria-label': 'Conversation: New Conversation'
    },
    text: 'New Conversation'
  });
  const upper3d = env.el('span', { id: 'upper-3d', text: '3D' });
  const upper5m = env.el('span', { id: 'upper-5m', text: '5M' });
  const restoreIcon = env.el('span', { id: 'restore-ico', className: 'google-symbols', text: 'restore_page' });

  for (const n of [secBtn, bcProj, bcConv, bcNewConv, upper3d, upper5m, restoreIcon]) {
    env.body.appendChild(n);
  }

  env.inject({ version: '1.4.4-v236' });

  assert.equal(secBtn.getAttribute('aria-label'), '连接安全，点击查看网站信息');
  assert.equal(bcProj.getAttribute('aria-label'), '项目：安全生产');
  assert.equal(bcConv.getAttribute('aria-label'), '对话：X Posts Check');
  assert.equal(bcNewConv.getAttribute('aria-label'), '对话：新建对话');
  assert.equal(upper3d.textContent, '3D', 'uppercase 3D must not be mistranslated as 3天');
  assert.equal(upper5m.textContent, '5M', 'uppercase 5M must not be mistranslated as 5分钟');
  assert.ok(restoreIcon.querySelector('svg[data-ag-restore-icon]'), 'restore_page should mount replacement SVG');

  // Toggle i18n off -> SVG must be removed and restore_page text restored cleanly
  env.inject({ i18n: false, dict: {}, version: '1.4.4-v236-off' });
  assert.equal(restoreIcon.querySelector('svg[data-ag-restore-icon]'), null, 'restore_page SVG must be removed on restore');
  assert.equal(restoreIcon.textContent, 'restore_page');
  assert.equal(secBtn.getAttribute('aria-label'), 'Connection is secure. View site information');
  assert.equal(bcProj.getAttribute('aria-label'), 'Project: 安全生产');
});

test('v2.38.0 i18n fixes translate context-usage-indicator, model /btw suffix, Started N subagents, and lexical editor aria-label while preserving editor text', () => {
  const env = createMockEnv();

  const ctxBtn = env.el('button', {
    id: 'ctx-ind',
    attrs: { 'data-testid': 'context-usage-indicator', 'aria-label': 'Context window 35% full' }
  });
  const modelBtn = env.el('button', {
    id: 'model-btw',
    attrs: {
      'data-testid': 'model-selector-trigger',
      'aria-label': 'Model, current: Gemini 4 Neon Extra High. Applies to /btw and messages sent after this turn'
    }
  });
  const subGroup = env.el('div', {
    id: 'sub-group',
    attrs: {
      'data-testid': 'subagent-group-collapsible',
      'aria-label': 'Started 2 subagents',
      title: 'Started 2 subagents'
    }
  });
  const editorInner = env.el('p', { id: 'ed-p', text: 'Settings' });
  const editor = env.el(
    'div',
    {
      id: 'lex-ed',
      attrs: { 'data-lexical-editor': 'true', contenteditable: 'true', 'aria-label': 'Message input' }
    },
    [editorInner]
  );

  for (const n of [ctxBtn, modelBtn, subGroup, editor]) {
    env.body.appendChild(n);
  }

  env.inject({ version: '1.4.1-v238' });

  assert.equal(ctxBtn.getAttribute('aria-label'), '上下文窗口已占用 35%');
  assert.equal(
    modelBtn.getAttribute('aria-label'),
    '模型，当前：Gemini 4 Neon Extra High。适用于 /btw 及本轮之后发送的消息'
  );
  assert.equal(subGroup.getAttribute('aria-label'), '已启动 2 个子智能体');
  assert.equal(subGroup.getAttribute('title'), '已启动 2 个子智能体');
  assert.equal(editor.getAttribute('aria-label'), '消息输入框');
  assert.equal(editorInner.textContent, 'Settings', 'lexical editor inner text must never be translated');

  // Toggle i18n off -> lossless restore
  env.inject({ i18n: false, dict: {}, version: '1.4.1-v238-off' });
  assert.equal(ctxBtn.getAttribute('aria-label'), 'Context window 35% full');
  assert.equal(
    modelBtn.getAttribute('aria-label'),
    'Model, current: Gemini 4 Neon Extra High. Applies to /btw and messages sent after this turn'
  );
  assert.equal(subGroup.getAttribute('aria-label'), 'Started 2 subagents');
  assert.equal(editor.getAttribute('aria-label'), 'Message input');
});

test('v2.39.0 i18n fixes translate compacted context-usage-indicator, context-usage-panel, settings search, and appearance contrast warnings', () => {
  const env = createMockEnv();

  const ctxCompacted = env.el('button', {
    id: 'ctx-compacted',
    attrs: {
      'data-testid': 'context-usage-indicator',
      'aria-label': 'Context window about 25% full, compacted since the last response'
    }
  });
  const panelUsed = env.el('span', { id: 'cu-used', text: '25% used' });
  const panelRatio = env.el('span', { id: 'cu-ratio' }, [
    env.doc.createTextNode('162k'),
    env.doc.createTextNode(' of'),
    env.doc.createTextNode(' '),
    env.doc.createTextNode('512k'),
    env.doc.createTextNode(' tokens')
  ]);
  const panelBar = env.el('div', {
    id: 'cu-bar',
    attrs: { role: 'img', 'aria-label': '25% of the context window used' }
  });
  const panelNote = env.el('p', {
    id: 'cu-note',
    text: 'Compacted since the last response; counts update after the next one.'
  });
  const ctxPanel = env.el(
    'div',
    { id: 'cu-panel', attrs: { 'data-testid': 'context-usage-panel' } },
    [panelUsed, panelRatio, panelBar, panelNote]
  );
  const searchEmpty = env.el('div', { id: 's-empty', text: 'No settings match “theme”' });
  const contrastWarn = env.el('div', { id: 'c-warn', text: 'Low contrast ratio (2.1:1). Text may be hard to read.' });
  const settingLbl = env.el('span', { id: 's-lbl', text: 'Context and quota indicator' });

  for (const n of [ctxCompacted, ctxPanel, searchEmpty, contrastWarn, settingLbl]) {
    env.body.appendChild(n);
  }

  env.inject({ version: '1.4.1-v239' });

  assert.equal(
    ctxCompacted.getAttribute('aria-label'),
    '上下文窗口已占用约 25%（上次回复后已压缩）'
  );
  assert.equal(panelUsed.textContent, '已占用 25%');
  assert.equal(panelRatio.textContent, '162k / 512k Token');
  assert.equal(panelBar.getAttribute('aria-label'), '上下文窗口已占用 25%');
  assert.equal(panelNote.textContent, '上次回复后已执行压缩；计数将在下一次回复后更新。');
  assert.equal(searchEmpty.textContent, '未找到与“theme”匹配的设置');
  assert.equal(contrastWarn.textContent, '对比度偏低（2.1:1），文字可能较难辨认。');
  assert.equal(settingLbl.textContent, '上下文与额度指示器');

  // Lossless toggle-off restore
  env.inject({ i18n: false, dict: {}, version: '1.4.1-v239-off' });
  assert.equal(
    ctxCompacted.getAttribute('aria-label'),
    'Context window about 25% full, compacted since the last response'
  );
  assert.equal(panelUsed.textContent, '25% used');
  assert.equal(panelRatio.textContent, '162k of 512k tokens');
  assert.equal(panelBar.getAttribute('aria-label'), '25% of the context window used');
  assert.equal(searchEmpty.textContent, 'No settings match “theme”');
});

test('v2.40.0 i18n fixes translate compacting timers, approvals, context budget notes, split/side-question chrome, and protect project/side-question user titles', () => {
  const env = createMockEnv();
  const compactSec = env.el('span', { id: 'c-sec', text: 'Compacting · 39s' });
  const compactMin = env.el('span', { id: 'c-min', text: 'Compacting · 1m 20s' });
  const scrollTopBtn = env.el('button', { id: 'scroll-top', attrs: { 'aria-label': 'Scroll to Top' } });
  const sideHeader = env.el('div', { id: 'sq-hdr', attrs: { 'aria-label': 'Side Question header' } });
  const sideTitleWrap = env.el('span', {
    id: 'sq-wrap',
    attrs: { 'data-testid': 'side-question-tab-header-title', title: 'Side Question: Background Task Completion Time' }
  });
  const sideName = env.el('span', {
    id: 'sq-name',
    attrs: {
      'data-testid': 'side-question-tab-header-name',
      'aria-label': 'Edit side question title: Settings'
    },
    text: 'Settings'
  });
  sideTitleWrap.appendChild(sideName);
  const projName = env.el('span', {
    id: 'proj-name',
    attrs: { 'data-testid': 'project-header-name' },
    text: 'Network'
  });
  const projMachine = env.el('span', {
    id: 'proj-mach',
    attrs: { 'data-testid': 'project-header-machine' },
    text: ' · Studio'
  });
  const projOffline = env.el('span', {
    id: 'proj-off',
    attrs: { 'data-testid': 'project-header-offline' },
    text: '· Offline'
  });
  const approvalCmd = env.el('span', { id: 'appr-cmd', text: 'Waiting for approval to run: npm test' });
  const rulesDemoted = env.el('span', {
    id: 'rules-dem',
    text: '2 rules exceeded the rules budget and were demoted from full inline content to a file-path pointer.'
  });
  const itemsExcl = env.el('span', {
    id: 'items-excl',
    text: '3 items in Skills exceeded the customization budget and were excluded from context.'
  });
  const topicSr = env.el('span', { id: 'topic-sr', text: 'Topic: Build Pipeline' });
  const forkedFrom = env.el('span', { id: 'fork-from', text: 'Forked from Release Prep' });
  const splitClose = env.el('button', { id: 'split-close', text: 'Close split view', attrs: { 'aria-label': 'Remove From Split' } });

  for (const n of [
    compactSec,
    compactMin,
    scrollTopBtn,
    sideHeader,
    sideTitleWrap,
    projName,
    projMachine,
    projOffline,
    approvalCmd,
    rulesDemoted,
    itemsExcl,
    topicSr,
    forkedFrom,
    splitClose
  ]) {
    env.body.appendChild(n);
  }

  env.inject({ version: '1.5.2-v240' });

  assert.equal(compactSec.textContent, '正在压缩上下文 · 39 秒');
  assert.equal(compactMin.textContent, '正在压缩上下文 · 1 分钟 20 秒');
  assert.equal(scrollTopBtn.getAttribute('aria-label'), '滚动到顶部');
  assert.equal(sideHeader.getAttribute('aria-label'), '旁路提问标题栏');
  assert.equal(sideTitleWrap.getAttribute('title'), '旁路提问：Background Task Completion Time');
  assert.equal(sideName.textContent, 'Settings', 'User side question title text must stay untouched');
  assert.equal(sideName.getAttribute('aria-label'), '编辑侧边提问标题：Settings');
  assert.equal(projName.textContent, 'Network', 'User project name must stay untouched');
  assert.equal(projMachine.textContent, ' · Studio', 'Machine name must stay untouched');
  assert.equal(projOffline.textContent, '· 离线');
  assert.equal(approvalCmd.textContent, '等待批准运行：npm test');
  assert.equal(rulesDemoted.textContent, '2 条规则超出规则预算，已从完整内联内容降级为文件路径指针。');
  assert.equal(itemsExcl.textContent, '技能中有 3 项超出自定义项预算，已从上下文中排除。');
  assert.equal(topicSr.textContent, '主题：Build Pipeline');
  assert.equal(forkedFrom.textContent, '分支自：Release Prep');
  assert.equal(splitClose.textContent, '关闭分屏视图');
  assert.equal(splitClose.getAttribute('aria-label'), '退出拆分');

  // Lossless toggle-off restore
  env.inject({ i18n: false, dict: {}, version: '1.5.2-v240-off' });
  assert.equal(compactSec.textContent, 'Compacting · 39s');
  assert.equal(scrollTopBtn.getAttribute('aria-label'), 'Scroll to Top');
  assert.equal(sideTitleWrap.getAttribute('title'), 'Side Question: Background Task Completion Time');
  assert.equal(sideName.getAttribute('aria-label'), 'Edit side question title: Settings');
});

test('v2.41.1 thinking-collapsible-content & IME preedit guards, dynamic templates, and new UI dictionary entries', () => {
  const env = createMockEnv();

  const thinkingBody = env.el('div', { id: 'think-body', attrs: { 'data-testid': 'thinking-collapsible-content' } });
  thinkingBody.appendChild(env.el('p', { id: 'think-p', text: 'Exit split' }));
  const imePreedit = env.el('div', { id: 'ime-pre', attrs: { 'data-testid': 'live-browser-ime-preedit' }, text: 'Import' });
  const prepTools = env.el('div', { id: 'prep-tools', attrs: { 'data-testid': 'agent-loading' }, text: 'Preparing tool calls (4)' });
  const settingsTitle = env.el('div', { id: 'set-title', attrs: { 'data-testid': 'settings-title-bar-text' }, text: 'Settings - Import' });
  const exitSplitBtn = env.el('button', {
    id: 'exit-split',
    attrs: { 'data-testid': 'fg-stage-exit-split-button', title: 'Exit side-by-side mode and restore layout' },
    text: 'Exit split'
  });
  const refreshBtn = env.el('button', {
    id: 'ref-plan',
    attrs: { 'data-testid': 'model-selector-header-refresh', 'aria-label': 'Refresh plan and quota' },
    text: 'Refresh plan and quota'
  });
  const uploadLimits = env.el('p', {
    id: 'up-lim',
    text: 'Direct upload limits: up to 10 files and 25 MB per message, or 20 files per folder.'
  });
  const migrateDesc = env.el('div', { id: 'mig-desc', text: 'Found Cursor, Claude Code on this computer.' });
  const importedSummary = env.el('div', { id: 'imp-sum', text: 'Imported 5 items into Antigravity.' });
  const envMenu = env.el('span', { id: 'env-menu', text: 'Plugins environment: Local (Offline)' });
  const orgBlocked = env.el('span', { id: 'org-blk', text: 'Linear blocked by organization policy' });
  const modelUntouched = env.el('span', { id: 'mod-en', text: 'Gemini Pro' });

  for (const n of [
    thinkingBody,
    imePreedit,
    prepTools,
    settingsTitle,
    exitSplitBtn,
    refreshBtn,
    uploadLimits,
    migrateDesc,
    importedSummary,
    envMenu,
    orgBlocked,
    modelUntouched
  ]) {
    env.body.appendChild(n);
  }

  env.inject({ version: '1.5.2-v241' });

  assert.equal(thinkingBody.textContent, 'Exit split', 'thinking-collapsible-content must never be translated');
  assert.equal(imePreedit.textContent, 'Import', 'live-browser-ime-preedit must never be translated');
  assert.equal(modelUntouched.textContent, 'Gemini Pro', 'Model display names must stay English');
  assert.equal(prepTools.textContent, '正在准备工具调用 (4)');
  assert.equal(settingsTitle.textContent, '设置 - 导入');
  assert.equal(exitSplitBtn.textContent, '退出分屏');
  assert.equal(exitSplitBtn.getAttribute('title'), '退出并排分屏模式并恢复布局');
  assert.equal(refreshBtn.textContent, '刷新套餐与配额');
  assert.equal(refreshBtn.getAttribute('aria-label'), '刷新套餐与配额');
  assert.equal(uploadLimits.textContent, '直传限制：每条消息最多 10 个文件且不超过 25 MB，或每个文件夹最多 20 个文件。');
  assert.equal(migrateDesc.textContent, '在此电脑上发现了 Cursor, Claude Code。');
  assert.equal(importedSummary.textContent, '已将 5 项导入 Antigravity。');
  assert.equal(envMenu.textContent, '插件环境：本地（离线）');
  assert.equal(orgBlocked.textContent, 'Linear 已被组织策略拦截');
});

test('v2.43.0 skips translations for native Chinese from either official language source', () => {
  for (const source of ['document', 'chrome']) {
    const env = createMockEnv();
    env.doc.documentElement.lang = 'en';
    const button = env.el('button', { text: 'Settings', attrs: { title: 'Settings' } });
    env.body.appendChild(button);
    env.inject();
    assert.equal(button.textContent, '系统设置');
    if (source === 'document') env.doc.documentElement.lang = 'zh-CN';
    else env.sandbox.chrome = { i18n: { getUILanguage: () => 'zh-CN' } };
    env.inject({ version: 'v2' });
    assert.equal(button.textContent, 'Settings');
    assert.equal(button.getAttribute('title'), 'Settings');
    assert.equal(env.sandbox.__ag_i18n_patch_version, 'v2-native-zh');
    assert.equal(env.observers.size, 0);
  }
});

test('v2.43.0 native Chinese language change restores main and tracked shadow DOM and stops pending translation', () => {
  const env = createMockEnv();
  env.doc.documentElement.lang = 'en';
  env.sandbox.navigator.language = 'zh-CN';
  const button = env.el('button', { text: 'Settings', attrs: { title: 'Settings' } });
  const host = env.el('div');
  const shadow = host.attachShadow({ mode: 'open' });
  const shadowButton = env.el('button', { text: 'Knowledge', attrs: { title: 'Cancel' } });
  env.body.appendChild(button);
  env.body.appendChild(host);
  // Open root during initial scan; detach host after tracking to exercise tracked roots.
  shadow.appendChild(shadowButton);
  env.inject();
  assert.equal(button.textContent, '系统设置');
  assert.equal(shadowButton.textContent, '知识库');
  host.remove();
  const pending = env.el('button', { text: 'Settings' });
  env.body.appendChild(pending);
  env.doc.documentElement.lang = 'zh-CN';
  env.flushMutations();
  assert.equal(button.textContent, 'Settings');
  assert.equal(button.getAttribute('title'), 'Settings');
  assert.equal(shadowButton.textContent, 'Knowledge');
  assert.equal(shadowButton.getAttribute('title'), 'Cancel');
  assert.equal(pending.textContent, 'Settings');
  assert.equal(env.sandbox.__ag_i18n_patch_version, '1.4.0-test-native-zh');
  assert.equal(env.sandbox.__ag_i18n_observer, null);
  assert.equal(env.sandbox.__ag_i18n_lang_observer, null);
  assert.equal(env.sandbox.__ag_i18n_on_shadow_root, null);
  assert.equal(env.observers.size, 0);
});
