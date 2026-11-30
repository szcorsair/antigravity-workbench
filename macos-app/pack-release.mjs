#!/usr/bin/env node
/**
 * macos-app/pack-release.mjs — Build Self-Contained macOS Apple Silicon Release Archive
 *
 * Produces:
 *   dist/antigravity-workbench-macos-arm64-v<version>.zip
 *
 * Includes:
 *   - Full CDP core + user config + install.mjs + install-mac.sh
 *   - Prebuilt dist/Antigravity 控制台.app (arm64, zero Xcode required on target Mac)
 *
 * Options:
 *   --with-local-user   Bundle ~/.gemini/antigravity/workbench-theme/user/* into archive user/
 *                       without modifying repository tracked user/ defaults
 *   --skip-build        Reuse existing dist/Antigravity 控制台.app instead of rebuilding
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildManifest, verifyCoreIntegrity } from '../core/installer/manifest.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

if (process.platform !== 'darwin') {
  console.error('[ERROR] macOS release archive can only be built on macOS (darwin).');
  process.exit(1);
}

const args = process.argv.slice(2);
const withLocalUser = args.includes('--with-local-user');
const skipBuild = args.includes('--skip-build');

const APP_DISPLAY_NAME = 'Antigravity 控制台.app';
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
const version = pkg.version || '1.4.0';
const bundleName = `antigravity-workbench-macos-arm64-v${version}`;
const distDir = path.join(ROOT_DIR, 'dist');
const distAppPath = path.join(distDir, APP_DISPLAY_NAME);
const outZipPath = path.join(distDir, `${bundleName}.zip`);

const manifest = buildManifest(ROOT_DIR);
const preCheck = verifyCoreIntegrity(ROOT_DIR);
if (!preCheck.ok) {
  console.error('[ERROR] Core manifest integrity failed before packaging:', JSON.stringify(preCheck.modified));
  process.exit(1);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mac-release-'));
const stageDir = path.join(tmpDir, bundleName);
const verifyDir = path.join(tmpDir, 'verify');
const releaseAppSource = skipBuild ? distAppPath : path.join(tmpDir, 'built-app', APP_DISPLAY_NAME);

function stripDsStore(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.name === '.DS_Store') {
      fs.rmSync(full, { force: true });
    } else if (entry.isDirectory()) {
      stripDsStore(full);
    }
  }
}

try {
  if (!skipBuild) {
    execFileSync(
      process.execPath,
      [
        path.join(__dirname, 'build-app.mjs'),
        '--no-install',
        '--default-workspace',
        '~/.gemini/antigravity/workbench-source',
        '--out',
        releaseAppSource
      ],
      { cwd: ROOT_DIR, stdio: 'inherit' }
    );
  }

  if (!fs.existsSync(releaseAppSource)) {
    throw new Error(`Missing built app bundle: ${releaseAppSource}`);
  }

  fs.mkdirSync(stageDir, { recursive: true });

  const includeItems = [
    'LICENSE',
    'package.json',
    'AGENTS.md',
    'README.md',
    'install.mjs',
    'install-mac.sh',
    'core',
    'user',
    'macos-app'
  ];

  for (const item of includeItems) {
    const src = path.join(ROOT_DIR, item);
    if (!fs.existsSync(src)) continue;
    execFileSync('/usr/bin/ditto', [src, path.join(stageDir, item)], { stdio: 'inherit' });
  }

  let bundledLocalUserFiles = [];
  if (withLocalUser) {
    const localUserDir = path.join(os.homedir(), '.gemini', 'antigravity', 'workbench-theme', 'user');
    if (!fs.existsSync(localUserDir)) {
      throw new Error(`--with-local-user specified, but local user dir does not exist: ${localUserDir}`);
    }
    const stageUserDir = path.join(stageDir, 'user');
    fs.mkdirSync(stageUserDir, { recursive: true });
    for (const file of ['config.json', 'custom.css', 'custom.js', 'i18n.override.json']) {
      const src = path.join(localUserDir, file);
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, path.join(stageUserDir, file));
        bundledLocalUserFiles.push(file);
      }
    }
  }

  const stageAppPath = path.join(stageDir, APP_DISPLAY_NAME);
  execFileSync('/usr/bin/ditto', [releaseAppSource, stageAppPath], { stdio: 'inherit' });

  const stageInstallSh = path.join(stageDir, 'install-mac.sh');
  if (fs.existsSync(stageInstallSh)) {
    fs.chmodSync(stageInstallSh, 0o755);
  }

  stripDsStore(stageDir);

  fs.mkdirSync(distDir, { recursive: true });
  fs.rmSync(outZipPath, { force: true });

  // Use macOS ditto to preserve Mach-O permissions, symlinks, and ad-hoc code signature
  execFileSync('/usr/bin/ditto', ['-c', '-k', '--norsrc', '--keepParent', stageDir, outZipPath], {
    stdio: 'inherit'
  });

  // Round-trip verification: unpack zip and verify core SHA-256 + App code signature + shell syntax
  fs.mkdirSync(verifyDir, { recursive: true });
  execFileSync('/usr/bin/ditto', ['-x', '-k', outZipPath, verifyDir], { stdio: 'inherit' });

  const unpackedRoot = path.join(verifyDir, bundleName);
  const integrity = verifyCoreIntegrity(unpackedRoot);
  if (!integrity.ok) {
    throw new Error(`Unpacked archive core integrity check failed: ${JSON.stringify(integrity.modified)}`);
  }

  const unpackedApp = path.join(unpackedRoot, APP_DISPLAY_NAME);
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', unpackedApp], { stdio: 'inherit' });

  const unpackedInstallSh = path.join(unpackedRoot, 'install-mac.sh');
  execFileSync('/bin/bash', ['-n', unpackedInstallSh], { stdio: 'inherit' });

  const zipStat = fs.statSync(outZipPath);
  const zipSha256 = crypto.createHash('sha256').update(fs.readFileSync(outZipPath)).digest('hex');

  console.log(
    JSON.stringify(
      {
        ok: true,
        zipPath: outZipPath,
        bytes: zipStat.size,
        sha256: zipSha256,
        version: manifest.version,
        filesVerified: Object.keys(manifest.files).length,
        withLocalUser,
        bundledLocalUserFiles,
        appVerified: true
      },
      null,
      2
    )
  );
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
