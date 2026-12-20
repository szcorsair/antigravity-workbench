#!/usr/bin/env node
/**
 * windows-app/pack-release.mjs — Build Clean Single-File Windows x64 Control App (.exe)
 *
 * Produces:
 *   dist/Antigravity-Workbench-x64-v<version>.exe
 *
 * Single zero-dependency static PE32+ executable:
 *   - Embeds cold-start GitHub bootstrapper + 5-minute auto-sync + one-click self-install
 *   - No ZIP extraction, no .bat/.ps1 scripts, no Visual Studio / Git required on target PC
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { upsertSha256SumsFile } from '../core/installer/console-update.mjs';
import { buildManifest, verifyCoreIntegrity } from '../core/installer/manifest.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

const args = process.argv.slice(2);
const skipBuild = args.includes('--skip-build');

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
const version = pkg.version || '1.5.0';
const distDir = path.join(ROOT_DIR, 'dist');
const distDefaultExePath = path.join(distDir, 'Antigravity 控制台.exe');
const outExePath = path.join(distDir, `Antigravity-Workbench-x64-v${version}.exe`);

const manifest = buildManifest(ROOT_DIR);
const preCheck = verifyCoreIntegrity(ROOT_DIR);
if (!preCheck.ok) {
  console.error('[ERROR] Core manifest integrity failed before packaging:', JSON.stringify(preCheck.modified));
  process.exit(1);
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

function verifyNoMinGwDllImports(exePath) {
  const candidates = ['x86_64-w64-mingw32-objdump', 'objdump'];
  for (const bin of candidates) {
    const which = spawnSync(process.platform === 'win32' ? 'where' : 'which', [bin], {
      encoding: 'utf8',
      windowsHide: true
    });
    if (which.status !== 0 || !which.stdout.trim()) continue;
    const dump = spawnSync(bin, ['-p', exePath], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
    if (dump.status !== 0 || !dump.stdout) continue;
    const imported = [];
    for (const m of dump.stdout.matchAll(/DLL Name:\s*(\S+)/gi)) {
      imported.push(m[1]);
    }
    const forbidden = imported.filter((d) => /libgcc|libstdc\+\+|libwinpthread/i.test(d));
    if (forbidden.length > 0) {
      throw new Error(`Binary still dynamically links MinGW runtime DLLs: ${forbidden.join(', ')}`);
    }
    return imported;
  }
  return [];
}

fs.mkdirSync(distDir, { recursive: true });

if (skipBuild) {
  if (!fs.existsSync(distDefaultExePath)) {
    throw new Error(`--skip-build specified, but missing built Windows executable: ${distDefaultExePath}`);
  }
  fs.copyFileSync(distDefaultExePath, outExePath);
} else {
  execFileSync(
    process.execPath,
    [
      path.join(__dirname, 'build-app.mjs'),
      '--default-workspace',
      '%USERPROFILE%\\.gemini\\antigravity\\workbench-source',
      '--out',
      outExePath
    ],
    { cwd: ROOT_DIR, stdio: 'inherit' }
  );
}

const peInfo = verifyPe64Gui(outExePath);
const importedDlls = verifyNoMinGwDllImports(outExePath);
const exeSha256 = crypto.createHash('sha256').update(fs.readFileSync(outExePath)).digest('hex');
const checksumsPath = upsertSha256SumsFile(
  path.join(distDir, `SHA256SUMS-v${version}.txt`), path.basename(outExePath), exeSha256
);

console.log(
  JSON.stringify(
    {
      ok: true,
      exePath: outExePath,
      bytes: peInfo.bytes,
      sha256: exeSha256,
      checksumsPath,
      version: manifest.version,
      exeVerified: peInfo,
      importedDllsCount: importedDlls.length
    },
    null,
    2
  )
);
