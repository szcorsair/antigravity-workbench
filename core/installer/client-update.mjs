import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import {
  readHostVersionAndProcesses, hasRecentActiveConversationWal,
  stopForCdpRelaunch, relaunchAntigravityWithCdp, ensureCdpLaunchers
} from './cdp-launch.mjs';

export const OFFICIAL_DOWNLOAD_PAGE_URL = 'https://antigravity.google/download';
export const OFFICIAL_HUB_URL_PREFIX = 'https://storage.googleapis.com/antigravity-public/antigravity-hub/';
export const GOOGLE_MAC_TEAM_ID = 'EQHXZ8M8AV';
export const GOOGLE_MAC_BUNDLE_ID = 'com.google.antigravity';

const installers = {
  'darwin-arm64': 'darwin-arm/Antigravity.dmg',
  'darwin-x64': 'darwin-x64/Antigravity.dmg',
  'win32-x64': 'windows-x64/Antigravity-x64.exe',
  'win32-arm64': 'windows-arm/Antigravity-arm64.exe'
};

function semver(value) {
  if (typeof value !== 'string') return null;
  const m = value.trim().match(/^[vV]?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?(?:-([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*))?(?:\+[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?$/);
  if (!m) return null;
  const [, major, minor, patch, revision = '0', prerelease] = m;
  const pre = prerelease?.split('.');
  if (pre?.some(id => /^0\d+$/.test(id))) return null;
  return { core: [major, minor, patch, revision], pre };
}

function compareIdentifier(a, b) {
  if (a === b) return 0;
  const numeric = /^\d+$/;
  if (numeric.test(a) !== numeric.test(b)) return numeric.test(a) ? -1 : 1;
  if (numeric.test(a) && a.length !== b.length) return a.length < b.length ? -1 : 1;
  return a < b ? -1 : 1;
}

export function compareSemver(a, b) {
  const x = semver(a), y = semver(b);
  if (!x || !y) return null;
  for (let i = 0; i < x.core.length; i++) {
    const diff = compareIdentifier(x.core[i], y.core[i]);
    if (diff) return diff;
  }
  if (!x.pre || !y.pre) return Number(!x.pre) - Number(!y.pre);
  for (let i = 0; i < Math.min(x.pre.length, y.pre.length); i++) {
    const diff = compareIdentifier(x.pre[i], y.pre[i]);
    if (diff) return diff;
  }
  return Math.sign(x.pre.length - y.pre.length);
}

// 直接匹配原始路径，避免 URL 规范化消除 ../ 或编码后的穿越片段。
function installerInfo(url) {
  if (typeof url !== 'string' || !url.startsWith(OFFICIAL_HUB_URL_PREFIX)) return null;
  const m = url.slice(OFFICIAL_HUB_URL_PREFIX.length).match(/^(\d+\.\d+\.\d+)-(\d+)\/(.+)$/);
  if (!m || !semver(m[1])) return null;
  const key = Object.keys(installers).find(k => installers[k] === m[3]);
  return key ? { version: m[1], buildId: m[2], key } : null;
}

export function isTrustedOfficialInstallerUrl(url) {
  return installerInfo(url) !== null;
}

export function parseOfficialDownloadHtml(html) {
  let latest;
  for (const [url] of html.matchAll(/https:\/\/[^\s"'<>]+/g)) {
    if (!isTrustedOfficialInstallerUrl(url)) continue;
    const { version, buildId, key } = installerInfo(url);
    const diff = latest ? compareSemver(version, latest.latestVersion) : 1;
    if (diff > 0) latest = { latestVersion: version, buildId, downloads: {} };
    if (latest.latestVersion === version && latest.buildId === buildId) latest.downloads[key] = url;
  }
  if (!latest) throw new Error('官网未找到 Antigravity Hub 桌面版下载链接');
  return latest;
}

function translated() {
  const result = spawnSync('/usr/sbin/sysctl', ['-n', 'sysctl.proc_translated'], { encoding: 'utf8' });
  return result.status === 0 && result.stdout.trim() === '1';
}

export function detectTargetPlatformKey({
  platform = process.platform, arch = process.arch, env = process.env, isRosetta = false
} = {}) {
  if (platform === 'darwin') {
    if (arch === 'arm64' || (arch === 'x64' && isRosetta)) return 'darwin-arm64';
    return arch === 'x64' ? 'darwin-x64' : null;
  }
  if (platform === 'win32') {
    const arm = [arch, env.PROCESSOR_ARCHITECTURE, env.PROCESSOR_ARCHITEW6432].some(v => /^arm64$/i.test(v));
    return arm ? 'win32-arm64' : 'win32-x64';
  }
  return null;
}

function localPlatform() {
  return detectTargetPlatformKey({
    isRosetta: process.platform === 'darwin' && process.arch === 'x64' && translated()
  });
}

export function resolveMacTargetAppPath({ home = os.homedir(), runningProcesses, existsSync = fs.existsSync, accessSync = fs.accessSync }) {
  const paths = ['/Applications/Antigravity.app', path.posix.join(home, 'Applications/Antigravity.app')];
  const running = runningProcesses.find(p => p.channel !== 'insiders' && paths.includes(p.appPath));
  const existing = running?.appPath ?? paths.find(existsSync);
  if (existing) return existing;
  try {
    accessSync('/Applications', fs.constants.W_OK);
    return paths[0];
  } catch (error) {
    if (!['EACCES', 'EPERM', 'EROFS', 'ENOENT'].includes(error.code)) throw error;
    return paths[1];
  }
}

export async function checkOfficialClientUpdate({
  fetchImpl = fetch, platformKey = localPlatform(), currentVersion, timeoutMs = 20000
} = {}) {
  const meta = { sourceUrl: OFFICIAL_DOWNLOAD_PAGE_URL, checkedAt: new Date().toISOString() };
  let code = 'host_detection_failed';
  try {
    if (currentVersion === undefined) currentVersion = readHostVersionAndProcesses('stable').appVersion;
    code = 'unsupported_platform';
    if (!Object.hasOwn(installers, platformKey)) throw new Error('不支持当前平台');
    code = 'fetch_failed';
    const response = await fetchImpl(meta.sourceUrl, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error(`官网请求失败 HTTP ${response.status}`);
    const html = await response.text();
    code = 'download_link_missing';
    const { latestVersion, buildId, downloads } = parseOfficialDownloadHtml(html);
    const downloadUrl = downloads[platformKey];
    if (!downloadUrl) throw new Error(`官网缺少 ${platformKey} 的安装包`);
    code = 'invalid_version';
    const diff = currentVersion === null ? 1 : compareSemver(latestVersion, currentVersion);
    if (diff === null) throw new Error(`无法识别本机版本 ${currentVersion}`);
    return {
      ok: true, status: currentVersion === null ? 'not_installed' : diff > 0 ? 'update_available' : 'up_to_date',
      currentVersion, latestVersion, buildId, updateAvailable: diff > 0, isSameVersion: diff === 0,
      platformKey, downloadUrl, ...meta
    };
  } catch (error) {
    return { ok: false, code, error: error.message, currentVersion: currentVersion ?? null, ...meta };
  }
}

function emitProgress(msg) {
  process.stderr.write(msg + '\n');
}

function mb(bytes) {
  return (bytes / 1024 ** 2).toFixed(2);
}

async function download(url, file, fetchImpl, version, onProgress) {
  if (!isTrustedOfficialInstallerUrl(url)) throw new Error('安装包地址不受信任');
  const signal = AbortSignal.timeout(600000);
  let res = await fetchImpl(url, { redirect: 'manual', signal });
  // 逐跳验证，避免先访问白名单外的目标再拒绝响应。
  const seen = new Set([url]);
  while ([301, 302, 303, 307, 308].includes(res.status)) {
    const location = res.headers.get('location');
    await res.body?.cancel();
    if (!isTrustedOfficialInstallerUrl(location) || seen.has(location)) throw new Error('无效的安装包重定向');
    seen.add(location);
    res = await fetchImpl(location, { redirect: 'manual', signal });
  }
  if (!res.ok || !res.body) throw new Error(`安装包下载失败 HTTP ${res.status}`);
  if (res.url && !isTrustedOfficialInstallerUrl(res.url)) throw new Error('重定向地址不受信任');
  const expected = res.headers.get('content-length');
  const total = Number(expected);
  const size = total > 0 ? `（约 ${mb(total)} MB）` : '';
  onProgress(`[步骤 2/5] 正在下载官方安装包 v${version}${size}…`);
  const started = performance.now();
  let done = 0;
  let lastTime = started;
  let lastPct = 0;
  function report(final) {
    const now = performance.now();
    const pct = total > 0 ? Math.floor(done * 100 / total) : 0;
    // 写入完成并核对文件长度后才能报告 100%。
    if (!final && (pct >= 100 || (pct - lastPct < 5 && now - lastTime < 1000))) return;
    const speed = mb(done * 1000 / Math.max(1, now - started));
    const amount = total > 0 ? `${pct}% · ${mb(done)} / ${mb(total)} MB` : `已下载 ${mb(done)} MB`;
    onProgress(`[下载进度] ${amount} (${speed} MB/s)`);
    lastTime = now;
    lastPct = pct;
  }
  const progressStream = new Transform({
    transform(chunk, encoding, callback) {
      done += chunk.length;
      report(false);
      callback(null, chunk);
    }
  });
  const output = fs.createWriteStream(file, { flags: 'wx', mode: 0o600 });
  await pipeline(res.body, progressStream, output);
  if (!output.bytesWritten || (expected !== null && total !== output.bytesWritten)) {
    throw new Error('安装包为空或下载不完整');
  }
  report(true);
}

function run(command, args, input) {
  const result = spawnSync(command, args, { encoding: 'utf8', windowsHide: true, input });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} 退出码 ${result.status}: ${result.stderr}`);
  return args[0] === '-dv' ? result.stderr + result.stdout : result.stdout;
}

function installMac(file, prepare, { execute, disk, announceSignatureCheck }) {
  const plist = execute('/usr/bin/hdiutil', ['attach', '-nobrowse', '-readonly', '-plist', file]);
  let device = plist.match(/<string>(\/dev\/disk\d+)<\/string>/)?.[1];
  try {
    const entities = JSON.parse(execute('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], plist))['system-entities'];
    const mount = entities.find(entry => entry['mount-point'])?.['mount-point'];
    if (!mount) throw new Error('DMG 缺少挂载点');
    device ??= mount;
    const app = path.join(mount, 'Antigravity.app');
    announceSignatureCheck();
    const id = execute('/usr/bin/plutil', ['-extract', 'CFBundleIdentifier', 'raw', '-o', '-', path.join(app, 'Contents/Info.plist')]);
    if (id.trim() !== GOOGLE_MAC_BUNDLE_ID) throw new Error('Antigravity Bundle ID 不匹配');
    execute('/usr/bin/codesign', ['--verify', '--deep', '--strict', app]);
    const signature = execute('/usr/bin/codesign', ['-dv', '--verbose=4', app]);
    if (!signature.split(/\r?\n/).includes(`TeamIdentifier=${GOOGLE_MAC_TEAM_ID}`) ||
        !signature.split(/\r?\n/).some(line => line === 'Authority=Developer ID Application: Google LLC' ||
          line === `Authority=Developer ID Application: Google LLC (${GOOGLE_MAC_TEAM_ID})`)) {
      throw new Error('Google 开发者签名不匹配');
    }
    const { target, shutdown } = prepare();
    const parent = path.dirname(target);
    if (!disk.existsSync(parent)) disk.mkdirSync(parent, { recursive: true });
    disk.accessSync(parent, fs.constants.W_OK);
    shutdown();
    const ts = Date.now();
    const staging = path.join(parent, `.Antigravity.app.new-${ts}`);
    const backup = path.join(parent, `.Antigravity.app.bak-${ts}`);
    disk.mkdirSync(staging);
    try {
      execute('/usr/bin/ditto', [app, staging]);
      try {
        execute('/usr/bin/xattr', ['-dr', 'com.apple.quarantine', staging]);
      } catch (error) {
        if (!/No such xattr|No such attribute/i.test(error.message)) throw error;
      }
      const existing = disk.existsSync(target);
      if (existing) disk.renameSync(target, backup);
      try {
        disk.renameSync(staging, target);
      } catch (error) {
        if (existing) disk.renameSync(backup, target);
        throw error;
      }
      if (existing) {
        try { disk.rmSync(backup, { recursive: true, force: true }); } catch {}
      }
    } finally {
      disk.rmSync(staging, { recursive: true, force: true });
    }
    return target;
  } finally {
    if (device) {
      try { execute('/usr/bin/hdiutil', ['detach', '-force', device]); } catch {}
    }
  }
}

async function installWindows(file, prepare, { execute, wait, announceSignatureCheck }) {
  const script = `$ErrorActionPreference = 'Stop'
$s = Get-AuthenticodeSignature -LiteralPath '${file.replaceAll("'", "''")}'
if ($s.Status -ne 'Valid' -or $s.SignerCertificate.Subject -notmatch 'Google') { throw 'Invalid Google signature' }`;
  announceSignatureCheck();
  execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
  prepare().shutdown();
  execute(file, ['/S']);
  await wait(2500);
}

export async function updateOfficialClient({
  noRelaunch = false, checkOnly = false, reinstall = false, force = false, targetDir, detectEnvironment, inspectLiveWindow, fetchImpl = fetch,
  onProgress = emitProgress
} = {}, {
  platformKey = localPlatform(), readHost = readHostVersionAndProcesses, recentWals = hasRecentActiveConversationWal,
  stop = stopForCdpRelaunch, relaunch = relaunchAntigravityWithCdp, ensureLaunchers = ensureCdpLaunchers,
  execute = run, disk = fs, wait = delay
} = {}) {
  let code = 'host_detection_failed';
  try {
    onProgress('[步骤 1/5] 正在检查官网最新版本…');
    const currentVersion = readHost('stable').appVersion;
    const check = await checkOfficialClientUpdate({ fetchImpl, platformKey, currentVersion });
    if (!check.ok || checkOnly) return { exitCode: check.ok ? 0 : 1, payload: check };
    if (!check.updateAvailable && !reinstall && !force) {
      return { exitCode: 0, payload: { ...check, status: 'up_to_date', updated: false } };
    }

    function safeProcesses() {
      const { runningProcesses } = readHost('stable');
      if (runningProcesses.length && !force) {
        const activeWals = recentWals('stable', 15);
        if (activeWals.length) {
          const error = new Error('检测到 Antigravity 存在 15 秒内活跃对话，为避免中断当前轮次已暂停更新。等待本轮结束，或传入 --force 强制更新。');
          throw Object.assign(error, { activeWals, currentVersion, latestVersion: check.latestVersion });
        }
      }
      return runningProcesses;
    }

    const mac = platformKey.startsWith('darwin');
    const announceSignatureCheck = () => onProgress('[步骤 3/5] 正在校验 Google 官方数字签名…');
    function prepare() {
      const runningProcesses = safeProcesses();
      const target = mac && resolveMacTargetAppPath({ runningProcesses, existsSync: disk.existsSync, accessSync: disk.accessSync });
      function shutdown() {
        const action = mac ? '替换安装' : '静默安装';
        onProgress(`[步骤 4/5] 签名校验通过，正在关闭旧客户端并${action} v${check.latestVersion}…`);
        stop('stable', runningProcesses);
      }
      return { target, shutdown };
    }

    safeProcesses();
    code = 'download_failed';
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-client-'));
    let preferredAppPath;
    try {
      const file = path.join(tmp, path.basename(check.downloadUrl));
      await download(check.downloadUrl, file, fetchImpl, check.latestVersion, onProgress);
      code = 'install_failed';
      if (mac) preferredAppPath = installMac(file, prepare, { execute, disk, announceSignatureCheck });
      else await installWindows(file, prepare, { execute, wait, announceSignatureCheck });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    const deployed = targetDir && disk.existsSync(path.join(targetDir, 'core', 'daemon.mjs'));
    // NSIS 会重建快捷方式，跳过本次启动时也要修补下次启动的参数。
    if (!mac && deployed) {
      try {
        ensureLaunchers('stable');
      } catch (error) {
        onProgress(`修补官方客户端快捷方式失败：${error.message}`);
      }
    }
    let result;
    if (!noRelaunch && deployed) {
      onProgress('[步骤 5/5] 安装完成，正在以 CDP 模式重启客户端并接回增强…');
      try {
        result = await relaunch({ channel: 'stable', force: true, targetDir, detectEnvironment, inspectLiveWindow, preferredAppPath });
      } catch (error) {
        onProgress(`CDP 重启失败 ${error.message}`);
        result = { exitCode: 1, payload: { live: null } };
      }
    }
    code = 'host_detection_failed';
    const afterVersion = readHost('stable', preferredAppPath).appVersion;
    onProgress(`[完成] 官方客户端 v${afterVersion ?? check.latestVersion} 已就绪`);
    return { exitCode: 0, payload: {
      ok: true, status: 'updated', updated: true, previousVersion: currentVersion,
      latestVersion: check.latestVersion, afterVersion, buildId: check.buildId, platformKey,
      downloadUrl: check.downloadUrl, relaunchOk: result ? result.exitCode === 0 : null,
      live: result?.payload.live ?? null, checkedAt: check.checkedAt
    } };
  } catch (error) {
    if (error.activeWals) {
      const { activeWals, currentVersion, latestVersion } = error;
      return { exitCode: 2, payload: {
        ok: false, reason: 'active_conversation_detected', activeWals, currentVersion, latestVersion, hint: error.message
      } };
    }
    return { exitCode: 1, payload: { ok: false, code, error: error.message } };
  }
}
