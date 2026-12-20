/**
 * core/installer/env.mjs — Antigravity Environment Detection, Host Process Probe, argv.json Patcher & Live CDP Probe
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
  isAllowedOrigin,
  isLoopbackWsUrl,
  fetchTargetsFromPort,
  extractJsoncNumberProperty
} from '../shared.mjs';
import { readHostVersionAndProcesses, findWindowsAntigravityExecutables } from './cdp-launch.mjs';

export function resolveCdpStatus({ runningProcesses = [], channels = {}, portFileExists = false }) {
  if (runningProcesses.length > 0) {
    const anyReadyRunning = runningProcesses.some(
      (p) => p.hasCdpFlag || Boolean(channels[p.channel]?.portFileExists)
    );
    return anyReadyRunning ? 'ready' : 'missing_opt_in_flag';
  }
  if (portFileExists) {
    return 'stale_port_file';
  }
  return 'app_not_running';
}

export async function detectEnvironment(channel = 'auto') {
  const nodeVer = process.versions.node;
  const [major, minor] = nodeVer.split('.').map((n) => parseInt(n, 10));
  const nodeMinOk = major > 22 || (major === 22 && minor >= 13);
  const nodeBasicOk = nodeMinOk;

  let sqliteAvailable = false;
  try {
    const mod = await import('node:sqlite').catch(() => null);
    sqliteAvailable = !!(mod && typeof mod.DatabaseSync === 'function');
  } catch {
    sqliteAvailable = false;
  }

  const home = os.homedir();
  const checkSingleChannel = (ch) => {
    const isInsiders = ch === 'insiders';
    const appDirName = isInsiders ? 'Antigravity - Insiders' : 'Antigravity';
    const dotDir = path.join(home, isInsiders ? '.antigravity-insiders' : '.antigravity');
    let portFile;
    let appPath;
    if (process.platform === 'darwin') {
      portFile = path.join(home, 'Library/Application Support', appDirName, 'DevToolsActivePort');
      const system = path.join('/Applications', appDirName + '.app');
      appPath = fs.existsSync(system) ? system : path.join(home, 'Applications', appDirName + '.app');
    } else if (process.platform === 'win32') {
      const appData = process.env.APPDATA || path.join(home, 'AppData/Roaming');
      portFile = path.join(appData, appDirName, 'DevToolsActivePort');
      appPath = findWindowsAntigravityExecutables({ channel: ch, home })[0] || '';
    } else {
      const xdg = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
      portFile = path.join(xdg, appDirName, 'DevToolsActivePort');
      appPath = '';
    }
    const portFileExists = fs.existsSync(portFile);
    const appExists = appPath
      ? fs.existsSync(appPath)
      : process.platform !== 'win32' && (portFileExists || fs.existsSync(path.dirname(portFile)) || fs.existsSync(dotDir));
    return {
      channel: ch,
      appExists,
      portFile,
      portFileExists
    };
  };

  const primaryChannel = channel === 'insiders' ? 'insiders' : 'stable';
  const stableInfo = checkSingleChannel('stable');
  const insidersInfo = checkSingleChannel('insiders');
  const chInfo = primaryChannel === 'insiders' ? insidersInfo : stableInfo;
  const channelsMap = {
    stable: stableInfo,
    insiders: insidersInfo
  };

  const hostRuntime = readHostVersionAndProcesses(channel);
  const portFileExists =
    channel === 'stable'
      ? stableInfo.portFileExists
      : channel === 'insiders'
      ? insidersInfo.portFileExists
      : hostRuntime.runningProcesses.length > 0
      ? hostRuntime.runningProcesses.some((p) => channelsMap[p.channel]?.portFileExists)
      : stableInfo.portFileExists || insidersInfo.portFileExists;

  const cdpStatus = resolveCdpStatus({
    runningProcesses: hostRuntime.runningProcesses,
    channels: channelsMap,
    portFileExists
  });

  const activeRunningChannel = hostRuntime.runningProcesses[0]?.channel || primaryChannel;
  const preferredPortFile =
    channelsMap[activeRunningChannel]?.portFile ||
    (chInfo.portFileExists ? chInfo.portFile : insidersInfo.portFileExists ? insidersInfo.portFile : chInfo.portFile);

  return {
    nodeVer,
    major,
    minor,
    nodeMinOk,
    nodeBasicOk,
    sqliteAvailable,
    tier:
      nodeMinOk && sqliteAvailable
        ? 'FULL (>= 22.13.0, Codex Theme + i18n + Session Status & Telemetry)'
        : nodeMinOk
        ? 'STANDARD (>= 22.13.0, Codex Theme + i18n; node:sqlite unavailable)'
        : 'UNSUPPORTED (< 22.13.0, requires Node >= 22.13.0)',
    channel,
    appExists:
      chInfo.appExists ||
      insidersInfo.appExists ||
      Boolean(hostRuntime.detectedExe) ||
      hostRuntime.runningProcesses.length > 0,
    appVersion: hostRuntime.appVersion,
    cdpStatus,
    launcherInstalled: hostRuntime.launcherInstalled,
    runningProcesses: hostRuntime.runningProcesses,
    portFile: preferredPortFile,
    portFileExists,
    channels: channelsMap
  };
}

function readExplicitArgvPort(dotDir) {
  try {
    const argvPath = path.join(dotDir, 'argv.json');
    if (!fs.existsSync(argvPath)) return 0;
    const port = extractJsoncNumberProperty(fs.readFileSync(argvPath, 'utf8'), 'remote-debugging-port');
    return port && port > 0 ? port : 0;
  } catch {
    return 0;
  }
}

export async function inspectLiveWindow(portFileOrEnv, fallbackPort = 0) {
  const home = os.homedir();
  const candidateFiles = [];
  const candidatePorts = [];

  if (portFileOrEnv && typeof portFileOrEnv === 'object' && portFileOrEnv.channels) {
    if (portFileOrEnv.portFile) candidateFiles.push(portFileOrEnv.portFile);
    if (portFileOrEnv.channels.stable?.portFile) candidateFiles.push(portFileOrEnv.channels.stable.portFile);
    if (portFileOrEnv.channels.insiders?.portFile) candidateFiles.push(portFileOrEnv.channels.insiders.portFile);
    const stableArgvPort = readExplicitArgvPort(path.join(home, '.antigravity'));
    const insidersArgvPort = readExplicitArgvPort(path.join(home, '.antigravity-insiders'));
    if (stableArgvPort > 0) candidatePorts.push(stableArgvPort);
    if (insidersArgvPort > 0) candidatePorts.push(insidersArgvPort);
  } else if (typeof portFileOrEnv === 'string' && portFileOrEnv) {
    candidateFiles.push(portFileOrEnv);
    if (fallbackPort > 0) candidatePorts.push(fallbackPort);
  } else if (fallbackPort > 0) {
    candidatePorts.push(fallbackPort);
  }

  let port = null;
  let targets = [];
  const triedPorts = new Set();

  for (const pf of candidateFiles) {
    if (pf && fs.existsSync(pf)) {
      const raw = fs.readFileSync(pf, 'utf8').trim();
      const parsed = parseInt(raw.split(/\r?\n/)[0], 10);
      if (parsed > 0 && !triedPorts.has(parsed)) {
        triedPorts.add(parsed);
        const res = await fetchTargetsFromPort(parsed);
        if (res.length > 0) {
          port = parsed;
          targets = res;
          break;
        }
      }
    }
  }
  if (targets.length === 0) {
    for (const fb of candidatePorts) {
      if (fb > 0 && !triedPorts.has(fb)) {
        triedPorts.add(fb);
        const fbTargets = await fetchTargetsFromPort(fb);
        if (fbTargets.length > 0) {
          port = fb;
          targets = fbTargets;
          break;
        }
      }
    }
  }
  if (!port || targets.length === 0) {
    return {
      reachable: false,
      reason: 'No active CDP port responded (Antigravity 2.33.0+ requires --remote-debugging-port=0 opt-in launch)'
    };
  }

  const pages = targets.filter(
    (t) =>
      t.type === 'page' &&
      isLoopbackWsUrl(t.webSocketDebuggerUrl) &&
      !String(t.url || '').startsWith('devtools://') &&
      isAllowedOrigin(t.url) &&
      !String(t.title || '').includes('Launchpad')
  );

  if (pages.length === 0) {
    return { reachable: true, port, pages: 0, reason: 'No active workbench page target' };
  }

  const evaluatePageState = (candidate) =>
    new Promise((resolve) => {
      const ws = new WebSocket(candidate.webSocketDebuggerUrl);
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {}
        resolve(null);
      }, 2000);
      ws.addEventListener('open', () => {
        ws.send(
          JSON.stringify({
            id: 1,
            method: 'Runtime.evaluate',
            params: {
              expression: `(() => ({
                __isHost: !!(
                  (window.location && window.location.protocol === 'vscode-file:') ||
                  (window.__APP_CONFIG__ && window.__APP_CONFIG__.productName === 'antigravity') ||
                  (window.electronNative && (
                    typeof window.electronNative.setTitleBarOverlay === 'function' ||
                    typeof window.electronNative.getZoomLevel === 'function'
                  )) ||
                  (typeof document !== 'undefined' && document.querySelector &&
                    document.querySelector('link[href*="/jetbox.css"], body[data-agy-theme], body[data-newux-theme], [id="antigravity.agentSidePanelInputBox"]'))
                ),
                version: window.__ag_patch_version || null,
                bodyReady: window.__ag_body_ready === true,
                hasStyle: !!document.getElementById('ag-codex-theme'),
                hasUserStyle: !!document.getElementById('ag-user-custom-style'),
                preset: document.documentElement ? document.documentElement.getAttribute('data-ag-preset') : null,
                themeMode: document.documentElement ? document.documentElement.getAttribute('data-ag-theme-mode') : null,
                pageType: document.documentElement ? document.documentElement.getAttribute('data-ag-page-type') : null,
                dictCount: window.__ag_i18n_dict ? Object.keys(window.__ag_i18n_dict).length : 0,
                protoSafe: window.__ag_i18n_dict ? Object.getPrototypeOf(window.__ag_i18n_dict) === null : false,
                modules: window.__AG_CODEX_CTX__ ? window.__AG_CODEX_CTX__.modules : null,
                pillMounted: !!document.getElementById('ag-live-metrics-pill'),
                pillText: document.getElementById('ag-live-metrics-pill')?.textContent || null
              }))()`,
              returnByValue: true
            }
          })
        );
      });
      ws.addEventListener('message', (ev) => {
        try {
          const msg = JSON.parse(String(ev.data));
          if (msg.id === 1) {
            clearTimeout(timer);
            ws.close();
            resolve(msg.result?.result?.value || null);
          }
        } catch {}
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        resolve(null);
      });
    });

  let selected = null;
  let firstHostCandidate = null;
  let firstNullCandidate = null;

  for (const candidate of pages) {
    const rawState = await evaluatePageState(candidate);
    if (rawState === null) {
      if (!firstNullCandidate) firstNullCandidate = { page: candidate, state: null };
      continue;
    }
    const isHost = rawState.__isHost === true;
    const cleanState = { ...rawState };
    delete cleanState.__isHost;
    if (isHost) {
      if (cleanState.hasStyle === true) {
        selected = { page: candidate, state: cleanState };
        break;
      }
      if (!firstHostCandidate) firstHostCandidate = { page: candidate, state: cleanState };
    }
  }

  if (!selected) selected = firstHostCandidate || firstNullCandidate;
  if (!selected) {
    return { reachable: true, port, pages: 0, reason: 'No active workbench page target' };
  }

  return {
    reachable: true,
    port,
    targetId: selected.page.id,
    title: selected.page.title,
    state: selected.state
  };
}
