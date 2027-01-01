/**
 * core/daemon/cdp-bridge.mjs — CDP Target Discovery, Host Fingerprint Gate,
 * Swarm Theme Relay, UnifiedTelemetrySnapshot Push & Log Hygiene
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  isAllowedOrigin as sharedIsAllowedOrigin,
  isLoopbackWsUrl,
  readPortFromFile,
  fetchTargetsFromPort,
  isConfirmedDaemonPid,
  isPidAlive,
  findRunningDaemonPids,
  getDaemonPidCandidateDirs,
  terminateDaemonPids
} from '../shared.mjs';
import { ROOT_DIR } from './paths.mjs';
import { createCdpRelaunchController } from './cdp-relaunch.mjs';

const isLocalUuid = (id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);

export function isSupportedCascadeId(id) {
  return typeof id === 'string' && id.length <= 200 && !id.includes('..') &&
    (isLocalUuid(id) || /^rc~[a-zA-Z0-9._:-]+~[a-zA-Z0-9._~:-]+$/.test(id));
}

export const ALLOWED_EXTERNAL_LINKS = Object.freeze({
  github: 'https://github.com/szcorsair/antigravity-workbench',
  feedback: 'https://github.com/szcorsair/antigravity-workbench/issues'
});

export function openAllowlistedExternalLink(key, { execFileFn = execFile, platform = process.platform } = {}) {
  const url = Object.prototype.hasOwnProperty.call(ALLOWED_EXTERNAL_LINKS, key)
    ? ALLOWED_EXTERNAL_LINKS[key]
    : '';
  if (!url) return { ok: false, url: '' };
  try {
    if (platform === 'darwin') {
      execFileFn('open', [url], { timeout: 5000 }, () => {});
    } else if (platform === 'win32') {
      execFileFn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { timeout: 5000, windowsHide: true }, () => {});
    } else {
      execFileFn('xdg-open', [url], { timeout: 5000 }, () => {});
    }
    return { ok: true, url };
  } catch {
    return { ok: false, url };
  }
}

const __bridgeDir = path.dirname(fileURLToPath(import.meta.url));
const proRoutingGuardMod = fs.existsSync(path.join(__bridgeDir, 'pro-routing-guard.mjs'))
  ? await import('./pro-routing-guard.mjs')
  : null;
let getLsLogSig = () => '';
let getDbSignature = () => null;
let buildQuotaOnlySnapshot = (quota) => ({
  cid: '',
  cascadeId: '',
  hasData: false,
  sig: 'quota-only',
  updatedAtMs: Date.now(),
  quota: quota || { source: 'unavailable', lsVersion: null, fetchedAtMs: null, activePoolKey: null, error: null, pools: { gemini: null, claude: null, argon: null } },
  turns: []
});
let createUnavailableQuota = () => ({
  source: 'unavailable',
  lsVersion: null,
  fetchedAtMs: null,
  activePoolKey: null,
  error: null,
  pools: { gemini: null, claude: null, argon: null }
});
let createSshRemoteController = () => ({
  getRemoteMetricsSource: () => null,
  syncState: () => {},
  stop: () => {}
});

if (fs.existsSync(path.join(__bridgeDir, 'ls-log.mjs'))) {
  try {
    const lsMod = await import('./ls-log.mjs');
    if (typeof lsMod.getLsLogSig === 'function') getLsLogSig = lsMod.getLsLogSig;
  } catch {}
}
if (fs.existsSync(path.join(__bridgeDir, 'sqlite-metrics.mjs'))) {
  try {
    const sqMod = await import('./sqlite-metrics.mjs');
    if (typeof sqMod.getDbSignature === 'function') getDbSignature = sqMod.getDbSignature;
  } catch {}
}
if (fs.existsSync(path.join(__bridgeDir, 'telemetry-renderer.mjs'))) {
  try {
    const trMod = await import('./telemetry-renderer.mjs');
    if (typeof trMod.buildQuotaOnlySnapshot === 'function') buildQuotaOnlySnapshot = trMod.buildQuotaOnlySnapshot;
  } catch {}
}
if (fs.existsSync(path.join(__bridgeDir, 'quota-client.mjs'))) {
  try {
    const qMod = await import('./quota-client.mjs');
    if (typeof qMod.createUnavailableQuota === 'function') createUnavailableQuota = qMod.createUnavailableQuota;
  } catch {}
}
if (fs.existsSync(path.join(__bridgeDir, 'ssh-remote.mjs'))) {
  try {
    const sshMod = await import('./ssh-remote.mjs');
    if (typeof sshMod.createSshRemoteController === 'function') {
      createSshRemoteController = sshMod.createSshRemoteController;
    }
  } catch {}
}

function getTargetOriginKey(urlStr) {
  try {
    const u = new URL(String(urlStr || ''));
    return `${u.protocol}//${u.host}`;
  } catch {
    return String(urlStr || '').slice(0, 64);
  }
}

function sliceTailUtf16(raw, maxChars) {
  const str = String(raw || '').trim();
  if (str.length <= maxChars) return str;
  let start = str.length - maxChars;
  const code = str.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) {
    start += 1;
  }
  return str.slice(start);
}

function escapeJsonForEval(obj) {
  return JSON.stringify(obj)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function hasAnyTelemetrySurface(activeConfig) {
  const m = activeConfig?.modules;
  if (!activeConfig?.enabled || !m?.metrics) return false;
  return Boolean(m.topbarCapsules !== false || m.bottomStatusBar !== false || m.turnMetrics !== false);
}

function buildPublicSettingsConfig(activeConfig) {
  return {
    enabled: activeConfig.enabled,
    telemetryLayout: activeConfig.telemetryLayout,
    telemetrySpeedView: activeConfig.telemetrySpeedView,
    telemetryQuotaDisplay: activeConfig.telemetryQuotaDisplay,
    promptSuggestionModel: activeConfig.promptSuggestionModel,
    sshHosts: Array.isArray(activeConfig.sshHosts) ? activeConfig.sshHosts : [],
    modules: Object.assign({}, activeConfig.modules)
  };
}

export const SKIPPED_TARGET_BACKOFF_MS = Object.freeze([4000, 10000, 25000]);
export const SKIPPED_TARGET_MAX_RETRIES = SKIPPED_TARGET_BACKOFF_MS.length;

export function getNextSkippedTargetEntry(prevEntry, { origin, nowMs = Date.now(), timedOut = false } = {}) {
  const sameOrigin = Boolean(prevEntry && prevEntry.origin === origin);
  if (timedOut) {
    const prevTimeouts = sameOrigin ? Number(prevEntry.timeoutCount || 0) : 0;
    const delayMs = prevTimeouts < 3 ? 3000 : 12000;
    return {
      origin,
      atMs: nowMs,
      nextRetryAtMs: nowMs + delayMs,
      attempts: sameOrigin ? Number(prevEntry.attempts || 0) : 0,
      timeoutCount: prevTimeouts + 1,
      exhausted: false
    };
  }
  const attempts = (sameOrigin ? Number(prevEntry.attempts || 0) : 0) + 1;
  if (attempts > SKIPPED_TARGET_MAX_RETRIES) {
    return {
      origin,
      atMs: nowMs,
      nextRetryAtMs: Number.POSITIVE_INFINITY,
      attempts,
      timeoutCount: 0,
      exhausted: true
    };
  }
  return {
    origin,
    atMs: nowMs,
    nextRetryAtMs: nowMs + SKIPPED_TARGET_BACKOFF_MS[attempts - 1],
    attempts,
    timeoutCount: 0,
    exhausted: false
  };
}

export function isSkippedTargetCoolingDown(entry, currentOrigin, nowMs = Date.now()) {
  if (!entry || entry.origin !== currentOrigin) return false;
  if (entry.exhausted) return true;
  return nowMs < Number(entry.nextRetryAtMs || 0);
}

/**
 * Pure classifier for CDP target injection mode:
 * - 'page'            : main workbench page (requires host fingerprint verification)
 * - 'swarm-iframe'    : plugin://swarm--* iframe (full bundle + theme relay)
 * - null              : ignored target
 */
export function classifyCdpTarget(target, allowedOrigins) {
  if (!target || !target.id) return null;
  const type = String(target.type || '');
  const url = String(target.url || '');
  if (!isLoopbackWsUrl(target.webSocketDebuggerUrl)) return null;
  if (url.startsWith('devtools://')) return null;
  if (String(target.title || '').includes('Launchpad')) return null;
  if (!sharedIsAllowedOrigin(url, allowedOrigins)) return null;

  if (type === 'page') return 'page';
  if (type === 'iframe' && url.startsWith('plugin://swarm--')) return 'swarm-iframe';
  return null;
}

export function shouldTriggerImmediateTargetDiscovery(msg, attachedTargetIds = null, options = {}) {
  if (!msg || typeof msg !== 'object') return false;
  const method = msg.method;
  const hasAttached = (id) =>
    Boolean(id && typeof attachedTargetIds?.has === 'function' && attachedTargetIds.has(id));

  if (method === 'Target.targetCreated' || method === 'Target.targetInfoChanged') {
    const info = msg.params?.targetInfo;
    if (!info || typeof info !== 'object') return false;
    const targetId = String(info.targetId || '');
    if (!targetId || hasAttached(targetId)) return false;
    const type = String(info.type || '');
    const url = String(info.url || '');
    const title = String(info.title || '');
    if (type === 'iframe') {
      return url.startsWith('plugin://swarm--');
    }
    if (type === 'page') {
      if (!url || url.startsWith('devtools://') || title.includes('Launchpad')) return false;
      if (!sharedIsAllowedOrigin(url, options?.allowedOrigins)) return false;
      const skippedEntry = options?.skippedTargets?.get?.(targetId);
      if (skippedEntry && isSkippedTargetCoolingDown(skippedEntry, getTargetOriginKey(url), options?.nowMs)) {
        return false;
      }
      return true;
    }
    return false;
  }

  if (method === 'Page.frameNavigated') {
    const frame = msg.params?.frame;
    if (!frame || !frame.parentId) return false;
    const frameUrl = String(frame.url || '');
    if (!frameUrl.startsWith('plugin://swarm--')) return false;
    const frameId = String(frame.id || '');
    if (frameId && hasAttached(frameId)) return false;
    return true;
  }

  if (method === 'Page.frameAttached') {
    if (!msg.params?.parentFrameId) return false;
    const frameId = String(msg.params?.frameId || '');
    if (frameId && hasAttached(frameId)) return false;
    return true;
  }

  return false;
}

const DAEMON_EXTRA_PATTERNS = [
  'antigravity-workbench-daemon.mjs',
  'workbench-theme',
  'theme-patch',
  'antigravity-font-daemon.mjs',
  'antigravity-codex-daemon.mjs'
];
const DAEMON_PID_PREFIXES = ['ag-workbench-daemon-', 'ag-theme-daemon-', 'ag-codex-daemon-'];

export function acquireDaemonPidLock(cliChannel = null, runOnce = false, onShutdown = null, options = {}) {
  const {
    platform = process.platform,
    pidDir = os.tmpdir(),
    pidDirs = null,
    selfPid = process.pid,
    registerSignals = true,
    findRunningDaemonPidsImpl = findRunningDaemonPids,
    isConfirmedDaemonPidImpl = isConfirmedDaemonPid,
    terminateDaemonPidsImpl = terminateDaemonPids,
    isPidAliveImpl = isPidAlive
  } = options || {};

  if (runOnce) {
    return {
      pidFile: null,
      ownerPid: selfPid,
      isOwner: () => true,
      getOwnerPid: () => selfPid,
      release: () => {}
    };
  }

  const pidKey = String(cliChannel || 'default').replace(/[^a-zA-Z0-9_-]/g, '');
  const pidFile = path.join(pidDir, `ag-workbench-daemon-${pidKey}.pid`);
  const scanDirs = Array.isArray(pidDirs)
    ? pidDirs
    : getDaemonPidCandidateDirs({ platform, tmpDir: pidDir });

  try {
    const oldPids = new Set();

    for (const dir of scanDirs) {
      try {
        if (!dir || !fs.existsSync(dir)) continue;
        for (const f of fs.readdirSync(dir)) {
          if (!f.endsWith('.pid')) continue;
          const matchesTargetFile = cliChannel
            ? f === `ag-workbench-daemon-${pidKey}.pid` ||
              f === `ag-codex-daemon-${pidKey}.pid` ||
              f.startsWith('ag-theme-daemon-')
            : DAEMON_PID_PREFIXES.some((prefix) => f.startsWith(prefix));
          if (!matchesTargetFile) continue;
          const candidatePath = path.join(dir, f);
          const lst = fs.lstatSync(candidatePath, { throwIfNoEntry: false });
          if (!lst || lst.isSymbolicLink() || !lst.isFile()) continue;
          const oldPid = parseInt(fs.readFileSync(candidatePath, 'utf8').trim(), 10);
          if (
            Number.isInteger(oldPid) &&
            oldPid > 0 &&
            oldPid !== selfPid &&
            isConfirmedDaemonPidImpl(oldPid, DAEMON_EXTRA_PATTERNS, {
              platform,
              excludePids: [selfPid],
              isAliveImpl: isPidAliveImpl
            })
          ) {
            oldPids.add(oldPid);
          }
        }
      } catch {}
    }

    if (!cliChannel) {
      try {
        for (const pid of findRunningDaemonPidsImpl({
          platform,
          excludePids: [selfPid],
          extraPatterns: DAEMON_EXTRA_PATTERNS
        })) {
          if (Number.isInteger(pid) && pid > 0 && pid !== selfPid) {
            oldPids.add(pid);
          }
        }
      } catch {}
    }

    if (oldPids.size > 0) {
      const termRes = terminateDaemonPidsImpl([...oldPids], {
        platform,
        excludePids: [selfPid],
        isAliveImpl: isPidAliveImpl
      });
      if (termRes?.stopped?.length > 0) {
        console.log(`[Daemon] Stopped previous daemon instance(s): ${termRes.stopped.join(', ')}`);
      }
      if (termRes?.stillAlive?.length > 0) {
        console.warn(`[Daemon] Previous daemon PID(s) still alive after termination: ${termRes.stillAlive.join(', ')}`);
      }
    }

    fs.mkdirSync(path.dirname(pidFile), { recursive: true });
    const existingLst = fs.lstatSync(pidFile, { throwIfNoEntry: false });
    if (existingLst && existingLst.isSymbolicLink()) {
      fs.unlinkSync(pidFile);
    }
    fs.writeFileSync(pidFile, String(selfPid), { encoding: 'utf8', mode: 0o600 });
  } catch {}

  let shutdownRan = false;
  let shutdownResult;
  const runShutdown = () => {
    if (!shutdownRan) {
      shutdownRan = true;
      if (typeof onShutdown === 'function') {
        try {
          shutdownResult = onShutdown();
        } catch {}
      }
    }
    try {
      if (fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() === String(selfPid)) {
        fs.unlinkSync(pidFile);
      }
    } catch {}
    return shutdownResult;
  };

  if (registerSignals) {
    process.on('exit', runShutdown);
    const shutdown = async () => {
      await runShutdown();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  }

  const getOwnerPid = () => {
    try {
      if (!fs.existsSync(pidFile)) return selfPid;
      const parsed = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
      return Number.isInteger(parsed) && parsed > 0 ? parsed : selfPid;
    } catch {
      return selfPid;
    }
  };

  const isOwner = () => {
    const holderPid = getOwnerPid();
    if (holderPid === selfPid) return true;
    if (isPidAliveImpl(holderPid)) return false;
    try {
      fs.writeFileSync(pidFile, String(selfPid), { encoding: 'utf8', mode: 0o600 });
    } catch {}
    return true;
  };

  return { pidFile, ownerPid: selfPid, isOwner, getOwnerPid, release: runShutdown };
}

export function trimLogFileIfOversized(filePath, maxBytes = 256 * 1024, keepBytes = 64 * 1024) {
  try {
    const lst = fs.lstatSync(filePath, { throwIfNoEntry: false });
    if (!lst || lst.isSymbolicLink() || !lst.isFile() || lst.size <= maxBytes) return false;
    const readLen = Math.min(keepBytes, lst.size);
    const fd = fs.openSync(filePath, 'r');
    let tail;
    try {
      const buf = Buffer.allocUnsafe(readLen);
      fs.readSync(fd, buf, 0, readLen, lst.size - readLen);
      const nlIdx = buf.indexOf(0x0a);
      tail = nlIdx !== -1 && nlIdx + 1 < buf.length ? buf.subarray(nlIdx + 1) : buf;
    } finally {
      fs.closeSync(fd);
    }
    const header = Buffer.from(`[Daemon] Log trimmed at ${new Date().toISOString()} (kept ${tail.length}B)\n`, 'utf8');
    fs.writeFileSync(filePath, Buffer.concat([header, tail]), { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

export function trimDaemonLogsIfNeeded(runOnce = false) {
  if (runOnce || (process.platform !== 'darwin' && process.platform !== 'win32')) return;
  const logsDir = path.join(ROOT_DIR, 'logs');
  trimLogFileIfOversized(path.join(logsDir, 'daemon.log'));
  trimLogFileIfOversized(path.join(logsDir, 'daemon.err'));
}

export function createCdpManager({
  extensionHost = null,
  familyReporter = null,
  bundleCtrl,
  metricsReader,
  quotaClient = null,
  promptSuggester = null,
  usageAnalyticsReader = null,
  proRoutingGuardCtrl: injectedProRoutingGuardCtrl = null,
  hasSqlite,
  runOnce = false,
  safeMode = false,
  pidLock = null,
  getPidLock = null,
  onSuperseded = null,
  onFastWatch = null
}) {
  const attachedTargets = new Map();
  const fallbackBackoffUntil = new Map();
  const skippedNonHostTargets = new Map();
  const targetMetaMap = new Map();
  const targetThemeModes = new Map();
  const cdpRelaunchCtrl = createCdpRelaunchController();
  const sshRemoteCtrl = createSshRemoteController();
  const proRoutingGuardCtrl =
    injectedProRoutingGuardCtrl ||
    (proRoutingGuardMod?.createProRoutingGuardController ? proRoutingGuardMod.createProRoutingGuardController() : null);
  let isSyncing = false;
  let superseded = false;
  let syncTickCount = 0;
  let lastTargetDiscoveryMs = 0;
  let hadAttachedTarget = false;
  let fastWatchUntilMs = 0;
  let immediateDiscoveryTimer = null;
  let pendingImmediateDiscovery = false;
  let lastFrameAttachedDiscoveryMs = 0;
  let closed = false;
  const loggedSwarmAttachedOrigins = new Set();
  const loggedSwarmInjectVersions = new Map();
  const TARGET_DISCOVERY_INTERVAL_MS = 12500;
  const FAST_WATCH_INTERVAL_MS = 650;
  const NORMAL_SYNC_INTERVAL_MS = 2500;
  const FRAME_ATTACHED_COOLDOWN_MS = 500;

  const organizerIntervalMs = 30000;
  const organizerRemoteIntervalMs = 6000;
  const organizerManualCooldownMs = 2500;
  const organizerDebounceMs = 800;
  let lastOrganizerSync = 0;
  let organizerTimer, organizerPending;
  let localProjectIds = [];
  let cloudProjectIds = new Set();
  let conversationProjectIds = [];

  function remoteState() {
    try {
      return bundleCtrl.getRemoteOrganizersState?.();
    } catch (err) {
      console.warn('读取远端分类卡失败', err.message);
      return undefined;
    }
  }

  async function broadcastExtensionEvent(extId, event, data) {
    if (!extensionHost?.hasExtensions() || !bundleCtrl.getState().activeConfig.enabled) return;
    let dataJson;
    try {
      dataJson = JSON.stringify(data ?? null);
    } catch {
      // 无法序列化的事件只影响当前广播。
      return;
    }
    const args = [extId, event, dataJson].map(escapeJsonForEval);
    const expression = 'window.__ag_on_ext_evt?.(' + args.join(',') + ')';
    await Promise.allSettled([...attachedTargets.values()]
      .filter(entry => entry.hostConfirmed && !entry.isSwarmIframe)
      .map(entry => entry.send('Runtime.evaluate', { expression, returnByValue: false })));
  }

  async function replyExtension(params, send) {
    let request;
    try {
      request = JSON.parse(params.payload);
    } catch {
      return;
    }
    const reqId = request?.reqId;
    if (typeof reqId !== 'string' && typeof reqId !== 'number') return;
    let resultJson;
    try {
      const result = await extensionHost.handleAction(request.extId, request.action, request.payload);
      resultJson = JSON.stringify(result);
    } catch {
      resultJson = JSON.stringify({ ok: false, error: 'Invalid response' });
    }
    const expression = 'window.__ag_on_ext_res?.(' + escapeJsonForEval(reqId) + ',' + escapeJsonForEval(resultJson) + ')';
    await send('Runtime.evaluate', { expression, contextId: params.executionContextId }).catch(() => {});
  }

  async function broadcastOrganizer(config, kind, exceptId) {
    const callback = {
      local: '__ag_on_project_organizer_sync',
      cloud: '__ag_on_cloud_organizer_sync',
      remote: '__ag_on_remote_organizers_sync'
    }[kind];
    const expression = `if (typeof window.${callback} === 'function') { window.${callback}(${escapeJsonForEval(config)}); }`;
    await Promise.all([...attachedTargets].map(async ([id, entry]) => {
      if (!entry.hostConfirmed || entry.isSwarmIframe) return;
      try {
        if (kind !== 'remote') await entry.updateNewDocScript?.();
        if (id !== exceptId) await entry.send?.('Runtime.evaluate', { expression, returnByValue: false });
      } catch (err) {
        if (attachedTargets.has(id)) console.warn('分类卡窗口刷新失败', err.message);
      }
    }));
  }

  async function exchangeOrganizers(force) {
    const ownConfig = bundleCtrl.getState().activeConfig.projectOrganizer;
    const state = bundleCtrl.getRemoteOrganizersState();
    const ownProjectIds = [...new Set([...localProjectIds, ...conversationProjectIds,
      ...ownConfig.projectOrder, ...ownConfig.hibernatedProjectIds, ...ownConfig.expandedProjectIds,
      ...Object.keys(ownConfig.projectCategory), ...Object.keys(ownConfig.projectNames)]
      .filter(id => typeof id === 'string' && /^[a-zA-Z0-9._:~-]{1,200}$/.test(id) && !id.startsWith('rc~') && !cloudProjectIds.has(id)))];
    const pendingWrites = Object.values(state.peers).filter(peer => peer.dirty)
      .map(({ deviceId, config, updatedAtMs }) => ({ targetDeviceId: deviceId, config, updatedAtMs }));
    const result = await familyReporter.syncOrganizers({
      ownConfig, ownUpdatedAtMs: ownConfig.updatedAtMs, ownProjectIds, pendingWrites, force
    });
    if (!result.ok || closed || superseded) return;
    // 请求期间可能有窗口保存，必须与最新落盘版本比较。
    const current = bundleCtrl.getState().activeConfig;
    if (!current.enabled || current.modules?.projectOrganizer === false) return;
    const self = result.self;
    if (self?.config && self.updatedAtMs > current.projectOrganizer.updatedAtMs) {
      const saved = bundleCtrl.saveProjectOrganizerConfig(self.config, { updatedAtMs: self.updatedAtMs });
      if (!saved.ok) throw new Error(saved.error);
      await broadcastOrganizer(saved.projectOrganizer, 'local');
    }
    const merged = bundleCtrl.mergeRemoteOrganizersFromServer(result);
    if (JSON.stringify(state) !== JSON.stringify(merged)) await broadcastOrganizer(merged, 'remote');
  }

  function syncOrganizers(force = false, hasRemote = false) {
    if (!familyReporter?.syncOrganizers || safeMode || closed || superseded || organizerTimer) return;
    if (organizerPending) return organizerPending;
    const { activeConfig } = bundleCtrl.getState();
    if (!activeConfig.enabled || activeConfig.modules?.projectOrganizer === false) return;
    if (!force && Date.now() - lastOrganizerSync < (hasRemote ? organizerRemoteIntervalMs : organizerIntervalMs)) return;
    lastOrganizerSync = Date.now();
    organizerPending = exchangeOrganizers(force)
      .catch(err => console.warn('分类卡同步失败', err.message))
      .finally(() => { organizerPending = null; });
    return organizerPending;
  }

  function scheduleOrganizerPush() {
    clearTimeout(organizerTimer);
    const timer = setTimeout(async () => {
      await organizerPending;
      if (closed || organizerTimer !== timer) return;
      organizerTimer = null;
      void syncOrganizers(true);
    }, organizerDebounceMs);
    organizerTimer = timer;
  }

  function clearImmediateDiscoveryTimer() {
    if (immediateDiscoveryTimer) {
      clearTimeout(immediateDiscoveryTimer);
      immediateDiscoveryTimer = null;
    }
  }

  function scheduleImmediateTargetDiscovery(delayMs = 60) {
    if (runOnce || superseded || closed) return;
    lastTargetDiscoveryMs = 0;
    if (isSyncing) {
      pendingImmediateDiscovery = true;
      return;
    }
    if (immediateDiscoveryTimer) return;
    const waitMs = Number.isFinite(delayMs) && delayMs >= 0 ? delayMs : 60;
    immediateDiscoveryTimer = setTimeout(() => {
      immediateDiscoveryTimer = null;
      if (runOnce || superseded || closed) return;
      if (isSyncing) {
        pendingImmediateDiscovery = true;
        return;
      }
      void sync().catch(() => {});
    }, waitMs);
    immediateDiscoveryTimer.unref?.();
  }

  function triggerFastWatch(durationMs = 30000) {
    fastWatchUntilMs = Math.max(fastWatchUntilMs, Date.now() + durationMs);
    if (typeof onFastWatch === 'function') {
      try {
        onFastWatch(FAST_WATCH_INTERVAL_MS);
      } catch {}
    }
  }

  function checkLockOwnership() {
    if (superseded) return false;
    const activeLock = typeof getPidLock === 'function' ? getPidLock() : pidLock;
    if (runOnce || !activeLock || typeof activeLock.isOwner !== 'function') return true;
    if (activeLock.isOwner()) return true;
    superseded = true;
    const newerPid = typeof activeLock.getOwnerPid === 'function' ? activeLock.getOwnerPid() : null;
    console.log(
      `[Daemon] Superseded by newer daemon${newerPid ? ` (PID ${newerPid})` : ''}; shutting down cleanly.`
    );
    closeAll();
    if (typeof onSuperseded === 'function') {
      onSuperseded(newerPid);
    } else {
      process.exit(0);
    }
    return false;
  }

  function resolveParentThemeMode(targetId, channel) {
    let curId = targetId;
    for (let depth = 0; depth < 6 && curId; depth += 1) {
      const meta = targetMetaMap.get(curId);
      const pid = meta?.parentId || null;
      if (pid && targetThemeModes.has(pid)) {
        return targetThemeModes.get(pid);
      }
      curId = pid;
    }
    for (const [id, mode] of targetThemeModes.entries()) {
      const meta = targetMetaMap.get(id);
      if (!channel || !meta?.channel || meta.channel === channel) {
        return mode;
      }
    }
    return '';
  }

  async function relayThemeModeToChildIframes(parentId, channel, mode) {
    if (mode !== 'dark' && mode !== 'light') return;
    for (const [id, entry] of attachedTargets.entries()) {
      if (!entry.isSwarmIframe || !entry.hostConfirmed) continue;
      if (channel && entry.endpoint?.channel && entry.endpoint.channel !== channel) continue;
      if (parentId && entry.parentId && entry.parentId !== parentId) {
        const resolved = resolveParentThemeMode(id, entry.endpoint?.channel);
        if (resolved && resolved !== mode) continue;
      }
      try {
        await entry.send('Runtime.evaluate', {
          expression: `window.__ag_host_theme_mode = ${JSON.stringify(mode)}; if (typeof window.__ag_set_host_theme_mode === 'function') window.__ag_set_host_theme_mode(${JSON.stringify(mode)});`,
          returnByValue: false
        });
        if (entry.updateNewDocScript) {
          await entry.updateNewDocScript();
        }
      } catch {}
    }
  }

  async function resolveCurrentQuota({ force = false, activeModel = '' } = {}) {
    if (!quotaClient) return createUnavailableQuota();
    try {
      return await quotaClient.refreshQuota({ force, activeModel });
    } catch {
      return typeof quotaClient.getCachedQuota === 'function'
        ? quotaClient.getCachedQuota(activeModel)
        : createUnavailableQuota();
    }
  }

  function attachTarget(target, endpoint, targetKind = 'page') {
    const wsUrl = target.webSocketDebuggerUrl;
    if (!isLoopbackWsUrl(wsUrl)) return Promise.resolve(false);
    const isSwarmIframe = targetKind === 'swarm-iframe';

    return new Promise((resolveAttach) => {
      let settled = false;
      const finishAttach = (ok) => {
        if (!settled) {
          settled = true;
          resolveAttach(ok);
        }
      };
      const attachTimeout = setTimeout(() => finishAttach(false), 3000);

      try {
        const ws = new WebSocket(wsUrl);
        let msgId = 1;
        let activeCascadeIds = [];
        const pushedSessions = new Map();
        let lastQuotaOnlySig = '';
        let evalScriptId = null;
        let hostConfirmed = isSwarmIframe;
        let currentTargetUrl = target.url || '';
        let mainFrameId = null;
        const defaultContextFrameMap = new Map();
        const mainFrameContextIds = new Set();
        const pendingCallbacks = new Map();

        const parseCascadeIdList = (raw) => {
          const out = [];
          const pushId = (val) => {
            const s = String(val || '').trim();
            if (isSupportedCascadeId(s) && !out.includes(s)) out.push(s);
          };
          if (Array.isArray(raw)) {
            for (const item of raw) pushId(item);
            return out.slice(0, 6);
          }
          const str = String(raw || '').trim();
          if (!str) return out;
          if (str.startsWith('[')) {
            try {
              const parsed = JSON.parse(str);
              if (Array.isArray(parsed)) {
                for (const item of parsed) pushId(item);
                return out.slice(0, 6);
              }
            } catch {}
          }
          for (const part of str.split(/[,\s]+/)) pushId(part);
          return out.slice(0, 6);
        };

        const send = (method, params = {}) =>
          new Promise((resolve) => {
            if (ws.readyState !== WebSocket.OPEN) return resolve(null);
            const id = msgId++;
            const timer = setTimeout(() => {
              pendingCallbacks.delete(id);
              resolve(null);
            }, 2500);
            pendingCallbacks.set(id, (msg) => {
              clearTimeout(timer);
              resolve(msg);
            });
            ws.send(JSON.stringify({ id, method, params }));
          });

        const buildEffectiveScript = () => {
          const { cachedInjectScript } = bundleCtrl.getState();
          if (!isSwarmIframe) return cachedInjectScript;
          const inheritedMode = resolveParentThemeMode(target.id, endpoint.channel);
          const preamble = inheritedMode ? `window.__ag_host_theme_mode = ${JSON.stringify(inheritedMode)};\n` : '';
          return `${preamble}${cachedInjectScript}`;
        };

        const verifyHostTarget = async () => {
          if (isSwarmIframe) return { isHost: true, timedOut: false };
          const probe = await send('Runtime.evaluate', {
            expression: `(() => {
              const loc = window.location;
              if (loc && loc.protocol === 'vscode-file:') return true;
              const hasNativeBridge = Boolean(
                window.electronNative && (
                  typeof window.electronNative.setTitleBarOverlay === 'function' ||
                  typeof window.electronNative.getZoomLevel === 'function'
                )
              );
              return hasNativeBridge;
            })()`,
            returnByValue: true
          });
          if (!probe) return { isHost: false, timedOut: true };
          return { isHost: probe?.result?.result?.value === true, timedOut: false };
        };

        let extensionBound = false;
        const updateNewDocScript = async () => {
          if (!hostConfirmed) return;
          const { activeConfig } = bundleCtrl.getState();
          const needBinding = !isSwarmIframe && activeConfig.enabled && Boolean(extensionHost?.hasExtensions?.());
          if (needBinding !== extensionBound) {
            const res = await send(needBinding ? 'Runtime.addBinding' : 'Runtime.removeBinding', { name: '__agExtCall' });
            if (res?.result) {
              extensionBound = needBinding;
              // CDP 移除绑定后，当前文档仍保留原来的全局函数。
              if (!extensionBound) await send('Runtime.evaluate', { expression: 'delete window.__agExtCall' });
            }
          }
          if (evalScriptId) {
            await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: evalScriptId });
            evalScriptId = null;
          }
          if (activeConfig.enabled) {
            const script = buildEffectiveScript();
            if (script) {
              const addRes = await send('Page.addScriptToEvaluateOnNewDocument', { source: script });
              if (addRes?.result?.identifier) {
                evalScriptId = addRes.result.identifier;
              }
            }
          }
        };

        const inject = async () => {
          if (!hostConfirmed || !checkLockOwnership()) return false;
          const { cachedPatchVersion } = bundleCtrl.getState();
          const script = buildEffectiveScript();
          if (!script) return false;
          const res = await send('Runtime.evaluate', {
            expression: script,
            returnByValue: true
          });
          if (res?.error) {
            console.error(`[Daemon] Injection error on ${target.id}:`, res.error.message || res.error);
            return false;
          }
          if (res?.result?.exceptionDetails) {
            console.error(
              `[Daemon] Injection failed on ${target.id}:`,
              res.result.exceptionDetails.exception?.description || res.result.exceptionDetails.text
            );
            return false;
          }
          const kindLabel = isSwarmIframe ? 'swarm iframe' : 'target';
          if (isSwarmIframe) {
            const swarmOriginKey = getTargetOriginKey(currentTargetUrl) || 'plugin://swarm';
            if (loggedSwarmInjectVersions.get(swarmOriginKey) !== cachedPatchVersion) {
              loggedSwarmInjectVersions.set(swarmOriginKey, cachedPatchVersion);
              console.log(`[Daemon] Injected (${cachedPatchVersion}) into ${kindLabel} ${target.id} [${endpoint.channel}]`);
            }
          } else {
            console.log(`[Daemon] Injected (${cachedPatchVersion}) into ${kindLabel} ${target.id} [${endpoint.channel}]`);
          }
          return true;
        };

        const pushSnapshotToPage = async (snapshot) => {
          if (ws.readyState !== WebSocket.OPEN) return;
          const json = escapeJsonForEval(snapshot);
          await send('Runtime.evaluate', {
            expression: `(window.__ag_last_daemon_hb = Date.now(), window.__ag_latest_telemetry_snapshot = ${json}, window.__ag_render_metrics && window.__ag_render_metrics(window.__ag_latest_telemetry_snapshot))`,
            returnByValue: false
          });
        };

        const queryWatchedCascadeIdsFromPage = async () => {
          const evalRes = await send('Runtime.evaluate', {
            expression: `(function(){
              if (typeof window.__ag_get_watched_cascade_ids === 'function') {
                const list = window.__ag_get_watched_cascade_ids();
                if (Array.isArray(list)) return list;
              }
              const out = [];
              const add = (id) => {
                const s = String(id || '').trim();
                if (s.length <= 200 && !s.includes('..') && (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s) || /^rc~[a-zA-Z0-9._:-]+~[a-zA-Z0-9._~:-]+$/.test(s)) && !out.includes(s)) out.push(s);
              };
              if (window.__ag_watched_cascade_id) add(window.__ag_watched_cascade_id);
              document.querySelectorAll('[data-testid="conversation-view"]').forEach((el) => {
                add(el.getAttribute('data-cascade-id') || el.getAttribute('data-quotable-pane-cascade-id'));
              });
              const m = window.location.pathname.match(/\\/c\\/([^/?#]+)/i);
              if (m) {
                try { add(decodeURIComponent(m[1])); } catch {}
              } else if (!document.querySelector('[data-testid="home-greeting"]')) {
                const el = document.querySelector('[data-testid=conversation-row-sidebar][data-selected=true]');
                if (el) add(el.getAttribute('data-cascade-id'));
              }
              document.querySelectorAll('[data-testid="side-question-tab-conversation"][data-cascade-id]').forEach((el) => {
                if (!el.querySelector('[data-testid="side-question-tab-empty"]')) {
                  add(el.getAttribute('data-cascade-id'));
                }
              });
              return out;
            })()`,
            returnByValue: true
          });
          return parseCascadeIdList(evalRes?.result?.result?.value);
        };

        let metricsSyncInFlight = null;
        let pendingMetricsSync = null;

        const runSyncMetricsPass = async (force = false, { forceQuota = false, explicitIds = null } = {}) => {
          if (isSwarmIframe || !hostConfirmed || ws.readyState !== WebSocket.OPEN) return;
          const { activeConfig } = bundleCtrl.getState();
          if (!hasAnyTelemetrySurface(activeConfig)) return;

          if (Array.isArray(explicitIds)) {
            activeCascadeIds = explicitIds;
          } else {
            const detected = await queryWatchedCascadeIdsFromPage();
            if (detected.length > 0 || activeCascadeIds.length === 0 || force) {
              activeCascadeIds = detected;
            } else {
              activeCascadeIds = [];
            }
          }
          for (const existingCid of [...pushedSessions.keys()]) {
            if (!activeCascadeIds.includes(existingCid)) {
              pushedSessions.delete(existingCid);
            }
          }

          const hasUnpushedSession = activeCascadeIds.some((cid) => {
            const p = pushedSessions.get(cid);
            return !p || !p.hash;
          });
          const cachedBaseQuota =
            !forceQuota && hasUnpushedSession && quotaClient && typeof quotaClient.getCachedQuota === 'function'
              ? quotaClient.getCachedQuota('')
              : null;
          let baseQuota;
          if (cachedBaseQuota && cachedBaseQuota.source && cachedBaseQuota.source !== 'unavailable') {
            baseQuota = cachedBaseQuota;
            void resolveCurrentQuota({ force: false }).catch(() => {});
          } else {
            baseQuota = await resolveCurrentQuota({ force: forceQuota });
          }
          if (usageAnalyticsReader && typeof usageAnalyticsReader.recordQuotaSnapshot === 'function') {
            usageAnalyticsReader.recordQuotaSnapshot(baseQuota);
          }
          const quotaSig = `${baseQuota.source}:${baseQuota.fetchedAtMs || 0}:${baseQuota.pools?.gemini?.['5h']?.remainingPct ?? ''}:${baseQuota.pools?.claude?.['5h']?.remainingPct ?? ''}`;

          if (activeCascadeIds.length === 0) {
            const quotaOnlySig = `quota-only@${quotaSig}`;
            if (force || forceQuota || quotaOnlySig !== lastQuotaOnlySig) {
              lastQuotaOnlySig = quotaOnlySig;
              await pushSnapshotToPage(buildQuotaOnlySnapshot(baseQuota));
            }
            return;
          }

          lastQuotaOnlySig = '';
          const snapshotIds = [...activeCascadeIds];
          for (const cid of snapshotIds) {
            if (pendingMetricsSync?.explicitIds && !pendingMetricsSync.explicitIds.includes(cid)) {
              continue;
            }
            const prev = pushedSessions.get(cid) || { hash: '', pendingActive: false, model: '' };
            let rawSig = hasSqlite() && isLocalUuid(cid) ? getDbSignature(cid, endpoint.conversationsDir) : null;
            let remoteSource = null;
            if (!rawSig && activeConfig.modules?.sshRemote === true && isLocalUuid(cid)) {
              remoteSource = sshRemoteCtrl.getRemoteMetricsSource(cid, {
                sshHosts: activeConfig.sshHosts,
                force
              });
              if (remoteSource?.sig && typeof remoteSource.openDb === 'function') {
                rawSig = remoteSource.sig;
              }
            }
            if (!rawSig) {
              const scopedQuota = prev.model ? quotaClient?.getCachedQuota?.(prev.model) ?? baseQuota : baseQuota;
              const lsData = typeof metricsReader.buildLsConversationMetrics === 'function'
                ? await quotaClient?.fetchHostConversationMetrics?.(cid, {
                    force: force || !prev.hash,
                    onPartial: !prev.hash
                      ? (partialLs) => {
                          if (pendingMetricsSync?.explicitIds && !pendingMetricsSync.explicitIds.includes(cid)) return;
                          const partialPayload = metricsReader.buildLsConversationMetrics(cid, partialLs, {
                            quota: scopedQuota
                          });
                          if (partialPayload?.hasData) {
                            const pModel = partialPayload.session?.model || '';
                            if (pModel) partialPayload.quota = quotaClient?.getCachedQuota?.(pModel) ?? scopedQuota;
                            void pushSnapshotToPage(partialPayload).catch(() => {});
                          }
                        }
                      : null
                  })
                : null;
              const sessionKey = `${cid}@ls:${lsData?.sig ?? 'empty'}|lim:${activeConfig.manualContextLimit || 0}:${activeConfig.fallbackContextLimit || 256000}|q:${quotaSig}`;
              if (!force && !forceQuota && sessionKey === prev.hash) continue;
              const payload = lsData
                ? metricsReader.buildLsConversationMetrics(cid, lsData, { quota: scopedQuota })
                : buildQuotaOnlySnapshot(scopedQuota);
              if (!lsData) {
                payload.cid = cid;
                payload.cascadeId = cid;
                if (payload.session) payload.session.id = cid;
              }
              const activeModel = payload.session?.model || '';
              if (activeModel) payload.quota = quotaClient?.getCachedQuota?.(activeModel) ?? scopedQuota;
              await pushSnapshotToPage(payload);
              pushedSessions.set(cid, {
                hash: lsData ? sessionKey : '',
                pendingActive: Boolean(lsData?.active || (payload.status?.pendingKind && payload.status.pendingKind !== 'idle')),
                model: activeModel
              });
              continue;
            }
            const isRemote = Boolean(remoteSource?.sig && typeof remoteSource.openDb === 'function');
            const lsSig = prev.pendingActive && !isRemote ? getLsLogSig(endpoint.lsLogFile) : '';
            const scopedQuota =
              quotaClient && typeof quotaClient.getCachedQuota === 'function' && prev.model
                ? quotaClient.getCachedQuota(prev.model)
                : baseQuota;

            // Fast first-frame push on conversation switch so local SQLite speed & tokens appear in <5ms
            // without waiting on StreamAgentStateUpdates RPC.
            const cachedHostCtx =
              !isRemote && quotaClient && typeof quotaClient.getCachedHostContext === 'function'
                ? quotaClient.getCachedHostContext(cid)
                : null;
            let fastPushedSig = '';
            if ((force || !prev.hash) && !isRemote && !cachedHostCtx && rawSig !== 'empty') {
              const fastPayload = metricsReader.parseConversationMetrics(cid, endpoint.conversationsDir, {
                lsLogFile: endpoint.lsLogFile,
                lsSig,
                hostContext: null,
                quota: scopedQuota
              });
              if (fastPayload && !fastPayload.transientError && fastPayload.hasData) {
                const fastModel = fastPayload.session?.model || '';
                if (fastModel && quotaClient && typeof quotaClient.getCachedQuota === 'function') {
                  fastPayload.quota = quotaClient.getCachedQuota(fastModel);
                }
                fastPushedSig = fastPayload.sig || 'fast';
                await pushSnapshotToPage(fastPayload);
              }
            }

            // Local conversations may enrich context composition with authoritative LS 8-category tokenGroups.
            let hostContext = cachedHostCtx;
            if (!isRemote && rawSig !== 'empty' && quotaClient && typeof quotaClient.fetchHostContextComposition === 'function') {
              hostContext = await quotaClient
                .fetchHostContextComposition(cid, { sig: rawSig, force: forceQuota || !prev.hash })
                .catch(() => cachedHostCtx);
            }
            const hostCtxSig = hostContext
              ? `${hostContext.usedTokens}:${hostContext.maxTokens}:${hostContext.groups.length}`
              : 'fallback';
            const sessionKey = `${cid}@${rawSig}|lim:${activeConfig.manualContextLimit || 0}:${activeConfig.fallbackContextLimit || 256000}|hc:${hostCtxSig}|q:${quotaSig}${lsSig ? `|ls:${lsSig}` : ''}`;
            if (!force && !forceQuota && sessionKey === prev.hash) continue;

            let payload = metricsReader.parseConversationMetrics(
              cid,
              endpoint.conversationsDir,
              isRemote
                ? {
                    cacheKey: `ssh://${remoteSource.host || 'remote'}/${cid}`,
                    rawDbSig: remoteSource.sig,
                    openDb: remoteSource.openDb,
                    lsLogFile: '',
                    lsSig: '',
                    hostContext: null,
                    quota: scopedQuota
                  }
                : {
                    lsLogFile: endpoint.lsLogFile,
                    lsSig,
                    hostContext,
                    quota: scopedQuota
                  }
            );
            if (!payload || payload.transientError) {
              if (payload?.cachedPayload) {
                if (force || !prev.hash) await pushSnapshotToPage(payload.cachedPayload);
                continue;
              }
              if (!isRemote && typeof metricsReader.buildLsConversationMetrics === 'function' && quotaClient?.fetchHostConversationMetrics) {
                const lsFallback = await quotaClient.fetchHostConversationMetrics(cid, { force: true }).catch(() => null);
                if (lsFallback) {
                  payload = metricsReader.buildLsConversationMetrics(cid, lsFallback, { quota: scopedQuota });
                }
              }
              if (!payload || payload.transientError) continue;
            }

            // Ensure activePoolKey reflects the latest resolved model from this conversation.
            const activeModel = payload.session?.model || '';
            if (activeModel && quotaClient && typeof quotaClient.getCachedQuota === 'function') {
              const refreshedQuota = quotaClient.getCachedQuota(activeModel);
              payload.quota = refreshedQuota;
            }

            const nextPendingActive = Boolean(
              payload.session?.compacting ||
                payload.status?.pendingRetrying ||
                (payload.status?.pendingKind && payload.status.pendingKind !== 'idle')
            );
            if (!fastPushedSig || payload.sig !== fastPushedSig || hostContext) {
              await pushSnapshotToPage(payload);
            }
            pushedSessions.set(cid, { hash: sessionKey, pendingActive: nextPendingActive, model: activeModel });
          }
        };

        const syncMetricsForSession = (force = false, opts = {}) => {
          const forceQuota = Boolean(opts?.forceQuota);
          const explicitIds = Array.isArray(opts?.explicitIds) ? opts.explicitIds : null;
          if (metricsSyncInFlight) {
            if (!pendingMetricsSync) {
              pendingMetricsSync = { force: Boolean(force), forceQuota, explicitIds };
            } else {
              pendingMetricsSync.force = pendingMetricsSync.force || Boolean(force);
              pendingMetricsSync.forceQuota = pendingMetricsSync.forceQuota || forceQuota;
              if (explicitIds !== null) pendingMetricsSync.explicitIds = explicitIds;
            }
            return metricsSyncInFlight;
          }
          metricsSyncInFlight = (async () => {
            let curForce = Boolean(force);
            let curOpts = { forceQuota, explicitIds };
            while (true) {
              await runSyncMetricsPass(curForce, curOpts);
              if (!pendingMetricsSync || ws.readyState !== WebSocket.OPEN) break;
              const nextReq = pendingMetricsSync;
              pendingMetricsSync = null;
              curForce = nextReq.force;
              curOpts = { forceQuota: nextReq.forceQuota, explicitIds: nextReq.explicitIds };
            }
          })().finally(() => {
            metricsSyncInFlight = null;
          });
          return metricsSyncInFlight;
        };

        const checkAndInject = async () => {
          if (!hostConfirmed || !checkLockOwnership()) return;
          try {
            const { activeConfig, cachedPatchVersion } = bundleCtrl.getState();
            const checkRes = await send('Runtime.evaluate', {
              expression:
                '((window.__ag_last_daemon_hb = Date.now()), window.__ag_refresh_wait_ui && window.__ag_refresh_wait_ui(), window.__ag_patch_version === ' +
                JSON.stringify(cachedPatchVersion) +
                ' && (' +
                JSON.stringify(!activeConfig.enabled) +
                ' || (window.__ag_body_ready === true && !!document.getElementById("ag-codex-theme"))))',
              returnByValue: true
            });
            if (checkRes?.result?.result?.value !== true) {
              await inject();
              await syncMetricsForSession(true);
            }
          } catch {}
        };

        let initialAttachDone = false;
        let navDebounceTimer = null;

        ws.addEventListener('open', async () => {
          await send('Page.enable');
          const ftRes = await send('Page.getFrameTree');
          mainFrameId = ftRes?.result?.frameTree?.frame?.id || target.id;
          await send('Runtime.enable');
          for (const [ctxId, fId] of defaultContextFrameMap.entries()) {
            if (fId === mainFrameId) mainFrameContextIds.add(ctxId);
          }

          const { isHost, timedOut } = await verifyHostTarget();
          if (!isHost) {
            const origin = getTargetOriginKey(currentTargetUrl);
            skippedNonHostTargets.set(
              target.id,
              getNextSkippedTargetEntry(skippedNonHostTargets.get(target.id), {
                origin,
                nowMs: Date.now(),
                timedOut
              })
            );
            try {
              ws.close();
            } catch {}
            clearTimeout(attachTimeout);
            finishAttach(false);
            return;
          }
          skippedNonHostTargets.delete(target.id);
          hostConfirmed = true;
          const entryRef = attachedTargets.get(target.id);
          if (entryRef) entryRef.hostConfirmed = true;
          hadAttachedTarget = true;
          fastWatchUntilMs = 0;
          if (!isSwarmIframe && typeof cdpRelaunchCtrl.markCdpAttached === 'function') {
            cdpRelaunchCtrl.markCdpAttached(endpoint.channel);
          }

          const kindLabel = isSwarmIframe ? 'swarm iframe' : 'target';
          if (isSwarmIframe) {
            const swarmOriginKey = getTargetOriginKey(currentTargetUrl) || 'plugin://swarm';
            if (!loggedSwarmAttachedOrigins.has(swarmOriginKey)) {
              loggedSwarmAttachedOrigins.add(swarmOriginKey);
              console.log(
                `[Daemon] Attached ${kindLabel}: ${target.id} (${target.title || 'Untitled'}) [${endpoint.channel}]`
              );
            }
          } else {
            console.log(
              `[Daemon] Attached ${kindLabel}: ${target.id} (${target.title || 'Untitled'}) [${endpoint.channel}]`
            );
          }
          // Privileged bindings are ONLY registered on confirmed top-level host pages, never on subtargets/iframes.
          if (!isSwarmIframe) {
            await send('Target.setDiscoverTargets', { discover: true }).catch(() => {});
            await send('Runtime.addBinding', { name: '__agRequestMetrics' });
            await send('Runtime.addBinding', { name: '__agRequestQuotaRefresh' });
            await send('Runtime.addBinding', { name: '__agSyncHostThemeMode' });
            await send('Runtime.addBinding', { name: '__agRequestPromptSuggestion' });
            await send('Runtime.addBinding', { name: '__agGetSettingsState' });
            await send('Runtime.addBinding', { name: '__agUpdateSettings' });
            await send('Runtime.addBinding', { name: '__agOpenExternalUrl' });
            await send('Runtime.addBinding', { name: '__agGetProjectOrganizerData' });
            await send('Runtime.addBinding', { name: '__agSaveProjectOrganizerConfig' });
            await send('Runtime.addBinding', { name: '__agRequestUsageAnalytics' });
          }
          await updateNewDocScript();
          const ok = await inject();
          if (!isSwarmIframe) {
            const modeRes = await send('Runtime.evaluate', {
              expression: `document.documentElement ? (document.documentElement.getAttribute('data-ag-theme-mode') || '') : ''`,
              returnByValue: true
            });
            const resolvedMode = String(modeRes?.result?.result?.value || '').trim();
            if (resolvedMode === 'dark' || resolvedMode === 'light') {
              targetThemeModes.set(target.id, resolvedMode);
            }
            await syncMetricsForSession(true);
          }
          initialAttachDone = true;
          clearTimeout(attachTimeout);
          finishAttach(ok);
        });

        ws.addEventListener('message', (event) => {
          try {
            const msg = JSON.parse(String(event.data));
            if (msg.id && pendingCallbacks.has(msg.id)) {
              const cb = pendingCallbacks.get(msg.id);
              pendingCallbacks.delete(msg.id);
              cb(msg);
              return;
            }
            if (msg.method === 'Runtime.executionContextCreated') {
              const ctx = msg.params?.context;
              if (ctx && typeof ctx.id === 'number' && ctx.auxData?.isDefault === true) {
                const frameId = String(ctx.auxData.frameId || '');
                defaultContextFrameMap.set(ctx.id, frameId);
                if (mainFrameId && frameId === mainFrameId) {
                  mainFrameContextIds.add(ctx.id);
                }
              }
              return;
            }
            if (msg.method === 'Runtime.executionContextDestroyed') {
              const ctxId = msg.params?.executionContextId;
              if (typeof ctxId === 'number') {
                defaultContextFrameMap.delete(ctxId);
                mainFrameContextIds.delete(ctxId);
              }
              return;
            }
            if (msg.method === 'Runtime.executionContextsCleared') {
              defaultContextFrameMap.clear();
              mainFrameContextIds.clear();
              return;
            }
            if (msg.method === 'Runtime.bindingCalled') {
              const callerCtxId = msg.params?.executionContextId;
              if (
                isSwarmIframe ||
                !hostConfirmed ||
                typeof callerCtxId !== 'number' ||
                (mainFrameContextIds.size > 0 && !mainFrameContextIds.has(callerCtxId))
              ) {
                return;
              }
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agExtCall') {
              if (extensionBound && mainFrameContextIds.has(msg.params.executionContextId) &&
                  extensionHost?.hasExtensions?.() && bundleCtrl.getState().activeConfig.enabled) {
                void replyExtension(msg.params, send);
              }
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agRequestMetrics') {
              const nextIds = parseCascadeIdList(msg.params.payload);
              for (const existingCid of [...pushedSessions.keys()]) {
                if (!nextIds.includes(existingCid)) {
                  pushedSessions.delete(existingCid);
                }
              }
              for (const cid of nextIds) {
                const prev = pushedSessions.get(cid);
                if (prev) pushedSessions.set(cid, { hash: '', pendingActive: prev.pendingActive, model: prev.model });
              }
              void syncMetricsForSession(true, { explicitIds: nextIds });
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agRequestQuotaRefresh') {
              void syncMetricsForSession(true, { forceQuota: true });
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agSyncHostThemeMode') {
              const nextMode = String(msg.params.payload || '').trim();
              if (nextMode === 'dark' || nextMode === 'light') {
                const prevMode = targetThemeModes.get(target.id);
                targetThemeModes.set(target.id, nextMode);
                if (prevMode !== nextMode) {
                  relayThemeModeToChildIframes(target.id, endpoint.channel, nextMode);
                }
              }
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agRequestPromptSuggestion') {
              if (isSwarmIframe || !hostConfirmed) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const reqId = String(req?.reqId || '');
              const replyPromptSuggestion = async (outObj) => {
                if (ws.readyState !== WebSocket.OPEN) return;
                const payloadJson = escapeJsonForEval(outObj);
                try {
                  await send('Runtime.evaluate', {
                    expression: `if (typeof window.__ag_on_prompt_suggestion === 'function') { window.__ag_on_prompt_suggestion(${JSON.stringify(reqId)}, ${payloadJson}); }`,
                    returnByValue: false
                  });
                } catch {}
              };
              const { activeConfig } = bundleCtrl.getState();
              if (!promptSuggester || !activeConfig.enabled || !activeConfig.modules.promptSuggestions) {
                if (reqId) {
                  void replyPromptSuggestion({ ok: false, completed: false, suggestion: '' });
                }
                return;
              }
              const fingerprint = String(req?.fingerprint || '').trim();
              const conversationId = String(req?.conversationId || '').trim().slice(0, 200);
              const paneSlotRaw = typeof req?.paneSlot === 'string' ? req.paneSlot.trim().toLowerCase() : '';
              const paneSlot = /^[a-z]+:\d+$/.test(paneSlotRaw) ? paneSlotRaw : '';
              const targetKey = target && target.id ? `target:${target.id}` : 'target:default';
              const scopeId = paneSlot ? `${targetKey}|${paneSlot}` : conversationId || targetKey;
              const lastUser = sliceTailUtf16(req?.lastUser, 1500);
              const lastAssistant = sliceTailUtf16(req?.lastAssistant, 3200);
              const initialGoal = sliceTailUtf16(req?.initialGoal, 480);
              const rawHistory = Array.isArray(req?.recentHistory) ? req.recentHistory.slice(-8) : [];
              const recentHistory = rawHistory
                .map((item, i) => {
                  const near = rawHistory.length - i <= 3;
                  if (!item || typeof item !== 'object') return null;
                  const u = sliceTailUtf16(item.user, near ? 500 : 320);
                  const a = sliceTailUtf16(item.assistant, near ? 900 : 450);
                  return u || a ? { user: u, assistant: a } : null;
                })
                .filter(Boolean);
              const justCompacted = Boolean(req?.justCompacted);
              const force = Boolean(req?.force);
              const manual = Boolean(req?.manual);
              const conversationsDir = endpoint.conversationsDir || '';
              const fetchRemoteContext =
                quotaClient && typeof quotaClient.fetchHostConversationPromptContext === 'function'
                  ? (cid, opts) => quotaClient.fetchHostConversationPromptContext(cid, opts)
                  : null;
              void (async () => {
                let out;
                try {
                  if (typeof promptSuggester.suggestWithMeta === 'function') {
                    const res = await promptSuggester.suggestWithMeta({
                      fingerprint,
                      conversationId,
                      conversationsDir,
                      scopeId,
                      initialGoal,
                      recentHistory,
                      justCompacted,
                      force,
                      manual,
                      lastUser,
                      lastAssistant,
                      fetchRemoteContext
                    });
                    out = {
                      ok: true,
                      completed: Boolean(res?.completed),
                      suggestion: String(res?.suggestion || ''),
                      modelInvalid: Boolean(res?.modelInvalid),
                      invalidModel: String(res?.invalidModel || ''),
                      errorReason: String(res?.errorReason || '')
                    };
                  } else {
                    const suggestion = await promptSuggester.suggest({
                      fingerprint,
                      conversationId,
                      conversationsDir,
                      scopeId,
                      initialGoal,
                      recentHistory,
                      justCompacted,
                      force,
                      manual,
                      lastUser,
                      lastAssistant
                    });
                    out = { ok: true, completed: true, suggestion: String(suggestion || '') };
                  }
                } catch (err) {
                  out = {
                    ok: false,
                    completed: false,
                    suggestion: '',
                    error: err?.message || String(err || 'prompt suggestion failed')
                  };
                }
                await replyPromptSuggestion(out);
              })();
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agRequestUsageAnalytics') {
              if (isSwarmIframe || !hostConfirmed || ws.readyState !== WebSocket.OPEN) return;
              let req;
              try {
                req = JSON.parse(msg.params.payload);
              } catch {
                return;
              }
              if (typeof req?.reqId !== 'string' || !req.reqId) return;
              const reqId = req.reqId;
              const replyUsageAnalytics = async (outObj) => {
                if (ws.readyState !== WebSocket.OPEN) return;
                const payloadJson = escapeJsonForEval(outObj);
                try {
                  await send('Runtime.evaluate', {
                    expression: `if (typeof window.__ag_on_usage_analytics === 'function') { window.__ag_on_usage_analytics(${JSON.stringify(reqId)}, ${payloadJson}); }`,
                    returnByValue: false
                  });
                } catch {}
              };
              const { activeConfig } = bundleCtrl.getState();
              if (!usageAnalyticsReader || !activeConfig.enabled || !activeConfig.modules?.usageAnalytics) {
                void replyUsageAnalytics({ ok: false, sqliteAvailable: Boolean(usageAnalyticsReader), error: 'disabled' });
                return;
              }
              void (async () => {
                try {
                  const host = typeof req.host === 'string' ? req.host.trim() : '';
                  let out;
                  if (host) {
                    out = await usageAnalyticsReader.getRemoteUsageAnalytics(
                      host,
                      (request) => sshRemoteCtrl.requestUsage?.(host, request, bundleCtrl.getState().activeConfig),
                      req
                    );
                  } else {
                    const localEnv = {
                      promptSuggestionsEnabled: Boolean(activeConfig.modules?.promptSuggestions),
                      promptSuggestionModel: activeConfig.promptSuggestionModel || ''
                    };
                    const quotaRes = await resolveCurrentQuota({ force: Boolean(req.forceQuota) }).catch(() => null);
                    out = await usageAnalyticsReader.getUsageAnalytics(endpoint.conversationsDir, {
                      ...req,
                      localEnv,
                      quota: quotaRes
                    });
                    if (out && typeof out === 'object' && quotaRes) {
                      out.quota = quotaRes;
                    }
                  }
                  await replyUsageAnalytics(out);
                } catch (err) {
                  console.warn(`[Daemon] Usage analytics request failed: ${err?.message || err}`);
                  await replyUsageAnalytics({ ok: false, error: err?.message || 'Usage scan failed' });
                }
              })();
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agOpenExternalUrl') {
              if (isSwarmIframe || !hostConfirmed) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const key = String(req?.key || '').trim();
              if (key) openAllowlistedExternalLink(key);
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agGetProjectOrganizerData') {
              if (isSwarmIframe || !hostConfirmed) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const reqId = String(req?.reqId || '');
              const force = Boolean(req?.force);
              void (async () => {
                const { activeConfig } = bundleCtrl.getState();
                let convRes = { ok: false, lsAvailable: false, conversations: [], fetchedAtMs: 0 };
                if (
                  activeConfig.enabled &&
                  activeConfig.modules?.projectOrganizer !== false &&
                  quotaClient &&
                  typeof quotaClient.listConversations === 'function'
                ) {
                  try {
                    const maxPages = Number.isInteger(req?.maxPages) ? Math.max(1, Math.min(4, req.maxPages)) : 4;
                    convRes = await quotaClient.listConversations({ force, maxPages, includeArchived: false });
                  } catch (err) {
                    convRes = {
                      ok: false,
                      lsAvailable: false,
                      conversations: [],
                      fetchedAtMs: 0,
                      error: err?.message || '读取本地会话列表失败'
                    };
                  }
                }
                if (Array.isArray(req?.localProjectIds)) localProjectIds = req.localProjectIds;
                if (Array.isArray(req?.cloudProjectIds)) cloudProjectIds = new Set(req.cloudProjectIds);
                if (convRes.lsAvailable && Array.isArray(convRes.conversations))
                  conversationProjectIds = convRes.conversations.map(c => c.projectId);
                // 本机会话强刷独立于云端手动刷新，编辑写回仍走防抖通道。
                const forceSync = Boolean(req?.forceSync) && Date.now() - lastOrganizerSync >= organizerManualCooldownMs;
                void syncOrganizers(forceSync, Array.isArray(req?.remoteLocations) && req.remoteLocations.length > 0);
                const out = {
                  ok: true,
                  remoteOrganizers: remoteState(),
                  lsAvailable: Boolean(convRes.lsAvailable),
                  fetchedAtMs: Number(convRes.fetchedAtMs || 0),
                  error: String(convRes.error || ''),
                  config: bundleCtrl.getState().activeConfig.projectOrganizer,
                  cloudConfig: bundleCtrl.getState().activeConfig.cloudProjectOrganizer,
                  conversations: Array.isArray(convRes.conversations) ? convRes.conversations : []
                };
                if (ws.readyState === WebSocket.OPEN) {
                  const payloadJson = escapeJsonForEval(out);
                  try {
                    await send('Runtime.evaluate', {
                      expression: `if (typeof window.__ag_on_project_organizer_data === 'function') { window.__ag_on_project_organizer_data(${JSON.stringify(reqId)}, ${payloadJson}); }`,
                      returnByValue: false
                    });
                  } catch {}
                }
              })();
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agSaveProjectOrganizerConfig') {
              if (isSwarmIframe || !hostConfirmed) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const reqId = String(req?.reqId || '');
              const nextPo = req?.projectOrganizer && typeof req.projectOrganizer === 'object' ? req.projectOrganizer : {};
              void (async () => {
                const scope = req?.scope ?? { kind: 'local' };
                const remote = scope.kind === 'remote';
                const updatedAtMs = Date.now();
                let writeRes;
                if (remote) {
                  writeRes = bundleCtrl.saveRemoteOrganizerConfig({ locationId: scope.locationId,
                    deviceId: scope.deviceId, config: nextPo, updatedAtMs });
                } else if (scope.kind === 'cloud') {
                  writeRes = bundleCtrl.saveCloudProjectOrganizerConfig(nextPo, { updatedAtMs });
                } else if (scope.kind === 'local' && bundleCtrl.saveProjectOrganizerConfig) {
                  writeRes = bundleCtrl.saveProjectOrganizerConfig(nextPo, { updatedAtMs });
                } else {
                  writeRes = { ok: false, error: '分类卡保存范围无效' };
                }
                const { activeConfig } = bundleCtrl.getState();
                const remoteOrganizers = writeRes.remoteOrganizers ?? remoteState();
                if (writeRes.ok) {
                  if (scope.kind !== 'cloud') scheduleOrganizerPush();
                  const config = scope.kind === 'cloud' ? activeConfig.cloudProjectOrganizer : activeConfig.projectOrganizer;
                  await broadcastOrganizer(remote ? remoteOrganizers : config, scope.kind, target.id);
                }
                const out = {
                  ok: Boolean(writeRes.ok),
                  error: String(writeRes.error || ''),
                  config: activeConfig.projectOrganizer,
                  cloudConfig: activeConfig.cloudProjectOrganizer,
                  remoteOrganizers
                };
                if (ws.readyState === WebSocket.OPEN) {
                  const payloadJson = escapeJsonForEval(out);
                  try {
                    await send('Runtime.evaluate', {
                      expression: `if (typeof window.__ag_on_project_organizer_saved === 'function') { window.__ag_on_project_organizer_saved(${JSON.stringify(reqId)}, ${payloadJson}); }`,
                      returnByValue: false
                    });
                  } catch {}
                }
              })();
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agGetSettingsState') {
              if (isSwarmIframe || !hostConfirmed) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const reqId = String(req?.reqId || '');
              const includeModels = req?.includeModels !== false;
              const refreshModels = Boolean(req?.refreshModels);
              const forceReload = Boolean(req?.forceReload);
              void (async () => {
                if (forceReload) {
                  try {
                    bundleCtrl.rebuildBundleIfNeeded(true);
                  } catch {}
                  if (promptSuggester && typeof promptSuggester.syncState === 'function') {
                    try {
                      promptSuggester.syncState();
                    } catch {}
                  }
                  if (sshRemoteCtrl && typeof sshRemoteCtrl.syncState === 'function') {
                    try {
                      const stCfg = bundleCtrl.getState().activeConfig;
                      sshRemoteCtrl.syncState({
                        enabled: Boolean(stCfg.enabled && stCfg.modules?.sshRemote),
                        sshHosts: stCfg.sshHosts
                      });
                    } catch {}
                  }
                  if (proRoutingGuardCtrl && typeof proRoutingGuardCtrl.syncState === 'function') {
                    try {
                      const stCfg = bundleCtrl.getState().activeConfig;
                      proRoutingGuardCtrl.syncState({
                        enabled: Boolean(stCfg.enabled && stCfg.modules?.proRoutingGuard),
                        safeMode
                      });
                    } catch {}
                  }
                  for (const entry of attachedTargets.values()) {
                    if (!entry.hostConfirmed) continue;
                    try {
                      if (entry.updateNewDocScript) await entry.updateNewDocScript();
                      if (entry.inject) await entry.inject();
                      if (entry.syncMetricsForSession) await entry.syncMetricsForSession(true, { forceQuota: true });
                    } catch {}
                  }
                }
                const { activeConfig, cachedPatchVersion } = bundleCtrl.getState();
                let modelsInfo = null;
                if (includeModels && promptSuggester && typeof promptSuggester.listModels === 'function') {
                  try {
                    modelsInfo = await promptSuggester.listModels({ force: refreshModels });
                  } catch {}
                }
                const agyStatus =
                  promptSuggester && typeof promptSuggester.getStatus === 'function'
                    ? promptSuggester.getStatus()
                    : { available: false, running: false, starting: false, ready: false, warmed: false, activeModel: '', modelInvalid: false, invalidModel: '', invalidModelReason: '' };
                const out = {
                  ok: true,
                  version: cachedPatchVersion,
                  config: buildPublicSettingsConfig(activeConfig),
                  agyStatus,
                  modelsInfo
                };
                if (ws.readyState === WebSocket.OPEN) {
                  const payloadJson = escapeJsonForEval(out);
                  try {
                    await send('Runtime.evaluate', {
                      expression: `if (typeof window.__ag_on_settings_state === 'function') { window.__ag_on_settings_state(${JSON.stringify(reqId)}, ${payloadJson}); }`,
                      returnByValue: false
                    });
                  } catch {}
                }
              })();
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agUpdateSettings') {
              if (isSwarmIframe || !hostConfirmed) return;
              let req = {};
              try {
                req = msg.params.payload ? JSON.parse(String(msg.params.payload)) : {};
              } catch {}
              const reqId = String(req?.reqId || '');
              const patch = req?.patch && typeof req.patch === 'object' ? req.patch : {};
              void (async () => {
                const writeRes =
                  typeof bundleCtrl.updateUserConfig === 'function'
                    ? bundleCtrl.updateUserConfig(patch)
                    : { ok: false, error: 'updateUserConfig unavailable' };
                if (writeRes.ok) {
                  if (promptSuggester && typeof promptSuggester.syncState === 'function') {
                    promptSuggester.syncState();
                  }
                  const { activeConfig } = bundleCtrl.getState();
                  if (sshRemoteCtrl && typeof sshRemoteCtrl.syncState === 'function') {
                    sshRemoteCtrl.syncState({
                      enabled: Boolean(activeConfig.enabled && activeConfig.modules?.sshRemote),
                      sshHosts: activeConfig.sshHosts
                    });
                  }
                  if (proRoutingGuardCtrl && typeof proRoutingGuardCtrl.syncState === 'function') {
                    proRoutingGuardCtrl.syncState({
                      enabled: Boolean(activeConfig.enabled && activeConfig.modules?.proRoutingGuard),
                      safeMode
                    });
                  }
                  if (!activeConfig.enabled) {
                    targetThemeModes.clear();
                  }
                  for (const entry of attachedTargets.values()) {
                    if (!entry.hostConfirmed) continue;
                    try {
                      if (entry.updateNewDocScript) await entry.updateNewDocScript();
                      if (entry.inject) await entry.inject();
                      if (entry.syncMetricsForSession) await entry.syncMetricsForSession(true);
                    } catch {}
                  }
                }
                const { activeConfig, cachedPatchVersion } = bundleCtrl.getState();
                const agyStatus =
                  promptSuggester && typeof promptSuggester.getStatus === 'function'
                    ? promptSuggester.getStatus()
                    : { available: false, running: false, starting: false, ready: false, warmed: false, activeModel: '' };
                const out = {
                  ok: Boolean(writeRes.ok),
                  error: writeRes.error || '',
                  version: cachedPatchVersion,
                  config: buildPublicSettingsConfig(activeConfig),
                  agyStatus
                };
                if (ws.readyState === WebSocket.OPEN) {
                  const payloadJson = escapeJsonForEval(out);
                  try {
                    await send('Runtime.evaluate', {
                      expression: `if (typeof window.__ag_on_settings_state === 'function') { window.__ag_on_settings_state(${JSON.stringify(reqId)}, ${payloadJson}); }`,
                      returnByValue: false
                    });
                  } catch {}
                }
              })();
              return;
            }
            if (!initialAttachDone) return;
            if (!isSwarmIframe && hostConfirmed) {
              const { activeConfig } = bundleCtrl.getState();
              if (
                shouldTriggerImmediateTargetDiscovery(msg, attachedTargets, {
                  allowedOrigins: activeConfig.allowedOrigins,
                  skippedTargets: skippedNonHostTargets
                })
              ) {
                if (msg.method === 'Page.frameAttached') {
                  const nowMs = Date.now();
                  if (nowMs - lastFrameAttachedDiscoveryMs >= FRAME_ATTACHED_COOLDOWN_MS) {
                    lastFrameAttachedDiscoveryMs = nowMs;
                    scheduleImmediateTargetDiscovery(60);
                  }
                } else {
                  scheduleImmediateTargetDiscovery(60);
                }
                return;
              }
            }
            if (
              msg.method === 'Page.frameNavigated' ||
              msg.method === 'Page.loadEventFired' ||
              msg.method === 'Page.domContentEventFired'
            ) {
              if (!msg.params?.frame || !msg.params.frame.parentId) {
                if (msg.params?.frame?.id) {
                  mainFrameId = msg.params.frame.id;
                  mainFrameContextIds.clear();
                  for (const [ctxId, fId] of defaultContextFrameMap.entries()) {
                    if (fId === mainFrameId) mainFrameContextIds.add(ctxId);
                  }
                }
                if (navDebounceTimer) clearTimeout(navDebounceTimer);
                navDebounceTimer = setTimeout(() => {
                  navDebounceTimer = null;
                  checkAndInject();
                }, 120);
              }
            }
          } catch {}
        });

        const closeHandler = () => {
          clearTimeout(attachTimeout);
          if (navDebounceTimer) {
            clearTimeout(navDebounceTimer);
            navDebounceTimer = null;
          }
          for (const [, cb] of pendingCallbacks) cb(null);
          pendingCallbacks.clear();
          const wasAttached = attachedTargets.delete(target.id);
          targetThemeModes.delete(target.id);
          if (wasAttached && hadAttachedTarget && attachedTargets.size === 0 && !runOnce && !superseded) {
            triggerFastWatch(30000);
          }
          finishAttach(false);
        };
        ws.addEventListener('close', closeHandler);
        ws.addEventListener('error', closeHandler);

        attachedTargets.set(target.id, {
          ws,
          send,
          updateNewDocScript,
          inject,
          checkAndInject,
          syncMetricsForSession,
          endpoint,
          isSwarmIframe,
          parentId: target.parentId || null,
          hostConfirmed,
          updateTargetUrl: (u) => {
            if (u) currentTargetUrl = u;
          }
        });
      } catch {
        clearTimeout(attachTimeout);
        finishAttach(false);
      }
    });
  }

  async function sync() {
    if (isSyncing) {
      pendingImmediateDiscovery = true;
      return;
    }
    if (!checkLockOwnership()) return;
    closed = false;
    isSyncing = true;
    syncTickCount = (syncTickCount + 1) % 6000;
    try {
      if (syncTickCount % 24 === 1) trimDaemonLogsIfNeeded(runOnce);
      const bundleChanged = bundleCtrl.rebuildBundleIfNeeded();
      if ([...attachedTargets.values()].some(entry => entry.hostConfirmed && !entry.isSwarmIframe))
        void syncOrganizers();
      if (promptSuggester && typeof promptSuggester.syncState === 'function') {
        promptSuggester.syncState();
      }
      const promptStatus =
        promptSuggester && typeof promptSuggester.getStatus === 'function' ? promptSuggester.getStatus() : null;
      if (promptStatus && promptStatus.modelInvalid && promptStatus.invalidModel) {
        const badModelJson = JSON.stringify(String(promptStatus.invalidModel));
        for (const entry of attachedTargets.values()) {
          if (!entry.hostConfirmed || !entry.send) continue;
          if (entry.lastNotifiedInvalidModel === promptStatus.invalidModel) continue;
          entry.lastNotifiedInvalidModel = promptStatus.invalidModel;
          try {
            void entry.send('Runtime.evaluate', {
              expression: `if (typeof window.__ag_on_prompt_model_invalid === 'function') { window.__ag_on_prompt_model_invalid(${badModelJson}); }`,
              returnByValue: false
            });
          } catch {}
        }
      } else {
        for (const entry of attachedTargets.values()) {
          if (entry.lastNotifiedInvalidModel) entry.lastNotifiedInvalidModel = '';
        }
      }
      const { activeConfig } = bundleCtrl.getState();
      const sshEnabled = Boolean(activeConfig.enabled && activeConfig.modules?.sshRemote);
      if (sshRemoteCtrl && typeof sshRemoteCtrl.syncState === 'function') {
        sshRemoteCtrl.syncState({
          enabled: sshEnabled,
          sshHosts: activeConfig.sshHosts
        });
      }
      if (proRoutingGuardCtrl && typeof proRoutingGuardCtrl.syncState === 'function') {
        proRoutingGuardCtrl.syncState({
          enabled: Boolean(activeConfig.enabled && activeConfig.modules?.proRoutingGuard),
          safeMode
        });
      }
      if (usageAnalyticsReader && typeof usageAnalyticsReader.syncRemoteHosts === 'function') {
        usageAnalyticsReader.syncRemoteHosts(sshEnabled ? activeConfig.sshHosts : []);
      }
      if (!activeConfig.enabled) {
        targetThemeModes.clear();
      }
      const shouldHeartbeatCheck = bundleChanged || syncTickCount % 6 === 1;
      const nowMs = Date.now();
      const shouldDiscoverTargets =
        runOnce ||
        bundleChanged ||
        attachedTargets.size === 0 ||
        nowMs - lastTargetDiscoveryMs >= TARGET_DISCOVERY_INTERVAL_MS;

      if (!shouldDiscoverTargets) {
        for (const entry of attachedTargets.values()) {
          if (!entry.hostConfirmed) continue;
          if (shouldHeartbeatCheck && entry.checkAndInject) await entry.checkAndInject();
          if (entry.syncMetricsForSession) await entry.syncMetricsForSession(false);
        }
        return;
      }

      lastTargetDiscoveryMs = nowMs;
      clearImmediateDiscoveryTimer();
      pendingImmediateDiscovery = false;
      const activeTargetIds = new Set();
      const seenRawTargetIds = new Set();
      const reachableChannels = new Set();
      const pendingPages = [];
      const pendingSubtargets = [];
      const probedPorts = new Set();

      for (const endpoint of activeConfig.endpoints) {
        const port = readPortFromFile(endpoint.portFile);
        let targets = [];
        if (port && !probedPorts.has(port)) {
          probedPorts.add(port);
          targets = await fetchTargetsFromPort(port);
        }
        if (
          targets.length === 0 &&
          endpoint.channelInstalled !== false &&
          endpoint.fallbackPort &&
          !probedPorts.has(endpoint.fallbackPort) &&
          (runOnce || nowMs >= (fallbackBackoffUntil.get(endpoint.fallbackPort) || 0))
        ) {
          probedPorts.add(endpoint.fallbackPort);
          targets = await fetchTargetsFromPort(endpoint.fallbackPort);
          if (targets.length === 0) {
            fallbackBackoffUntil.set(endpoint.fallbackPort, nowMs + 10000);
          } else {
            fallbackBackoffUntil.delete(endpoint.fallbackPort);
          }
        }
        if (targets.length === 0) continue;
        reachableChannels.add(endpoint.channel);

        for (const t of targets) {
          if (!t?.id) continue;
          seenRawTargetIds.add(t.id);
          targetMetaMap.set(t.id, { type: t.type, parentId: t.parentId || null, channel: endpoint.channel });
          const skipped = skippedNonHostTargets.get(t.id);
          if (
            skipped &&
            (!sharedIsAllowedOrigin(t.url, activeConfig.allowedOrigins) ||
              getTargetOriginKey(t.url) !== skipped.origin)
          ) {
            skippedNonHostTargets.delete(t.id);
          }
        }

        for (const t of targets) {
          const kind = classifyCdpTarget(t, activeConfig.allowedOrigins);
          if (!kind) continue;
          if (isSkippedTargetCoolingDown(skippedNonHostTargets.get(t.id), getTargetOriginKey(t.url), nowMs)) {
            continue;
          }
          activeTargetIds.add(t.id);
          if (kind === 'page') {
            pendingPages.push({ page: t, endpoint, kind });
          } else {
            pendingSubtargets.push({ page: t, endpoint, kind });
          }
        }
      }

      const syncTargetBatch = async (items) => {
        const attachPromises = [];
        for (const { page, endpoint, kind } of items) {
          if (!attachedTargets.has(page.id)) {
            attachPromises.push(attachTarget(page, endpoint, kind));
          } else {
            const entry = attachedTargets.get(page.id);
            entry.endpoint = endpoint;
            entry.parentId = page.parentId || entry.parentId || null;
            entry.updateTargetUrl?.(page.url);
            if (entry.hostConfirmed) {
              if (bundleChanged && entry.updateNewDocScript) {
                await entry.updateNewDocScript();
              }
              if (shouldHeartbeatCheck && entry.checkAndInject) await entry.checkAndInject();
              if (entry.syncMetricsForSession) await entry.syncMetricsForSession(bundleChanged);
            }
          }
        }
        if (attachPromises.length > 0) {
          await Promise.allSettled(attachPromises);
        }
      };

      // Attach confirmed host pages first so Swarm frames inherit the host mode.
      await syncTargetBatch(pendingPages);
      await syncTargetBatch(pendingSubtargets);

      for (const [id, entry] of attachedTargets.entries()) {
        if (!activeTargetIds.has(id)) {
          try {
            entry.ws.close();
          } catch {}
          attachedTargets.delete(id);
          targetThemeModes.delete(id);
        }
      }

      if (pendingPages.length === 0 && attachedTargets.size === 0) {
        const relaunched = cdpRelaunchCtrl.maybeAutoRelaunchColdStartWithoutCdp({
          activeConfig,
          safeMode,
          runOnce,
          rootDir: ROOT_DIR,
          reachableChannels
        });
        if (relaunched) {
          triggerFastWatch(20000);
        }
      }

      if (seenRawTargetIds.size > 0) {
        for (const id of skippedNonHostTargets.keys()) {
          if (!seenRawTargetIds.has(id)) skippedNonHostTargets.delete(id);
        }
        for (const id of targetMetaMap.keys()) {
          if (!seenRawTargetIds.has(id)) targetMetaMap.delete(id);
        }
      } else if (attachedTargets.size === 0) {
        targetMetaMap.clear();
      }
    } finally {
      isSyncing = false;
      if (pendingImmediateDiscovery && !runOnce && !superseded && !closed) {
        pendingImmediateDiscovery = false;
        lastTargetDiscoveryMs = 0;
        scheduleImmediateTargetDiscovery(30);
      }
    }
  }

  function closeAll() {
    closed = true;
    clearTimeout(organizerTimer);
    organizerTimer = null;
    pendingImmediateDiscovery = false;
    clearImmediateDiscoveryTimer();
    if (promptSuggester && typeof promptSuggester.stop === 'function') {
      promptSuggester.stop({ terminateAll: true });
    }
    if (sshRemoteCtrl && typeof sshRemoteCtrl.stop === 'function') {
      sshRemoteCtrl.stop();
    }
    if (quotaClient && typeof quotaClient.stop === 'function') {
      quotaClient.stop();
    }
    for (const [, entry] of attachedTargets.entries()) {
      try {
        entry.ws.close();
      } catch {}
    }
    attachedTargets.clear();
    targetThemeModes.clear();
  }

  function getNextSyncDelayMs() {
    if (!runOnce && attachedTargets.size === 0 && Date.now() < fastWatchUntilMs) {
      return FAST_WATCH_INTERVAL_MS;
    }
    return NORMAL_SYNC_INTERVAL_MS;
  }

  return { sync, closeAll, getNextSyncDelayMs, broadcastExtensionEvent };
}
