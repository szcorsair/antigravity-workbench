/**
 * tests/manifest-hygiene.test.mjs — Core Manifest Integrity, i18n Dictionary & Repo Hygiene Tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { verifyCoreIntegrity } from '../core/installer/manifest.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

function walkAllFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === '.git' ||
      entry.name === '.upstreams' ||
      entry.name === 'agy-kit' ||
      entry.name === 'node_modules' ||
      entry.name === 'dist' ||
      entry.name === '.DS_Store'
    ) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkAllFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

test('core/manifest.json matches every file under core/ with zero drift', () => {
  const res = verifyCoreIntegrity(ROOT_DIR);
  assert.equal(res.ok, true, `Core manifest drift detected: ${JSON.stringify(res.modified)}`);
});

test('core/i18n.json is valid JSON with >= 5,129 entries and preserves model/effort English labels', () => {
  const dictPath = path.join(ROOT_DIR, 'core', 'i18n.json');
  const raw = fs.readFileSync(dictPath, 'utf8');
  const dict = JSON.parse(raw);
  const keys = Object.keys(dict);
  assert.ok(keys.length >= 5129, `Expected >= 5129 i18n entries, found ${keys.length}`);
  assert.equal(typeof dict.Settings, 'string');
  assert.equal(dict['Cancel active turn and send now'], '取消当前轮次并立即发送');
  assert.equal(dict['Manage your plan, model quota, and credits.'], '管理您的方案、模型配额和 AI 点数。');
  assert.equal(dict['Response Language'], '回复语言');
  for (const keepEn of [
    'Minimal',
    'Low',
    'Medium',
    'High',
    'Extra',
    'Extra High',
    'Alt',
    'Ctrl',
    'Esc',
    'Beta',
    'XHigh',
    'Max',
    'Orchestrator',
    'Orchestrator (Carbon)',
    'Orchestrator (Argon)'
  ]) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(dict, keepEn),
      false,
      `Model/effort label "${keepEn}" should stay untranslated`
    );
  }
});

test('Assembled runtime JS and CSS parts pass syntax validation and define unified Codex + telemetry selectors', () => {
  const stylesDir = path.join(ROOT_DIR, 'core', 'styles');
  const runtimeDir = path.join(ROOT_DIR, 'core', 'runtime');
  const css = fs
    .readdirSync(stylesDir)
    .filter((f) => f.endsWith('.css'))
    .sort()
    .map((f) => fs.readFileSync(path.join(stylesDir, f), 'utf8'))
    .join('\n');
  const js = fs
    .readdirSync(runtimeDir)
    .filter((f) => f.endsWith('.js'))
    .sort()
    .map((f) => fs.readFileSync(path.join(runtimeDir, f), 'utf8'))
    .join('\n');

  assert.ok(css.includes('#2B7FFF'));
  assert.ok(css.includes('#181818'));
  assert.ok(css.includes('#363636'));
  assert.ok(css.includes('#ag-topbar-capsules'));
  assert.ok(css.includes('.ag-fused-bar'));
  assert.ok(css.includes('.ag-ctx-ring'));
  assert.ok(css.includes('.ag-quota-ring'));
  assert.ok(css.includes('.ag-telemetry-card'));
  assert.ok(css.includes('.ag-turn-metrics'));
  // Antigravity 2.39.0 conflict guards: three-layer browser hole, red voice/recording buttons, disabled send button
  assert.ok(css.includes('data-has-three-layer-browser-hole="true"'));
  assert.ok(css.includes('[data-testid="voice-live-pill"]:not([class*="bg-red-"])'));
  assert.ok(css.includes('button[data-testid="send-button"]:not(:disabled):not([aria-disabled="true"])'));
  assert.ok(js.includes('codex-pure-white'));
  assert.ok(js.includes('codex-dark'));
  assert.ok(js.includes('cascade-system-message-toolbar'));
  assert.ok(js.includes('#ag-codex-theme') || js.includes("'ag-codex-theme'"));

  execFileSync(process.execPath, ['--input-type=commonjs', '--check'], {
    input: 'const __AG_BOOT_PAYLOAD__ = {};\n' + js,
    stdio: ['pipe', 'pipe', 'pipe']
  });
});

test('Repository contains zero legacy residue (dist/agy-context-panel, Antigravity-Token-Context, telemetryCacheMode, old HTML builders)', () => {
  assert.equal(
    fs.existsSync(path.join(ROOT_DIR, 'dist', 'agy-context-panel')),
    false,
    'Legacy dist/agy-context-panel directory must be deleted'
  );

  const forbiddenPatterns = [
    /chuanban/i,
    /anarcadia/i,
    /wax-?seal/i,
    /composerWaxSeal/,
    /vintage-deep/,
    /notion\.site/i,
    /drive\.google\.com/i,
    /zh-title-patch/i,
    /ag-custom-fonts/,
    /Antigravity-Token-Context/i,
    /\btelemetryCacheMode\b/,
    /\bbuildInlineTelemetryHtml\b/,
    /\bbuildMetricsTooltipHtml\b/
  ];

  const allFiles = walkAllFiles(ROOT_DIR);
  const violations = [];
  for (const full of allFiles) {
    const rel = path.relative(ROOT_DIR, full);
    if (
      rel === 'tests/manifest-hygiene.test.mjs' ||
      rel === 'tests/settings-ui.test.mjs' ||
      rel === 'tests/telemetry-toolbar-layout.test.mjs' ||
      rel.startsWith('assets/')
    ) {
      continue;
    }
    const text = fs.readFileSync(full, 'utf8');
    const scopedForbidden =
      rel === 'README.md'
        ? forbiddenPatterns.filter((p) => String(p) !== '/chuanban/i' && String(p) !== '/anarcadia/i')
        : forbiddenPatterns;
    for (const pat of scopedForbidden) {
      if (pat.test(text)) {
        violations.push({ file: rel, pattern: String(pat) });
      }
    }
  }
  assert.deepEqual(violations, []);

  const readme = fs.readFileSync(path.join(ROOT_DIR, 'README.md'), 'utf8');
  assert.ok(readme.includes('antigravity-codex-theme'));
  assert.ok(readme.includes('agy-context-dashboard'));
  assert.ok(readme.includes('antigravity-context-viewer'));
  assert.ok(readme.includes('antigravity2-cn'));
});
