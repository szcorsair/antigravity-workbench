/**
 * core/daemon/quota-client.mjs — Read-Only Local Antigravity LS Discovery, Quota & Host Context Client
 *
 * Security & architecture invariants:
 * - Strictly read-only, strictly loopback (127.0.0.1).
 * - Never writes or modifies Antigravity app bundles, argv.json, or LS state.
 * - Dual-verifies Antigravity 2.34.0+ `~/.gemini/<app_data_dir>/daemon/*.json` credentials
 *   against both live PID ownership (current UID) and actual local loopback listening ports,
 *   with <=2.33.x legacy CLI `--csrf_token` + log HTTP port fallback.
 * - Credentials stay strictly in process memory and are never logged or returned in snapshots.
 * - Honest degradation: if Argon pool is absent, `pools.argon` is `null`; if host 8-category
 *   `contextWindowUsage.tokenGroups` is unavailable, returns `null` so SQLite fallback takes over.
 */
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import fsp from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const LS_SERVICE_PREFIX = '/exa.language_server_pb.LanguageServerService/';
const CONV_SERVICE_PREFIX = '/product.v1.ConversationService/';
const LS_BINARY_RE =
  /(?:^|[\\/])language_server(?:\.native)?(?:_(?:linux|macos|darwin|windows|win32)(?:_(?:x64|arm64))?)?(?:\.exe)?(?:\s|$)/i;
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RC_CID_RE = /^rc~[a-zA-Z0-9._:-]+~[a-zA-Z0-9._~:-]+$/;
export function isValidConversationId(id) {
  return typeof id === 'string' && id.length <= 200 && !id.includes('..') && (GUID_RE.test(id) || RC_CID_RE.test(id));
}

export function normalizeConversationId(id) {
  return isValidConversationId(id) ? (GUID_RE.test(id) ? id.toLowerCase() : id) : null;
}

const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;
const ONE_WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_RPC_BYTES = 16 * 1024 * 1024;
const MAX_STREAM_FRAME_BYTES = 32 * 1024 * 1024;

export const HOST_CONTEXT_CATEGORIES = Object.freeze([
  { id: 'systemPrompt', label: '系统提示词', numType: 1, types: ['TOKEN_TYPE_SYSTEM_PROMPT', 'system_prompt', 'system prompt'] },
  { id: 'mcpTools', label: 'MCP 工具', numType: 4, types: ['TOKEN_TYPE_MCP_TOOLS', 'mcp_tools', 'mcp tools'] },
  { id: 'subagents', label: '子代理', numType: 6, types: ['TOKEN_TYPE_SUBAGENTS', 'subagents'] },
  { id: 'skills', label: '技能', numType: 5, types: ['TOKEN_TYPE_SKILLS', 'skills'] },
  { id: 'plugins', label: '插件', numType: 9, types: ['TOKEN_TYPE_PLUGINS', 'plugins'] },
  { id: 'workflows', label: '工作流', numType: 8, types: ['TOKEN_TYPE_WORKFLOWS', 'workflows'] },
  { id: 'flows', label: '流程', numType: 10, types: ['TOKEN_TYPE_FLOWS', 'flows'] },
  { id: 'rules', label: '规则', numType: 3, types: ['TOKEN_TYPE_RULES', 'rules'] },
  { id: 'tools', label: '内置工具', numType: 2, types: ['TOKEN_TYPE_TOOLS', 'tools'] },
  { id: 'chatMessages', label: '对话消息', numType: 7, types: ['TOKEN_TYPE_CHAT_MESSAGES', 'chat_messages', 'chat messages'] }
]);

const HOST_GROUP_LOOKUP = (() => {
  const map = new Map();
  for (const cat of HOST_CONTEXT_CATEGORIES) {
    if (Number.isInteger(cat.numType)) {
      map.set(String(cat.numType), cat);
    }
    for (const key of cat.types) {
      map.set(key.toLowerCase(), cat);
    }
    map.set(cat.id.toLowerCase(), cat);
  }
  return map;
})();

function isValidPid(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= 0xffffffff;
}

function isValidPort(value) {
  return Number.isInteger(value) && value > 0 && value <= 65535;
}

function cleanText(value, maxLen = 160) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, maxLen);
}

function safeTokenCount(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function safeFraction(value) {
  if (
    typeof value !== 'number' &&
    !(typeof value === 'string' && /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value))
  ) {
    return null;
  }
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : null;
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

export function formatShortEta(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '—';
  const totalMin = Math.max(1, Math.round(ms / 60000));
  if (totalMin < 60) return `${totalMin}m`;
  if (totalMin < 1440) {
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    return `${h}h${m ? ` ${m}m` : ''}`;
  }
  const totalH = Math.round(ms / 3600000);
  const d = Math.floor(totalH / 24);
  const h = totalH % 24;
  return `${d}d${h ? ` ${h}h` : ''}`;
}

export function isProcessAlive(pid) {
  if (!isValidPid(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function parsePsOutput(text, uid) {
  const rows = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.+)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const procUid = Number(match[2]);
    const cmd = match[3];
    if (uid !== undefined && procUid !== uid) continue;
    if (!LS_BINARY_RE.test(cmd) || !/--standalone\b/.test(cmd)) continue;
    rows.push({ pid, commandLine: cmd });
  }
  return rows;
}

export function parseLsofOutput(text) {
  let pid = null;
  const ports = new Map();
  for (const line of String(text || '').split(/\r?\n/)) {
    if (/^p\d+$/.test(line)) {
      pid = Number(line.slice(1));
      if (!ports.has(pid)) ports.set(pid, []);
      continue;
    }
    if (!pid || line[0] !== 'n') continue;
    const addrPort = line.slice(1).trim();
    const match = addrPort.match(/^(\[[^\]]+\]|[^:\s]+):(\d+)(?:\s|$)/);
    if (!match) continue;
    const host = match[1].replace(/^\[|\]$/g, '').toLowerCase();
    const port = Number(match[2]);
    if (!isValidPort(port)) continue;
    if (!['127.0.0.1', 'localhost', '::1', '*', '0.0.0.0', '::'].includes(host)) continue;
    const list = ports.get(pid);
    if (!list.includes(port)) list.push(port);
  }
  return ports;
}

export function parseProcNetOutput(text) {
  const rows = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const fields = line.trim().split(/\s+/);
    if (fields[3] !== '0A' || !/^\d+$/.test(fields[9] || '')) continue;
    const hex = fields[1]?.split(':')[1];
    const port = /^[0-9A-F]{4}$/i.test(hex || '') ? parseInt(hex, 16) : 0;
    if (isValidPort(port)) rows.push({ inode: fields[9], port });
  }
  return rows;
}

export function parseNetstatOutput(text) {
  const ports = new Map();
  const isLoopback = (addr) => {
    const norm = String(addr || '').toLowerCase().replace(/^\[|\]$/g, '');
    return ['127.0.0.1', '0.0.0.0', '::1', '::', 'localhost'].includes(norm);
  };
  const isUnspec = (addr) => {
    const norm = String(addr || '').toLowerCase().replace(/^\[|\]$/g, '');
    return ['0.0.0.0', '::', '*'].includes(norm);
  };
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = line.match(/^\s*TCP\s+(\S+)\s+(\S+)\s+(?:LISTENING|LISTEN|侦听|监听|正在监听)\s+(\d+)\s*$/i);
    if (!match) continue;
    const localM = match[1].match(/^(\[[^\]]+\]|[^:\s]+):(\d+)$/);
    const remoteM = match[2].match(/^(\[[^\]]+\]|[^:\s]+):(\d+|\*)$/);
    const pid = Number(match[3]);
    if (!localM || !remoteM || !isValidPid(pid)) continue;
    const port = Number(localM[2]);
    if (!isValidPort(port) || !isLoopback(localM[1]) || !isUnspec(remoteM[1])) continue;
    if (remoteM[2] !== '0' && remoteM[2] !== '*') continue;
    if (!ports.has(pid)) ports.set(pid, []);
    if (!ports.get(pid).includes(port)) ports.get(pid).push(port);
  }
  return ports;
}

export function parseHttpLogPorts(logText) {
  const ports = new Set();
  for (const match of String(logText || '').matchAll(/listening on random port at (\d+) for HTTP(?:\s|$)/g)) {
    const port = Number(match[1]);
    if (!isValidPort(port)) continue;
    ports.delete(port);
    ports.add(port);
  }
  return [...ports].reverse();
}

export function probeLoopbackPort(port, { timeoutMs = 400, connectFn = net.createConnection } = {}) {
  if (!isValidPort(port) || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    let settled = false;
    let socket = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket?.destroy();
      } catch {}
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), Math.min(400, timeoutMs));
    timer.unref?.();
    try {
      socket = connectFn({ host: '127.0.0.1', port, family: 4 });
      socket.once('connect', () => finish(true));
      socket.once('error', () => finish(false));
      socket.once('close', () => finish(false));
      socket.unref?.();
    } catch {
      finish(false);
    }
  });
}

async function readTailText(filePath, maxBytes = 256 * 1024) {
  let handle;
  try {
    handle = await fsp.open(filePath, 'r');
    const st = await handle.stat();
    if (!st.size) return '';
    const len = Math.min(st.size, maxBytes);
    const buf = Buffer.allocUnsafe(len);
    const { bytesRead } = await handle.read(buf, 0, len, st.size - len);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return '';
  } finally {
    try {
      await handle?.close();
    } catch {}
  }
}

export async function resolveDaemonCredential({
  commandLine = '',
  pid,
  ports = [],
  home = os.homedir(),
  daemonDir = null,
  readdirFn = fsp.readdir,
  readFileFn = fsp.readFile,
  statFn = fsp.stat
} = {}) {
  if (!isValidPid(pid)) return null;
  const portSet = new Set([ports].flat().map(Number).filter(isValidPort));

  const rawAppDir = String(commandLine || '').match(/--app_data_dir(?:=|\s+)"?([^\s"]+)/)?.[1] || 'antigravity';
  const appDir = /^[a-zA-Z0-9._-]+$/.test(rawAppDir) ? rawAppDir : 'antigravity';
  const dir = daemonDir || path.join(home, '.gemini', appDir, 'daemon');

  let names = [];
  try {
    names = await readdirFn(dir);
  } catch {
    names = [];
  }

  const candidates = [];
  for (const name of names) {
    if (!String(name).endsWith('.json')) continue;
    const fullPath = path.join(dir, name);
    try {
      const raw = JSON.parse(await readFileFn(fullPath, 'utf8'));
      if (Number(raw?.pid) !== pid) continue;
      if (typeof raw?.csrfToken !== 'string' || !raw.csrfToken.trim()) continue;
      const httpPort = Number(raw.httpPort);
      const httpsPort = Number(raw.httpsPort);
      const validHttp = isValidPort(httpPort) ? httpPort : null;
      const validHttps = isValidPort(httpsPort) ? httpsPort : null;
      const httpVerified = Boolean(validHttp && portSet.has(validHttp));
      const httpsVerified = Boolean(validHttps && portSet.has(validHttps));
      if (!httpVerified && !httpsVerified) continue;
      let mtimeMs = 0;
      try {
        const st = await statFn(fullPath);
        mtimeMs = Number(st?.mtimeMs || 0);
      } catch {
        mtimeMs = 0;
      }
      candidates.push({
        source: 'ls-daemon-json',
        pid,
        httpPort: httpVerified ? validHttp : null,
        httpsPort: httpsVerified ? validHttps : null,
        csrf: raw.csrfToken.trim(),
        lsVersion: typeof raw.lsVersion === 'string' && raw.lsVersion.trim() ? raw.lsVersion.trim() : null,
        isHubFile: /^hub_/i.test(name),
        mtimeMs
      });
    } catch {
      // Ignore malformed/partial daemon metadata files.
    }
  }

  if (candidates.length > 0) {
    candidates.sort(
      (a, b) =>
        Number(Boolean(b.httpPort)) - Number(Boolean(a.httpPort)) ||
        Number(b.isHubFile) - Number(a.isHubFile) ||
        b.mtimeMs - a.mtimeMs
    );
    const best = candidates[0];
    if (best.httpPort) {
      return {
        source: best.source,
        pid: best.pid,
        port: best.httpPort,
        httpsPort: best.httpsPort,
        csrf: best.csrf,
        lsVersion: best.lsVersion
      };
    }
  }

  // <=2.33.x legacy fallback: inline --csrf_token + live port matched against LS log hint
  const inlineCsrf = String(commandLine || '').match(/--csrf_token(?:=|\s+)"?([^\s"]+)/)?.[1] || '';
  if (inlineCsrf) {
    const versionMatch = String(commandLine || '').match(/--override_ide_version(?:=|\s+)"?([^\s"]+)/);
    return {
      source: 'ls-legacy',
      pid,
      port: null,
      httpsPort: null,
      csrf: inlineCsrf,
      lsVersion: versionMatch ? versionMatch[1] : null
    };
  }

  return null;
}

export async function selectVerifiedServer(
  processes,
  {
    logPorts = [],
    home = os.homedir(),
    daemonDir = null,
    resolveCredentialFn = resolveDaemonCredential
  } = {}
) {
  const list = Array.isArray(processes) ? processes : [];
  if (list.length === 0) return null;

  // Prefer `--subclient_type hub` and `--override_ide_name antigravity` over transient CLI/worker LS instances.
  const ranked = [...list].sort((a, b) => {
    const score = (proc) => {
      const cmd = String(proc?.commandLine || '');
      let s = 0;
      if (/--subclient_type(?:=|\s+)hub\b/i.test(cmd)) s += 100;
      if (/--override_ide_name(?:=|\s+)antigravity\b/i.test(cmd)) s += 50;
      if (/--app_data_dir(?:=|\s+)antigravity\b/i.test(cmd)) s += 20;
      return s;
    };
    return score(b) - score(a);
  });

  for (const proc of ranked) {
    const pid = Number(proc?.pid);
    const ports = Array.isArray(proc?.ports) ? proc.ports.map(Number).filter(isValidPort) : [];
    if (!isValidPid(pid) || ports.length === 0) continue;
    const cred = await resolveCredentialFn({
      commandLine: proc.commandLine || '',
      pid,
      ports,
      home,
      daemonDir
    });
    if (!cred) continue;
    if (cred.source === 'ls-daemon-json' && isValidPort(cred.port) && ports.includes(cred.port)) {
      return cred;
    }
    if (cred.source === 'ls-legacy') {
      const matchedLogPort = logPorts.find((p) => ports.includes(p)) || null;
      if (matchedLogPort) {
        return { ...cred, port: matchedLogPort };
      }
    }
  }
  return null;
}

async function discoverLinuxPorts(pid, procRoot = '/proc') {
  const inodes = new Set();
  try {
    const fds = await fsp.readdir(path.join(procRoot, String(pid), 'fd'));
    for (const fd of fds) {
      try {
        const link = await fsp.readlink(path.join(procRoot, String(pid), 'fd', fd));
        const m = link.match(/^socket:\[(\d+)\]$/);
        if (m) inodes.add(m[1]);
      } catch {}
    }
  } catch {
    return [];
  }
  const rows = [];
  for (const name of ['tcp', 'tcp6']) {
    try {
      rows.push(...parseProcNetOutput(await fsp.readFile(path.join(procRoot, String(pid), 'net', name), 'utf8')));
    } catch {}
  }
  return [...new Set(rows.filter((r) => inodes.has(r.inode)).map((r) => r.port))];
}

export async function discoverLocalLsProcesses({
  platform = process.platform,
  runExec = execFileAsync,
  uid = typeof process.getuid === 'function' ? process.getuid() : undefined,
  procRoot = '/proc'
} = {}) {
  if (platform === 'darwin') {
    const { stdout: psOut } = await runExec('/bin/ps', ['-ww', '-axo', 'pid=,uid=,args='], {
      timeout: 5000,
      maxBuffer: 4 * 1024 * 1024
    });
    const procs = parsePsOutput(psOut, uid);
    if (procs.length === 0) return [];
    const pidArg = procs.map((p) => p.pid).join(',');
    const { stdout: lsofOut } = await runExec(
      '/usr/sbin/lsof',
      ['-nP', '-a', '-p', pidArg, '-iTCP', '-sTCP:LISTEN', '-Fpn'],
      { timeout: 5000, maxBuffer: 1024 * 1024 }
    ).catch((err) => {
      if (err && err.code === 1) return { stdout: err.stdout || '' };
      throw err;
    });
    const portMap = parseLsofOutput(lsofOut);
    return procs.map((p) => ({ ...p, ports: portMap.get(p.pid) || [] }));
  }

  if (platform === 'linux') {
    const out = [];
    const entries = await fsp.readdir(procRoot);
    for (const name of entries) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const status = await fsp.readFile(path.join(procRoot, name, 'status'), 'utf8');
        if (uid !== undefined && Number(status.match(/^Uid:\s+(\d+)/m)?.[1]) !== uid) continue;
        const cmd = (await fsp.readFile(path.join(procRoot, name, 'cmdline'), 'utf8'))
          .split('\0')
          .filter(Boolean)
          .join(' ');
        if (!LS_BINARY_RE.test(cmd) || !/--standalone\b/.test(cmd)) continue;
        const pid = Number(name);
        out.push({ pid, commandLine: cmd, ports: await discoverLinuxPorts(pid, procRoot) });
      } catch {}
    }
    return out;
  }

  if (platform === 'win32') {
    const script = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      "$ErrorActionPreference = 'SilentlyContinue'",
      "@(Get-CimInstance Win32_Process -Filter \"Name LIKE 'language_server%'\" | Where-Object { $_.CommandLine -match '(?:^|\\s)--standalone(?:\\s|=|$)' } | Select-Object ProcessId,Name,CommandLine) | ConvertTo-Json -Compress"
    ].join('; ');
    let stdout = '';
    for (const shellBin of ['powershell.exe', 'pwsh.exe']) {
      try {
        const res = await runExec(
          shellBin,
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
          { windowsHide: true, timeout: 6000, maxBuffer: 1024 * 1024 }
        );
        stdout = String(res?.stdout || '');
        break;
      } catch {
        // Fallback to pwsh.exe if Windows PowerShell is unavailable
      }
    }
    const trimmed = stdout.replace(/^\uFEFF/, '').trim();
    const parsed = trimmed ? JSON.parse(trimmed) : [];
    const rows = (Array.isArray(parsed) ? parsed : [parsed])
      .filter((r) => {
        const pid = Number(r?.ProcessId);
        const cmd = String(r?.CommandLine || '');
        const name = String(r?.Name || '');
        return (
          isValidPid(pid) &&
          /--standalone\b/.test(cmd) &&
          (LS_BINARY_RE.test(cmd) || LS_BINARY_RE.test(name))
        );
      })
      .map((r) => ({ pid: Number(r.ProcessId), commandLine: String(r.CommandLine || '') }));
    if (rows.length === 0) return [];
    const { stdout: netOut } = await runExec('netstat.exe', ['-ano', '-p', 'tcp'], {
      windowsHide: true,
      timeout: 4000,
      maxBuffer: 4 * 1024 * 1024
    }).catch(() => ({ stdout: '' }));
    const portMap = parseNetstatOutput(netOut);
    return rows.map((r) => ({ ...r, ports: portMap.get(r.pid) || [] }));
  }

  return [];
}

/**
 * Exact burn-rate depletion forecast algorithm ported from wycocoyu/agy-context-dashboard (MIT).
 */
export function computeQuotaForecast(windowBucket, windowKey, nowMs = Date.now()) {
  if (!windowBucket || windowBucket.available === false || windowBucket.disabled === true) return null;
  const remaining = safeFraction(windowBucket.remainingFraction);
  if (remaining === null) return null;
  const used = Math.max(0, Math.min(1, 1 - remaining));
  const resetMs = Number.isFinite(windowBucket.resetAtMs) ? windowBucket.resetAtMs : NaN;
  const durationMs = windowKey === '5h' ? FIVE_HOURS_MS : ONE_WEEK_MS;

  if (!Number.isFinite(resetMs) || resetMs <= nowMs) {
    if (used === 0) {
      return {
        pace: 'idle',
        outlook: 'idle',
        warmingUp: false,
        forecastReady: false,
        willExhaust: false,
        critical: false,
        exhaustInMs: null,
        earlyByMs: null,
        projectedUsedPct: 0,
        projectedRemainingPct: 100,
        etaText: '—',
        paceDelta: 0,
        timeRemaining: null
      };
    }
    return null;
  }

  const leftMs = Math.max(0, Math.min(durationMs, resetMs - nowMs));
  const elapsedMs = durationMs - leftMs;
  const timeRemaining = leftMs / durationMs;
  const elapsed = elapsedMs / durationMs;
  const paceDelta = remaining - timeRemaining;

  let pace = used < 0.0005 ? 'idle' : paceDelta < -0.05 ? 'fast' : paceDelta > 0.08 ? 'slow' : 'steady';
  const minSampleMs = windowKey === '5h' ? 300000 : 3600000;

  let forecastReady = false;
  let warmingUp = false;
  let projectedUsed = null;
  let projectedRemaining = null;
  let willExhaust = false;
  let exhaustInMs = null;

  if (used < 0.0005) {
    forecastReady = true;
    projectedUsed = 0;
    projectedRemaining = 1;
  } else if (elapsedMs < minSampleMs && used < 0.1) {
    warmingUp = true;
  } else {
    const rawProjectedUsed = elapsed > 0 ? used / elapsed : Infinity;
    projectedUsed = Math.min(1, rawProjectedUsed);
    projectedRemaining = Math.max(0, 1 - rawProjectedUsed);
    willExhaust = rawProjectedUsed > 1.005;
    exhaustInMs = willExhaust && used > 0 ? Math.max(60000, Math.round(elapsedMs * (remaining / used))) : null;
    forecastReady = true;
    if (willExhaust) pace = 'fast';
  }

  const earlyByMs = willExhaust && exhaustInMs !== null ? Math.max(60000, leftMs - exhaustInMs) : null;
  const outlook =
    used < 0.0005 ? 'idle' : !forecastReady ? null : willExhaust ? 'exhaust' : projectedRemaining < 0.2 ? 'tight' : 'ok';
  const critical =
    remaining < 0.1 || (willExhaust && exhaustInMs !== null && exhaustInMs < (windowKey === '5h' ? 3600000 : 86400000));

  return {
    pace,
    outlook,
    warmingUp,
    forecastReady,
    willExhaust,
    critical,
    exhaustInMs,
    earlyByMs,
    projectedUsedPct: projectedUsed !== null ? round1(projectedUsed * 100) : null,
    projectedRemainingPct: projectedRemaining !== null ? round1(projectedRemaining * 100) : null,
    etaText: willExhaust && exhaustInMs !== null ? formatShortEta(exhaustInMs) : '—',
    paceDelta: Number(paceDelta.toFixed(4)),
    timeRemaining: Number(timeRemaining.toFixed(4))
  };
}

export function computeGroupPace(pool) {
  if (!pool) return null;
  const items = [];
  for (const w of ['5h', 'weekly']) {
    const win = pool[w];
    const f = win?.burnPrediction;
    if (f && typeof f.timeRemaining === 'number') {
      items.push({ w, f });
    }
  }
  if (items.length === 0) return null;
  if (items.every((x) => x.f.outlook === 'idle')) {
    return { outlook: 'idle', window: items[0].w, critical: false, delta: 0 };
  }
  const rank = { exhaust: 0, tight: 1, ok: 2 };
  const ready = items
    .filter((x) => x.f.outlook && Object.prototype.hasOwnProperty.call(rank, x.f.outlook))
    .sort(
      (a, b) =>
        rank[a.f.outlook] - rank[b.f.outlook] ||
        (a.f.projectedRemainingPct ?? 100) - (b.f.projectedRemainingPct ?? 100)
    );
  if (ready.length === 0) return null;
  const chosen = ready[0];
  return {
    outlook: chosen.f.outlook,
    window: chosen.w,
    critical: Boolean(chosen.f.critical),
    delta: chosen.f.paceDelta
  };
}

function classifyPoolKeyFromGroup(id, displayName) {
  const text = `${String(id || '')} ${String(displayName || '')}`.trim();
  // Match dedicated Argon pool ONLY by bucket family id or group displayName (never description,
  // because shared Gemini Models group lists Gemini 4 Argon in its description).
  if (/(?:^|[^a-z])argon(?:$|[^a-z])/i.test(text)) return 'argon';
  if (/^3p(?:$|[-_])|\bclaude\b|\bsonnet\b|\bopus\b|\bhaiku\b|\bgpt\b|\bopenai\b|\banthropic\b/i.test(text)) {
    return 'claude';
  }
  if (/\bgemini\b|\bhydrogen\b|\bcarbon\b|\bneon\b|\borchestrator\b/i.test(text)) {
    return 'gemini';
  }
  return null;
}

export function resolveActivePoolKey(modelName, pools = null) {
  const s = String(modelName || '').trim();
  if (!s) {
    if (pools?.gemini) return 'gemini';
    if (pools?.claude) return 'claude';
    if (pools?.argon) return 'argon';
    return null;
  }
  if (/(?:^|[^a-z])argon(?:$|[^a-z])/i.test(s)) {
    if (pools && pools.argon) return 'argon';
    return 'gemini';
  }
  if (
    /claude|sonnet|opus|haiku|anthropic|gpt|openai|perplexity|fable/i.test(s) ||
    /(?:^|[^a-z0-9])o[134](?:$|[^a-z0-9])/i.test(s) ||
    /^3p(?:$|[-_])/i.test(s)
  ) {
    return 'claude';
  }
  if (/gemini|hydrogen|carbon|neon|orchestrator/i.test(s)) {
    return 'gemini';
  }
  return pools?.gemini ? 'gemini' : pools?.claude ? 'claude' : null;
}

function buildWindowSnapshot(bucket, windowKey, nowMs) {
  if (!bucket || typeof bucket !== 'object') return null;
  const readField = (field) =>
    Object.prototype.hasOwnProperty.call(bucket, field)
      ? bucket[field]
      : bucket.remaining && typeof bucket.remaining === 'object'
      ? bucket.remaining[field]
      : undefined;

  const disabled = bucket.disabled === true;
  const remainingFraction = disabled ? null : safeFraction(readField('remainingFraction'));
  const resetMsRaw =
    typeof bucket.resetTime === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(bucket.resetTime)
      ? Date.parse(bucket.resetTime)
      : NaN;
  const resetAtMs = Number.isFinite(resetMsRaw) ? resetMsRaw : null;
  const expired = resetAtMs !== null && resetAtMs <= nowMs;
  const countdownMs = resetAtMs !== null ? Math.max(0, resetAtMs - nowMs) : null;
  const remainingPct = remainingFraction !== null ? round1(remainingFraction * 100) : null;
  const usedPct = remainingFraction !== null ? round1((1 - remainingFraction) * 100) : null;
  const level =
    remainingFraction === null
      ? 'unknown'
      : remainingFraction <= 0.1
      ? 'danger'
      : remainingFraction <= 0.25
      ? 'warn'
      : 'ok';

  const base = {
    window: windowKey,
    available: true,
    disabled,
    expired,
    bucketId: cleanText(bucket.bucketId, 80),
    remainingFraction,
    remainingPct,
    usedPct,
    level,
    resetAtMs,
    resetAtIso: resetAtMs !== null ? new Date(resetAtMs).toISOString() : null,
    countdownMs,
    burnPrediction: null,
    cycleTokens: null
  };
  const forecast = computeQuotaForecast(base, windowKey, nowMs);
  if (forecast) {
    base.burnPrediction = {
      pace: forecast.pace,
      outlook: forecast.outlook,
      warmingUp: forecast.warmingUp,
      forecastReady: forecast.forecastReady,
      willExhaust: forecast.willExhaust,
      critical: forecast.critical,
      exhaustInMs: forecast.exhaustInMs,
      earlyByMs: forecast.earlyByMs,
      projectedUsedPct: forecast.projectedUsedPct,
      projectedRemainingPct: forecast.projectedRemainingPct,
      etaText: forecast.etaText,
      paceDelta: forecast.paceDelta,
      timeRemaining: forecast.timeRemaining
    };
  }
  return base;
}

export function createUnavailableQuota({ error = null, lsVersion = null, activeModel = '' } = {}) {
  return {
    source: 'unavailable',
    lsVersion,
    fetchedAtMs: null,
    activePoolKey: resolveActivePoolKey(activeModel, null),
    error: error ? String(error) : null,
    pools: {
      gemini: null,
      claude: null,
      argon: null
    }
  };
}

export function parseQuotaResponse(
  response,
  { nowMs = Date.now(), source = 'ls-daemon-json', lsVersion = null, activeModel = '' } = {}
) {
  const isObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
  const root = isObj(response?.response) ? response.response : isObj(response) ? response : {};
  const bucketFamily = (b) => cleanText(b?.bucketId, 80).replace(/-(5h|weekly)$/, '');
  const bucketCadence = (b) => {
    if (Object.prototype.hasOwnProperty.call(b, 'window')) {
      return b.window === '5h' || b.window === 'weekly' ? b.window : null;
    }
    return cleanText(b?.bucketId, 80).match(/-(5h|weekly)$/)?.[1] || null;
  };

  let rawGroups = Array.isArray(root.groups) ? root.groups.filter(isObj) : [];
  if (rawGroups.length === 0 && Array.isArray(root.buckets)) {
    const families = new Map();
    for (let i = 0; i < root.buckets.length; i++) {
      const b = root.buckets[i];
      if (!isObj(b)) continue;
      const fam = bucketFamily(b) || `group-${i}`;
      if (!families.has(fam)) {
        families.set(fam, { displayName: cleanText(b.displayName, 80) || fam, description: '', buckets: [] });
      }
      families.get(fam).buckets.push(b);
    }
    rawGroups = [...families.values()];
  }

  const pools = { gemini: null, claude: null, argon: null };
  const labelMap = { gemini: 'Gemini', claude: 'Claude / GPT', argon: 'Argon' };

  for (let i = 0; i < rawGroups.length; i++) {
    const g = rawGroups[i];
    const buckets = Array.isArray(g.buckets) ? g.buckets.filter(isObj) : [];
    const famId = buckets.map(bucketFamily).find(Boolean) || `group-${i}`;
    const displayName = cleanText(g.displayName, 80) || famId;
    const poolKey = classifyPoolKeyFromGroup(famId, displayName);
    if (!poolKey || pools[poolKey]) continue;

    const bucket5h = buckets.find((b) => bucketCadence(b) === '5h') || null;
    const bucketWeekly = buckets.find((b) => bucketCadence(b) === 'weekly') || null;
    const win5h = buildWindowSnapshot(bucket5h, '5h', nowMs);
    const winWeekly = buildWindowSnapshot(bucketWeekly, 'weekly', nowMs);
    const pool = {
      key: poolKey,
      id: famId,
      label: labelMap[poolKey],
      displayName,
      description: cleanText(g.description, 240),
      '5h': win5h,
      weekly: winWeekly,
      pace: null
    };
    pool.pace = computeGroupPace(pool);
    // Strip internal helper keys from burnPrediction after group pace is computed? Keep paceDelta/timeRemaining?
    // Keep public burnPrediction clean and predictable.
    for (const wk of ['5h', 'weekly']) {
      if (pool[wk]?.burnPrediction) {
        delete pool[wk].burnPrediction.paceDelta;
        delete pool[wk].burnPrediction.timeRemaining;
      }
    }
    pools[poolKey] = pool;
  }

  return {
    source,
    lsVersion,
    fetchedAtMs: nowMs,
    activePoolKey: resolveActivePoolKey(activeModel, pools),
    error: null,
    pools
  };
}

/**
 * Parse StreamAgentStateUpdates 1st-frame `contextWindowUsage.tokenGroups[]` into canonical 8 categories.
 */
export function parseHostContextUsage(input) {
  const root =
    input?.contextWindowUsage && typeof input.contextWindowUsage === 'object'
      ? input.contextWindowUsage
      : input?.update?.contextWindowUsage && typeof input.update.contextWindowUsage === 'object'
      ? input.update.contextWindowUsage
      : input;
  if (!root || typeof root !== 'object' || Array.isArray(root)) return null;

  const usedTokens = safeTokenCount(root.estimatedTokensUsed ?? root.usedTokens);
  const maxTokens = safeTokenCount(root.maxContextTokens ?? root.maxTokens);
  if (usedTokens === null || !maxTokens) return null;

  const byId = new Map();
  const rawGroups = Array.isArray(root.tokenGroups) ? root.tokenGroups : [];
  for (const raw of rawGroups) {
    if (!raw || typeof raw !== 'object') continue;
    const typeKey = typeof raw.type === 'number' && Number.isInteger(raw.type)
      ? String(raw.type)
      : cleanText(raw.type, 64).toLowerCase();
    const nameStr = cleanText(raw.name, 64);
    const cat = HOST_GROUP_LOOKUP.get(typeKey) || HOST_GROUP_LOOKUP.get(nameStr.toLowerCase());
    const tokens = safeTokenCount(raw.numTokens ?? raw.tokens);
    if (!cat || tokens === null) continue;
    const prev = byId.get(cat.id);
    byId.set(cat.id, {
      key: cat.id,
      label: cat.label,
      rawName: nameStr || cat.id,
      type: raw.type != null ? String(raw.type) : null,
      tokens: (prev?.tokens || 0) + tokens
    });
  }

  const groups = HOST_CONTEXT_CATEGORIES.map((c) => byId.get(c.id)).filter(Boolean);
  return {
    usedTokens,
    maxTokens,
    generatorMetadataIndex: safeTokenCount(root.generatorMetadataIndex),
    lastStepIndex: safeTokenCount(root.lastStepIndex),
    groups,
    source: 'StreamAgentStateUpdates'
  };
}

export function parseConversationListResponse(res) {
  const list = Array.isArray(res?.conversations) ? res.conversations : [];
  const conversations = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id || '').trim();
    if (!id) continue;
    const meta = item.metadata && typeof item.metadata === 'object' ? item.metadata : {};
    const ann = item.annotations && typeof item.annotations === 'object' ? item.annotations : {};
    const st = item.state && typeof item.state === 'object' ? item.state : {};
    const title = String(ann.title || st.summary || '').trim() || '未命名对话';
    const rawTime = st.updateTime || meta.createTime || '';
    const parsedTime = rawTime ? Date.parse(rawTime) : 0;
    conversations.push({
      id,
      projectId: String(meta.projectId || '').trim(),
      title: title.slice(0, 200),
      archived: Boolean(ann.archived),
      pinned: Boolean(ann.pinned),
      starred: Boolean(ann.starred),
      runState: String(st.runState || ''),
      updateTimeMs: Number.isFinite(parsedTime) && parsedTime > 0 ? parsedTime : 0
    });
  }
  const nextPageToken = typeof res?.nextPageToken === 'string' ? res.nextPageToken.trim() : '';
  return { conversations, nextPageToken };
}

function postConnectJsonRpc(
  server,
  method,
  body = {},
  { timeoutMs = 5000, requestFn = http.request, servicePrefix = LS_SERVICE_PREFIX } = {}
) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const headers = {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-codeium-csrf-token': server.csrf,
      'Content-Length': Buffer.byteLength(data)
    };
    if (servicePrefix === CONV_SERVICE_PREFIX) {
      headers['x-antigravity-csrf-token'] = server.csrf;
    }
    const req = requestFn(
      {
        hostname: '127.0.0.1',
        port: server.port,
        method: 'POST',
        path: servicePrefix + method,
        headers
      },
      (res) => {
        let text = '';
        let bytes = 0;
        let failed = false;
        const fail = (err) => {
          if (failed) return;
          failed = true;
          reject(err);
          try {
            req.destroy(err);
          } catch {}
        };
        res.setEncoding('utf8');
        res.on('error', (err) => fail(err));
        res.on('data', (chunk) => {
          if (failed) return;
          bytes += Buffer.byteLength(chunk);
          if (bytes > MAX_RPC_BYTES) {
            fail(new Error(`LS RPC ${method} exceeded response limit`));
            return;
          }
          text += chunk;
        });
        res.on('end', () => {
          if (failed) return;
          if (res.statusCode !== 200) {
            reject(Object.assign(new Error(`LS RPC ${method} returned HTTP ${res.statusCode}`), { status: res.statusCode }));
            return;
          }
          try {
            resolve(JSON.parse(text));
          } catch {
            reject(new Error(`LS RPC ${method} returned invalid JSON`));
          }
        });
      }
    );
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`LS RPC ${method} timed out`)));
    req.end(data);
  });
}

function compactLsGeneratorMetadataItem(item) {
  if (!item || typeof item !== 'object') return item;
  const out = {};
  if (Array.isArray(item.stepIndices)) out.stepIndices = item.stepIndices;
  if (item.chatModel && typeof item.chatModel === 'object') {
    const src = item.chatModel;
    const cm = {};
    if (src.modelDisplayName !== undefined) cm.modelDisplayName = src.modelDisplayName;
    if (src.responseModel !== undefined) cm.responseModel = src.responseModel;
    if (src.model !== undefined) cm.model = src.model;
    if (src.usage && typeof src.usage === 'object') cm.usage = src.usage;
    if (src.chatStartMetadata?.contextWindowMetadata && typeof src.chatStartMetadata.contextWindowMetadata === 'object') {
      const cw = src.chatStartMetadata.contextWindowMetadata;
      const compactCw = {};
      if (cw.estimatedTokensUsed !== undefined) compactCw.estimatedTokensUsed = cw.estimatedTokensUsed;
      if (cw.maxContextTokens !== undefined) compactCw.maxContextTokens = cw.maxContextTokens;
      cm.chatStartMetadata = { contextWindowMetadata: compactCw };
    }
    if (src.timeToFirstToken !== undefined) cm.timeToFirstToken = src.timeToFirstToken;
    if (src.streamingDuration !== undefined) cm.streamingDuration = src.streamingDuration;
    if (src.error !== undefined) cm.error = src.error;
    out.chatModel = cm;
  }
  if (item.plannerConfig?.modelName !== undefined) {
    out.plannerConfig = { modelName: item.plannerConfig.modelName };
  }
  if (item.error !== undefined) out.error = item.error;
  return out;
}

function compactLsStepItem(step) {
  if (!step || typeof step !== 'object') return step;
  const out = {};
  if (step.type !== undefined) out.type = step.type;
  if (step.status !== undefined) out.status = step.status;
  if (step.metadata && typeof step.metadata === 'object') {
    const m = step.metadata;
    const cm = {};
    if (m.modelUsage !== undefined) cm.modelUsage = m.modelUsage;
    if (m.generatorModel !== undefined) cm.generatorModel = m.generatorModel;
    if (m.createdAt !== undefined) cm.createdAt = m.createdAt;
    if (m.startedAt !== undefined) cm.startedAt = m.startedAt;
    if (m.viewableAt !== undefined) cm.viewableAt = m.viewableAt;
    if (m.finishedGeneratingAt !== undefined) cm.finishedGeneratingAt = m.finishedGeneratingAt;
    if (m.completedAt !== undefined) cm.completedAt = m.completedAt;
    if (Object.keys(cm).length > 0) out.metadata = cm;
  }
  if (step.errorDetails !== undefined) {
    out.errorDetails =
      typeof step.errorDetails === 'string'
        ? step.errorDetails.slice(0, 300)
        : step.errorDetails && typeof step.errorDetails === 'object'
        ? {
            ...(step.errorDetails.message !== undefined ? { message: String(step.errorDetails.message).slice(0, 300) } : {}),
            ...(step.errorDetails.errorMessage !== undefined ? { errorMessage: String(step.errorDetails.errorMessage).slice(0, 300) } : {})
          }
        : step.errorDetails;
  }
  if (step.checkpoint && typeof step.checkpoint === 'object' && typeof step.checkpoint.summary === 'string') {
    out.checkpoint = { summary: step.checkpoint.summary };
  }
  return out;
}

function mergeIndexedUpdateSlice(prevSlice, nextSlice, itemsKey) {
  if (!prevSlice) return nextSlice;
  if (!nextSlice) return prevSlice;
  const prevLen = safeTokenCount(prevSlice.totalLength);
  const nextLen = safeTokenCount(nextSlice.totalLength);
  const totalLength =
    nextLen !== null && prevLen !== null
      ? Math.max(prevLen, nextLen)
      : nextLen !== null
      ? nextLen
      : prevLen !== null
      ? prevLen
      : nextSlice.totalLength ?? prevSlice.totalLength;

  const prevItems = Array.isArray(prevSlice[itemsKey]) ? prevSlice[itemsKey] : [];
  const nextItems = Array.isArray(nextSlice[itemsKey]) ? nextSlice[itemsKey] : [];
  if (prevItems.length === 0) {
    return totalLength !== undefined ? { ...nextSlice, totalLength } : nextSlice;
  }
  if (nextItems.length === 0) {
    return totalLength !== undefined ? { ...prevSlice, ...nextSlice, [itemsKey]: prevItems, indices: prevSlice.indices, totalLength } : { ...prevSlice, ...nextSlice, [itemsKey]: prevItems, indices: prevSlice.indices };
  }

  const byIdx = new Map();
  const baseTotal = typeof totalLength === 'number' && totalLength > 0 ? totalLength : 0;
  const prevIndices = Array.isArray(prevSlice.indices)
    ? prevSlice.indices
    : prevItems.map((_, i) => Math.max(0, baseTotal - prevItems.length) + i);
  const nextIndices = Array.isArray(nextSlice.indices)
    ? nextSlice.indices
    : nextItems.map((_, i) => Math.max(0, baseTotal - nextItems.length) + i);
  for (let i = 0; i < prevItems.length; i++) {
    const idx = Number(prevIndices[i]);
    if (Number.isInteger(idx) && idx >= 0) byIdx.set(idx, prevItems[i]);
  }
  for (let i = 0; i < nextItems.length; i++) {
    const idx = Number(nextIndices[i]);
    if (Number.isInteger(idx) && idx >= 0) byIdx.set(idx, nextItems[i]);
  }
  if (byIdx.size === 0) {
    return totalLength !== undefined ? { ...prevSlice, ...nextSlice, totalLength } : { ...prevSlice, ...nextSlice };
  }
  const sortedIndices = [...byIdx.keys()].sort((a, b) => a - b).slice(-24);
  return {
    ...prevSlice,
    ...nextSlice,
    ...(totalLength !== undefined ? { totalLength } : {}),
    indices: sortedIndices,
    [itemsKey]: sortedIndices.map((idx) => byIdx.get(idx))
  };
}

function mergeStreamAgentUpdate(prev, next) {
  if (!prev) return next;
  if (!next) return prev;
  const merged = { ...prev, ...next };
  if (prev.contextWindowUsage && !next.contextWindowUsage) {
    merged.contextWindowUsage = prev.contextWindowUsage;
  } else if (prev.contextWindowUsage && next.contextWindowUsage) {
    const prevGroups = Array.isArray(prev.contextWindowUsage.tokenGroups) ? prev.contextWindowUsage.tokenGroups : [];
    const nextGroups = Array.isArray(next.contextWindowUsage.tokenGroups) ? next.contextWindowUsage.tokenGroups : [];
    if (
      nextGroups.length === 0 &&
      prevGroups.length > 0 &&
      prev.contextWindowUsage.estimatedTokensUsed === next.contextWindowUsage.estimatedTokensUsed
    ) {
      merged.contextWindowUsage = { ...prev.contextWindowUsage, ...next.contextWindowUsage, tokenGroups: prevGroups };
    }
  }
  if (prev.mainTrajectoryUpdate || next.mainTrajectoryUpdate) {
    const pMtu = prev.mainTrajectoryUpdate || {};
    const nMtu = next.mainTrajectoryUpdate || {};
    merged.mainTrajectoryUpdate = {
      ...pMtu,
      ...nMtu,
      ...(pMtu.stepsUpdate || nMtu.stepsUpdate
        ? { stepsUpdate: mergeIndexedUpdateSlice(pMtu.stepsUpdate, nMtu.stepsUpdate, 'steps') }
        : {}),
      ...(pMtu.generatorMetadatasUpdate || nMtu.generatorMetadatasUpdate
        ? {
            generatorMetadatasUpdate: mergeIndexedUpdateSlice(
              pMtu.generatorMetadatasUpdate,
              nMtu.generatorMetadatasUpdate,
              'generatorMetadatas'
            )
          }
        : {})
    };
  }
  return merged;
}

function fetchFirstConnectStreamFrame(
  server,
  method,
  body,
  { timeoutMs = 4500, maxFrameBytes = MAX_STREAM_FRAME_BYTES, requestFn = http.request, waitForContextMs = 0 } = {}
) {
  return new Promise((resolve, reject) => {
    const bodyJson = JSON.stringify(body);
    const bodyLen = Buffer.byteLength(bodyJson);
    const envelope = Buffer.allocUnsafe(5 + bodyLen);
    envelope[0] = 0;
    envelope.writeUInt32BE(bodyLen, 1);
    envelope.write(bodyJson, 5, 'utf8');

    let settled = false;
    let header = Buffer.alloc(0);
    let frameLen = -1;
    let consumed = 0;
    let totalBytes = 0;
    let chunks = [];
    let mergedUpdate = null;
    let followUpTimer = null;
    let framesRead = 0;
    let res = null;
    let req = null;

    const settle = (err, value = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (followUpTimer) clearTimeout(followUpTimer);
      chunks = [];
      header = Buffer.alloc(0);
      try {
        res?.destroy();
      } catch {}
      try {
        req?.destroy();
      } catch {}
      if (err) reject(err);
      else resolve(value);
    };

    const deadline = setTimeout(() => {
      if (mergedUpdate) settle(null, mergedUpdate);
      else settle(new Error(`LS stream ${method} timed out`));
    }, timeoutMs);
    deadline.unref?.();

    req = requestFn(
      {
        hostname: '127.0.0.1',
        port: server.port,
        method: 'POST',
        path: LS_SERVICE_PREFIX + method,
        agent: false,
        headers: {
          'Content-Type': 'application/connect+json',
          'Connect-Protocol-Version': '1',
          'x-codeium-csrf-token': server.csrf,
          'Content-Length': envelope.length
        }
      },
      (response) => {
        res = response;
        if (res.statusCode !== 200) {
          settle(Object.assign(new Error(`LS stream ${method} returned HTTP ${res.statusCode}`), { status: res.statusCode }));
          return;
        }
        res.on('error', (err) => settle(mergedUpdate ? null : err, mergedUpdate));
        res.on('data', (chunk) => {
          if (settled) return;
          totalBytes += chunk.length;
          if (totalBytes > maxFrameBytes) {
            settle(null, mergedUpdate);
            return;
          }
          let offset = 0;
          while (!settled && offset < chunk.length) {
            if (frameLen < 0) {
              const need = 5 - header.length;
              const take = Math.min(need, chunk.length - offset);
              header = header.length ? Buffer.concat([header, chunk.subarray(offset, offset + take)]) : chunk.subarray(offset, offset + take);
              offset += take;
              if (header.length < 5) return;
              const flags = header[0];
              frameLen = header.readUInt32BE(1);
              if (flags === 2) {
                settle(null, mergedUpdate);
                return;
              }
              if (flags !== 0 || frameLen < 0 || frameLen > maxFrameBytes) {
                settle(null, mergedUpdate);
                return;
              }
              if (frameLen === 0) {
                header = Buffer.alloc(0);
                frameLen = -1;
                consumed = 0;
                continue;
              }
            }
            if (offset < chunk.length && consumed < frameLen) {
              const take = Math.min(chunk.length - offset, frameLen - consumed);
              chunks.push(chunk.subarray(offset, offset + take));
              consumed += take;
              offset += take;
            }
            if (consumed >= frameLen) {
              const payloadBuf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
              header = Buffer.alloc(0);
              frameLen = -1;
              consumed = 0;
              chunks = [];
              try {
                const parsed = JSON.parse(payloadBuf.toString('utf8'));
                const upd = parsed?.update || null;
                if (upd) {
                  mergedUpdate = mergeStreamAgentUpdate(mergedUpdate, upd);
                }
                framesRead += 1;
                if (!waitForContextMs || mergedUpdate?.contextWindowUsage || framesRead >= 3) {
                  settle(null, mergedUpdate);
                  return;
                }
                if (!followUpTimer) {
                  followUpTimer = setTimeout(() => settle(null, mergedUpdate), waitForContextMs);
                  followUpTimer.unref?.();
                }
              } catch (err) {
                settle(mergedUpdate ? null : err, mergedUpdate);
                return;
              }
            }
          }
        });
        res.on('end', () => {
          if (!settled) settle(null, mergedUpdate);
        });
      }
    );
    req.on('error', (err) => settle(mergedUpdate ? null : err, mergedUpdate));
    req.setTimeout(timeoutMs, () => {
      if (mergedUpdate) settle(null, mergedUpdate);
      else settle(new Error(`LS stream ${method} timed out`));
    });
    req.end(envelope);
  });
}

export function createQuotaClient({
  discoverProcessesFn = discoverLocalLsProcesses,
  resolveCredentialFn = resolveDaemonCredential,
  probePortFn = probeLoopbackPort,
  pidAliveFn = isProcessAlive,
  rpcFn = postConnectJsonRpc,
  streamFrameFn = fetchFirstConnectStreamFrame,
  getLogPaths = null,
  quotaTtlMs = 45000,
  hostContextTtlMs = 10000,
  nowFn = Date.now
} = {}) {
  let cachedServer = null;
  let serverDiscoveredAt = 0;
  let discoveryFailures = 0;
  let discoveryRetryAt = 0;
  let discoverPending = null;

  let cachedQuota = null;
  let quotaFetchedAt = 0;
  let quotaPending = null;
  let lastQuotaError = null;

  const hostContextCache = new Map();
  const hostContextFailedAt = new Map();
  const hostContextPending = new Map();
  const MAX_HOST_CONTEXT_CACHE = 12;

  const hostMetricsCache = new Map();
  const hostMetricsFailedAt = new Map();
  const hostMetricsPending = new Map();

  const hostPromptCtxCache = new Map();
  const hostPromptCtxFailedAt = new Map();
  const hostPromptCtxPending = new Map();

  // 远程会话缓存：最多 12 条，活跃 2 秒、空闲 3.5 秒、失败退避 8 秒。
  function setHostMetricsEntry(map, cid, value) {
    map.delete(cid);
    map.set(cid, value);
    if (map.size > 12) map.delete(map.keys().next().value);
  }

  let cachedConversations = null;
  let conversationsFetchedAt = 0;
  let conversationsPending = null;
  const CONVERSATIONS_TTL_MS = 20000;

  async function verifyCachedServer(server) {
    if (!server || !pidAliveFn(server.pid)) return false;
    return probePortFn(server.port, { timeoutMs: 400 }).catch(() => false);
  }

  async function discover(force = false) {
    const now = nowFn();
    if (!force && cachedServer && now - serverDiscoveredAt < 15000) {
      return cachedServer;
    }
    if (discoverPending) return discoverPending;
    if (!force && discoveryRetryAt > now) {
      return null;
    }

    discoverPending = (async () => {
      if (!force && cachedServer && (await verifyCachedServer(cachedServer))) {
        serverDiscoveredAt = nowFn();
        return cachedServer;
      }

      const logFiles = typeof getLogPaths === 'function' ? getLogPaths() || [] : [];
      const logPorts = [];
      for (const file of logFiles) {
        if (!file || !fs.existsSync(file)) continue;
        const text = await readTailText(file);
        for (const p of parseHttpLogPorts(text)) {
          if (!logPorts.includes(p)) logPorts.push(p);
        }
      }

      const processes = await discoverProcessesFn();
      const server = await selectVerifiedServer(processes, {
        logPorts,
        resolveCredentialFn
      });
      if (!server) {
        cachedServer = null;
        discoveryFailures += 1;
        discoveryRetryAt = nowFn() + Math.min(30000, 3000 * 2 ** Math.min(4, discoveryFailures - 1));
        return null;
      }

      cachedServer = server;
      serverDiscoveredAt = nowFn();
      discoveryFailures = 0;
      discoveryRetryAt = 0;
      return server;
    })()
      .catch(() => {
        cachedServer = null;
        discoveryFailures += 1;
        discoveryRetryAt = nowFn() + Math.min(30000, 3000 * 2 ** Math.min(4, discoveryFailures - 1));
        return null;
      })
      .finally(() => {
        discoverPending = null;
      });

    return discoverPending;
  }

  function invalidateIfEndpointLost(server, err) {
    const lost =
      err?.status === 401 ||
      err?.status === 403 ||
      ['ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ENOTCONN'].includes(err?.code);
    if (lost && cachedServer === server) {
      cachedServer = null;
      serverDiscoveredAt = 0;
    }
    return lost;
  }

  let emailExpiresAt = 0;
  let cachedEmail = null;

  async function getUserEmail({ force = false } = {}) {
    if (!force && nowFn() < emailExpiresAt) return cachedEmail;
    const server = await discover(force);
    let email = null;
    if (server) {
      try {
        const res = await rpcFn(server, 'GetUserStatus', {});
        const raw = res?.userStatus?.email;
        const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
        if (/^[^@\s]+@[^@\s.]+(?:\.[^@\s.]+)+$/.test(value)) email = value;
      } catch (err) {
        invalidateIfEndpointLost(server, err);
      }
    }
    cachedEmail = email;
    emailExpiresAt = nowFn() + 60000;
    return email;
  }

  async function refreshQuota({ force = false, activeModel = '' } = {}) {
    const now = nowFn();
    if (!force && cachedQuota && now - quotaFetchedAt < quotaTtlMs) {
      return {
        ...cachedQuota,
        activePoolKey: resolveActivePoolKey(activeModel, cachedQuota.pools)
      };
    }
    if (quotaPending) return quotaPending;

    quotaPending = (async () => {
      const server = await discover(force);
      if (!server) {
        lastQuotaError = '未检测到本地 Antigravity 语言服务';
        return cachedQuota
          ? { ...cachedQuota, activePoolKey: resolveActivePoolKey(activeModel, cachedQuota.pools) }
          : createUnavailableQuota({ error: lastQuotaError, activeModel });
      }
      try {
        const res = await rpcFn(server, 'RetrieveUserQuotaSummary', force ? { forceRefresh: true } : {});
        const parsed = parseQuotaResponse(res, {
          nowMs: nowFn(),
          source: server.source,
          lsVersion: server.lsVersion,
          activeModel
        });
        cachedQuota = parsed;
        quotaFetchedAt = nowFn();
        lastQuotaError = null;
        return parsed;
      } catch (err) {
        if (invalidateIfEndpointLost(server, err) && !force) {
          const retryServer = await discover(true);
          if (retryServer) {
            try {
              const res = await rpcFn(retryServer, 'RetrieveUserQuotaSummary', {});
              const parsed = parseQuotaResponse(res, {
                nowMs: nowFn(),
                source: retryServer.source,
                lsVersion: retryServer.lsVersion,
                activeModel
              });
              cachedQuota = parsed;
              quotaFetchedAt = nowFn();
              lastQuotaError = null;
              return parsed;
            } catch (retryErr) {
              lastQuotaError = retryErr?.message || '读取本地额度失败';
            }
          }
        } else {
          lastQuotaError = err?.message || '读取本地额度失败';
        }
        return cachedQuota
          ? { ...cachedQuota, activePoolKey: resolveActivePoolKey(activeModel, cachedQuota.pools) }
          : createUnavailableQuota({ error: lastQuotaError, lsVersion: server.lsVersion, activeModel });
      }
    })().finally(() => {
      quotaPending = null;
    });

    return quotaPending;
  }

  function getCachedQuota(activeModel = '') {
    if (!cachedQuota) {
      return createUnavailableQuota({ error: lastQuotaError, lsVersion: cachedServer?.lsVersion || null, activeModel });
    }
    // Recompute countdownMs live from stored resetAtMs so cached snapshots stay fresh between RPC polls.
    const now = nowFn();
    const refreshPool = (pool) => {
      if (!pool) return null;
      const next = { ...pool };
      for (const wk of ['5h', 'weekly']) {
        const w = pool[wk];
        if (!w) continue;
        const countdownMs = w.resetAtMs !== null ? Math.max(0, w.resetAtMs - now) : null;
        const expired = w.resetAtMs !== null && w.resetAtMs <= now;
        const nextWin = { ...w, countdownMs, expired };
        const forecast = computeQuotaForecast(nextWin, wk, now);
        nextWin.burnPrediction = forecast
          ? {
              pace: forecast.pace,
              outlook: forecast.outlook,
              warmingUp: forecast.warmingUp,
              forecastReady: forecast.forecastReady,
              willExhaust: forecast.willExhaust,
              critical: forecast.critical,
              exhaustInMs: forecast.exhaustInMs,
              earlyByMs: forecast.earlyByMs,
              projectedUsedPct: forecast.projectedUsedPct,
              projectedRemainingPct: forecast.projectedRemainingPct,
              etaText: forecast.etaText,
              paceDelta: forecast.paceDelta,
              timeRemaining: forecast.timeRemaining
            }
          : null;
        next[wk] = nextWin;
      }
      next.pace = computeGroupPace(next);
      for (const wk of ['5h', 'weekly']) {
        if (next[wk]?.burnPrediction) {
          delete next[wk].burnPrediction.paceDelta;
          delete next[wk].burnPrediction.timeRemaining;
        }
      }
      return next;
    };
    const pools = {
      gemini: refreshPool(cachedQuota.pools?.gemini),
      claude: refreshPool(cachedQuota.pools?.claude),
      argon: refreshPool(cachedQuota.pools?.argon)
    };
    return {
      ...cachedQuota,
      activePoolKey: resolveActivePoolKey(activeModel, pools),
      pools
    };
  }

  async function fetchHostContextComposition(conversationId, { sig = '', force = false } = {}) {
    const cid = normalizeConversationId(conversationId);
    if (!cid) return null;
    const now = nowFn();
    const cached = hostContextCache.get(cid);
    if (!force && cached && cached.sig === sig && now - cached.at < hostContextTtlMs) {
      return cached.value;
    }
    if (hostContextPending.has(cid)) return hostContextPending.get(cid);
    const failedAt = hostContextFailedAt.get(cid) ?? -Infinity;
    if (!force && !cached && now - failedAt < 3000) return null;

    const task = (async () => {
      const server = await discover(false);
      if (!server) return cached?.value || null;
      const runProbe = (disableRehydration) =>
        streamFrameFn(
          server,
          'StreamAgentStateUpdates',
          {
            conversationId: cid,
            initialStepsPageBounds: { startIndex: 0, endIndex: 1 },
            trajectoryVerbosity: 1,
            disableRehydration
          },
          { waitForContextMs: cid.startsWith('rc~') ? 450 : 0 }
        );
      try {
        let update = await runProbe(true);
        let parsed = parseHostContextUsage(update);
        if (!parsed && force) {
          update = await runProbe(false).catch(() => null);
          parsed = parseHostContextUsage(update);
        }
        if (!parsed) {
          hostContextFailedAt.set(cid, nowFn());
          return cached?.value || null;
        }
        if (hostContextCache.has(cid)) hostContextCache.delete(cid);
        hostContextCache.set(cid, { value: parsed, sig, at: nowFn() });
        if (hostContextCache.size > MAX_HOST_CONTEXT_CACHE) {
          const oldest = hostContextCache.keys().next().value;
          if (oldest) hostContextCache.delete(oldest);
        }
        hostContextFailedAt.delete(cid);
        return parsed;
      } catch (err) {
        invalidateIfEndpointLost(server, err);
        hostContextFailedAt.set(cid, nowFn());
        return cached?.value || null;
      }
    })().finally(() => {
      if (hostContextPending.get(cid) === task) hostContextPending.delete(cid);
    });

    hostContextPending.set(cid, task);
    return task;
  }

  function getCachedHostContext(conversationId) {
    return hostContextCache.get(normalizeConversationId(conversationId))?.value || null;
  }

  async function fetchHostConversationMetrics(conversationId, { force = false, onPartial = null } = {}) {
    const cid = normalizeConversationId(conversationId);
    if (!cid) return null;
    const cached = hostMetricsCache.get(cid);
    const now = nowFn();
    if (cached) setHostMetricsEntry(hostMetricsCache, cid, cached);
    if (!force && cached && now - cached.at < (cached.value.active ? 2000 : 3500)) return cached.value;
    if (hostMetricsPending.has(cid)) return hostMetricsPending.get(cid);
    if (!force && !cached && hostMetricsFailedAt.has(cid) && now - hostMetricsFailedAt.get(cid) < 3000) return null;

    const task = (async () => {
      let server = await discover(false);
      if (!server) return cached?.value ?? null;
      const probe = (disableRehydration = true) => streamFrameFn(server, 'StreamAgentStateUpdates', {
        conversationId: cid,
        initialStepsPageBounds: { startIndex: -12 },
        initialGeneratorMetadatasPageBounds: { startIndex: -4 },
        trajectoryVerbosity: 1,
        disableRehydration
      }, { timeoutMs: 6000, waitForContextMs: cid.startsWith('rc~') ? 450 : 0 });
      let frame;
      try {
        frame = await probe(true);
      } catch (err) {
        if (!invalidateIfEndpointLost(server, err)) throw err;
        server = await discover(true);
        if (!server) return cached?.value ?? null;
        try {
          frame = await probe(true);
        } catch (err) {
          invalidateIfEndpointLost(server, err);
          throw err;
        }
      }

      const extractProbeSummary = (rawFrame) => {
        const upd = rawFrame?.update ?? rawFrame;
        const tUpd = upd?.mainTrajectoryUpdate;
        const sUpd = tUpd?.stepsUpdate;
        const gUpd = tUpd?.generatorMetadatasUpdate;
        const pCtx = parseHostContextUsage(rawFrame);
        const sLen = safeTokenCount(sUpd?.totalLength);
        const sCountFromCtx = pCtx?.lastStepIndex != null ? pCtx.lastStepIndex + 1 : null;
        const gLen = safeTokenCount(gUpd?.totalLength);
        const gCountFromCtx = pCtx?.generatorMetadataIndex != null ? pCtx.generatorMetadataIndex + 1 : null;
        const hasAnyTrajectory = Boolean(
          pCtx ||
          (sLen !== null && sLen > 0) ||
          (gLen !== null && gLen > 0) ||
          (Array.isArray(sUpd?.steps) && sUpd.steps.length > 0) ||
          (Array.isArray(gUpd?.generatorMetadatas) && gUpd.generatorMetadatas.length > 0)
        );
        return { upd, sUpd, gUpd, pCtx, sLen, sCountFromCtx, gLen, gCountFromCtx, hasAnyTrajectory };
      };

      let summary = extractProbeSummary(frame);
      if (!summary.hasAnyTrajectory && (force || cid.startsWith('rc~'))) {
        const rehydratedFrame = await probe(false).catch(() => null);
        if (rehydratedFrame) {
          const nextSummary = extractProbeSummary(rehydratedFrame);
          if (nextSummary.hasAnyTrajectory) {
            frame = rehydratedFrame;
            summary = nextSummary;
          }
        }
      }

      const { upd: update, sUpd: stepUpdate, gUpd: gmUpdate, pCtx: parsedHostContext, sLen, sCountFromCtx, gLen, gCountFromCtx } = summary;
      const runStatus = update?.status;
      const fullyIdle = update?.fullyIdle === true;
      const totalSteps = Math.max(
        sLen ?? 0,
        sCountFromCtx ?? 0,
        sLen == null && sCountFromCtx == null ? (cached?.value.totalSteps ?? 0) : 0
      );
      const totalGm = Math.max(
        gLen ?? 0,
        gCountFromCtx ?? 0,
        gLen == null && gCountFromCtx == null ? (cached?.value.totalGm ?? 0) : 0
      );
      const hostContext = parsedHostContext ?? (cached?.value?.hostContext && totalGm === cached.value.totalGm ? cached.value.hostContext : null);
      const tailSteps = Array.isArray(stepUpdate?.steps) ? stepUpdate.steps.map(compactLsStepItem) : [];
      const tailIndices = stepUpdate?.indices ?? tailSteps.map((_, i) => Math.max(0, totalSteps - tailSteps.length) + i);
      const tailGms = Array.isArray(gmUpdate?.generatorMetadatas)
        ? gmUpdate.generatorMetadatas.map(compactLsGeneratorMetadataItem)
        : [];
      const tailGmIndices = gmUpdate?.indices ?? tailGms.map((_, i) => Math.max(0, totalGm - tailGms.length) + i);
      const active = runStatus === 'CASCADE_RUN_STATUS_RUNNING';
      const probeSig = createHash('sha256').update(JSON.stringify([runStatus, fullyIdle, totalSteps, totalGm, hostContext, tailIndices, tailSteps])).digest('hex');
      const prev = cached?.value;
      if (cached?.complete && cached.probeSig === probeSig && prev.generatorMetadata.length === totalGm &&
          prev.steps.length === totalSteps && prev.steps.filter(Boolean).length === totalSteps && prev.generatorMetadata.filter(Boolean).length === totalGm) {
        return prev;
      }

      if (typeof onPartial === 'function' && !prev && (hostContext || tailSteps.length > 0 || tailGms.length > 0) && (totalSteps > tailSteps.length || totalGm > tailGms.length)) {
        try {
          const partialSteps = [];
          for (let i = 0; i < tailSteps.length; i++) {
            const idx = Number(tailIndices[i]);
            if (Number.isInteger(idx) && idx >= 0) partialSteps[idx] = tailSteps[i];
          }
          const partialGms = [];
          for (let i = 0; i < tailGms.length; i++) {
            const idx = Number(tailGmIndices[i]);
            if (Number.isInteger(idx) && idx >= 0) partialGms[idx] = tailGms[i];
          }
          onPartial({
            cid,
            sig: `partial:${probeSig}`,
            partial: true,
            runStatus,
            fullyIdle,
            totalSteps,
            totalGm,
            hostContext,
            generatorMetadata: partialGms,
            steps: partialSteps,
            active
          });
        } catch {}
      }

      let fullTrajectoryPromise = null;
      let complete = true;
      function fallback() {
        if (!fullTrajectoryPromise) {
          fullTrajectoryPromise = rpcFn(server, 'GetCascadeTrajectory', { cascadeId: cid, trajectoryVerbosity: 1 }, { timeoutMs: 8000 })
            .then((response) => response?.trajectory)
            .catch((err) => {
              invalidateIfEndpointLost(server, err);
              return undefined;
            });
        }
        return fullTrajectoryPromise;
      }

      async function paginate(method, field, offsetKey, total, previous, overlap, maxPages, extra = {}, earliestActiveIdx = -1, compactItem = (x) => x) {
        if (total === 0) return [];
        const prior = previous ?? [];
        const firstMissing = prior.findIndex((item) => !item);
        let offset = total < prior.length ? 0 : Math.max(0, Math.min(firstMissing < 0 ? prior.length : firstMissing, prior.length - overlap));
        if (earliestActiveIdx >= 0) offset = Math.min(offset, earliestActiveIdx);
        const items = prior.slice(0, offset);
        for (let page = 0; page < maxPages && offset < total; page++) {
          try {
            const response = await rpcFn(server, method, { cascadeId: cid, [offsetKey]: offset, ...extra }, { timeoutMs: 8000 });
            const batch = response?.[field];
            if (!Array.isArray(batch) || batch.length === 0) break;
            for (const item of batch.slice(0, total - offset)) items.push(compactItem(item));
            offset = items.length;
          } catch (err) {
            invalidateIfEndpointLost(server, err);
            break;
          }
        }
        if (items.length === total) return items;
        const full = (await fallback())?.[field];
        if (Array.isArray(full) && full.length >= total) return full.slice(0, total).map(compactItem);
        complete = false;
        if (Array.isArray(full) && full.length > items.length) {
          for (const item of full.slice(items.length, total)) items.push(compactItem(item));
        }
        if (total >= prior.length) {
          for (let i = items.length; i < prior.length; i++) items[i] = prior[i];
        }
        return items;
      }

      const lastUserStepIdx = prev?.steps.findLastIndex(step =>
        ['14', 'USER_INPUT'].includes(String(step?.type).replace(/^CORTEX_STEP_TYPE_/, ''))) ?? -1;
      const earliestActiveIdx = prev?.steps.findIndex((step, idx) => idx >= lastUserStepIdx &&
        ['1', '2', '8', '9', '11', 'PENDING', 'RUNNING', 'WAITING', 'GENERATING', 'QUEUED']
          .includes(String(step?.status).replace(/^CORTEX_STEP_STATUS_/, ''))) ?? -1;

      const [generatorMetadata, steps] = await Promise.all([
        paginate('GetCascadeTrajectoryGeneratorMetadata', 'generatorMetadata',
          'generatorMetadataOffset', totalGm, prev?.generatorMetadata, 1, 25, {}, -1, compactLsGeneratorMetadataItem),
        paginate('GetCascadeTrajectorySteps', 'steps', 'stepOffset', totalSteps, prev?.steps, 6, 30, { trajectoryVerbosity: 2 }, earliestActiveIdx, compactLsStepItem)
      ]);
      for (let i = 0; i < tailGms.length; i++) {
        const idx = Number(tailGmIndices[i]);
        if (Number.isInteger(idx) && idx >= 0 && idx < totalGm && !generatorMetadata[idx]) generatorMetadata[idx] = tailGms[i];
      }
      for (let i = 0; i < tailSteps.length; i++) {
        const idx = Number(tailIndices[i]);
        if (Number.isInteger(idx) && idx >= 0 && idx < totalSteps && !steps[idx]) steps[idx] = tailSteps[i];
      }
      if (!hostContext && !generatorMetadata.some(Boolean) && !steps.some(Boolean)) return null;
      const sig = createHash('sha256').update(JSON.stringify([probeSig, generatorMetadata, steps])).digest('hex');
      const value = { cid, sig, runStatus, fullyIdle, totalSteps, totalGm, hostContext, generatorMetadata, steps, active };
      if (hostMetricsPending.get(cid) === task) {
        setHostMetricsEntry(hostMetricsCache, cid, { value, probeSig, complete, at: nowFn() });
        hostMetricsFailedAt.delete(cid);
      }
      return value;
    })().catch(() => cached?.value ?? null).then((value) => {
      if (hostMetricsPending.get(cid) === task) {
        if (!value) setHostMetricsEntry(hostMetricsFailedAt, cid, nowFn());
        else if (cached && value === cached.value) setHostMetricsEntry(hostMetricsCache, cid, { ...cached, at: nowFn() });
      }
      return value;
    }).finally(() => {
      if (hostMetricsPending.get(cid) === task) hostMetricsPending.delete(cid);
    });
    setHostMetricsEntry(hostMetricsPending, cid, task);
    return task;
  }

  async function fetchHostConversationPromptContext(conversationId, { force = false, cacheHint = '' } = {}) {
    const cid = normalizeConversationId(conversationId);
    if (!cid) return null;
    const hint = String(cacheHint || '').trim();
    const now = nowFn();
    const cached = hostPromptCtxCache.get(cid);
    if (cached) setHostMetricsEntry(hostPromptCtxCache, cid, cached);
    if (!force && cached && (!hint || cached.hint === hint) && now - cached.at < 1500) return cached.value;
    const pendingEntry = hostPromptCtxPending.get(cid);
    if (!force && pendingEntry && (!hint || pendingEntry.hint === hint)) return pendingEntry.promise;
    if (!force && !cached && !hint && hostPromptCtxFailedAt.has(cid) && now - hostPromptCtxFailedAt.get(cid) < 3000) return null;

    const extractLsUserText = (ui) => {
      if (!ui || typeof ui !== 'object') return '';
      if (typeof ui.userResponse === 'string' && ui.userResponse.trim()) return ui.userResponse.trim();
      if (!Array.isArray(ui.items)) return '';
      const parts = [];
      for (const it of ui.items) {
        if (!it || typeof it !== 'object') continue;
        if (typeof it.text === 'string') {
          parts.push(it.text);
        } else if (it.item?.slashCommand?.info?.name) {
          const isSkill = String(it.item.slashCommand.info.type || '').includes('SKILL');
          parts.push(`${isSkill ? '@' : '/'}${it.item.slashCommand.info.name}`);
        }
      }
      return parts.join('').trim();
    };

    const slimPromptStep = (step, idx) => {
      if (!step || typeof step !== 'object') return null;
      const out = { idx, type: step.type ?? 0, status: step.status ?? 0 };
      if (step.userInput) {
        const ut = extractLsUserText(step.userInput);
        if (ut) out.userText = ut;
      }
      if (step.plannerResponse) {
        const at = String(step.plannerResponse.modifiedResponse || step.plannerResponse.response || '').trim();
        if (at) out.assistantText = at;
      }
      if (step.checkpoint) {
        out.intentOnly = Boolean(step.checkpoint.intentOnly);
        const sum = String(
          step.checkpoint.sessionSummary || step.checkpoint.modelSummary || step.checkpoint.summary || ''
        ).trim();
        if (sum) out.checkpointSummary = sum;
        const firstCap = Array.isArray(step.checkpoint.capturedUserRequests)
          ? step.checkpoint.capturedUserRequests.find((r) => typeof r?.text === 'string' && r.text.trim())?.text
          : '';
        if (firstCap) out.firstCapturedUser = firstCap.trim().slice(0, 600);
      }
      return out;
    };

    const hasRicherPromptFields = (nextStep, prevStep) => {
      if (!prevStep) return true;
      if (nextStep.userText && !prevStep.userText) return true;
      if (nextStep.assistantText && (!prevStep.assistantText || nextStep.assistantText.length > prevStep.assistantText.length)) {
        return true;
      }
      if (nextStep.checkpointSummary && !prevStep.checkpointSummary) return true;
      if (nextStep.status && !prevStep.status) return true;
      return false;
    };

    const entry = { hint, promise: null };
    const task = (async () => {
      let server = await discover(false);
      if (!server) return null;
      const isRemote = cid.startsWith('rc~');
      const initialDisableRehydration = !(force && isRemote);
      const probe = (disableRehydration = true) =>
        streamFrameFn(
          server,
          'StreamAgentStateUpdates',
          {
            conversationId: cid,
            initialStepsPageBounds: { startIndex: -20 },
            trajectoryVerbosity: 1,
            disableRehydration
          },
          { timeoutMs: 5000, waitForContextMs: isRemote ? 350 : 0 }
        );
      let frame;
      try {
        frame = await probe(initialDisableRehydration);
      } catch (err) {
        if (!invalidateIfEndpointLost(server, err)) throw err;
        server = await discover(true);
        if (!server) return null;
        frame = await probe(initialDisableRehydration);
      }

      const readSummary = (rawFrame) => {
        const upd = rawFrame?.update ?? rawFrame;
        const sUpd = upd?.mainTrajectoryUpdate?.stepsUpdate;
        const pCtx = parseHostContextUsage(rawFrame);
        const sLen = safeTokenCount(sUpd?.totalLength);
        const sCountFromCtx = pCtx?.lastStepIndex != null ? pCtx.lastStepIndex + 1 : null;
        const rawTailSteps = Array.isArray(sUpd?.steps) ? sUpd.steps : [];
        const rawTailIndices = Array.isArray(sUpd?.indices) ? sUpd.indices : null;
        let maxTailIdx = -1;
        if (rawTailIndices) {
          for (let i = 0; i < rawTailIndices.length; i++) {
            const idx = Number(rawTailIndices[i]);
            if (Number.isInteger(idx) && idx > maxTailIdx) maxTailIdx = idx;
          }
        }
        const total = Math.max(sLen ?? 0, sCountFromCtx ?? 0, maxTailIdx >= 0 ? maxTailIdx + 1 : 0);
        const tailIndices = rawTailIndices
          ? rawTailIndices
          : rawTailSteps.map((_, i) => Math.max(0, total - rawTailSteps.length) + i);
        const hasAny = Boolean(pCtx || total > 0 || rawTailSteps.length > 0);
        return { upd, total, hasAny, rawTailSteps, tailIndices };
      };

      let summary = readSummary(frame);
      const staleSameTotalOnNewTurn = Boolean(
        isRemote &&
          hint &&
          cached?.value &&
          cached.hint !== hint &&
          summary.total > 0 &&
          summary.total <= Number(cached.value.totalSteps || 0)
      );
      if ((!summary.hasAny || staleSameTotalOnNewTurn) && initialDisableRehydration && (force || isRemote)) {
        const rehydrated = await probe(false).catch(() => null);
        if (rehydrated) {
          const nextSum = readSummary(rehydrated);
          if (nextSum.hasAny && (!summary.hasAny || nextSum.total >= summary.total)) {
            frame = rehydrated;
            summary = nextSum;
          }
        }
      }

      const streamTotalSteps = summary.total;
      const runStatus = summary.upd?.status || '';
      const fullyIdle = summary.upd?.fullyIdle === true;
      if (streamTotalSteps <= 0) return null;

      const TAIL_WINDOW = 160;
      const MAX_PAGES = 10;
      const MAX_BATCH_STEPS = 2000;
      const initialStartOffset = Math.max(0, streamTotalSteps - TAIL_WINDOW);
      const stepByIdx = new Map();
      let effectiveTotalSteps = streamTotalSteps;
      let offset = initialStartOffset;
      let reachedEnd = false;

      for (let page = 0; page < MAX_PAGES; page++) {
        try {
          const res = await rpcFn(server, 'GetCascadeTrajectorySteps', { cascadeId: cid, stepOffset: offset }, { timeoutMs: 6000 });
          const batch = res?.steps;
          if (!Array.isArray(batch) || batch.length === 0) {
            if (offset >= effectiveTotalSteps) reachedEnd = true;
            break;
          }
          const batchLen = Math.min(batch.length, MAX_BATCH_STEPS);
          for (let i = 0; i < batchLen; i++) {
            const stepIdx = offset + i;
            const slim = slimPromptStep(batch[i], stepIdx);
            if (slim) stepByIdx.set(stepIdx, slim);
          }
          offset += batchLen;
          if (offset > effectiveTotalSteps) {
            effectiveTotalSteps = offset;
            if (batchLen < 20) {
              reachedEnd = true;
              break;
            }
          } else if (offset >= effectiveTotalSteps) {
            // On remote sessions, streamTotalSteps can lag while a full page lands exactly on it; probe once more only for large pages
            if (!isRemote || batchLen < 20 || page >= MAX_PAGES - 1) {
              reachedEnd = true;
              break;
            }
          }
        } catch (err) {
          invalidateIfEndpointLost(server, err);
          break;
        }
      }

      if (stepByIdx.size === 0 || (!reachedEnd && offset < effectiveTotalSteps)) {
        try {
          const fullRes = await rpcFn(server, 'GetCascadeTrajectory', { cascadeId: cid }, { timeoutMs: 8000 });
          const allSteps = fullRes?.trajectory?.steps;
          if (Array.isArray(allSteps) && allSteps.length > 0) {
            if (allSteps.length > effectiveTotalSteps) effectiveTotalSteps = allSteps.length;
            const sliceStart = Math.max(0, allSteps.length - TAIL_WINDOW);
            for (let i = sliceStart; i < allSteps.length; i++) {
              const slim = slimPromptStep(allSteps[i], i);
              if (slim && hasRicherPromptFields(slim, stepByIdx.get(i))) {
                stepByIdx.set(i, slim);
              }
            }
          }
        } catch (err) {
          invalidateIfEndpointLost(server, err);
        }
      }

      // Overlay fresh tail steps delivered by StreamAgentStateUpdates (guards against stale/incomplete GetCascadeTrajectorySteps)
      for (let i = 0; i < summary.rawTailSteps.length; i++) {
        const idx = Number(summary.tailIndices[i]);
        if (!Number.isInteger(idx) || idx < 0) continue;
        if (idx + 1 > effectiveTotalSteps) effectiveTotalSteps = idx + 1;
        const slim = slimPromptStep(summary.rawTailSteps[i], idx);
        if (slim && hasRicherPromptFields(slim, stepByIdx.get(idx))) {
          stepByIdx.set(idx, slim);
        }
      }

      if (stepByIdx.size === 0) return null;

      const sortedIndices = [...stepByIdx.keys()].sort((a, b) => a - b);
      const trimmedIndices = sortedIndices.length > TAIL_WINDOW ? sortedIndices.slice(-TAIL_WINDOW) : sortedIndices;
      const slimSteps = trimmedIndices.map((idx) => stepByIdx.get(idx));
      const startOffset = trimmedIndices[0];
      const totalSteps = effectiveTotalSteps;

      let firstUserText = '';
      const hasCheckpointInTail = slimSteps.some((s) => Boolean(s.checkpointSummary && !s.intentOnly));
      if (startOffset > 0 && !hasCheckpointInTail) {
        const cap = slimSteps.find((s) => s.firstCapturedUser)?.firstCapturedUser || '';
        if (cap) {
          firstUserText = cap;
        } else {
          try {
            const headRes = await rpcFn(server, 'GetCascadeTrajectorySteps', { cascadeId: cid, stepOffset: 0 }, { timeoutMs: 4000 });
            const headBatch = Array.isArray(headRes?.steps) ? headRes.steps.slice(0, 12) : [];
            for (const hs of headBatch) {
              const ut = hs?.userInput ? extractLsUserText(hs.userInput) : '';
              if (ut) {
                firstUserText = ut.slice(0, 600);
                break;
              }
            }
          } catch {}
        }
      }

      const value = { cid, runStatus, fullyIdle, totalSteps, startOffset, firstUserText, steps: slimSteps };
      if (hostPromptCtxPending.get(cid) === entry) {
        setHostMetricsEntry(hostPromptCtxCache, cid, { value, hint, at: nowFn() });
        hostPromptCtxFailedAt.delete(cid);
      }
      return value;
    })()
      .catch(() => null)
      .then((val) => {
        if (hostPromptCtxPending.get(cid) === entry && !val) {
          setHostMetricsEntry(hostPromptCtxFailedAt, cid, nowFn());
        }
        return val;
      })
      .finally(() => {
        if (hostPromptCtxPending.get(cid) === entry) hostPromptCtxPending.delete(cid);
      });

    entry.promise = task;
    setHostMetricsEntry(hostPromptCtxPending, cid, entry);
    return task;
  }

  async function callConversationService(method, body, { force = false, timeoutMs } = {}) {
    if (typeof method !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(method)) {
      throw new Error('Invalid ConversationService method');
    }
    const server = await discover(force);
    if (!server) throw new Error('Local language server unavailable');
    try {
      return await rpcFn(server, method, body, { timeoutMs, servicePrefix: CONV_SERVICE_PREFIX });
    } catch (err) {
      invalidateIfEndpointLost(server, err);
      throw err;
    }
  }

  async function listConversations({ force = false, maxPages = 4, includeArchived = false } = {}) {
    const now = nowFn();
    if (!force && cachedConversations && !includeArchived && now - conversationsFetchedAt < CONVERSATIONS_TTL_MS) {
      return {
        ok: true,
        lsAvailable: true,
        conversations: cachedConversations,
        fetchedAtMs: conversationsFetchedAt
      };
    }
    const boundedPages = Math.max(1, Math.min(8, Number(maxPages) || 4));
    if (conversationsPending && !includeArchived) {
      if (conversationsPending.pages >= boundedPages) return conversationsPending.task;
      // 另一窗口正在轻刷时，手动全量请求仍需在它结束后执行。
      await conversationsPending.task;
      return listConversations({ force: true, maxPages: boundedPages });
    }

    const fetchAll = async (server) => {
      const seen = new Set();
      const all = [];
      let pageToken = '';
      for (let page = 0; page < boundedPages; page++) {
        const body = { pageSize: 100, includeArchived: Boolean(includeArchived) };
        if (pageToken) body.pageToken = pageToken;
        const res = await rpcFn(server, 'ListConversations', body, {
          timeoutMs: 4500,
          servicePrefix: CONV_SERVICE_PREFIX
        });
        const parsed = parseConversationListResponse(res);
        for (const c of parsed.conversations) {
          if (seen.has(c.id)) continue;
          seen.add(c.id);
          all.push(c);
        }
        if (!parsed.nextPageToken) break;
        pageToken = parsed.nextPageToken;
      }
      // 首页按最新顺序覆盖同 ID 条目，旧页只在全量对账时淘汰。
      if (!includeArchived && boundedPages === 1 && cachedConversations?.length) {
        return all.concat(cachedConversations.filter(c => !seen.has(c.id)));
      }
      return all;
    };

    const task = (async () => {
      const server = await discover(force);
      if (!server) {
        return {
          ok: Boolean(cachedConversations),
          lsAvailable: false,
          conversations: cachedConversations || [],
          fetchedAtMs: conversationsFetchedAt
        };
      }
      try {
        const list = await fetchAll(server);
        const ts = nowFn();
        if (!includeArchived) {
          cachedConversations = list;
          conversationsFetchedAt = ts;
        }
        return { ok: true, lsAvailable: true, conversations: list, fetchedAtMs: ts };
      } catch (err) {
        if (invalidateIfEndpointLost(server, err) && !force) {
          const retryServer = await discover(true);
          if (retryServer) {
            try {
              const list = await fetchAll(retryServer);
              const ts = nowFn();
              if (!includeArchived) {
                cachedConversations = list;
                conversationsFetchedAt = ts;
              }
              return { ok: true, lsAvailable: true, conversations: list, fetchedAtMs: ts };
            } catch {}
          }
        }
        return {
          ok: Boolean(cachedConversations),
          lsAvailable: false,
          conversations: cachedConversations || [],
          fetchedAtMs: conversationsFetchedAt,
          error: err?.message || '读取本地会话列表失败'
        };
      }
    })().finally(() => {
      if (conversationsPending?.task === task) conversationsPending = null;
    });

    if (!includeArchived) conversationsPending = { task, pages: boundedPages };
    return task;
  }

  function stop() {
    cachedEmail = null;
    emailExpiresAt = 0;
    hostContextCache.clear();
    hostContextFailedAt.clear();
    hostContextPending.clear();
    hostMetricsCache.clear();
    hostMetricsFailedAt.clear();
    hostMetricsPending.clear();
    hostPromptCtxCache.clear();
    hostPromptCtxFailedAt.clear();
    hostPromptCtxPending.clear();
    cachedConversations = null;
    conversationsFetchedAt = 0;
    conversationsPending = null;
    cachedServer = null;
  }

  return {
    discover,
    getUserEmail,
    refreshQuota,
    getCachedQuota,
    fetchHostContextComposition,
    fetchHostConversationMetrics,
    fetchHostConversationPromptContext,
    getCachedHostContext,
    callConversationService,
    listConversations,
    stop
  };
}
