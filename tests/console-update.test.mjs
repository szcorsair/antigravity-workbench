import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import childProcess, { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  formatSha256Sums, parseSha256Sums, upsertSha256SumsFile, isTrustedConsoleReleaseUrl,
  detectConsolePlatformAsset, checkAppReplaceability, checkConsoleUpdate, prepareConsoleUpdate,
  applyConsoleUpdate, runApplyJob
} from '../core/installer/console-update.mjs';

const win = { platform: 'win32', arch: 'x64' };
const mac = { platform: 'darwin', arch: 'arm64' };
const version = '2.0.0';
const exe = 'Antigravity-Workbench-x64-v2.0.0.exe';
const dmg = 'Antigravity-Workbench-arm64-v2.0.0.dmg';
const manifest = 'SHA256SUMS-v2.0.0.txt';
const hash = data => createHash('sha256').update(data).digest('hex');
const digest = hash('test');

function workspace(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'console-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function pe() {
  const bytes = Buffer.alloc(512);
  bytes.write('MZ');
  bytes.writeUInt32LE(128, 60);
  bytes.write('PE\0\0', 128);
  bytes.writeUInt16LE(0x8664, 132);
  bytes.writeUInt16LE(0x20b, 152);
  bytes.writeUInt16LE(2, 220);
  return bytes;
}

function fixture(t, platform = win, data = pe()) {
  const updatesDir = workspace(t);
  const name = platform === win ? exe : dmg;
  const assets = new Map([[name, data], [manifest, formatSha256Sums({ [name]: hash(data) })]]);
  const calls = [];
  const opts = {
    ...platform, updatesDir, currentVersion: '1.0.0',
    async fetchImpl(url, { headers, redirect }) {
      assert.equal(redirect, 'manual');
      calls.push({ url, headers });
      if (url.endsWith('/releases/latest')) {
        if (headers['If-None-Match'] === '"v2"') return new Response(null, { status: 304 });
        return Response.json({
          tag_name: 'v' + version,
          assets: [...assets.keys()].map(name => ({ name, browser_download_url: 'https://github.com/' + name }))
        }, { headers: { ETag: '"v2"' } });
      }
      const value = assets.get(path.basename(url));
      return value instanceof Response ? value : new Response(value);
    }
  };
  return { opts, calls, assets, updatesDir };
}

test('checksums round-trip, merge both platforms, replace and reject ambiguous names', t => {
  const file = path.join(workspace(t), manifest);
  upsertSha256SumsFile(file, exe, digest);
  upsertSha256SumsFile(file, dmg, digest.toUpperCase());
  upsertSha256SumsFile(file, exe, hash('new'));
  const text = fs.readFileSync(file, 'utf8');
  assert.equal(text, `${digest}  ${dmg}\n${hash('new')}  ${exe}\n`);
  assert.equal(formatSha256Sums(parseSha256Sums('\r\n' + text.replaceAll('\n', '\r\n'))), text);
  for (const bad of ['../x', 'x..y', 'x/y', 'x\\y', '', ' x', 'x\ny'])
    assert.throws(() => parseSha256Sums(digest + '  ' + bad));
  for (const line of [text + text, digest + ' file', 'z'.repeat(64) + '  file', digest.slice(1) + '  file'])
    assert.throws(() => parseSha256Sums(line));
  assert.throws(() => upsertSha256SumsFile(file, 'bad', 'broken'));
  assert.equal(fs.readFileSync(file, 'utf8'), text);
});

test('platform selection and GitHub host allowlist', () => {
  assert.equal(detectConsolePlatformAsset(version, win).assetName, exe);
  assert.equal(detectConsolePlatformAsset(version, mac).assetName, dmg);
  assert.deepEqual(detectConsolePlatformAsset(version, { platform: 'linux' }),
    { supported: false, reason: 'unsupported_platform' });
  for (const host of ['github.com', 'api.github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'])
    assert.ok(isTrustedConsoleReleaseUrl('https://' + host + '/asset'));
  for (const url of ['http://github.com', 'https://evil.github.com', 'https://github.com.evil.com',
    'https://user:password@github.com', 'https://github.com:444', 'invalid'])
    assert.equal(isTrustedConsoleReleaseUrl(url), false);
});

test('manual redirects stop before untrusted hop or sixth redirect', async t => {
  for (const evil of [true, false]) {
    const { opts } = fixture(t);
    let count = 0;
    opts.fetchImpl = async () => Response.redirect(++count === 2 && evil ? 'https://evil.com' : 'https://github.com');
    const result = await checkConsoleUpdate(opts);
    assert.equal(result.reason, evil ? 'untrusted_url' : 'too_many_redirects');
    assert.equal(count, evil ? 2 : 6);
  }
});

test('304 reuses release only within the same repository and compares local version again', async t => {
  const { opts, calls, updatesDir } = fixture(t);
  assert.equal((await checkConsoleUpdate(opts)).status, 'update_available');
  for (const currentVersion of [version, '3.0.0']) {
    const result = await prepareConsoleUpdate({ ...opts, currentVersion });
    assert.equal(result.status, 'up_to_date');
    assert.equal(result.readyToApply, false);
    assert.equal(result.updateAvailable, false);
  }
  assert.equal(calls.length, 3);
  assert.equal(calls[1].headers['If-None-Match'], '"v2"');
  await checkConsoleUpdate({ ...opts, repo: 'other/repo' });
  assert.equal(calls[3].headers['If-None-Match'], undefined);
  const state = JSON.parse(fs.readFileSync(path.join(updatesDir, 'state.json')));
  assert.equal(state.repo, 'other/repo');
  assert.equal(state.cachedRelease.tag_name, 'v' + version);
  assert.ok(Date.parse(state.checkedAt));
});

for (const [reason, change] of [
  ['missing_checksum_manifest', a => a.delete(manifest)],
  ['missing_asset_checksum', a => a.set(manifest, formatSha256Sums({ [dmg]: digest }))],
  ['checksum_mismatch', a => a.set(exe, 'corrupt')],
  ['download_too_large', a => a.set(manifest, Buffer.alloc(1024 ** 2 + 1))],
  ['download_too_large', a => a.set(exe, new Response('x', { headers: { 'Content-Length': 64 * 1024 ** 2 + 1 } }))],
  ['untrusted_url', a => a.set(exe, Response.redirect('https://example.org/evil'))]
]) {
  test('reject release and remove temporary downloads: ' + reason, async t => {
    const { opts, assets, updatesDir } = fixture(t);
    change(assets);
    const result = await prepareConsoleUpdate(opts);
    assert.equal(result.reason, reason, result.error);
    assert.equal(result.ok, false);
    assert.deepEqual(fs.readdirSync(updatesDir), ['state.json']);
  });
}

test('reject each invalid PE header field even with matching digest', async t => {
  for (const index of [0, 60, 128, 132, 152, 220]) {
    const data = pe();
    data[index] ^= 1;
    const { opts } = fixture(t, win, data);
    assert.equal((await prepareConsoleUpdate(opts)).reason, 'invalid_pe');
  }
});

test('reuse only verified staging, repair corruption and prune old versions', async t => {
  const { opts, calls, updatesDir, assets } = fixture(t);
  assets.set('SHA256SUMS.txt', assets.get(manifest));
  assets.delete(manifest);
  const old = path.join(updatesDir, 'staged/v1.0.0');
  fs.mkdirSync(old, { recursive: true });
  const ready = await prepareConsoleUpdate(opts);
  assert.equal(ready.status, 'ready', ready.error);
  assert.equal(fs.existsSync(old), false);
  assert.equal((await prepareConsoleUpdate(opts)).readyToApply, true);
  assert.equal(calls.length, 4);
  fs.appendFileSync(ready.stagedPath, 'bad');
  assert.equal((await applyConsoleUpdate(opts)).reason, 'checksum_mismatch');
  assert.equal((await prepareConsoleUpdate(opts)).status, 'ready');
  assert.equal(calls.length, 7);
  assert.deepEqual(fs.readFileSync(ready.stagedPath), pe());
  assert.equal((await applyConsoleUpdate({ ...opts, currentVersion: version })).reason, 'invalid_stage');
});

test('replaceability checks mounted volumes, target type and write access', t => {
  assert.equal(checkAppReplaceability('/Volumes/Test/Console.app', mac).reason, 'mounted_volume');
  const dir = workspace(t);
  const target = path.join(dir, 'Console.EXE');
  assert.equal(checkAppReplaceability(target, win).canAutoReplace, false);
  fs.writeFileSync(target, 'old');
  assert.ok(checkAppReplaceability(target, win).canAutoReplace);
  assert.deepEqual(fs.readdirSync(dir), ['Console.EXE']);
  assert.equal(checkAppReplaceability(dir, win).canAutoReplace, false);
  if (process.platform !== 'win32' && process.getuid() !== 0) {
    // 模拟 Windows access 误报可写，让真实的独占创建遇到只读目录。
    const access = fs.accessSync;
    t.mock.method(fs, 'accessSync', (file, mode) => {
      if (file !== dir) access(file, mode);
    });
    for (const file of [target, dir]) {
      fs.chmodSync(file, 0o555);
      try {
        const blocked = checkAppReplaceability(target, win);
        assert.equal(blocked.reason, 'app_not_writable');
        if (file === dir) assert.match(blocked.hint, /console-probe-/);
      } finally {
        fs.chmodSync(file, 0o755);
      }
    }
  }
});

async function makeJob(opts, appPath, parentPid) {
  let job;
  const result = await applyConsoleUpdate({
    ...opts, appPath, parentPid,
    spawnHelper(command, args) {
      assert.equal(command, process.execPath);
      assert.equal(args[1], '--apply-job');
      job = args[2];
    }
  });
  assert.equal(result.status, 'applying', result.error);
  return job;
}

for (const mode of ['success', 'launch failure', 'swap failure', 'tamper']) {
  test('Windows apply job: ' + mode, async t => {
    const { opts, updatesDir } = fixture(t);
    const ready = await prepareConsoleUpdate(opts);
    const app = path.join(updatesDir, 'test.exe');
    fs.writeFileSync(app, 'original');
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 200)']);
    const job = await makeJob(opts, app, child.pid);
    if (mode === 'tamper') fs.appendFileSync(ready.stagedPath, 'bad');
    if (mode === 'swap failure') {
      const rename = fs.renameSync;
      t.mock.method(fs, 'renameSync', (src, dest) => {
        if (dest === app && path.basename(src) === 'next.exe') throw new Error('swap failed');
        return rename(src, dest);
      });
    }
    const launched = [];
    const result = await runApplyJob(job, {
      ...win, launch(file) {
        assert.equal(child.exitCode, 0);
        launched.push(fs.readFileSync(file));
        if (mode === 'launch failure' && launched.length === 1) throw new Error('launch failed');
      }
    });
    assert.equal(fs.existsSync(job), false);
    assert.equal(result.ok, mode === 'success');
    const backup = path.join(updatesDir, 'backup/test.exe.prev');
    if (mode === 'success') assert.equal(fs.readFileSync(backup, 'utf8'), 'original');
    if (mode.endsWith('failure')) assert.match(fs.readFileSync(path.join(updatesDir, 'last-apply.log'), 'utf8'), /回滚成功/);
    const old = Buffer.from('original');
    assert.deepEqual(fs.readFileSync(app), mode === 'success' ? pe() : old);
    const expected = { success: [pe()], tamper: [old], 'launch failure': [pe(), old], 'swap failure': [old] };
    assert.deepEqual(launched, expected[mode]);
  });
}

test('CLI documents update-console and prints one JSON result on error', () => {
  assert.match(execFileSync(process.execPath, ['install.mjs', '--help'], { encoding: 'utf8' }), /update-console/);
  const result = spawnSync(process.execPath, ['install.mjs', 'update-console', '--apply', '--current-version', 'bad'],
    { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.equal(result.stderr, '');
  assert.equal(JSON.parse(result.stdout).reason, 'invalid_version');
});

if (process.platform === 'darwin') {
  test('signed macOS fixture: stage, verify, swap and retain backup', async t => {
    const dir = workspace(t);
    const root = path.join(dir, 'image');
    const app = path.join(root, 'Antigravity 控制台.app');
    const bin = path.join(app, 'Contents/MacOS/AntigravityControl');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.copyFileSync('/usr/bin/true', bin);
    fs.writeFileSync(path.join(app, 'Contents/Info.plist'), `<plist version="1.0"><dict>
      <key>CFBundleIdentifier</key><string>com.antigravity.workbench-control</string>
      <key>CFBundleExecutable</key><string>AntigravityControl</string>
      <key>CFBundlePackageType</key><string>APPL</string>
      <key>CFBundleShortVersionString</key><string>${version}</string>
    </dict></plist>`);
    execFileSync('/usr/bin/codesign', ['--force', '-s', '-', app], { stdio: 'pipe' });
    const image = path.join(dir, dmg);
    const hdiutil = '/usr/bin/hdiutil';
    const create = spawnSync(hdiutil, ['create', '-srcfolder', root, image], { encoding: 'utf8' });
    if (create.status !== 0) {
      if (!/设备未配置|Device not configured/i.test(create.stderr)) throw create.error ?? new Error(create.stderr);
      t.diagnostic('磁盘设备不可用，仅模拟 hdiutil 挂载与卸载，使用真实签名应用');
      fs.writeFileSync(image, 'simulated image');
      const execute = execFileSync;
      const mock = t.mock.method(childProcess, 'execFileSync', (command, args, options) => {
        if (command !== hdiutil) return execute(command, args, options);
        if (args[0] === 'attach') {
          assert.deepEqual(args.slice(1, 4), ['-nobrowse', '-readonly', '-mountpoint']);
          return execute('/usr/bin/ditto', [root, args[4]]);
        }
        assert.equal(args[0], 'detach');
      });
      syncBuiltinESMExports();
      t.after(() => {
        mock.mock.restore();
        syncBuiltinESMExports();
      });
    }
    const { opts, updatesDir } = fixture(t, mac, fs.readFileSync(image));
    const ready = await prepareConsoleUpdate(opts);
    assert.equal(ready.status, 'ready', ready.error);
    assert.ok(checkAppReplaceability(app, mac).canAutoReplace);
    fs.writeFileSync(path.join(app, 'old'), 'old');
    const job = await makeJob(opts, app);
    const launches = [];
    const result = await runApplyJob(job, { ...mac, launch: file => launches.push(file) });
    assert.ok(result.ok, result.error);
    assert.deepEqual(launches, [app]);
    assert.ok(fs.existsSync(path.join(updatesDir, 'backup', path.basename(app) + '.prev', 'old')));
    assert.equal(fs.existsSync(path.join(app, 'old')), false);
  });
}

test('corrupt release cache is replaced by a fresh unconditional request', async t => {
  const { opts, updatesDir, calls } = fixture(t);
  const state = path.join(updatesDir, 'state.json');
  fs.writeFileSync(state, '{"etag":');
  assert.equal((await checkConsoleUpdate(opts)).status, 'update_available');
  assert.equal(calls[0].headers['If-None-Match'], undefined);
  assert.equal(JSON.parse(fs.readFileSync(state)).etag, '"v2"');
});

test('check-only verifies staged binary and reports target permissions without downloading', async t => {
  const { opts, updatesDir, calls } = fixture(t);
  opts.appPath = path.join(updatesDir, 'console.exe');
  const blocked = await checkConsoleUpdate(opts);
  assert.equal(blocked.canAutoReplace, false);
  assert.ok(blocked.replaceBlockedReason);
  assert.equal(blocked.readyToApply, false);
  fs.writeFileSync(opts.appPath, 'installed');
  const ready = await prepareConsoleUpdate(opts);
  assert.equal(ready.canAutoReplace, true);
  const checked = await checkConsoleUpdate(opts);
  assert.equal(checked.status, 'ready');
  assert.equal(checked.readyToApply, true);
  assert.equal(checked.canAutoReplace, true);
  assert.equal(checked.replaceBlockedReason, undefined);
  fs.appendFileSync(ready.stagedPath, 'modified');
  assert.equal((await checkConsoleUpdate(opts)).readyToApply, false);
  assert.equal(calls.filter(c => !c.url.endsWith('/latest')).length, 2);
  const current = await prepareConsoleUpdate({ ...opts, currentVersion: version });
  assert.equal(current.canAutoReplace, true);
  assert.equal(current.readyToApply, false);
});

test('GitHub latest 404 means no release, asset 404 and API 403 remain failures', async t => {
  const { opts, assets } = fixture(t);
  const noRelease = {
    ...opts, fetchImpl(url, { headers }) {
      assert.equal(headers['User-Agent'], 'antigravity-workbench-control');
      assert.equal(headers.Accept, 'application/vnd.github+json');
      return new Response(null, { status: 404 });
    }
  };
  for (const check of [checkConsoleUpdate, prepareConsoleUpdate]) {
    const report = await check(noRelease);
    assert.ok(Date.parse(report.checkedAt));
    assert.deepEqual(report, {
      ok: true, status: 'no_release', repo: 'szcorsair/antigravity-workbench',
      currentVersion: opts.currentVersion, checkedAt: report.checkedAt,
      latestVersion: null, updateAvailable: false, readyToApply: false
    });
  }
  assets.set(exe, new Response(null, { status: 404 }));
  assert.equal((await prepareConsoleUpdate(opts)).reason, 'fetch_failed');
  opts.fetchImpl = () => new Response(null, { status: 403 });
  assert.equal((await checkConsoleUpdate(opts)).reason, 'fetch_failed');
});

test('Windows EXDEV copies old executable, retries locked removal and retains a separate backup', async t => {
  const { opts, updatesDir } = fixture(t);
  await prepareConsoleUpdate(opts);
  const install = workspace(t);
  const app = path.join(install, 'console.exe');
  fs.writeFileSync(app, 'old');
  const job = await makeJob(opts, app);
  const rename = fs.renameSync, remove = fs.rmSync;
  let attempts = 0;
  t.mock.method(fs, 'renameSync', (src, dest) => {
    if (src === app) {
      assert.equal(path.dirname(path.dirname(dest)), install);
      throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
    }
    return rename(src, dest);
  });
  t.mock.method(fs, 'rmSync', (file, options) => {
    if (file === app && ++attempts === 1) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    return remove(file, options);
  });
  const result = await runApplyJob(job, { ...win, launch: file => assert.deepEqual(fs.readFileSync(file), pe()) });
  assert.ok(result.ok, result.error);
  assert.equal(attempts, 2);
  assert.equal(fs.readFileSync(path.join(updatesDir, 'backup/console.exe.prev'), 'utf8'), 'old');
  assert.deepEqual(fs.readdirSync(install), ['console.exe']);
});

for (const failLaunch of [false, true]) {
  test('backup copy denied, new launch ' + (failLaunch ? 'fails and rolls back locally' : 'succeeds'), async t => {
    const { opts, updatesDir } = fixture(t);
    await prepareConsoleUpdate(opts);
    const app = path.join(workspace(t), 'console.exe');
    fs.writeFileSync(app, 'original');
    const job = await makeJob(opts, app);
    const copy = fs.copyFileSync;
    t.mock.method(fs, 'copyFileSync', (src, dest) => {
      if (dest.endsWith('.prev')) throw new Error('backup denied');
      return copy(src, dest);
    });
    const launches = [];
    const result = await runApplyJob(job, { ...win, launch(file) {
      launches.push(fs.readFileSync(file));
      if (failLaunch && launches.length === 1) throw new Error('launch failed');
    } });
    assert.equal(result.ok, !failLaunch);
    assert.match(fs.readFileSync(path.join(updatesDir, 'last-apply.log'), 'utf8'), /backup denied/);
    assert.deepEqual(launches, failLaunch ? [pe(), Buffer.from('original')] : [pe()]);
    assert.deepEqual(fs.readFileSync(app), launches.at(-1));
  });
}

test('corruption in local copy triggers fallback before moving installed executable', async t => {
  const { opts } = fixture(t);
  await prepareConsoleUpdate(opts);
  const app = path.join(workspace(t), 'console.exe');
  fs.writeFileSync(app, 'original');
  const job = await makeJob(opts, app);
  const copy = fs.copyFileSync;
  t.mock.method(fs, 'copyFileSync', (src, dest) => {
    copy(src, dest);
    if (dest.endsWith('next.exe')) fs.appendFileSync(dest, 'bad');
  });
  const rename = t.mock.method(fs, 'renameSync');
  const launches = [];
  const result = await runApplyJob(job, { ...win, launch: file => launches.push(fs.readFileSync(file, 'utf8')) });
  assert.equal(result.reason, 'checksum_mismatch');
  assert.equal(rename.mock.callCount(), 0);
  assert.deepEqual(launches, ['original']);
});
