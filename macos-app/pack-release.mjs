#!/usr/bin/env node
/**
 * macos-app/pack-release.mjs — Build Clean macOS Apple Silicon DMG Installer
 *
 * Produces:
 *   dist/Antigravity-Workbench-arm64-v<version>.dmg
 *
 * Includes ONLY:
 *   - Prebuilt Antigravity 控制台.app (arm64, embeds cold-start GitHub bootstrapper + 5-min auto-sync)
 *   - /Applications symlink for standard drag-to-install UX
 *
 * Options:
 *   --skip-build   Reuse existing dist/Antigravity 控制台.app instead of rebuilding
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { upsertSha256SumsFile } from '../core/installer/console-update.mjs';
import { buildManifest, verifyCoreIntegrity } from '../core/installer/manifest.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

if (process.platform !== 'darwin') {
  console.error('[ERROR] macOS DMG release can only be built on macOS (darwin).');
  process.exit(1);
}

const args = process.argv.slice(2);
const skipBuild = args.includes('--skip-build');

const APP_DISPLAY_NAME = 'Antigravity 控制台.app';
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
const version = pkg.version || '1.5.0';
const dmgName = `Antigravity-Workbench-arm64-v${version}.dmg`;
const volName = `Antigravity 控制台 v${version}`;
const distDir = path.join(ROOT_DIR, 'dist');
const distAppPath = path.join(distDir, APP_DISPLAY_NAME);
const outDmgPath = path.join(distDir, dmgName);

const manifest = buildManifest(ROOT_DIR);
const preCheck = verifyCoreIntegrity(ROOT_DIR);
if (!preCheck.ok) {
  console.error('[ERROR] Core manifest integrity failed before packaging:', JSON.stringify(preCheck.modified));
  process.exit(1);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-mac-dmg-'));
const dmgStageDir = path.join(tmpDir, 'dmg-root');
const verifyMountDir = path.join(tmpDir, 'verify-mount');
const stagedAppPath = path.join(dmgStageDir, APP_DISPLAY_NAME);
let mounted = false;

try {
  fs.mkdirSync(dmgStageDir, { recursive: true });

  if (skipBuild) {
    if (!fs.existsSync(distAppPath)) {
      throw new Error(`--skip-build specified, but missing built app bundle: ${distAppPath}`);
    }
    execFileSync('/usr/bin/ditto', [distAppPath, stagedAppPath], { stdio: 'inherit' });
  } else {
    execFileSync(
      process.execPath,
      [
        path.join(__dirname, 'build-app.mjs'),
        '--no-install',
        '--default-workspace',
        '~/.gemini/antigravity/workbench-source',
        '--out',
        stagedAppPath
      ],
      { cwd: ROOT_DIR, stdio: 'inherit' }
    );
  }

  if (!fs.existsSync(stagedAppPath)) {
    throw new Error(`Missing built app bundle: ${stagedAppPath}`);
  }

  // Standard macOS drag-to-Applications symlink
  fs.symlinkSync('/Applications', path.join(dmgStageDir, 'Applications'));

  fs.mkdirSync(distDir, { recursive: true });
  fs.rmSync(outDmgPath, { force: true });

  execFileSync(
    '/usr/bin/hdiutil',
    [
      'create',
      '-volname',
      volName,
      '-srcfolder',
      dmgStageDir,
      '-ov',
      '-format',
      'UDZO',
      '-imagekey',
      'zlib-level=9',
      outDmgPath
    ],
    { stdio: 'inherit' }
  );

  // Round-trip verification: verify DMG checksum, mount read-only, verify app signature & Applications symlink
  execFileSync('/usr/bin/hdiutil', ['verify', outDmgPath], { stdio: 'inherit' });

  fs.mkdirSync(verifyMountDir, { recursive: true });
  execFileSync(
    '/usr/bin/hdiutil',
    ['attach', '-nobrowse', '-readonly', '-mountpoint', verifyMountDir, outDmgPath],
    { stdio: 'inherit' }
  );
  mounted = true;

  const mountedApp = path.join(verifyMountDir, APP_DISPLAY_NAME);
  if (!fs.existsSync(mountedApp)) {
    throw new Error(`Mounted DMG missing ${APP_DISPLAY_NAME}`);
  }
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', mountedApp], { stdio: 'inherit' });

  const appsLink = path.join(verifyMountDir, 'Applications');
  const linkTarget = fs.readlinkSync(appsLink);
  if (linkTarget !== '/Applications') {
    throw new Error(`Unexpected Applications symlink target in DMG: ${linkTarget}`);
  }

  execFileSync('/usr/bin/hdiutil', ['detach', verifyMountDir], { stdio: 'inherit' });
  mounted = false;

  const dmgStat = fs.statSync(outDmgPath);
  const dmgSha256 = crypto.createHash('sha256').update(fs.readFileSync(outDmgPath)).digest('hex');
  const checksumsPath = upsertSha256SumsFile(
    path.join(distDir, `SHA256SUMS-v${version}.txt`), path.basename(outDmgPath), dmgSha256
  );

  console.log(
    JSON.stringify(
      {
        ok: true,
        dmgPath: outDmgPath,
        bytes: dmgStat.size,
        sha256: dmgSha256,
        checksumsPath,
        version: manifest.version,
        appVerified: true,
        applicationsLinkVerified: true
      },
      null,
      2
    )
  );
} finally {
  if (mounted) {
    spawnSync('/usr/bin/hdiutil', ['detach', '-force', verifyMountDir], { stdio: 'ignore' });
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
