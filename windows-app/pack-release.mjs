#!/usr/bin/env node
/**
 * windows-app/pack-release.mjs — Build Self-Contained Windows x64 Release Archive
 *
 * Produces:
 *   dist/antigravity-workbench-windows-x64-v<version>.zip
 *
 * Includes:
 *   - Full CDP core + user config + install.mjs + install-win.ps1 + 一键安装.bat + windows-app/
 *   - Prebuilt Antigravity 控制台.exe (x86_64 static PE32+, zero Visual Studio / Git required on target PC)
 *
 * Options:
 *   --with-local-user   Bundle ~/.gemini/antigravity/workbench-theme/user/* into archive user/
 *                       without modifying repository tracked user/ defaults
 *   --skip-build        Reuse existing dist/Antigravity 控制台.exe instead of rebuilding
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

const args = process.argv.slice(2);
const withLocalUser = args.includes('--with-local-user');
const skipBuild = args.includes('--skip-build');

const APP_EXE_NAME = 'Antigravity 控制台.exe';
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
const version = pkg.version || '1.4.0';
const bundleName = `antigravity-workbench-windows-x64-v${version}`;
const distDir = path.join(ROOT_DIR, 'dist');
const distExePath = path.join(distDir, APP_EXE_NAME);
const outZipPath = path.join(distDir, `${bundleName}.zip`);

const manifest = buildManifest(ROOT_DIR);
const preCheck = verifyCoreIntegrity(ROOT_DIR);
if (!preCheck.ok) {
  console.error('[ERROR] Core manifest integrity failed before packaging:', JSON.stringify(preCheck.modified));
  process.exit(1);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-win-release-'));
const stageDir = path.join(tmpDir, bundleName);
const verifyDir = path.join(tmpDir, 'verify');
const releaseExeSource = skipBuild ? distExePath : path.join(tmpDir, 'built-app', APP_EXE_NAME);

function copyRecursive(src, dest) {
  const st = fs.lstatSync(src);
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      if (entry === '.DS_Store') continue;
      copyRecursive(path.join(src, entry), path.join(dest, entry));
    }
  } else if (st.isFile()) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

function normalizeWindowsTextFile(filePath, { bom = false } = {}) {
  const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  const crlf = raw.replace(/\r?\n/g, '\r\n');
  const prefix = bom ? Buffer.from([0xef, 0xbb, 0xbf]) : Buffer.alloc(0);
  fs.writeFileSync(filePath, Buffer.concat([prefix, Buffer.from(crlf, 'utf8')]));
}

function verifyPe64Gui(exePath) {
  const buf = fs.readFileSync(exePath);
  if (buf.length < 0x100 || buf[0] !== 0x4d || buf[1] !== 0x5a) {
    throw new Error(`Invalid MZ signature in ${exePath}`);
  }
  const peOff = buf.readUInt32LE(0x3c);
  if (peOff + 0x60 > buf.length || buf.toString('ascii', peOff, peOff + 4) !== 'PE\0\0') {
    throw new Error(`Invalid PE header in ${exePath}`);
  }
  const machine = buf.readUInt16LE(peOff + 4);
  if (machine !== 0x8664) {
    throw new Error(`Expected x86-64 machine (0x8664), got 0x${machine.toString(16)}`);
  }
  const optMagic = buf.readUInt16LE(peOff + 24);
  if (optMagic !== 0x20b) {
    throw new Error(`Expected PE32+ optional header (0x20b), got 0x${optMagic.toString(16)}`);
  }
  const subsystem = buf.readUInt16LE(peOff + 24 + 68);
  if (subsystem !== 2) {
    throw new Error(`Expected Windows GUI subsystem (2), got ${subsystem}`);
  }
  return { bytes: buf.length, machine: 'x86_64', format: 'PE32+', subsystem: 'WINDOWS_GUI' };
}

try {
  if (!skipBuild) {
    execFileSync(
      process.execPath,
      [
        path.join(__dirname, 'build-app.mjs'),
        '--default-workspace',
        '%USERPROFILE%\\.gemini\\antigravity\\workbench-source',
        '--out',
        releaseExeSource
      ],
      { cwd: ROOT_DIR, stdio: 'inherit' }
    );
  }

  if (!fs.existsSync(releaseExeSource)) {
    throw new Error(`Missing built Windows executable: ${releaseExeSource}`);
  }

  fs.mkdirSync(stageDir, { recursive: true });

  const includeItems = [
    'LICENSE',
    'package.json',
    'AGENTS.md',
    'README.md',
    'install.mjs',
    'install-win.ps1',
    '一键安装.bat',
    'core',
    'user',
    'windows-app'
  ];

  for (const item of includeItems) {
    const src = path.join(ROOT_DIR, item);
    if (!fs.existsSync(src)) continue;
    copyRecursive(src, path.join(stageDir, item));
  }

  // Ensure Windows PowerShell 5.1 reads UTF-8 Chinese cleanly (UTF-8 BOM + CRLF),
  // and cmd.exe reads 一键安装.bat cleanly (NO BOM + CRLF).
  normalizeWindowsTextFile(path.join(stageDir, 'install-win.ps1'), { bom: true });
  normalizeWindowsTextFile(path.join(stageDir, '一键安装.bat'), { bom: false });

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

  const stageExePath = path.join(stageDir, APP_EXE_NAME);
  fs.copyFileSync(releaseExeSource, stageExePath);

  fs.mkdirSync(distDir, { recursive: true });
  fs.rmSync(outZipPath, { force: true });

  if (process.platform === 'win32') {
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `Compress-Archive -LiteralPath '${stageDir.replace(/'/g, "''")}' -DestinationPath '${outZipPath.replace(/'/g, "''")}' -Force`
      ],
      { stdio: 'inherit', windowsHide: true }
    );
  } else {
    execFileSync('zip', ['-r', '-q', outZipPath, bundleName, '-x', '*.DS_Store'], {
      cwd: tmpDir,
      stdio: 'inherit'
    });
  }

  // Round-trip verification: unpack zip, verify core SHA-256, PE32+ GUI exe, and script encodings
  fs.mkdirSync(verifyDir, { recursive: true });
  if (process.platform === 'win32') {
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `Expand-Archive -LiteralPath '${outZipPath.replace(/'/g, "''")}' -DestinationPath '${verifyDir.replace(/'/g, "''")}' -Force`
      ],
      { stdio: 'inherit', windowsHide: true }
    );
  } else {
    execFileSync('unzip', ['-q', outZipPath, '-d', verifyDir], { stdio: 'inherit' });
  }

  const unpackedRoot = path.join(verifyDir, bundleName);
  const integrity = verifyCoreIntegrity(unpackedRoot);
  if (!integrity.ok) {
    throw new Error(`Unpacked archive core integrity check failed: ${JSON.stringify(integrity.modified)}`);
  }

  const peInfo = verifyPe64Gui(path.join(unpackedRoot, APP_EXE_NAME));

  const ps1Bytes = fs.readFileSync(path.join(unpackedRoot, 'install-win.ps1'));
  if (!(ps1Bytes[0] === 0xef && ps1Bytes[1] === 0xbb && ps1Bytes[2] === 0xbf)) {
    throw new Error('install-win.ps1 must have UTF-8 BOM for Windows PowerShell 5.1 compatibility');
  }
  const batBytes = fs.readFileSync(path.join(unpackedRoot, '一键安装.bat'));
  if (batBytes[0] === 0xef && batBytes[1] === 0xbb && batBytes[2] === 0xbf) {
    throw new Error('一键安装.bat must NOT have UTF-8 BOM (cmd.exe rejects BOM)');
  }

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
        exeVerified: peInfo
      },
      null,
      2
    )
  );
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
