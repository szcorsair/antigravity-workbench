#!/usr/bin/env node
/**
 * macos-app/build-app.mjs — Build Pure Status & Quick-Deploy macOS Control App
 *
 * Outputs:
 *   - dist/Antigravity 控制台.app
 *   - /Applications/Antigravity 控制台.app (unless --no-install is passed)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

if (process.platform !== 'darwin') {
  console.error('[ERROR] macOS Control App can only be built on macOS (darwin).');
  process.exit(1);
}

const args = process.argv.slice(2);
const skipInstall = args.includes('--no-install');
function getFlagValue(flag, fallback) {
  const idx = args.indexOf(flag);
  return idx !== -1 && idx + 1 < args.length ? args[idx + 1] : fallback;
}
const defaultWorkspacePath = getFlagValue('--default-workspace', ROOT_DIR);
const defaultGithubRepo = getFlagValue('--default-repo', 'szcorsair/antigravity-workbench');
const defaultGithubBranch = getFlagValue('--default-branch', 'main');

const APP_DISPLAY_NAME = 'Antigravity 控制台';
const EXEC_NAME = 'AntigravityControl';
const BUNDLE_ID = 'com.antigravity.workbench-control';
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
const APP_VERSION = pkg.version || '1.3.2';

const distDir = path.join(ROOT_DIR, 'dist');
const distAppPath = path.resolve(getFlagValue('--out', path.join(distDir, `${APP_DISPLAY_NAME}.app`)));
const contentsDir = path.join(distAppPath, 'Contents');
const macosDir = path.join(contentsDir, 'MacOS');
const resourcesDir = path.join(contentsDir, 'Resources');

const tmpBuildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-control-build-'));

function generateIcns(destIcnsPath) {
  const iconScript = path.join(tmpBuildDir, 'make_icon.swift');
  fs.writeFileSync(
    iconScript,
    `import AppKit
import CoreGraphics

import ImageIO

let output = URL(fileURLWithPath: CommandLine.arguments[1])
let sizes = [16, 32, 128, 256, 512]
let destination = CGImageDestinationCreateWithURL(output as CFURL, "com.apple.icns" as CFString, sizes.count * 2, nil)!

for size in sizes {
  for scale in [1, 2] {
    let px = size * scale
    let rep = NSBitmapImageRep(
        bitmapDataPlanes: nil,
        pixelsWide: px,
        pixelsHigh: px,
        bitsPerSample: 8,
        samplesPerPixel: 4,
        hasAlpha: true,
        isPlanar: false,
        colorSpaceName: .deviceRGB,
        bytesPerRow: 0,
        bitsPerPixel: 0
    )!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)
    let ctx = NSGraphicsContext.current!.cgContext
    let s = CGFloat(px)
    let pad = s * 0.09
    let rect = CGRect(x: pad, y: pad, width: s - pad * 2, height: s - pad * 2)
    let radius = s * 0.225

    let bgPath = CGPath(roundedRect: rect, cornerWidth: radius, cornerHeight: radius, transform: nil)
    ctx.saveGState()
    ctx.addPath(bgPath)
    ctx.clip()
    let colors = [
        CGColor(red: 0.11, green: 0.14, blue: 0.20, alpha: 1.0),
        CGColor(red: 0.16, green: 0.34, blue: 0.72, alpha: 1.0)
    ] as CFArray
    let space = CGColorSpaceCreateDeviceRGB()
    let grad = CGGradient(colorsSpace: space, colors: colors, locations: [0.0, 1.0])!
    ctx.drawLinearGradient(grad, start: CGPoint(x: 0, y: 0), end: CGPoint(x: s, y: s), options: [])
    ctx.restoreGState()

    // Outer subtle ring (matching token context ring aesthetic)
    let center = CGPoint(x: s * 0.5, y: s * 0.5)
    let ringRadius = s * 0.255
    ctx.setLineWidth(s * 0.068)
    ctx.setStrokeColor(CGColor(red: 1.0, green: 1.0, blue: 1.0, alpha: 0.18))
    ctx.addArc(center: center, radius: ringRadius, startAngle: 0, endAngle: .pi * 2, clockwise: false)
    ctx.strokePath()

    ctx.setLineCap(.round)
    ctx.setStrokeColor(CGColor(red: 0.36, green: 0.78, blue: 0.98, alpha: 1.0))
    ctx.addArc(center: center, radius: ringRadius, startAngle: .pi * 0.5, endAngle: -.pi * 0.85, clockwise: true)
    ctx.strokePath()

    // Center status pulse dot
    let dotR = s * 0.085
    ctx.setFillColor(CGColor(red: 0.30, green: 0.88, blue: 0.56, alpha: 1.0))
    ctx.fillEllipse(in: CGRect(x: center.x - dotR, y: center.y - dotR, width: dotR * 2, height: dotR * 2))

    NSGraphicsContext.restoreGraphicsState()
    let dpi = 72 * scale
    let properties = [kCGImagePropertyDPIWidth: dpi, kCGImagePropertyDPIHeight: dpi] as CFDictionary
    CGImageDestinationAddImage(destination, rep.cgImage!, properties)
  }
}
guard CGImageDestinationFinalize(destination) else { fatalError("生成 AppIcon.icns 失败") }
`,
    'utf8'
  );
  execFileSync('/usr/bin/swift', [iconScript, destIcnsPath], { stdio: 'inherit' });
}

try {
  fs.rmSync(distAppPath, { recursive: true, force: true });
  fs.mkdirSync(macosDir, { recursive: true });
  fs.mkdirSync(resourcesDir, { recursive: true });

  const bootstrapScriptPath = path.join(ROOT_DIR, 'core', 'installer', 'bootstrap-sync.mjs');
  const bootstrapScriptBase64 = fs.readFileSync(bootstrapScriptPath).toString('base64');
  const nodeInstaller = fs.readFileSync(path.join(ROOT_DIR, 'install-mac.sh'), 'utf8')
    .match(/^native_arch\(\) \{[\s\S]*?(?=^install_private_node\(\))/m)?.[0];
  if (!nodeInstaller) throw new Error('缺少 macOS Node.js 下载与解压函数');
  const buildConfigSwift = path.join(tmpBuildDir, 'BuildConfig.swift');
  fs.writeFileSync(
    buildConfigSwift,
    `enum BuildConfig {
    static let nodeInstaller = ${JSON.stringify(nodeInstaller)}
    static let appVersion = ${JSON.stringify(APP_VERSION)}
    static let defaultWorkspacePath = ${JSON.stringify(defaultWorkspacePath)}
    static let defaultGithubRepo = ${JSON.stringify(defaultGithubRepo)}
    static let defaultGithubBranch = ${JSON.stringify(defaultGithubBranch)}
    static let bootstrapScriptBase64 = ${JSON.stringify(bootstrapScriptBase64)}
}
`,
    'utf8'
  );

  const mainSwift = path.join(__dirname, 'main.swift');
  const binOut = path.join(macosDir, EXEC_NAME);

  execFileSync(
    '/usr/bin/swiftc',
    [
      '-O',
      '-parse-as-library',
      '-target',
      'arm64-apple-macosx13.0',
      buildConfigSwift,
      mainSwift,
      '-o',
      binOut
    ],
    { stdio: 'inherit' }
  );
  fs.chmodSync(binOut, 0o755);

  const icnsPath = path.join(resourcesDir, 'AppIcon.icns');
  generateIcns(icnsPath);

  const infoPlist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleDevelopmentRegion</key>
    <string>zh_CN</string>
    <key>CFBundleDisplayName</key>
    <string>${APP_DISPLAY_NAME}</string>
    <key>CFBundleExecutable</key>
    <string>${EXEC_NAME}</string>
    <key>CFBundleIconFile</key>
    <string>AppIcon</string>
    <key>CFBundleIdentifier</key>
    <string>${BUNDLE_ID}</string>
    <key>CFBundleInfoDictionaryVersion</key>
    <string>6.0</string>
    <key>CFBundleName</key>
    <string>${APP_DISPLAY_NAME}</string>
    <key>CFBundlePackageType</key>
    <string>APPL</string>
    <key>CFBundleShortVersionString</key>
    <string>${APP_VERSION}</string>
    <key>CFBundleVersion</key>
    <string>${APP_VERSION}</string>
    <key>LSMinimumSystemVersion</key>
    <string>13.0</string>
    <key>NSHighResolutionCapable</key>
    <true/>
</dict>
</plist>
`;
  fs.writeFileSync(path.join(contentsDir, 'Info.plist'), infoPlist, 'utf8');

  execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', distAppPath], { stdio: 'inherit' });

  let installedAppPath = null;
  if (!skipInstall) {
    const appsDir = fs.existsSync('/Applications') ? '/Applications' : path.join(os.homedir(), 'Applications');
    const destApp = path.join(appsDir, `${APP_DISPLAY_NAME}.app`);
    fs.rmSync(destApp, { recursive: true, force: true });
    execFileSync('/usr/bin/ditto', [distAppPath, destApp], { stdio: 'inherit' });
    installedAppPath = destApp;
  }

  console.log(
    JSON.stringify(
      {
        ok: true,
        distAppPath,
        installedAppPath,
        defaultWorkspacePath
      },
      null,
      2
    )
  );
} finally {
  fs.rmSync(tmpBuildDir, { recursive: true, force: true });
}
