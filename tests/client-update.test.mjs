import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  OFFICIAL_DOWNLOAD_PAGE_URL as page, OFFICIAL_HUB_URL_PREFIX as prefix,
  compareSemver, parseOfficialDownloadHtml, isTrustedOfficialInstallerUrl,
  detectTargetPlatformKey, resolveMacTargetAppPath, checkOfficialClientUpdate, updateOfficialClient
} from '../core/installer/client-update.mjs';

const base = prefix + '2.42.0-6194469217894400/';
const downloads = {
  'darwin-arm64': base + 'darwin-arm/Antigravity.dmg',
  'darwin-x64': base + 'darwin-x64/Antigravity.dmg',
  'win32-x64': base + 'windows-x64/Antigravity-x64.exe',
  'win32-arm64': base + 'windows-arm/Antigravity-arm64.exe'
};
const html = Object.values(downloads).map(url => `<a href="${url}">Download</a>`).join('\n');
const other = `<a href="https://edgedl.me.gvt1.com/edgedl/antigravity/2.10.0/darwin-arm/Antigravity.dmg">IDE</a>
<a href="${prefix}9.0.0-999/linux-x64/Antigravity.tar.gz">Linux</a>`;

test('Hub only, greatest numeric version, no merging different builds or platforms', () => {
  const mixed = other + html.replaceAll('2.42.0', '2.9.99') + html + html.replaceAll('2.42.0', '2.41.10');
  assert.deepEqual(parseOfficialDownloadHtml(mixed), { latestVersion: '2.42.0', buildId: '6194469217894400', downloads });
  assert.throws(() => parseOfficialDownloadHtml(other), /Hub/);
  const partial = parseOfficialDownloadHtml(downloads['darwin-arm64'] + '\n' + html.replaceAll('6194469217894400', '123'));
  assert.deepEqual(Object.keys(partial.downloads), ['darwin-arm64']);
});

test('only exact HTTPS Hub installer paths are trusted', () => {
  for (const url of Object.values(downloads)) assert.equal(isTrustedOfficialInstallerUrl(url), true);
  const good = downloads['win32-x64'];
  for (const url of [null, good.replace('https:', 'http:'), good.replace('.com/', '.com.evil/'),
    good.replace('2.42.0', '2.42.0.0'), good.replace('2.42.0', 'v2.42.0'),
    good.replace('.com/', '.com@evil/'), good + '?x', good + '.zip', good.replace(base, base + '../'),
    good.replace(base, base + '%2e%2E/'), good.replace(base, base + '..%2F'), good.replace('windows-x64', 'linux-x64')]) {
    assert.equal(isTrustedOfficialInstallerUrl(url), false, url);
  }
});

test('semver uses numeric ordering without precision loss and rejects malformed versions', () => {
  for (const [a, b] of [['2.42.0', '2.41.10'], ['2.41.10', '2.41.9'], ['2.0.0', '2.0.0-rc.1'],
    ['1.0.0-beta.10', '1.0.0-beta.2'], ['1.0.9007199254740993', '1.0.9007199254740992']]) {
    assert.equal(compareSemver(a, b), 1);
    assert.equal(compareSemver(b, a), -1);
  }
  assert.equal(compareSemver('1.0.0+abc', '1.0.0'), 0);
  for (const bad of [null, 123, '', '2.3', '2.04.0', '2.0.0-01', '1.2.3x', '01.2.3',
    '1.2.3.04', '1.2.3.x', '1.2.3.4.5', '1.2.3.4-01', 'v 1.2.3', 'vv1.2.3']) {
    assert.equal(compareSemver(bad, '1.2.3'), null);
  }
});

test('Windows revision defaults to zero and compares numerically before prerelease', () => {
  assert.equal(compareSemver('2.42.0', '2.42.0.0'), 0);
  assert.equal(compareSemver(' v2.41.3 ', ' V2.41.3.0+build '), 0);
  for (const [a, b] of [
    ['2.42.0', '2.41.3.0'], ['2.42.0.1', '2.42.0'], ['2.42.0.10', '2.42.0.9'],
    ['2.42.0.1-rc.1', '2.42.0'], ['2.42.0', '2.42.0.0-rc.1'],
    ['2.42.0.1-rc.10', '2.42.0.1-rc.2']
  ]) {
    assert.equal(compareSemver(a, b), 1);
    assert.equal(compareSemver(b, a), -1);
  }
});

test('native CPU, Rosetta and Windows emulation', () => {
  for (const platform of ['darwin', 'win32']) {
    for (const arch of ['arm64', 'x64']) {
      assert.equal(detectTargetPlatformKey({ platform, arch, env: {} }), platform + '-' + arch);
    }
  }
  assert.equal(detectTargetPlatformKey({ platform: 'darwin', arch: 'x64', isRosetta: true }), 'darwin-arm64');
  for (const key of ['PROCESSOR_ARCHITECTURE', 'PROCESSOR_ARCHITEW6432']) {
    assert.equal(detectTargetPlatformKey({ platform: 'win32', arch: 'x64', env: { [key]: 'ARM64' } }), 'win32-arm64');
  }
  assert.equal(detectTargetPlatformKey({ platform: 'linux', arch: 'x64' }), null);
});

test('Mac prefers running trusted stable, then installed system, user and system default', () => {
  const system = '/Applications/Antigravity.app', user = '/Users/test' + system;
  const resolve = (paths, installed) => resolveMacTargetAppPath({
    home: '/Users/test', accessSync() {}, runningProcesses: paths.map(appPath => ({ appPath, channel: 'stable' })),
    existsSync: file => installed.includes(file)
  });
  assert.equal(resolve(['/tmp/Antigravity.app', user], [system, user]), user);
  assert.equal(resolve(['/Applications/Antigravity - Insiders.app'], [system, user]), system);
  assert.equal(resolve([], [user]), user);
  assert.equal(resolve([], []), system);
});

test('check returns stable metadata, same/newer local version and missing installation', async () => {
  for (const [currentVersion, status, available, same] of [
    ['2.41.10', 'update_available', true, false], ['2.42.0', 'up_to_date', false, true],
    ['2.41.3.0', 'update_available', true, false], ['2.42.0.0', 'up_to_date', false, true],
    ['2.42.0.1', 'up_to_date', false, false],
    ['2.43.0', 'up_to_date', false, false], [null, 'not_installed', true, false]
  ]) {
    const result = await checkOfficialClientUpdate({ currentVersion, platformKey: 'win32-arm64', fetchImpl: async (url, opts) => {
      assert.equal(url, page);
      assert.ok(opts.signal instanceof AbortSignal);
      return new Response(html);
    } });
    assert.deepEqual(result, { ok: true, status, currentVersion, latestVersion: '2.42.0', buildId: '6194469217894400',
      updateAvailable: available, isSameVersion: same, platformKey: 'win32-arm64', downloadUrl: downloads['win32-arm64'],
      sourceUrl: page, checkedAt: new Date(result.checkedAt).toISOString() });
  }
});

test('network, HTTP, missing platform and malformed version fail closed', async () => {
  for (const [fetchImpl, code] of [
    [async () => { throw new Error('offline'); }, 'fetch_failed'],
    [async () => new Response('', { status: 503 }), 'fetch_failed'],
    [async () => new Response(downloads['win32-arm64']), 'download_link_missing'],
    [async () => new Response(html), 'invalid_version']
  ]) {
    const r = await checkOfficialClientUpdate({ currentVersion: 'bad', platformKey: 'darwin-x64', fetchImpl });
    assert.equal(r.ok, false);
    assert.equal(r.code, code);
    assert.equal(r.sourceUrl, page);
    assert.ok(r.error);
  }
});

function fixture({ version = '2.41.10', active = false, body = () => new Response('mock'), overrides = {} } = {}) {
  const calls = [];
  const deps = {
    platformKey: 'win32-x64',
    readHost: channel => {
      assert.equal(channel, 'stable');
      return { appVersion: calls.includes('installed') ? '2.42.0' : version, runningProcesses: [{ pid: 123 }] };
    },
    recentWals: (channel, seconds) => {
      assert.deepEqual([channel, seconds], ['stable', 15]);
      calls.push('wal');
      return active ? ['active.db-wal'] : [];
    },
    stop: () => calls.push('stop'),
    execute: (command, args) => {
      if (command === 'powershell.exe') {
        assert.match(args.at(-1), /Get-AuthenticodeSignature.*\n.*Valid.*Google/);
        calls.push('signed');
      } else {
        assert.deepEqual(args, ['/S']);
        assert.equal(fs.readFileSync(command, 'utf8'), 'mock');
        calls.push('installed');
      }
    },
    wait: ms => calls.push(ms),
    ensureLaunchers: channel => calls.push(['launchers', channel]),
    disk: { existsSync: p => p.endsWith('daemon.mjs') },
    relaunch: async opts => {
      assert.equal(opts.channel, 'stable');
      assert.equal(opts.force, true);
      calls.push('relaunch');
      return { exitCode: 0, payload: { live: { reachable: true } } };
    },
    ...overrides
  };
  const fetchImpl = async url => {
    calls.push(url === page ? 'check' : 'download');
    if (url === page) return new Response(html);
    assert.equal(url, downloads[deps.platformKey]);
    return body();
  };
  const progress = [];
  return { calls, progress, update: options => updateOfficialClient({
    fetchImpl, onProgress: line => progress.push(line), ...options
  }, deps) };
}

test('check-only, failed check and up-to-date never download or stop processes', async () => {
  const { calls, progress, update } = fixture({ version: '2.42.0' });
  assert.equal((await update({ checkOnly: true, force: true })).exitCode, 0);
  assert.equal((await update()).payload.updated, false);
  assert.equal((await update({ fetchImpl: async () => { throw new Error('offline'); } })).exitCode, 1);
  assert.deepEqual(calls, ['check', 'check']);
  assert.deepEqual(progress, Array(3).fill('[步骤 1/5] 正在检查官网最新版本…'));
});

test('active conversation blocks update and reinstall before download', async () => {
  for (const reinstall of [false, true]) {
    const { calls, update } = fixture({ active: true, version: reinstall ? '2.42.0' : '2.41.10' });
    const r = await update({ reinstall });
    assert.equal(r.exitCode, 2);
    assert.equal(r.payload.reason, 'active_conversation_detected');
    assert.deepEqual(r.payload.activeWals, ['active.db-wal']);
    assert.match(r.payload.hint, /15 秒.*--force/);
    assert.deepEqual(calls, ['check', 'wal']);
  }
});

test('force skips WAL, verifies signature, waits for NSIS, relaunches and reads back version', async () => {
  const { calls, progress, update } = fixture({ active: true });
  const r = await update({ force: true, targetDir: 'mock' });
  assert.equal(r.exitCode, 0);
  assert.equal(r.payload.afterVersion, '2.42.0');
  assert.equal(r.payload.relaunchOk, true);
  assert.deepEqual(progress.map(line => line.split(']')[0] + ']'), [
    '[步骤 1/5]', '[步骤 2/5]', '[下载进度]', '[步骤 3/5]', '[步骤 4/5]', '[步骤 5/5]', '[完成]'
  ]);
  assert.equal(progress[1], '[步骤 2/5] 正在下载官方安装包 v2.42.0…');
  assert.match(progress[2], /^\[下载进度\] 已下载 [\d.]+ MB \([\d.]+ MB\/s\)$/);
  assert.match(progress[4], /静默安装/);
  assert.equal(progress.at(-1), '[完成] 官方客户端 v2.42.0 已就绪');
  assert.deepEqual(r.payload.live, { reachable: true });
  assert.deepEqual(calls, ['check', 'download', 'signed', 'stop', 'installed', 2500, ['launchers', 'stable'], 'relaunch']);
});

test('reject empty, truncated and untrusted final responses before executing installer', async () => {
  for (const body of [() => new Response(''), () => new Response('mock', { headers: { 'Content-Length': '7' } }),
    () => Object.defineProperty(new Response('mock'), 'url', { value: 'https://evil.example/a.exe' })]) {
    const { calls, progress, update } = fixture({ body });
    assert.equal((await update()).payload.code, 'download_failed');
    assert.equal(progress.some(line => line.includes('100%')), false);
    assert.deepEqual(calls, ['check', 'wal', 'download']);
  }
});

test('invalid Windows signature or new conversation during download blocks shutdown', async () => {
  let n = 0;
  for (const [overrides, code] of [[{ execute() { throw new Error('invalid signature'); } }, 1],
    [{ recentWals: () => ++n === 2 ? ['new'] : [] }, 2]]) {
    const { calls, update } = fixture({ overrides });
    assert.equal((await update()).exitCode, code);
    assert.ok(!calls.includes('stop'));
  }
});

test('Mac verifies before stop, restores backup on failed swap and always detaches', async () => {
  for (const failure of ['bundle', 'signature', 'rename', null]) {
    const moves = [];
    let detached = false, file;
    const disk = {
      accessSync() {}, mkdirSync() {}, existsSync: () => true,
      rmSync(target) {
        if (target.includes('.bak-')) throw new Error('backup busy');
      },
      renameSync(from, to) {
        moves.push([from, to]);
        if (failure === 'rename' && from.includes('.new-')) throw new Error('rename failed');
      }
    };
    const execute = (cmd, args) => {
      if (args[0] === 'attach') { file = args.at(-1); return '<plist/>'; }
      if (args[0] === 'detach') {
        detached = true;
        if (failure === 'rename') throw new Error('device busy');
      }
      if (args[0] === '-convert') return JSON.stringify({ 'system-entities': [{ 'mount-point': '/Volumes/Mock' }] });
      if (args[0] === '-extract') return failure === 'bundle' ? 'other' : 'com.google.antigravity';
      if (args[0] === '-dv') return failure === 'signature' ? 'wrong' :
        'TeamIdentifier=EQHXZ8M8AV\nAuthority=Developer ID Application: Google LLC (EQHXZ8M8AV)';
    };
    const { calls, progress, update } = fixture({ overrides: { platformKey: 'darwin-arm64', disk, execute } });
    const r = await update();
    assert.equal(r.exitCode, failure ? 1 : 0);
    assert.equal(detached, true);
    assert.equal(progress.some(line => line.includes('替换安装')), !['bundle', 'signature'].includes(failure));
    assert.equal(progress.some(line => line.startsWith('[步骤 5/5]')), false);
    assert.equal(fs.existsSync(path.dirname(file)), false);
    assert.equal(calls.includes('stop'), !['bundle', 'signature'].includes(failure));
    if (failure === 'rename') assert.equal(r.payload.error, 'rename failed');
    if (failure === 'rename') assert.deepEqual(moves[2], [...moves[0]].reverse());
    if (!failure) assert.equal(moves[1][1], moves[0][0]);
  }
});

test('CLI streams sized download to stderr and keeps stdout a single JSON on signature failure', () => {
  const mock = `
    import child from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    process.env.TEMP = (await import('node:os')).tmpdir();
    Object.defineProperty(process, 'platform', { value: 'win32' });
    child.spawnSync = (_, args) => args.at(-1).includes('Get-AuthenticodeSignature')
      ? { status: 1, stderr: 'mock signature failure' }
      : { status: 0, stdout: JSON.stringify({ appVersion: '2.41.10', procs: [] }) };
    syncBuiltinESMExports();
    globalThis.fetch = async url => url === ${JSON.stringify(page)}
      ? new Response(${JSON.stringify(html)})
      : new Response(new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(524288));
            controller.enqueue(new Uint8Array(524288));
            controller.close();
          }
        }), { headers: { 'Content-Length': '1048576' } });
  `;
  const r = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(mock),
    'install.mjs', 'update-client'], { encoding: 'utf8' });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(JSON.parse(r.stdout).code, 'install_failed', r.stdout);
  const lines = r.stderr.split(/\r?\n/).filter(line => line.startsWith('['));
  assert.match(lines[0], /^\[步骤 1\/5\]/);
  assert.equal(lines[1], '[步骤 2/5] 正在下载官方安装包 v2.42.0（约 1.00 MB）…');
  assert.match(lines[2], /^\[下载进度\] 50% · 0\.50 \/ 1\.00 MB \(\d+\.\d+ MB\/s\)$/);
  assert.match(lines[3], /^\[下载进度\] 100% · 1\.00 \/ 1\.00 MB \(\d+\.\d+ MB\/s\)$/);
  assert.match(lines[4], /^\[步骤 3\/5\]/);
  assert.equal(lines.length, 5);
});

test('CLI check-only emits one JSON document and forwards failure exit code', () => {
  const mock = `
    import child from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    Object.defineProperty(process, 'platform', { value: 'win32' });
    child.spawnSync = () => ({ status: 0, stdout: JSON.stringify({ appVersion: '2.41.10', procs: [] }) });
    syncBuiltinESMExports();
    globalThis.fetch = async () => { throw new Error("mock offline") };
  `;;
  const r = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(mock),
    'install.mjs', 'update-client', '--check-only'], { encoding: 'utf8' });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(JSON.parse(r.stdout).code, 'fetch_failed');
});

test('manual redirects never request untrusted locations and validate final response size', async () => {
  for (const trusted of [false, true]) {
    const { update, calls } = fixture();
    const urls = [];
    const destination = trusted ? downloads['win32-x64'].replace('6194469217894400', '222') : 'https://evil.example/';
    const result = await update({ fetchImpl: async url => {
      urls.push(url);
      if (url === page) return new Response(html);
      if (url === destination) return new Response('x', { headers: { 'Content-Length': '5' } });
      return Response.redirect(destination);
    } });
    assert.equal(result.payload.code, 'download_failed');
    assert.equal(urls.includes(destination), trusted);
    assert.ok(!calls.includes('stop'));
  }
});

test('Windows installer nonzero exit prevents relaunch even with force', async () => {
  const { calls, update } = fixture({ version: '2.42.0', overrides: {
    execute(command) {
      if (command !== 'powershell.exe') throw new Error('NSIS exit 1');
    }
  } });
  const r = await update({ force: true, targetDir: 'mock' });
  assert.equal(r.exitCode, 1);
  assert.match(r.payload.error, /NSIS/);
  assert.deepEqual(calls, ['check', 'download', 'stop']);
});

test('首次安装无法写入系统目录时使用用户 Applications', () => {
  const options = {
    home: '/Users/test', runningProcesses: [], existsSync: () => false,
    accessSync() { throw Object.assign(new Error('denied'), { code: 'EACCES' }); }
  };
  assert.equal(resolveMacTargetAppPath(options), '/Users/test/Applications/Antigravity.app');
  assert.equal(resolveMacTargetAppPath({ ...options, existsSync: () => true }), '/Applications/Antigravity.app');
});

test('Windows 首次安装使用 noRelaunch 时仍修补一次 stable 快捷方式', async () => {
  const { calls, update } = fixture({ version: null });
  const result = await update({ targetDir: '/test', noRelaunch: true });
  assert.equal(result.exitCode, 0);
  assert.equal(result.payload.relaunchOk, null);
  assert.deepEqual(calls, ['check', 'wal', 'download', 'signed', 'wal', 'stop', 'installed', 2500, ['launchers', 'stable']]);
});

test('Windows 快捷方式修补失败时记录原因并继续 CDP 启动', async () => {
  const { progress, update } = fixture({
    overrides: { ensureLaunchers() { throw new Error('shortcut denied'); } }
  });
  const result = await update({ targetDir: '/test' });
  assert.equal(result.exitCode, 0);
  assert.equal(result.payload.relaunchOk, true);
  assert.ok(progress.some(line => line.includes('快捷方式') && line.includes('shortcut denied')));
});

test('Windows 未部署守护时，安装后跳过快捷方式修补和重启', async () => {
  const { calls, update } = fixture({ overrides: { disk: { existsSync: () => false } } });
  assert.equal((await update({ targetDir: '/test' })).exitCode, 0);
  assert.deepEqual(calls.slice(calls.indexOf('installed')), ['installed', 2500]);
});
