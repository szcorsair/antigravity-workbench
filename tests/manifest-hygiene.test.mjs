/**
 * tests/manifest-hygiene.test.mjs — Core Manifest Integrity, Official UI & Repo Hygiene Tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { verifyCoreIntegrity, pruneOldBackups } from '../core/installer/manifest.mjs';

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

test('official appearance and language replace bundled themes and translation engine', () => {
  for (const file of ['i18n.json', 'runtime/60-i18n-engine.js', 'styles/10-light-codex.css', 'styles/20-dark-codex.css']) {
    assert.equal(fs.existsSync(path.join(ROOT_DIR, 'core', file)), false, file);
  }
});

test('Assembled runtime JS and CSS parts pass syntax validation and define telemetry selectors', () => {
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

  assert.ok(css.includes('#ag-topbar-capsules'));
  assert.ok(css.includes('.ag-fused-bar'));
  assert.ok(css.includes('.ag-ctx-ring'));
  assert.ok(css.includes('.ag-quota-ring'));
  assert.ok(css.includes('.ag-telemetry-card'));
  assert.ok(css.includes('.ag-turn-metrics'));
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

test('pruneOldBackups keeps only the most recent N backup directories', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-prune-backups-'));
  try {
    const names = [
      '2026-12-01T00-00-00-000Z',
      '2026-12-02T00-00-00-000Z',
      '2026-12-03T00-00-00-000Z',
      '2026-12-04T00-00-00-000Z',
      '2026-12-05T00-00-00-000Z',
      '2026-12-06T00-00-00-000Z',
      '2026-12-07T00-00-00-000Z'
    ];
    for (const n of names) {
      fs.mkdirSync(path.join(tmpDir, n), { recursive: true });
    }
    const removed = pruneOldBackups(tmpDir, 5);
    assert.deepEqual(removed, ['2026-12-01T00-00-00-000Z', '2026-12-02T00-00-00-000Z']);
    assert.deepEqual(fs.readdirSync(tmpDir).sort(), names.slice(2));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
