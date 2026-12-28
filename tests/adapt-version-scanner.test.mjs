/**
 * tests/adapt-version-scanner.test.mjs — Tests for the read-only client baseline & diff scanner
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  compareSnapshots,
  extractAntigravityAppChangelog,
  extractRendererSignals,
  formatMarkdownReport,
  readAsarArchive,
  scanRepoDependencies
} from '../.agents/skills/adapt-antigravity-version/scripts/scan-client-diff.mjs';

function buildMinimalAsar(filesMap) {
  const headerFiles = {};
  const chunks = [];
  let offset = 0;

  for (const [relPath, content] of Object.entries(filesMap)) {
    const buf = Buffer.from(content, 'utf8');
    const parts = relPath.split('/');
    let cursor = headerFiles;
    for (let i = 0; i < parts.length - 1; i++) {
      cursor[parts[i]] ||= { files: {} };
      cursor = cursor[parts[i]].files;
    }
    cursor[parts[parts.length - 1]] = { size: buf.length, offset: String(offset) };
    chunks.push(buf);
    offset += buf.length;
  }

  const jsonBuf = Buffer.from(JSON.stringify({ files: headerFiles }), 'utf8');
  const head = Buffer.alloc(16);
  head.writeUInt32LE(4, 0);
  head.writeUInt32LE(jsonBuf.length + 8, 4);
  head.writeUInt32LE(jsonBuf.length + 4, 8);
  head.writeUInt32LE(jsonBuf.length, 12);
  return Buffer.concat([head, jsonBuf, ...chunks]);
}

test('readAsarArchive extracts app files, preload namespaces/methods, IPC channels and accelerators read-only', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-asar-test-'));
  const asarPath = path.join(tmpDir, 'app.asar');
  try {
    const asarBuf = buildMinimalAsar({
      'dist/preload.js': [
        'const electronNativeAPI = {',
        '  getZoomFactor: () => ipcRenderer.invoke("zoom:get"),',
        '  setLocale(loc) { return ipcRenderer.invoke("i18n:set-locale", loc); }',
        '};',
        'contextBridge.exposeInMainWorld("electronNative", electronNativeAPI);'
      ].join('\n'),
      'dist/ipcHandlers.js': 'ipcMain.handle("usage:get-summary", () => ({}));\nipcMain.on("zoom:reset", () => {});',
      'dist/hubZoom.js': 'const item = { accelerator: "CommandOrControl+=" };',
      'node_modules/foo/index.js': 'ipcMain.handle("ignored:channel", () => {});'
    });
    fs.writeFileSync(asarPath, asarBuf);

    const parsed = readAsarArchive(asarPath);
    assert.deepEqual(parsed.appFiles, ['dist/hubZoom.js', 'dist/ipcHandlers.js', 'dist/preload.js']);
    assert.deepEqual(parsed.preloadNamespaces, {
      electronNative: ['getZoomFactor', 'setLocale']
    });
    assert.deepEqual(parsed.ipcChannels, ['i18n:set-locale', 'usage:get-summary', 'zoom:get', 'zoom:reset']);
    assert.deepEqual(parsed.keybindingAccelerators, ['CommandOrControl+=']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('extractRendererSignals collects CSS vars, testIds (prop/ternary/prefix), data-* attrs, feature flags, models and UI strings', () => {
  const signals = extractRendererSignals({
    '/jetbox.css': ':root { --background: #fff; --shell-canvas: #fafafa; } [data-cascade-id] { color: red; } [data-testid="conversation-row-history"] {}',
    '/main.js': [
      'const a = { "data-testid": "project-category-tree", "data-project-group": "1" };',
      'const c = { dataTestId: "thinking-collapsible-trigger", testId: t = "conversation-group-header" };',
      'const d = { "data-testid": cond ? void 0 : "project-header-name", testId: `conversation-row-${variant}` };',
      'if (flags.enableProjectCategories && model === "gemini-4-neon-medium") {}',
      'const b = { label: "Project Categories", title: "Usage Analytics", description: "Already translated" };'
    ].join('\n')
  });

  assert.deepEqual(signals.cssVars, ['--background', '--shell-canvas']);
  assert.ok(signals.testIds.includes('project-category-tree'));
  assert.ok(signals.testIds.includes('conversation-row-history'));
  assert.ok(signals.testIds.includes('thinking-collapsible-trigger'));
  assert.ok(signals.testIds.includes('conversation-group-header'));
  assert.ok(signals.testIds.includes('project-header-name'));
  assert.deepEqual(signals.testIdPrefixes, ['conversation-row-']);
  assert.ok(signals.dataAttrs.includes('data-cascade-id'));
  assert.ok(signals.dataAttrs.includes('data-project-group'));
  assert.deepEqual(signals.featureFlags, ['enableProjectCategories']);
  assert.deepEqual(signals.modelIds, ['gemini-4-neon-medium']);
  assert.deepEqual(signals.uiStrings, ['Already translated', 'Project Categories', 'Usage Analytics']);
});

test('compareSnapshots reports P0 broken deps, P1 official overlap radar, P2 API additions and P3 uncovered strings', () => {
  const prev = {
    client: { version: '2.40.0', build: '2.40.0' },
    electron: {
      appFiles: ['dist/main.js', 'dist/preload.js'],
      preloadNamespaces: { electronNative: ['openPath'] },
      ipcChannels: ['app:relaunch'],
      keybindingAccelerators: []
    },
    renderer: {
      ok: true,
      assets: { '/main.js': { bytes: 100, sha256: 'aaa' } },
      signals: {
        cssVars: ['--background', '--legacy-bar'],
        testIds: ['send-button', 'old-sidebar-item'],
        dataAttrs: ['data-cascade-id'],
        featureFlags: ['enableLatencyTelemetry'],
        modelIds: ['gemini-4-hydrogen-low'],
        slashCommands: ['/compact'],
        uiStrings: ['Already translated']
      }
    },
    sqlite: {
      ok: true,
      sampleFile: 'a.db',
      tableNames: ['steps'],
      tables: { steps: { columns: ['idx:INTEGER', 'metadata:BLOB'], sql: 'CREATE TABLE steps(...)' } }
    }
  };

  const curr = {
    capturedAt: '2026-12-15T02:00:00.000Z',
    client: { version: '2.41.0', build: '2.41.0' },
    electron: {
      appFiles: ['dist/main.js', 'dist/preload.js', 'dist/projectCategories.js'],
      preloadNamespaces: { electronNative: ['openPath', 'getUsageStats'], i18nNative: ['setLanguage'] },
      ipcChannels: ['app:relaunch', 'usage:get-dashboard', 'i18n:set-locale'],
      keybindingAccelerators: ['CommandOrControl+=']
    },
    renderer: {
      ok: true,
      assets: { '/main.js': { bytes: 120, sha256: 'bbb' } },
      signals: {
        cssVars: ['--background', '--new-surface-token'],
        testIds: ['send-button', 'project-category-tree', 'usage-dashboard-panel'],
        dataAttrs: ['data-cascade-id', 'data-native-turn-id'],
        featureFlags: ['enableLatencyTelemetry', 'enableProjectCategories'],
        modelIds: ['gemini-4-neon-medium'],
        slashCommands: ['/compact'],
        uiStrings: ['Already translated', 'Project Categories', 'Usage Dashboard']
      }
    },
    sqlite: {
      ok: true,
      sampleFile: 'b.db',
      tableNames: ['steps', 'usage_rollup'],
      tables: {
        steps: { columns: ['idx:INTEGER', 'metadata:BLOB', 'cost_micros:INTEGER'], sql: 'CREATE TABLE steps(...)' },
        usage_rollup: { columns: ['day:TEXT'], sql: 'CREATE TABLE usage_rollup(...)' }
      }
    }
  };

  const repoDeps = {
    testIds: { 'send-button': ['core/styles/00-base.css'], 'old-sidebar-item': ['core/runtime/68-project-organizer.js'] },
    cssVars: { '--background': ['core/styles/00-base.css'], '--legacy-bar': ['core/styles/30-telemetry.css'] },
    windowApis: { electronNative: ['core/runtime/68-project-organizer.js'] },
    sqliteTables: { steps: ['core/daemon/sqlite-metrics.mjs'] },
    i18nKeys: new Set(['Already translated'])
  };

  const diff = compareSnapshots(prev, curr, repoDeps);
  assert.equal(diff.hasBaseline, true);
  assert.deepEqual(diff.broken.testIds, [{ key: 'old-sidebar-item', files: ['core/runtime/68-project-organizer.js'] }]);
  assert.deepEqual(diff.broken.cssVars, [{ key: '--legacy-bar', files: ['core/styles/30-telemetry.css'] }]);
  assert.deepEqual(diff.broken.windowApis, []);
  assert.deepEqual(diff.broken.sqliteTables, []);

  const hitIds = diff.featureRadar.map((h) => h.id);
  assert.ok(hitIds.includes('projectOrganizer'));
  assert.ok(hitIds.includes('usageAnalytics'));

  assert.deepEqual(diff.electronDiff.preloadMethodChanges.electronNative.added, ['getUsageStats']);
  assert.deepEqual(diff.rendererDiff.dataAttrs.added, ['data-native-turn-id']);
  assert.deepEqual(diff.sqliteDiff.tables.added, ['usage_rollup']);
  assert.deepEqual(diff.sqliteDiff.columnChanges.steps.added, ['cost_micros:INTEGER']);
  assert.deepEqual(diff.uncoveredUiStrings, ['Project Categories', 'Usage Dashboard']);

  const md = formatMarkdownReport(curr, diff, { ok: true, entries: ['### 2.41.0\n- Added native project categories'] });
  assert.ok(md.includes('P0 · 破坏性依赖断链检查'));
  assert.ok(md.includes('old-sidebar-item'));
  assert.ok(md.includes('P1 · 官方新功能重叠雷达'));
  assert.ok(md.includes('P2 · 官方底层接口 / 语义锚点变化'));
  assert.ok(md.includes('Project Categories'));

  for (const liveUiLanguage of ['zh-CN', 'en-US', null]) {
    const snapshot = {
      ...curr,
      renderer: {
        ...curr.renderer,
        liveUiLanguage,
        signals: { ...curr.renderer.signals, i18nCatalog: { enCount: 12, zhCnTranslatedCount: 12 } }
      }
    };
    const retired = compareSnapshots(prev, snapshot, scanRepoDependencies());
    assert.equal(retired.i18nRetired, true);
    assert.deepEqual(retired.uncoveredUiStrings, []);
    assert.ok(!retired.featureRadar.some(hit => ['theme', 'i18n'].includes(hit.id)));
    const report = formatMarkdownReport(snapshot, retired, null);
    assert.match(report, /自研汉化已退场/);
    assert.equal(report.includes('官方中文界面已激活'), liveUiLanguage === 'zh-CN');
    assert.doesNotMatch(report, /评估自研汉化退场|暂保留自研汉化|候选英文文案/);
  }
});

test('extractAntigravityAppChangelog slices only Antigravity App entries', () => {
  const sample = [
    '# Changelog',
    '## Antigravity App',
    '### 2.40.1',
    '- Bug fix A',
    '### 2.40.0',
    '- Split panes',
    '## Antigravity CLI',
    '### 1.0.0',
    '- CLI only'
  ].join('\n');
  const entries = extractAntigravityAppChangelog(sample, 4);
  assert.equal(entries.length, 2);
  assert.ok(entries[0].includes('2.40.1'));
  assert.ok(entries[1].includes('2.40.0'));
});

test('scanRepoDependencies tracks native sidebar tokens after palette retirement', () => {
  const deps = scanRepoDependencies();
  assert.equal(Object.prototype.hasOwnProperty.call(deps.cssVars, '--sidebar-border'), true);
  assert.equal(Object.prototype.hasOwnProperty.call(deps.testIds, 'home-splash-content'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(deps.testIds, 'project-branch-picker'), false);
});

test('extractRendererSignals handles v2.41.1 nested ternary testIds, kebab feature flags, and /i18n JSON catalogs', () => {
  const signals = extractRendererSignals({
    '/main.js': [
      'const p = { "data-testid": mode === "small" ? "overview-panel-host-overlay" : mode === "large" ? "overview-panel-host-gutter" : "overview-panel-host-sibling" };',
      'const flag = checkFlag("enable-i18n");'
    ].join('\n'),
    '/i18n/en.json': JSON.stringify({
      '1': { message: 'Refresh plan and quota' },
      '2': { message: 'Exit split' },
      '3': { message: 'Found $APPS$ on this computer.' }
    }),
    '/i18n/zh-CN.json': JSON.stringify({
      '1': { message: '刷新套餐与配额' },
      '2': { message: 'Exit split' },
      '3': { message: '在此电脑上发现了 $APPS$。' }
    })
  });

  assert.ok(signals.testIds.includes('overview-panel-host-overlay'));
  assert.ok(signals.testIds.includes('overview-panel-host-gutter'));
  assert.ok(signals.testIds.includes('overview-panel-host-sibling'));
  assert.equal(signals.testIds.includes('large'), false, 'Comparison literal "large" must not be extracted as testId');
  assert.ok(signals.featureFlags.includes('enable-i18n'));
  assert.deepEqual(signals.uiStrings, ['Exit split', 'Refresh plan and quota']);
  assert.deepEqual(signals.i18nCatalog, { enCount: 3, zhCnCount: 3, zhCnTranslatedCount: 2 });

  const md = formatMarkdownReport(
    {
      capturedAt: '2026-12-16T00:00:00.000Z',
      client: { version: '2.41.1', build: '2.41.1' },
      electron: { appFiles: [], ipcChannels: [], preloadNamespaces: {}, keybindingAccelerators: [] },
      renderer: { ok: true, assets: { '/main.js': {}, '/i18n/en.json': {} }, liveUiLanguage: 'en', signals },
      sqlite: { ok: false, reason: 'skip' }
    },
    {
      hasBaseline: false,
      fromVersion: null,
      toVersion: '2.41.1',
      broken: { testIds: [], cssVars: [], windowApis: [], sqliteTables: [] },
      featureRadar: [],
      electronDiff: {},
      rendererDiff: { comparedWithBaseline: false },
      sqliteDiff: { comparedWithBaseline: false },
      uncoveredUiStrings: []
    },
    null
  );
  assert.ok(md.includes('官方内置词库 en=3 / zh-CN 已译 2 (实机当前 lang=en)'));
  assert.ok(md.includes('官方中文界面状态'));
});
