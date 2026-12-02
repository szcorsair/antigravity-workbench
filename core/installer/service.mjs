/**
 * core/installer/service.mjs — Cross-Platform Daemon Service Manager & Clean Migration Helper
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import {
  findRunningDaemonPids,
  getDaemonPidCandidateDirs,
  inspectDaemonPidStatus,
  isConfirmedDaemonPid,
  isPidAlive,
  resolveStableNodeExecPath,
  sleepSync,
  terminateDaemonPids
} from '../shared.mjs';

export function resolveDaemonLogPaths(targetDir) {
  const baseDir =
    targetDir || path.join(os.homedir(), '.gemini', 'antigravity', 'workbench-theme');
  const logsDir = path.join(baseDir, 'logs');
  return {
    logsDir,
    outLog: path.join(logsDir, 'daemon.log'),
    errLog: path.join(logsDir, 'daemon.err')
  };
}

export const SERVICE_IDS = Object.freeze({
  installDirName: 'workbench-theme',
  wrapperFileName: 'antigravity-workbench-daemon.mjs',
  pidPrefix: 'ag-workbench-daemon-',
  macLabel: 'com.antigravity.workbench-theme',
  linuxUnit: 'antigravity-workbench-theme.service',
  winTaskName: 'AntigravityWorkbenchThemeDaemon',
  winVbsName: 'AntigravityWorkbenchThemeDaemon.vbs'
});

const ACTIVE_PID_PREFIXES = ['ag-workbench-daemon-', 'ag-codex-daemon-', 'ag-theme-daemon-'];
const ACTIVE_EXTRA_PATTERNS = [
  'antigravity-workbench-daemon.mjs',
  'workbench-theme',
  'antigravity-codex-daemon.mjs',
  'antigravity-font-daemon.mjs',
  'theme-patch'
];

function escapeXml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&apos;';
    }
  });
}

export function buildWindowsTaskXml({
  command = 'wscript.exe',
  argumentsStr = '',
  workingDirectory = '',
  description = 'Antigravity Workbench Theme, Localization & Telemetry Daemon'
} = {}) {
  const workDirXml = workingDirectory
    ? `\r\n      <WorkingDirectory>${escapeXml(workingDirectory)}</WorkingDirectory>`
    : '';
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <RegistrationInfo>',
    `    <Description>${escapeXml(description)}</Description>`,
    '  </RegistrationInfo>',
    '  <Triggers>',
    '    <LogonTrigger>',
    '      <Enabled>true</Enabled>',
    '    </LogonTrigger>',
    '  </Triggers>',
    '  <Principals>',
    '    <Principal id="Author">',
    '      <LogonType>InteractiveToken</LogonType>',
    '      <RunLevel>LeastPrivilege</RunLevel>',
    '    </Principal>',
    '  </Principals>',
    '  <Settings>',
    '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
    '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
    '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
    '    <AllowHardTerminate>true</AllowHardTerminate>',
    '    <StartWhenAvailable>true</StartWhenAvailable>',
    '    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>',
    '    <IdleSettings>',
    '      <StopOnIdleEnd>false</StopOnIdleEnd>',
    '      <RestartOnIdle>false</RestartOnIdle>',
    '    </IdleSettings>',
    '    <AllowStartOnDemand>true</AllowStartOnDemand>',
    '    <Enabled>true</Enabled>',
    '    <Hidden>true</Hidden>',
    '    <RunOnlyIfIdle>false</RunOnlyIfIdle>',
    '    <WakeToRun>false</WakeToRun>',
    '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>',
    '    <Priority>7</Priority>',
    '    <RestartOnFailure>',
    '      <Interval>PT1M</Interval>',
    '      <Count>999</Count>',
    '    </RestartOnFailure>',
    '  </Settings>',
    '  <Actions Context="Author">',
    '    <Exec>',
    `      <Command>${escapeXml(command)}</Command>`,
    `      <Arguments>${escapeXml(argumentsStr)}</Arguments>${workDirXml}`,
    '    </Exec>',
    '  </Actions>',
    '</Task>',
    ''
  ].join('\r\n');
}

function bootoutMacLabel(uid, label) {
  const safeUid = Number.isInteger(uid) && uid >= 0 ? String(uid) : '501';
  spawnSync('launchctl', ['bootout', `gui/${safeUid}/${label}`], { stdio: 'ignore', timeout: 3000 });
  for (let i = 0; i < 12; i += 1) {
    const probe = spawnSync('launchctl', ['print', `gui/${safeUid}/${label}`], {
      stdio: 'ignore',
      timeout: 1500
    });
    if (probe.status !== 0) break;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
  }
}

export function stopActiveSystemService({ platform = process.platform } = {}) {
  if (platform === 'darwin') {
    const uid = process.getuid ? process.getuid() : 501;
    bootoutMacLabel(uid, SERVICE_IDS.macLabel);
  } else if (platform === 'linux') {
    spawnSync('systemctl', ['--user', 'stop', SERVICE_IDS.linuxUnit], { stdio: 'ignore', timeout: 4000 });
  } else if (platform === 'win32') {
    try {
      spawnSync('schtasks', ['/End', '/TN', SERVICE_IDS.winTaskName], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 4000
      });
    } catch {}
  }
}

export function stopRunningDaemonProcesses({
  platform = process.platform,
  pidDirs = getDaemonPidCandidateDirs({ platform }),
  excludePids = [process.pid],
  findRunningDaemonPidsImpl = findRunningDaemonPids,
  inspectDaemonPidStatusImpl = inspectDaemonPidStatus,
  terminateDaemonPidsImpl = terminateDaemonPids,
  isPidAliveImpl = isPidAlive
} = {}) {
  const excludeSet = new Set(
    (Array.isArray(excludePids) ? excludePids : []).map((p) => Number(p)).filter((p) => Number.isInteger(p) && p > 0)
  );
  const pidEntries = [];
  for (const dir of Array.isArray(pidDirs) ? pidDirs : []) {
    try {
      if (!dir || !fs.existsSync(dir)) continue;
      for (const f of fs.readdirSync(dir)) {
        if (ACTIVE_PID_PREFIXES.some((prefix) => f.startsWith(prefix)) && f.endsWith('.pid')) {
          const pidPath = path.join(dir, f);
          const lst = fs.lstatSync(pidPath, { throwIfNoEntry: false });
          if (!lst || lst.isSymbolicLink() || !lst.isFile()) continue;
          let pid = NaN;
          try {
            pid = parseInt(fs.readFileSync(pidPath, 'utf8').trim(), 10);
          } catch {}
          pidEntries.push({ pidPath, pid });
        }
      }
    } catch {}
  }

  const targetPids = new Set();
  try {
    for (const pid of findRunningDaemonPidsImpl({
      platform,
      excludePids: [...excludeSet],
      extraPatterns: ACTIVE_EXTRA_PATTERNS
    })) {
      if (Number.isInteger(pid) && pid > 0 && !excludeSet.has(pid)) {
        targetPids.add(pid);
      }
    }
  } catch {}

  const pidStatusByPid = new Map();
  for (const entry of pidEntries) {
    const pid = entry.pid;
    if (!Number.isInteger(pid) || pid <= 0 || excludeSet.has(pid)) continue;
    if (targetPids.has(pid)) {
      pidStatusByPid.set(pid, 'daemon');
      continue;
    }
    if (pidStatusByPid.has(pid)) continue;
    let status = 'unknown';
    try {
      status = inspectDaemonPidStatusImpl(pid, ACTIVE_EXTRA_PATTERNS, {
        platform,
        excludePids: [...excludeSet],
        isAliveImpl: isPidAliveImpl
      });
    } catch {
      status = 'unknown';
    }
    pidStatusByPid.set(pid, status);
    if (status === 'daemon') {
      targetPids.add(pid);
    }
  }

  const termRes = terminateDaemonPidsImpl([...targetPids], {
    platform,
    excludePids: [...excludeSet],
    isAliveImpl: isPidAliveImpl
  });
  const stillAliveSet = new Set(termRes?.stillAlive || []);

  for (const { pidPath, pid } of pidEntries) {
    if (excludeSet.has(pid)) continue;
    const isCorrupt = !Number.isInteger(pid) || pid <= 0;
    const status = pidStatusByPid.get(pid);
    const confirmedGoneOrNonDaemon =
      isCorrupt ||
      status === 'dead' ||
      status === 'other' ||
      (!stillAliveSet.has(pid) && !isPidAliveImpl(pid));
    if (confirmedGoneOrNonDaemon) {
      try {
        fs.unlinkSync(pidPath);
      } catch {}
    }
  }

  return Array.isArray(termRes?.stopped) ? termRes.stopped : [];
}

export function registerSystemService(targetDir, wrapperDaemon) {
  const home = os.homedir();
  const nodeExecPath = resolveStableNodeExecPath();
  stopActiveSystemService();
  stopRunningDaemonProcesses();

  if (process.platform === 'darwin') {
    const launchAgentsDir = path.join(home, 'Library', 'LaunchAgents');
    fs.mkdirSync(launchAgentsDir, { recursive: true });
    const { logsDir, outLog, errLog } = resolveDaemonLogPaths(targetDir);
    fs.mkdirSync(logsDir, { recursive: true, mode: 0o700 });
    const label = SERVICE_IDS.macLabel;
    const activePlist = path.join(launchAgentsDir, `${label}.plist`);

    const plistContent = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${escapeXml(label)}</string>
    <key>ProgramArguments</key>
    <array>
        <string>${escapeXml(nodeExecPath)}</string>
        <string>--disable-warning=ExperimentalWarning</string>
        <string>${escapeXml(wrapperDaemon)}</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <true/>
    <key>AbandonProcessGroup</key>
    <true/>
    <key>ThrottleInterval</key>
    <integer>2</integer>
    <key>StandardOutPath</key>
    <string>${escapeXml(outLog)}</string>
    <key>StandardErrorPath</key>
    <string>${escapeXml(errLog)}</string>
</dict>
</plist>
`;
    fs.writeFileSync(activePlist, plistContent, { encoding: 'utf8', mode: 0o600 });
    try {
      const uid = process.getuid ? process.getuid() : 501;
      bootoutMacLabel(uid, label);
      let bootstrapped = false;
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const bRes = spawnSync('launchctl', ['bootstrap', `gui/${uid}`, activePlist], {
          stdio: 'ignore',
          timeout: 3000
        });
        if (bRes.status === 0) {
          bootstrapped = true;
          break;
        }
        const lRes = spawnSync('launchctl', ['load', '-w', activePlist], {
          stdio: 'ignore',
          timeout: 3000
        });
        if (lRes.status === 0) {
          bootstrapped = true;
          break;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
      }
      if (!bootstrapped) {
        console.warn(`[WARN] LaunchAgent bootstrap failed for ${label}; trying load -w fallback`);
        spawnSync('launchctl', ['load', '-w', activePlist], { stdio: 'ignore', timeout: 3000 });
      }
      spawnSync('launchctl', ['kickstart', '-k', `gui/${uid}/${label}`], {
        stdio: 'ignore',
        timeout: 3000
      });
    } catch {}
    return { platform: 'darwin', serviceFile: activePlist, label, nodeExecPath, outLog, errLog, runningNow: true };
  }

  if (process.platform === 'linux') {
    const systemdDir = path.join(home, '.config', 'systemd', 'user');
    fs.mkdirSync(systemdDir, { recursive: true });
    const serviceFile = path.join(systemdDir, SERVICE_IDS.linuxUnit);
    const escSystemd = (s) => String(s).replace(/(["\\])/g, '\\$1');
    const unitContent = `[Unit]
Description=Antigravity Workbench Theme, Localization & Telemetry Daemon
After=default.target

[Service]
ExecStart="${escSystemd(nodeExecPath)}" --disable-warning=ExperimentalWarning "${escSystemd(wrapperDaemon)}"
Restart=always
RestartSec=3
KillMode=process

[Install]
WantedBy=default.target
`;
    fs.writeFileSync(serviceFile, unitContent, { encoding: 'utf8', mode: 0o600 });
    spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore', timeout: 3000 });
    spawnSync('systemctl', ['--user', 'enable', '--now', SERVICE_IDS.linuxUnit], {
      stdio: 'ignore',
      timeout: 5000
    });
    return { platform: 'linux', serviceFile, nodeExecPath, runningNow: true };
  }

  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const startupDir = path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
    const vbsFile = path.join(startupDir, SERVICE_IDS.winVbsName);
    const localVbsFile = path.join(targetDir, SERVICE_IDS.winVbsName);
    const { logsDir, outLog, errLog } = resolveDaemonLogPaths(targetDir);
    try {
      fs.mkdirSync(logsDir, { recursive: true });
    } catch {}
    const escVbs = (s) => String(s).replace(/"/g, '""');
    const cmd = `""${escVbs(nodeExecPath)}"" --disable-warning=ExperimentalWarning ""${escVbs(wrapperDaemon)}""`;
    const vbsContent = `\uFEFFSet WshShell = CreateObject("WScript.Shell")\r\nWshShell.Run "${cmd}", 0, False\r\n`;
    try {
      fs.writeFileSync(localVbsFile, vbsContent, 'utf16le');
    } catch {}

    let autostartMethod = 'none';
    let scheduledTaskStarted = false;
    try {
      const taskXmlFile = path.join(os.tmpdir(), `${SERVICE_IDS.winTaskName}-${process.pid}.xml`);
      const taskXml = `\uFEFF${buildWindowsTaskXml({
        command: 'wscript.exe',
        argumentsStr: `//B //NoLogo "${localVbsFile}"`,
        workingDirectory: targetDir
      })}`;
      let createRes = { status: 1 };
      try {
        fs.writeFileSync(taskXmlFile, taskXml, 'utf16le');
        createRes = spawnSync(
          'schtasks',
          ['/Create', '/TN', SERVICE_IDS.winTaskName, '/XML', taskXmlFile, '/F'],
          { stdio: 'ignore', windowsHide: true, timeout: 6000 }
        );
      } finally {
        try {
          if (fs.existsSync(taskXmlFile)) fs.unlinkSync(taskXmlFile);
        } catch {}
      }
      if (createRes.status !== 0) {
        createRes = spawnSync(
          'schtasks',
          ['/Create', '/TN', SERVICE_IDS.winTaskName, '/SC', 'ONLOGON', '/TR', `wscript.exe //B //NoLogo "${localVbsFile}"`, '/F'],
          { stdio: 'ignore', windowsHide: true, timeout: 6000 }
        );
      }
      if (createRes.status === 0) {
        autostartMethod = 'schtasks';
        try {
          if (fs.existsSync(vbsFile)) fs.unlinkSync(vbsFile);
        } catch {}
        try {
          spawnSync(
            'reg',
            ['delete', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', SERVICE_IDS.winTaskName, '/f'],
            { stdio: 'ignore', windowsHide: true }
          );
        } catch {}
        const runRes = spawnSync('schtasks', ['/Run', '/TN', SERVICE_IDS.winTaskName], {
          stdio: 'ignore',
          windowsHide: true,
          timeout: 5000
        });
        scheduledTaskStarted = runRes.status === 0;
      }
    } catch {}

    if (autostartMethod === 'none') {
      try {
        const regRes = spawnSync(
          'reg',
          [
            'add',
            'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
            '/v',
            SERVICE_IDS.winTaskName,
            '/t',
            'REG_SZ',
            '/d',
            `wscript.exe //B //NoLogo "${localVbsFile}"`,
            '/f'
          ],
          { stdio: 'ignore', windowsHide: true }
        );
        if (regRes.status === 0) {
          autostartMethod = 'registry-run';
          try {
            if (fs.existsSync(vbsFile)) fs.unlinkSync(vbsFile);
          } catch {}
        }
      } catch {}
    }

    if (autostartMethod === 'none') {
      try {
        fs.mkdirSync(startupDir, { recursive: true });
        fs.writeFileSync(vbsFile, vbsContent, 'utf16le');
        autostartMethod = 'startup-vbs';
      } catch {}
    }

    let spawnedPid = null;
    if (!scheduledTaskStarted) {
      try {
        const child = spawn(nodeExecPath, ['--disable-warning=ExperimentalWarning', wrapperDaemon], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true
        });
        child.unref();
        spawnedPid = child.pid || null;
      } catch {}
    }

    return {
      platform: 'win32',
      autostartMethod,
      serviceFile: autostartMethod === 'startup-vbs' ? vbsFile : localVbsFile,
      localVbsFile,
      scheduledTask: autostartMethod === 'schtasks' ? SERVICE_IDS.winTaskName : null,
      scheduledTaskStarted,
      spawnedPid,
      nodeExecPath,
      outLog,
      errLog,
      runningNow: Boolean(scheduledTaskStarted || spawnedPid)
    };
  }

  return { platform: process.platform, serviceFile: null };
}

export function restartSystemService(targetDir, realDaemon, wrapperDaemon) {
  stopActiveSystemService();
  stopRunningDaemonProcesses();
  if (process.platform === 'darwin') {
    const uid = process.getuid ? process.getuid() : 501;
    const activePlist = path.join(os.homedir(), 'Library', 'LaunchAgents', `${SERVICE_IDS.macLabel}.plist`);
    if (fs.existsSync(activePlist)) {
      for (let attempt = 0; attempt < 6; attempt += 1) {
        const bRes = spawnSync('launchctl', ['bootstrap', `gui/${uid}`, activePlist], {
          stdio: 'ignore',
          timeout: 3000
        });
        if (bRes.status === 0) break;
        const lRes = spawnSync('launchctl', ['load', '-w', activePlist], {
          stdio: 'ignore',
          timeout: 3000
        });
        if (lRes.status === 0) break;
        sleepSync(250);
      }
    }
    spawnSync('launchctl', ['kickstart', '-k', `gui/${uid}/${SERVICE_IDS.macLabel}`], {
      stdio: 'ignore',
      timeout: 3000
    });
  } else if (process.platform === 'linux') {
    spawnSync('systemctl', ['--user', 'restart', SERVICE_IDS.linuxUnit], {
      stdio: 'ignore',
      timeout: 5000
    });
  } else if (process.platform === 'win32') {
    let restartedViaTask = false;
    try {
      const r = spawnSync('schtasks', ['/Run', '/TN', SERVICE_IDS.winTaskName], {
        stdio: 'ignore',
        windowsHide: true
      });
      restartedViaTask = r.status === 0;
    } catch {}
    if (!restartedViaTask) {
      try {
        const child = spawn(
          resolveStableNodeExecPath(),
          ['--disable-warning=ExperimentalWarning', fs.existsSync(wrapperDaemon) ? wrapperDaemon : realDaemon],
          { detached: true, stdio: 'ignore', windowsHide: true }
        );
        child.unref();
      } catch {}
    }
  }
}

function readLogTail(filePath, maxLines = 40, maxBytes = 24576) {
  try {
    const st = fs.statSync(filePath, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.size === 0) return '';
    const readLen = Math.min(st.size, maxBytes);
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(readLen);
      fs.readSync(fd, buf, 0, readLen, st.size - readLen);
      const lines = buf.toString('utf8').split(/\r?\n/);
      if (readLen < st.size && lines.length > 1) lines.shift();
      return lines.slice(-maxLines).join('\n').trim();
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

function findActiveDaemonPid({
  platform = process.platform,
  pidDirs = null,
  isConfirmedDaemonPidImpl = isConfirmedDaemonPid,
  findRunningDaemonPidsImpl = findRunningDaemonPids
} = {}) {
  const dirs = Array.isArray(pidDirs) ? pidDirs : getDaemonPidCandidateDirs({ platform });
  for (const dir of dirs) {
    try {
      if (!dir || !fs.existsSync(dir)) continue;
      for (const f of fs.readdirSync(dir)) {
        if (ACTIVE_PID_PREFIXES.some((prefix) => f.startsWith(prefix)) && f.endsWith('.pid')) {
          const pidPath = path.join(dir, f);
          const lst = fs.lstatSync(pidPath, { throwIfNoEntry: false });
          if (!lst || lst.isSymbolicLink() || !lst.isFile()) continue;
          const pid = parseInt(fs.readFileSync(pidPath, 'utf8').trim(), 10);
          if (isConfirmedDaemonPidImpl(pid, ACTIVE_EXTRA_PATTERNS, { platform })) {
            return pid;
          }
        }
      }
    } catch {}
  }
  try {
    const running = findRunningDaemonPidsImpl({
      platform,
      excludePids: [process.pid],
      extraPatterns: ACTIVE_EXTRA_PATTERNS
    });
    if (Array.isArray(running) && running.length > 0 && Number.isInteger(running[0]) && running[0] > 0) {
      return running[0];
    }
  } catch {}
  return null;
}

export function inspectSystemService(
  targetDir,
  {
    platform = process.platform,
    home = os.homedir(),
    env = process.env,
    pidDirs = null,
    spawnSyncImpl = spawnSync,
    isConfirmedDaemonPidImpl = isConfirmedDaemonPid,
    findRunningDaemonPidsImpl = findRunningDaemonPids
  } = {}
) {
  const { outLog, errLog } = resolveDaemonLogPaths(targetDir);
  const outTail = readLogTail(outLog);
  const errTail = readLogTail(errLog);
  const pidFromTmp = findActiveDaemonPid({
    platform,
    pidDirs,
    isConfirmedDaemonPidImpl,
    findRunningDaemonPidsImpl
  });

  if (platform === 'darwin') {
    const uid = process.getuid ? process.getuid() : 501;
    const label = SERVICE_IDS.macLabel;
    const serviceFile = path.join(home, 'Library', 'LaunchAgents', `${label}.plist`);
    const installed = fs.existsSync(serviceFile);
    const probe = spawnSyncImpl('launchctl', ['print', `gui/${uid}/${label}`], {
      encoding: 'utf8',
      timeout: 2000
    });
    const loaded = probe.status === 0;
    const out = String(probe.stdout || '');
    const pidMatch = out.match(/\bpid\s*=\s*(\d+)/);
    const stateMatch = out.match(/\bstate\s*=\s*([^\r\n]+)/);
    const exitMatch = out.match(/\blast exit code\s*=\s*(-?\d+)/);
    const launchdPid = pidMatch ? parseInt(pidMatch[1], 10) : null;
    const pid = launchdPid || pidFromTmp || null;
    const state = stateMatch ? stateMatch[1].trim() : loaded ? 'loaded' : 'unloaded';
    const lastExitCode = exitMatch ? parseInt(exitMatch[1], 10) : null;
    const running = Boolean(pid && pid > 0) || state === 'running' || (loaded && state === 'spawn scheduled');
    return {
      platform: 'darwin',
      label,
      serviceFile,
      installed,
      loaded,
      running,
      pid,
      state,
      lastExitCode,
      outLog,
      errLog,
      outTail,
      errTail
    };
  }

  if (platform === 'linux') {
    const label = SERVICE_IDS.linuxUnit;
    const serviceFile = path.join(home, '.config', 'systemd', 'user', label);
    const installed = fs.existsSync(serviceFile);
    const probe = spawnSyncImpl('systemctl', ['--user', 'is-active', label], {
      encoding: 'utf8',
      timeout: 2000
    });
    const state = String(probe.stdout || '').trim() || 'inactive';
    const running = state === 'active' || Boolean(pidFromTmp);
    return {
      platform: 'linux',
      label,
      serviceFile,
      installed,
      loaded: installed,
      running,
      pid: pidFromTmp,
      state,
      lastExitCode: null,
      outLog,
      errLog,
      outTail,
      errTail
    };
  }

  const appData = env?.APPDATA || path.join(home, 'AppData', 'Roaming');
  const startupVbs = path.join(
    appData,
    'Microsoft',
    'Windows',
    'Start Menu',
    'Programs',
    'Startup',
    SERVICE_IDS.winVbsName
  );
  const localVbs = path.join(targetDir, SERVICE_IDS.winVbsName);

  let hasScheduledTask = false;
  let hasRegistryRun = false;
  const hasStartupVbs = fs.existsSync(startupVbs);
  if (platform === 'win32') {
    try {
      const qTask = spawnSyncImpl('schtasks', ['/Query', '/TN', SERVICE_IDS.winTaskName], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 3000
      });
      hasScheduledTask = qTask?.status === 0;
    } catch {}
    if (!hasScheduledTask) {
      try {
        const qReg = spawnSyncImpl(
          'reg',
          ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', SERVICE_IDS.winTaskName],
          { stdio: 'ignore', windowsHide: true, timeout: 2500 }
        );
        hasRegistryRun = qReg?.status === 0;
      } catch {}
    }
  }

  const autostartMethod = hasScheduledTask
    ? 'schtasks'
    : hasRegistryRun
    ? 'registry-run'
    : hasStartupVbs
    ? 'startup-vbs'
    : 'none';
  const installed = hasScheduledTask || hasRegistryRun || hasStartupVbs;
  const serviceFile = hasStartupVbs ? startupVbs : localVbs;
  return {
    platform,
    label: SERVICE_IDS.winTaskName,
    autostartMethod,
    serviceFile,
    installed,
    loaded: installed,
    running: Boolean(pidFromTmp),
    pid: pidFromTmp,
    state: pidFromTmp ? 'running' : installed ? 'stopped' : 'unloaded',
    lastExitCode: null,
    outLog,
    errLog,
    outTail,
    errTail
  };
}

export function uninstallSystemService(targetDir) {
  const home = os.homedir();

  const wrapperDaemon = path.join(home, '.gemini', 'antigravity', 'scripts', SERVICE_IDS.wrapperFileName);
  try {
    if (fs.existsSync(wrapperDaemon)) fs.unlinkSync(wrapperDaemon);
  } catch {}

  if (process.platform === 'darwin') {
    const uid = process.getuid ? process.getuid() : 501;
    const launchAgentsDir = path.join(home, 'Library', 'LaunchAgents');
    bootoutMacLabel(uid, SERVICE_IDS.macLabel);
    const plistFile = path.join(launchAgentsDir, `${SERVICE_IDS.macLabel}.plist`);
    try {
      if (fs.existsSync(plistFile)) fs.unlinkSync(plistFile);
    } catch {}
  } else if (process.platform === 'linux') {
    spawnSync('systemctl', ['--user', 'disable', '--now', SERVICE_IDS.linuxUnit], {
      stdio: 'ignore',
      timeout: 5000
    });
    const serviceFile = path.join(home, '.config', 'systemd', 'user', SERVICE_IDS.linuxUnit);
    try {
      if (fs.existsSync(serviceFile)) fs.unlinkSync(serviceFile);
    } catch {}
    spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'ignore', timeout: 3000 });
  } else if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const vbsFile = path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', SERVICE_IDS.winVbsName);
    const localVbs = path.join(targetDir, SERVICE_IDS.winVbsName);
    stopActiveSystemService({ platform: 'win32' });
    try {
      spawnSync('schtasks', ['/Delete', '/TN', SERVICE_IDS.winTaskName, '/F'], {
        stdio: 'ignore',
        windowsHide: true
      });
    } catch {}
    try {
      spawnSync(
        'reg',
        ['delete', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', SERVICE_IDS.winTaskName, '/f'],
        { stdio: 'ignore', windowsHide: true }
      );
    } catch {}
    try {
      if (fs.existsSync(vbsFile)) fs.unlinkSync(vbsFile);
      if (fs.existsSync(localVbs)) fs.unlinkSync(localVbs);
    } catch {}
  }

  stopRunningDaemonProcesses();
}
