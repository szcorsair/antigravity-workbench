/**
 * tests/features-bundle.test.mjs — Selective Feature Selection & Bundle Isolation Tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  parseFeatureSelection,
  getSparseCheckoutPaths,
  getExcludedCoreRelPaths
} from '../core/installer/features.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

test('parseFeatureSelection resolves --only and --without flags cleanly', () => {
  const defaultSel = parseFeatureSelection();
  assert.equal(defaultSel.explicit, false);
  assert.deepEqual(defaultSel.selected, {
    metrics: true,
    fixes: true,
    suggest: false,
    analytics: true
  });

  const onlyMetrics = parseFeatureSelection({ onlyArg: 'metrics' });
  assert.equal(onlyMetrics.explicit, true);
  assert.deepEqual(onlyMetrics.selected, {
    metrics: true,
    fixes: false,
    suggest: false,
    analytics: false
  });
  assert.deepEqual(onlyMetrics.modulesPatch, {
    metrics: true,
    topbarCapsules: true,
    bottomStatusBar: true,
    turnMetrics: true,
    deadlockHealer: false,
    promptSuggestions: false,
    usageAnalytics: false
  });

  const onlySuggest = parseFeatureSelection({ onlyArg: 'suggest' });
  assert.equal(onlySuggest.selected.suggest, true);
  assert.equal(onlySuggest.modulesPatch.promptSuggestions, true);

  const withoutMetrics = parseFeatureSelection({ withoutArg: 'metrics,fixes' });
  assert.equal(withoutMetrics.explicit, true);
  assert.deepEqual(withoutMetrics.selected, {
    metrics: false,
    fixes: false,
    suggest: false,
    analytics: true
  });

  assert.throws(() => parseFeatureSelection({ onlyArg: 'nonexistent' }), /Unknown feature/);
  for (const onlyArg of ['theme', 'i18n', 'codex', 'zh']) assert.throws(() => parseFeatureSelection({ onlyArg }), /Unknown feature/);
});

test('getSparseCheckoutPaths and getExcludedCoreRelPaths partition modules accurately', () => {
  const onlyFixes = parseFeatureSelection({ onlyArg: 'fixes' });
  const paths = getSparseCheckoutPaths(onlyFixes.selected);
  assert.ok(paths.includes('/core/styles/00-base.css'));
  assert.ok(paths.includes('/core/runtime/20-theme-sync.js'));
  assert.ok(paths.includes('/core/styles/45-settings-ui.css'));
  assert.ok(paths.includes('/core/runtime/75-settings-ui.js'));
  assert.ok(!paths.includes('/core/daemon/updater.mjs'));
  assert.ok(!paths.includes('/core/daemon/quota-client.mjs'));
  assert.ok(!paths.includes('/core/styles/10-light-codex.css'));
  assert.ok(!paths.includes('/core/runtime/50-telemetry-ui.js'));

  const withMetrics = parseFeatureSelection({ onlyArg: 'metrics' });
  const metricsPaths = getSparseCheckoutPaths(withMetrics.selected);
  assert.ok(metricsPaths.includes('/core/daemon/quota-client.mjs'));

  const excluded = getExcludedCoreRelPaths(onlyFixes.selected);
  assert.ok(excluded.includes('runtime/50-telemetry-ui.js'));
  assert.ok(excluded.includes('daemon/quota-client.mjs'));
  assert.ok(excluded.includes('daemon/protobuf.mjs'));
  assert.ok(excluded.includes('daemon/usage-analytics.mjs'));
  assert.ok(!excluded.includes('runtime/20-theme-sync.js'));
  assert.ok(!excluded.includes('styles/00-base.css'));

  const onlyAnalytics = parseFeatureSelection({ onlyArg: 'analytics' });
  const analyticsExcluded = getExcludedCoreRelPaths(onlyAnalytics.selected);
  assert.ok(!analyticsExcluded.includes('daemon/protobuf.mjs'), '--only analytics must retain shared daemon/protobuf.mjs');
  assert.ok(!analyticsExcluded.includes('daemon/usage-analytics.mjs'));
  assert.ok(analyticsExcluded.includes('runtime/50-telemetry-ui.js'));
});

test('Assembled partial runtime bundles execute without ReferenceError when optional parts are omitted', () => {
  const runtimeDir = path.join(ROOT_DIR, 'core', 'runtime');
  const readPart = (name) => fs.readFileSync(path.join(runtimeDir, name), 'utf8');

  const scenarios = [
    {
      name: 'base',
      parts: ['00-head.js', '20-theme-sync.js', '90-tail.js'],
      modules: { metrics: false, deadlockHealer: false }
    },
    {
      name: 'metrics-only',
      parts: ['00-head.js', '20-theme-sync.js', '30-antigravity-probe.js', '40-status-machine.js', '50-telemetry-ui.js', '90-tail.js'],
      modules: { metrics: true, promptSuggestions: false, deadlockHealer: false }
    },
    {
      name: 'suggest-only',
      parts: ['00-head.js', '20-theme-sync.js', '70-prompt-suggestions.js', '90-tail.js'],
      modules: { metrics: false, promptSuggestions: true, deadlockHealer: false }
    },
    {
      name: 'settings-ui',
      parts: ['00-head.js', '20-theme-sync.js', '75-settings-ui.js', '90-tail.js'],
      modules: { metrics: false, promptSuggestions: false, usageAnalytics: false, deadlockHealer: false }
    },
    {
      name: 'analytics-only',
      parts: ['00-head.js', '20-theme-sync.js', '69-usage-analytics.js', '90-tail.js'],
      modules: { metrics: false, promptSuggestions: false, usageAnalytics: true, deadlockHealer: false }
    }
  ];

  for (const sc of scenarios) {
    const styleEl = { id: 'ag-codex-theme', textContent: '', parentNode: null, remove() {} };
    const docAttrs = new Map([['data-ag-preset', 'legacy']]);
    const headChildren = [];
    const headEl = {
      appendChild(el) {
        el.parentNode = headEl;
        headChildren.push(el);
      }
    };
    const bodyEl = {
      classList: { contains: () => false },
      style: { removeProperty() {} }
    };
    const fakeDocument = {
      head: headEl,
      body: bodyEl,
      hidden: false,
      documentElement: {
        style: { colorScheme: 'light', removeProperty() {} },
        setAttribute: (k, v) => docAttrs.set(k, v),
        getAttribute: (k) => docAttrs.get(k) ?? null,
        removeAttribute: (k) => docAttrs.delete(k)
      },
      getElementById(id) {
        return headChildren.find((el) => el.id === id) || null;
      },
      createElement(tag) {
        const el = {
          tagName: tag.toUpperCase(),
          id: '',
          textContent: '',
          style: {},
          setAttribute() {},
          getAttribute() { return null; },
          removeAttribute() {},
          hasAttribute() { return false; },
          addEventListener() {},
          querySelector: () => null,
          remove() {
            const idx = headChildren.indexOf(el);
            if (idx !== -1) headChildren.splice(idx, 1);
            el.parentNode = null;
          }
        };
        return el;
      },
      getElementsByTagName: (t) => (t === 'head' ? [headEl] : []),
      querySelector: () => null,
      querySelectorAll: () => [],
      createTreeWalker: () => ({ nextNode: () => false }),
      addEventListener() {},
      removeEventListener() {}
    };

    const fakeWindow = {
      location: { pathname: '/', href: 'http://127.0.0.1/', search: '' },
      navigator: { platform: 'MacIntel', onLine: true },
      history: { pushState() {}, replaceState() {} },
      addEventListener() {},
      removeEventListener() {},
      setInterval: () => 1,
      clearInterval() {},
      setTimeout: () => 1,
      clearTimeout() {},
      requestAnimationFrame: () => 1
    };
    fakeWindow.top = fakeWindow;
    fakeWindow.window = fakeWindow;
    fakeWindow.document = fakeDocument;
    fakeWindow.localStorage = { getItem: () => null, setItem() {} };
    fakeWindow.Storage = { prototype: fakeWindow.localStorage };
    fakeWindow.NodeFilter = { SHOW_ELEMENT: 1, SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 };
    fakeWindow.MutationObserver = class {
      observe() {}
      disconnect() {}
    };

    const code = sc.parts.map(readPart).join('\n');
    const boot = {
      version: '1.0.0-test',
      platform: 'darwin',
      enabled: true,
      customCss: '',
      modules: sc.modules,
      selectors: {},
      userConfig: { modules: sc.modules },
      customJs: ''
    };
    let disconnected = 0;
    const sandbox = {
      ...fakeWindow,
      __ag_i18n_observer: { disconnect() { disconnected++; } },
      __ag_i18n_lang_observer: { disconnect() { disconnected++; } },
      __ag_i18n_on_shadow_root() {},
      __ag_i18n_dict: {},
      __ag_applied_theme_vars: ['--ag-old'],
      __AG_BOOT_PAYLOAD__: boot
    };
    sandbox.window = sandbox;
    sandbox.top = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(`const __AG_BOOT_PAYLOAD__ = globalThis.__AG_BOOT_PAYLOAD__;\n${code}`, sandbox);
    assert.equal(sandbox.__ag_patch_version, '1.0.0-test', `${sc.name} should finish booting cleanly`);
    const mountedStyle = headChildren.find((el) => el.id === 'ag-codex-theme');
    assert.ok(mountedStyle && mountedStyle.textContent.length > 0, `${sc.name} should mount #ag-codex-theme style`);
    assert.equal(disconnected, 2);
    assert.equal(sandbox.__ag_i18n_on_shadow_root, null);
    assert.equal(sandbox.__ag_i18n_dict, undefined);
    assert.equal(sandbox.__ag_applied_theme_vars, undefined);
    assert.equal(docAttrs.has('data-ag-preset'), false);
    assert.equal(docAttrs.get('data-ag-theme-mode'), 'light');
  }
});

test('core/daemon.mjs loads cleanly in a minimal sparse copy without metrics files', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-sparse-test-'));
  try {
    const coreDst = path.join(tmpDir, 'core');
    fs.mkdirSync(path.join(coreDst, 'daemon'), { recursive: true });
    fs.mkdirSync(path.join(coreDst, 'runtime'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'user'), { recursive: true });
    for (const rel of [
      'core/daemon.mjs',
      'core/shared.mjs',
      'core/daemon/paths.mjs',
      'core/daemon/cdp-bridge.mjs',
      'core/daemon/cdp-relaunch.mjs',
      'core/runtime/00-head.js',
      'core/runtime/20-theme-sync.js',
      'core/runtime/90-tail.js',
      'user/config.json'
    ]) {
      fs.copyFileSync(path.join(ROOT_DIR, rel), path.join(tmpDir, rel));
    }
    const { execFileSync } = await import('node:child_process');
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `process.env.AG_DAEMON_LIBRARY = '1'; const m = await import(${JSON.stringify(
          path.join(coreDst, 'daemon.mjs')
        )}); console.log(JSON.stringify({ ok: true, emptyParse: m.parseConversationMetrics('x', '.') }));`
      ],
      { encoding: 'utf8' }
    );
    const parsed = JSON.parse(out.trim());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.emptyParse, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('official mode changes relay to Swarm without writing native colors or presets', () => {
  const code = fs.readFileSync(path.join(ROOT_DIR, 'core/runtime/20-theme-sync.js'), 'utf8');
  const modes = [];
  const observed = [];
  const attrs = new Map([['data-ag-preset', 'legacy']]);
  const root = {
    style: { colorScheme: 'light' },
    classList: { contains: () => false },
    getAttribute: key => attrs.get(key),
    removeAttribute: key => attrs.delete(key),
    setAttribute(key, value) {
      assert.equal(key, 'data-ag-theme-mode');
      attrs.set(key, value);
    }
  };
  const classes = new Set();
  const body = { classList: { contains: name => classes.has(name) } };
  const window = {
    __agSyncHostThemeMode: mode => modes.push(mode),
    electronNative: { setTitleBarOverlay: () => assert.fail('native titlebar must be untouched') }
  };
  let onChange;
  vm.runInNewContext(code, {
    window, document: { documentElement: root, body }, IS_SWARM_PLUGIN_FRAME: false, PATCH_VERSION: 'test',
    MutationObserver: class {
      constructor(fn) { onChange = fn; }
      observe(node, options) {
        assert.deepEqual([...options.attributeFilter], ['class', 'style']);
        observed.push(node);
      }
    }
  });
  assert.deepEqual(observed, [root, body]);
  assert.equal(attrs.has('data-ag-preset'), false);
  classes.add('theme-dark');
  onChange();
  assert.equal(attrs.get('data-ag-theme-mode'), 'dark');
  assert.equal(root.style.colorScheme, 'light');
  classes.clear();
  onChange();
  root.style.colorScheme = 'dark';
  onChange();
  assert.deepEqual(modes, ['light', 'dark', 'light', 'dark']);
  assert.doesNotMatch(code, /setTitleBarOverlay|setAttribute\(['"]data-ag-preset/);
});

test('desktop status keeps a numeric zero dictionary count', () => {
  for (const file of ['core/installer/env.mjs', 'install.mjs']) {
    const source = fs.readFileSync(path.join(ROOT_DIR, file), 'utf8');
    assert.match(source, /dictCount: 0,/);
    assert.doesNotMatch(source, /__ag_i18n_dict|--preset/);
  }
});
