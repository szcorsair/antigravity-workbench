/**
 * tests/github-sync.test.mjs — Controlled GitHub Sync, PAX/USTAR Extractor, Integrity & Category Preservation Tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { buildManifest } from '../core/installer/manifest.mjs';
import {
  normalizeGithubRepo,
  normalizeGithubBranch,
  extractTarGzToDir,
  readGithubSyncSummary,
  syncWorkspaceFromGithub
} from '../core/installer/github-sync.mjs';

// Minimal POSIX USTAR + PAX tar.gz builder for deterministic offline tests
function makeTarHeader(nameStr, size, { typeFlag = '0', mode = 0o644 } = {}) {
  const header = Buffer.alloc(512, 0);
  const nameBuf = Buffer.from(nameStr, 'utf8');
  nameBuf.subarray(0, 100).copy(header, 0);
  Buffer.from(mode.toString(8).padStart(7, '0') + '\0', 'ascii').copy(header, 100);
  Buffer.from('0000000\0', 'ascii').copy(header, 108);
  Buffer.from('0000000\0', 'ascii').copy(header, 116);
  Buffer.from(size.toString(8).padStart(11, '0') + '\0', 'ascii').copy(header, 124);
  Buffer.from('00000000000\0', 'ascii').copy(header, 136);
  header.fill(0x20, 148, 156); // checksum placeholder
  header[156] = typeFlag.charCodeAt(0);
  Buffer.from('ustar\0', 'ascii').copy(header, 257);
  Buffer.from('00', 'ascii').copy(header, 263);

  let sum = 0;
  for (let i = 0; i < 512; i++) sum += header[i];
  Buffer.from(sum.toString(8).padStart(6, '0') + '\0 ', 'ascii').copy(header, 148);
  return header;
}

function pad512(buf) {
  const rem = buf.length % 512;
  if (rem === 0) return buf;
  return Buffer.concat([buf, Buffer.alloc(512 - rem, 0)]);
}

function makePaxRecord(key, value) {
  const kv = `${key}=${value}\n`;
  let len = Buffer.byteLength(kv, 'utf8') + 2;
  while (true) {
    const line = `${len} ${kv}`;
    const byteLen = Buffer.byteLength(line, 'utf8');
    if (byteLen === len) return Buffer.from(line, 'utf8');
    len = byteLen;
  }
}

function buildTarGz(entries) {
  const chunks = [];
  for (const entry of entries) {
    const data = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content || '', 'utf8');
    const pathBytes = Buffer.byteLength(entry.path, 'utf8');
    const needsPax = pathBytes > 99 || /[^\x20-\x7e]/.test(entry.path);
    if (needsPax) {
      const paxBuf = makePaxRecord('path', entry.path);
      chunks.push(makeTarHeader('PaxHeaders.0/item', paxBuf.length, { typeFlag: 'x' }));
      chunks.push(pad512(paxBuf));
    }
    const headerName = needsPax ? 'pax-placeholder' : entry.path;
    chunks.push(makeTarHeader(headerName, data.length, { typeFlag: entry.typeFlag || '0', mode: entry.mode ?? 0o644 }));
    if (data.length > 0) chunks.push(pad512(data));
  }
  chunks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(chunks));
}

function createValidRepoTarGz(prefix, { version = '1.4.1', daemonBody = 'export const v = 1;\n', tamperManifest = false } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-gh-fixture-'));
  try {
    fs.mkdirSync(path.join(tmp, 'core', 'styles'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'user'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'antigravity-workbench-theme', version }) + '\n');
    fs.writeFileSync(path.join(tmp, 'install.mjs'), '// mock install.mjs ' + version + '\n');
    fs.writeFileSync(path.join(tmp, '一键安装.bat'), '@echo off\r\n');
    fs.writeFileSync(path.join(tmp, 'core', 'daemon.mjs'), daemonBody);
    fs.writeFileSync(path.join(tmp, 'core', 'styles', '00-base.css'), 'body { color: #111; }\n');
    fs.writeFileSync(
      path.join(tmp, 'user', 'config.json'),
      JSON.stringify({ enabled: true, preset: 'codex-pure-white', modules: { projectOrganizer: true } }, null, 2) + '\n'
    );
    fs.writeFileSync(path.join(tmp, 'user', 'custom.css'), '/* repo default */\n');

    buildManifest(tmp);
    if (tamperManifest) {
      fs.writeFileSync(path.join(tmp, 'core', 'daemon.mjs'), daemonBody + '// tampered!\n');
    }

    const entries = [];
    const walk = (dir, relBase = '') => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        const rel = relBase ? `${relBase}/${e.name}` : e.name;
        if (e.isDirectory()) walk(full, rel);
        else if (e.isFile()) entries.push({ path: `${prefix}/${rel}`, content: fs.readFileSync(full) });
      }
    };
    walk(tmp);
    return buildTarGz(entries);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('normalizeGithubRepo and normalizeGithubBranch validate and normalize safe specs', () => {
  assert.equal(normalizeGithubRepo('szcorsair/antigravity-workbench'), 'szcorsair/antigravity-workbench');
  assert.equal(normalizeGithubRepo('https://github.com/szcorsair/antigravity-workbench.git'), 'szcorsair/antigravity-workbench');
  assert.equal(normalizeGithubRepo('git@github.com:szcorsair/antigravity-workbench.git'), 'szcorsair/antigravity-workbench');
  assert.throws(() => normalizeGithubRepo('https://evil.example.com/a/b'), /Invalid GitHub repository/);
  assert.throws(() => normalizeGithubRepo('../escape/repo'), /Invalid GitHub repository/);

  assert.equal(normalizeGithubBranch('main'), 'main');
  assert.equal(normalizeGithubBranch('release/v1.4'), 'release/v1.4');
  assert.throws(() => normalizeGithubBranch('../bad'), /Invalid GitHub branch/);
  assert.throws(() => normalizeGithubBranch('a\\b'), /Invalid GitHub branch/);
});

test('extractTarGzToDir supports PAX UTF-8 Chinese/long paths and rejects traversal & symlinks', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-tar-test-'));
  try {
    const longPath = 'repo-abc/' + 'nested-segment/'.repeat(9) + 'deep-file.txt';
    const goodTar = buildTarGz([
      { path: 'repo-abc/一键安装.bat', content: '@echo off\r\n' },
      { path: longPath, content: 'deep-ok' },
      { path: 'repo-abc/ignored-link', typeFlag: '2', content: '' }
    ]);

    const outGood = path.join(tmp, 'good');
    const res = extractTarGzToDir(goodTar, outGood);
    assert.equal(res.extractedFiles, 2);
    assert.equal(fs.readFileSync(path.join(outGood, '一键安装.bat'), 'utf8'), '@echo off\r\n');
    assert.equal(fs.readFileSync(path.join(outGood, 'nested-segment/'.repeat(9) + 'deep-file.txt'), 'utf8'), 'deep-ok');
    assert.equal(fs.existsSync(path.join(outGood, 'ignored-link')), false, 'Symlinks must be ignored');

    const badTar = buildTarGz([{ path: 'repo-abc/../../evil.txt', content: 'boom' }]);
    assert.throws(() => extractTarGzToDir(badTar, path.join(tmp, 'bad')), /traversal|Unsafe/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('syncWorkspaceFromGithub supports cold-start, ETag 304, integrity rejection, hot-update, and preserves local projectOrganizer categories', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-gh-e2e-'));
  try {
    const wsDir = path.join(tmp, 'workbench-source');
    const targetDir = path.join(tmp, 'workbench-theme');

    // Pre-existing machine-local user/config.json with custom projectOrganizer categories & custom.css
    const localCategories = {
      viewMode: 'categories',
      categories: [{ id: 'cat-work', name: '公司项目', collapsed: false }],
      projectCategoryMap: { '/Users/other-pc/app-a': 'cat-work' },
      hibernatedProjects: ['/Users/other-pc/old-app']
    };
    fs.mkdirSync(path.join(targetDir, 'user'), { recursive: true });
    fs.writeFileSync(
      path.join(targetDir, 'user', 'config.json'),
      JSON.stringify({ enabled: true, preset: 'codex-dark', projectOrganizer: localCategories }, null, 2) + '\n'
    );
    fs.writeFileSync(path.join(targetDir, 'user', 'custom.css'), '/* machine local css */\n');

    const sha1 = '1111111111111111111111111111111111111111';
    const sha2 = '2222222222222222222222222222222222222222';
    const sha3 = '3333333333333333333333333333333333333333';
    const tar1 = createValidRepoTarGz(`antigravity-workbench-${sha1}`, { version: '1.4.1', daemonBody: 'export const v = 1;\n' });
    const tar2Bad = createValidRepoTarGz(`antigravity-workbench-${sha2}`, {
      version: '1.4.2',
      daemonBody: 'export const v = 2;\n',
      tamperManifest: true
    });
    const tar3 = createValidRepoTarGz(`antigravity-workbench-${sha3}`, { version: '1.4.3', daemonBody: 'export const v = 3;\n' });

    let phase = 1;
    const seenIfNoneMatch = [];
    const deployedCalls = [];

    const mockFetch = async (url, init = {}) => {
      const headers = init.headers || {};
      if (url.includes('/commits/')) {
        if (headers['If-None-Match']) seenIfNoneMatch.push(headers['If-None-Match']);
        if (phase === 1) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ etag: 'W/"etag-v1"' }),
            json: async () => ({ sha: sha1, commit: { message: 'Release v1.4.1\nbody', committer: { date: '2026-12-09T03:00:00Z' } } })
          };
        }
        if (phase === 2) {
          assert.equal(headers['If-None-Match'], 'W/"etag-v1"');
          return { ok: false, status: 304, headers: new Headers() };
        }
        if (phase === 3) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ etag: 'W/"etag-v2"' }),
            json: async () => ({ sha: sha2, commit: { message: 'Broken manifest push', committer: { date: '2026-12-09T03:05:00Z' } } })
          };
        }
        if (phase === 4) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({ etag: 'W/"etag-v3"' }),
            json: async () => ({ sha: sha3, commit: { message: 'Clean v1.4.3', committer: { date: '2026-12-09T03:10:00Z' } } })
          };
        }
        if (phase === 5) {
          return {
            ok: false,
            status: 403,
            headers: new Headers({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1800000000' })
          };
        }
      }
      if (url.endsWith(`/tar.gz/${sha1}`)) return { ok: true, status: 200, arrayBuffer: async () => tar1 };
      if (url.endsWith(`/tar.gz/${sha2}`)) return { ok: true, status: 200, arrayBuffer: async () => tar2Bad };
      if (url.endsWith(`/tar.gz/${sha3}`)) return { ok: true, status: 200, arrayBuffer: async () => tar3 };
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const mockDeploy = (ws, tg) => {
      deployedCalls.push({ ws, tg });
      // Mirror install.mjs install core sync without touching target user/
      fs.rmSync(path.join(tg, 'core'), { recursive: true, force: true });
      fs.cpSync(path.join(ws, 'core'), path.join(tg, 'core'), { recursive: true });
      fs.copyFileSync(path.join(ws, 'install.mjs'), path.join(tg, 'install.mjs'));
      return { ok: true, stdout: '[Install Complete]' };
    };

    // Phase 1: Cold-start pull from empty workspaceDir
    const r1 = await syncWorkspaceFromGithub({
      workspaceDir: wsDir,
      targetDir,
      fetchImpl: mockFetch,
      runInstallImpl: mockDeploy
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.status, 'updated');
    assert.equal(r1.shortSha, '1111111');
    assert.equal(r1.deployed, true);
    assert.equal(r1.userPreserved, true);
    assert.equal(fs.readFileSync(path.join(wsDir, 'core', 'daemon.mjs'), 'utf8'), 'export const v = 1;\n');
    assert.equal(fs.existsSync(path.join(wsDir, '一键安装.bat')), true);
    // Verify machine-local projectOrganizer categories & custom.css untouched
    const cfgAfter1 = JSON.parse(fs.readFileSync(path.join(targetDir, 'user', 'config.json'), 'utf8'));
    assert.deepEqual(cfgAfter1.projectOrganizer, localCategories);
    assert.equal(cfgAfter1.preset, 'codex-dark');
    assert.equal(fs.readFileSync(path.join(targetDir, 'user', 'custom.css'), 'utf8'), '/* machine local css */\n');

    // Phase 2: 5-minute poll returns 304 Not Modified -> zero downloads, zero deploys
    phase = 2;
    const r2 = await syncWorkspaceFromGithub({
      workspaceDir: wsDir,
      targetDir,
      fetchImpl: mockFetch,
      runInstallImpl: mockDeploy
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.status, 'up_to_date');
    assert.equal(r2.notModified, true);
    assert.equal(r2.updated, false);
    assert.equal(r2.deployed, false);
    assert.equal(deployedCalls.length, 1);
    assert.deepEqual(seenIfNoneMatch, ['W/"etag-v1"']);

    // Phase 3: Tampered / drifted manifest must be rejected & keep v1 intact
    phase = 3;
    const r3 = await syncWorkspaceFromGithub({
      workspaceDir: wsDir,
      targetDir,
      fetchImpl: mockFetch,
      runInstallImpl: mockDeploy
    });
    assert.equal(r3.ok, false);
    assert.equal(r3.code, 'manifest_integrity_failed');
    assert.equal(fs.readFileSync(path.join(wsDir, 'core', 'daemon.mjs'), 'utf8'), 'export const v = 1;\n');
    assert.equal(deployedCalls.length, 1);

    // Phase 4: Clean v3 update atomically updates core & preserves target user/config.json categories
    phase = 4;
    const r4 = await syncWorkspaceFromGithub({
      workspaceDir: wsDir,
      targetDir,
      fetchImpl: mockFetch,
      runInstallImpl: mockDeploy
    });
    assert.equal(r4.ok, true);
    assert.equal(r4.status, 'updated');
    assert.equal(r4.shortSha, '3333333');
    assert.equal(fs.readFileSync(path.join(wsDir, 'core', 'daemon.mjs'), 'utf8'), 'export const v = 3;\n');
    assert.equal(deployedCalls.length, 2);
    const cfgAfter4 = JSON.parse(fs.readFileSync(path.join(targetDir, 'user', 'config.json'), 'utf8'));
    assert.deepEqual(cfgAfter4.projectOrganizer, localCategories);

    // Phase 5: Rate-limit 403 records lastError without wiping syncedCommit
    phase = 5;
    const r5 = await syncWorkspaceFromGithub({
      workspaceDir: wsDir,
      targetDir,
      fetchImpl: mockFetch,
      runInstallImpl: mockDeploy
    });
    assert.equal(r5.ok, false);
    assert.equal(r5.code, 'github_rate_limited');
    const summary = readGithubSyncSummary(wsDir);
    assert.equal(summary.syncedShortSha, '3333333');
    assert.ok(summary.lastError.includes('限流'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('syncWorkspaceFromGithub refuses to overwrite local .git development checkouts by default', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-gh-gitguard-'));
  try {
    fs.mkdirSync(path.join(tmp, '.git'), { recursive: true });
    let fetchCalled = false;
    const res = await syncWorkspaceFromGithub({
      workspaceDir: tmp,
      fetchImpl: async () => {
        fetchCalled = true;
        throw new Error('fetch should not be called');
      }
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, 'git_workspace_protected');
    assert.equal(fetchCalled, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('bootstrap-sync.mjs passes syntax check and respects .git workspace guard standalone', () => {
  const bootstrapPath = path.resolve(import.meta.dirname, '..', 'core', 'installer', 'bootstrap-sync.mjs');
  execFileSync(process.execPath, ['--check', bootstrapPath], { stdio: 'pipe' });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-boot-gitguard-'));
  try {
    fs.mkdirSync(path.join(tmp, '.git'), { recursive: true });
    let exitCode = 0;
    let stdout = '';
    try {
      stdout = execFileSync(process.execPath, [bootstrapPath, '--workspace', tmp], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      exitCode = err.status;
      stdout = String(err.stdout || '');
    }
    assert.equal(exitCode, 3);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.code, 'git_workspace_protected');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
