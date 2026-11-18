'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { Script } = require('node:vm');
const { localizeRendererSelectors } = require('./renderer.cjs');

const VERSION = '2.33.0';
const LOCALIZATION_START = '/* --- ANTIGRAVITY CHINESE LOCALIZATION START --- */';
const LOCALIZATION_END = '/* --- ANTIGRAVITY CHINESE LOCALIZATION END --- */';
const WORKBENCH_MARKER = '/* ANTIGRAVITY_WORKBENCH_HUB */';
const LOCK_CHECK = [
  'const gotTheLock = electron_1.app.requestSingleInstanceLock();',
  'if (!gotTheLock) {',
  '    electron_1.app.quit();',
  '    process.exit(0);',
  '}',
].join('\n');
const ASAR_HASH_KEY = ':ElectronAsarIntegrity:Resources/app.asar:hash';

function plist(action, key, file, value = '') {
  const command = [action, key, value].filter(Boolean).join(' ');
  return execFileSync('/usr/libexec/PlistBuddy', ['-c', command, file], { encoding: 'utf8' }).trim();
}

function archiveVersion(layout) {
  return JSON.parse(layout.files.get('package.json').body.toString('utf8')).version;
}

function chooseBaseline(current, backup, readAsarLayout) {
  const layout = readAsarLayout(current);
  if (archiveVersion(layout) !== VERSION) {
    throw new Error(`当前仅验证 Antigravity ${VERSION}。`);
  }
  const main = layout.files.get('dist/main.js').body.toString('utf8');
  if (main.includes(WORKBENCH_MARKER) || main.includes('/* AGY_KIT_STARTUP_HOOK_')) {
    throw new Error('请选择官方客户端或只安装了 qqxpee 汉化的客户端。');
  }

  if (!layout.files.get('dist/preload.js').body.includes(LOCALIZATION_START)) return current;
  if (!fs.existsSync(backup)) throw new Error('现有汉化缺少 app.asar.bak，请提供同版本的官方应用。');
  const original = readAsarLayout(backup);
  const originalPreload = original.files.get('dist/preload.js').body;
  const originalMain = original.files.get('dist/main.js').body;
  if (archiveVersion(original) !== VERSION || originalPreload.includes(LOCALIZATION_START)
      || originalMain.includes(WORKBENCH_MARKER) || originalMain.includes('/* AGY_KIT_STARTUP_HOOK_')) {
    throw new Error('现有汉化备份与预期不符，请提供同版本的官方应用。');
  }
  return backup;
}

function loadSource(directory, file, label) {
  const location = path.resolve(directory, file);
  if (!fs.existsSync(location)) throw new Error(`找不到${label}文件：${location}。请按 README 准备上游源码。`);
  return require(location);
}

function buildArchive(bundle, options) {
  const resources = path.join(bundle, 'Contents', 'Resources');
  const asar = path.join(resources, 'app.asar');
  const info = path.join(bundle, 'Contents', 'Info.plist');
  const backup = `${asar}.bak`;
  const { getHeaderHash } = loadSource(options.kit, 'src/asar-engine.js', 'agy-kit');
  const { readAsarLayout, patchAsarArchive, validateAsarCandidate } =
    loadSource(options.localization, 'src/asar_patcher.js', '汉化');
  const patches = loadSource(options.localization, 'src/main_patches.js', '汉化');
  const rendererSource = loadSource(options.kit, 'src/renderer-source.js', 'agy-kit');

  if (plist('Print', ':CFBundleShortVersionString', info) !== VERSION ||
      plist('Print', ASAR_HASH_KEY, info) !== getHeaderHash(asar)) {
    throw new Error(`应用版本或 ASAR 校验不匹配，请提供 Antigravity ${VERSION}。`);
  }

  const baseline = chooseBaseline(asar, backup, readAsarLayout);
  const useTraditional = Boolean(options.tw);
  // The upstream generator selects its dictionary from argv when it loads.
  const generator = path.resolve(options.localization, 'localization_engine.js');
  const translationArgs = ['-e', 'process.stdout.write(require(process.argv[1]).generateJs())', '--', generator];
  if (useTraditional) translationArgs.push('--tw');
  const translation = execFileSync(process.execPath, translationArgs, { encoding: 'utf8' });
  const hook = fs.readFileSync(path.join(__dirname, 'hub-hook.js'), 'utf8');
  const modifiers = new Map(patches.MAIN_PROCESS_PATCH_TARGETS.map(file => [
    file, source => patches.patchMainProcessModule(file, source, useTraditional),
  ]));
  modifiers.set('dist/main.js', source => {
    const localized = patches.patchMainProcessModule('dist/main.js', source, useTraditional);
    const index = localized.indexOf(LOCK_CHECK);
    if (index < 0 || localized.indexOf(LOCK_CHECK, index + 1) >= 0) {
      throw new Error('Antigravity 主进程入口已变化，无法挂载增强功能。');
    }
    const end = index + LOCK_CHECK.length;
    return localized.slice(0, end) + `\n${WORKBENCH_MARKER}\n${hook}` + localized.slice(end);
  });
  modifiers.set('dist/preload.js', source =>
    patches.patchPreloadJs(source, translation, LOCALIZATION_START, LOCALIZATION_END));
  modifiers.set('dist/utils.js', source =>
    patches.patchUtilsJs(source, LOCALIZATION_START, LOCALIZATION_END));
  for (const [file, transform] of [
    ['menu', patches.patchMenuJs], ['tray', patches.patchTrayJs], ['updater', patches.patchUpdaterJs],
  ]) {
    modifiers.set(`dist/${file}.js`, source => transform(source, useTraditional));
  }

  const candidate = path.join(resources, 'app.asar.workbench');
  const modified = patchAsarArchive(baseline, candidate, modifiers);
  validateAsarCandidate(baseline, candidate, LOCALIZATION_START);
  if (!modified.get('dist/main.js')?.includes(WORKBENCH_MARKER)) {
    throw new Error('候选 ASAR 缺少 Workbench 启动入口。');
  }
  for (const [filename, content] of modified) new Script(content.toString('utf8'), { filename });

  const runtime = path.join(resources, 'workbench');
  fs.mkdirSync(runtime);
  const renderer = localizeRendererSelectors(rendererSource());
  new Script(renderer, { filename: 'renderer.js' });
  fs.writeFileSync(path.join(runtime, 'renderer.js'), renderer);
  for (const file of ['backend-service.js', 'history-store.js', 'settings-store.js']) {
    const source = fs.readFileSync(path.resolve(options.kit, 'src', file), 'utf8');
    new Script(source, { filename: file });
    fs.writeFileSync(path.join(runtime, file), source);
  }

  const hash = getHeaderHash(candidate);
  fs.renameSync(candidate, asar);
  fs.rmSync(backup, { force: true });
  plist('Set', ASAR_HASH_KEY, info, hash);
  if (plist('Print', ASAR_HASH_KEY, info) !== hash) throw new Error('无法写入 ASAR 完整性校验。');
  return hash;
}

function build(options) {
  if (process.platform !== 'darwin') throw new Error('此构建工具需要 macOS。');
  for (const [directory, file, label] of [
    [options.localization, 'localization_engine.js', '汉化'],
    [options.kit, 'src/renderer-source.js', 'agy-kit'],
  ]) {
    if (!fs.existsSync(path.resolve(directory, file))) {
      throw new Error(`找不到${label}源码：${directory}。请按 README 准备上游源码。`);
    }
  }
  const source = fs.realpathSync(options.app);
  const requested = path.resolve(options.output);
  if (!requested.endsWith('.app')) throw new Error('输出路径必须以 .app 结尾。');
  let ancestor = path.dirname(requested);
  while (!fs.existsSync(ancestor)) ancestor = path.dirname(ancestor);
  const output = path.join(fs.realpathSync(ancestor), path.relative(ancestor, requested));
  if (output === source || output.startsWith(source + path.sep)
      || fs.lstatSync(output, { throwIfNoEntry: false })) {
    throw new Error(`输出路径已存在或位于原应用内：${output}`);
  }

  const parent = path.dirname(output);
  fs.mkdirSync(parent, { recursive: true });
  const stage = fs.mkdtempSync(path.join(parent, '.workbench-'));
  const bundle = path.join(stage, path.basename(output));
  try {
    execFileSync('/usr/bin/ditto', [source, bundle]);
    const hash = buildArchive(bundle, options);
    execFileSync('/usr/bin/codesign', ['--force', '--deep', '--sign', '-', bundle]);
    execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', bundle]);
    fs.renameSync(bundle, output);
    return { output, version: VERSION, hash };
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

module.exports = { build };
