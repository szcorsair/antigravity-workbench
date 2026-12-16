#!/usr/bin/env node
/**
 * Read-only Antigravity client baseline collector & version-diff scanner.
 *
 * Strictly read-only: NEVER modifies Antigravity.app, app.asar, argv.json, or
 * any runtime SQLite database. Stores baselines outside the repository by
 * default (~/.gemini/antigravity/workbench-theme-baselines) to keep git and
 * manifest-hygiene tests clean.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '../../../..');
const DEFAULT_BASELINE_DIR = path.join(os.homedir(), '.gemini', 'antigravity', 'workbench-theme-baselines');
const CHANGELOG_URL = 'https://antigravity.google/docs/changelog.md';

/**
 * Self-built feature radar domains mapped to EDITABLE_MODULE_KEYS in core/shared.mjs.
 * Used to flag newly added official UI/API/flag signals that may supersede or
 * conflict with our self-built modules (Official-First policy).
 */
export const FEATURE_RADAR_DOMAINS = Object.freeze([
  {
    id: 'i18n',
    label: '中文界面汉化 (i18n)',
    modules: ['i18n'],
    pattern: /\b(i18n|l10n|locale|locales|translation|translate|language[-_]?pack|display[-_]?language|ui[-_]?language|zh[-_]?cn)\b/i
  },
  {
    id: 'theme',
    label: 'Codex 亮/暗主题与外观 (theme)',
    modules: ['theme'],
    pattern: /(theme|appearance|wallpaper|color[-_]?scheme|dark[-_]?mode|light[-_]?mode|shell[-_]?canvas)/i
  },
  {
    id: 'projectOrganizer',
    label: '侧边栏项目分类/休眠/排序/菜单 (projectOrganizer)',
    modules: ['projectOrganizer'],
    pattern: /(project[-_]?(category|categories|folder|group|hibernat|archive|order|sort|pin|sidebar|organizer|tree|rename|menu)|conversation[-_]?(group|pin|archive|fork|split|sidebar|row))/i
  },
  {
    id: 'usageAnalytics',
    label: '用量分析看板与账单统计 (usageAnalytics)',
    modules: ['usageAnalytics'],
    pattern: /(usage[-_]?(analytics|dashboard|stats|summary|ledger|history|view)|view[-_]?usage|token[-_]?(usage|analytics|stats)|billing[-_]?usage)/i
  },
  {
    id: 'telemetry',
    label: '顶栏配额/速率胶囊、底栏上下文条、每轮统计 (metrics/topbar/bottom/turn)',
    modules: ['metrics', 'topbarCapsules', 'bottomStatusBar', 'turnMetrics'],
    pattern: /(quota|context[-_]?usage|latency[-_]?telemetry|token[-_]?(speed|rate|counter|bar)|status[-_]?bar|compaction|compacting|turn[-_]?metrics)/i
  },
  {
    id: 'promptSuggestions',
    label: '下一轮提示词建议 (promptSuggestions)',
    modules: ['promptSuggestions'],
    pattern: /(suggested[-_]?prompt|prompt[-_]?suggest|follow[-_]?up[-_]?suggest|next[-_]?prompt|suggestion[-_]?card)/i
  },
  {
    id: 'deadlockHealer',
    label: '设置窗口点不开自愈补丁 (deadlockHealer)',
    modules: ['deadlockHealer'],
    pattern: /(settings[-_]?open|settings[-_]?dialog|settings[-_]?modal|settings[-_]?button|router[-_]?settings)/i
  },
  {
    id: 'sshRemote',
    label: 'SSH 远程环境同步与连接状态 (sshRemote)',
    modules: ['sshRemote'],
    pattern: /(ssh[-_]?remote|remote[-_]?project|remote[-_]?manager|ssh[-_]?host|ssh[-_]?connect)/i
  }
]);

function sha256(bufOrStr) {
  return crypto.createHash('sha256').update(bufOrStr).digest('hex');
}

function sortedUnique(iterable) {
  return [...new Set(iterable)].sort();
}

export function diffSortedLists(prevList = [], currList = []) {
  const prevSet = new Set(prevList);
  const currSet = new Set(currList);
  const added = [];
  const removed = [];
  for (const item of currSet) {
    if (!prevSet.has(item)) added.push(item);
  }
  for (const item of prevSet) {
    if (!currSet.has(item)) removed.push(item);
  }
  added.sort();
  removed.sort();
  return { added, removed };
}

/**
 * Pure read-only Electron ASAR header & file reader (no external dependencies).
 */
export function readAsarArchive(asarPath) {
  const fd = fs.openSync(asarPath, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const head = Buffer.alloc(16);
    fs.readSync(fd, head, 0, 16, 0);
    const headerJsonSize = head.readUInt32LE(12);
    if (!headerJsonSize || headerJsonSize > stat.size) {
      throw new Error(`Invalid ASAR header size (${headerJsonSize}) in ${asarPath}`);
    }
    const headerBuf = Buffer.alloc(headerJsonSize);
    fs.readSync(fd, headerBuf, 0, headerJsonSize, 16);
    const tree = JSON.parse(headerBuf.toString('utf8'));
    const dataOffset = 16 + headerJsonSize;

    const files = [];
    function walk(node, prefix = '') {
      if (!node || !node.files) return;
      for (const [name, entry] of Object.entries(node.files)) {
        const rel = prefix ? `${prefix}/${name}` : name;
        if (entry.files) {
          walk(entry, rel);
        } else {
          files.push({
            path: rel,
            size: Number(entry.size || 0),
            offset: entry.offset !== undefined ? Number(entry.offset) : null,
            unpacked: Boolean(entry.unpacked)
          });
        }
      }
    }
    walk(tree);

    const readText = (fileEntry) => {
      if (!fileEntry || fileEntry.unpacked || fileEntry.offset === null) return null;
      const buf = Buffer.alloc(fileEntry.size);
      fs.readSync(fd, buf, 0, fileEntry.size, dataOffset + fileEntry.offset);
      return buf.toString('utf8');
    };

    const nonNodeModules = files.filter((f) => !f.path.startsWith('node_modules/'));
    const preloadNamespaces = {};
    const ipcChannels = new Set();
    const keybindingTokens = new Set();

    for (const f of nonNodeModules) {
      if (!f.path.endsWith('.js') || f.size > 2 * 1024 * 1024) continue;
      const txt = readText(f);
      if (!txt) continue;

      for (const m of txt.matchAll(/ipcMain\.(?:handle|on|once)\(\s*['"]([a-zA-Z0-9_.:/-]+)['"]/g)) {
        ipcChannels.add(m[1]);
      }
      if (f.path === 'dist/preload.js') {
        for (const m of txt.matchAll(/ipcRenderer\.(?:invoke|send|on|once)\(\s*['"]([a-zA-Z0-9_.:/-]+)['"]/g)) {
          ipcChannels.add(m[1]);
        }
        // Map exposed window namespaces and their object-literal method keys when statically declared.
        for (const m of txt.matchAll(/exposeInMainWorld\(\s*['"]([a-zA-Z0-9_]+)['"]\s*,\s*([a-zA-Z0-9_]+)/g)) {
          const ns = m[1];
          const varName = m[2];
          const methods = new Set(preloadNamespaces[ns] || []);
          const objRe = new RegExp(`(?:const|let|var)\\s+${varName}\\s*=\\s*\\{([\\s\\S]{0,8000}?)\\n\\};`);
          const objMatch = txt.match(objRe);
          if (objMatch) {
            for (const km of objMatch[1].matchAll(/^\s{2,4}([a-zA-Z_$][a-zA-Z0-9_$]*)\s*(?::|\()/gm)) {
              methods.add(km[1]);
            }
          }
          preloadNamespaces[ns] = sortedUnique(methods);
        }
      }
      if (f.path === 'dist/keybindings.js' || f.path === 'dist/menu.js' || f.path === 'dist/hubZoom.js') {
        for (const m of txt.matchAll(/accelerator\s*:\s*['"]([^'"]+)['"]/g)) {
          keybindingTokens.add(m[1]);
        }
      }
    }

    return {
      asarSize: stat.size,
      asarHeaderSha256: sha256(headerBuf),
      totalFiles: files.length,
      appFiles: nonNodeModules.map((f) => f.path).sort(),
      preloadNamespaces: Object.fromEntries(
        Object.keys(preloadNamespaces)
          .sort()
          .map((k) => [k, preloadNamespaces[k]])
      ),
      ipcChannels: sortedUnique(ipcChannels),
      keybindingAccelerators: sortedUnique(keybindingTokens)
    };
  } finally {
    fs.closeSync(fd);
  }
}

export function extractRendererSignals(assetsMap) {
  const cssVars = new Set();
  const testIds = new Set();
  const testIdPrefixes = new Set();
  const dataAttrs = new Set();
  const featureFlags = new Set();
  const modelIds = new Set();
  const uiStrings = new Set();
  const slashCommands = new Set();
  let enCatalog = null;
  let zhCnCatalog = null;

  for (const [assetPath, text] of Object.entries(assetsMap)) {
    if (typeof text !== 'string' || !text) continue;
    if (assetPath === '/i18n/en.json' || assetPath === '/i18n/zh-CN.json') {
      try {
        const parsed = JSON.parse(text);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          if (assetPath === '/i18n/en.json') enCatalog = parsed;
          else zhCnCatalog = parsed;
        }
      } catch {}
      continue;
    }
    if (assetPath.endsWith('.css')) {
      for (const m of text.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) {
        cssVars.add(m[1]);
      }
      for (const m of text.matchAll(/data-testid=["']([a-zA-Z0-9_.:-]+)["']/g)) {
        testIds.add(m[1]);
      }
      for (const m of text.matchAll(/\[(data-[a-z][a-z0-9-]+)(?:[=~|^$*\]]|\s)/g)) {
        dataAttrs.add(m[1]);
      }
      continue;
    }

    if (assetPath.endsWith('.js')) {
      for (const m of text.matchAll(/['"]data-testid['"]\s*:\s*['"]([a-zA-Z0-9_.:-]+)['"]/g)) {
        testIds.add(m[1]);
      }
      for (const m of text.matchAll(
        /\b(?:dataTestId|testId)\s*:\s*(?:[a-zA-Z_$][a-zA-Z0-9_$]*\s*=\s*)?['"]([a-zA-Z0-9_.:-]+)['"]/g
      )) {
        testIds.add(m[1]);
      }
      for (const m of text.matchAll(/data-testid=["']([a-zA-Z0-9_.:-]+)["']/g)) {
        testIds.add(m[1]);
      }
      for (const m of text.matchAll(
        /(?:['"]data-testid['"]|\b(?:dataTestId|testId))\s*:\s*[^,}\n]{1,60}\?([^,}\n]{1,220})/g
      )) {
        const expr = '?' + m[1];
        for (const lit of expr.matchAll(/[?:]\s*['"]([a-zA-Z0-9_.:-]{2,80})['"]/g)) {
          testIds.add(lit[1]);
        }
      }
      for (const m of text.matchAll(
        /(?:['"]data-testid['"]|\b(?:dataTestId|testId))\s*:\s*`([a-zA-Z0-9_-]+-)\$\{/g
      )) {
        testIdPrefixes.add(m[1]);
      }
      for (const m of text.matchAll(/['"](data-[a-z][a-z0-9-]+)['"]/g)) {
        dataAttrs.add(m[1]);
      }
      for (const m of text.matchAll(/\b(enable[A-Z][A-Za-z0-9]{4,48})\b/g)) {
        featureFlags.add(m[1]);
      }
      for (const m of text.matchAll(/['"](enable-[a-z][a-z0-9-]{2,48})['"]/g)) {
        featureFlags.add(m[1]);
      }
      for (const m of text.matchAll(/['"]((?:gemini|claude|gpt|o[134])-[a-zA-Z0-9._-]{2,48}|MODEL_[A-Z0-9_]{3,64})['"]/g)) {
        modelIds.add(m[1]);
      }
      for (const m of text.matchAll(/(?:command|slashCommand|trigger)\s*:\s*['"](\/[a-z][a-z0-9-]{1,32})['"]/g)) {
        slashCommands.add(m[1]);
      }
      for (const m of text.matchAll(
        /(?:children|label|title|placeholder|description|tooltip|heading|emptyText|subtitle|buttonText|['"]aria-label['"])\s*:\s*"([A-Z][A-Za-z0-9 ,.&/()'’:+%-]{1,95})"/g
      )) {
        const s = m[1].trim();
        if (!/[{}\[\]\\]|^[A-Z0-9_]+$|^https?:|^[A-Za-z0-9_-]+\.[a-z]{2,4}$/.test(s)) {
          uiStrings.add(s);
        }
      }
    }
  }

  let i18nCatalog = null;
  if (enCatalog) {
    const enKeys = Object.keys(enCatalog);
    let zhCnTranslatedCount = 0;
    for (const key of enKeys) {
      const msg = typeof enCatalog[key]?.message === 'string' ? enCatalog[key].message.trim() : '';
      if (msg) {
        if (zhCnCatalog && typeof zhCnCatalog[key]?.message === 'string' && zhCnCatalog[key].message.trim() !== msg) {
          zhCnTranslatedCount++;
        }
        if (
          msg.length >= 2 &&
          msg.length <= 120 &&
          !/\$[A-Z0-9_]+\$|\{[A-Z_]+,\s*plural|[{}\[\]\\]|^[A-Z0-9_]+$|^https?:|^[A-Za-z0-9_-]+\.[a-z]{2,4}$/.test(msg)
        ) {
          uiStrings.add(msg);
        }
      }
    }
    i18nCatalog = {
      enCount: enKeys.length,
      zhCnCount: zhCnCatalog ? Object.keys(zhCnCatalog).length : 0,
      zhCnTranslatedCount
    };
  }

  return {
    cssVars: sortedUnique(cssVars),
    testIds: sortedUnique(testIds),
    testIdPrefixes: sortedUnique(testIdPrefixes),
    dataAttrs: sortedUnique(dataAttrs),
    featureFlags: sortedUnique(featureFlags),
    modelIds: sortedUnique(modelIds),
    slashCommands: sortedUnique(slashCommands),
    uiStrings: sortedUnique(uiStrings),
    ...(i18nCatalog ? { i18nCatalog } : {})
  };
}

export function resolveClientPaths(explicitAppPath) {
  if (process.platform === 'darwin') {
    const appPath = explicitAppPath || process.env.ANTIGRAVITY_APP_PATH || '/Applications/Antigravity.app';
    const plistPath = path.join(appPath, 'Contents', 'Info.plist');
    const asarPath = path.join(appPath, 'Contents', 'Resources', 'app.asar');
    const portFile = path.join(os.homedir(), 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort');
    return { appPath, plistPath, asarPath, portFile };
  }
  const appPath =
    explicitAppPath ||
    process.env.ANTIGRAVITY_APP_PATH ||
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Antigravity');
  const asarPath = path.join(appPath, 'resources', 'app.asar');
  const portFile = path.join(process.env.APPDATA || '', 'Antigravity', 'DevToolsActivePort');
  return { appPath, plistPath: null, asarPath, portFile };
}

export function readInstalledClientVersion(clientPaths) {
  if (process.platform === 'darwin' && clientPaths.plistPath && fs.existsSync(clientPaths.plistPath)) {
    const version = execFileSync('defaults', ['read', clientPaths.plistPath, 'CFBundleShortVersionString'], {
      encoding: 'utf8'
    }).trim();
    const build = execFileSync('defaults', ['read', clientPaths.plistPath, 'CFBundleVersion'], {
      encoding: 'utf8'
    }).trim();
    return { version, build };
  }
  if (fs.existsSync(clientPaths.asarPath)) {
    const fd = fs.openSync(clientPaths.asarPath, 'r');
    try {
      const head = Buffer.alloc(16);
      fs.readSync(fd, head, 0, 16, 0);
      const headerJsonSize = head.readUInt32LE(12);
      const headerBuf = Buffer.alloc(headerJsonSize);
      fs.readSync(fd, headerBuf, 0, headerJsonSize, 16);
      const tree = JSON.parse(headerBuf.toString('utf8'));
      const pkg = tree.files && tree.files['package.json'];
      if (pkg && !pkg.unpacked) {
        const buf = Buffer.alloc(Number(pkg.size));
        fs.readSync(fd, buf, 0, buf.length, 16 + headerJsonSize + Number(pkg.offset));
        const parsed = JSON.parse(buf.toString('utf8'));
        return { version: String(parsed.version || 'unknown'), build: String(parsed.version || 'unknown') };
      }
    } finally {
      fs.closeSync(fd);
    }
  }
  throw new Error(`Antigravity app not found at ${clientPaths.appPath}`);
}

async function collectLiveRendererAssets(portFile) {
  if (!portFile || !fs.existsSync(portFile)) {
    return { ok: false, reason: `DevToolsActivePort not found (${portFile})` };
  }
  const lines = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
  const port = Number(lines[0]);
  if (!Number.isFinite(port) || port <= 0) {
    return { ok: false, reason: `Invalid CDP port in ${portFile}` };
  }

  let targets;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return { ok: false, reason: `CDP /json/list HTTP ${res.status}` };
    targets = await res.json();
  } catch (err) {
    return { ok: false, reason: `CDP endpoint unreachable on 127.0.0.1:${port}: ${err.message}` };
  }

  const page = targets.find(
    (t) => t.type === 'page' && typeof t.url === 'string' && /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(t.url)
  );
  if (!page) {
    return { ok: false, reason: 'No localhost Antigravity UI page target open on CDP' };
  }

  const origin = new URL(page.url).origin;
  const html = await fetch(`${origin}/`, { signal: AbortSignal.timeout(5000) }).then((r) => r.text());
  const assetPaths = sortedUnique(
    [...html.matchAll(/(?:src|href)="([^"]+\.(?:js|css)(?:\?[^"]*)?)"/g)].map((m) => m[1])
  );

  const assetsMap = {};
  const assetDigests = {};
  for (const rel of assetPaths) {
    const url = new URL(rel, origin).href;
    const text = await fetch(url, { signal: AbortSignal.timeout(10000) }).then((r) => r.text());
    const cleanKey = rel.split('?')[0];
    assetsMap[cleanKey] = text;
    assetDigests[cleanKey] = { bytes: Buffer.byteLength(text, 'utf8'), sha256: sha256(text).slice(0, 16) };
  }

  for (const localePath of ['/i18n/en.json', '/i18n/zh-CN.json']) {
    try {
      const res = await fetch(`${origin}${localePath}`, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) continue;
      const text = await res.text();
      if (!text.trim().startsWith('{')) continue;
      assetsMap[localePath] = text;
      assetDigests[localePath] = { bytes: Buffer.byteLength(text, 'utf8'), sha256: sha256(text).slice(0, 16) };
    } catch {}
  }

  let liveUiLanguage = null;
  if (typeof WebSocket === 'function' && page.webSocketDebuggerUrl) {
    try {
      liveUiLanguage = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          try { ws.close(); } catch {}
          resolve(null);
        }, 2500);
        const ws = new WebSocket(page.webSocketDebuggerUrl);
        ws.addEventListener('error', () => {
          clearTimeout(timer);
          resolve(null);
        });
        ws.addEventListener('open', () => {
          ws.send(
            JSON.stringify({
              id: 1,
              method: 'Runtime.evaluate',
              params: {
                expression: `(window.chrome && window.chrome.i18n && window.chrome.i18n.getUILanguage ? window.chrome.i18n.getUILanguage() : document.documentElement.lang) || ''`,
                returnByValue: true
              }
            })
          );
        });
        ws.addEventListener('message', (ev) => {
          try {
            const msg = JSON.parse(String(ev.data || ''));
            if (msg.id === 1) {
              clearTimeout(timer);
              try { ws.close(); } catch {}
              resolve(typeof msg.result?.result?.value === 'string' ? msg.result.result.value : null);
            }
          } catch {}
        });
      });
    } catch {}
  }

  const signals = extractRendererSignals(assetsMap);
  return {
    ok: true,
    origin,
    assets: assetDigests,
    ...(liveUiLanguage ? { liveUiLanguage } : {}),
    signals
  };
}

async function collectSqliteSchema() {
  const convDir = path.join(os.homedir(), '.gemini', 'antigravity', 'conversations');
  if (!fs.existsSync(convDir)) {
    return { ok: false, reason: `Conversations directory not found (${convDir})` };
  }
  const dbFiles = fs
    .readdirSync(convDir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.db'))
    .map((e) => {
      const full = path.join(convDir, e.name);
      return { full, name: e.name, mtimeMs: fs.statSync(full).mtimeMs };
    })
    .sort((a, b) => b.mtimeMs - a.mtimeMs);

  if (!dbFiles.length) {
    return { ok: false, reason: 'No conversation .db files found' };
  }

  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch (err) {
    return { ok: false, reason: `node:sqlite unavailable: ${err.message}` };
  }

  const sample = dbFiles[0];
  const db = new DatabaseSync(sample.full, { readOnly: true });
  try {
    const rows = db
      .prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type, name")
      .all();
    const tables = {};
    for (const row of rows) {
      if (row.type !== 'table') continue;
      const cols = db.prepare(`PRAGMA table_info("${row.name.replace(/"/g, '""')}")`).all();
      tables[row.name] = {
        columns: cols.map((c) => `${c.name}:${c.type || 'ANY'}`),
        sql: String(row.sql).replace(/\s+/g, ' ').trim()
      };
    }
    return {
      ok: true,
      sampleFile: sample.name,
      tableNames: Object.keys(tables).sort(),
      tables
    };
  } finally {
    db.close();
  }
}

export function extractAntigravityAppChangelog(markdown, maxEntries = 4) {
  if (typeof markdown !== 'string' || !markdown) return [];
  const startMatch = markdown.match(/^##\s+Antigravity App\s*$/m);
  if (!startMatch) return [];
  const after = markdown.slice(startMatch.index + startMatch[0].length);
  const nextSection = after.search(/^##\s+/m);
  const section = nextSection >= 0 ? after.slice(0, nextSection) : after;
  const parts = section.split(/(?=^###\s+)/m).map((s) => s.trim()).filter(Boolean);
  return parts.slice(0, maxEntries);
}

async function fetchOfficialChangelog(skipNetwork) {
  if (skipNetwork) return { ok: false, reason: 'skipped (--no-network)', entries: [] };
  try {
    const res = await fetch(CHANGELOG_URL, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return { ok: false, reason: `HTTP ${res.status}`, entries: [] };
    const text = await res.text();
    const entries = extractAntigravityAppChangelog(text, 4);
    return { ok: true, entries };
  } catch (err) {
    return { ok: false, reason: err.message, entries: [] };
  }
}

/**
 * Dynamically scans this repository's core/ directory for official DOM/CSS/API/SQLite
 * anchors so breakage alerts stay accurate without maintaining manual allowlists.
 */
export function scanRepoDependencies(repoRoot = DEFAULT_REPO_ROOT) {
  const walk = (dir, exts) => {
    if (!fs.existsSync(dir)) return [];
    const out = [];
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) out.push(...walk(full, exts));
      else if (exts.some((ext) => e.name.endsWith(ext))) out.push(full);
    }
    return out;
  };

  const files = [
    ...walk(path.join(repoRoot, 'core', 'runtime'), ['.js']),
    ...walk(path.join(repoRoot, 'core', 'styles'), ['.css']),
    ...walk(path.join(repoRoot, 'core', 'daemon'), ['.mjs'])
  ];

  const testIds = new Map();
  const cssVars = new Map();
  const repoDefinedCssVars = new Set();
  const windowApis = new Map();
  const sqliteTables = new Map();

  const record = (map, key, relFile) => {
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(relFile);
  };

  const OFFICIAL_WIN_APIS =
    /window\.(electronNative|nativeStorage|agent|extensions|sshRemote|ide|wsl|dialog|deepLink|electronUpdater|desktopMic|nativeNotifications|agyComputerPreview)\b/g;

  for (const full of files) {
    const rel = path.relative(repoRoot, full);
    const text = fs.readFileSync(full, 'utf8');

    if (rel.startsWith('core/styles/')) {
      for (const m of text.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) {
        repoDefinedCssVars.add(m[1]);
      }
    }
    for (const m of text.matchAll(/data-testid=["']([a-zA-Z0-9_.:-]+)["']/g)) {
      if (!m[1].startsWith('ag-')) record(testIds, m[1], rel);
    }
    for (const m of text.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
      if (!m[1].startsWith('--ag-') && !m[1].startsWith('--codex-')) {
        record(cssVars, m[1], rel);
      }
    }
    for (const m of text.matchAll(OFFICIAL_WIN_APIS)) {
      record(windowApis, m[1], rel);
    }
    if (rel.startsWith('core/daemon/')) {
      for (const m of text.matchAll(/\bSELECT\b[^'"\n]{1,160}\bFROM\s+([a-z][a-z0-9_]*)\b/gi)) {
        const tbl = m[1];
        if (tbl !== 'sqlite_master' && tbl !== 'pragma_table_info') record(sqliteTables, tbl, rel);
      }
    }
  }

  // Exclude CSS variables defined by our own theme stylesheets (e.g. --sidebar-border)
  for (const ownVar of repoDefinedCssVars) {
    cssVars.delete(ownVar);
  }

  let i18nKeys = new Set();
  const i18nPath = path.join(repoRoot, 'core', 'i18n.json');
  if (fs.existsSync(i18nPath)) {
    i18nKeys = new Set(Object.keys(JSON.parse(fs.readFileSync(i18nPath, 'utf8'))));
  }

  const toObj = (map) =>
    Object.fromEntries([...map.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, [...v].sort()]));

  return {
    testIds: toObj(testIds),
    cssVars: toObj(cssVars),
    windowApis: toObj(windowApis),
    sqliteTables: toObj(sqliteTables),
    i18nCount: i18nKeys.size,
    i18nKeys
  };
}

export function matchFeatureRadar(itemsByKind) {
  const hits = [];
  for (const domain of FEATURE_RADAR_DOMAINS) {
    const matched = {};
    let total = 0;
    for (const [kind, items] of Object.entries(itemsByKind)) {
      const subset = (items || []).filter((s) => domain.pattern.test(s));
      if (subset.length) {
        matched[kind] = subset;
        total += subset.length;
      }
    }
    if (total > 0) {
      hits.push({
        id: domain.id,
        label: domain.label,
        modules: domain.modules,
        total,
        matched
      });
    }
  }
  return hits;
}

export function compareSnapshots(prev, curr, repoDeps) {
  const hasBaseline = Boolean(prev);
  const electronDiff = {
    appFiles: hasBaseline ? diffSortedLists(prev.electron?.appFiles, curr.electron?.appFiles) : { added: [], removed: [] },
    ipcChannels: hasBaseline
      ? diffSortedLists(prev.electron?.ipcChannels, curr.electron?.ipcChannels)
      : { added: [], removed: [] },
    preloadNamespaces: hasBaseline
      ? diffSortedLists(
          Object.keys(prev.electron?.preloadNamespaces || {}),
          Object.keys(curr.electron?.preloadNamespaces || {})
        )
      : { added: [], removed: [] },
    preloadMethodChanges: {},
    keybindingAccelerators: hasBaseline
      ? diffSortedLists(prev.electron?.keybindingAccelerators, curr.electron?.keybindingAccelerators)
      : { added: [], removed: [] }
  };

  if (hasBaseline) {
    const allNs = sortedUnique([
      ...Object.keys(prev.electron?.preloadNamespaces || {}),
      ...Object.keys(curr.electron?.preloadNamespaces || {})
    ]);
    for (const ns of allNs) {
      const d = diffSortedLists(prev.electron?.preloadNamespaces?.[ns] || [], curr.electron?.preloadNamespaces?.[ns] || []);
      if (d.added.length || d.removed.length) {
        electronDiff.preloadMethodChanges[ns] = d;
      }
    }
  }

  const rendererAvailable = Boolean(curr.renderer?.ok);
  const prevRendererAvailable = Boolean(hasBaseline && prev.renderer?.ok);
  const rendererDiff = {
    available: rendererAvailable,
    comparedWithBaseline: rendererAvailable && prevRendererAvailable,
    cssVars:
      rendererAvailable && prevRendererAvailable
        ? diffSortedLists(prev.renderer.signals.cssVars, curr.renderer.signals.cssVars)
        : { added: [], removed: [] },
    testIds:
      rendererAvailable && prevRendererAvailable
        ? diffSortedLists(prev.renderer.signals.testIds, curr.renderer.signals.testIds)
        : { added: [], removed: [] },
    dataAttrs:
      rendererAvailable && prevRendererAvailable
        ? diffSortedLists(prev.renderer.signals.dataAttrs, curr.renderer.signals.dataAttrs)
        : { added: [], removed: [] },
    featureFlags:
      rendererAvailable && prevRendererAvailable
        ? diffSortedLists(prev.renderer.signals.featureFlags, curr.renderer.signals.featureFlags)
        : { added: [], removed: [] },
    modelIds:
      rendererAvailable && prevRendererAvailable
        ? diffSortedLists(prev.renderer.signals.modelIds, curr.renderer.signals.modelIds)
        : { added: [], removed: [] },
    slashCommands:
      rendererAvailable && prevRendererAvailable
        ? diffSortedLists(prev.renderer.signals.slashCommands, curr.renderer.signals.slashCommands)
        : { added: [], removed: [] },
    uiStrings:
      rendererAvailable && prevRendererAvailable
        ? diffSortedLists(prev.renderer.signals.uiStrings, curr.renderer.signals.uiStrings)
        : { added: [], removed: [] }
  };

  const sqliteDiff = {
    available: Boolean(curr.sqlite?.ok),
    comparedWithBaseline: Boolean(curr.sqlite?.ok && hasBaseline && prev.sqlite?.ok),
    tables:
      curr.sqlite?.ok && hasBaseline && prev.sqlite?.ok
        ? diffSortedLists(prev.sqlite.tableNames, curr.sqlite.tableNames)
        : { added: [], removed: [] },
    columnChanges: {}
  };
  if (sqliteDiff.comparedWithBaseline) {
    for (const tbl of curr.sqlite.tableNames) {
      if (!prev.sqlite.tables?.[tbl]) continue;
      const d = diffSortedLists(prev.sqlite.tables[tbl].columns, curr.sqlite.tables[tbl].columns);
      if (d.added.length || d.removed.length) sqliteDiff.columnChanges[tbl] = d;
    }
  }

  // P0: Check current repository anchors directly against current client snapshot
  const broken = {
    testIds: [],
    cssVars: [],
    windowApis: [],
    sqliteTables: []
  };

  if (rendererAvailable) {
    const currTestIds = new Set(curr.renderer.signals.testIds);
    const currPrefixes = curr.renderer.signals.testIdPrefixes || [];
    for (const [id, files] of Object.entries(repoDeps.testIds)) {
      if (currTestIds.has(id)) continue;
      if (currPrefixes.some((p) => id.startsWith(p))) continue;
      broken.testIds.push({ key: id, files });
    }
    const currCssVars = new Set(curr.renderer.signals.cssVars);
    for (const [v, files] of Object.entries(repoDeps.cssVars)) {
      if (!currCssVars.has(v)) broken.cssVars.push({ key: v, files });
    }
  }
  const currPreloadNs = new Set(Object.keys(curr.electron?.preloadNamespaces || {}));
  for (const [api, files] of Object.entries(repoDeps.windowApis)) {
    if (!currPreloadNs.has(api)) broken.windowApis.push({ key: api, files });
  }
  if (curr.sqlite?.ok) {
    const currTables = new Set(curr.sqlite.tableNames);
    for (const [tbl, files] of Object.entries(repoDeps.sqliteTables)) {
      if (!currTables.has(tbl)) broken.sqliteTables.push({ key: tbl, files });
    }
  }

  // P1: Feature overlap radar — incremental when baseline exists, else baseline audit against current signals
  const radarSource = hasBaseline
    ? {
        appFiles: electronDiff.appFiles.added,
        ipcChannels: electronDiff.ipcChannels.added,
        preloadNamespaces: electronDiff.preloadNamespaces.added,
        featureFlags: rendererDiff.featureFlags.added,
        testIds: rendererDiff.testIds.added,
        slashCommands: rendererDiff.slashCommands.added
      }
    : {
        appFiles: curr.electron?.appFiles || [],
        ipcChannels: curr.electron?.ipcChannels || [],
        preloadNamespaces: Object.keys(curr.electron?.preloadNamespaces || {}),
        featureFlags: curr.renderer?.ok ? curr.renderer.signals.featureFlags : [],
        testIds: curr.renderer?.ok ? curr.renderer.signals.testIds : [],
        slashCommands: curr.renderer?.ok ? curr.renderer.signals.slashCommands : []
      };

  const featureRadar = matchFeatureRadar(radarSource);

  // P3: Uncovered UI strings (incremental when baseline exists; otherwise full audit count + list)
  const i18nKeys = repoDeps.i18nKeys || new Set();
  const candidateStrings = rendererDiff.comparedWithBaseline
    ? rendererDiff.uiStrings.added
    : curr.renderer?.ok
      ? curr.renderer.signals.uiStrings
      : [];
  const uncoveredUiStrings = candidateStrings.filter((s) => !i18nKeys.has(s));

  return {
    hasBaseline,
    fromVersion: prev?.client?.version || null,
    toVersion: curr.client.version,
    broken,
    featureRadar,
    electronDiff,
    rendererDiff,
    sqliteDiff,
    uncoveredUiStrings
  };
}

function fmtList(items, limit = 40) {
  if (!items || !items.length) return '_无_';
  const shown = items.slice(0, limit).map((x) => `\`${x}\``).join(', ');
  return items.length > limit ? `${shown} ...（共 ${items.length} 项）` : shown;
}

export function formatMarkdownReport(curr, diff, changelog) {
  const lines = [];
  const modeLabel = diff.hasBaseline ? `增量对比 (${diff.fromVersion} → ${diff.toVersion})` : `首次基线审计 (${diff.toVersion})`;
  lines.push(`# Antigravity 客户端版本扫描报告 — ${modeLabel}`);
  lines.push('');
  lines.push(`- 扫描时间: \`${curr.capturedAt}\``);
  lines.push(`- 本机客户端版本: \`${curr.client.version}\` (build \`${curr.client.build}\`)`);
  lines.push(`- Electron \`app.asar\`: ${curr.electron.appFiles.length} 个业务文件, ${curr.electron.ipcChannels.length} 个 IPC 频道, ${Object.keys(curr.electron.preloadNamespaces).length} 个 preload 命名空间`);
  const i18nCat = curr.renderer?.ok ? curr.renderer.signals?.i18nCatalog : null;
  const i18nSummary = i18nCat
    ? `, 官方内置词库 en=${i18nCat.enCount} / zh-CN 已译 ${i18nCat.zhCnTranslatedCount}${curr.renderer.liveUiLanguage ? ` (实机当前 lang=${curr.renderer.liveUiLanguage})` : ''}`
    : '';
  lines.push(
    curr.renderer.ok
      ? `- Web 渲染层 (CDP): 已采集 (${Object.keys(curr.renderer.assets).join(', ')}) — ${curr.renderer.signals.testIds.length} testIds, ${curr.renderer.signals.cssVars.length} CSS 变量, ${curr.renderer.signals.featureFlags.length} feature flags${i18nSummary}`
      : `- Web 渲染层 (CDP): **未采集** (${curr.renderer.reason})`
  );
  lines.push(
    curr.sqlite.ok
      ? `- 会话 SQLite Schema: 已抽样 \`${curr.sqlite.sampleFile}\` (${curr.sqlite.tableNames.length} 张表: ${curr.sqlite.tableNames.join(', ')})`
      : `- 会话 SQLite Schema: **未采集** (${curr.sqlite.reason})`
  );
  lines.push('');

  // P0
  lines.push('## P0 · 破坏性依赖断链检查（本仓 `core/` 锚点 vs 新版客户端）');
  const totalBroken =
    diff.broken.testIds.length +
    diff.broken.cssVars.length +
    diff.broken.windowApis.length +
    diff.broken.sqliteTables.length;
  if (totalBroken === 0) {
    lines.push('- 未发现本仓直接引用的官方 `data-testid` / CSS 变量 / `window.*` API / SQLite 表断链。');
  } else {
    for (const [label, arr] of [
      ['缺失 `data-testid`', diff.broken.testIds],
      ['缺失官方 CSS 变量', diff.broken.cssVars],
      ['缺失 `window.*` preload 命名空间', diff.broken.windowApis],
      ['缺失 SQLite 表', diff.broken.sqliteTables]
    ]) {
      if (!arr.length) continue;
      lines.push(`- **${label} (${arr.length})**:`);
      for (const item of arr) {
        lines.push(`  - \`${item.key}\` ← 引用位置: ${item.files.map((f) => `\`${f}\``).join(', ')}`);
      }
    }
  }
  lines.push('');

  // P1
  lines.push('## P1 · 官方新功能重叠雷达（官方优先 -> 评估退场 / 降级 / 融合）');
  if (!diff.hasBaseline) {
    lines.push('> 提示：当前尚无历史基线，以下为当前版本全量命中清单（用于建立基线对照）；下次升级将仅列出增量新增项。');
  }
  if (i18nCat && i18nCat.zhCnTranslatedCount > 0) {
    const langActive = typeof curr.renderer?.liveUiLanguage === 'string' && /^zh\b/i.test(curr.renderer.liveUiLanguage);
    lines.push(
      langActive
        ? `- **官方中文界面状态**：已检测到 \`/i18n/zh-CN.json\`（已译 ${i18nCat.zhCnTranslatedCount}/${i18nCat.enCount} 条），且实机已激活 \`${curr.renderer.liveUiLanguage}\` —— 请立即按“官方优先”原则评估自研汉化退场或降级补缺！`
        : `- **官方中文界面状态**：已检测到内置 \`/i18n/zh-CN.json\`（已译 ${i18nCat.zhCnTranslatedCount}/${i18nCat.enCount} 条），但实机当前仍为 \`${curr.renderer?.liveUiLanguage || 'en'}\`（灰控关闭中），暂保留自研汉化并持续跟踪放量状态。`
    );
  }
  if (!diff.featureRadar.length) {
    lines.push('- 本次增量未命中任何与本仓自研模块重叠的新功能信号。');
  } else {
    for (const hit of diff.featureRadar) {
      lines.push(`### ${hit.label}（命中 ${hit.total} 项）`);
      for (const [kind, vals] of Object.entries(hit.matched)) {
        lines.push(`- \`${kind}\` (${vals.length}): ${fmtList(vals, 25)}`);
      }
    }
  }
  lines.push('');

  if (changelog?.ok && changelog.entries?.length) {
    lines.push('### 官方 Changelog（`## Antigravity App` 最新条目）');
    for (const entry of changelog.entries) {
      lines.push(entry);
      lines.push('');
    }
  } else if (changelog) {
    lines.push(`> 官方 Changelog 未抓取: ${changelog.reason}`);
    lines.push('');
  }

  // P2
  lines.push('## P2 · 官方底层接口 / 语义锚点变化（评估优化重构现有代码）');
  if (!diff.hasBaseline) {
    lines.push('- 首次扫描无上一版基线；当前可用原生 preload 命名空间: ' + fmtList(Object.keys(curr.electron.preloadNamespaces), 30));
    lines.push('- 如需后续追踪增量接口升级，请在完成本次适配后执行 `--save-baseline`。');
  } else {
    lines.push(`- Electron 新增文件 (${diff.electronDiff.appFiles.added.length}): ${fmtList(diff.electronDiff.appFiles.added, 30)}`);
    lines.push(`- Electron 移除文件 (${diff.electronDiff.appFiles.removed.length}): ${fmtList(diff.electronDiff.appFiles.removed, 30)}`);
    lines.push(`- 新增 IPC 频道 (${diff.electronDiff.ipcChannels.added.length}): ${fmtList(diff.electronDiff.ipcChannels.added, 35)}`);
    lines.push(`- 移除 IPC 频道 (${diff.electronDiff.ipcChannels.removed.length}): ${fmtList(diff.electronDiff.ipcChannels.removed, 25)}`);
    lines.push(`- 新增 preload 命名空间: ${fmtList(diff.electronDiff.preloadNamespaces.added, 20)}`);
    const pmKeys = Object.keys(diff.electronDiff.preloadMethodChanges);
    if (pmKeys.length) {
      lines.push('- preload 方法变化:');
      for (const ns of pmKeys) {
        const c = diff.electronDiff.preloadMethodChanges[ns];
        lines.push(`  - \`window.${ns}\`: +${fmtList(c.added, 15)} / -${fmtList(c.removed, 15)}`);
      }
    }
    lines.push(`- 快捷键 accelerator 变化: +${fmtList(diff.electronDiff.keybindingAccelerators.added, 15)} / -${fmtList(diff.electronDiff.keybindingAccelerators.removed, 15)}`);
    if (diff.rendererDiff.comparedWithBaseline) {
      lines.push(`- 新增 \`data-*\` 属性 (${diff.rendererDiff.dataAttrs.added.length}): ${fmtList(diff.rendererDiff.dataAttrs.added, 40)}`);
      lines.push(`- 新增 \`data-testid\` (${diff.rendererDiff.testIds.added.length}): ${fmtList(diff.rendererDiff.testIds.added, 40)}`);
      lines.push(`- 移除 \`data-testid\` (${diff.rendererDiff.testIds.removed.length}): ${fmtList(diff.rendererDiff.testIds.removed, 30)}`);
      lines.push(`- 新增官方 CSS 变量 (${diff.rendererDiff.cssVars.added.length}): ${fmtList(diff.rendererDiff.cssVars.added, 40)}`);
      lines.push(`- 移除官方 CSS 变量 (${diff.rendererDiff.cssVars.removed.length}): ${fmtList(diff.rendererDiff.cssVars.removed, 30)}`);
      lines.push(`- 新增 Feature Flags (${diff.rendererDiff.featureFlags.added.length}): ${fmtList(diff.rendererDiff.featureFlags.added, 35)}`);
    }
    if (diff.sqliteDiff.comparedWithBaseline) {
      lines.push(`- SQLite 表变化: +${fmtList(diff.sqliteDiff.tables.added, 15)} / -${fmtList(diff.sqliteDiff.tables.removed, 15)}`);
      for (const [tbl, c] of Object.entries(diff.sqliteDiff.columnChanges)) {
        lines.push(`  - 表 \`${tbl}\` 列变化: +${fmtList(c.added, 15)} / -${fmtList(c.removed, 15)}`);
      }
    }
  }
  lines.push('');

  // P3
  lines.push('## P3 · 模型标识与未覆盖英文 UI 文案');
  if (diff.rendererDiff.comparedWithBaseline) {
    lines.push(`- 模型标识变化: +${fmtList(diff.rendererDiff.modelIds.added, 25)} / -${fmtList(diff.rendererDiff.modelIds.removed, 25)}`);
  }
  const strTitle = diff.rendererDiff.comparedWithBaseline
    ? `本次新增且未在 \`core/i18n.json\` 覆盖的候选英文文案 (${diff.uncoveredUiStrings.length})`
    : `当前版本未在 \`core/i18n.json\` 覆盖的候选英文文案 (${diff.uncoveredUiStrings.length})`;
  lines.push(`- ${strTitle}:`);
  if (!diff.uncoveredUiStrings.length) {
    lines.push('  - _无_');
  } else {
    for (const s of diff.uncoveredUiStrings.slice(0, 80)) {
      lines.push(`  - ${JSON.stringify(s)}`);
    }
    if (diff.uncoveredUiStrings.length > 80) {
      lines.push(`  - ... 其余 ${diff.uncoveredUiStrings.length - 80} 条请查看保存的完整报告文件或使用 \`--json\``);
    }
  }
  lines.push('');
  return lines.join('\n');
}

function parseCliArgs(argv) {
  const opts = {
    repoRoot: DEFAULT_REPO_ROOT,
    baselineDir: DEFAULT_BASELINE_DIR,
    baselineVersion: null,
    appPath: null,
    saveBaseline: false,
    checkVersion: false,
    json: false,
    noNetwork: false
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--save-baseline') opts.saveBaseline = true;
    else if (a === '--check-version') opts.checkVersion = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--no-network') opts.noNetwork = true;
    else if (a === '--baseline' && argv[i + 1]) opts.baselineVersion = argv[++i];
    else if (a === '--baseline-dir' && argv[i + 1]) opts.baselineDir = path.resolve(argv[++i]);
    else if (a === '--repo-root' && argv[i + 1]) opts.repoRoot = path.resolve(argv[++i]);
    else if (a === '--app-path' && argv[i + 1]) opts.appPath = path.resolve(argv[++i]);
    else if (a === '--help' || a === '-h') {
      console.log(
        [
          'Usage: node scan-client-diff.mjs [options]',
          '  --check-version        Compare installed client version with saved baseline (exit 0=same, 2=updated)',
          '  --save-baseline        Save current read-only snapshot as baseline (<version>.json + latest.json)',
          '  --baseline <ver>       Compare against a specific saved baseline version instead of latest.json',
          '  --baseline-dir <dir>   Override baseline directory (default: ~/.gemini/antigravity/workbench-theme-baselines)',
          '  --repo-root <dir>      Override repository root',
          '  --app-path <path>      Override Antigravity.app / install path',
          '  --no-network           Skip fetching official changelog.md',
          '  --json                 Output raw JSON instead of Markdown'
        ].join('\n')
      );
      process.exit(0);
    }
  }
  return opts;
}

function loadBaseline(baselineDir, baselineVersion) {
  const target = baselineVersion
    ? path.join(baselineDir, `${baselineVersion}.json`)
    : path.join(baselineDir, 'latest.json');
  if (!fs.existsSync(target)) return null;
  return JSON.parse(fs.readFileSync(target, 'utf8'));
}

function saveBaselineSnapshot(baselineDir, snapshot) {
  fs.mkdirSync(baselineDir, { recursive: true });
  const verFile = path.join(baselineDir, `${snapshot.client.version}.json`);
  const latestFile = path.join(baselineDir, 'latest.json');
  const payload = JSON.stringify(snapshot, null, 2) + '\n';
  fs.writeFileSync(verFile, payload, 'utf8');
  fs.writeFileSync(latestFile, payload, 'utf8');
  return { verFile, latestFile };
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const clientPaths = resolveClientPaths(opts.appPath);
  const clientVersion = readInstalledClientVersion(clientPaths);
  const prevBaseline = loadBaseline(opts.baselineDir, opts.baselineVersion);

  if (opts.checkVersion) {
    const prevVer = prevBaseline?.client?.version || null;
    const changed = prevVer !== clientVersion.version;
    const payload = {
      installedVersion: clientVersion.version,
      installedBuild: clientVersion.build,
      baselineVersion: prevVer,
      changed
    };
    console.log(JSON.stringify(payload, null, 2));
    process.exit(changed ? 2 : 0);
  }

  const electron = readAsarArchive(clientPaths.asarPath);
  const [renderer, sqlite, changelog] = await Promise.all([
    collectLiveRendererAssets(clientPaths.portFile),
    collectSqliteSchema(),
    fetchOfficialChangelog(opts.noNetwork)
  ]);

  const snapshot = {
    schemaVersion: 1,
    capturedAt: new Date().toISOString(),
    platform: process.platform,
    client: {
      version: clientVersion.version,
      build: clientVersion.build,
      appPath: clientPaths.appPath
    },
    electron,
    renderer,
    sqlite
  };

  const repoDeps = scanRepoDependencies(opts.repoRoot);
  const diff = compareSnapshots(prevBaseline, snapshot, repoDeps);

  if (opts.saveBaseline) {
    const saved = saveBaselineSnapshot(opts.baselineDir, snapshot);
    if (opts.json) {
      console.log(JSON.stringify({ saved, snapshotSummary: { version: snapshot.client.version, rendererOk: renderer.ok, sqliteOk: sqlite.ok } }, null, 2));
    } else {
      console.log(`Saved baseline for Antigravity ${snapshot.client.version}:`);
      console.log(`- ${saved.verFile}`);
      console.log(`- ${saved.latestFile}`);
      if (!renderer.ok) console.log(`- WARNING: Web renderer assets were NOT captured (${renderer.reason})`);
      if (!sqlite.ok) console.log(`- WARNING: SQLite schema was NOT captured (${sqlite.reason})`);
    }
    return;
  }

  const reportsDir = path.join(opts.baselineDir, 'reports');
  fs.mkdirSync(reportsDir, { recursive: true });
  const reportName = `diff-${diff.fromVersion || 'initial'}-to-${diff.toVersion}.md`;
  const reportPath = path.join(reportsDir, reportName);
  const md = formatMarkdownReport(snapshot, diff, changelog);
  fs.writeFileSync(reportPath, md, 'utf8');

  if (opts.json) {
    console.log(JSON.stringify({ reportPath, snapshot, diff, changelog }, null, 2));
  } else {
    console.log(md);
    console.log(`> 完整报告已保存至: ${reportPath}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`[scan-client-diff] Error: ${err?.stack || err}`);
    process.exit(1);
  });
}
