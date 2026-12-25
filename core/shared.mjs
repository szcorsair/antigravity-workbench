/**
 * antigravity-codex-theme · Shared Runtime & Installer Utilities (core/shared.mjs)
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

export const DEFAULT_ALLOWED_ORIGINS = [
  'http://127.0.0.1',
  'https://127.0.0.1',
  'http://localhost',
  'https://localhost',
  'vscode-file://',
  'vscode-webview://',
  'plugin://'
];

export const TELEMETRY_LAYOUT_VALUES = Object.freeze(['compact', 'detailed']);
export const TELEMETRY_SPEED_VIEW_VALUES = Object.freeze(['waveform', 'cat']);
export const TELEMETRY_QUOTA_DISPLAY_VALUES = Object.freeze(['both', 'auto', 'compact']);

export const DEFAULT_TELEMETRY_PREFS = Object.freeze({
  telemetryLayout: 'compact',
  telemetrySpeedView: 'waveform',
  telemetryQuotaDisplay: 'both'
});

export const EDITABLE_MODULE_KEYS = Object.freeze([
  'theme',
  'i18n',
  'metrics',
  'topbarCapsules',
  'bottomStatusBar',
  'turnMetrics',
  'projectOrganizer',
  'usageAnalytics',
  'promptSuggestions',
  'sshRemote',
  'deadlockHealer',
  'cdpAutoRelaunch',
  'customCss',
  'customJs'
]);

export const PROJECT_ORGANIZER_VIEW_MODES = Object.freeze(['categories', 'hibernated', 'native']);

export const DEFAULT_PROJECT_ORGANIZER = Object.freeze({
  viewMode: 'categories',
  categories: [],
  hibernatedCategoryIds: [],
  projectCategory: {},
  projectOrder: [],
  hibernatedProjectIds: [],
  expandedProjectIds: [],
  uncategorizedCollapsed: false,
  projectNames: {}
});

const VALID_PO_ID_RE = /^[a-zA-Z0-9._:~-]{1,200}$/;

export function parseRemoteControlScopedId(id) {
  if (typeof id !== 'string' || !VALID_PO_ID_RE.test(id)) return null;
  const match = /^rc~([^~]+)~(.+)$/.exec(id);
  if (!match || match[2].startsWith('rc~')) return null;
  return { locationId: 'rc~' + match[1], peerId: match[1], nativeId: match[2] };
}

export function isRemoteControlScopedId(id) {
  return parseRemoteControlScopedId(id) !== null;
}

export function qualifyRemoteControlId(locationId, nativeId) {
  if (typeof nativeId !== 'string' || !VALID_PO_ID_RE.test(nativeId)) return '';
  if (!locationId || locationId === 'local') return nativeId;
  const id = nativeId.startsWith('rc~') ? nativeId : locationId + '~' + nativeId;
  return parseRemoteControlScopedId(id)?.locationId === locationId ? id : '';
}

export function stripRemotePrefixFromOrganizerConfig(raw, locationId) {
  return normalizeProjectOrganizerConfig(raw, { mapId(id) {
    if (!id.startsWith('rc~')) return id;
    const parsed = parseRemoteControlScopedId(id);
    return parsed && (!locationId || parsed.locationId === locationId) ? parsed.nativeId : '';
  } });
}

export function scopeOrganizerConfigToLocation(raw, locationId) {
  return normalizeProjectOrganizerConfig(raw, { mapId: id => qualifyRemoteControlId(locationId, id) });
}

export function hasMeaningfulProjectOrganizerContent(cfg) {
  return Boolean(cfg?.categories?.length || cfg?.projectOrder?.length || cfg?.hibernatedProjectIds?.length ||
    Object.keys(cfg?.projectCategory ?? {}).length || Object.keys(cfg?.projectNames ?? {}).length);
}

export function normalizeProjectOrganizerConfig(raw, opts = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const projectId = rawId => {
    if (typeof rawId !== 'string') return '';
    const id = rawId.trim();
    if (opts.stripRemoteIds && id.startsWith('rc~')) return '';
    return opts.mapId ? opts.mapId(id) : id;
  };
  const viewMode = PROJECT_ORGANIZER_VIEW_MODES.includes(src.viewMode) ? src.viewMode : 'categories';

  const categories = [];
  const catIds = new Set();
  if (Array.isArray(src.categories)) {
    for (const item of src.categories) {
      if (!item || typeof item !== 'object') continue;
      const id = String(item.id || '').trim();
      const name = String(item.name || '').trim().slice(0, 48);
      if (!id || !name || !VALID_PO_ID_RE.test(id) || catIds.has(id)) continue;
      catIds.add(id);
      categories.push({ id, name, collapsed: Boolean(item.collapsed) });
      if (categories.length >= 64) break;
    }
  }

  const hibernatedCategoryIds = [];
  const seenHibCats = new Set();
  if (Array.isArray(src.hibernatedCategoryIds)) {
    for (const rawCid of src.hibernatedCategoryIds) {
      const cid = typeof rawCid === 'string' ? rawCid.trim() : '';
      if (!cid || !catIds.has(cid) || seenHibCats.has(cid)) continue;
      seenHibCats.add(cid);
      hibernatedCategoryIds.push(cid);
      if (hibernatedCategoryIds.length >= 64) break;
    }
  }

  const projectCategory = {};
  if (src.projectCategory && typeof src.projectCategory === 'object' && !Array.isArray(src.projectCategory)) {
    let count = 0;
    for (const [rawPid, rawCid] of Object.entries(src.projectCategory)) {
      const pid = projectId(rawPid);
      const cid = String(rawCid || '').trim();
      if (!pid || !VALID_PO_ID_RE.test(pid) || !catIds.has(cid)) continue;
      projectCategory[pid] = cid;
      count += 1;
      if (count >= 512) break;
    }
  }

  const normalizeIdList = (list, limit) => {
    const out = [];
    const seen = new Set();
    if (!Array.isArray(list)) return out;
    for (const rawId of list) {
      const id = projectId(rawId);
      if (!id || !VALID_PO_ID_RE.test(id) || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
      if (out.length >= limit) break;
    }
    return out;
  };

  const projectOrder = normalizeIdList(src.projectOrder, 512);
  const hibernatedProjectIds = normalizeIdList(src.hibernatedProjectIds, 256);
  const expandedProjectIds = normalizeIdList(src.expandedProjectIds, 128);
  const uncategorizedCollapsed = Boolean(src.uncategorizedCollapsed);

  const projectNames = {};
  if (src.projectNames && typeof src.projectNames === 'object' && !Array.isArray(src.projectNames)) {
    let count = 0;
    for (const [rawPid, rawName] of Object.entries(src.projectNames)) {
      const pid = projectId(rawPid);
      const name = String(rawName || '').trim().slice(0, 120);
      if (!pid || !name || !VALID_PO_ID_RE.test(pid)) continue;
      projectNames[pid] = name;
      count += 1;
      if (count >= 512) break;
    }
  }

  return {
    updatedAtMs: Number.isSafeInteger(src.updatedAtMs) && src.updatedAtMs >= 0 ? src.updatedAtMs : 0,
    viewMode,
    categories,
    hibernatedCategoryIds,
    projectCategory,
    projectOrder,
    hibernatedProjectIds,
    expandedProjectIds,
    uncategorizedCollapsed,
    projectNames
  };
}

export function normalizeTelemetryLayout(value) {
  return value === 'detailed' ? 'detailed' : 'compact';
}

export function normalizeTelemetrySpeedView(value) {
  return value === 'cat' ? 'cat' : 'waveform';
}

export function normalizeTelemetryQuotaDisplay(value) {
  return value === 'auto' || value === 'compact' ? value : 'both';
}

export const NON_HOST_CMD_RE =
  /--type=|--crashpad|--utility-sub-type=|--import=|sidecar_sdk|--ms-enable-electron-run-as-node/i;

export function stripUtf8Bom(raw) {
  if (typeof raw !== 'string') return '';
  return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
}

export function sleepSync(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.round(ms));
  } catch {}
}

export function isPidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

export function parsePosixEtimeSeconds(raw) {
  const s = String(raw || '').trim();
  if (!s) return Infinity;
  let days = 0;
  let rest = s;
  const dashIdx = s.indexOf('-');
  if (dashIdx !== -1) {
    days = parseInt(s.slice(0, dashIdx), 10);
    if (!Number.isFinite(days)) return Infinity;
    rest = s.slice(dashIdx + 1);
  }
  const parts = rest.split(':').map((p) => parseInt(p, 10));
  if (parts.some((n) => !Number.isFinite(n))) return Infinity;
  if (parts.length === 3) return days * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return days * 86400 + parts[0] * 60 + parts[1];
  if (parts.length === 1) return days * 86400 + parts[0];
  return Infinity;
}

export function isAllowedOrigin(urlStr, allowedOrigins = DEFAULT_ALLOWED_ORIGINS) {
  if (!urlStr || typeof urlStr !== 'string') return false;
  const origins = Array.isArray(allowedOrigins) ? allowedOrigins : DEFAULT_ALLOWED_ORIGINS;
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    return false;
  }
  return origins.some((prefix) => {
    if (!prefix || typeof prefix !== 'string') return false;
    if (prefix === 'vscode-file://') {
      return parsed.protocol === 'vscode-file:';
    }
    if (prefix === 'vscode-webview://') {
      return parsed.protocol === 'vscode-webview:';
    }
    if (prefix === 'plugin://') {
      return parsed.protocol === 'plugin:' && Boolean(parsed.hostname);
    }
    if (prefix === 'plugin://swarm--') {
      return parsed.protocol === 'plugin:' && urlStr.startsWith('plugin://swarm--');
    }
    try {
      const rule = new URL(prefix);
      if (parsed.protocol !== rule.protocol) return false;
      if (parsed.hostname !== rule.hostname) return false;
      if (rule.port && parsed.port !== rule.port) return false;
      if (rule.pathname && rule.pathname !== '/' && !parsed.pathname.startsWith(rule.pathname)) return false;
      return true;
    } catch {
      return false;
    }
  });
}

export function isLoopbackWsUrl(wsUrl) {
  if (!wsUrl || typeof wsUrl !== 'string') return false;
  try {
    const u = new URL(wsUrl);
    if (u.protocol !== 'ws:' && u.protocol !== 'wss:') return false;
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]';
  } catch {
    return false;
  }
}

export function readPortFromFile(portFile) {
  try {
    const raw = fs.readFileSync(portFile, 'utf8').trim();
    const lines = raw.split(/\r?\n/);
    const port = parseInt(lines[0], 10);
    return Number.isFinite(port) && port > 0 ? port : null;
  } catch {
    return null;
  }
}

export function fetchTargetsFromPort(port, timeoutMs = 450) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/json/list', timeout: timeoutMs }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => {
        try {
          resolve(JSON.parse(data));
        } catch {
          resolve([]);
        }
      });
    });
    req.on('error', () => resolve([]));
    req.on('timeout', () => {
      req.destroy();
      resolve([]);
    });
  });
}

function skipJsoncTrivia(raw, startIdx) {
  let k = startIdx;
  const len = raw.length;
  while (k < len) {
    if (/\s/.test(raw[k])) {
      k++;
    } else if (raw[k] === '/' && raw[k + 1] === '/') {
      k += 2;
      while (k < len && raw[k] !== '\n') k++;
    } else if (raw[k] === '/' && raw[k + 1] === '*') {
      k += 2;
      while (k + 1 < len && !(raw[k] === '*' && raw[k + 1] === '/')) k++;
      k += 2;
    } else {
      break;
    }
  }
  return k;
}

export function inspectJsoncRootObject(raw, targetProp = 'remote-debugging-port') {
  let i = 0;
  const len = raw.length;
  let depth = 0;
  let openBraceIdx = -1;
  let closeBraceIdx = -1;
  let hasTopProps = false;
  let hasRemoteDebuggingPort = false;
  let targetIntValue = null;

  while (i < len) {
    const ch = raw[i];
    const next = i + 1 < len ? raw[i + 1] : '';

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && raw[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < len && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === '"') {
      i++;
      let val = '';
      while (i < len) {
        if (raw[i] === '\\') {
          val += raw.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (raw[i] === '"') {
          i++;
          break;
        }
        val += raw[i++];
      }
      if (depth === 1 && openBraceIdx !== -1 && closeBraceIdx === -1) {
        hasTopProps = true;
        if (val === targetProp) {
          const k = skipJsoncTrivia(raw, i);
          if (raw[k] === ':') {
            hasRemoteDebuggingPort = true;
            const vStart = skipJsoncTrivia(raw, k + 1);
            const numMatch = raw.slice(vStart).match(/^(\d+)/);
            if (numMatch) {
              const parsed = parseInt(numMatch[1], 10);
              if (Number.isFinite(parsed) && parsed > 0) {
                targetIntValue = parsed;
              }
            }
          }
        }
      }
      continue;
    }

    if (ch === '{') {
      if (depth === 0 && openBraceIdx === -1) {
        openBraceIdx = i;
      }
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0 && openBraceIdx !== -1 && closeBraceIdx === -1) {
        closeBraceIdx = i;
      }
    } else if (depth === 1 && openBraceIdx !== -1 && closeBraceIdx === -1 && !/\s/.test(ch)) {
      hasTopProps = true;
    }
    i++;
  }

  return {
    openBraceIdx,
    closeBraceIdx,
    hasTopProps,
    hasRemoteDebuggingPort,
    targetIntValue
  };
}

export function extractJsoncNumberProperty(raw, propName = 'remote-debugging-port') {
  if (!raw || typeof raw !== 'string') return null;
  return inspectJsoncRootObject(raw, propName).targetIntValue;
}

const NON_DAEMON_NODE_FLAGS_RE = /(?:^|\s)(?:--once|--test|-e|--eval|-p|--print|-c|--check)(?:\s|=|$)/i;
const INSTALLER_SCRIPT_RE = /(?:^|[\s"'/\\])install\.mjs(?:["'\s]|$)/i;
const DAEMON_WRAPPER_SCRIPT_RE = /(?:^|[\s"'/\\])antigravity-(?:workbench|codex|font)-daemon\.mjs(?:["'\s]|$)/i;
const SCOPED_DAEMON_SCRIPT_RE =
  /(?:^|[\s"'/\\])[^\r\n"'`]*?(?:antigravity|workbench-theme|codex-theme|theme-patch)[^\r\n"'`]*?[/\\]daemon\.mjs(?:["'\s]|$)/i;
const GENERIC_DAEMON_SCRIPT_RE = /(?:^|[\s"'/\\])daemon\.mjs(?:["'\s]|$)/i;

function isNodeCommandLine(cmdLine) {
  const s = String(cmdLine || '').trim();
  if (!s) return false;
  const quoted = s.match(/^(["'])(.+?)\1(?:\s|$)/);
  if (quoted) {
    const base = path.basename(quoted[2].replace(/\\/g, '/')).toLowerCase();
    return base === 'node' || base === 'node.exe' || base === 'nodejs';
  }
  const tokens = s.split(/\s+/);
  const firstBase = path.basename(tokens[0].replace(/\\/g, '/')).toLowerCase();
  if (firstBase === 'node' || firstBase === 'node.exe' || firstBase === 'nodejs') {
    return true;
  }
  if (firstBase === 'env' && tokens.length >= 2) {
    for (let i = 1; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (!tok || tok.startsWith('-') || tok.includes('=')) continue;
      const binBase = path.basename(tok.replace(/\\/g, '/')).toLowerCase();
      return binBase === 'node' || binBase === 'node.exe' || binBase === 'nodejs';
    }
    return false;
  }
  if (/^[a-z]:[\\/]/i.test(s)) {
    return /^[a-z]:[\\/][^"'<>|\r\n]*?[\\/]node(?:js)?\.exe(?:\s|$)/i.test(s);
  }
  return false;
}

export function isDaemonCommandLine(
  cmdLine,
  { extraPatterns = [], allowGenericDaemonScript = false } = {}
) {
  const s = String(cmdLine || '').trim();
  if (!s) return false;
  if (!isNodeCommandLine(s)) return false;
  if (NON_DAEMON_NODE_FLAGS_RE.test(s) || INSTALLER_SCRIPT_RE.test(s)) return false;
  if (DAEMON_WRAPPER_SCRIPT_RE.test(s) || SCOPED_DAEMON_SCRIPT_RE.test(s)) return true;
  if (allowGenericDaemonScript && GENERIC_DAEMON_SCRIPT_RE.test(s)) return true;
  const lower = s.toLowerCase();
  return (Array.isArray(extraPatterns) ? extraPatterns : []).some(
    (pat) => typeof pat === 'string' && pat.trim() && lower.includes(pat.trim().toLowerCase())
  );
}

export function getDaemonPidCandidateDirs({
  platform = process.platform,
  tmpDir = os.tmpdir(),
  homeDir = os.homedir(),
  env = process.env
} = {}) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const raw = [tmpDir];
  if (platform === 'win32') {
    if (env?.TEMP) raw.push(env.TEMP);
    if (env?.TMP) raw.push(env.TMP);
    raw.push(pathApi.join(env?.LOCALAPPDATA || pathApi.join(homeDir, 'AppData', 'Local'), 'Temp'));
  } else {
    if (env?.TMPDIR) raw.push(env.TMPDIR);
    raw.push('/tmp');
  }
  const seen = new Set();
  const dirs = [];
  for (const item of raw) {
    const trimmed = String(item || '').trim();
    if (!trimmed) continue;
    const normalized = trimmed.replace(/[\\/]+$/, '') || trimmed;
    const key = platform === 'win32' ? normalized.replace(/\//g, '\\').toLowerCase() : normalized;
    if (seen.has(key)) continue;
    seen.add(key);
    dirs.push(normalized);
  }
  return dirs;
}

export function parseDaemonPidsFromPsOutput(psStdout, { excludePids = [], extraPatterns = [] } = {}) {
  const exclude = new Set(
    (Array.isArray(excludePids) ? excludePids : []).map((p) => Number(p)).filter((p) => Number.isInteger(p) && p > 0)
  );
  const pids = new Set();
  for (const line of String(psStdout || '').split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+)\s+(.+)$/);
    if (!m) continue;
    const pid = parseInt(m[1], 10);
    if (!Number.isInteger(pid) || pid <= 0 || exclude.has(pid)) continue;
    if (isDaemonCommandLine(m[2], { extraPatterns })) {
      pids.add(pid);
    }
  }
  return [...pids].sort((a, b) => a - b);
}

export function parseDaemonPidsFromWinCimJson(rawStdout, { excludePids = [], extraPatterns = [] } = {}) {
  const text = stripUtf8Bom(String(rawStdout || '')).trim();
  if (!text) return [];
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const rows = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : [];
  const exclude = new Set(
    (Array.isArray(excludePids) ? excludePids : []).map((p) => Number(p)).filter((p) => Number.isInteger(p) && p > 0)
  );
  const pids = new Set();
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const pid = Number(row.ProcessId ?? row.processId ?? row.pid);
    const cmd = String(row.CommandLine ?? row.commandLine ?? row.cmd ?? '');
    if (!Number.isInteger(pid) || pid <= 0 || exclude.has(pid)) continue;
    if (isDaemonCommandLine(cmd, { extraPatterns })) {
      pids.add(pid);
    }
  }
  return [...pids].sort((a, b) => a - b);
}

export function findRunningDaemonPids({
  platform = process.platform,
  excludePids = [process.pid],
  extraPatterns = [],
  spawnSyncImpl = spawnSync
} = {}) {
  if (platform === 'win32') {
    const psScript = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      "$ErrorActionPreference = 'SilentlyContinue'",
      '@(Get-CimInstance Win32_Process -Filter "Name = \'node.exe\'" | Select-Object ProcessId, CommandLine) | ConvertTo-Json -Compress'
    ].join('; ');
    for (const shellBin of ['powershell', 'pwsh']) {
      try {
        const res = spawnSyncImpl(
          shellBin,
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
          { windowsHide: true, encoding: 'utf8', timeout: 5000 }
        );
        if (!res?.error && res?.status === 0) {
          return parseDaemonPidsFromWinCimJson(res.stdout, { excludePids, extraPatterns });
        }
      } catch {}
    }
    return [];
  }
  try {
    const uidArgs = typeof process.getuid === 'function' ? ['-U', String(process.getuid()), '-ww'] : ['-axww'];
    const res = spawnSyncImpl('ps', [...uidArgs, '-o', 'pid=,command='], {
      encoding: 'utf8',
      timeout: 3000
    });
    if (!res?.error && res?.status === 0) {
      return parseDaemonPidsFromPsOutput(res.stdout, { excludePids, extraPatterns });
    }
  } catch {}
  return [];
}

export function inspectDaemonPidStatus(
  pid,
  extraPatterns = [],
  {
    platform = process.platform,
    excludePids = [process.pid],
    isAliveImpl = isPidAlive,
    spawnSyncImpl = spawnSync,
    requireCommandLineMatch = false
  } = {}
) {
  const safePid = Number(pid);
  const exclude = new Set(
    (Array.isArray(excludePids) ? excludePids : []).map((p) => Number(p)).filter((p) => Number.isInteger(p) && p > 0)
  );
  if (!Number.isInteger(safePid) || safePid <= 0 || exclude.has(safePid)) return 'other';
  if (!isAliveImpl(safePid)) return 'dead';

  if (platform === 'win32') {
    const psScript = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      "$ErrorActionPreference = 'SilentlyContinue'",
      `Get-CimInstance Win32_Process -Filter "ProcessId = ${safePid}" | Select-Object Name, CommandLine | ConvertTo-Json -Compress`
    ].join('; ');
    for (const shellBin of ['powershell', 'pwsh']) {
      try {
        const res = spawnSyncImpl(
          shellBin,
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', psScript],
          { windowsHide: true, encoding: 'utf8', timeout: 4000 }
        );
        if (!res?.error && res?.status === 0) {
          const text = stripUtf8Bom(String(res.stdout || '')).trim();
          if (!text) return isAliveImpl(safePid) ? 'unknown' : 'dead';
          const info = JSON.parse(text);
          const proc = Array.isArray(info) ? info[0] : info;
          if (!proc || typeof proc !== 'object') return isAliveImpl(safePid) ? 'unknown' : 'dead';
          const name = String(proc.Name || '').toLowerCase();
          if (name && name !== 'node.exe') return 'other';
          const cmd = proc.CommandLine;
          if (typeof cmd === 'string' && cmd.trim()) {
            return isDaemonCommandLine(cmd, { extraPatterns, allowGenericDaemonScript: true })
              ? 'daemon'
              : 'other';
          }
          if (requireCommandLineMatch) return 'unknown';
          return name === 'node.exe' ? 'daemon' : 'unknown';
        }
      } catch {}
    }
    if (requireCommandLineMatch) return 'unknown';
    try {
      const res = spawnSyncImpl('tasklist', ['/FI', `PID eq ${safePid}`, '/FO', 'CSV', '/NH'], {
        windowsHide: true,
        encoding: 'utf8',
        timeout: 4000
      });
      if (res?.error || res?.status !== 0) return 'unknown';
      const out = String(res.stdout || '').toLowerCase();
      if (out.includes('node.exe')) return 'daemon';
      return out.trim() ? 'other' : 'unknown';
    } catch {
      return 'unknown';
    }
  }

  try {
    const res = spawnSyncImpl('ps', ['-ww', '-p', String(safePid), '-o', 'args='], {
      encoding: 'utf8',
      timeout: 3000
    });
    if (res?.error) return 'unknown';
    if (res?.status !== 0) return isAliveImpl(safePid) ? 'unknown' : 'dead';
    const argsOut = String(res.stdout || '').trim();
    if (!argsOut) return isAliveImpl(safePid) ? 'unknown' : 'dead';
    return isDaemonCommandLine(argsOut, { extraPatterns, allowGenericDaemonScript: true })
      ? 'daemon'
      : 'other';
  } catch {
    return 'unknown';
  }
}

export function isConfirmedDaemonPid(pid, extraPatterns = [], options = {}) {
  return inspectDaemonPidStatus(pid, extraPatterns, options) === 'daemon';
}

export function terminateDaemonPids(
  pids,
  {
    platform = process.platform,
    waitMs = 1500,
    forceWaitMs = 500,
    pollIntervalMs = 75,
    excludePids = [process.pid],
    killImpl = (p, sig) => process.kill(p, sig),
    isAliveImpl = isPidAlive,
    sleepImpl = sleepSync,
    spawnSyncImpl = spawnSync
  } = {}
) {
  const exclude = new Set(
    (Array.isArray(excludePids) ? excludePids : []).map((p) => Number(p)).filter((p) => Number.isInteger(p) && p > 0)
  );
  const targets = [
    ...new Set(
      (Array.isArray(pids) ? pids : [])
        .map((p) => Number(p))
        .filter((p) => Number.isInteger(p) && p > 0 && !exclude.has(p))
    )
  ];
  if (targets.length === 0) {
    return { attempted: [], stopped: [], stillAlive: [] };
  }

  const pending = new Set();
  for (const pid of targets) {
    if (!isAliveImpl(pid)) continue;
    pending.add(pid);
    try {
      killImpl(pid, 'SIGTERM');
    } catch {}
  }

  const waitUntilExited = (budgetMs) => {
    const stepMs = Math.max(10, Number(pollIntervalMs) || 75);
    let waited = 0;
    while (pending.size > 0) {
      for (const pid of [...pending]) {
        if (!isAliveImpl(pid)) pending.delete(pid);
      }
      if (pending.size === 0 || waited >= budgetMs) break;
      const chunk = Math.min(stepMs, budgetMs - waited);
      sleepImpl(chunk);
      waited += chunk;
    }
  };

  waitUntilExited(Math.max(0, Number(waitMs) || 0));

  if (pending.size > 0) {
    for (const pid of [...pending]) {
      if (platform === 'win32') {
        try {
          spawnSyncImpl('taskkill', ['/PID', String(pid), '/F'], {
            stdio: 'ignore',
            windowsHide: true,
            timeout: 4000
          });
        } catch {}
      } else {
        try {
          killImpl(pid, 'SIGKILL');
        } catch {}
      }
    }
    waitUntilExited(Math.max(0, Number(forceWaitMs) || 0));
  }

  const stillAlive = [...pending];
  const stopped = targets.filter((pid) => !pending.has(pid));
  return { attempted: targets, stopped, stillAlive };
}

export function resolveStableNodeExecPath() {
  if (process.platform === 'darwin') {
    try {
      const realCurrent = fs.realpathSync(process.execPath);
      // 保持启动服务与安装时已验证的 Node 一致，即使 Homebrew 也指向同一文件。
      const managed = path.join(os.homedir(), '.gemini/antigravity/runtime/node/bin/node');
      for (const candidate of [managed, '/opt/homebrew/bin/node', '/usr/local/bin/node']) {
        if (fs.existsSync(candidate) && fs.realpathSync(candidate) === realCurrent) {
          return candidate;
        }
      }
    } catch {}
  }
  return process.execPath;
}
