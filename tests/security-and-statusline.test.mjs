/**
 * tests/security-and-statusline.test.mjs — Security Hardening, Sidecar Origin Guard & Unified Telemetry Tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

process.env.AG_DAEMON_LIBRARY = '1';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

const { isAllowedOrigin, isLoopbackWsUrl } = await import('../core/shared.mjs');
const { verifyCoreIntegrity } = await import('../core/installer/manifest.mjs');
const { createBundleController, sanitizeConfigPatch } = await import('../core/daemon/paths.mjs');
const { classifyCdpTarget } = await import('../core/daemon/cdp-bridge.mjs');
const { buildUnifiedTelemetrySnapshot } = await import('../core/daemon/telemetry-renderer.mjs');

test('isAllowedOrigin blocks prefix-spoofed external domains while allowing loopback, host & plugin/webview schemes', () => {
  assert.equal(isAllowedOrigin('https://localhost.evil.com/path'), false);
  assert.equal(isAllowedOrigin('http://127.0.0.1.attacker.com:8080/'), false);
  assert.equal(isAllowedOrigin('https://evil.com/?next=http://127.0.0.1'), false);
  assert.equal(isAllowedOrigin('javascript:alert(1)'), false);
  assert.equal(isAllowedOrigin('plugin:///no-host'), false);

  assert.equal(isAllowedOrigin('vscode-file://vscode-app/Applications/Antigravity.app/index.html'), true);
  assert.equal(isAllowedOrigin('vscode-webview://12345abc/index.html'), true);
  assert.equal(isAllowedOrigin('http://127.0.0.1:54321/workbench.html'), true);
  assert.equal(isAllowedOrigin('https://localhost:9443/'), true);
  assert.equal(isAllowedOrigin('plugin://swarm--worker/index.html'), true);
  assert.equal(isAllowedOrigin('plugin://custom-sidecar--panel-57126/index.html'), true);
});

test('isLoopbackWsUrl rejects remote WebSocket URLs and accepts local loopback endpoints', () => {
  assert.equal(isLoopbackWsUrl('ws://127.0.0.1:51234/devtools/page/ABC'), true);
  assert.equal(isLoopbackWsUrl('ws://localhost:9222/devtools/page/ABC'), true);
  assert.equal(isLoopbackWsUrl('ws://127.0.0.1.evil.com:9222/devtools/page/ABC'), false);
  assert.equal(isLoopbackWsUrl('wss://attacker.example/devtools/page/ABC'), false);
  assert.equal(isLoopbackWsUrl('http://127.0.0.1:9222/json/list'), false);
});

test('classifyCdpTarget partitions host pages, swarm iframes, and rejects sidecar and unsafe targets', () => {
  const ws = 'ws://127.0.0.1:57101/devtools/page/1';
  assert.equal(
    classifyCdpTarget({ id: 'p1', type: 'page', url: 'https://127.0.0.1:57103/c/abc', webSocketDebuggerUrl: ws }),
    'page'
  );
  assert.equal(
    classifyCdpTarget({
      id: 'sw1',
      type: 'iframe',
      parentId: 'p1',
      url: 'plugin://swarm--board-57133/',
      webSocketDebuggerUrl: ws
    }),
    'swarm-iframe'
  );
  assert.equal(
    classifyCdpTarget({
      id: 'sc1',
      type: 'iframe',
      parentId: 'p1',
      url: 'plugin://other-sidecar--view-57126/',
      webSocketDebuggerUrl: ws
    }),
    null
  );
  assert.equal(
    classifyCdpTarget({
      id: 'sc2',
      type: 'iframe',
      parentId: 'p1',
      url: 'http://127.0.0.1:57200/sidecar',
      webSocketDebuggerUrl: ws
    }),
    null
  );
  assert.equal(
    classifyCdpTarget({
      id: 'wv1',
      type: 'webview',
      parentId: 'p1',
      url: 'vscode-webview://abc123/index.html',
      webSocketDebuggerUrl: ws
    }),
    null
  );
  // Loopback iframe without parentId, remote URL, devtools, and Launchpad must be rejected
  assert.equal(
    classifyCdpTarget({
      id: 'bad1',
      type: 'iframe',
      url: 'http://127.0.0.1:57200/orphan',
      webSocketDebuggerUrl: ws
    }),
    null
  );
  assert.equal(
    classifyCdpTarget({
      id: 'bad2',
      type: 'page',
      url: 'https://evil.example/',
      webSocketDebuggerUrl: ws
    }),
    null
  );
  assert.equal(
    classifyCdpTarget({
      id: 'bad3',
      type: 'page',
      url: 'devtools://devtools/bundled/inspector.html',
      webSocketDebuggerUrl: ws
    }),
    null
  );
  assert.equal(
    classifyCdpTarget({
      id: 'bad4',
      type: 'page',
      title: 'Launchpad',
      url: 'vscode-file://vscode-app/launchpad.html',
      webSocketDebuggerUrl: ws
    }),
    null
  );
});

test('remote updater is removed, main-frame context guard is active, config uses unified switches, and opt-in modules default to off', () => {
  assert.equal(fs.existsSync(path.join(ROOT_DIR, 'core', 'daemon', 'updater.mjs')), false);

  const bridgeSrc = fs.readFileSync(path.join(ROOT_DIR, 'core', 'daemon', 'cdp-bridge.mjs'), 'utf8');
  assert.equal(bridgeSrc.includes('__agApplyPluginUpdate'), false);
  assert.equal(bridgeSrc.includes('__agCheckPluginUpdate'), false);
  assert.equal(bridgeSrc.includes('mainFrameContextIds'), true);
  assert.equal(bridgeSrc.includes('if (!isSwarmIframe)'), true, 'privileged bindings must stay restricted to top-level host');

  const userCfg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'user', 'config.json'), 'utf8'));
  assert.deepEqual(
    Object.keys(userCfg)
      .filter((k) => k.startsWith('telemetry'))
      .sort(),
    ['telemetryLayout', 'telemetryQuotaDisplay', 'telemetrySpeedView']
  );
  assert.equal(userCfg.telemetryLayout, 'compact');
  assert.equal(userCfg.telemetrySpeedView, 'waveform');
  assert.equal(userCfg.telemetryQuotaDisplay, 'both');
  assert.equal(userCfg.modules.topbarCapsules, true);
  assert.equal(userCfg.modules.bottomStatusBar, true);
  assert.equal(userCfg.modules.turnMetrics, true);
  assert.equal(userCfg.modules.customJs, false);
  assert.equal(userCfg.modules.promptSuggestions, false);
  assert.equal(userCfg.modules.sshRemote, false);

  const patched = sanitizeConfigPatch(userCfg, {
    telemetryLayout: 'detailed',
    telemetrySpeedView: 'cat',
    telemetryQuotaDisplay: 'auto',
    modules: { topbarCapsules: false, bottomStatusBar: true, turnMetrics: false, unknownKey: true }
  });
  assert.equal(patched.telemetryLayout, 'detailed');
  assert.equal(patched.telemetrySpeedView, 'cat');
  assert.equal(patched.telemetryQuotaDisplay, 'auto');
  assert.equal(patched.modules.topbarCapsules, false);
  assert.equal(patched.modules.turnMetrics, false);
  assert.equal(Object.prototype.hasOwnProperty.call(patched.modules, 'unknownKey'), false);

  const bundleCtrl = createBundleController({ safeMode: true, hasSqlite: true });
  bundleCtrl.rebuildBundleIfNeeded(true);
  const { activeConfig, cachedSidecarI18nScript } = bundleCtrl.getState();
  assert.equal(activeConfig.modules.promptSuggestions, false);
  assert.equal(activeConfig.modules.sshRemote, false);
  assert.equal(cachedSidecarI18nScript, undefined);
  assert.equal(activeConfig.modules.theme, undefined);
  assert.equal(activeConfig.modules.i18n, undefined);
  assert.match(bundleCtrl.getState().cachedInjectScript, /new-tab-search-input/);
});

test('verifyCoreIntegrity rejects path traversal entries without modifying files in read-only mode', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-wb-sec-test-'));
  try {
    const coreDir = path.join(tmpRoot, 'core');
    fs.mkdirSync(coreDir, { recursive: true });
    fs.writeFileSync(
      path.join(coreDir, 'manifest.json'),
      JSON.stringify({
        name: 'test',
        version: '1.0.0',
        files: {
          '../outside.txt': { sha256: 'deadbeef', bytes: 4 }
        }
      })
    );
    const res = verifyCoreIntegrity(tmpRoot);
    assert.equal(res.ok, false);
    assert.equal(res.modified[0].status, 'invalid-path');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('buildUnifiedTelemetrySnapshot feeds 50-telemetry-ui cleanly (topbar 3 capsules, fused bottom bar, and per-turn badge)', () => {
  const cid = '11111111-2222-3333-4444-555555555555';
  const snapshot = buildUnifiedTelemetrySnapshot({
    cid,
    sig: 'test-sig',
    updatedAtMs: Date.now(),
    validItems: [
      {
        idx: 0,
        inTok: 12000,
        outTok: 4200,
        cacheWrite: 2000,
        cacheRead: 370000,
        ctx: 384000,
        estimatedCtxUsed: 384000,
        maxCtx: 512000,
        maxStepIdx: 5,
        modelName: 'Gemini 4 Carbon (High)',
        thinkTok: 1200,
        respTok: 3000,
        ttft: 0.85,
        stream: 35.5,
        totDur: 36.35
      }
    ],
    userStepIdxs: [1],
    totalStepsCount: 6,
    stepCounts: { 14: 1, 15: 2, 132: 3 },
    quota: {
      source: 'ls-daemon-json',
      lsVersion: '2.35.0',
      fetchedAtMs: Date.now(),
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
            bucketId: 'gemini-5h',
            remainingFraction: 0.62,
            remainingPct: 62,
            usedPct: 38,
            level: 'ok',
            resetAtMs: Date.now() + 3600000,
            resetAtIso: new Date(Date.now() + 3600000).toISOString(),
            countdownMs: 3600000,
            burnPrediction: null,
            cycleTokens: null
          },
          weekly: null,
          pace: null
        },
        claude: {
          key: 'claude',
          id: '3p',
          label: 'Claude / GPT',
          displayName: 'Claude and GPT models',
          description: '',
          '5h': {
            window: '5h',
            available: true,
            disabled: false,
            expired: false,
            bucketId: '3p-5h',
            remainingFraction: 0.9,
            remainingPct: 90,
            usedPct: 10,
            level: 'ok',
            resetAtMs: Date.now() + 7200000,
            resetAtIso: new Date(Date.now() + 7200000).toISOString(),
            countdownMs: 7200000,
            burnPrediction: null,
            cycleTokens: null
          },
          weekly: null,
          pace: null
        },
        argon: null
      }
    }
  });

  assert.equal(snapshot.hasData, true);
  assert.equal(snapshot.session.contextPct, 75);
  assert.equal(snapshot.session.contextLevel, 'warning');
  assert.equal(snapshot.session.composition.mode, 'sqlite-fallback');
  assert.equal(snapshot.quota.pools.argon, null);
  assert.equal(snapshot.turns.length, 1);
  assert.equal(snapshot.turns[0].cacheHitRate, 96.4);

  // Also ensure the assembled runtime JS boots cleanly with the new config shape and accepts UnifiedTelemetrySnapshot.
  const code = ['00-head.js', '20-theme-sync.js', '30-antigravity-probe.js', '40-status-machine.js', '50-telemetry-ui.js', '90-tail.js']
    .map((f) => fs.readFileSync(path.join(ROOT_DIR, 'core', 'runtime', f), 'utf8'))
    .join('\n');

  const elementsById = new Map();
  function makeEl(tag, id = '', cls = '') {
    const attrs = new Map();
    if (id) attrs.set('id', id);
    if (cls) attrs.set('class', cls);
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      id,
      className: cls,
      style: { removeProperty() {}, setProperty() {} },
      children: [],
      parentElement: null,
      parentNode: null,
      nextSibling: null,
      nextElementSibling: null,
      isConnected: true,
      innerHTML: '',
      textContent: '',
      scrollWidth: 220,
      offsetWidth: 320,
      offsetHeight: 160,
      classList: {
        add(c) {
          const s = new Set(String(el.className || '').split(/\s+/).filter(Boolean));
          s.add(c);
          el.className = [...s].join(' ');
        },
        remove(c) {
          const s = new Set(String(el.className || '').split(/\s+/).filter(Boolean));
          s.delete(c);
          el.className = [...s].join(' ');
        },
        toggle(c, force) {
          if (force) el.classList.add(c);
          else el.classList.remove(c);
        },
        contains: (c) => String(el.className || '').split(/\s+/).includes(c)
      },
      setAttribute(k, v) {
        const sv = String(v);
        attrs.set(k, sv);
        if (k === 'id') {
          el.id = sv;
          elementsById.set(sv, el);
        }
        if (k === 'class') el.className = sv;
      },
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      hasAttribute: (k) => attrs.has(k),
      removeAttribute: (k) => attrs.delete(k),
      appendChild(child) {
        if (child.parentElement && child.parentElement !== el) {
          const idx = child.parentElement.children.indexOf(child);
          if (idx >= 0) child.parentElement.children.splice(idx, 1);
        }
        const prev = el.children[el.children.length - 1] || null;
        if (prev) {
          prev.nextSibling = child;
          prev.nextElementSibling = child;
        }
        child.parentElement = el;
        child.parentNode = el;
        child.nextSibling = null;
        child.nextElementSibling = null;
        child.isConnected = true;
        el.children.push(child);
        if (child.id) elementsById.set(child.id, child);
        return child;
      },
      prepend(child) {
        const first = el.children[0] || null;
        child.parentElement = el;
        child.parentNode = el;
        child.nextSibling = first;
        child.nextElementSibling = first;
        child.isConnected = true;
        el.children.unshift(child);
        if (child.id) elementsById.set(child.id, child);
        return child;
      },
      insertBefore(child, ref) {
        if (!ref) return el.appendChild(child);
        const idx = el.children.indexOf(ref);
        if (idx < 0) return el.appendChild(child);
        child.parentElement = el;
        child.parentNode = el;
        child.nextSibling = ref;
        child.nextElementSibling = ref;
        if (idx > 0) {
          el.children[idx - 1].nextSibling = child;
          el.children[idx - 1].nextElementSibling = child;
        }
        el.children.splice(idx, 0, child);
        if (child.id) elementsById.set(child.id, child);
        return child;
      },
      remove() {
        if (el.id) elementsById.delete(el.id);
        el.isConnected = false;
      },
      contains(target) {
        let cur = target;
        while (cur) {
          if (cur === el) return true;
          cur = cur.parentElement;
        }
        return false;
      },
      closest: () => null,
      getBoundingClientRect: () => ({ width: 520, height: 32, top: 600, bottom: 632, left: 100, right: 620 }),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
      removeEventListener() {},
      get firstElementChild() {
        return el.children[0] || null;
      },
      get lastElementChild() {
        return el.children[el.children.length - 1] || null;
      }
    };
    if (id) elementsById.set(id, el);
    return el;
  }

  const headEl = makeEl('head');
  const bodyEl = makeEl('body');
  const docEl = makeEl('html');
  const fakeDoc = {
    head: headEl,
    body: bodyEl,
    hidden: false,
    documentElement: docEl,
    getElementById: (id) => elementsById.get(id) || null,
    createElement: (tag) => makeEl(tag),
    getElementsByTagName: (t) => (t === 'head' ? [headEl] : []),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {}
  };

  const sandbox = {
    location: { pathname: `/c/${cid}`, href: `vscode-file://vscode-app/c/${cid}`, protocol: 'vscode-file:', search: '' },
    navigator: { platform: 'MacIntel', onLine: true },
    history: { pushState() {}, replaceState() {} },
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: () => ({ display: 'flex', flexDirection: 'row' }),
    addEventListener() {},
    removeEventListener() {},
    setInterval: () => 1,
    clearInterval() {},
    setTimeout: () => 1,
    clearTimeout() {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    ResizeObserver: class { observe() {} disconnect() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    document: fakeDoc,
    __AG_BOOT_PAYLOAD__: {
      version: '1.4.0-test',
      platform: 'darwin',
      enabled: true,
      telemetryLayout: 'compact',
      telemetrySpeedView: 'waveform',
      telemetryQuotaDisplay: 'both',
      cssText: '',
      customCss: '',
      modules: {
        metrics: true,
        topbarCapsules: true,
        bottomStatusBar: true,
        turnMetrics: true,
        promptSuggestions: false,
        customJs: false
      },
      selectors: {},
      userConfig: {
        telemetryLayout: 'compact',
        telemetrySpeedView: 'waveform',
        telemetryQuotaDisplay: 'both',
        modules: { metrics: true, topbarCapsules: true, bottomStatusBar: true, turnMetrics: true }
      },
      customJs: ''
    }
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(`const __AG_BOOT_PAYLOAD__ = globalThis.__AG_BOOT_PAYLOAD__;\n${code}`, sandbox);
  assert.equal(typeof sandbox.__ag_render_metrics, 'function');
  sandbox.__ag_render_metrics(snapshot);
  assert.equal(sandbox.__ag_last_metrics.cid, cid);
});
