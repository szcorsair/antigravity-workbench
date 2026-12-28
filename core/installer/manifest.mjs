/**
 * core/installer/manifest.mjs — Recursive SHA-256 Manifest Builder, Verifier & Dist Packager
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';

export function sha256File(filePath) {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function walkRelativeCoreFiles(coreDir, subDir = '', out = []) {
  const fullDir = subDir ? path.join(coreDir, subDir) : coreDir;
  for (const entry of fs.readdirSync(fullDir, { withFileTypes: true })) {
    if (entry.name === '.DS_Store') continue;
    if (!subDir && entry.name === 'manifest.json') continue;
    const rel = subDir ? `${subDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      walkRelativeCoreFiles(coreDir, rel, out);
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

function readPackageMeta(baseDir) {
  try {
    const pkgPath = path.join(baseDir, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      return {
        name: pkg.name || 'antigravity-workbench-theme',
        version: pkg.version || '1.6.3'
      };
    }
  } catch {}
  return { name: 'antigravity-workbench-theme', version: '1.6.3' };
}

export function pruneOldBackups(backupsDir, keepCount = 5) {
  const limit = Math.max(1, Number(keepCount) || 5);
  if (!backupsDir || !fs.existsSync(backupsDir)) return [];
  const entries = fs
    .readdirSync(backupsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));
  const removeCount = Math.max(0, entries.length - limit);
  const removed = [];
  for (const name of entries.slice(0, removeCount)) {
    fs.rmSync(path.join(backupsDir, name), { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

export function buildManifest(baseDir) {
  const coreDir = path.join(baseDir, 'core');
  if (!fs.existsSync(coreDir)) {
    throw new Error(`Missing core directory: ${coreDir}`);
  }
  const relFiles = walkRelativeCoreFiles(coreDir).sort((a, b) => a.localeCompare(b));
  const entries = {};
  for (const rel of relFiles) {
    const p = path.join(coreDir, rel);
    const stat = fs.statSync(p);
    entries[rel] = {
      sha256: sha256File(p),
      bytes: stat.size
    };
  }
  const meta = readPackageMeta(baseDir);
  const manifest = {
    name: meta.name,
    version: meta.version,
    minNodeVersion: '22.13.0',
    fullMetricsNodeVersion: '22.13.0',
    files: entries
  };
  const manifestPath = path.join(coreDir, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return manifest;
}

const SAFE_REL_PATH_RE = /^(?!\/)(?!.*\.\.)[a-zA-Z0-9._/-]+$/;

export function verifyCoreIntegrity(baseDir, { fixLineEndings = false } = {}) {
  const coreDir = path.join(baseDir, 'core');
  const resolvedCore = path.resolve(coreDir);
  const manifestPath = path.join(coreDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, reason: 'missing manifest.json', modified: [] };
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const modified = [];
  const expectedFiles = manifest.files || {};

  for (const [rel, meta] of Object.entries(expectedFiles)) {
    if (!SAFE_REL_PATH_RE.test(rel)) {
      modified.push({ file: rel, status: 'invalid-path' });
      continue;
    }
    const p = path.resolve(coreDir, rel);
    if (!p.startsWith(resolvedCore + path.sep)) {
      modified.push({ file: rel, status: 'invalid-path' });
      continue;
    }
    if (!fs.existsSync(p)) {
      modified.push({ file: rel, status: 'missing' });
      continue;
    }
    let actualHash = sha256File(p);
    if (actualHash !== meta.sha256) {
      try {
        const rawText = fs.readFileSync(p, 'utf8');
        if (rawText.includes('\r\n')) {
          const lfText = rawText.replace(/\r\n/g, '\n');
          const lfHash = crypto.createHash('sha256').update(Buffer.from(lfText, 'utf8')).digest('hex');
          if (lfHash === meta.sha256) {
            if (fixLineEndings) {
              fs.writeFileSync(p, lfText, 'utf8');
            }
            actualHash = lfHash;
          }
        }
      } catch {}
    }
    if (actualHash !== meta.sha256) {
      modified.push({ file: rel, status: 'modified', expected: meta.sha256, actual: actualHash });
    }
  }

  for (const rel of walkRelativeCoreFiles(coreDir)) {
    if (!Object.prototype.hasOwnProperty.call(expectedFiles, rel)) {
      modified.push({ file: rel, status: 'untracked' });
    }
  }

  return { ok: modified.length === 0, manifest, modified };
}

export function compareWorkspaceWithTarget(workspaceDir, targetDir) {
  const wsRoot = path.resolve(workspaceDir);
  const tgRoot = path.resolve(targetDir);
  const wsCore = path.join(wsRoot, 'core');
  const tgCore = path.join(tgRoot, 'core');
  const installed = fs.existsSync(path.join(tgCore, 'daemon.mjs'));
  const rollbackAvailable = fs.existsSync(path.join(tgRoot, 'core.prev', 'daemon.mjs'));

  if (!fs.existsSync(wsCore)) {
    return {
      workspaceDir: wsRoot,
      targetDir: tgRoot,
      workspaceValid: false,
      installed,
      rollbackAvailable,
      inSync: false,
      changedCount: 0,
      changedFiles: []
    };
  }

  const wsFiles = walkRelativeCoreFiles(wsCore).sort((a, b) => a.localeCompare(b));
  if (!installed) {
    const changedFiles = wsFiles.map((file) => ({ file: `core/${file}`, status: 'added' }));
    return {
      workspaceDir: wsRoot,
      targetDir: tgRoot,
      workspaceValid: true,
      installed: false,
      rollbackAvailable,
      inSync: false,
      changedCount: changedFiles.length,
      changedFiles
    };
  }

  const tgFiles = new Set(walkRelativeCoreFiles(tgCore));
  const changedFiles = [];

  for (const rel of wsFiles) {
    const wsFile = path.join(wsCore, rel);
    const tgFile = path.join(tgCore, rel);
    if (!tgFiles.has(rel) || !fs.existsSync(tgFile)) {
      changedFiles.push({ file: `core/${rel}`, status: 'added' });
      continue;
    }
    tgFiles.delete(rel);
    if (sha256File(wsFile) !== sha256File(tgFile)) {
      changedFiles.push({ file: `core/${rel}`, status: 'modified' });
    }
  }

  for (const extraRel of Array.from(tgFiles).sort((a, b) => a.localeCompare(b))) {
    changedFiles.push({ file: `core/${extraRel}`, status: 'deleted' });
  }

  const wsInstall = path.join(wsRoot, 'install.mjs');
  const tgInstall = path.join(tgRoot, 'install.mjs');
  if (fs.existsSync(wsInstall)) {
    if (!fs.existsSync(tgInstall)) {
      changedFiles.push({ file: 'install.mjs', status: 'added' });
    } else if (sha256File(wsInstall) !== sha256File(tgInstall)) {
      changedFiles.push({ file: 'install.mjs', status: 'modified' });
    }
  }

  return {
    workspaceDir: wsRoot,
    targetDir: tgRoot,
    workspaceValid: true,
    installed: true,
    rollbackAvailable,
    inSync: changedFiles.length === 0,
    changedCount: changedFiles.length,
    changedFiles
  };
}

export function buildDistZip(baseDir) {
  const manifest = buildManifest(baseDir);
  const distDir = path.join(baseDir, 'dist');
  fs.mkdirSync(distDir, { recursive: true });
  const zipName = `${manifest.name}-v${manifest.version}.zip`;
  const zipPath = path.join(distDir, zipName);
  if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath);

  const includeItems = [
    'LICENSE',
    'package.json',
    'AGENTS.md',
    'SKILL.md',
    'README.md',
    'install.mjs',
    'install-mac.sh',
    'install-win.ps1',
    '一键安装.bat',
    '.gitattributes',
    '.gitignore',
    'core',
    'user',
    'macos-app',
    'windows-app',
    'assets',
    'tests'
  ].filter((item) => fs.existsSync(path.join(baseDir, item)));

  const userDir = path.join(baseDir, 'user');
  if (fs.existsSync(userDir)) {
    includeItems.splice(includeItems.indexOf('user'), 1);
    for (const name of fs.readdirSync(userDir)) {
      if (/^\.company-collab-.*\.tmp$/i.test(name)) continue;
      if (['extensions', 'company-collab.json', 'family-device.json', 'remote-organizers.json'].includes(name.toLowerCase())) continue;
      includeItems.push('user/' + name);
    }
  }

  if (process.platform === 'win32') {
    const psArgs = [
      '-NoProfile',
      '-Command',
      `Compress-Archive -Path ${includeItems.map((i) => `'${i.replace(/'/g, "''")}'`).join(',')} -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`
    ];
    const r = spawnSync('powershell', psArgs, { cwd: baseDir, stdio: 'inherit', windowsHide: true });
    if (r.status !== 0) throw new Error('Compress-Archive failed');
  } else {
    const r = spawnSync('zip', ['-r', '-q', zipPath, ...includeItems, '-x', '*.DS_Store'], {
      cwd: baseDir,
      stdio: 'inherit'
    });
    if (r.status !== 0) throw new Error('zip command failed');
    for (const [name, meta] of Object.entries(manifest.files)) {
      const uz = spawnSync('unzip', ['-p', zipPath, `core/${name}`], { maxBuffer: 20 * 1024 * 1024 });
      if (uz.status !== 0) {
        fs.unlinkSync(zipPath);
        throw new Error(`Verification failed: missing core/${name} in ${zipName}`);
      }
      const actualSha = crypto.createHash('sha256').update(uz.stdout).digest('hex');
      if (actualSha !== meta.sha256 || uz.stdout.length !== meta.bytes) {
        fs.unlinkSync(zipPath);
        throw new Error(
          `Verification failed for core/${name} in ${zipName}: expected ${meta.sha256} (${meta.bytes}B), got ${actualSha} (${uz.stdout.length}B)`
        );
      }
    }
  }
  return { zipPath, version: manifest.version, filesVerified: Object.keys(manifest.files).length };
}
