#!/usr/bin/env node
/**
 * antigravity-codex-theme · Cross-Platform Installer, Relaunch, Doctor, Verify & Rollback CLI
 *
 * Subcommands:
 *   node install.mjs status       [--channel auto|stable|insiders] [--target-dir <dir>]
 *   node install.mjs sync         [--repo owner/repo] [--branch main] [--workspace <dir>] [--target-dir <dir>] [--check-only] [--force] [--no-deploy] [--allow-git-workspace]
 *   node install.mjs install      [--channel auto|stable|insiders] [--preset codex-pure-white|codex-dark] [--only <features>] [--without <features>] [--minimal] [--with-launcher] [--target-dir <dir>] [--sync-user]
 *   node install.mjs update-console [--check-only|--prepare|--apply] --current-version <ver> [--repo <owner/repo>] [--app-path <path>] [--pid <pid>] [--updates-dir <dir>]
 *   node install.mjs update-client [--check-only] [--no-relaunch] [--reinstall] [--force] [--target-dir <dir>]
 *   node install.mjs relaunch     [--channel auto|stable|insiders] [--force] [--target-dir <dir>]
 *   node install.mjs doctor       [--channel auto|stable|insiders] [--target-dir <dir>]
 *   node install.mjs verify       [--safe-mode] [--channel auto|stable|insiders] [--target-dir <dir>]
 *   node install.mjs rollback     [--target-dir <dir>]
 *   node install.mjs uninstall    [--target-dir <dir>]
 *   node install.mjs sparse-paths [--only <features>] [--without <features>] [--json]
 *   node install.mjs build-manifest
 *   node install.mjs pack
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  stripUtf8Bom,
  EDITABLE_MODULE_KEYS,
  normalizeTelemetryLayout,
  normalizeTelemetrySpeedView,
  normalizeTelemetryQuotaDisplay
} from './core/shared.mjs';
import {
  sha256File,
  buildManifest,
  verifyCoreIntegrity,
  compareWorkspaceWithTarget,
  buildDistZip
} from './core/installer/manifest.mjs';
import { checkConsoleUpdate, prepareConsoleUpdate, applyConsoleUpdate } from './core/installer/console-update.mjs';
import { updateOfficialClient } from './core/installer/client-update.mjs';
import { detectEnvironment, inspectLiveWindow } from './core/installer/env.mjs';
import {
  ensureCdpLaunchers,
  removeCdpLaunchers,
  relaunchAntigravityWithCdp
} from './core/installer/cdp-launch.mjs';
import {
  parseFeatureSelection,
  getSparseCheckoutPaths,
  getExcludedCoreRelPaths
} from './core/installer/features.mjs';
import {
  SERVICE_IDS,
  registerSystemService,
  restartSystemService,
  inspectSystemService,
  uninstallSystemService
} from './core/installer/service.mjs';
import {
  copyUserTemplates,
  DEFAULT_GITHUB_REPO,
  DEFAULT_GITHUB_BRANCH,
  readGithubSyncSummary,
  syncWorkspaceFromGithub
} from './core/installer/github-sync.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const args = process.argv.slice(2);
const subcommand = args.find((a) => !a.startsWith('-')) || 'help';
const hasFlag = (f) => args.some((a) => a === f || a.startsWith(f + '='));
function getArg(flag, fallback = null) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag && i + 1 < args.length) return args[i + 1];
    if (args[i].startsWith(flag + '=')) return args[i].slice(flag.length + 1);
  }
  return fallback;
}

function resolveDefaultTargetDir() {
  const installed = path.join(os.homedir(), '.gemini', 'antigravity', SERVICE_IDS.installDirName);
  if (fs.existsSync(path.join(installed, 'core', 'daemon.mjs'))) {
    return installed;
  }
  return __dirname;
}

function copyDirRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const item of fs.readdirSync(src)) {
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

function resolveLauncherMode(env) {
  if (process.platform === 'darwin') {
    return env.launcherInstalled ? 'optional-launcher-app' : 'single-icon-m2-relay';
  }
  if (process.platform === 'win32') return 'in-place-lnk';
  return 'desktop-entry';
}

function stopRunningDaemonProcessesFromInstall(realDaemon) {
  spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', realDaemon, '--once'], {
    stdio: 'inherit'
  });
}

async function runDoctor() {
  const channel = getArg('--channel', 'auto');
  const targetDir = path.resolve(getArg('--target-dir', resolveDefaultTargetDir()));
  const env = await detectEnvironment(channel);
  const integrity = verifyCoreIntegrity(targetDir);
  const live = await inspectLiveWindow(env);
  const githubSync = readGithubSyncSummary(__dirname);

  const cdpMissingFlag = !live.reachable && env.cdpStatus === 'missing_opt_in_flag';
  const remediation = cdpMissingFlag ? `node ${JSON.stringify(path.join(targetDir, 'install.mjs'))} relaunch` : null;

  const report = {
    ok: Boolean(env.nodeMinOk && integrity.ok && !cdpMissingFlag),
    node: {
      version: env.nodeVer,
      execPath: process.execPath,
      tier: env.tier
    },
    antigravity: {
      channel: env.channel,
      appExists: env.appExists,
      appVersion: env.appVersion,
      cdpStatus: live.reachable ? 'ready' : env.cdpStatus,
      launcherMode: resolveLauncherMode(env),
      launcherInstalled: env.launcherInstalled,
      runningProcesses: env.runningProcesses,
      remediation,
      portFile: env.portFile,
      portFileExists: env.portFileExists,
      channels: env.channels
    },
    coreIntegrity: {
      targetDir,
      clean: integrity.ok,
      modifiedFiles: integrity.modified
    },
    liveWindow: live
  };

  console.log(JSON.stringify(report, null, 2));
  if (!env.nodeMinOk) {
    console.error('\n[ERROR] Node.js >= 22.13.0 is required. Current:', env.nodeVer);
    process.exit(1);
  }
}

async function runStatus() {
  const channel = getArg('--channel', 'auto');
  const defaultTarget = path.join(os.homedir(), '.gemini', 'antigravity', SERVICE_IDS.installDirName);
  const targetDir = path.resolve(getArg('--target-dir', defaultTarget));

  const env = await detectEnvironment(channel);
  const daemon = inspectSystemService(targetDir);
  const deployment = compareWorkspaceWithTarget(__dirname, targetDir);
  const integrity = deployment.installed
    ? verifyCoreIntegrity(targetDir)
    : { ok: false, reason: 'not_installed', modified: [] };
  const live = await inspectLiveWindow(env);
  const githubSync = readGithubSyncSummary(__dirname);

  let configEnabled = null;
  const userConfigPath = path.join(targetDir, 'user', 'config.json');
  if (fs.existsSync(userConfigPath)) {
    try {
      const cfg = JSON.parse(stripUtf8Bom(fs.readFileSync(userConfigPath, 'utf8')));
      configEnabled = cfg.enabled !== false;
    } catch {}
  }

  const cdpStatus = live.reachable ? 'ready' : env.cdpStatus;
  const ok = Boolean(
    env.nodeMinOk &&
      deployment.installed &&
      integrity.ok &&
      daemon.running &&
      cdpStatus === 'ready' &&
      (live.state?.hasStyle || live.pages === 0)
  );

  const statusPayload = {
    ok,
    timestamp: new Date().toISOString(),
    node: {
      version: env.nodeVer,
      execPath: process.execPath,
      minOk: env.nodeMinOk,
      sqliteAvailable: env.sqliteAvailable
    },
    antigravity: {
      channel: env.channel,
      appExists: env.appExists,
      appVersion: env.appVersion,
      cdpStatus,
      runningProcesses: env.runningProcesses,
      portFile: env.portFile,
      portFileExists: env.portFileExists
    },
    daemon,
    deployment: {
      ...deployment,
      configEnabled,
      targetIntegrityClean: integrity.ok,
      targetModifiedCount: Array.isArray(integrity.modified) ? integrity.modified.length : 0
    },
    liveWindow: {
      reachable: Boolean(live.reachable),
      port: live.port || null,
      title: live.title || null,
      reason: live.reason || null,
      injected: Boolean(live.state?.hasStyle),
      version: live.state?.version || null,
      dictCount: live.state?.dictCount || 0,
      pillMounted: Boolean(live.state?.pillMounted),
      themeMode: live.state?.themeMode || null
    },
    githubSync
  };

  console.log(JSON.stringify(statusPayload, null, 2));
}

async function runInstall() {
  const cliChannel = getArg('--channel', null);
  const channel = cliChannel || 'auto';
  const presetArg = getArg('--preset', null);
  const onlyArg = getArg('--only', getArg('--features', null));
  const withoutArg = getArg('--without', getArg('--skip', null));
  const minimalMode = hasFlag('--minimal');
  const withLauncher = hasFlag('--with-launcher');
  const syncUser = hasFlag('--sync-user');
  const defaultTarget = path.join(os.homedir(), '.gemini', 'antigravity', SERVICE_IDS.installDirName);
  const targetDir = path.resolve(getArg('--target-dir', defaultTarget));

  const featureSel = parseFeatureSelection({ onlyArg, withoutArg });

  const env = await detectEnvironment(channel);
  if (!env.nodeMinOk) {
    console.error(`[ERROR] Node.js >= 22.13.0 is required (current: ${env.nodeVer}).`);
    process.exit(1);
  }

  buildManifest(__dirname);

  const srcCore = path.join(__dirname, 'core');
  const srcUser = path.join(__dirname, 'user');
  const targetCore = path.join(targetDir, 'core');
  const targetPrev = path.join(targetDir, 'core.prev');
  const backupsDir = path.join(targetDir, 'backups');
  const targetUser = path.join(targetDir, 'user');

  let backupCreated = null;
  if (path.resolve(__dirname) !== targetDir) {
    fs.mkdirSync(targetDir, { recursive: true });

    const srcManifestPath = path.join(srcCore, 'manifest.json');
    const targetManifestPath = path.join(targetCore, 'manifest.json');
    const shouldBackup =
      fs.existsSync(targetCore) &&
      (!fs.existsSync(targetManifestPath) || sha256File(srcManifestPath) !== sha256File(targetManifestPath));

    if (shouldBackup) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const stampedBackupDir = path.join(backupsDir, stamp);
      fs.mkdirSync(backupsDir, { recursive: true });
      copyDirRecursive(targetCore, stampedBackupDir);
      fs.rmSync(targetPrev, { recursive: true, force: true });
      copyDirRecursive(targetCore, targetPrev);
      backupCreated = stampedBackupDir;
    } else if (fs.existsSync(targetCore) && !fs.existsSync(targetPrev)) {
      copyDirRecursive(targetCore, targetPrev);
      backupCreated = targetPrev;
    }

    fs.rmSync(targetCore, { recursive: true, force: true });
    copyDirRecursive(srcCore, targetCore);

    if (minimalMode && featureSel.explicit) {
      for (const rel of getExcludedCoreRelPaths(featureSel.selected)) {
        const prunePath = path.join(targetCore, rel);
        if (fs.existsSync(prunePath)) {
          fs.rmSync(prunePath, { force: true });
        }
      }
    }

    copyUserTemplates(srcUser, targetUser, syncUser);

    for (const docFile of ['package.json', 'install.mjs', 'SKILL.md', 'README.md', 'LICENSE']) {
      const s = path.join(__dirname, docFile);
      const d = path.join(targetDir, docFile);
      if (fs.existsSync(s)) fs.copyFileSync(s, d);
    }

    if (minimalMode && featureSel.explicit) {
      buildManifest(targetDir);
    }
  }

  const userConfigPath = path.join(targetUser, 'config.json');
  const currentCfg = fs.existsSync(userConfigPath)
    ? JSON.parse(stripUtf8Bom(fs.readFileSync(userConfigPath, 'utf8')))
    : {};
  if (typeof currentCfg.enabled !== 'boolean') currentCfg.enabled = true;
  if (cliChannel) {
    currentCfg.channel = cliChannel;
  } else if (!currentCfg.channel) {
    currentCfg.channel = 'auto';
  }
  if (presetArg) {
    currentCfg.preset = presetArg === 'codex-dark' || presetArg === 'onyx-dark' ? 'codex-dark' : 'codex-pure-white';
  } else if (currentCfg.preset !== 'codex-pure-white' && currentCfg.preset !== 'codex-dark') {
    currentCfg.preset = currentCfg.preset === 'onyx-dark' ? 'codex-dark' : 'codex-pure-white';
  }
  currentCfg.telemetryLayout = normalizeTelemetryLayout(currentCfg.telemetryLayout);
  currentCfg.telemetrySpeedView = normalizeTelemetrySpeedView(currentCfg.telemetrySpeedView);
  currentCfg.telemetryQuotaDisplay = normalizeTelemetryQuotaDisplay(currentCfg.telemetryQuotaDisplay);
  const allowedTelemetryKeys = new Set(['telemetryLayout', 'telemetrySpeedView', 'telemetryQuotaDisplay']);
  for (const k of Object.keys(currentCfg)) {
    if (k.startsWith('telemetry') && !allowedTelemetryKeys.has(k)) {
      delete currentCfg[k];
    }
  }
  if (!currentCfg.modules || typeof currentCfg.modules !== 'object') {
    currentCfg.modules = {};
  }
  const allowedModules = new Set(EDITABLE_MODULE_KEYS);
  for (const k of Object.keys(currentCfg.modules)) {
    if (!allowedModules.has(k)) delete currentCfg.modules[k];
  }
  if (featureSel.explicit) {
    Object.assign(currentCfg.modules, featureSel.modulesPatch);
  }
  if (typeof currentCfg.modules.topbarCapsules !== 'boolean') {
    currentCfg.modules.topbarCapsules = currentCfg.modules.metrics !== false;
  }
  if (typeof currentCfg.modules.bottomStatusBar !== 'boolean') {
    currentCfg.modules.bottomStatusBar = currentCfg.modules.metrics !== false;
  }
  if (typeof currentCfg.modules.turnMetrics !== 'boolean') {
    currentCfg.modules.turnMetrics = currentCfg.modules.metrics !== false;
  }
  if (typeof currentCfg.modules.cdpAutoRelaunch !== 'boolean') {
    currentCfg.modules.cdpAutoRelaunch = true;
  }
  if (typeof currentCfg.modules.customJs !== 'boolean') {
    currentCfg.modules.customJs = false;
  }
  // Automatically disable modules whose optional files were omitted by sparse checkout or --minimal
  if (!fs.existsSync(path.join(targetCore, 'styles', '10-light-codex.css'))) {
    currentCfg.modules.theme = false;
  } else if (typeof currentCfg.modules.theme !== 'boolean') {
    currentCfg.modules.theme = true;
  }
  if (!fs.existsSync(path.join(targetCore, 'i18n.json'))) {
    currentCfg.modules.i18n = false;
  }
  if (!fs.existsSync(path.join(targetCore, 'runtime', '50-telemetry-ui.js'))) {
    currentCfg.modules.metrics = false;
    currentCfg.modules.topbarCapsules = false;
    currentCfg.modules.bottomStatusBar = false;
    currentCfg.modules.turnMetrics = false;
  }
  if (
    !fs.existsSync(path.join(targetCore, 'runtime', '70-prompt-suggestions.js')) ||
    !fs.existsSync(path.join(targetCore, 'daemon', 'prompt-suggest.mjs'))
  ) {
    currentCfg.modules.promptSuggestions = false;
  }
  if (!fs.existsSync(path.join(targetCore, 'runtime', '10-guards.js'))) {
    currentCfg.modules.deadlockHealer = false;
  }
  delete currentCfg.modules.zoomShortcuts;
  if (
    !fs.existsSync(path.join(targetCore, 'runtime', '69-usage-analytics.js')) ||
    !fs.existsSync(path.join(targetCore, 'styles', '43-usage-analytics.css')) ||
    !fs.existsSync(path.join(targetCore, 'daemon', 'usage-analytics.mjs')) ||
    !fs.existsSync(path.join(targetCore, 'daemon', 'protobuf.mjs'))
  ) {
    currentCfg.modules.usageAnalytics = false;
  } else if (typeof currentCfg.modules.usageAnalytics !== 'boolean') {
    currentCfg.modules.usageAnalytics = true;
  }

  fs.writeFileSync(userConfigPath, JSON.stringify(currentCfg, null, 2) + '\n', 'utf8');

  const launcherInfo = ensureCdpLaunchers(currentCfg.channel, { withLauncher });

  const scriptsDir = path.join(os.homedir(), '.gemini', 'antigravity', 'scripts');
  fs.mkdirSync(scriptsDir, { recursive: true });
  const wrapperDaemon = path.join(scriptsDir, SERVICE_IDS.wrapperFileName);
  const realDaemon = path.join(targetCore, 'daemon.mjs');
  const realDaemonUrl = pathToFileURL(realDaemon).href;
  const safeDaemonComment = String(realDaemon).replace(/[\r\n]+/g, ' ');
  fs.writeFileSync(
    wrapperDaemon,
    `#!/usr/bin/env node\n// Auto-generated wrapper -> ${safeDaemonComment}\nconst mod = await import(${JSON.stringify(realDaemonUrl)});\nif (typeof mod.startDaemon === 'function' && !globalThis.__ag_daemon_started) {\n  await mod.startDaemon();\n}\n`,
    { encoding: 'utf8', mode: 0o755 }
  );

  stopRunningDaemonProcessesFromInstall(realDaemon);
  const serviceInfo = registerSystemService(targetDir, wrapperDaemon);

  const postEnv = await detectEnvironment(currentCfg.channel);
  const live = await inspectLiveWindow(postEnv);
  const cdpStatus = live.reachable ? 'ready' : postEnv.cdpStatus;
  const remediation =
    !live.reachable && cdpStatus === 'missing_opt_in_flag'
      ? `node ${JSON.stringify(path.join(targetDir, 'install.mjs'))} relaunch`
      : null;

  console.log(
    '\n[Install Complete]',
    JSON.stringify(
      {
        ok: true,
        targetDir,
        appVersion: postEnv.appVersion,
        cdpStatus,
        launcherMode: resolveLauncherMode(postEnv),
        launcherInfo,
        remediation,
        userSynced: syncUser,
        backupCreated,
        serviceInfo,
        config: currentCfg,
        liveWindow: live
      },
      null,
      2
    )
  );
}

async function runRelaunch() {
  const channel = getArg('--channel', 'auto');
  const force = hasFlag('--force');
  const targetDir = path.resolve(getArg('--target-dir', resolveDefaultTargetDir()));
  const res = await relaunchAntigravityWithCdp({
    channel,
    force,
    targetDir,
    detectEnvironment,
    inspectLiveWindow
  });
  const stream = res.exitCode === 0 ? console.log : console.error;
  stream(JSON.stringify(res.payload, null, 2));
  if (res.exitCode !== 0) {
    process.exit(res.exitCode);
  }
}

async function runVerify() {
  const safeMode = hasFlag('--safe-mode');
  const channel = getArg('--channel', 'auto');
  const targetDir = path.resolve(getArg('--target-dir', resolveDefaultTargetDir()));
  const daemonPath = path.join(targetDir, 'core', 'daemon.mjs');

  const daemonArgs = ['--disable-warning=ExperimentalWarning', daemonPath, '--once'];
  if (safeMode) daemonArgs.push('--safe-mode');
  if (channel && channel !== 'auto') daemonArgs.push('--channel', channel);

  spawnSync(process.execPath, daemonArgs, { stdio: 'inherit' });
  const env = await detectEnvironment(channel);
  const live = await inspectLiveWindow(env);
  const githubSync = readGithubSyncSummary(__dirname);
  const cdpStatus = live.reachable ? 'ready' : env.cdpStatus;
  const remediation =
    !live.reachable && cdpStatus === 'missing_opt_in_flag'
      ? `node ${JSON.stringify(path.join(targetDir, 'install.mjs'))} relaunch`
      : null;
  const ok = Boolean(live.reachable && (live.state?.hasStyle || live.pages === 0));
  console.log(
    JSON.stringify(
      {
        ok,
        version: live.state?.version || null,
        themeStyle: Boolean(live.state?.hasStyle),
        cdpStatus,
        remediation,
        safeMode,
        channel,
        live
      },
      null,
      2
    )
  );
  if (!ok) {
    process.exitCode = 1;
  }
}

async function runRollback() {
  const targetDir = path.resolve(getArg('--target-dir', resolveDefaultTargetDir()));
  const targetCore = path.join(targetDir, 'core');
  const targetPrev = path.join(targetDir, 'core.prev');
  const backupsDir = path.join(targetDir, 'backups');

  let restoreSource = null;
  if (fs.existsSync(targetPrev)) {
    restoreSource = targetPrev;
  } else if (fs.existsSync(backupsDir)) {
    const stamps = fs.readdirSync(backupsDir).sort().reverse();
    if (stamps.length > 0) {
      restoreSource = path.join(backupsDir, stamps[0]);
    }
  }

  if (!restoreSource) {
    console.error(`[ERROR] No backup found at ${targetPrev} or ${backupsDir}`);
    process.exit(1);
  }

  fs.rmSync(targetCore, { recursive: true, force: true });
  copyDirRecursive(restoreSource, targetCore);

  const realDaemon = path.join(targetCore, 'daemon.mjs');
  const wrapperDaemon = path.join(os.homedir(), '.gemini', 'antigravity', 'scripts', SERVICE_IDS.wrapperFileName);
  spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', realDaemon, '--once'], {
    stdio: 'inherit'
  });
  restartSystemService(targetDir, realDaemon, wrapperDaemon);

  const env = await detectEnvironment('auto');
  const live = await inspectLiveWindow(env);
  const githubSync = readGithubSyncSummary(__dirname);
  console.log(
    JSON.stringify(
      {
        ok: true,
        restoredFrom: restoreSource,
        restoredTo: targetCore,
        live
      },
      null,
      2
    )
  );
}

async function runUninstall() {
  const targetDir = path.resolve(getArg('--target-dir', resolveDefaultTargetDir()));
  const userConfigPath = path.join(targetDir, 'user', 'config.json');
  const realDaemon = path.join(targetDir, 'core', 'daemon.mjs');

  uninstallSystemService(targetDir);
  removeCdpLaunchers();
  try {
    fs.rmSync(path.join(os.homedir(), '.gemini', 'antigravity', 'cache', 'workbench-theme'), {
      recursive: true,
      force: true
    });
  } catch {}

  if (fs.existsSync(userConfigPath) && fs.existsSync(realDaemon)) {
    try {
      const origRaw = fs.readFileSync(userConfigPath, 'utf8');
      const cfg = JSON.parse(stripUtf8Bom(origRaw));
      cfg.enabled = false;
      fs.writeFileSync(userConfigPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
      spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', realDaemon, '--once'], {
        stdio: 'ignore',
        windowsHide: true
      });
      fs.writeFileSync(userConfigPath, origRaw, 'utf8');
    } catch {}
  }
  console.log(
    `[Uninstall] Stopped daemon, removed autostart services & CDP launchers, and restored original English UI. User config in ${path.join(targetDir, 'user')} is preserved.`
  );
}

async function runSync() {
  const repo = getArg('--repo', DEFAULT_GITHUB_REPO);
  const branch = getArg('--branch', DEFAULT_GITHUB_BRANCH);
  const workspaceDir = path.resolve(getArg('--workspace', __dirname));
  const defaultTarget = path.join(os.homedir(), '.gemini', 'antigravity', SERVICE_IDS.installDirName);
  const targetDir = path.resolve(getArg('--target-dir', defaultTarget));
  const checkOnly = hasFlag('--check-only');
  const force = hasFlag('--force');
  const noDeploy = hasFlag('--no-deploy');
  const allowGitWorkspace = hasFlag('--allow-git-workspace');

  const res = await syncWorkspaceFromGithub({
    repo,
    branch,
    workspaceDir,
    targetDir,
    checkOnly,
    force,
    noDeploy,
    allowGitWorkspace
  });
  console.log(JSON.stringify(res, null, 2));
  if (!res.ok) {
    if (res.error) console.error(`[Sync Error] ${res.error}`);
    process.exit(res.code === 'git_workspace_protected' ? 3 : 1);
  }
}

switch (subcommand) {
  case 'build-manifest': {
    const m = buildManifest(__dirname);
    console.log('Built core/manifest.json:', m.version, 'files:', Object.keys(m.files).length);
    break;
  }
  case 'pack': {
    if (fs.existsSync(path.join(__dirname, 'user', 'family-device.json')))
      throw new Error('user/family-device.json 含本机设备密钥，请在不含此文件的干净工作区打包。');
    if (fs.existsSync(path.join(__dirname, 'user', 'remote-organizers.json')))
      throw new Error('user/remote-organizers.json 含设备私有分类卡，请在不含此文件的干净工作区打包。');
    const packed = buildDistZip(__dirname);
    console.log('Packed & verified dist archive:', packed.zipPath, `(verified ${packed.filesVerified} core files)`);
    break;
  }
  case 'status':
    await runStatus();
    break;
  case 'sync':
    await runSync();
    break;
  case 'doctor':
    await runDoctor();
    break;
  case 'install':
    await runInstall();
    break;
  case 'update-console': {
    const modes = ['--check-only', '--prepare', '--apply'].filter(hasFlag);
    const run = hasFlag('--apply') ? applyConsoleUpdate : hasFlag('--prepare') ? prepareConsoleUpdate : checkConsoleUpdate;
    const result = modes.length > 1
      ? { ok: false, reason: 'invalid_mode', error: '只能选择一种控制台更新模式' }
      : await run({
          currentVersion: getArg('--current-version'),
          repo: getArg('--repo', DEFAULT_GITHUB_REPO),
          appPath: getArg('--app-path'),
          parentPid: Number(getArg('--pid', '0')),
          updatesDir: getArg('--updates-dir')
        });
    console.log(JSON.stringify(result));
    process.exitCode = result.ok ? 0 : 1;
    break;
  }
  case 'update-client': {
    const { exitCode, payload } = await updateOfficialClient({
      noRelaunch: hasFlag('--no-relaunch'),
      checkOnly: hasFlag('--check-only'),
      reinstall: hasFlag('--reinstall'),
      force: hasFlag('--force'),
      targetDir: path.resolve(getArg('--target-dir', resolveDefaultTargetDir())),
      detectEnvironment,
      inspectLiveWindow
    });
    console.log(JSON.stringify(payload));
    process.exitCode = exitCode;
    break;
  }
  case 'relaunch':
    await runRelaunch();
    break;
  case 'verify':
    await runVerify();
    break;
  case 'rollback':
    await runRollback();
    break;
  case 'uninstall':
    await runUninstall();
    break;
  case 'sparse-paths': {
    const onlyArg = getArg('--only', getArg('--features', null));
    const withoutArg = getArg('--without', getArg('--skip', null));
    const sel = parseFeatureSelection({ onlyArg, withoutArg });
    const paths = getSparseCheckoutPaths(sel.selected);
    if (hasFlag('--json')) {
      console.log(JSON.stringify({ selected: sel.selected, paths }, null, 2));
    } else {
      console.log(paths.join(' '));
    }
    break;
  }
  default:
    console.log(`antigravity-workbench-theme CLI Usage:
  node install.mjs status         [--channel auto|stable|insiders] [--target-dir <dir>]
  node install.mjs sync           [--repo owner/repo] [--branch main] [--workspace <dir>] [--target-dir <dir>] [--check-only] [--force] [--no-deploy] [--allow-git-workspace]
  node install.mjs install        [--channel auto|stable|insiders] [--preset codex-pure-white|codex-dark] [--only theme,i18n,metrics,fixes,suggest,analytics] [--without <list>] [--minimal] [--with-launcher] [--target-dir <dir>] [--sync-user]
  node install.mjs update-console [--check-only|--prepare|--apply] --current-version <ver> [--repo <owner/repo>] [--app-path <path>] [--pid <pid>] [--updates-dir <dir>]
  node install.mjs update-client [--check-only] [--no-relaunch] [--reinstall] [--force] [--target-dir <dir>]
  node install.mjs relaunch       [--channel auto|stable|insiders] [--force]
  node install.mjs doctor         [--channel auto|stable|insiders]
  node install.mjs verify         [--safe-mode] [--channel auto|stable|insiders]
  node install.mjs rollback
  node install.mjs uninstall
  node install.mjs sparse-paths   [--only theme,i18n,metrics,fixes,suggest,analytics] [--without <list>] [--json]
  node install.mjs build-manifest
  node install.mjs pack`);
    break;
}
