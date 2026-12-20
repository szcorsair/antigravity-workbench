#!/usr/bin/env node
/**
 * windows-app/build-app.mjs — Build Pure Status & Quick-Deploy Windows x64 Control App (.exe)
 *
 * Cross-compiles on macOS/Linux (via MinGW-w64) or natively on Windows (via MinGW-w64)
 * with static C/C++ runtimes (zero external DLL dependencies, zero UAC elevation,
 * PerMonitorV2 DPI manifest, and multi-resolution embedded AppIcon.ico).
 *
 * Outputs:
 *   - dist/Antigravity 控制台.exe (or custom --out path)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { writeIcoFile } from './icon-gen.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

const args = process.argv.slice(2);
function getFlagValue(flag, fallback) {
  const idx = args.indexOf(flag);
  return idx !== -1 && idx + 1 < args.length ? args[idx + 1] : fallback;
}

const APP_DISPLAY_NAME = 'Antigravity 控制台';
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
const APP_VERSION = pkg.version || '1.4.0';
const versionParts = APP_VERSION.split('.').map((n) => parseInt(n, 10) || 0);
while (versionParts.length < 4) versionParts.push(0);
const rcFileVersion = versionParts.slice(0, 4).join(',');
const rcVersionStr = versionParts.slice(0, 4).join('.');

const defaultWorkspacePath = getFlagValue(
  '--default-workspace',
  '%USERPROFILE%\\.gemini\\antigravity\\workbench-source'
);
const defaultGithubRepo = getFlagValue('--default-repo', 'szcorsair/antigravity-workbench');
const defaultGithubBranch = getFlagValue('--default-branch', 'main');
const distDir = path.join(ROOT_DIR, 'dist');
const outExePath = path.resolve(getFlagValue('--out', path.join(distDir, `${APP_DISPLAY_NAME}.exe`)));

function findTool(candidates) {
  for (const name of candidates) {
    const res = spawnSync(process.platform === 'win32' ? 'where' : 'which', [name], {
      encoding: 'utf8',
      windowsHide: true
    });
    if (res.status === 0 && res.stdout && res.stdout.trim()) {
      return res.stdout.trim().split(/\r?\n/)[0].trim();
    }
  }
  return '';
}

const gxx = findTool(
  process.platform === 'win32'
    ? ['x86_64-w64-mingw32-g++.exe', 'g++.exe']
    : ['x86_64-w64-mingw32-g++']
);
const windres = findTool(
  process.platform === 'win32'
    ? ['x86_64-w64-mingw32-windres.exe', 'windres.exe']
    : ['x86_64-w64-mingw32-windres']
);

if (!gxx || !windres) {
  console.error(
    '[ERROR] MinGW-w64 toolchain not found (need x86_64-w64-mingw32-g++ and x86_64-w64-mingw32-windres). On macOS install via: brew install mingw-w64'
  );
  process.exit(1);
}

const tmpBuildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-win-control-build-'));

try {
  fs.mkdirSync(path.dirname(outExePath), { recursive: true });

  // 1. Generate BuildConfig header with default workspace, GitHub repo/branch & cold-start bootstrapper bytes
  const bootstrapBytes = fs.readFileSync(path.join(ROOT_DIR, 'core', 'installer', 'bootstrap-sync.mjs'));
  const byteLines = [];
  for (let i = 0; i < bootstrapBytes.length; i += 24) {
    const chunk = [];
    for (let j = i; j < Math.min(i + 24, bootstrapBytes.length); j++) {
      chunk.push('0x' + bootstrapBytes[j].toString(16).padStart(2, '0'));
    }
    byteLines.push('    ' + chunk.join(', '));
  }
  const expandNode = fs.readFileSync(path.join(ROOT_DIR, 'install-win.ps1'), 'utf8')
    .match(/^function Expand-NodeArchive \{[\s\S]*?^}/m)?.[0];
  if (!expandNode) throw new Error('缺少 Windows Node.js 安全解压函数');
  const buildConfigHpp = path.join(tmpBuildDir, 'build_config.hpp');
  fs.writeFileSync(
    buildConfigHpp,
    `#pragma once
#include <cstddef>
namespace ag_control {
inline constexpr const char* kExpandNodeArchive = ${JSON.stringify(expandNode)};
inline constexpr const char* kAppVersion = ${JSON.stringify(APP_VERSION)};
inline constexpr const char* kDefaultWorkspacePath = ${JSON.stringify(defaultWorkspacePath)};
inline constexpr const char* kDefaultGithubRepo = ${JSON.stringify(defaultGithubRepo)};
inline constexpr const char* kDefaultGithubBranch = ${JSON.stringify(defaultGithubBranch)};
inline constexpr unsigned char kBootstrapScriptBytes[] = {
${byteLines.join(',\n')}
};
inline constexpr size_t kBootstrapScriptLen = sizeof(kBootstrapScriptBytes);
}
`,
    'utf8'
  );

  // 2. Generate multi-resolution Windows AppIcon.ico
  const icoPath = path.join(tmpBuildDir, 'AppIcon.ico');
  writeIcoFile(icoPath);

  // 3. Copy app.manifest & generate Win32 resource script (.rc)
  const manifestDst = path.join(tmpBuildDir, 'app.manifest');
  fs.copyFileSync(path.join(__dirname, 'app.manifest'), manifestDst);

  const rcPath = path.join(tmpBuildDir, 'resources.rc');
  const rcContent = `#include <winver.h>
1 ICON "AppIcon.ico"
1 24 "app.manifest"

VS_VERSION_INFO VERSIONINFO
FILEVERSION ${rcFileVersion}
PRODUCTVERSION ${rcFileVersion}
FILEFLAGSMASK 0x3fL
FILEFLAGS 0x0L
FILEOS VOS_NT_WINDOWS32
FILETYPE VFT_APP
FILESUBTYPE VFT2_UNKNOWN
BEGIN
    BLOCK "StringFileInfo"
    BEGIN
        BLOCK "080404B0"
        BEGIN
            VALUE "CompanyName", "Antigravity Workbench Theme"
            VALUE "FileDescription", "Antigravity Workbench Status & Quick-Deploy Control Panel"
            VALUE "FileVersion", "${rcVersionStr}"
            VALUE "InternalName", "AntigravityControl"
            VALUE "OriginalFilename", "AntigravityControl.exe"
            VALUE "ProductName", "Antigravity Workbench Control"
            VALUE "ProductVersion", "${APP_VERSION}"
        END
    END
    BLOCK "VarFileInfo"
    BEGIN
        VALUE "Translation", 0x0804, 1200
    END
END
`;
  fs.writeFileSync(rcPath, rcContent, 'utf8');

  const resObjPath = path.join(tmpBuildDir, 'resources.o');
  execFileSync(windres, ['-I', tmpBuildDir, '-i', rcPath, '-O', 'coff', '-o', resObjPath], {
    cwd: tmpBuildDir,
    stdio: 'inherit'
  });

  // 4. Compile static x86_64 Windows GUI binary (zero external DLL dependencies)
  const mainCpp = path.join(__dirname, 'main.cpp');
  execFileSync(
    gxx,
    [
      '-std=c++20',
      '-O2',
      '-s',
      '-Wall',
      '-Wextra',
      '-Wno-missing-field-initializers',
      '-finput-charset=UTF-8',
      '-fexec-charset=UTF-8',
      '-DUNICODE',
      '-D_UNICODE',
      '-I',
      tmpBuildDir,
      '-I',
      __dirname,
      mainCpp,
      resObjPath,
      '-o',
      outExePath,
      '-mwindows',
      '-municode',
      '-static',
      '-static-libgcc',
      '-static-libstdc++',
      '-lwinhttp',
      '-lbcrypt',
      '-lgdiplus',
      '-lcomctl32',
      '-lole32',
      '-luuid',
      '-lshell32',
      '-ladvapi32',
      '-luser32',
      '-lgdi32',
      '-ldwmapi'
    ],
    { stdio: 'inherit' }
  );

  // 5. Verify PE header & check zero non-system MinGW DLL imports
  const stat = fs.statSync(outExePath);
  const head = fs.readFileSync(outExePath).subarray(0, 2);
  if (head[0] !== 0x4d || head[1] !== 0x5a) {
    throw new Error('Compiled binary does not start with valid MZ PE signature');
  }

  let importedDlls = [];
  const objdump = findTool(['x86_64-w64-mingw32-objdump', 'objdump']);
  if (objdump) {
    const dump = spawnSync(objdump, ['-p', outExePath], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
    if (dump.status === 0 && dump.stdout) {
      for (const m of dump.stdout.matchAll(/DLL Name:\s*(\S+)/gi)) {
        importedDlls.push(m[1]);
      }
      const forbidden = importedDlls.filter((d) => /libgcc|libstdc\+\+|libwinpthread/i.test(d));
      if (forbidden.length > 0) {
        throw new Error(`Binary still dynamically links MinGW runtime DLLs: ${forbidden.join(', ')}`);
      }
    }
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        outExePath,
        bytes: stat.size,
        version: APP_VERSION,
        defaultWorkspacePath,
        importedDlls
      },
      null,
      2
    )
  );
} finally {
  fs.rmSync(tmpBuildDir, { recursive: true, force: true });
}
