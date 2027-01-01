/**
 * tests/pro-routing-guard.test.mjs — Anti-"pro" Routing Guard, Policy Migration & Collab Model Lock Tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PRO_ROUTING_GUARD_PLUGIN_NAME,
  PRO_ROUTING_GUARD_MODEL,
  PRO_ROUTING_GUARD_DEFAULT_ENABLED,
  PRO_ROUTING_GUARD_POLICY_VERSION,
  PRO_ROUTING_GUARD_MARKER,
  migrateProRoutingGuardConfig,
  reconcileProRoutingGuard,
  createProRoutingGuardController
} from '../core/daemon/pro-routing-guard.mjs';
import { sanitizeConfigPatch } from '../core/daemon/paths.mjs';
import { BASE_SPARSE_PATHS } from '../core/installer/features.mjs';
import { createExtension } from '../core/collab/daemon.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

test('pro-routing-guard defaults to enabled with gemini-4-neon-high and is included in sparse checkout', () => {
  assert.equal(PRO_ROUTING_GUARD_DEFAULT_ENABLED, true);
  assert.equal(PRO_ROUTING_GUARD_MODEL, 'gemini-4-neon-high');
  assert.ok(BASE_SPARSE_PATHS.includes('/core/daemon/pro-routing-guard.mjs'));

  const settingsSrc = fs.readFileSync(path.join(ROOT_DIR, 'core/runtime/75-settings-ui.js'), 'utf8');
  assert.ok(settingsSrc.includes('data-bind-mod="proRoutingGuard"'));
  assert.ok(settingsSrc.includes('防 pro 简称跑偏与新对话锁模型'));
});

test('migrateProRoutingGuardConfig enables on rollout, preserves manual toggle, and auto-disables on future retirement release', () => {
  const memberOldCfg = {
    enabled: true,
    modules: { metrics: true, usageAnalytics: true },
    projectOrganizer: { updatedAtMs: 999, viewMode: 'categories' }
  };

  // 1. Current rollout: member without policy version automatically gets proRoutingGuard=true
  const rollout = migrateProRoutingGuardConfig(memberOldCfg);
  assert.equal(rollout.changed, true);
  assert.equal(rollout.config.modules.proRoutingGuard, true);
  assert.equal(rollout.config.proRoutingGuardPolicyVersion, PRO_ROUTING_GUARD_POLICY_VERSION);
  assert.deepEqual(rollout.config.projectOrganizer, memberOldCfg.projectOrganizer);

  // 2. Idempotent on next startup
  const repeat = migrateProRoutingGuardConfig(rollout.config);
  assert.equal(repeat.changed, false);

  // 3. Member manually turns OFF under same policy version -> respected across restarts
  const manualOff = sanitizeConfigPatch(rollout.config, { modules: { proRoutingGuard: false } });
  assert.equal(manualOff.modules.proRoutingGuard, false);
  assert.equal(manualOff.proRoutingGuardPolicyVersion, PRO_ROUTING_GUARD_POLICY_VERSION);
  const afterManualOff = migrateProRoutingGuardConfig(manualOff);
  assert.equal(afterManualOff.changed, false);
  assert.equal(afterManualOff.config.modules.proRoutingGuard, false);

  // 4. Future release after Google fixes routing: bumping policyVersion with defaultEnabled=false auto-disables everyone
  const retired = migrateProRoutingGuardConfig(rollout.config, {
    defaultEnabled: false,
    policyVersion: '2027-02-google-fixed'
  });
  assert.equal(retired.changed, true);
  assert.equal(retired.config.modules.proRoutingGuard, false);
  assert.equal(retired.config.proRoutingGuardPolicyVersion, '2027-02-google-fixed');

  // 5. Idempotent after retirement
  const retiredRepeat = migrateProRoutingGuardConfig(retired.config, {
    defaultEnabled: false,
    policyVersion: '2027-02-google-fixed'
  });
  assert.equal(retiredRepeat.changed, false);
});

test('reconcileProRoutingGuard and controller mount, self-heal, and cleanly remove managed plugin rule', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-pro-guard-'));
  const pluginsDir = path.join(tmpRoot, 'plugins');
  const pluginDir = path.join(pluginsDir, PRO_ROUTING_GUARD_PLUGIN_NAME);
  const pluginJsonPath = path.join(pluginDir, 'plugin.json');
  const ruleFilePath = path.join(pluginDir, 'rules', 'AGENTS.md');

  try {
    const ctrl = createProRoutingGuardController({ pluginsDir });

    // safeMode does not touch filesystem
    const safeRes = ctrl.syncState({ enabled: true, safeMode: true });
    assert.equal(safeRes.ok, true);
    assert.equal(safeRes.skipped, 'safeMode');
    assert.equal(fs.existsSync(pluginDir), false);

    // Enable -> creates plugin.json + rules/AGENTS.md with marker & wording
    const onRes = ctrl.syncState({ enabled: true });
    assert.equal(onRes.ok, true);
    assert.equal(onRes.changed, true);
    assert.equal(fs.existsSync(pluginJsonPath), true);
    assert.equal(fs.existsSync(ruleFilePath), true);

    const manifest = JSON.parse(fs.readFileSync(pluginJsonPath, 'utf8'));
    assert.equal(manifest.name, PRO_ROUTING_GUARD_PLUGIN_NAME);

    const ruleText = fs.readFileSync(ruleFilePath, 'utf8');
    assert.ok(ruleText.includes(PRO_ROUTING_GUARD_MARKER));
    assert.ok(ruleText.includes('禁止使用 `pro` 简称'));
    assert.ok(ruleText.includes('gemini-4-neon-high'));
    assert.ok(ruleText.includes('Gemini Neon (High)'));

    // Repeat enable -> unchanged no-op
    const noopRes = ctrl.syncState({ enabled: true });
    assert.equal(noopRes.ok, true);
    assert.equal(noopRes.changed, false);

    // External deletion while enabled -> self-heals on next sync
    fs.rmSync(ruleFilePath, { force: true });
    const healRes = ctrl.syncState({ enabled: true });
    assert.equal(healRes.ok, true);
    assert.equal(healRes.changed, true);
    assert.equal(fs.existsSync(ruleFilePath), true);

    // Disable -> removes entire managed plugin directory cleanly
    const offRes = ctrl.syncState({ enabled: false });
    assert.equal(offRes.ok, true);
    assert.equal(offRes.changed, true);
    assert.equal(fs.existsSync(pluginDir), false);

    // Repeat disable -> unchanged no-op
    const offNoop = ctrl.syncState({ enabled: false });
    assert.equal(offNoop.ok, true);
    assert.equal(offNoop.changed, false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('reconcileProRoutingGuard refuses to overwrite or delete unmanaged user plugin directory or symlink', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-pro-guard-safety-'));
  const pluginsDir = path.join(tmpRoot, 'plugins');
  const pluginDir = path.join(pluginsDir, PRO_ROUTING_GUARD_PLUGIN_NAME);
  const rulesDir = path.join(pluginDir, 'rules');
  const ruleFilePath = path.join(rulesDir, 'AGENTS.md');

  try {
    fs.mkdirSync(rulesDir, { recursive: true });
    fs.writeFileSync(ruleFilePath, '# User hand-written rule\n', 'utf8');

    const onRes = reconcileProRoutingGuard({ enabled: true, pluginsDir });
    assert.equal(onRes.ok, false);
    assert.equal(onRes.error, 'unmanaged-rule-exists');
    assert.equal(fs.readFileSync(ruleFilePath, 'utf8'), '# User hand-written rule\n');

    const offRes = reconcileProRoutingGuard({ enabled: false, pluginsDir });
    assert.equal(offRes.ok, false);
    assert.equal(offRes.error, 'unmanaged-plugin-dir');
    assert.equal(fs.existsSync(ruleFilePath), true);

    // Symlink target also rejected
    fs.rmSync(pluginDir, { recursive: true, force: true });
    const realTarget = path.join(tmpRoot, 'real-target');
    fs.mkdirSync(realTarget, { recursive: true });
    fs.symlinkSync(realTarget, pluginDir);

    const symOn = reconcileProRoutingGuard({ enabled: true, pluginsDir });
    assert.equal(symOn.ok, false);
    assert.equal(symOn.error, 'unsafe-plugin-target');

    const symOff = reconcileProRoutingGuard({ enabled: false, pluginsDir });
    assert.equal(symOff.ok, false);
    assert.equal(symOff.error, 'unmanaged-plugin-dir');
    assert.equal(fs.existsSync(realTarget), true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('collab startTask locks model to gemini-4-neon-high when proRoutingGuard is on and omits model when off', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-collab-model-lock-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const userDir = path.join(tmpRoot, 'user');
  const extDir = path.join(ROOT_DIR, 'core', 'collab');
  fs.mkdirSync(userDir, { recursive: true });
  fs.writeFileSync(
    path.join(userDir, 'company-collab.json'),
    JSON.stringify({ serverUrl: 'https://collab.example.test', defaultProjectId: 'proj-1' }),
    'utf8'
  );

  const validCreds = {
    device_id: 'dev_0123456789abcdef',
    member_code: 'keepxx',
    collab_key: 'ck_0123456789abcdef0123456789abcdef',
    device_secret: 'ds_0123456789abcdef0123456789abcdef'
  };
  const mockKeystore = {
    deviceInfo: async () => ({ fingerprint: 'a'.repeat(64), hostname: 'test', os_info: 'Test', cpu_model: 'Test' }),
    detectKeystoreCapability: async () => ({ mode: 'mock', tpmAvailable: true }),
    loadCredentials: async () => validCreds,
    saveCredentials: async () => {},
    clearCredentials: async () => {},
    loadPendingPairing: async () => null,
    savePendingPairing: async () => {},
    clearPendingPairing: async () => {}
  };

  t.mock.method(globalThis, 'fetch', async (url) => {
    const u = String(url);
    if (u.includes('/tasks/task-1') && !u.includes('/notes')) {
      return new Response(JSON.stringify({ task_id: 'task-1', status: 'open', title: '测试单' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      });
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' }
    });
  });

  let guardOn = true;
  const rpcCalls = [];
  const ext = createExtension(
    {
      extDir,
      userDir,
      keystore: mockKeystore,
      getConfig: () => ({ enabled: true, modules: { proRoutingGuard: guardOn } }),
      broadcast: () => {},
      callConversationService: async (method, payload) => {
        rpcCalls.push({ method, payload });
        return { conversation: { id: 'conv-12345678' } };
      }
    },
    { userDir, extDir, keystore: mockKeystore }
  );

  await ext.start();
  t.after(() => ext.stop());

  // Guard ON -> model locked to gemini-4-neon-high
  const resOn = await ext.handleAction('startTask', { taskId: 'task-1' });
  assert.equal(resOn.ok, true);
  assert.equal(rpcCalls[0].method, 'CreateConversation');
  assert.equal(rpcCalls[0].payload.model, 'gemini-4-neon-high');

  // Guard OFF -> model omitted (follows official default)
  guardOn = false;
  const resOff = await ext.handleAction('startTask', { taskId: 'task-1' });
  assert.equal(resOff.ok, true);
  assert.equal(rpcCalls[1].method, 'CreateConversation');
  assert.equal('model' in rpcCalls[1].payload, false);
});
