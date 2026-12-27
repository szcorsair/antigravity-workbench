#!/usr/bin/env node
/**
 * antigravity-codex-theme · CDP Theme, Localization & Live Telemetry Daemon (core/daemon.mjs)
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  USER_DIR,
  parseDaemonCliArgs,
  createBundleController
} from './daemon/paths.mjs';
import {
  acquireDaemonPidLock,
  trimLogFileIfOversized,
  trimDaemonLogsIfNeeded,
  createCdpManager
} from './daemon/cdp-bridge.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const loadOptionalModule = async (relPath) => {
  const fullPath = path.join(__dirname, relPath);
  if (!fs.existsSync(fullPath)) return null;
  try {
    return await import(`./${relPath}`);
  } catch {
    return null;
  }
};

const protoMod = await loadOptionalModule('daemon/protobuf.mjs');
const lsLogMod = await loadOptionalModule('daemon/ls-log.mjs');
const sqliteMetricsMod = await loadOptionalModule('daemon/sqlite-metrics.mjs');
const quotaClientMod = await loadOptionalModule('daemon/quota-client.mjs');
const promptSuggestMod = await loadOptionalModule('daemon/prompt-suggest.mjs');
const usageAnalyticsMod = await loadOptionalModule('daemon/usage-analytics.mjs');

const parseProto = protoMod?.parseProto || null;
const parseGenMetadataRow = protoMod?.parseGenMetadataRow || null;
const extractMaxStepIdx = protoMod?.extractMaxStepIdx || null;
const extractProtoLeafStrings = protoMod?.extractProtoLeafStrings || null;
const extractStep17Message = protoMod?.extractStep17Message || null;
const isCancelText = protoMod?.isCancelText || null;
const readRecentLsRetryInfo = lsLogMod?.readRecentLsRetryInfo || null;

let DatabaseSync = null;
try {
  const sqliteMod = await import('node:sqlite').catch(() => null);
  if (sqliteMod && typeof sqliteMod.DatabaseSync === 'function') {
    DatabaseSync = sqliteMod.DatabaseSync;
  }
} catch {
  DatabaseSync = null;
}

const cliOpts = parseDaemonCliArgs(process.argv.slice(2));
const bundleCtrl = createBundleController({
  collabStarted: () => extensionHost?.collabStarted() ?? false,
  safeMode: cliOpts.safeMode,
  cliChannel: cliOpts.cliChannel,
  hasSqlite: Boolean(DatabaseSync && sqliteMetricsMod),
  hasLsMetrics: Boolean(sqliteMetricsMod && quotaClientMod),
  cliOpts
});

const metricsReader = sqliteMetricsMod
  ? sqliteMetricsMod.createMetricsReader({
      getDatabaseSync: () => DatabaseSync,
      getConfig: () => bundleCtrl.getState().activeConfig
    })
  : { parseConversationMetrics: () => null };

const quotaClient = quotaClientMod
  ? quotaClientMod.createQuotaClient({
      getLogPaths: () =>
        (bundleCtrl.getState().activeConfig?.endpoints || [])
          .map((ep) => ep?.lsLogFile)
          .filter(Boolean)
    })
  : null;

const promptSuggester = promptSuggestMod
  ? promptSuggestMod.createPromptSuggestionEngine({
      getConfig: () => bundleCtrl.getState().activeConfig,
      getDatabaseSync: () => DatabaseSync,
      runOnce: cliOpts.runOnce
    })
  : null;

const usageAnalyticsReader = usageAnalyticsMod
  ? usageAnalyticsMod.createUsageAnalyticsReader({
      getDatabaseSync: () => DatabaseSync,
      cacheFile: path.join(os.homedir(), '.gemini', 'antigravity', 'cache', 'workbench-theme', 'usage-analytics.json'),
      ledgerFile: path.join(os.homedir(), '.gemini', 'antigravity', 'cache', 'workbench-theme', 'weekly-quota-ledger.json')
    })
  : null;

const familyMod = cliOpts.runOnce ? null : await loadOptionalModule('daemon/family-reporter.mjs');
const familyReporter = DatabaseSync && familyMod?.createFamilyReporter?.({
  DatabaseSync, quotaClient,
  async onCollabPolicyChange() {
    if (!extensionHost || daemonStopping) return;
    const { changed } = await extensionHost.reconcileBuiltinCollab();
    // 在 CDP 同步内重建，保留包变化标记以刷新已打开窗口和新文档脚本。
    if (changed && !daemonStopping) await cdpManager.sync();
  },
  deviceFile: path.resolve(__dirname, '../user/family-device.json'),
  cacheFile: path.join(os.homedir(), '.gemini', 'antigravity', 'cache', 'workbench-theme', 'family-scan-cache.json'),
  chatStateFile: path.join(os.homedir(), '.gemini', 'antigravity', 'cache', 'workbench-theme', 'family-chat-sync-state.json')
});

const extensionMod = await loadOptionalModule('daemon/extensions.mjs');
const extensionHost = extensionMod?.createExtensionHost({
  userDir: USER_DIR,
  cacheDir: path.join(os.homedir(), '.gemini', 'antigravity', 'cache', 'workbench-theme'),
  quotaClient,
  getConfig: () => bundleCtrl.getState().activeConfig,
  broadcast: (...args) => cdpManager.broadcastExtensionEvent(...args),
  safeMode: cliOpts.safeMode,
  runOnce: cliOpts.runOnce
});

let activePidLock = null;
let syncTimer = null;
let daemonStopping = false;

function stopSyncLoop() {
  if (daemonStopping) return;
  daemonStopping = true;
  const stopping = extensionHost?.stop();
  familyReporter?.stop();
  if (syncTimer) {
    clearTimeout(syncTimer);
    syncTimer = null;
  }
  return stopping;
}

function scheduleNextSync(overrideDelayMs = null) {
  if (daemonStopping || cliOpts.runOnce) return;
  if (syncTimer) {
    clearTimeout(syncTimer);
    syncTimer = null;
  }
  const delay =
    Number.isFinite(overrideDelayMs) && overrideDelayMs >= 100
      ? overrideDelayMs
      : typeof cdpManager.getNextSyncDelayMs === 'function'
      ? cdpManager.getNextSyncDelayMs()
      : 2500;
  syncTimer = setTimeout(async () => {
    syncTimer = null;
    if (daemonStopping) return;
    try {
      await cdpManager.sync();
    } finally {
      scheduleNextSync();
    }
  }, delay);
}

const cdpManager = createCdpManager({
  familyReporter,
  extensionHost,
  bundleCtrl,
  metricsReader,
  quotaClient,
  promptSuggester,
  usageAnalyticsReader,
  hasSqlite: () => Boolean(DatabaseSync && sqliteMetricsMod),
  runOnce: cliOpts.runOnce,
  safeMode: cliOpts.safeMode,
  getPidLock: () => activePidLock,
  onSuperseded: async () => {
    await stopSyncLoop();
    process.exit(0);
  },
  onFastWatch: (delayMs) => {
    if (syncTimer) scheduleNextSync(delayMs);
  }
});

export {
  parseProto,
  parseGenMetadataRow,
  extractMaxStepIdx,
  extractProtoLeafStrings,
  extractStep17Message,
  isCancelText,
  readRecentLsRetryInfo,
  trimLogFileIfOversized
};

export function parseConversationMetrics(cascadeId, conversationsDir, extraOpts = {}) {
  bundleCtrl.rebuildBundleIfNeeded();
  return metricsReader.parseConversationMetrics(cascadeId, conversationsDir, extraOpts);
}

function attachWindowsFileLoggerIfNeeded(runOnce) {
  if (runOnce || process.platform !== 'win32' || process.stdout?.isTTY) return;
  if (globalThis.__ag_win_logger_attached) return;
  globalThis.__ag_win_logger_attached = true;

  const logsDir = path.resolve(__dirname, '..', 'logs');
  const outLog = path.join(logsDir, 'daemon.log');
  const errLog = path.join(logsDir, 'daemon.err');
  try {
    fs.mkdirSync(logsDir, { recursive: true });
  } catch {
    return;
  }

  const mirrorStream = (stream, filePath) => {
    if (!stream || typeof stream.write !== 'function') return;
    const origWrite = stream.write.bind(stream);
    let writtenSinceTrim = 0;
    stream.write = (chunk, encoding, cb) => {
      try {
        const buf = Buffer.isBuffer(chunk)
          ? chunk
          : Buffer.from(String(chunk ?? ''), typeof encoding === 'string' ? encoding : 'utf8');
        if (buf.length > 0) {
          fs.appendFileSync(filePath, buf);
          writtenSinceTrim += buf.length;
          if (writtenSinceTrim >= 128 * 1024) {
            writtenSinceTrim = 0;
            trimLogFileIfOversized(filePath);
          }
        }
      } catch {}
      try {
        return origWrite(chunk, encoding, cb);
      } catch {
        if (typeof encoding === 'function') encoding();
        else if (typeof cb === 'function') cb();
        return true;
      }
    };
  };

  mirrorStream(process.stdout, outLog);
  mirrorStream(process.stderr, errLog);
}

export async function startDaemon() {
  if (globalThis.__ag_daemon_started) return;
  globalThis.__ag_daemon_started = true;

  activePidLock = acquireDaemonPidLock(cliOpts.cliChannel, cliOpts.runOnce, () => {
    const stopping = stopSyncLoop();
    cdpManager.closeAll();
    return stopping;
  });
  if (cliOpts.runOnce && promptSuggester && typeof promptSuggester.stop === 'function') {
    process.on('exit', () => promptSuggester.stop({ terminateAll: true }));
  }
  trimDaemonLogsIfNeeded(cliOpts.runOnce);
  attachWindowsFileLoggerIfNeeded(cliOpts.runOnce);
  bundleCtrl.rebuildBundleIfNeeded();

  const { activeConfig, cachedPatchVersion } = bundleCtrl.getState();
  console.log(
    `[Antigravity Codex Daemon] Started (${cachedPatchVersion}) | preset=${activeConfig.preset} | channel=${activeConfig.channel} | sqlite=${Boolean(DatabaseSync)} | safeMode=${cliOpts.safeMode}`
  );

  if (activeConfig.enabled && extensionHost) {
    await extensionHost.init();
    await extensionHost.start();
    // 首次构建读取启用设置。注入前仅为成功启动的内置协同加载资源。
    bundleCtrl.rebuildBundleIfNeeded();
  }
  await cdpManager.sync();
  if (cliOpts.runOnce) {
    cdpManager.closeAll();
    process.exit(0);
  } else {
    familyReporter?.start();
    scheduleNextSync();
  }
}

const invokedArg = process.argv[1] ? path.resolve(process.argv[1]) : '';
const isDirectDaemon =
  invokedArg === path.resolve(__filename) ||
  path.basename(invokedArg) === 'antigravity-workbench-daemon.mjs' ||
  path.basename(invokedArg) === 'antigravity-codex-daemon.mjs';

if (process.env.AG_DAEMON_LIBRARY !== '1' && isDirectDaemon) {
  await startDaemon();
}
