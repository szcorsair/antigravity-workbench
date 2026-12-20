import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { compareSemver } from './client-update.mjs';
import { normalizeGithubRepo } from './github-sync.mjs';
import { sha256File } from './manifest.mjs';

const modulePath = fileURLToPath(import.meta.url);
const bundleId = 'com.antigravity.workbench-control';
const defaultDir = path.join(os.homedir(), '.gemini', 'antigravity', 'workbench-updates');
const hosts = new Set(['api.github.com', 'github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com']);
// 发布下载限制：元数据和清单各 1 MiB，安装包 64 MiB，逐跳检查最多 5 次重定向。
const MB = 1024 * 1024;
const maxRedirects = 5;
const hex = /^[a-f0-9]{64}$/i;

function fail(reason, message) {
  throw Object.assign(new Error(message), { reason });
}

function failure(error) {
  return { ok: false, reason: error.reason ?? 'update_failed', error: error.message };
}

function checksum(name, hash) {
  if (typeof name !== 'string' || !name.trim() || name !== name.trim() || /[\/\\\x00-\x1f]|\.\./.test(name) ||
      typeof hash !== 'string' || !hex.test(hash)) fail('invalid_checksum_manifest', '校验清单格式错误');
  return hash.toLowerCase();
}

export function formatSha256Sums(entries) {
  const pairs = entries instanceof Map ? [...entries] : Object.entries(entries);
  return pairs.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([name, hash]) => `${checksum(name, hash)}  ${name}\n`).join('');
}

export function parseSha256Sums(text) {
  const entries = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = /^([a-fA-F0-9]{64})  (.+)$/.exec(line);
    if (!match || entries.has(match[2])) fail('invalid_checksum_manifest', '校验清单格式错误或文件名重复');
    entries.set(match[2], checksum(match[2], match[1]));
  }
  return entries;
}

function writeAtomic(file, text) {
  const tmp = file + '.' + randomUUID();
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function upsertSha256SumsFile(filePath, filename, sha256) {
  const entries = fs.existsSync(filePath) ? parseSha256Sums(fs.readFileSync(filePath, 'utf8')) : new Map();
  entries.set(filename, sha256);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  writeAtomic(filePath, formatSha256Sums(entries));
  return filePath;
}

export function isTrustedConsoleReleaseUrl(url) {
  if (!URL.canParse(url)) return false;
  const u = new URL(url);
  return u.protocol === 'https:' && !u.username && !u.password && hosts.has(u.host);
}

async function request(url, opts, headers = {}) {
  const signal = AbortSignal.timeout(60000);
  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (!isTrustedConsoleReleaseUrl(url)) fail('untrusted_url', '拒绝非 GitHub 发布地址');
    const { hostname, pathname } = new URL(url);
    const api = hostname === 'api.github.com';
    const requestHeaders = api ? {
      ...headers, 'User-Agent': 'antigravity-workbench-control', Accept: 'application/vnd.github+json'
    } : headers;
    const res = await (opts.fetchImpl ?? fetch)(url, { headers: requestHeaders, redirect: 'manual', signal });
    if (res.status === 304 || res.ok) return res;
    await res.body?.cancel();
    if (api && res.status === 404 && /^\/repos\/[^/]+\/[^/]+\/releases\/latest$/.test(pathname)) return res;
    const location = res.headers.get('location');
    if (![301, 302, 303, 307, 308].includes(res.status) || !location)
      fail('fetch_failed', `GitHub 请求失败 HTTP ${res.status}`);
    url = new URL(location, url).href;
  }
  fail('too_many_redirects', 'GitHub 重定向次数超限');
}

async function download(res, file) {
  const limit = file ? 64 * MB : MB;
  if (Number(res.headers.get('content-length')) > limit) {
    await res.body?.cancel();
    fail('download_too_large', '下载超出大小限制');
  }
  if (!res.body) fail('fetch_failed', '下载内容为空');
  const chunks = [];
  let size = 0;
  const fd = file ? fs.openSync(file, 'wx', 0o600) : undefined;
  try {
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > limit) fail('download_too_large', '下载超出大小限制');
      if (file) fs.writeFileSync(fd, chunk);
      else chunks.push(chunk);
    }
  } finally {
    if (file) fs.closeSync(fd);
  }
  if (!file) return Buffer.concat(chunks).toString('utf8');
}

export function detectConsolePlatformAsset(version, { platform = process.platform, arch = process.arch } = {}) {
  const key = platform + '-' + arch;
  if (key !== 'darwin-arm64' && key !== 'win32-x64') return { supported: false, reason: 'unsupported_platform' };
  const ext = platform === 'darwin' ? 'dmg' : 'exe';
  return { supported: true, assetName: `Antigravity-Workbench-${arch}-v${version}.${ext}` };
}

// 捕获系统命令输出，CLI 只返回一条 JSON。
function run(command, args) {
  return execFileSync(command, args, { stdio: 'pipe' });
}

function macInfo(app) {
  return JSON.parse(run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path.join(app, 'Contents/Info.plist')]));
}

export function checkAppReplaceability(appPath, { platform = process.platform } = {}) {
  const reject = (reason, hint) => ({ canAutoReplace: false, reason, hint });
  if (!appPath) return reject('invalid_app_path', '请提供控制台路径');
  const target = path.resolve(appPath);
  try {
    if (platform === 'darwin' && (target.startsWith('/Volumes/') ||
        (fs.existsSync(target) && fs.realpathSync(target).startsWith('/Volumes/'))))
      return reject('mounted_volume', '请先将控制台拖入应用程序目录');
    const stat = fs.lstatSync(target);
    if (platform === 'darwin') {
      if (!target.endsWith('.app') || !stat.isDirectory() || macInfo(target).CFBundleIdentifier !== bundleId)
        return reject('invalid_app_path', '请选择 Antigravity 控制台.app');
    } else if (platform !== 'win32' || !/\.exe$/i.test(target) || !stat.isFile()) {
      return reject('invalid_app_path', '请选择控制台 exe 文件');
    }
    fs.accessSync(path.dirname(target), fs.constants.W_OK);
    fs.accessSync(target, fs.constants.W_OK);
    // Windows 的 access 不检查目录 ACL，实际验证当前用户能创建和删除文件。
    const probe = path.join(path.dirname(target), '.console-probe-' + randomUUID());
    fs.writeFileSync(probe, '', { flag: 'wx' });
    fs.unlinkSync(probe);
    return { canAutoReplace: true };
  } catch (error) {
    return reject(error.code === 'ENOENT' ? 'app_not_found' : 'app_not_writable', error.message);
  }
}

function context(opts) {
  const { currentVersion, platform = process.platform, arch = process.arch } = opts;
  if (compareSemver(currentVersion, currentVersion) === null) fail('invalid_version', '请提供有效的控制台版本');
  if (!detectConsolePlatformAsset(currentVersion, { platform, arch }).supported)
    fail('unsupported_platform', '当前平台不支持自动更新');
  const dir = path.resolve(opts.updatesDir ?? defaultDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return { dir, platform, arch, currentVersion, repo: normalizeGithubRepo(opts.repo) };
}

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));

async function latest(ctx, opts) {
  const { dir, repo, currentVersion } = ctx;
  const stateFile = path.join(dir, 'state.json');
  let state;
  try {
    state = readJson(stateFile);
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  const cached = state?.repo === repo && state.etag && state.cachedRelease;
  const headers = cached ? { 'If-None-Match': state.etag } : {};
  const res = await request(`https://api.github.com/repos/${repo}/releases/latest`, opts, headers);
  const checkedAt = new Date().toISOString();
  if (res.status === 404) {
    return {
      ok: true, status: 'no_release', repo, checkedAt, currentVersion,
      latestVersion: null, updateAvailable: false, readyToApply: false
    };
  }
  const release = res.status === 304 ? cached : JSON.parse(await download(res));
  const latestVersion = release?.tag_name?.replace(/^[vV]/, '');
  const diff = compareSemver(latestVersion, currentVersion);
  if (diff === null) fail('invalid_version', '发布版本无效');
  const etag = res.status === 304 ? state.etag : res.headers.get('etag');
  writeAtomic(stateFile, JSON.stringify({ repo, etag, cachedRelease: release, checkedAt }));
  const result = {
    ok: true, repo, checkedAt, currentVersion, latestVersion, updateAvailable: diff > 0,
    readyToApply: false, status: diff > 0 ? 'update_available' : 'up_to_date'
  };
  if (opts.appPath) {
    const { canAutoReplace, hint } = checkAppReplaceability(opts.appPath, ctx);
    result.canAutoReplace = canAutoReplace;
    if (hint) result.replaceBlockedReason = hint;
  }
  if (diff <= 0) return result;
  const { assetName } = detectConsolePlatformAsset(latestVersion, ctx);
  const find = name => release.assets?.find(a => a.name === name)?.browser_download_url;
  const checksumUrl = find(`SHA256SUMS-v${latestVersion}.txt`) ?? find('SHA256SUMS.txt');
  if (!checksumUrl) fail('missing_checksum_manifest', '发布缺少 SHA256SUMS 校验清单');
  const downloadUrl = find(assetName);
  if (!downloadUrl) fail('missing_asset', `发布缺少 ${assetName}`);
  if (![checksumUrl, downloadUrl].every(isTrustedConsoleReleaseUrl)) fail('untrusted_url', '发布地址不受信任');
  const metadata = path.join(dir, 'staged.json');
  if (fs.existsSync(metadata)) {
    try {
      const staged = readJson(metadata);
      if (staged.version === latestVersion) {
        verifyStage(ctx, staged);
        Object.assign(result, { readyToApply: true, status: 'ready', stagedPath: staged.appPath });
      }
    } catch (error) {
      // 损坏的暂存不显示升级按钮，prepare 会重新下载；权限错误仍上报。
      if (error.code === 'EACCES' || error.code === 'EPERM') throw error;
    }
  }
  return { ...result, assetName, downloadUrl, checksumUrl };
}

export async function checkConsoleUpdate(opts = {}) {
  try {
    return await latest(context(opts), opts);
  } catch (error) {
    return failure(error);
  }
}

function verifyHash(file, expected) {
  if (sha256File(file) !== expected) fail('checksum_mismatch', '控制台 SHA-256 校验失败');
}

function verifyPayload(app, platform, version, expected) {
  let binary = app;
  if (platform === 'darwin') {
    if (!fs.lstatSync(app).isDirectory()) fail('invalid_bundle', '缺少控制台应用');
    const info = macInfo(app);
    if (info.CFBundleIdentifier !== bundleId || info.CFBundleShortVersionString !== version ||
        info.CFBundleExecutable !== 'AntigravityControl') fail('invalid_bundle', '控制台标识、版本或可执行文件不匹配');
    run('/usr/bin/codesign', ['--verify', '--deep', '--strict', app]);
    binary = path.join(app, 'Contents/MacOS/AntigravityControl');
  }
  if (!fs.lstatSync(binary).isFile()) fail('invalid_binary', '控制台程序必须是普通文件');
  if (platform === 'win32') {
    const b = fs.readFileSync(binary);
    const pe = b.length >= 64 ? b.readUInt32LE(60) : 0;
    if (pe < 64 || pe + 94 > b.length || b.readUInt16LE(0) !== 0x5a4d ||
        b.readUInt32LE(pe) !== 0x4550 || b.readUInt16LE(pe + 4) !== 0x8664 ||
        b.readUInt16LE(pe + 24) !== 0x20b || b.readUInt16LE(pe + 92) !== 2)
      fail('invalid_pe', '需要 Windows x64 PE32+ GUI 程序');
  }
  const hash = sha256File(binary);
  if (expected !== undefined && hash !== expected) fail('checksum_mismatch', '控制台程序校验失败');
  return hash;
}

function clearQuarantine(app) {
  // 文件可能没有此属性，清除失败不影响后续签名验证。
  spawnSync('/usr/bin/xattr', ['-dr', 'com.apple.quarantine', app], { stdio: 'ignore' });
}

function extractMac(file, dest, version, temp) {
  const mount = path.join(temp, 'mount');
  fs.mkdirSync(mount);
  run('/usr/bin/hdiutil', ['attach', '-nobrowse', '-readonly', '-mountpoint', mount, file]);
  try {
    const app = path.join(mount, path.basename(dest));
    verifyPayload(app, 'darwin', version);
    run('/usr/bin/ditto', [app, dest]);
    clearQuarantine(dest);
  } finally {
    run('/usr/bin/hdiutil', ['detach', '-force', mount]);
  }
}

function stagedPath({ dir, platform }, version) {
  const name = platform === 'darwin' ? 'Antigravity 控制台.app' : 'Antigravity 控制台.exe';
  return path.join(dir, 'staged', 'v' + version, name);
}

function verifyStage(ctx, staged) {
  const { version, sha256, appPath } = staged;
  if (!(compareSemver(version, ctx.currentVersion) > 0) || staged.repo !== ctx.repo ||
      staged.platform !== ctx.platform || appPath !== stagedPath(ctx, version) || !hex.test(sha256))
    fail('invalid_stage', '暂存版本、来源或路径不匹配');
  verifyPayload(appPath, ctx.platform, version, sha256);
}

export async function prepareConsoleUpdate(opts = {}) {
  try {
    const ctx = context(opts);
    const result = await latest(ctx, opts);
    if (!result.updateAvailable || result.readyToApply) return result;
    const { latestVersion: version, assetName, checksumUrl, downloadUrl } = result;
    const { dir, platform, repo } = ctx;
    const metadata = path.join(dir, 'staged.json');
    const appPath = stagedPath(ctx, version);
    const ready = { ...result, readyToApply: true, status: 'ready', stagedPath: appPath };
    const sums = parseSha256Sums(await download(await request(checksumUrl, opts)));
    const expected = sums.get(assetName);
    if (!expected) fail('missing_asset_checksum', `清单缺少 ${assetName}`);
    const temp = fs.mkdtempSync(path.join(dir, 'download-'));
    try {
      const file = path.join(temp, assetName);
      await download(await request(downloadUrl, opts), file);
      verifyHash(file, expected);
      const extracted = path.join(temp, path.basename(appPath));
      if (platform === 'darwin') extractMac(file, extracted, version, temp);
      else fs.copyFileSync(file, extracted);
      const sha256 = verifyPayload(extracted, platform, version, platform === 'win32' ? expected : undefined);
      const folder = path.dirname(appPath);
      const root = path.dirname(folder);
      fs.mkdirSync(folder, { recursive: true });
      fs.rmSync(appPath, { recursive: true, force: true });
      fs.renameSync(extracted, appPath);
      writeAtomic(metadata, JSON.stringify({ repo, platform, version, appPath, sha256 }));
      for (const old of fs.readdirSync(root)) {
        if (old !== path.basename(folder) && old.startsWith('v') && compareSemver(old, version) !== null)
          fs.rmSync(path.join(root, old), { recursive: true, force: true });
      }
      return ready;
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  } catch (error) {
    return failure(error);
  }
}

function requireWritable(appPath, ctx) {
  const result = checkAppReplaceability(appPath, ctx);
  if (!result.canAutoReplace) fail(result.reason, result.hint);
}

async function launchMac(app) {
  // open 启动成功后仍可能报告 Launch Services 拒绝打开应用。
  const child = spawn('/usr/bin/open', ['-n', app], { detached: true, stdio: 'ignore' });
  const [code] = await once(child, 'exit');
  if (code !== 0) fail('launch_failed', `open 启动控制台失败，退出码 ${code}`);
}

async function detached(command, args, windowsHide) {
  const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide });
  await once(child, 'spawn');
  child.unref();
}

export async function applyConsoleUpdate(opts = {}) {
  try {
    const ctx = context(opts);
    const { dir, currentVersion, repo } = ctx;
    const staged = readJson(path.join(dir, 'staged.json'));
    verifyStage(ctx, staged);
    requireWritable(opts.appPath, ctx);
    const appPath = path.resolve(opts.appPath);
    const parentPid = opts.parentPid ?? 0;
    if (!Number.isSafeInteger(parentPid) || parentPid < 0) fail('invalid_pid', '进程号无效');
    const jobPath = path.join(dir, `apply-job-${Date.now()}.json`);
    fs.writeFileSync(jobPath, JSON.stringify({ currentVersion, repo, appPath, parentPid, staged }), { flag: 'wx', mode: 0o600 });
    try {
      await (opts.spawnHelper ?? detached)(process.execPath, [modulePath, '--apply-job', jobPath], true);
    } catch (error) {
      fs.unlinkSync(jobPath);
      throw error;
    }
    return { ok: true, status: 'applying', currentVersion, targetVersion: staged.version, appPath };
  } catch (error) {
    return failure(error);
  }
}

// 等待旧控制台退出最多 15 秒；超时保留原程序。
async function waitForExit(pid) {
  const deadline = Date.now() + 15000;
  while (pid > 0) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === 'ESRCH') return;
      throw error;
    }
    if (Date.now() >= deadline) fail('parent_timeout', '等待旧控制台退出超时');
    await delay(150);
  }
}

function copyApp(src, dest, platform) {
  if (platform === 'darwin') run('/usr/bin/ditto', [src, dest]);
  else fs.copyFileSync(src, dest);
}

async function retryLocked(platform, operation) {
  // Windows 退出后文件锁可能延迟释放，每 250ms 重试，最多 30 次。
  for (let attempt = 1; ; attempt++) {
    try {
      return operation();
    } catch (error) {
      if (platform !== 'win32' || attempt >= 30 || !['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) throw error;
      await delay(250);
    }
  }
}

async function moveApp(src, dest, platform) {
  try {
    await retryLocked(platform, () => fs.renameSync(src, dest));
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    copyApp(src, dest, platform);
    await retryLocked(platform, () => fs.rmSync(src, { recursive: platform === 'darwin' }));
  }
}

export async function runApplyJob(jobFilePath, opts = {}) {
  if (!jobFilePath || !/^apply-job-\d+\.json$/.test(path.basename(jobFilePath)))
    return { ok: false, reason: 'invalid_job', error: '无效的更新任务文件名' };
  const dir = path.dirname(path.resolve(jobFilePath));
  const log = message => {
    try {
      fs.appendFileSync(path.join(dir, 'last-apply.log'), `${new Date().toISOString()} ${message}\n`);
    } catch (error) {
      // 日志所在磁盘写满时，仍要完成恢复与重启。
      console.error(error.message, message);
    }
  };
  const platform = opts.platform ?? process.platform;
  const mac = platform === 'darwin';
  const launch = opts.launch ?? (app => mac ? launchMac(app) : detached(app, [], false));
  let appPath, parentExited = false, relaunchAttempted = false;
  try {
    const job = readJson(jobFilePath);
    appPath = job.appPath;
    const { parentPid, staged } = job;
    const ctx = context({ ...opts, updatesDir: dir, currentVersion: job.currentVersion, repo: job.repo });
    if (parentPid != null && (!Number.isSafeInteger(parentPid) || parentPid < 0)) fail('invalid_pid', '进程号无效');
    log('等待进程退出：' + parentPid);
    await waitForExit(parentPid);
    parentExited = true;
    verifyStage(ctx, staged);
    requireWritable(appPath, ctx);
    const backup = path.join(dir, 'backup', path.basename(appPath) + '.prev');
    const temp = fs.mkdtempSync(path.join(path.dirname(appPath), '.console-'));
    const next = path.join(temp, mac ? 'next.app' : 'next.exe');
    const old = path.join(temp, mac ? 'old.app' : 'old.exe');
    let keepTemp = false, backupReady = false;
    try {
      copyApp(staged.appPath, next, platform);
      if (mac) clearQuarantine(next);
      verifyPayload(next, platform, staged.version, staged.sha256);
      // 两次重命名都在安装目录所在卷内，跨卷备份不参与正常替换。
      await moveApp(appPath, old, platform);
      try {
        await moveApp(next, appPath, platform);
        verifyPayload(appPath, platform, staged.version, staged.sha256);
        try {
          fs.mkdirSync(path.dirname(backup), { recursive: true });
          fs.rmSync(backup, { recursive: true, force: true });
          copyApp(old, backup, platform);
          backupReady = true;
          log('已备份至 ' + backup);
        } catch (error) {
          log('保留备份失败，仍可从本地副本回滚：' + error.message);
        }
        log('已替换并验证，启动 ' + appPath);
        relaunchAttempted = true;
        await launch(appPath);
      } catch (error) {
        try {
          await retryLocked(platform, () => fs.rmSync(appPath, { recursive: mac, force: true }));
          const source = !fs.existsSync(old) && backupReady ? backup : old;
          await moveApp(source, appPath, platform);
        } catch (restoreError) {
          keepTemp = true;
          fail('rollback_failed', '回滚失败，保留 ' + temp + '：' + restoreError.message + '；原错误：' + error.message);
        }
        log('回滚成功，重新启动旧版：' + error.message);
        relaunchAttempted = true;
        await launch(appPath);
        throw error;
      }
      log('更新成功');
      return { ok: true, status: 'applied' };
    } finally {
      if (!keepTemp) fs.rmSync(temp, { recursive: true, force: true });
    }
  } catch (error) {
    log('更新失败：' + error.message);
    if (parentExited && !relaunchAttempted && fs.existsSync(appPath)) {
      try {
        await launch(appPath);
        log('已重新启动原控制台');
      } catch (launchError) {
        log('重新启动失败：' + launchError.message);
      }
    }
    return failure(error);
  } finally {
    fs.rmSync(jobFilePath, { force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === modulePath && process.argv[2] === '--apply-job') {
  const result = await runApplyJob(process.argv[3]);
  process.exitCode = result.ok ? 0 : 1;
}
