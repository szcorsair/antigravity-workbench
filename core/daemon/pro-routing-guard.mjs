/**
 * core/daemon/pro-routing-guard.mjs — Managed Anti-"pro" Routing Guard & Collab Model Lock
 *
 * When enabled (default ON in this release), two protections stay active:
 * 1. Collab auto-created conversations pass `model: PRO_ROUTING_GUARD_MODEL` (`gemini-4-neon-high`).
 * 2. A standalone managed plugin rule is mounted under `~/.gemini/config/plugins/workbench-pro-routing-guard/`
 *    blocking the broken `"pro"` shorthand without touching the user's hand-written global rules.
 *
 * When Google fixes the upstream `pro -> Helium` routing bug in a future release:
 * flip `PRO_ROUTING_GUARD_DEFAULT_ENABLED` to `false` and bump `PRO_ROUTING_GUARD_POLICY_VERSION`.
 * Every updated member's daemon will automatically migrate the switch to OFF and remove the managed rule.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const PRO_ROUTING_GUARD_PLUGIN_NAME = 'workbench-pro-routing-guard';
export const PRO_ROUTING_GUARD_MODEL = 'gemini-4-neon-high';
export const PRO_ROUTING_GUARD_DEFAULT_ENABLED = true;
export const PRO_ROUTING_GUARD_POLICY_VERSION = '2027-01-enable';
export const PRO_ROUTING_GUARD_MARKER = '<!-- generated-by-workbench-pro-routing-guard -->';

export function getDefaultPluginsDir() {
  return path.join(os.homedir(), '.gemini', 'config', 'plugins');
}

export function buildProRoutingGuardPluginJson() {
  return (
    JSON.stringify(
      {
        name: PRO_ROUTING_GUARD_PLUGIN_NAME,
        displayName: '防 pro 简称跑偏临时约束',
        version: '1.0.0',
        description: '由工作台增强开关托管的临时防跑偏规矩，可在设置中一键关闭或随版本更新自动退场。'
      },
      null,
      2
    ) + '\n'
  );
}

export function buildProRoutingGuardRuleContent() {
  return [
    PRO_ROUTING_GUARD_MARKER,
    '',
    '## 防 `pro` 简称跑偏临时约束（由工作台增强开关托管）',
    '',
    '当前 Antigravity 底层存在已知路由缺陷：`pro` 简称会被错指去 Helium（超高思考档）而非 Neon。在本开关关闭前，所有自动新建对话、派发子助手及命令行调用必须遵守：',
    '',
    '- **禁止使用 `pro` 简称**：调用本地接口自动新建对话、派发子助手、团队添员或运行命令行时，严禁把模型参数填为 `pro`。',
    '- **必须填写完整模型名**：本地自动新建对话接口与命令行统一填写完整模型标识（例如 `gemini-4-neon-high`、`gemini-4-carbon-high`），不得留空或用简称；派发子助手时，与当前主窗口一致则填 `inherit`，需指定高配模型则填完整名称（例如 `Gemini Neon (High)`、`Gemini Carbon (High)`），禁止填 `pro`。',
    '- **可一键撤除**：待官方修复 `pro` 路由后，在客户端「设置 → 工作台增强」关闭对应开关，本条约束将自动移除。',
    ''
  ].join('\n');
}

export function migrateProRoutingGuardConfig(
  userCfg,
  {
    defaultEnabled = PRO_ROUTING_GUARD_DEFAULT_ENABLED,
    policyVersion = PRO_ROUTING_GUARD_POLICY_VERSION
  } = {}
) {
  if (!userCfg || typeof userCfg !== 'object' || Array.isArray(userCfg)) {
    return { changed: false, config: {} };
  }
  if (userCfg.proRoutingGuardPolicyVersion === policyVersion) {
    return { changed: false, config: userCfg };
  }
  const nextModules =
    userCfg.modules && typeof userCfg.modules === 'object' && !Array.isArray(userCfg.modules)
      ? { ...userCfg.modules }
      : {};
  nextModules.proRoutingGuard = Boolean(defaultEnabled);
  return {
    changed: true,
    config: {
      ...userCfg,
      modules: nextModules,
      proRoutingGuardPolicyVersion: policyVersion
    }
  };
}

function lstatOrNull(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

function isManagedPluginDir(pluginDir) {
  const dirStat = lstatOrNull(pluginDir);
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;
  const ruleFile = path.join(pluginDir, 'rules', 'AGENTS.md');
  const ruleStat = lstatOrNull(ruleFile);
  if (ruleStat && !ruleStat.isSymbolicLink() && ruleStat.isFile()) {
    try {
      const content = fs.readFileSync(ruleFile, 'utf8');
      if (content.includes(PRO_ROUTING_GUARD_MARKER)) return true;
    } catch {
      return false;
    }
  }
  const manifestFile = path.join(pluginDir, 'plugin.json');
  const manifestStat = lstatOrNull(manifestFile);
  if (manifestStat && !manifestStat.isSymbolicLink() && manifestStat.isFile()) {
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
      if (parsed && parsed.name === PRO_ROUTING_GUARD_PLUGIN_NAME && !ruleStat) return true;
    } catch {
      return false;
    }
  }
  return false;
}

function atomicWriteIfChanged(filePath, content) {
  const existingStat = lstatOrNull(filePath);
  if (existingStat) {
    if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
      throw new Error(`Refusing to overwrite non-regular file: ${filePath}`);
    }
    const current = fs.readFileSync(filePath, 'utf8');
    if (current === content) return false;
  }
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomUUID()}`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(tmpPath, filePath);
  } finally {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {}
  }
  return true;
}

export function reconcileProRoutingGuard({
  enabled,
  pluginsDir = getDefaultPluginsDir(),
  safeMode = false
} = {}) {
  if (safeMode) {
    return { ok: true, enabled: false, changed: false, skipped: 'safeMode' };
  }
  const baseDir = path.resolve(String(pluginsDir || getDefaultPluginsDir()));
  const pluginDir = path.join(baseDir, PRO_ROUTING_GUARD_PLUGIN_NAME);
  const rulesDir = path.join(pluginDir, 'rules');
  const ruleFile = path.join(rulesDir, 'AGENTS.md');
  const pluginJsonFile = path.join(pluginDir, 'plugin.json');

  try {
    if (enabled) {
      const existingDir = lstatOrNull(pluginDir);
      if (existingDir) {
        if (existingDir.isSymbolicLink() || !existingDir.isDirectory()) {
          return { ok: false, enabled: true, changed: false, error: 'unsafe-plugin-target', pluginDir };
        }
        const existingRule = lstatOrNull(ruleFile);
        if (existingRule) {
          if (existingRule.isSymbolicLink() || !existingRule.isFile()) {
            return { ok: false, enabled: true, changed: false, error: 'unsafe-rule-target', pluginDir };
          }
          const raw = fs.readFileSync(ruleFile, 'utf8');
          if (!raw.includes(PRO_ROUTING_GUARD_MARKER)) {
            return { ok: false, enabled: true, changed: false, error: 'unmanaged-rule-exists', pluginDir };
          }
        }
      }
      fs.mkdirSync(rulesDir, { recursive: true });
      const existingRulesDir = lstatOrNull(rulesDir);
      if (!existingRulesDir || existingRulesDir.isSymbolicLink() || !existingRulesDir.isDirectory()) {
        return { ok: false, enabled: true, changed: false, error: 'unsafe-rules-dir', pluginDir };
      }
      const changedPlugin = atomicWriteIfChanged(pluginJsonFile, buildProRoutingGuardPluginJson());
      const changedRule = atomicWriteIfChanged(ruleFile, buildProRoutingGuardRuleContent());
      return { ok: true, enabled: true, changed: Boolean(changedPlugin || changedRule), pluginDir };
    }

    const existingDir = lstatOrNull(pluginDir);
    if (!existingDir) {
      return { ok: true, enabled: false, changed: false, pluginDir };
    }
    if (!isManagedPluginDir(pluginDir)) {
      return { ok: false, enabled: false, changed: false, error: 'unmanaged-plugin-dir', pluginDir };
    }
    fs.rmSync(pluginDir, { recursive: true, force: true });
    return { ok: true, enabled: false, changed: true, pluginDir };
  } catch (err) {
    return {
      ok: false,
      enabled: Boolean(enabled),
      changed: false,
      error: err?.message || String(err || 'reconcile failed'),
      pluginDir
    };
  }
}

export function createProRoutingGuardController({ pluginsDir } = {}) {
  let lastDesired = null;

  function syncState({ enabled, safeMode = false } = {}) {
    if (safeMode) return { ok: true, enabled: false, changed: false, skipped: 'safeMode' };
    const nextEnabled = Boolean(enabled);
    const resolvedPluginsDir = pluginsDir || getDefaultPluginsDir();
    const pluginDir = path.join(path.resolve(resolvedPluginsDir), PRO_ROUTING_GUARD_PLUGIN_NAME);
    const ruleFile = path.join(pluginDir, 'rules', 'AGENTS.md');
    const pluginJsonFile = path.join(pluginDir, 'plugin.json');

    if (lastDesired === nextEnabled) {
      if (nextEnabled && fs.existsSync(ruleFile) && fs.existsSync(pluginJsonFile)) {
        return { ok: true, enabled: true, changed: false, skipped: 'unchanged', pluginDir };
      }
      if (!nextEnabled && !fs.existsSync(pluginDir)) {
        return { ok: true, enabled: false, changed: false, skipped: 'unchanged', pluginDir };
      }
    }

    const res = reconcileProRoutingGuard({ enabled: nextEnabled, pluginsDir: resolvedPluginsDir, safeMode });
    if (res.ok) lastDesired = nextEnabled;
    return res;
  }

  return { syncState };
}
