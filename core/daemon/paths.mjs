/**
 * core/daemon/paths.mjs — Cross-Platform Channel Discovery & Dynamic Bundle Builder
 */
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_ALLOWED_ORIGINS,
  DEFAULT_TELEMETRY_PREFS,
  DEFAULT_PROJECT_ORGANIZER,
  EDITABLE_MODULE_KEYS,
  normalizeTelemetryLayout,
  normalizeTelemetrySpeedView,
  normalizeTelemetryQuotaDisplay,
  normalizeProjectOrganizerConfig,
  hasMeaningfulProjectOrganizerContent,
  stripRemotePrefixFromOrganizerConfig,
  qualifyRemoteControlId,
  extractJsoncNumberProperty,
  stripUtf8Bom
} from '../shared.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const extensionModule = fs.existsSync(path.join(__dirname, 'extensions.mjs'))
  ? await import('./extensions.mjs')
  : null;

export const ROOT_DIR = path.resolve(__dirname, '../..');
export const CORE_DIR = path.join(ROOT_DIR, 'core');
export const STYLES_DIR = path.join(CORE_DIR, 'styles');
export const RUNTIME_DIR = path.join(CORE_DIR, 'runtime');
export const USER_DIR = path.join(ROOT_DIR, 'user');
export const BASE_VERSION = '1.5.3';

const EDITABLE_MODULE_SET = new Set(EDITABLE_MODULE_KEYS);
const VALID_SSH_HOST_RE = /^[a-zA-Z0-9_@][a-zA-Z0-9._:@-]{0,127}$/;
const VALID_SUGGEST_MODEL_RE = /^[a-zA-Z0-9._:/-]{2,80}$/;

const SIDECAR_DEFAULT_EXCLUDE_I18N =
  'code, pre, kbd, samp, textarea, input, style, script, noscript, [contenteditable="true"], [contenteditable]:not([contenteditable="false"]), [data-lexical-editor="true"], [role="textbox"], [data-markdown-root], [data-testid="user-message-content"], .agy-user-bubble, .monaco-editor, .monaco-diff-editor, .xterm, [class*="onyx-key"], .prose, .markdown, [class*="chat-message"], [class*="group/file-title"], #ag-topbar-capsules, #ag-topbar-tooltip, .ag-telemetry-card, #ag-live-metrics-pill, .ag-live-metrics-pill, #ag-live-metrics-tooltip, #ag-turn-metrics-tooltip, .ag-turn-metrics, #ag-project-organizer-bar, #ag-project-organizer-body, #ag-po-menu, #ag-analytics-nav-btn, #ag-analytics-pane, [data-ag-i18n-ignore="1"], [data-ag-i18n-ignore="true"]';

export function parseDaemonCliArgs(argv = process.argv.slice(2)) {
  const hasFlag = (f) => argv.some((a) => a === f || a.startsWith(f + '='));
  const getArg = (flag, fallback = null) => {
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === flag && i + 1 < argv.length) return argv[i + 1];
      if (argv[i].startsWith(flag + '=')) return argv[i].slice(flag.length + 1);
    }
    return fallback;
  };
  return {
    safeMode: hasFlag('--safe-mode'),
    runOnce: hasFlag('--once'),
    cliChannel: getArg('--channel', null),
    portFile: getArg('--port-file', ''),
    conversationsDir: getArg('--conversations-dir', '')
  };
}

export function readJsonSafe(filePath, fallback = {}) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(stripUtf8Bom(fs.readFileSync(filePath, 'utf8')));
  } catch {
    return fallback;
  }
}

export function readTextSafe(filePath, fallback = '') {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return fallback;
  }
}

export function getFileMtimeSig(filePath) {
  try {
    const st = fs.statSync(filePath, { throwIfNoEntry: false });
    return st ? `${st.mtimeMs}:${st.size}` : '0:0';
  } catch {
    return '0:0';
  }
}

export function listSortedFiles(dirPath, ext) {
  try {
    if (!fs.existsSync(dirPath)) return [];
    return fs
      .readdirSync(dirPath)
      .filter((name) => name.endsWith(ext))
      .sort((a, b) => a.localeCompare(b))
      .map((name) => path.join(dirPath, name));
  } catch {
    return [];
  }
}

export function normalizeOverrideDict(rawObj) {
  if (!rawObj || typeof rawObj !== 'object') return {};
  const source = rawObj.exact && typeof rawObj.exact === 'object' ? rawObj.exact : rawObj;
  const clean = {};
  for (const [k, v] of Object.entries(source)) {
    if (k.startsWith('_')) continue;
    if (typeof v === 'string') {
      clean[k] = v;
    }
  }
  return clean;
}

export function resolveChannelPaths(singleChannel = 'stable', userCfg = {}, cliOpts = {}) {
  const home = os.homedir();
  const isInsiders = singleChannel === 'insiders';
  const appDirName = isInsiders ? 'Antigravity - Insiders' : 'Antigravity';
  const geminiSubDir = isInsiders ? '.gemini/antigravity-insiders' : '.gemini/antigravity';

  let defaultPortFile;
  if (process.platform === 'darwin') {
    defaultPortFile = path.join(home, 'Library', 'Application Support', appDirName, 'DevToolsActivePort');
  } else if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    defaultPortFile = path.join(appData, appDirName, 'DevToolsActivePort');
  } else {
    const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
    defaultPortFile = path.join(xdgConfig, appDirName, 'DevToolsActivePort');
  }

  const defaultConvDir = path.join(home, geminiSubDir, 'conversations');
  const dotDir = path.join(home, isInsiders ? '.antigravity-insiders' : '.antigravity');
  const argvPath = path.join(dotDir, 'argv.json');
  let fallbackPort = 0;
  try {
    if (fs.existsSync(argvPath)) {
      const parsedPort = extractJsoncNumberProperty(fs.readFileSync(argvPath, 'utf8'), 'remote-debugging-port');
      if (parsedPort && parsedPort > 0) fallbackPort = parsedPort;
    }
  } catch {}

  const portFile = cliOpts.portFile || userCfg.portFile || defaultPortFile;
  const lsLogFile =
    process.platform === 'darwin'
      ? path.join(home, 'Library', 'Logs', appDirName, 'language_server.log')
      : path.join(path.dirname(defaultPortFile), 'logs', 'language_server.log');
  const channelInstalled =
    fs.existsSync(portFile) || fs.existsSync(path.dirname(defaultPortFile)) || fs.existsSync(dotDir);

  return {
    channel: singleChannel,
    portFile,
    lsLogFile,
    fallbackPort: Number(userCfg.fallbackPort) > 0 ? Number(userCfg.fallbackPort) : fallbackPort,
    channelInstalled,
    conversationsDir: cliOpts.conversationsDir || userCfg.conversationsDir || defaultConvDir
  };
}

export function resolveActiveChannelEndpoints(channelMode = 'auto', userCfg = {}, cliOpts = {}) {
  const explicitPortFile = cliOpts.portFile || userCfg.portFile || '';
  if (explicitPortFile) {
    const ch = channelMode === 'insiders' ? 'insiders' : 'stable';
    return [resolveChannelPaths(ch, userCfg, cliOpts)];
  }
  if (channelMode === 'stable' || channelMode === 'insiders') {
    return [resolveChannelPaths(channelMode, userCfg, cliOpts)];
  }
  return [
    resolveChannelPaths('stable', userCfg, cliOpts),
    resolveChannelPaths('insiders', userCfg, cliOpts)
  ];
}

export function sanitizeConfigPatch(currentCfg, patch) {
  const base = currentCfg && typeof currentCfg === 'object' ? JSON.parse(JSON.stringify(currentCfg)) : {};
  if (!patch || typeof patch !== 'object') return base;

  if (patch.modules && typeof patch.modules === 'object') {
    const nextModules = base.modules && typeof base.modules === 'object' ? { ...base.modules } : {};
    for (const [k, v] of Object.entries(patch.modules)) {
      if (EDITABLE_MODULE_SET.has(k) && typeof v === 'boolean') {
        nextModules[k] = v;
      }
    }
    base.modules = nextModules;
  }

  if (patch.telemetryLayout === 'compact' || patch.telemetryLayout === 'detailed') {
    base.telemetryLayout = patch.telemetryLayout;
  }
  if (patch.telemetrySpeedView === 'waveform' || patch.telemetrySpeedView === 'cat') {
    base.telemetrySpeedView = patch.telemetrySpeedView;
  }
  if (
    patch.telemetryQuotaDisplay === 'both' ||
    patch.telemetryQuotaDisplay === 'auto' ||
    patch.telemetryQuotaDisplay === 'compact'
  ) {
    base.telemetryQuotaDisplay = patch.telemetryQuotaDisplay;
  }
  if (typeof patch.promptSuggestionModel === 'string') {
    const m = patch.promptSuggestionModel.trim();
    if (m && !m.startsWith('-') && VALID_SUGGEST_MODEL_RE.test(m)) {
      base.promptSuggestionModel = m;
    }
  }
  if (Array.isArray(patch.sshHosts)) {
    const out = [];
    const seen = new Set();
    for (const raw of patch.sshHosts) {
      const h = String(raw || '').trim();
      if (!h || h.startsWith('-') || !VALID_SSH_HOST_RE.test(h) || seen.has(h)) continue;
      seen.add(h);
      out.push(h);
      if (out.length >= 32) break;
    }
    base.sshHosts = out;
  }
  for (const field of ['projectOrganizer', 'cloudProjectOrganizer']) {
    if (!patch[field] || typeof patch[field] !== 'object') continue;
    base[field] = normalizeProjectOrganizerConfig({
      updatedAtMs: Date.now(), ...patch[field]
    }, { stripRemoteIds: true });
  }

  return base;
}

/**
 * Build a lightweight, sandboxed i18n-only injection bundle for non-Swarm Sidecar / Sub-WebView targets.
 * Avoids 00-head.js top-frame bailout and mounts ZERO privileged host bindings or theme/telemetry UI.
 */
export function buildSidecarI18nScript(i18nEngineSource, sidecarBootPayload) {
  const serializedBoot = JSON.stringify(sidecarBootPayload)
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  const engineCode = String(i18nEngineSource || '');

  return `((boot) => {
  if (!boot || typeof boot !== 'object') return;
  const PATCH_VERSION = boot.version || '${BASE_VERSION}';
  const ENABLED = boot.enabled !== false;
  const MODULES = { i18n: Boolean(ENABLED && boot.modules && boot.modules.i18n !== false) };
  const DEFAULT_EXCLUDE_I18N = ${JSON.stringify(SIDECAR_DEFAULT_EXCLUDE_I18N)};
  const SELECTORS = Object.assign({ excludeI18n: DEFAULT_EXCLUDE_I18N }, boot.selectors || {});

  if (Array.isArray(window.__ag_cleanup_fns) && window.__ag_cleanup_fns.length > 0) {
    const prevCleanups = window.__ag_cleanup_fns.splice(0, window.__ag_cleanup_fns.length);
    for (let i = 0; i < prevCleanups.length; i++) {
      try { if (typeof prevCleanups[i] === 'function') prevCleanups[i](); } catch (e) {}
    }
  }
  window.__ag_cleanup_fns = [];

  if (!window.__ag_orig_text_map) {
    window.__ag_orig_text_map = new WeakMap();
  }
  const origTextMap = window.__ag_orig_text_map;

  function restoreAllTranslations(root = document.body) {
    if (!root) return;
    try {
      if (root.querySelectorAll) {
        const restoreSvgs = root.querySelectorAll('svg[data-ag-restore-icon]');
        for (let i = 0; i < restoreSvgs.length; i++) {
          try { restoreSvgs[i].remove(); } catch (e) {}
        }
      }
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        const rec = origTextMap.get(node);
        if (rec) {
          if (node.nodeValue === rec.lastVal) {
            node.nodeValue = rec.origRaw;
          }
          origTextMap.delete(node);
        }
      }
      const attrNames = ['title', 'placeholder', 'aria-label'];
      const attrEls = root.querySelectorAll
        ? root.querySelectorAll(
            '[data-ag-orig-title], [data-ag-orig-title-last], [data-ag-orig-placeholder], [data-ag-orig-placeholder-last], [data-ag-orig-aria-label], [data-ag-orig-aria-label-last]'
          )
        : [];
      for (let i = 0; i < attrEls.length; i++) {
        const el = attrEls[i];
        for (let j = 0; j < attrNames.length; j++) {
          const attr = attrNames[j];
          const origAttr = 'data-ag-orig-' + attr;
          const lastAttr = origAttr + '-last';
          if (el.hasAttribute(origAttr) || el.hasAttribute(lastAttr)) {
            const savedOrig = el.getAttribute(origAttr);
            const savedLast = el.getAttribute(lastAttr);
            const cur = el.getAttribute(attr);
            if (savedOrig !== null && (savedLast === null || cur === savedLast)) {
              el.setAttribute(attr, savedOrig);
            }
            el.removeAttribute(origAttr);
            el.removeAttribute(lastAttr);
            delete el['__ag_attr_ver_' + attr];
          }
        }
        delete el.__ag_attr_ver;
      }
    } catch (e) {}
  }

  if (window.__ag_sidecar_dcl_handler) {
    try { window.removeEventListener('DOMContentLoaded', window.__ag_sidecar_dcl_handler); } catch (e) {}
    window.__ag_sidecar_dcl_handler = null;
  }

${engineCode}

  function mountSidecarI18n() {
    if (MODULES.i18n && document.body && typeof scanBodyFn === 'function') {
      scanBodyFn(document.body);
      if (window.__ag_i18n_observer && typeof I18N_OBS_OPTS !== 'undefined') {
        try {
          window.__ag_i18n_observer.observe(document.body, I18N_OBS_OPTS);
        } catch (e) {}
      }
      window.__ag_i18n_patch_version = PATCH_VERSION;
    } else if (!MODULES.i18n) {
      if (document.body) restoreAllTranslations(document.body);
      window.__ag_i18n_patch_version = PATCH_VERSION + '-off';
    }
  }

  if (!document.body) {
    window.__ag_sidecar_dcl_handler = mountSidecarI18n;
    window.addEventListener('DOMContentLoaded', window.__ag_sidecar_dcl_handler, { once: true });
  }
})(${serializedBoot});`;
}

export function createBundleController({ collabStarted = () => false, safeMode = false, cliChannel = null, hasSqlite = false, hasLsMetrics = false, cliOpts = {} } = {}) {
  let cachedBundleSig = '';
  let cachedInjectScript = '';
  let cachedSidecarI18nScript = '';
  let cachedPatchVersion = '';
  let activeConfig = {
    enabled: true,
    channel: 'auto',
    preset: 'codex-pure-white',
    telemetryLayout: DEFAULT_TELEMETRY_PREFS.telemetryLayout,
    telemetrySpeedView: DEFAULT_TELEMETRY_PREFS.telemetrySpeedView,
    telemetryQuotaDisplay: DEFAULT_TELEMETRY_PREFS.telemetryQuotaDisplay,
    contextLimit: 'auto',
    manualContextLimit: 0,
    fallbackContextLimit: 256000,
    promptSuggestionModel: 'gemini-4-hydrogen-low',
    modules: {
      theme: true,
      i18n: true,
      metrics: Boolean(hasSqlite || hasLsMetrics),
      topbarCapsules: Boolean(hasSqlite || hasLsMetrics),
      bottomStatusBar: Boolean(hasSqlite || hasLsMetrics),
      turnMetrics: Boolean(hasSqlite || hasLsMetrics),
      projectOrganizer: true,
      usageAnalytics: true,
      sshRemote: false,
      promptSuggestions: false,
      deadlockHealer: true,
      cdpAutoRelaunch: true,
      customCss: true,
      customJs: false
    },
    sshHosts: [],
    projectOrganizer: normalizeProjectOrganizerConfig(DEFAULT_PROJECT_ORGANIZER),
    cloudProjectOrganizer: normalizeProjectOrganizerConfig(DEFAULT_PROJECT_ORGANIZER, { stripRemoteIds: true }),
    themeVars: {},
    selectors: {},
    allowedOrigins: DEFAULT_ALLOWED_ORIGINS,
    endpoints: []
  };

  function rebuildBundleIfNeeded(force = false) {
    const styleFiles = listSortedFiles(STYLES_DIR, '.css');
    const runtimeFiles = listSortedFiles(RUNTIME_DIR, '.js');
    const coreFiles = [...styleFiles, path.join(CORE_DIR, 'i18n.json'), ...runtimeFiles];
    const userFiles = safeMode
      ? []
      : [
          path.join(USER_DIR, 'config.json'),
          path.join(USER_DIR, 'custom.css'),
          path.join(USER_DIR, 'i18n.override.json'),
          path.join(USER_DIR, 'custom.js')
        ];

    const clientFiles = !safeMode && extensionModule ? extensionModule.extensionClientFiles(USER_DIR, collabStarted()) : [];
    const sig =
      clientFiles.map(file => file + ':' + getFileMtimeSig(file)).join('|') +
      coreFiles.map(getFileMtimeSig).join('|') +
      '|' +
      userFiles.map(getFileMtimeSig).join('|') +
      `|safe:${safeMode}|cli:${cliChannel || ''}|sqlite:${hasSqlite}|lsMetrics:${hasLsMetrics}`;

    if (!force && sig === cachedBundleSig && cachedInjectScript) {
      return false;
    }

    const userCfg = safeMode ? {} : readJsonSafe(path.join(USER_DIR, 'config.json'), {});
    const enabled = safeMode ? true : userCfg.enabled !== false;
    const channel = cliChannel || userCfg.channel || 'auto';
    const presetRaw = String(userCfg.preset || 'codex-pure-white').trim();
    const preset = presetRaw === 'codex-dark' || presetRaw === 'onyx-dark' ? 'codex-dark' : 'codex-pure-white';
    const telemetryLayout = normalizeTelemetryLayout(userCfg.telemetryLayout);
    const telemetrySpeedView = normalizeTelemetrySpeedView(userCfg.telemetrySpeedView);
    const telemetryQuotaDisplay = normalizeTelemetryQuotaDisplay(userCfg.telemetryQuotaDisplay);

    const rawContextLimit = userCfg.contextLimit;
    const isAutoLimit =
      rawContextLimit === undefined ||
      rawContextLimit === null ||
      String(rawContextLimit).trim() === '' ||
      String(rawContextLimit).trim().toLowerCase() === 'auto';
    const manualContextLimit = !isAutoLimit && Number(rawContextLimit) > 0 ? Number(rawContextLimit) : 0;
    const fallbackContextLimit =
      Number(userCfg.fallbackContextLimit) > 0 ? Number(userCfg.fallbackContextLimit) : 256000;
    const contextLimit = manualContextLimit > 0 ? manualContextLimit : 'auto';

    const rawModules = Object.assign({}, userCfg.features || {}, userCfg.modules || {});
    if (typeof rawModules.metricsCapsule === 'boolean' && typeof rawModules.metrics !== 'boolean') {
      rawModules.metrics = rawModules.metricsCapsule;
    }
    const modules = Object.assign(
      {
        theme: true,
        i18n: true,
        metrics: true,
        topbarCapsules: true,
        bottomStatusBar: true,
        turnMetrics: true,
        projectOrganizer: true,
        usageAnalytics: true,
        sshRemote: false,
        promptSuggestions: false,
        deadlockHealer: true,
        cdpAutoRelaunch: true,
        customCss: true,
        customJs: false
      },
      rawModules
    );
    const hasThemeFiles =
      fs.existsSync(path.join(STYLES_DIR, '10-light-codex.css')) ||
      fs.existsSync(path.join(STYLES_DIR, '00-base.css'));
    const hasI18nFiles =
      fs.existsSync(path.join(CORE_DIR, 'i18n.json')) &&
      fs.existsSync(path.join(RUNTIME_DIR, '60-i18n-engine.js'));
    const hasMetricsFiles =
      fs.existsSync(path.join(RUNTIME_DIR, '50-telemetry-ui.js')) &&
      fs.existsSync(path.join(CORE_DIR, 'daemon', 'sqlite-metrics.mjs'));
    const hasPromptSuggestFiles =
      fs.existsSync(path.join(RUNTIME_DIR, '70-prompt-suggestions.js')) &&
      fs.existsSync(path.join(CORE_DIR, 'daemon', 'prompt-suggest.mjs'));
    const hasProjectOrganizerFiles = fs.existsSync(path.join(RUNTIME_DIR, '68-project-organizer.js'));
    const hasUsageAnalyticsFiles =
      fs.existsSync(path.join(RUNTIME_DIR, '69-usage-analytics.js')) &&
      fs.existsSync(path.join(STYLES_DIR, '43-usage-analytics.css')) &&
      fs.existsSync(path.join(CORE_DIR, 'daemon', 'usage-analytics.mjs')) &&
      fs.existsSync(path.join(CORE_DIR, 'daemon', 'protobuf.mjs'));
    const hasGuardsFile = fs.existsSync(path.join(RUNTIME_DIR, '10-guards.js'));
    if (!hasThemeFiles) modules.theme = false;
    if (!hasI18nFiles) modules.i18n = false;
    if ((!hasSqlite && !hasLsMetrics) || !hasMetricsFiles) {
      modules.metrics = false;
      modules.topbarCapsules = false;
      modules.bottomStatusBar = false;
      modules.turnMetrics = false;
    }
    if (!hasSqlite || !hasMetricsFiles) modules.sshRemote = false;
    if (!hasPromptSuggestFiles) modules.promptSuggestions = false;
    if (!hasProjectOrganizerFiles) modules.projectOrganizer = false;
    if (!hasUsageAnalyticsFiles) modules.usageAnalytics = false;
    if (!hasGuardsFile) {
      modules.deadlockHealer = false;
    }

    const themeVars = !safeMode && userCfg.themeVars && typeof userCfg.themeVars === 'object' ? userCfg.themeVars : {};
    const endpoints = resolveActiveChannelEndpoints(channel, userCfg, cliOpts);

    const normalizedSelectors = Object.assign({}, userCfg.selectors || {});
    if (
      normalizedSelectors.branchPillInBox &&
      !String(normalizedSelectors.branchPillInBox).includes('branch-pill-trigger')
    ) {
      delete normalizedSelectors.branchPillInBox;
    }
    if (normalizedSelectors.homeGreeting && !String(normalizedSelectors.homeGreeting).includes('home-greeting')) {
      delete normalizedSelectors.homeGreeting;
    }
    if (
      typeof normalizedSelectors.excludeI18n === 'string' &&
      normalizedSelectors.excludeI18n.trim() &&
      !normalizedSelectors.excludeI18n.includes('.monaco-editor')
    ) {
      normalizedSelectors.excludeI18n +=
        ', .monaco-editor, .monaco-diff-editor, .xterm, [data-markdown-root], [data-testid="user-message-content"], .agy-user-bubble, [class*="onyx-key"]';
    }

    const rawPromptModel = typeof userCfg.promptSuggestionModel === 'string' ? userCfg.promptSuggestionModel.trim() : '';
    const promptSuggestionModel =
      rawPromptModel && !rawPromptModel.startsWith('-') && /^[a-zA-Z0-9._:/-]+$/.test(rawPromptModel)
        ? rawPromptModel
        : 'gemini-4-hydrogen-low';

    const projectOrganizer = safeMode
      ? normalizeProjectOrganizerConfig(DEFAULT_PROJECT_ORGANIZER)
      : localOrganizer(userCfg.projectOrganizer);

    const cloudProjectOrganizer = normalizeProjectOrganizerConfig(
      safeMode ? DEFAULT_PROJECT_ORGANIZER : userCfg.cloudProjectOrganizer ?? DEFAULT_PROJECT_ORGANIZER,
      { stripRemoteIds: true }
    );

    activeConfig = {
      enabled,
      channel,
      preset,
      telemetryLayout,
      telemetrySpeedView,
      telemetryQuotaDisplay,
      contextLimit,
      manualContextLimit,
      fallbackContextLimit,
      promptSuggestionModel,
      modules,
      sshHosts: Array.isArray(userCfg.sshHosts) ? userCfg.sshHosts : [],
      projectOrganizer,
      cloudProjectOrganizer,
      themeVars,
      selectors: normalizedSelectors,
      allowedOrigins: Array.isArray(userCfg.allowedOrigins) ? userCfg.allowedOrigins : DEFAULT_ALLOWED_ORIGINS,
      endpoints
    };

    const anyTelemetrySurface = Boolean(
      modules.metrics && (modules.topbarCapsules || modules.bottomStatusBar || modules.turnMetrics)
    );
    const activeStyleFiles = styleFiles.filter((filePath) => {
      const base = path.basename(filePath);
      if (base === '30-telemetry.css') return anyTelemetrySurface;
      if (base === '40-prompt-suggestions.css') return Boolean(modules.promptSuggestions);
      if (base === '42-project-organizer.css') return Boolean(enabled && modules.projectOrganizer);
      if (base === '43-usage-analytics.css') return Boolean(enabled && modules.usageAnalytics);
      if (base === '45-settings-ui.css') return Boolean(enabled);
      return modules.theme !== false;
    });
    const baseCss = activeStyleFiles.map((f) => readTextSafe(f, '')).join('\n\n');
    const customCss = !safeMode && modules.customCss ? readTextSafe(path.join(USER_DIR, 'custom.css'), '') : '';
    const { cssText, scripts } = enabled && clientFiles.length
      ? extensionModule.loadExtensionClientAssets({ userDir: USER_DIR, safeMode, files: clientFiles })
      : { cssText: '', scripts: [] };
    const baseDict = modules.i18n ? readJsonSafe(path.join(CORE_DIR, 'i18n.json'), {}) : {};
    const rawOverrideDict =
      modules.i18n && !safeMode ? readJsonSafe(path.join(USER_DIR, 'i18n.override.json'), {}) : {};
    const mergedDict = modules.i18n ? Object.assign({}, baseDict, normalizeOverrideDict(rawOverrideDict)) : {};
    const customJs = !safeMode && modules.customJs ? readTextSafe(path.join(USER_DIR, 'custom.js'), '') : '';
    const runtimeTemplate = runtimeFiles.map((f) => readTextSafe(f, '')).join('\n');
    const i18nEngineSource = hasI18nFiles ? readTextSafe(path.join(RUNTIME_DIR, '60-i18n-engine.js'), '') : '';

    const hash = crypto
      .createHash('sha256')
      .update(String(enabled))
      .update(runtimeTemplate)
      .update(baseCss)
      .update(customCss)
      .update(JSON.stringify(mergedDict))
      .update(customJs)
      .update(cssText)
      .update(scripts.length ? JSON.stringify(scripts) : '')
      .update(
        JSON.stringify({
          preset,
          telemetryLayout,
          telemetrySpeedView,
          telemetryQuotaDisplay,
          contextLimit,
          promptSuggestionModel,
          sshHosts: activeConfig.sshHosts,
          modules,
          themeVars,
          selectors: activeConfig.selectors
        })
      )
      .digest('hex')
      .slice(0, 8);

    const channelTag = channel === 'insiders' ? 'insiders' : 'stable';
    cachedPatchVersion = `${BASE_VERSION}-${channelTag}-${hash}`;

    const bootPayload = {
      version: cachedPatchVersion,
      platform: process.platform,
      enabled,
      preset,
      telemetryLayout,
      telemetrySpeedView,
      telemetryQuotaDisplay,
      cssText: cssText ? baseCss + '\n' + cssText : baseCss,
      extensions: scripts,
      customCss,
      themeVars,
      i18nDict: mergedDict,
      modules,
      projectOrganizer,
      cloudProjectOrganizer,
      selectors: activeConfig.selectors,
      userConfig: {
        enabled,
        channel,
        preset,
        telemetryLayout,
        telemetrySpeedView,
        telemetryQuotaDisplay,
        contextLimit,
        promptSuggestionModel,
        sshHosts: activeConfig.sshHosts,
        projectOrganizer,
        cloudProjectOrganizer,
        modules,
        themeVars
      },
      customJs
    };

    cachedInjectScript = runtimeTemplate.replace(
      '})(__AG_BOOT_PAYLOAD__);',
      () => `})(${JSON.stringify(bootPayload)});`
    );
    cachedSidecarI18nScript = buildSidecarI18nScript(i18nEngineSource, {
      version: cachedPatchVersion,
      enabled,
      i18nDict: mergedDict,
      modules: { i18n: Boolean(modules.i18n) },
      selectors: activeConfig.selectors
    });
    cachedBundleSig = sig;
    return true;
  }

  function localOrganizer(raw) {
    const cfg = normalizeProjectOrganizerConfig(raw, { stripRemoteIds: true });
    if (raw?.updatedAtMs === undefined && hasMeaningfulProjectOrganizerContent(cfg))
      cfg.updatedAtMs = Math.floor(fs.statSync(path.join(USER_DIR, 'config.json')).mtimeMs);
    return cfg;
  }

  function updateUserConfig(patch) {
    if (safeMode) return { ok: false, error: 'safeMode enabled' };
    const cfgPath = path.join(USER_DIR, 'config.json');
    try {
      fs.mkdirSync(USER_DIR, { recursive: true });
      const current = fs.existsSync(cfgPath) ? JSON.parse(stripUtf8Bom(fs.readFileSync(cfgPath, 'utf8'))) : {};
      if (current.projectOrganizer) current.projectOrganizer = localOrganizer(current.projectOrganizer);
      const next = sanitizeConfigPatch(current, patch);
      const serialized = JSON.stringify(next, null, 2) + '\n';
      const tmpPath = `${cfgPath}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmpPath, serialized, 'utf8');
      try {
        fs.renameSync(tmpPath, cfgPath);
      } catch {
        fs.writeFileSync(cfgPath, serialized, 'utf8');
        try {
          fs.unlinkSync(tmpPath);
        } catch {}
      }
      cachedBundleSig = '';
      rebuildBundleIfNeeded();
      return { ok: true, config: activeConfig };
    } catch (err) {
      return { ok: false, error: err?.message || String(err || 'write failed') };
    }
  }

  function saveProjectOrganizerConfig(nextPo, { updatedAtMs = Date.now() } = {}) {
    if (!Number.isSafeInteger(updatedAtMs) || updatedAtMs < 0) return { ok: false, error: '分类卡时间无效' };
    const result = updateUserConfig({ projectOrganizer: { ...nextPo, updatedAtMs } });
    return result.ok ? { ok: true, projectOrganizer: result.config.projectOrganizer } : result;
  }

  function saveCloudProjectOrganizerConfig(nextPo, { updatedAtMs = Date.now() } = {}) {
    if (!Number.isSafeInteger(updatedAtMs) || updatedAtMs < 0) return { ok: false, error: '云端分类卡时间无效' };
    const result = updateUserConfig({ cloudProjectOrganizer: { ...nextPo, updatedAtMs } });
    return result.ok ? { ok: true, cloudProjectOrganizer: result.config.cloudProjectOrganizer } : result;
  }

  const remotePath = path.join(USER_DIR, 'remote-organizers.json');
  function getRemoteOrganizersState() {
    if (safeMode || !fs.existsSync(remotePath)) return { selfDeviceId: null, peers: {}, fallbackByLocation: {} };
    const state = JSON.parse(fs.readFileSync(remotePath, 'utf8'));
    if (!state?.peers || !state.fallbackByLocation) throw new Error('远端分类卡缓存格式无效');
    return state;
  }

  function writeRemoteState(state) {
    fs.mkdirSync(USER_DIR, { recursive: true, mode: 0o700 });
    const tmp = remotePath + '.' + crypto.randomUUID();
    try {
      fs.writeFileSync(tmp, JSON.stringify(state), { flag: 'wx', mode: 0o600 });
      fs.renameSync(tmp, remotePath);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
    return state;
  }

  function saveRemoteOrganizerConfig({ locationId, deviceId, config, updatedAtMs = Date.now() }) {
    if (safeMode) return { ok: false, error: 'safeMode enabled' };
    if (typeof locationId !== 'string' || !locationId.startsWith('rc~') || !qualifyRemoteControlId(locationId, 'p') ||
        (deviceId && (typeof deviceId !== 'string' || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(deviceId))) ||
        !Number.isSafeInteger(updatedAtMs) || updatedAtMs < 0)
      return { ok: false, error: '远端分类卡参数无效' };
    try {
      const state = getRemoteOrganizersState();
      if (deviceId && deviceId === state.selfDeviceId) return { ok: false, error: '不能远程写入本机' };
      const group = deviceId ? 'peers' : 'fallbackByLocation';
      const key = deviceId || locationId;
      const native = stripRemotePrefixFromOrganizerConfig(config, locationId);
      const entry = { ...state[group][key], locationId, deviceId: deviceId || null,
        config: { ...native, updatedAtMs }, updatedAtMs, dirty: true };
      state[group] = { ...state[group], [key]: entry };
      if (deviceId) delete state.fallbackByLocation[locationId];
      return { ok: true, remoteOrganizers: writeRemoteState(state) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  function mergeRemoteOrganizersFromServer({ selfDeviceId, peers }) {
    const current = getRemoteOrganizersState();
    if (safeMode) return current;
    // 以服务端成员列表为准，移除已撤销、已转移的设备。
    const next = { selfDeviceId, fallbackByLocation: current.fallbackByLocation, peers: {} };
    next.peers = Object.fromEntries(peers.map(peer => {
      const local = current.peers[peer.deviceId];
      const config = normalizeProjectOrganizerConfig({ ...peer.config, updatedAtMs: peer.updatedAtMs },
        { stripRemoteIds: true });
      const confirmed = local?.dirty && peer.updatedByDeviceId === selfDeviceId && peer.updatedAtMs === local?.updatedAtMs &&
        isDeepStrictEqual(config, local.config);
      const keep = local?.dirty && local.updatedAtMs >= peer.updatedAtMs && !confirmed;
      const entry = { ...peer, config, dirty: false };
      if (local?.locationId) entry.locationId = local.locationId;
      if (keep) Object.assign(entry, { config: local.config, updatedAtMs: local.updatedAtMs, dirty: true });
      return [peer.deviceId, entry];
    }));
    return isDeepStrictEqual(current, next) ? current : writeRemoteState(next);
  }

  return {
    rebuildBundleIfNeeded,
    updateUserConfig,
    saveProjectOrganizerConfig,
    saveCloudProjectOrganizerConfig,
    getRemoteOrganizersState,
    saveRemoteOrganizerConfig,
    mergeRemoteOrganizersFromServer,
    getState: () => ({
      activeConfig,
      cachedInjectScript,
      cachedSidecarI18nScript,
      cachedPatchVersion
    })
  };
}
