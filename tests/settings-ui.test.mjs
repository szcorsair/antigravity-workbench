/**
 * tests/settings-ui.test.mjs — Settings UI Model Grouping, Embedded Settings Panel Controls,
 * Config Patch Sanitization & External Allowlist Tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_MODEL_FAMILIES,
  deriveEffortFromModelId,
  parseAgyModelsOutput
} from '../core/daemon/prompt-suggest.mjs';
import { sanitizeConfigPatch } from '../core/daemon/paths.mjs';
import {
  ALLOWED_EXTERNAL_LINKS,
  openAllowlistedExternalLink
} from '../core/daemon/cdp-bridge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

const SAMPLE_AGY_MODELS_RAW = [
  '\x1b[?25l⠋ Loading models...\r⠙ Loading models...\r\x1b[2K\x1b[?25h',
  'gemini-4-neon-low              Gemini 4 Neon (Low)',
  'gemini-4-neon-medium           Gemini 4 Neon (Medium)',
  'gemini-4-neon-high             Gemini 4 Neon (High)',
  'gemini-4-neon-xhigh            Gemini 4 Neon (XHigh)',
  'gemini-pro-orchestrator-neon   Orchestrator (Neon)',
  'gemini-4-carbon-high           Gemini 4 Carbon (High)',
  'gemini-4-carbon-low            Gemini 4 Carbon (Low)',
  'gemini-4-carbon-medium         Gemini 4 Carbon (Medium)',
  'gpt-oss-120b-medium            GPT-OSS 120B (Medium)',
  'claude-sonnet-5-5-medium       Claude Sonnet 5.5 (Medium)',
  'claude-sonnet-5-5-low          Claude Sonnet 5.5 (Low)'
].join('\n');

test('parseAgyModelsOutput strips ANSI/spinner frames, groups by base model, sorts efforts, and pins Gemini 4 Carbon', () => {
  const families = parseAgyModelsOutput(SAMPLE_AGY_MODELS_RAW);
  assert.equal(families.length, 4, 'Orchestrator should be filtered out, leaving 4 model families');

  assert.equal(families[0].name, 'Gemini 4 Carbon');
  assert.equal(families[0].recommended, true);
  assert.equal(families[0].defaultEffort, 'Low');
  assert.deepEqual(
    families[0].efforts.map((e) => [e.label, e.id]),
    [
      ['Low', 'gemini-4-carbon-low'],
      ['Medium', 'gemini-4-carbon-medium'],
      ['High', 'gemini-4-carbon-high']
    ]
  );

  const neon = families.find((f) => f.name === 'Gemini 4 Neon');
  assert.ok(neon);
  assert.deepEqual(
    neon.efforts.map((e) => e.label),
    ['Low', 'Medium', 'High', 'Extra High']
  );

  const oss = families.find((f) => f.key === 'gpt-oss-120b');
  assert.ok(oss);
  assert.equal(oss.singleId, 'gpt-oss-120b-medium');
  assert.equal(oss.name, 'GPT-OSS 120B (Medium)');
  assert.deepEqual(oss.efforts, []);

  assert.deepEqual(parseAgyModelsOutput(''), []);
});

test('parseAgyModelsOutput parses Antigravity 2.36.0 single-Tab agy models output and skips header rows', () => {
  const tabRaw = [
    'MODEL\tNAME',
    'gemini-4-neon-high\tGemini 4 Neon (High)',
    'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
    'gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)',
    'gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)',
    'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
    'gemini-4-carbon-low\tGemini 4 Carbon (Low)',
    'gemini-4-carbon-high\tGemini 4 Carbon (High)',
    'gpt-oss-120b-medium\tGPT-OSS 120B (Medium)'
  ].join('\n');

  const families = parseAgyModelsOutput(tabRaw);
  assert.equal(families.length, 4, 'Header and Orchestrator should be skipped, leaving 4 families');
  assert.equal(families[0].name, 'Gemini 4 Hydrogen');
  assert.equal(families[0].recommended, true);
  const hydrogen = families.find((f) => f.name === 'Gemini 4 Hydrogen');
  assert.ok(hydrogen, 'Gemini 4 Hydrogen should be parsed from single-tab output');
  assert.deepEqual(
    hydrogen.efforts.map((e) => [e.label, e.id]),
    [
      ['Medium', 'gemini-4-hydrogen-medium'],
      ['Extra High', 'gemini-4-hydrogen-xhigh']
    ]
  );
  assert.equal(families.some((f) => /^model$/i.test(f.key)), false, 'Header row must not be treated as a model');
});

test('deriveEffortFromModelId maps model ID suffixes to valid agy --effort flags', () => {
  assert.equal(deriveEffortFromModelId('gemini-3.8-flash-low'), 'low');
  assert.equal(deriveEffortFromModelId('gemini-4-neon-medium'), 'medium');
  assert.equal(deriveEffortFromModelId('claude-opus-5-5-high'), 'high');
  assert.equal(deriveEffortFromModelId('gemini-4-neon-xhigh'), 'xhigh');
  assert.equal(deriveEffortFromModelId('custom-model-max'), 'max');
  assert.equal(deriveEffortFromModelId('unknown-model'), 'low');
});

test('sanitizeConfigPatch validates whitelisted fields and preserves untouched config keys', () => {
  const baseCfg = {
    enabled: true,
    preset: 'codex-pure-white',
    telemetryLayout: 'compact',
    telemetrySpeedView: 'waveform',
    telemetryQuotaDisplay: 'both',
    promptSuggestionModel: 'gemini-3.8-flash-low',
    sshHosts: ['existing-node'],
    themeVars: { '--ag-chat-font-size': '14px' },
    modules: {
      theme: true,
      i18n: true,
      metrics: true,
      topbarCapsules: true,
      bottomStatusBar: true,
      turnMetrics: true,
      usageAnalytics: true,
      promptSuggestions: false,
      sshRemote: false
    }
  };

  const next = sanitizeConfigPatch(baseCfg, {
    telemetryLayout: 'detailed',
    telemetrySpeedView: 'cat',
    telemetryQuotaDisplay: 'compact',
    promptSuggestionModel: 'gemini-4-neon-xhigh',
    sshHosts: ['node032', '  node032  ', '-oProxyCommand=evil', 'bad host', 'gpu@10.0.0.1'],
    modules: {
      topbarCapsules: false,
      bottomStatusBar: true,
      turnMetrics: false,
      usageAnalytics: false,
      promptSuggestions: true,
      sshRemote: true,
      theme: 0,
      injectedUnknownModule: true
    }
  });

  assert.equal(next.preset, 'codex-pure-white');
  assert.deepEqual(next.themeVars, { '--ag-chat-font-size': '14px' });
  assert.equal(next.telemetryLayout, 'detailed');
  assert.equal(next.telemetrySpeedView, 'cat');
  assert.equal(next.telemetryQuotaDisplay, 'compact');
  assert.equal(next.promptSuggestionModel, 'gemini-4-neon-xhigh');
  assert.deepEqual(next.sshHosts, ['node032', 'gpu@10.0.0.1']);
  assert.equal(next.modules.topbarCapsules, false);
  assert.equal(next.modules.bottomStatusBar, true);
  assert.equal(next.modules.turnMetrics, false);
  assert.equal(next.modules.usageAnalytics, false);
  assert.equal(next.modules.promptSuggestions, true);
  assert.equal(next.modules.sshRemote, true);
  assert.equal(next.modules.theme, true, 'non-boolean module values should be ignored');
  assert.equal(next.modules.injectedUnknownModule, undefined);

  const rejected = sanitizeConfigPatch(next, {
    promptSuggestionModel: '--evil; rm -rf /'
  });
  assert.equal(rejected.promptSuggestionModel, 'gemini-4-neon-xhigh');
});

test('openAllowlistedExternalLink only opens hardcoded github and feedback URLs', () => {
  const calls = [];
  const fakeExec = (cmd, args) => calls.push({ cmd, args });

  const gh = openAllowlistedExternalLink('github', { execFileFn: fakeExec, platform: 'darwin' });
  assert.equal(gh.ok, true);
  assert.equal(gh.url, ALLOWED_EXTERNAL_LINKS.github);
  assert.deepEqual(calls[0], { cmd: 'open', args: [ALLOWED_EXTERNAL_LINKS.github] });

  const fb = openAllowlistedExternalLink('feedback', { execFileFn: fakeExec, platform: 'win32' });
  assert.equal(fb.ok, true);
  assert.equal(fb.url, ALLOWED_EXTERNAL_LINKS.feedback);
  assert.deepEqual(calls[1], {
    cmd: 'rundll32.exe',
    args: ['url.dll,FileProtocolHandler', ALLOWED_EXTERNAL_LINKS.feedback]
  });

  for (const bad of ['https://evil.example', 'toString', '__proto__', '']) {
    const res = openAllowlistedExternalLink(bad, { execFileFn: fakeExec, platform: 'darwin' });
    assert.equal(res.ok, false);
  }
  assert.equal(calls.length, 2, 'non-allowlisted keys must never invoke OS launcher');
});

test('75-settings-ui renders split telemetry switches & preferences, dispatches patches, and removes legacy items', () => {
  class MiniEl {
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
      this.style = { removeProperty() {} };
      this._listeners = new Map();
      this._innerHTML = '';
      this.textContent = '';
      this.scrollTop = 0;
      this.checked = false;
      this.hidden = false;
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
    get innerHTML() {
      return this._innerHTML;
    }
    set innerHTML(val) {
      this._innerHTML = String(val || '');
      this.children = [];
      const tagRe = /<(input|button|span|div)\b([^>]*)>/gi;
      let m;
      while ((m = tagRe.exec(this._innerHTML)) !== null) {
        const tag = m[1].toUpperCase();
        const attrStr = m[2] || '';
        const attrs = {};
        const attrRe = /([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g;
        let am;
        while ((am = attrRe.exec(attrStr)) !== null) {
          attrs[am[1]] = am[2] !== undefined ? am[2] : '';
        }
        const ch = new MiniEl(tag, { id: attrs.id || '', className: attrs.class || '', attrs });
        if (/\bchecked\b/.test(attrStr)) ch.checked = true;
        this.appendChild(ch);
      }
    }
    get nextElementSibling() {
      const siblings = this.parentElement.children;
      return siblings[siblings.indexOf(this) + 1] || null;
    }
    insertBefore(c, ref) {
      if (!ref) return this.appendChild(c);
      c.remove();
      this.children.splice(this.children.indexOf(ref), 0, c);
      c.parentNode = c.parentElement = this;
    }
    appendChild(c) {
      if (c.parentElement) c.parentElement.removeChild(c);
      c.parentElement = this;
      c.parentNode = this;
      this.children.push(c);
      return c;
    }
    removeChild(c) {
      const i = this.children.indexOf(c);
      if (i >= 0) this.children.splice(i, 1);
      c.parentElement = null;
      c.parentNode = null;
    }
    remove() {
      if (this.parentElement) this.parentElement.removeChild(this);
    }
    setAttribute(k, v) {
      this.attrs.set(k, String(v));
      if (k === 'id') this.id = String(v);
      if (k === 'class') this.className = String(v);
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
      const l = this._listeners.get(type);
      if (!l) return;
      const i = l.indexOf(fn);
      if (i >= 0) l.splice(i, 1);
    }
    dispatchEvent(ev) {
      const e = Object.assign({ target: this, preventDefault() {}, stopPropagation() {} }, ev);
      let cur = this;
      while (cur) {
        for (const fn of (cur._listeners.get(e.type) || []).slice()) fn(e);
        cur = cur.parentElement;
      }
    }
    matches(sel) {
      for (let part of String(sel || '').split(',').map((s) => s.trim())) {
        if (this.id && part.includes(':not(#' + this.id + ')')) continue;
        part = part.replace(/:not\(#[\w-]+\)/g, '');
        if (!part) continue;
        let rest = part;
        let ok = true;
        const tm = rest.match(/^([a-zA-Z0-9]+)/);
        if (tm) {
          if (this.tagName !== tm[1].toUpperCase()) ok = false;
          rest = rest.slice(tm[1].length);
        }
        const tokRe = /(#[^\.\[\s]+|\.[^#\.\[\s]+|\[[^\]]+\])/g;
        let m;
        while (ok && (m = tokRe.exec(rest)) !== null) {
          const tok = m[1];
          if (tok.startsWith('#')) {
            if (this.id !== tok.slice(1)) ok = false;
          } else if (tok.startsWith('.')) {
            if (!String(this.className || '').split(/\s+/).includes(tok.slice(1))) ok = false;
          } else if (tok.startsWith('[')) {
            const inner = tok.slice(1, -1);
            const caretEq = inner.indexOf('^=');
            const eq = inner.indexOf('=');
            if (caretEq !== -1) {
              const k = inner.slice(0, caretEq);
              const v = inner.slice(caretEq + 2).replace(/^["']|["']$/g, '');
              if (!(this.getAttribute(k) || '').startsWith(v)) ok = false;
            } else if (eq === -1) {
              if (!this.hasAttribute(inner)) ok = false;
            } else {
              const k = inner.slice(0, eq);
              const v = inner.slice(eq + 1).replace(/^["']|["']$/g, '');
              if (this.getAttribute(k) !== v) ok = false;
            }
          }
        }
        if (ok) return true;
      }
      return false;
    }
    closest(sel) {
      let cur = this;
      while (cur) {
        if (cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = (n) => {
        for (const ch of n.children) {
          if (ch.matches(sel)) out.push(ch);
          walk(ch);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    }
  }

  const body = new MiniEl('BODY');
  body._isRoot = true;
  const head = new MiniEl('HEAD');
  head._isRoot = true;

  // Build native Antigravity Settings Modal skeleton
  const dlg = new MiniEl('DIV', { className: 'settings-modal-container', attrs: { role: 'dialog' } });
  const splitRow = new MiniEl('DIV', { className: 'relative flex w-full h-full' });
  const sidebar = new MiniEl('DIV', { attrs: { 'data-testid': 'settings-sidebar' } });
  const listRoot = new MiniEl('DIV');
  const mountGroups = () => ['Preferences', 'Agent', 'System'].map(name => {
    const group = new MiniEl('DIV');
    group.appendChild(new MiniEl('BUTTON', { attrs: { 'data-testid': 'settings-nav-item-' + name } }));
    return listRoot.appendChild(group);
  });
  let groups = mountGroups();
  const observers = [];
  const timers = [];
  function flushSidebarChanges() {
    for (const notify of observers) notify([{ target: listRoot, type: 'childList' }]);
    for (const run of timers.splice(0)) run();
  }
  sidebar.appendChild(listRoot);
  const rightPane = new MiniEl('DIV');
  splitRow.appendChild(sidebar);
  splitRow.appendChild(rightPane);
  dlg.appendChild(splitRow);
  body.appendChild(dlg);

  const fakeDoc = {
    head,
    body,
    hidden: false,
    documentElement: new MiniEl('HTML'),
    getElementById: (id) => head.querySelector('#' + id) || body.querySelector('#' + id),
    createElement: (tag) => new MiniEl(tag),
    getElementsByTagName: (t) => (t === 'head' ? [head] : []),
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    addEventListener() {},
    removeEventListener() {}
  };

  const sentPatches = [];
  const bootPayload = {
    version: '1.3.2-test',
    platform: 'darwin',
    enabled: true,
    cssText: '',
    customCss: '',
    themeVars: {},
    telemetryLayout: 'compact',
    telemetrySpeedView: 'waveform',
    telemetryQuotaDisplay: 'both',
    modules: {
      theme: true,
      i18n: true,
      metrics: true,
      topbarCapsules: true,
      bottomStatusBar: true,
      turnMetrics: true,
      promptSuggestions: false,
      sshRemote: false
    },
    userConfig: {
      telemetryLayout: 'compact',
      telemetrySpeedView: 'waveform',
      telemetryQuotaDisplay: 'both',
      modules: {
        theme: true,
        i18n: true,
        metrics: true,
        topbarCapsules: true,
        bottomStatusBar: true,
        turnMetrics: true
      }
    }
  };

  const sandbox = {
    __AG_BOOT_PAYLOAD__: bootPayload,
    location: { pathname: '/', href: 'http://127.0.0.1/', search: '?settingsOpen=true' },
    navigator: { platform: 'MacIntel', onLine: true },
    history: { pushState() {}, replaceState() {} },
    addEventListener() {},
    removeEventListener() {},
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: fn => timers.push(fn),
    clearTimeout() {},
    requestAnimationFrame: () => 1,
    document: fakeDoc,
    MutationObserver: class { constructor(fn) { observers.push(fn); } observe() {} disconnect() {} },
    __agUpdateSettings: (raw) => sentPatches.push(JSON.parse(raw).patch),
    __agGetSettingsState: () => {},
    console
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;

  const code = ['00-head.js', '69-usage-analytics.js', '75-settings-ui.js', '90-tail.js']
    .map((f) => fs.readFileSync(path.join(ROOT_DIR, 'core', 'runtime', f), 'utf8'))
    .join('\n');
  vm.runInNewContext(code, sandbox);

  const pane = fakeDoc.getElementById('ag-settings-pane');
  assert.ok(pane, 'Codex settings pane must mount in settings dialog');

  // v2.42.0 搜索卸载所有分组，恢复后等待两个观察器完成排序。
  const order = ['ag-settings-nav-divider', 'ag-settings-nav-wrap', 'ag-analytics-nav-btn'];
  const navIds = group => group.children.slice(1).map(el => el.id);
  flushSidebarChanges();
  assert.deepEqual(navIds(groups[0]), order);
  for (const group of groups) group.remove();
  const results = listRoot.appendChild(new MiniEl('DIV'));
  const spacer = listRoot.appendChild(new MiniEl('DIV', { className: 'flex-1' }));
  flushSidebarChanges();
  assert.equal(results.children.length + spacer.children.length, 0);
  results.remove();
  spacer.remove();
  groups = mountGroups();
  flushSidebarChanges();
  flushSidebarChanges();
  assert.deepEqual(navIds(groups[0]), order);
  assert.equal(groups[0].querySelector('#ag-settings-nav-btn').parentElement.id, 'ag-settings-nav-wrap');
  groups[0].children[0].remove();
  flushSidebarChanges();
  flushSidebarChanges();
  assert.deepEqual(navIds(groups[1]), order);

  // Verify independent switches exist
  const swTopbar = pane.querySelector('input[data-bind-mod="topbarCapsules"]');
  const swBottom = pane.querySelector('input[data-bind-mod="bottomStatusBar"]');
  const swTurns = pane.querySelector('input[data-bind-mod="turnMetrics"]');
  const swAnalytics = pane.querySelector('input[data-bind-mod="usageAnalytics"]');
  assert.ok(swTopbar && swTopbar.checked, 'topbarCapsules switch should exist and default checked');
  assert.ok(swBottom && swBottom.checked, 'bottomStatusBar switch should exist and default checked');
  assert.ok(swTurns && swTurns.checked, 'turnMetrics switch should exist and default checked');
  assert.ok(swAnalytics && swAnalytics.checked, 'usageAnalytics switch should exist and default checked');

  // Verify new segmented preference controls exist
  const segDetailed = pane.querySelector('button[data-seg="telemetryLayout"][data-val="detailed"]');
  const segCat = pane.querySelector('button[data-seg="telemetrySpeedView"][data-val="cat"]');
  const segAuto = pane.querySelector('button[data-seg="telemetryQuotaDisplay"][data-val="auto"]');
  const segCompact = pane.querySelector('button[data-seg="telemetryQuotaDisplay"][data-val="compact"]');
  assert.ok(segDetailed, 'telemetryLayout segmented control must exist');
  assert.ok(segCat, 'telemetrySpeedView waveform/cat segmented control must exist');
  assert.ok(segAuto && segCompact, 'telemetryQuotaDisplay both/auto/compact segmented control must exist');

  // Verify zero legacy telemetryCacheMode or Antigravity-Token-Context copy
  assert.doesNotMatch(pane.innerHTML, /telemetryCacheMode|Token-Context/i);

  // Trigger interactions & verify exact config patches
  swTopbar.checked = false;
  swTopbar.dispatchEvent({ type: 'change' });
  assert.deepEqual(sentPatches[sentPatches.length - 1], { modules: { topbarCapsules: false } });

  pane.querySelector('button[data-seg="telemetrySpeedView"][data-val="cat"]').dispatchEvent({ type: 'click' });
  assert.deepEqual(sentPatches[sentPatches.length - 1], { telemetrySpeedView: 'cat' });

  pane.querySelector('button[data-seg="telemetryQuotaDisplay"][data-val="compact"]').dispatchEvent({ type: 'click' });
  assert.deepEqual(sentPatches[sentPatches.length - 1], { telemetryQuotaDisplay: 'compact' });

  // Toggle i18n off -> switches panel copy to English cleanly
  const swI18n = pane.querySelector('input[data-bind-mod="i18n"]');
  swI18n.checked = false;
  swI18n.dispatchEvent({ type: 'change' });
  assert.match(pane.innerHTML, /Topbar Three Capsules/);
  assert.match(pane.innerHTML, /Pixel Cat/);
  assert.doesNotMatch(pane.innerHTML, /Token-Context/i);
});

test('60-i18n-engine translates dynamic quota-exhausted banners while preserving model names', () => {
  const i18nDict = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'core', 'i18n.json'), 'utf8'));
  const code = ['00-head.js', '60-i18n-engine.js', '90-tail.js']
    .map((f) => fs.readFileSync(path.join(ROOT_DIR, 'core', 'runtime', f), 'utf8'))
    .join('\n');

  const textNodes = [
    "Your plan's baseline quota will refresh on 11/23/2026, 3:00:00 PM. To continue using this model now, enable AI Credit overages.",
    "You need at least 50 AI Credits to send messages. To continue using Gemini 4 Neon now, purchase more AI Credits. Your plan's baseline quota will refresh on 23.11.2026, 15:00:00.",
    'Your quota for Gemini 4 Neon will reset on 11/23/2026, 3:00:00 PM. Switch to another available model to continue.',
    'Your quota for this model has been reached. Switch to another available model to continue.',
    'Too many requests, please try again in a bit!',
    'See plans'
  ].map((s) => ({
    nodeType: 3,
    nodeValue: s,
    parentElement: {
      tagName: 'SPAN',
      closest: () => null,
      getAttribute: () => null,
      hasAttribute: () => false,
      querySelectorAll: () => []
    }
  }));

  let walkIdx = -1;
  const headChildren = [];
  const headEl = { appendChild(el) { el.parentNode = headEl; headChildren.push(el); } };
  const fakeDoc = {
    head: headEl,
    body: {
      nodeType: 1,
      tagName: 'BODY',
      classList: { contains: () => false },
      style: { removeProperty() {} },
      closest: () => null,
      matches: () => false,
      hasAttribute: () => false,
      getAttribute: () => null,
      querySelectorAll: () => []
    },
    hidden: false,
    documentElement: { style: { removeProperty() {} }, setAttribute() {}, getAttribute: () => null, removeAttribute() {} },
    getElementById: (id) => headChildren.find((e) => e.id === id) || null,
    createElement: (tag) => ({
      tagName: tag.toUpperCase(),
      id: '',
      textContent: '',
      style: {},
      setAttribute() {},
      removeAttribute() {},
      remove() {}
    }),
    getElementsByTagName: (t) => (t === 'head' ? [headEl] : []),
    querySelector: () => null,
    querySelectorAll: () => [],
    createTreeWalker: () => ({
      currentNode: null,
      nextNode() {
        walkIdx += 1;
        if (walkIdx >= textNodes.length) return false;
        this.currentNode = textNodes[walkIdx];
        return true;
      }
    }),
    addEventListener() {},
    removeEventListener() {}
  };

  const sandbox = {
    location: { pathname: '/', href: 'http://127.0.0.1/', search: '' },
    navigator: { platform: 'MacIntel', onLine: true },
    history: { pushState() {}, replaceState() {} },
    addEventListener() {},
    removeEventListener() {},
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: () => 1,
    clearTimeout() {},
    requestAnimationFrame: () => 1,
    document: fakeDoc,
    NodeFilter: { SHOW_ELEMENT: 1, SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 },
    MutationObserver: class { observe() {} disconnect() {} },
    __AG_BOOT_PAYLOAD__: {
      version: '1.2.1-test',
      platform: 'darwin',
      enabled: true,
      cssText: '',
      customCss: '',
      themeVars: {},
      i18nDict,
      modules: { theme: false, i18n: true, metrics: false, promptSuggestions: false, deadlockHealer: false },
      selectors: {},
      userConfig: { modules: { i18n: true } },
      customJs: ''
    }
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(`const __AG_BOOT_PAYLOAD__ = globalThis.__AG_BOOT_PAYLOAD__;\n${code}`, sandbox);

  assert.equal(
    textNodes[0].nodeValue,
    '当前方案的基础配额将于 11/23/2026, 3:00:00 PM 刷新。如需立即继续使用该模型，请开启 AI 点数超额抵扣。'
  );
  assert.equal(
    textNodes[1].nodeValue,
    '发送消息需要至少 50 AI 点数。如需立即继续使用 Gemini 4 Neon，请购买更多 AI 点数。当前方案的基础配额将于 23.11.2026, 15:00:00 刷新。'
  );
  assert.equal(
    textNodes[2].nodeValue,
    'Gemini 4 Neon 的配额将于 11/23/2026, 3:00:00 PM 重置。请切换至其他可用模型继续。'
  );
  assert.equal(
    textNodes[3].nodeValue,
    '该模型的配额已用尽。请切换至其他可用模型继续。'
  );
  assert.equal(textNodes[4].nodeValue, '请求过于频繁，请稍后再试！');
  assert.equal(textNodes[5].nodeValue, '查看套餐');
});

test('v2.43.0 fallback model families include Gemini Helium with four efforts', () => {
  const expected = {
    key: 'gemini-helium',
    name: 'Gemini Helium',
    recommended: false,
    defaultEffort: 'High',
    efforts: [
      { label: 'Low', id: 'gemini-helium-low' },
      { label: 'Medium', id: 'gemini-helium-medium' },
      { label: 'High', id: 'gemini-helium-high' },
      { label: 'Extra High', id: 'gemini-helium-xhigh' }
    ]
  };
  const src = fs.readFileSync(path.join(ROOT_DIR, 'core/runtime/75-settings-ui.js'), 'utf8');
  const fallback = src.match(/const AG_SETTINGS_FALLBACK_FAMILIES = (\[[\s\S]*?\n  \]);/)[1];
  for (const families of [DEFAULT_MODEL_FAMILIES, JSON.parse(JSON.stringify(vm.runInNewContext(fallback)))]) {
    const index = families.findIndex(f => f.key === expected.key);
    assert.deepEqual(families[index], expected);
    assert.equal(families[index - 1].key, 'gemini-4-carbon');
    assert.equal(families[index + 1].key, 'gemini-4-neon');
  }
});
