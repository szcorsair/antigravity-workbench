import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createExtensionHost, loadExtensionClientAssets } from '../core/daemon/extensions.mjs';
import { createQuotaClient } from '../core/daemon/quota-client.mjs';
import { applyStagedWorkspaceSync, copyUserTemplates } from '../core/installer/github-sync.mjs';
import { buildManifest, buildDistZip } from '../core/installer/manifest.mjs';

// 通用插槽测试固定为空白设备，避免读取开发机的协同配置和密钥库。
const originalEnv = process.env;
test.beforeEach(() => {
  process.env = { ...originalEnv, AG_COLLAB_IGNORE_LOCAL:'1' };
});
test.afterEach(() => { process.env = originalEnv; });

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-slot-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const userDir = path.join(root, 'user');
  function write(file, content) {
    const dest = path.join(root, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
    return dest;
  }
  return { root, userDir, write };
}

test('缺省和空目录均静默，无目录、缓存、绑定或脚本残留', async t => {
  const { root, userDir } = fixture(t);
  const logs = ['log', 'warn', 'error', 'info'].map(key => t.mock.method(console, key, () => {}));
  for (const exists of [false, true]) {
    if (exists) fs.mkdirSync(path.join(userDir, 'extensions'), { recursive: true });
    const before = fs.readdirSync(root, { recursive: true });
    const host = createExtensionHost({ userDir, cacheDir: path.join(root, 'cache') });
    await host.init();
    await host.start();
    assert.equal(host.hasExtensions(), false);
    assert.deepEqual(loadExtensionClientAssets({ userDir }), { cssText: '', scripts: [] });
    assert.equal((await host.handleAction('missing', 'read')).ok, false);
    await host.stop();
    assert.deepEqual(fs.readdirSync(root, { recursive: true }), before);
  }
  assert.ok(logs.every(log => log.mock.callCount() === 0));
});

test('扩展按目录名过滤，隔离加载、启停与动作错误，转发上下文', async t => {
  const { userDir, write } = fixture(t);
  const events = [];
  const opts = {
    userDir, cacheDir: path.join(userDir, 'cache'),
    quotaClient: { callConversationService: (...args) => args },
    getConfig: () => ({ enabled: true }),
    broadcast: (...args) => events.push(args)
  };
  write('user/extensions/Bad/runtime.js', 'throw 1');
  write('user/extensions/' + 'a'.repeat(49) + '/runtime.css', 'invalid');
  write('user/extensions/a/daemon.mjs', 'throw new Error("load")');
  write('user/extensions/b/daemon.mjs', 'export function createExtension(){ throw new Error("factory") }');
  write('user/extensions/c/daemon.mjs', 'export const createExtension = () => ({async start(){ throw Error("start") }})');
  write('user/extensions/d/daemon.mjs', 'export const createExtension = () => ({stop(){ throw Error("stop") }})');
  write('user/extensions/test_1-x/daemon.mjs', `
    export function createExtension(ctx) {
      return {
        start() { ctx.broadcast("start", ctx.getConfig().enabled) },
        async stop() { await Promise.resolve(); ctx.broadcast("stop", ctx.extId) },
        async handleAction(action, payload) {
          if (action === "fail") throw Error("failed");
          return ctx.callConversationService(action, payload, { timeoutMs: 1000 });
        }
      };
    }`);
  const host = createExtensionHost(opts);
  await host.init();
  assert.equal(host.hasExtensions(), true);
  await host.start();
  assert.deepEqual(events, [['test_1-x', 'start', true]]);
  assert.deepEqual(await host.handleAction('test_1-x', 'fail'), { ok: false, error: 'failed' });
  assert.deepEqual(await host.handleAction('test_1-x', 'Read', { n: 1 }),
    { ok: true, data: ['Read', { n: 1 }, { timeoutMs: 1000 }] });
  await host.stop();
  assert.equal(host.hasExtensions(), false);
  assert.deepEqual(events.at(-1), ['test_1-x', 'stop', 'test_1-x']);
  write('user/extensions/client/runtime.js', 'ctx.id = extId');
  write('user/extensions/client/runtime.css', '.sample {}');
  const assets = loadExtensionClientAssets({ userDir });
  assert.deepEqual(assets, { cssText: '.sample {}', scripts: [{ id: 'client', code: 'ctx.id = extId' }] });
  for (const mode of [{ safeMode: true }, { runOnce: true }]) {
    const isolated = createExtensionHost({ ...opts, ...mode });
    await isolated.init();
    await isolated.start();
    assert.equal(isolated.hasExtensions(), !mode.safeMode);
    assert.equal((await isolated.handleAction('test_1-x', 'Read')).ok, false);
    assert.equal(loadExtensionClientAssets({ userDir, ...mode }).scripts.length, mode.safeMode ? 0 : 1);
  }
  assert.equal(events.length, 2);
});

test('ConversationService 复用发现结果并固定服务路径', async () => {
  const server = { source: 'ls-daemon-json', port: 12345 };
  const client = createQuotaClient({
    discoverProcessesFn: async () => [{ pid: 123, ports: [server.port] }],
    resolveCredentialFn: async () => server,
    rpcFn: async (...args) => args
  });
  assert.deepEqual(await client.callConversationService('Read', {}, { timeoutMs: 800 }),
    [server, 'Read', {}, { timeoutMs: 800, servicePrefix: '/product.v1.ConversationService/' }]);
  await assert.rejects(client.callConversationService('../other', {}));
  client.stop();
});

test('热更新与覆盖模板保留本地扩展，发布包排除扩展', t => {
  const { root, write } = fixture(t);
  const staged = path.join(root, 'staged');
  const dest = path.join(root, 'dest');
  for (const name of ['install.mjs', 'package.json', 'core/daemon.mjs', 'user/config.json']) {
    write('staged/' + name, '{}');
  }
  const local = write('dest/user/extensions/sample/daemon.mjs', 'local');
  write('staged/user/extensions/sample/daemon.mjs', 'other');
  write('staged/user/extensions/extra/runtime.js', 'other');
  write('staged/user/company-collab.json', 'private');
  write('staged/user/.company-collab-test.tmp', 'private');
  write('staged/core/collab/runtime.js','public');
  buildManifest(staged);
  applyStagedWorkspaceSync(staged, dest);
  copyUserTemplates(path.join(staged, 'user'), path.join(dest, 'user'), true);
  assert.ok(!fs.existsSync(path.join(dest, 'user/company-collab.json')));
  assert.ok(!fs.existsSync(path.join(dest, 'user/.company-collab-test.tmp')));
  const privateFile = write('dest/user/company-collab.json','local-config');
  copyUserTemplates(path.join(staged, 'user'), path.join(dest, 'user'), true);
  assert.equal(fs.readFileSync(privateFile,'utf8'),'local-config');
  assert.equal(fs.readFileSync(local, 'utf8'), 'local');
  assert.deepEqual(fs.readdirSync(path.dirname(path.dirname(local))), ['sample']);
  if (process.platform !== 'win32') {
    const { zipPath } = buildDistZip(staged);
    const names = execFileSync('unzip', ['-Z1', zipPath], { encoding: 'utf8' });
    assert.match(names, /user\/config\.json/);
    assert.match(names, /core\/collab\/runtime\.js/);
    assert.doesNotMatch(names, /user\/(extensions|company-collab\.json|\.company-collab-)/);
  }
});

test('构建器追踪前端资源增删改，安全模式与禁用状态不注入', async t => {
  const { root, write } = fixture(t);
  for (const name of ['core/shared.mjs', 'core/daemon/paths.mjs', 'core/daemon/extensions.mjs', 'core/runtime/90-tail.js']) {
    write(name, fs.readFileSync(new URL('../' + name, import.meta.url)));
  }
  const { createBundleController } = await import(pathToFileURL(path.join(root, 'core/daemon/paths.mjs')));
  const ctrl = createBundleController();
  const refresh = () => {
    assert.ok(ctrl.rebuildBundleIfNeeded());
    return ctrl.getState();
  };
  const initial = refresh();
  assert.ok(initial.cachedInjectScript.includes('"extensions":[]'));
  const js = write('user/extensions/sample/runtime.js', 'ctx.id = extId');
  const css = write('user/extensions/sample/runtime.css', '.sample {}');
  const loaded = refresh();
  assert.ok(loaded.cachedInjectScript.includes('.sample {}'));
  assert.ok(loaded.cachedInjectScript.includes('ctx.id = extId'));
  assert.equal(ctrl.rebuildBundleIfNeeded(), false);
  fs.appendFileSync(js, ';ctx.n = 1');
  assert.notEqual(refresh().cachedPatchVersion, loaded.cachedPatchVersion);
  const safe = createBundleController({ safeMode: true });
  safe.rebuildBundleIfNeeded();
  assert.ok(!safe.getState().cachedInjectScript.includes('ctx.id = extId'));
  fs.unlinkSync(js);
  fs.unlinkSync(css);
  assert.equal(refresh().cachedPatchVersion, initial.cachedPatchVersion);
  write('user/config.json', '{"enabled":false}');
  write('user/extensions/sample/runtime.js', 'ctx.id = extId');
  assert.ok(!refresh().cachedInjectScript.includes('ctx.id = extId'));
});

test('core 静态扫描不含私网地址、私有样例词、业务菜单或凭据', () => {
  const core = new URL('../core/', import.meta.url);
  const forbidden = /\b(?:10|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.(?:\d{1,3}\.)?\d{1,3}\.\d{1,3}\b|PRIVATE_(?:COMPANY|BUSINESS|MENU|KEY)|内部专用|内网专用|企业专属|私有业务|业务菜单|-----BEGIN (?:RSA |EC )?PRIVATE KEY-----/i;
  for (const entry of fs.readdirSync(core, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    assert.ok(!forbidden.test(fs.readFileSync(file, 'utf8')), file);
  }
});

function renderTail(scripts, binding) {
  const tail = fs.readFileSync(new URL('../core/runtime/90-tail.js', import.meta.url), 'utf8');
  const page = vm.createContext({
    __AG_BOOT_PAYLOAD__: { extensions: scripts },
    PATCH_VERSION: 'test', DEFAULT_PRESET: '', MODULES: {}, THEME_VARS: {},
    IS_SWARM_PLUGIN_FRAME: false, document: { body: {}, documentElement: { removeAttribute() {} } }, __ag_cleanup_fns: [],
    restoreAllTranslations() {}, ensureStylesAtEndOfHead() {}
  });
  page.window = page;
  if (binding) page.__agExtCall = binding;
  vm.runInContext('((boot) => {\n' + tail, page);
  return page;
}

test('空插槽不注册前端回调，脚本独立执行，卸载清理订阅', async () => {
  const empty = renderTail([]);
  assert.equal(empty.__ag_on_ext_res, undefined);
  assert.equal(empty.__ag_on_ext_evt, undefined);
  assert.equal(empty.__ag_cleanup_fns.length, 0);
  const page = renderTail([
    { id: 'a', code: 'throw Error("test")' },
    { id: 'b', code: 'return Promise.reject(Error("test"))' },
    { id: 'c', code: 'ctx.id = extId' }
  ]);
  const ctx = page.__AG_CODEX_CTX__;
  assert.equal(ctx.id, 'c');
  assert.equal(ctx.navigateToConversation('x'), false);
  await assert.rejects(ctx.callExtension('c', 'read'), /unavailable/);
  const events = [];
  ctx.onExtensionEvent('c', () => { throw Error('test'); });
  const off = ctx.onExtensionEvent('c', (...args) => events.push(args));
  page.__ag_on_ext_evt('b', 'other', '1');
  page.__ag_on_ext_evt('c', 'first', '2');
  off();
  page.__ag_on_ext_evt('c', 'last', '3');
  assert.deepEqual(events, [['first', 2]]);
  for (const cleanup of page.__ag_cleanup_fns) cleanup();
  assert.equal(page.__ag_on_ext_res, undefined);
  assert.equal(page.__ag_on_ext_evt, undefined);
});

test('CDP 仅在存在扩展时绑定，动作回到原窗口，事件广播至宿主窗口', async t => {
  const { createCdpManager } = await import('../core/daemon/cdp-bridge.mjs');
  const { createBundleController } = await import('../core/daemon/paths.mjs');
  const { default: http } = await import('node:http');
  const { Readable } = await import('node:stream');
  const { write } = fixture(t);
  const portFile = write('DevToolsActivePort', '12345\n');
  const targets = ['a', 'b'].map(id => ({
    id, type: 'page', title: 'Antigravity', url: 'https://127.0.0.1:12345/c/' + id,
    webSocketDebuggerUrl: 'ws://127.0.0.1:12345/devtools/page/' + id
  }));
  t.mock.method(http, 'get', (_opts, cb) => {
    const stream = Readable.from([JSON.stringify(targets)]);
    cb(stream);
    return stream;
  });
  const original = globalThis.WebSocket;
  t.after(() => { globalThis.WebSocket = original; });
  const sockets = [];
  globalThis.WebSocket = class extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    bindings = [];
    constructor() {
      super();
      this.targetId = targets[sockets.length].id;
      sockets.push(this);
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    emit(payload) {
      this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(payload) }));
    }
    send(raw) {
      const { id, method, params } = JSON.parse(raw);
      if (method === 'Runtime.enable') {
        this.emit({ method: 'Runtime.executionContextCreated',
          params: { context: { id: 1, auxData: { frameId: this.targetId, isDefault: true } } } });
      }
      if (method === 'Runtime.addBinding') this.bindings.push(params.name);
      if (method === 'Runtime.evaluate' && params.expression.startsWith('window.__ag_on_ext_')) {
        vm.runInContext(params.expression, this.page);
      }
      queueMicrotask(() => this.emit({ id, result: { result: { value: true }, identifier: 'doc-' + id } }));
    }
    close() {
      this.readyState = 3;
      this.dispatchEvent(new Event('close'));
    }
  };
  const ctrl = createBundleController({ safeMode: true });
  const bundleCtrl = {
    ...ctrl,
    getState() {
      const state = ctrl.getState();
      return { ...state, activeConfig: { ...state.activeConfig,
        endpoints: [{ portFile, channel: 'stable' }], allowedOrigins: ['https://127.0.0.1'] } };
    }
  };
  for (const enabled of [false, true]) {
    sockets.length = 0;
    const extensionHost = {
      hasExtensions: () => enabled,
      handleAction: async (extId, action, payload) => ({ ok: true, data: [extId, action, payload] })
    };
    const manager = createCdpManager({ bundleCtrl, extensionHost,
      metricsReader: { parseConversationMetrics: () => null }, hasSqlite: () => false });
    try {
      await manager.sync();
      assert.equal(sockets.length, 2);
      const events = [];
      for (const ws of sockets) {
        assert.equal(ws.bindings.includes('__agExtCall'), enabled);
        if (!enabled) continue;
        ws.page = renderTail([], payload => ws.emit({
          method: 'Runtime.bindingCalled',
          params: { name: '__agExtCall', payload, executionContextId: 1 }
        }));
        ws.page.__AG_CODEX_CTX__.onExtensionEvent('test', (event, data) => events.push([event, data]));
      }
      if (enabled) {
        const reply = await sockets[0].page.__AG_CODEX_CTX__.callExtension('test', 'echo', 'a"b');
        assert.equal(JSON.stringify(reply), '["test","echo","a\\"b"]');
        await manager.broadcastExtensionEvent('test', 'notify', 3);
        assert.deepEqual(events, [['notify', 3], ['notify', 3]]);
      }
    } finally {
      manager.closeAll();
    }
  }
});

test('协同启动判定完成后重建注入包，启动失败时不留入口',async t=>{
  const {root,userDir,write} = fixture(t);
  for (const file of ['core/shared.mjs','core/daemon/paths.mjs','core/daemon/extensions.mjs','core/runtime/90-tail.js']) {
    write(file,fs.readFileSync(new URL('../'+file,import.meta.url)));
  }
  const source = new URL('../core/collab/',import.meta.url);
  fs.cpSync(source,path.join(root,'core/collab'),{recursive:true});
  const policy = collabEnabled => write('user/family-device.json',JSON.stringify({collabEnabled}));
  policy(false);
  const {createBundleController} = await import(pathToFileURL(path.join(root,'core/daemon/paths.mjs')));
  const {createExtensionHost} = await import(pathToFileURL(path.join(root,'core/daemon/extensions.mjs')));
  const host = createExtensionHost({userDir,broadcast(){}});
  t.after(()=>host.stop());
  const ctrl = createBundleController({collabStarted:host.collabStarted});
  const rebuild = ()=>{
    ctrl.rebuildBundleIfNeeded();
    return ctrl.getState().cachedInjectScript;
  };
  assert.doesNotMatch(rebuild(),/company-collab/);
  await host.init();
  await host.start();
  assert.deepEqual(await host.reconcileBuiltinCollab(),{changed:false,started:false});
  policy(true);
  assert.deepEqual(await host.reconcileBuiltinCollab(),{changed:true,started:true});
  const loaded = rebuild();
  assert.match(loaded,/"id":"company-collab"/);
  write('user/family-device.json',JSON.stringify({collabEnabled:true,collabSyncRules:false}));
  assert.deepEqual(await host.reconcileBuiltinCollab(),{changed:false,started:true});
  assert.equal((await host.handleAction('company-collab','getState')).data.collabSyncRules,false);
  assert.equal(rebuild(),loaded);
  policy(false);
  assert.deepEqual(await host.reconcileBuiltinCollab(),{changed:true,started:false});
  assert.doesNotMatch(rebuild(),/company-collab/);
  assert.equal((await host.handleAction('company-collab','getState')).ok,false);
  policy(true);
  assert.deepEqual(await Promise.all([host.reconcileBuiltinCollab(),host.reconcileBuiltinCollab()]),[
    {changed:true,started:true},{changed:false,started:true}
  ]);
  await host.stop();
  assert.doesNotMatch(rebuild(),/company-collab/);
  write('user/company-collab.json','{"serverUrl":"bad"}');
  await host.init();
  await host.start();
  assert.equal(host.hasExtensions(),false);
  assert.doesNotMatch(rebuild(),/company-collab/);
});
