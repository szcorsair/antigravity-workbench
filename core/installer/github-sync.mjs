/**
 * core/installer/github-sync.mjs — Controlled GitHub Core Sync & Hot-Deploy Engine
 *
 * Security & data boundaries:
 * - Only contacts https://api.github.com and https://codeload.github.com for a validated owner/repo + branch.
 * - Uses ETag conditional requests (If-None-Match) so 5-minute polling consumes zero API quota on 304.
 * - Extracts tar.gz purely in-process via node:zlib + PAX/USTAR parser with strict path-traversal & symlink rejection.
 * - Enforces core/manifest.json SHA-256 integrity verification before touching the local workspace.
 * - Protects local .git development checkouts by default (refuses overwrite unless explicitly allowed).
 * - Never overwrites existing user/ files (preserves projectOrganizer categories & local switches on each machine).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { verifyCoreIntegrity, compareWorkspaceWithTarget } from './manifest.mjs';
import { SERVICE_IDS } from './service.mjs';

export const DEFAULT_GITHUB_REPO = 'szcorsair/antigravity-workbench';
export const DEFAULT_GITHUB_BRANCH = 'main';
export const DEFAULT_AUTO_UPDATE_INTERVAL_SEC = 300;
export const SYNC_STATE_FILE = '.github-sync.json';

const REPO_NAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BRANCH_NAME_RE = /^[A-Za-z0-9._/-]+$/;
const MAX_TAR_BYTES = 64 * 1024 * 1024;
const USER_AGENT = 'antigravity-workbench-control';

export const SYNC_INCLUDE_ITEMS = Object.freeze([
  'core',
  'install.mjs',
  'package.json',
  'README.md',
  'LICENSE',
  'AGENTS.md',
  'install-mac.sh',
  'install-win.ps1',
  '一键安装.bat'
]);

export function normalizeGithubRepo(raw) {
  let s = String(raw || '').trim();
  if (!s) return DEFAULT_GITHUB_REPO;
  s = s.replace(/^https?:\/\/github\.com\//i, '');
  s = s.replace(/^git@github\.com:/i, '');
  s = s.replace(/\.git$/i, '');
  s = s.replace(/^\/+|\/+$/g, '');
  const parts = s.split('/').filter(Boolean);
  if (parts.length >= 2) {
    s = `${parts[0]}/${parts[1]}`;
  }
  if (!REPO_NAME_RE.test(s) || s.includes('..')) {
    throw new Error(`Invalid GitHub repository "${raw}". Expected "owner/repo".`);
  }
  return s;
}

export function normalizeGithubBranch(raw) {
  const s = String(raw || '').trim() || DEFAULT_GITHUB_BRANCH;
  if (
    !BRANCH_NAME_RE.test(s) ||
    s.startsWith('/') ||
    s.endsWith('/') ||
    s.includes('//') ||
    s.includes('..') ||
    s.includes('\\')
  ) {
    throw new Error(`Invalid GitHub branch "${raw}".`);
  }
  return s;
}

export function isGitCheckoutDir(dirPath) {
  if (!dirPath) return false;
  return fs.existsSync(path.join(dirPath, '.git'));
}

export function getSyncStatePath(workspaceDir) {
  return path.join(path.resolve(workspaceDir), SYNC_STATE_FILE);
}

export function readSyncState(workspaceDir) {
  const statePath = getSyncStatePath(workspaceDir);
  if (!fs.existsSync(statePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function writeSyncStateAtomic(workspaceDir, state) {
  const resolved = path.resolve(workspaceDir);
  fs.mkdirSync(resolved, { recursive: true });
  const statePath = path.join(resolved, SYNC_STATE_FILE);
  const tmpPath = path.join(resolved, `${SYNC_STATE_FILE}.tmp-${process.pid}-${Date.now()}`);
  fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2) + '\n', 'utf8');
  renameWithRetry(tmpPath, statePath);
}

export function readGithubSyncSummary(
  workspaceDir,
  { defaultRepo = DEFAULT_GITHUB_REPO, defaultBranch = DEFAULT_GITHUB_BRANCH } = {}
) {
  const resolved = path.resolve(workspaceDir);
  const state = readSyncState(resolved);
  const syncedCommit = typeof state?.commitSha === 'string' && state.commitSha ? state.commitSha : null;
  return {
    repo: typeof state?.repo === 'string' && state.repo ? state.repo : defaultRepo,
    branch: typeof state?.branch === 'string' && state.branch ? state.branch : defaultBranch,
    isGitRepo: isGitCheckoutDir(resolved),
    syncedCommit,
    syncedShortSha: syncedCommit ? syncedCommit.slice(0, 7) : null,
    syncedMessage: typeof state?.commitMessage === 'string' && state.commitMessage ? state.commitMessage : null,
    syncedAt: typeof state?.syncedAt === 'string' && state.syncedAt ? state.syncedAt : null,
    lastCheckedAt: typeof state?.lastCheckedAt === 'string' && state.lastCheckedAt ? state.lastCheckedAt : null,
    lastCheckStatus: typeof state?.lastCheckStatus === 'string' && state.lastCheckStatus ? state.lastCheckStatus : null,
    lastError: typeof state?.lastError === 'string' && state.lastError ? state.lastError : null
  };
}

// MARK: - Pure Node.js Safe PAX/USTAR .tar.gz Extractor

function readNullTerminatedUtf8(buf, start, end) {
  let zero = start;
  while (zero < end && buf[zero] !== 0) zero++;
  return buf.subarray(start, zero).toString('utf8');
}

function parseTarNumber(buf, start, end) {
  if (start >= end) return 0;
  // GNU base-256 binary size encoding
  if ((buf[start] & 0x80) !== 0) {
    let val = 0;
    for (let i = start + 1; i < end; i++) {
      val = val * 256 + buf[i];
    }
    return val;
  }
  const str = readNullTerminatedUtf8(buf, start, end).trim();
  if (!str) return 0;
  const parsed = parseInt(str, 8);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function parsePaxRecords(dataBuf) {
  const records = {};
  let offset = 0;
  while (offset < dataBuf.length) {
    const spaceIdx = dataBuf.indexOf(0x20, offset);
    if (spaceIdx === -1) break;
    const lenStr = dataBuf.subarray(offset, spaceIdx).toString('ascii');
    const recLen = parseInt(lenStr, 10);
    if (!Number.isFinite(recLen) || recLen <= 0 || offset + recLen > dataBuf.length) break;
    const body = dataBuf.subarray(spaceIdx + 1, offset + recLen);
    const trimmed = body.length > 0 && body[body.length - 1] === 0x0a ? body.subarray(0, body.length - 1) : body;
    const eqIdx = trimmed.indexOf(0x3d);
    if (eqIdx !== -1) {
      const key = trimmed.subarray(0, eqIdx).toString('utf8');
      const val = trimmed.subarray(eqIdx + 1).toString('utf8');
      records[key] = val;
    }
    offset += recLen;
  }
  return records;
}

export function sanitizeTarEntryPath(rawPath, { stripComponents = 1 } = {}) {
  if (typeof rawPath !== 'string' || rawPath.includes('\0') || rawPath.includes('\\')) {
    throw new Error(`Unsafe tar entry path: ${JSON.stringify(rawPath)}`);
  }
  const cleaned = rawPath.replace(/^\.\/+/, '');
  if (!cleaned || cleaned.startsWith('/') || /^[A-Za-z]:/.test(cleaned)) {
    throw new Error(`Unsafe absolute tar entry path: ${JSON.stringify(rawPath)}`);
  }
  const segments = cleaned.split('/').filter((seg) => seg.length > 0);
  for (const seg of segments) {
    if (seg === '..' || seg === '.') {
      throw new Error(`Tar path traversal rejected: ${JSON.stringify(rawPath)}`);
    }
  }
  if (segments.length <= stripComponents) return null;
  return segments.slice(stripComponents).join('/');
}

export function parseTarEntries(tarBuffer) {
  const entries = [];
  let offset = 0;
  let paxGlobal = {};
  let paxNext = null;
  let gnuLongName = null;

  while (offset + 512 <= tarBuffer.length) {
    const header = tarBuffer.subarray(offset, offset + 512);
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const rawName = readNullTerminatedUtf8(header, 0, 100);
    const mode = parseTarNumber(header, 100, 108);
    const headerSize = parseTarNumber(header, 124, 136);
    const typeFlag = header[156] === 0 ? '0' : String.fromCharCode(header[156]);
    const magic = readNullTerminatedUtf8(header, 257, 263);
    const prefix = magic.startsWith('ustar') ? readNullTerminatedUtf8(header, 345, 500) : '';

    let size = headerSize;
    if (paxNext?.size) {
      const paxSize = parseInt(paxNext.size, 10);
      if (Number.isFinite(paxSize) && paxSize >= 0) size = paxSize;
    }

    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tarBuffer.length) {
      throw new Error('Truncated tar archive entry');
    }
    const content = tarBuffer.subarray(dataStart, dataEnd);
    const blocks = Math.ceil(size / 512);
    offset = dataStart + blocks * 512;

    if (typeFlag === 'g') {
      paxGlobal = Object.assign({}, paxGlobal, parsePaxRecords(content));
      continue;
    }
    if (typeFlag === 'x' || typeFlag === 'X') {
      paxNext = parsePaxRecords(content);
      continue;
    }
    if (typeFlag === 'L') {
      gnuLongName = readNullTerminatedUtf8(content, 0, content.length);
      continue;
    }

    let fullPath = prefix ? `${prefix}/${rawName}` : rawName;
    if (gnuLongName) fullPath = gnuLongName;
    if (paxGlobal.path) fullPath = paxGlobal.path;
    if (paxNext?.path) fullPath = paxNext.path;

    paxNext = null;
    gnuLongName = null;

    entries.push({
      path: fullPath,
      typeFlag,
      mode,
      content
    });
  }
  return entries;
}

export function extractTarGzToDir(gzipBuffer, destDir, { stripComponents = 1 } = {}) {
  const tarBuf = zlib.gunzipSync(gzipBuffer, { maxOutputLength: MAX_TAR_BYTES });
  const entries = parseTarEntries(tarBuf);
  const resolvedDest = path.resolve(destDir);
  fs.mkdirSync(resolvedDest, { recursive: true });

  let extractedFiles = 0;
  for (const entry of entries) {
    // Only extract regular files; silently ignore directory records and reject/skip symlinks, hardlinks, devices.
    if (entry.typeFlag === '5') continue;
    if (entry.typeFlag !== '0' && entry.typeFlag !== '\0') continue;

    const rel = sanitizeTarEntryPath(entry.path, { stripComponents });
    if (!rel) continue;
    if (path.basename(rel) === '.DS_Store') continue;

    const outPath = path.resolve(resolvedDest, rel);
    if (!outPath.startsWith(resolvedDest + path.sep)) {
      throw new Error(`Tar entry escapes destination directory: ${rel}`);
    }
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, entry.content);
    if (process.platform !== 'win32' && (entry.mode & 0o111) !== 0) {
      fs.chmodSync(outPath, 0o755);
    }
    extractedFiles++;
  }
  return { extractedFiles };
}

// MARK: - Safe Atomic Workspace Sync & Deploy Helpers

function sleepSyncMs(ms) {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

function renameWithRetry(src, dest, maxAttempts = 6) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      fs.renameSync(src, dest);
      return;
    } catch (err) {
      const transient = err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES');
      if (!transient || attempt === maxAttempts) throw err;
      sleepSyncMs(80 * attempt);
    }
  }
}

function copyDirRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const item of fs.readdirSync(src)) {
    if (item === '.DS_Store') continue;
    const s = path.join(src, item);
    const d = path.join(dest, item);
    const st = fs.lstatSync(s);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      copyDirRecursive(s, d);
    } else if (st.isFile()) {
      fs.copyFileSync(s, d);
    }
  }
}

function writeFileAtomicCopy(srcFile, destFile) {
  fs.mkdirSync(path.dirname(destFile), { recursive: true });
  const tmpFile = `${destFile}.tmp-${process.pid}-${Date.now()}`;
  fs.copyFileSync(srcFile, tmpFile);
  if (process.platform !== 'win32') {
    const mode = fs.statSync(srcFile).mode;
    fs.chmodSync(tmpFile, mode);
  }
  try {
    renameWithRetry(tmpFile, destFile);
  } catch (err) {
    fs.rmSync(tmpFile, { force: true });
    throw err;
  }
}

function swapCoreDirectoryAtomic(stagedCoreDir, workspaceDir) {
  const destCore = path.join(workspaceDir, 'core');
  const tmpStage = path.join(workspaceDir, `.core.staging-${process.pid}-${Date.now()}`);
  const tmpOld = path.join(workspaceDir, `.core.old-${process.pid}-${Date.now()}`);

  copyDirRecursive(stagedCoreDir, tmpStage);
  let movedOld = false;
  try {
    if (fs.existsSync(destCore)) {
      renameWithRetry(destCore, tmpOld);
      movedOld = true;
    }
    renameWithRetry(tmpStage, destCore);
    if (movedOld) {
      fs.rmSync(tmpOld, { recursive: true, force: true });
    }
  } catch (err) {
    fs.rmSync(tmpStage, { recursive: true, force: true });
    if (movedOld && !fs.existsSync(destCore) && fs.existsSync(tmpOld)) {
      try {
        renameWithRetry(tmpOld, destCore);
      } catch {}
    }
    throw err;
  }
}

export function copyUserTemplates(src, dest, overwrite = false) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dest, { recursive: true });
  for (const item of fs.readdirSync(src)) {
    if (/^\.company-collab-.*\.tmp$/i.test(item)) continue;
    if (item === '.DS_Store' || ['company-collab.json', 'family-device.json', 'remote-organizers.json'].includes(item.toLowerCase())) continue;
    const from = path.join(src, item);
    const to = path.join(dest, item);
    if (fs.lstatSync(from).isFile() && (overwrite || !fs.existsSync(to))) writeFileAtomicCopy(from, to);
  }
}

export function applyStagedWorkspaceSync(stagedDir, workspaceDir, { allowGitWorkspace = false } = {}) {
  const resolvedWs = path.resolve(workspaceDir);
  if (isGitCheckoutDir(resolvedWs) && !allowGitWorkspace) {
    const err = new Error(`Refusing to overwrite local Git checkout: ${resolvedWs}`);
    err.code = 'git_workspace_protected';
    throw err;
  }

  const requiredFiles = [
    path.join(stagedDir, 'install.mjs'),
    path.join(stagedDir, 'package.json'),
    path.join(stagedDir, 'core', 'daemon.mjs'),
    path.join(stagedDir, 'core', 'manifest.json')
  ];
  for (const reqFile of requiredFiles) {
    if (!fs.existsSync(reqFile)) {
      const err = new Error(`Downloaded package is missing required file: ${path.relative(stagedDir, reqFile)}`);
      err.code = 'invalid_archive_layout';
      throw err;
    }
  }

  const integrity = verifyCoreIntegrity(stagedDir);
  if (!integrity.ok) {
    const summary = (integrity.modified || [])
      .slice(0, 5)
      .map((m) => `${m.file}(${m.status})`)
      .join(', ');
    const err = new Error(
      `远端 core/manifest.json SHA-256 校验未通过（${summary || integrity.reason || 'drift'}），请在开发机执行 npm run manifest 并推送后再更新。`
    );
    err.code = 'manifest_integrity_failed';
    err.modified = integrity.modified || [];
    throw err;
  }

  fs.mkdirSync(resolvedWs, { recursive: true });
  swapCoreDirectoryAtomic(path.join(stagedDir, 'core'), resolvedWs);

  let filesSynced = Object.keys(integrity.manifest?.files || {}).length + 1; // + manifest.json
  for (const item of SYNC_INCLUDE_ITEMS) {
    if (item === 'core') continue;
    const src = path.join(stagedDir, item);
    if (!fs.existsSync(src)) continue;
    const st = fs.lstatSync(src);
    if (!st.isFile()) continue;
    writeFileAtomicCopy(src, path.join(resolvedWs, item));
    filesSynced++;
  }

  // Seed default user/ templates ONLY when missing; never overwrite existing local user/ files.
  copyUserTemplates(path.join(stagedDir, 'user'), path.join(resolvedWs, 'user'));

  return {
    filesSynced,
    manifestVersion: integrity.manifest?.version || null
  };
}

function defaultRunInstall(workspaceDir, targetDir) {
  const installScript = path.join(workspaceDir, 'install.mjs');
  const res = spawnSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', installScript, 'install', '--target-dir', targetDir],
    {
      cwd: workspaceDir,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 10 * 1024 * 1024
    }
  );
  if (res.error) {
    const err = new Error(`执行 install.mjs install 失败: ${res.error.message}`);
    err.code = 'deploy_spawn_failed';
    throw err;
  }
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || '').trim();
    const err = new Error(`部署失败（退出码 ${res.status}）${detail ? `: ${detail.slice(0, 400)}` : ''}`);
    err.code = 'deploy_failed';
    err.stdout = res.stdout || '';
    err.stderr = res.stderr || '';
    throw err;
  }
  return {
    ok: true,
    stdout: res.stdout || '',
    stderr: res.stderr || ''
  };
}

function formatGithubHttpError(res, contextLabel) {
  const remaining = res.headers?.get?.('x-ratelimit-remaining');
  const reset = res.headers?.get?.('x-ratelimit-reset');
  if (res.status === 403 && remaining === '0') {
    let resetHint = '';
    if (reset) {
      const resetMs = Number(reset) * 1000;
      if (Number.isFinite(resetMs) && resetMs > 0) {
        resetHint = `，将于 ${new Date(resetMs).toLocaleTimeString()} 重置`;
      }
    }
    const err = new Error(`GitHub API 达到小时限流配额（60次/小时）${resetHint}，已保留当前本地版本`);
    err.code = 'github_rate_limited';
    return err;
  }
  if (res.status === 404) {
    const err = new Error(`${contextLabel}：未找到指定的 GitHub 仓库或分支（HTTP 404）`);
    err.code = 'github_not_found';
    return err;
  }
  const err = new Error(`${contextLabel}失败（HTTP ${res.status}）`);
  err.code = `github_http_${res.status}`;
  return err;
}

export async function syncWorkspaceFromGithub({
  repo = DEFAULT_GITHUB_REPO,
  branch = DEFAULT_GITHUB_BRANCH,
  workspaceDir,
  targetDir = path.join(os.homedir(), '.gemini', 'antigravity', SERVICE_IDS.installDirName),
  checkOnly = false,
  force = false,
  noDeploy = false,
  allowGitWorkspace = false,
  fetchImpl = globalThis.fetch,
  runInstallImpl = defaultRunInstall,
  nowImpl = () => new Date()
} = {}) {
  const normRepo = normalizeGithubRepo(repo);
  const normBranch = normalizeGithubBranch(branch);
  const resolvedWs = path.resolve(workspaceDir);
  const resolvedTarget = path.resolve(targetDir);
  const checkedAt = nowImpl().toISOString();

  if (isGitCheckoutDir(resolvedWs) && !allowGitWorkspace) {
    return {
      ok: false,
      status: 'git_workspace_protected',
      code: 'git_workspace_protected',
      repo: normRepo,
      branch: normBranch,
      workspaceDir: resolvedWs,
      targetDir: resolvedTarget,
      error: `当前目录包含 .git（本地开发仓），已阻止从 GitHub 覆盖以防丢失未提交代码。如需开启云端自动同步，请切换为托管目录 ~/.gemini/antigravity/workbench-source。`,
      checkedAt
    };
  }

  if (typeof fetchImpl !== 'function') {
    throw new Error('Global fetch API is unavailable (requires Node.js >= 22.13.0).');
  }

  const prevState = readSyncState(resolvedWs) || {};
  const workspaceHasCore =
    fs.existsSync(path.join(resolvedWs, 'install.mjs')) &&
    fs.existsSync(path.join(resolvedWs, 'core', 'daemon.mjs')) &&
    fs.existsSync(path.join(resolvedWs, 'core', 'manifest.json'));

  const sameSource = prevState.repo === normRepo && prevState.branch === normBranch;
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': USER_AGENT
  };
  if (sameSource && prevState.etag && workspaceHasCore && !force) {
    headers['If-None-Match'] = prevState.etag;
  }

  const commitUrl = `https://api.github.com/repos/${normRepo}/commits/${encodeURIComponent(normBranch)}`;
  const persistStateSafe = (patch) => {
    if (!fs.existsSync(resolvedWs)) return;
    try {
      writeSyncStateAtomic(resolvedWs, Object.assign({}, prevState, patch));
    } catch {}
  };

  let commitRes;
  try {
    commitRes = await fetchImpl(commitUrl, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(15000)
    });
  } catch (err) {
    const message = `连接 GitHub 检查更新超时或网络异常：${err?.message || String(err)}`;
    persistStateSafe({
      repo: normRepo,
      branch: normBranch,
      lastCheckedAt: checkedAt,
      lastCheckStatus: 'error',
      lastError: message
    });
    return {
      ok: false,
      status: 'error',
      code: 'network_error',
      repo: normRepo,
      branch: normBranch,
      workspaceDir: resolvedWs,
      targetDir: resolvedTarget,
      previousCommit: prevState.commitSha || null,
      error: message,
      checkedAt
    };
  }

  // Fast path: 304 Not Modified (zero GitHub API rate-limit cost)
  if (commitRes.status === 304) {
    const diff = compareWorkspaceWithTarget(resolvedWs, resolvedTarget);
    let deployed = false;
    let deployResult = null;
    if (!checkOnly && !noDeploy && (!diff.installed || !diff.inSync)) {
      try {
        deployResult = await runInstallImpl(resolvedWs, resolvedTarget);
        deployed = true;
      } catch (err) {
        const message = err?.message || String(err);
        persistStateSafe({
          repo: normRepo,
          branch: normBranch,
          lastCheckedAt: checkedAt,
          lastCheckStatus: 'error',
          lastError: message
        });
        return {
          ok: false,
          status: 'error',
          code: err?.code || 'deploy_failed',
          repo: normRepo,
          branch: normBranch,
          workspaceDir: resolvedWs,
          targetDir: resolvedTarget,
          commit: prevState.commitSha || null,
          shortSha: prevState.commitSha ? prevState.commitSha.slice(0, 7) : null,
          error: message,
          checkedAt
        };
      }
    }

    const nextStatus = deployed ? 'deployed_local' : 'up_to_date';
    persistStateSafe({
      repo: normRepo,
      branch: normBranch,
      lastCheckedAt: checkedAt,
      lastCheckStatus: nextStatus,
      lastError: null
    });
    return {
      ok: true,
      status: nextStatus,
      repo: normRepo,
      branch: normBranch,
      workspaceDir: resolvedWs,
      targetDir: resolvedTarget,
      previousCommit: prevState.commitSha || null,
      commit: prevState.commitSha || null,
      shortSha: prevState.commitSha ? prevState.commitSha.slice(0, 7) : null,
      commitMessage: prevState.commitMessage || null,
      notModified: true,
      updated: false,
      deployed,
      userPreserved: true,
      checkedAt,
      syncedAt: prevState.syncedAt || null,
      deployOutput: deployResult?.stdout ? deployResult.stdout.trim() : null
    };
  }

  if (!commitRes.ok) {
    const httpErr = formatGithubHttpError(commitRes, '检查 GitHub 提交');
    persistStateSafe({
      repo: normRepo,
      branch: normBranch,
      lastCheckedAt: checkedAt,
      lastCheckStatus: 'error',
      lastError: httpErr.message
    });
    return {
      ok: false,
      status: 'error',
      code: httpErr.code || 'github_error',
      repo: normRepo,
      branch: normBranch,
      workspaceDir: resolvedWs,
      targetDir: resolvedTarget,
      previousCommit: prevState.commitSha || null,
      error: httpErr.message,
      checkedAt
    };
  }

  const commitJson = await commitRes.json();
  const remoteSha = typeof commitJson?.sha === 'string' ? commitJson.sha.trim() : '';
  if (!/^[0-9a-f]{7,40}$/i.test(remoteSha)) {
    const message = 'GitHub API 返回的 commit SHA 无效';
    persistStateSafe({
      repo: normRepo,
      branch: normBranch,
      lastCheckedAt: checkedAt,
      lastCheckStatus: 'error',
      lastError: message
    });
    return {
      ok: false,
      status: 'error',
      code: 'invalid_commit_payload',
      repo: normRepo,
      branch: normBranch,
      error: message,
      checkedAt
    };
  }

  const commitMessage = String(commitJson?.commit?.message || '')
    .split(/\r?\n/)[0]
    .trim();
  const commitDate = commitJson?.commit?.committer?.date || commitJson?.commit?.author?.date || null;
  const nextEtag = commitRes.headers?.get?.('etag') || prevState.etag || null;
  const needsDownload = force || !workspaceHasCore || !sameSource || prevState.commitSha !== remoteSha;

  if (checkOnly) {
    const nextStatus = needsDownload ? 'update_available' : 'up_to_date';
    persistStateSafe({
      repo: normRepo,
      branch: normBranch,
      etag: !needsDownload ? nextEtag : prevState.etag || null,
      lastCheckedAt: checkedAt,
      lastCheckStatus: nextStatus,
      lastError: null
    });
    return {
      ok: true,
      status: nextStatus,
      repo: normRepo,
      branch: normBranch,
      workspaceDir: resolvedWs,
      targetDir: resolvedTarget,
      previousCommit: prevState.commitSha || null,
      commit: remoteSha,
      shortSha: remoteSha.slice(0, 7),
      commitMessage,
      commitDate,
      notModified: false,
      updated: false,
      deployed: false,
      updateAvailable: needsDownload,
      userPreserved: true,
      checkedAt,
      syncedAt: prevState.syncedAt || null
    };
  }

  if (!needsDownload) {
    const diff = compareWorkspaceWithTarget(resolvedWs, resolvedTarget);
    let deployed = false;
    let deployResult = null;
    if (!noDeploy && (!diff.installed || !diff.inSync)) {
      try {
        deployResult = await runInstallImpl(resolvedWs, resolvedTarget);
        deployed = true;
      } catch (err) {
        const message = err?.message || String(err);
        persistStateSafe({
          repo: normRepo,
          branch: normBranch,
          etag: nextEtag,
          lastCheckedAt: checkedAt,
          lastCheckStatus: 'error',
          lastError: message
        });
        return {
          ok: false,
          status: 'error',
          code: err?.code || 'deploy_failed',
          repo: normRepo,
          branch: normBranch,
          commit: remoteSha,
          shortSha: remoteSha.slice(0, 7),
          error: message,
          checkedAt
        };
      }
    }
    const nextStatus = deployed ? 'deployed_local' : 'up_to_date';
    persistStateSafe({
      repo: normRepo,
      branch: normBranch,
      commitSha: remoteSha,
      commitMessage,
      commitDate,
      etag: nextEtag,
      lastCheckedAt: checkedAt,
      lastCheckStatus: nextStatus,
      lastError: null
    });
    return {
      ok: true,
      status: nextStatus,
      repo: normRepo,
      branch: normBranch,
      workspaceDir: resolvedWs,
      targetDir: resolvedTarget,
      previousCommit: prevState.commitSha || null,
      commit: remoteSha,
      shortSha: remoteSha.slice(0, 7),
      commitMessage,
      commitDate,
      notModified: false,
      updated: false,
      deployed,
      userPreserved: true,
      checkedAt,
      syncedAt: prevState.syncedAt || null,
      deployOutput: deployResult?.stdout ? deployResult.stdout.trim() : null
    };
  }

  // Download exact commit SHA tarball from codeload.github.com
  const tarballUrl = `https://codeload.github.com/${normRepo}/tar.gz/${remoteSha}`;
  let tarRes;
  try {
    tarRes = await fetchImpl(tarballUrl, {
      method: 'GET',
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(60000)
    });
  } catch (err) {
    const message = `下载 GitHub 源码包超时或中断：${err?.message || String(err)}`;
    persistStateSafe({
      repo: normRepo,
      branch: normBranch,
      lastCheckedAt: checkedAt,
      lastCheckStatus: 'error',
      lastError: message
    });
    return {
      ok: false,
      status: 'error',
      code: 'download_network_error',
      repo: normRepo,
      branch: normBranch,
      commit: remoteSha,
      shortSha: remoteSha.slice(0, 7),
      error: message,
      checkedAt
    };
  }

  if (!tarRes.ok) {
    const httpErr = formatGithubHttpError(tarRes, '下载 GitHub 源码包');
    persistStateSafe({
      repo: normRepo,
      branch: normBranch,
      lastCheckedAt: checkedAt,
      lastCheckStatus: 'error',
      lastError: httpErr.message
    });
    return {
      ok: false,
      status: 'error',
      code: httpErr.code || 'download_failed',
      repo: normRepo,
      branch: normBranch,
      commit: remoteSha,
      shortSha: remoteSha.slice(0, 7),
      error: httpErr.message,
      checkedAt
    };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-gh-sync-'));
  const stageDir = path.join(tmpDir, 'stage');
  try {
    const gzipBuf = Buffer.from(await tarRes.arrayBuffer());
    extractTarGzToDir(gzipBuf, stageDir, { stripComponents: 1 });
    const applied = applyStagedWorkspaceSync(stageDir, resolvedWs, { allowGitWorkspace });

    const syncedAt = nowImpl().toISOString();
    writeSyncStateAtomic(resolvedWs, {
      repo: normRepo,
      branch: normBranch,
      commitSha: remoteSha,
      commitMessage,
      commitDate,
      etag: nextEtag,
      lastCheckedAt: checkedAt,
      syncedAt,
      lastCheckStatus: 'updated',
      lastError: null
    });

    let deployed = false;
    let deployResult = null;
    if (!noDeploy) {
      deployResult = await runInstallImpl(resolvedWs, resolvedTarget);
      deployed = true;
    }

    return {
      ok: true,
      status: 'updated',
      repo: normRepo,
      branch: normBranch,
      workspaceDir: resolvedWs,
      targetDir: resolvedTarget,
      previousCommit: prevState.commitSha || null,
      commit: remoteSha,
      shortSha: remoteSha.slice(0, 7),
      commitMessage,
      commitDate,
      manifestVersion: applied.manifestVersion,
      filesSynced: applied.filesSynced,
      notModified: false,
      updated: true,
      deployed,
      userPreserved: true,
      checkedAt,
      syncedAt,
      deployOutput: deployResult?.stdout ? deployResult.stdout.trim() : null
    };
  } catch (err) {
    const message = err?.message || String(err);
    persistStateSafe({
      repo: normRepo,
      branch: normBranch,
      lastCheckedAt: checkedAt,
      lastCheckStatus: 'error',
      lastError: message
    });
    return {
      ok: false,
      status: 'error',
      code: err?.code || 'sync_failed',
      repo: normRepo,
      branch: normBranch,
      workspaceDir: resolvedWs,
      targetDir: resolvedTarget,
      previousCommit: prevState.commitSha || null,
      commit: remoteSha,
      shortSha: remoteSha.slice(0, 7),
      error: message,
      checkedAt
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
