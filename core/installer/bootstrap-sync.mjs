#!/usr/bin/env node
/**
 * core/installer/bootstrap-sync.mjs — Self-Contained Zero-Business-Logic Cold-Start Bootstrapper
 *
 * Embedded into the macOS/Windows control apps ONLY for cold-start or legacy-upgrade scenarios
 * where `<workspace>/core/installer/github-sync.mjs` does not exist yet.
 * Uses only Node.js built-in modules (>=22.13.0) so it can execute from any temporary path.
 * Once the repository is downloaded and SHA-256 verified via `core/manifest.json`, subsequent
 * syncs run directly through `<workspace>/install.mjs sync`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const DEFAULT_REPO = 'szcorsair/antigravity-workbench';
const DEFAULT_BRANCH = 'main';
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const BRANCH_RE = /^[A-Za-z0-9._/-]+$/;
const MAX_TAR_BYTES = 64 * 1024 * 1024;
const USER_AGENT = 'antigravity-workbench-control';
const SYNC_INCLUDE_ITEMS = [
  'core',
  'install.mjs',
  'package.json',
  'README.md',
  'LICENSE',
  'AGENTS.md',
  'install-mac.sh',
  'install-win.ps1',
  '一键安装.bat'
];

function parseCliArgs(argv) {
  const hasFlag = (f) => argv.some((a) => a === f || a.startsWith(f + '='));
  const getArg = (flag, fallback = null) => {
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === flag && i + 1 < argv.length) return argv[i + 1];
      if (argv[i].startsWith(flag + '=')) return argv[i].slice(flag.length + 1);
    }
    return fallback;
  };
  return {
    repo: getArg('--repo', DEFAULT_REPO),
    branch: getArg('--branch', DEFAULT_BRANCH),
    workspaceDir: getArg('--workspace', path.join(os.homedir(), '.gemini', 'antigravity', 'workbench-source')),
    targetDir: getArg('--target-dir', path.join(os.homedir(), '.gemini', 'antigravity', 'workbench-theme')),
    checkOnly: hasFlag('--check-only'),
    noDeploy: hasFlag('--no-deploy'),
    allowGitWorkspace: hasFlag('--allow-git-workspace')
  };
}

function normalizeRepo(raw) {
  let s = String(raw || '').trim() || DEFAULT_REPO;
  s = s.replace(/^https?:\/\/github\.com\//i, '').replace(/^git@github\.com:/i, '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '');
  const parts = s.split('/').filter(Boolean);
  if (parts.length >= 2) s = `${parts[0]}/${parts[1]}`;
  if (!REPO_RE.test(s) || s.includes('..')) throw new Error(`无效的 GitHub 仓库格式: ${raw}`);
  return s;
}

function normalizeBranch(raw) {
  const s = String(raw || '').trim() || DEFAULT_BRANCH;
  if (!BRANCH_RE.test(s) || s.startsWith('/') || s.endsWith('/') || s.includes('//') || s.includes('..') || s.includes('\\')) {
    throw new Error(`无效的 GitHub 分支名称: ${raw}`);
  }
  return s;
}

function readCString(buf, start, end) {
  let i = start;
  while (i < end && buf[i] !== 0) i++;
  return buf.subarray(start, i).toString('utf8');
}

function parseTarSize(buf, start, end) {
  if ((buf[start] & 0x80) !== 0) {
    let n = 0;
    for (let i = start + 1; i < end; i++) n = n * 256 + buf[i];
    return n;
  }
  const s = readCString(buf, start, end).trim();
  return s ? parseInt(s, 8) || 0 : 0;
}

function parsePax(buf) {
  const out = {};
  let off = 0;
  while (off < buf.length) {
    const sp = buf.indexOf(0x20, off);
    if (sp === -1) break;
    const len = parseInt(buf.subarray(off, sp).toString('ascii'), 10);
    if (!Number.isFinite(len) || len <= 0 || off + len > buf.length) break;
    let body = buf.subarray(sp + 1, off + len);
    if (body.length > 0 && body[body.length - 1] === 0x0a) body = body.subarray(0, body.length - 1);
    const eq = body.indexOf(0x3d);
    if (eq !== -1) out[body.subarray(0, eq).toString('utf8')] = body.subarray(eq + 1).toString('utf8');
    off += len;
  }
  return out;
}

function extractTarGz(gzipBuf, destDir) {
  const tarBuf = zlib.gunzipSync(gzipBuf, { maxOutputLength: MAX_TAR_BYTES });
  const resolvedDest = path.resolve(destDir);
  fs.mkdirSync(resolvedDest, { recursive: true });
  let off = 0;
  let paxGlobal = {};
  let paxNext = null;
  let gnuLong = null;
  while (off + 512 <= tarBuf.length) {
    const h = tarBuf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const rawName = readCString(h, 0, 100);
    const mode = parseTarSize(h, 100, 108);
    let size = parseTarSize(h, 124, 136);
    const type = h[156] === 0 ? '0' : String.fromCharCode(h[156]);
    const prefix = readCString(h, 257, 263).startsWith('ustar') ? readCString(h, 345, 500) : '';
    if (paxNext?.size) size = parseInt(paxNext.size, 10) || size;
    const dataStart = off + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tarBuf.length) throw new Error('压缩包数据截断');
    const data = tarBuf.subarray(dataStart, dataEnd);
    off = dataStart + Math.ceil(size / 512) * 512;
    if (type === 'g') { paxGlobal = Object.assign({}, paxGlobal, parsePax(data)); continue; }
    if (type === 'x' || type === 'X') { paxNext = parsePax(data); continue; }
    if (type === 'L') { gnuLong = readCString(data, 0, data.length); continue; }
    let full = prefix ? `${prefix}/${rawName}` : rawName;
    if (gnuLong) full = gnuLong;
    if (paxGlobal.path) full = paxGlobal.path;
    if (paxNext?.path) full = paxNext.path;
    paxNext = null;
    gnuLong = null;
    if (type !== '0' && type !== '\0') continue;
    if (full.includes('\0') || full.includes('\\')) throw new Error(`非法路径: ${full}`);
    const cleaned = full.replace(/^\.\/+/, '');
    if (!cleaned || cleaned.startsWith('/') || /^[A-Za-z]:/.test(cleaned)) throw new Error(`非法绝对路径: ${full}`);
    const segs = cleaned.split('/').filter(Boolean);
    if (segs.some((s) => s === '..' || s === '.')) throw new Error(`检测到路径穿越: ${full}`);
    if (segs.length <= 1) continue;
    const rel = segs.slice(1).join('/');
    if (path.basename(rel) === '.DS_Store') continue;
    const outPath = path.resolve(resolvedDest, rel);
    if (!outPath.startsWith(resolvedDest + path.sep)) throw new Error(`路径越界: ${rel}`);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, data);
    if (process.platform !== 'win32' && (mode & 0o111) !== 0) fs.chmodSync(outPath, 0o755);
  }
}

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const name of fs.readdirSync(src)) {
    if (name === '.DS_Store') continue;
    const s = path.join(src, name);
    const d = path.join(dest, name);
    const st = fs.lstatSync(s);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) copyDir(s, d);
    else if (st.isFile()) fs.copyFileSync(s, d);
  }
}

async function applyFallback(stageDir, workspaceDir) {
  const manifestMod = await import(pathToFileURL(path.join(stageDir, 'core', 'installer', 'manifest.mjs')).href);
  const integrity = manifestMod.verifyCoreIntegrity(stageDir);
  if (!integrity.ok) {
    throw new Error('远端 core/manifest.json SHA-256 校验未通过，已终止冷启动拉取');
  }
  fs.mkdirSync(workspaceDir, { recursive: true });
  const stageCore = path.join(workspaceDir, `.core.staging-${process.pid}`);
  const destCore = path.join(workspaceDir, 'core');
  const oldCore = path.join(workspaceDir, `.core.old-${process.pid}`);
  copyDir(path.join(stageDir, 'core'), stageCore);
  if (fs.existsSync(destCore)) fs.renameSync(destCore, oldCore);
  fs.renameSync(stageCore, destCore);
  fs.rmSync(oldCore, { recursive: true, force: true });
  let filesSynced = Object.keys(integrity.manifest?.files || {}).length + 1;
  for (const item of SYNC_INCLUDE_ITEMS) {
    if (item === 'core') continue;
    const s = path.join(stageDir, item);
    if (fs.existsSync(s) && fs.lstatSync(s).isFile()) {
      fs.copyFileSync(s, path.join(workspaceDir, item));
      filesSynced++;
    }
  }
  const srcUser = path.join(stageDir, 'user');
  const dstUser = path.join(workspaceDir, 'user');
  if (fs.existsSync(srcUser)) {
    fs.mkdirSync(dstUser, { recursive: true });
    for (const item of fs.readdirSync(srcUser)) {
      if (/^\.company-collab-.*\.tmp$/i.test(item)) continue;
      if (item === '.DS_Store' || item.toLowerCase() === 'company-collab.json') continue;
      const s = path.join(srcUser, item);
      const d = path.join(dstUser, item);
      if (fs.lstatSync(s).isFile() && !fs.existsSync(d)) fs.copyFileSync(s, d);
    }
  }
  return { filesSynced, manifestVersion: integrity.manifest?.version || null };
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const repo = normalizeRepo(opts.repo);
  const branch = normalizeBranch(opts.branch);
  const workspaceDir = path.resolve(opts.workspaceDir);
  const targetDir = path.resolve(opts.targetDir);
  const checkedAt = new Date().toISOString();

  if (fs.existsSync(path.join(workspaceDir, '.git')) && !opts.allowGitWorkspace) {
    const payload = {
      ok: false,
      status: 'git_workspace_protected',
      code: 'git_workspace_protected',
      repo,
      branch,
      workspaceDir,
      targetDir,
      error: '当前目录包含 .git（本地开发仓），已阻止从 GitHub 覆盖以防丢失未提交代码。',
      checkedAt
    };
    console.log(JSON.stringify(payload, null, 2));
    process.exit(3);
  }

  const commitRes = await fetch(`https://api.github.com/repos/${repo}/commits/${encodeURIComponent(branch)}`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(15000)
  });
  if (!commitRes.ok) {
    throw new Error(`检查 GitHub 提交失败（HTTP ${commitRes.status}）`);
  }
  const commitJson = await commitRes.json();
  const sha = String(commitJson?.sha || '').trim();
  if (!/^[0-9a-f]{7,40}$/i.test(sha)) throw new Error('GitHub 返回的 commit SHA 无效');
  const commitMessage = String(commitJson?.commit?.message || '').split(/\r?\n/)[0].trim();
  const commitDate = commitJson?.commit?.committer?.date || commitJson?.commit?.author?.date || null;
  const etag = commitRes.headers.get('etag') || null;

  if (opts.checkOnly) {
    console.log(JSON.stringify({
      ok: true,
      status: 'update_available',
      repo,
      branch,
      workspaceDir,
      targetDir,
      commit: sha,
      shortSha: sha.slice(0, 7),
      commitMessage,
      commitDate,
      updateAvailable: true,
      updated: false,
      deployed: false,
      userPreserved: true,
      checkedAt
    }, null, 2));
    return;
  }

  const tarRes = await fetch(`https://codeload.github.com/${repo}/tar.gz/${sha}`, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(60000)
  });
  if (!tarRes.ok) throw new Error(`下载 GitHub 源码包失败（HTTP ${tarRes.status}）`);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-gh-bootstrap-'));
  const stageDir = path.join(tmpDir, 'stage');
  try {
    extractTarGz(Buffer.from(await tarRes.arrayBuffer()), stageDir);
    const ghSyncPath = path.join(stageDir, 'core', 'installer', 'github-sync.mjs');
    let applied;
    if (fs.existsSync(ghSyncPath)) {
      const ghSyncMod = await import(pathToFileURL(ghSyncPath).href);
      applied = ghSyncMod.applyStagedWorkspaceSync(stageDir, workspaceDir, {
        allowGitWorkspace: opts.allowGitWorkspace
      });
    } else {
      applied = await applyFallback(stageDir, workspaceDir);
    }

    const syncedAt = new Date().toISOString();
    fs.writeFileSync(
      path.join(workspaceDir, '.github-sync.json'),
      JSON.stringify({
        repo,
        branch,
        commitSha: sha,
        commitMessage,
        commitDate,
        etag,
        lastCheckedAt: checkedAt,
        syncedAt,
        lastCheckStatus: 'updated',
        lastError: null
      }, null, 2) + '\n',
      'utf8'
    );

    let deployed = false;
    let deployOutput = null;
    if (!opts.noDeploy) {
      const inst = spawnSync(
        process.execPath,
        ['--disable-warning=ExperimentalWarning', path.join(workspaceDir, 'install.mjs'), 'install', '--target-dir', targetDir],
        { cwd: workspaceDir, encoding: 'utf8', windowsHide: true, maxBuffer: 10 * 1024 * 1024 }
      );
      if (inst.error) throw new Error(`执行 install.mjs install 失败: ${inst.error.message}`);
      if (inst.status !== 0) {
        throw new Error(`部署失败（退出码 ${inst.status}）: ${(inst.stderr || inst.stdout || '').trim().slice(0, 400)}`);
      }
      deployed = true;
      deployOutput = (inst.stdout || '').trim();
    }

    console.log(JSON.stringify({
      ok: true,
      status: 'updated',
      bootstrapped: true,
      repo,
      branch,
      workspaceDir,
      targetDir,
      previousCommit: null,
      commit: sha,
      shortSha: sha.slice(0, 7),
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
      deployOutput
    }, null, 2));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.log(JSON.stringify({
    ok: false,
    status: 'error',
    code: err?.code || 'bootstrap_failed',
    error: err?.message || String(err),
    checkedAt: new Date().toISOString()
  }, null, 2));
  console.error('[Bootstrap Error]', err?.message || String(err));
  process.exit(1);
});
