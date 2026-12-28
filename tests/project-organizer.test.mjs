/**
 * tests/project-organizer.test.mjs — Project Categories, Hibernation & Conversation Listing Tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { normalizeProjectOrganizerConfig } from '../core/shared.mjs';
import { sanitizeConfigPatch } from '../core/daemon/paths.mjs';
import {
  parseConversationListResponse,
  createQuotaClient
} from '../core/daemon/quota-client.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

test('normalizeProjectOrganizerConfig validates fields, drops orphan categories, and preserves hibernation mapping', () => {
  const res = normalizeProjectOrganizerConfig({
    viewMode: 'hibernated',
    categories: [
      { id: 'cat_dev', name: '  开发工具  ', collapsed: true },
      { id: 'cat_dev', name: '重复ID应忽略' },
      { id: 'bad id with space', name: '非法ID' },
      { id: 'cat_empty', name: '   ' },
      { id: 'cat_ops', name: '运营内容', collapsed: false }
    ],
    hibernatedCategoryIds: ['cat_ops', 'cat_ops', 'cat_deleted', 'bad id!'],
    projectCategory: {
      'proj-1': 'cat_dev',
      'proj-2': 'cat_deleted',
      'proj-3': 'cat_ops'
    },
    projectOrder: ['proj-3', 'proj-1', 'proj-3', 'bad id!'],
    hibernatedProjectIds: ['proj-1', 'proj-1', 'invalid id!'],
    expandedProjectIds: ['proj-3'],
    uncategorizedCollapsed: true,
    projectNames: {
      'proj-1': 'Antigravity客户端功能',
      'bad id': 'ignored'
    }
  });

  assert.equal(res.viewMode, 'hibernated');
  assert.deepEqual(res.categories, [
    { id: 'cat_dev', name: '开发工具', collapsed: true },
    { id: 'cat_ops', name: '运营内容', collapsed: false }
  ]);
  assert.deepEqual(res.hibernatedCategoryIds, ['cat_ops']);
  assert.deepEqual(res.projectCategory, {
    'proj-1': 'cat_dev',
    'proj-3': 'cat_ops'
  });
  assert.deepEqual(res.projectOrder, ['proj-3', 'proj-1']);
  assert.deepEqual(res.hibernatedProjectIds, ['proj-1']);
  assert.deepEqual(res.expandedProjectIds, ['proj-3']);
  assert.equal(res.uncategorizedCollapsed, true);
  assert.deepEqual(res.projectNames, { 'proj-1': 'Antigravity客户端功能' });

  const fallback = normalizeProjectOrganizerConfig({ viewMode: 'bogus' });
  assert.equal(fallback.viewMode, 'categories');
  assert.deepEqual(fallback.categories, []);
});

test('sanitizeConfigPatch supports modules.projectOrganizer and projectOrganizer payload without clobbering sibling keys', () => {
  const base = {
    enabled: true,
    channel: 'stable',
    modules: { metrics: true, projectOrganizer: true }
  };
  const next = sanitizeConfigPatch(base, {
    modules: { projectOrganizer: false },
    projectOrganizer: {
      viewMode: 'categories',
      categories: [{ id: 'cat_1', name: '工具开发', collapsed: false }],
      projectCategory: { p1: 'cat_1' },
      hibernatedProjectIds: ['p2']
    }
  });
  assert.equal(next.channel, 'stable');
  assert.equal(next.modules.metrics, true);
  assert.equal(next.modules.projectOrganizer, false);
  assert.equal(next.projectOrganizer.categories.length, 1);
  assert.deepEqual(next.projectOrganizer.hibernatedProjectIds, ['p2']);
});

test('parseConversationListResponse and createQuotaClient.listConversations paginate, dedupe, and cache cleanly', async () => {
  const parsed = parseConversationListResponse({
    conversations: [
      {
        id: 'c1',
        metadata: { projectId: 'p1', createTime: '2026-12-01T00:00:00Z' },
        annotations: { title: '整理侧边栏', pinned: true },
        state: { summary: 'Fallback', runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-08T02:00:00Z' }
      },
      {
        id: 'c2',
        metadata: { projectId: 'p2', createTime: '2026-12-02T00:00:00Z' },
        annotations: {},
        state: { summary: '自动摘要', runState: 'RUN_STATE_IDLE', updateTime: '2026-12-07T00:00:00Z' }
      }
    ],
    nextPageToken: 'tok-2'
  });
  assert.equal(parsed.conversations.length, 2);
  assert.equal(parsed.conversations[0].title, '整理侧边栏');
  assert.equal(parsed.conversations[0].pinned, true);
  assert.equal(parsed.conversations[1].title, '自动摘要');
  assert.equal(parsed.nextPageToken, 'tok-2');

  let rpcCalls = 0;
  let now = 10000;
  const qc = createQuotaClient({
    discoverProcessesFn: async () => [{ pid: 999, commandLine: 'language_server_macos --subclient_type hub', ports: [61820] }],
    resolveCredentialFn: async () => ({ pid: 999, port: 61820, csrf: 'tok', lsVersion: '2.39.0', source: 'ls-daemon-json' }),
    probePortFn: async () => true,
    pidAliveFn: () => true,
    nowFn: () => now,
    rpcFn: async (_srv, method, body, opts) => {
      rpcCalls += 1;
      assert.equal(method, 'ListConversations');
      assert.equal(opts.servicePrefix, '/product.v1.ConversationService/');
      if (!body.pageToken) {
        if (rpcCalls === 7) {
          return {
            conversations: [{ id: 'c3' }, { id: 'c1', annotations: { title: '新版' } }],
            nextPageToken: 'page2'
          };
        }
        return {
          conversations: [
            { id: 'c1', metadata: { projectId: 'p1' }, annotations: { title: 'A' }, state: { updateTime: '2026-12-08T01:00:00Z' } }
          ],
          nextPageToken: 'page2'
        };
      }
      return {
        conversations: [
          { id: 'c1', metadata: { projectId: 'p1' }, annotations: { title: 'A-dup' }, state: { updateTime: '2026-12-08T01:00:00Z' } },
          { id: 'c2', metadata: { projectId: 'p2' }, annotations: { title: 'B' }, state: { updateTime: '2026-12-08T02:00:00Z' } }
        ]
      };
    }
  });

  const first = await qc.listConversations();
  assert.equal(first.ok, true);
  assert.equal(first.lsAvailable, true);
  assert.equal(first.conversations.length, 2);
  assert.equal(rpcCalls, 2);

  // Within 20000ms TTL -> cached
  now += 19999;
  const second = await qc.listConversations();
  assert.equal(second.conversations.length, 2);
  assert.equal(rpcCalls, 2);

  // Past 20000ms TTL -> cache expires and re-fetches
  now += 1;
  const expired = await qc.listConversations();
  assert.equal(expired.ok, true);
  assert.equal(expired.conversations.length, 2);
  assert.equal(rpcCalls, 4);

  // Forced refresh bypasses cache
  const third = await qc.listConversations({ force: true });
  assert.equal(third.ok, true);
  assert.equal(rpcCalls, 6);

  // 首页更新替换旧值，后页历史保留。归档查询不能污染活动缓存。
  const light = await qc.listConversations({ force: true, maxPages: 1 });
  assert.equal(rpcCalls, 7);
  assert.deepEqual(light.conversations.map(c => c.id), ['c3', 'c1', 'c2']);
  assert.equal(light.conversations[1].title, '新版');
  const archived = await qc.listConversations({ includeArchived: true, maxPages: 1 });
  assert.deepEqual(archived.conversations.map(c => c.id), ['c1']);
  assert.equal((await qc.listConversations({ maxPages: 1 })).conversations.length, 3);
  assert.equal(rpcCalls, 8);
  const [quick, full] = await Promise.all([
    qc.listConversations({ force: true, maxPages: 1 }),
    qc.listConversations({ force: true, maxPages: 4 })
  ]);
  assert.equal(quick.conversations.length, 3);
  assert.deepEqual(full.conversations.map(c => c.id), ['c1', 'c2']);
  assert.equal(rpcCalls, 11);
  qc.stop();
});

test('Project organizer runtime bundle executes cleanly in isolated VM without ReferenceError and cleans up on disable', () => {
  const runtimeDir = path.join(ROOT_DIR, 'core', 'runtime');
  const script = ['00-head.js', '20-theme-sync.js', '68-project-organizer.js', '90-tail.js']
    .map((f) => fs.readFileSync(path.join(runtimeDir, f), 'utf8'))
    .join('\n');

  const elementsById = new Map();
  const makeEl = (tag) => {
    const attrs = new Map();
    const el = {
      tagName: String(tag || 'DIV').toUpperCase(),
      id: '',
      children: [],
      parentElement: null,
      parentNode: null,
      textContent: '',
      innerHTML: '',
      scrollTop: 0,
      style: { removeProperty() {}, setProperty() {} },
      classList: { contains() { return false; }, toggle() {}, add() {}, remove() {} },
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k === 'id') {
          this.id = String(v);
          elementsById.set(this.id, this);
        }
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      hasAttribute(k) {
        return attrs.has(k);
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      appendChild(child) {
        child.parentElement = this;
        child.parentNode = this;
        if (child.id) elementsById.set(child.id, child);
        this.children.push(child);
        return child;
      },
      insertBefore(child, ref) {
        child.parentElement = this;
        child.parentNode = this;
        if (child.id) elementsById.set(child.id, child);
        const idx = this.children.indexOf(ref);
        if (idx >= 0) this.children.splice(idx, 0, child);
        else this.children.push(child);
        return child;
      },
      remove() {
        if (this.id && elementsById.get(this.id) === this) elementsById.delete(this.id);
        if (this.parentElement) {
          const idx = this.parentElement.children.indexOf(this);
          if (idx >= 0) this.parentElement.children.splice(idx, 1);
        }
        this.parentElement = null;
        this.parentNode = null;
      },
      addEventListener(type, fn) {
        if (!this._listeners) this._listeners = new Map();
        const arr = this._listeners.get(type) || [];
        arr.push(fn);
        this._listeners.set(type, arr);
      },
      dispatch(type, ev) {
        for (const fn of (this._listeners?.get(type) || [])) fn(ev);
      },
      removeEventListener() {},
      getBoundingClientRect() {
        return { left: 8, right: 80, top: 8, bottom: 36, width: 72, height: 28 };
      },
      querySelectorAll() {
        return [];
      },
      querySelector() {
        return null;
      },
      contains() {
        return false;
      }
    };
    return el;
  };

  const host = makeEl('div');
  const nativeList = makeEl('div');
  nativeList.setAttribute('data-testid', 'conversation-list-sidebar');
  nativeList.__reactFiber$test = {
    memoizedProps: {
      items: [
        { type: 'header', id: 'header-p1', label: 'Antigravity客户端功能', count: 5 },
        { type: 'header', id: 'header-p2', label: '电商运营', count: 3 }
      ]
    },
    return: null
  };
  host.appendChild(nativeList);

  const head = makeEl('head');
  const body = makeEl('body');
  body.appendChild(host);
  const docEl = makeEl('html');

  const doc = {
    head,
    body,
    documentElement: docEl,
    hidden: false,
    createElement: (tag) => makeEl(tag),
    getElementById: (id) => elementsById.get(id) || null,
    getElementsByTagName: (tag) => (tag === 'head' ? [head] : []),
    querySelector: (sel) => (sel === '[data-testid="conversation-list-sidebar"]' ? nativeList : null),
    querySelectorAll: (sel) => (sel === '[data-ag-po-host]' && host.hasAttribute('data-ag-po-host') ? [host] : []),
    addEventListener() {},
    removeEventListener() {},
    createTreeWalker: () => ({ nextNode: () => false })
  };

  const sandbox = {
    console,
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    navigator: { platform: 'MacIntel' },
    document: doc,
    location: { pathname: '/c/conv-1', search: '', protocol: 'https:', hostname: '127.0.0.1' },
    addEventListener() {},
    removeEventListener() {},
    __agGetProjectOrganizerData() {},
    __agSaveProjectOrganizerConfig() {}
  };
  sandbox.window = sandbox;
  sandbox.window.top = sandbox;

  const bootPayload = {
    version: '1.4.1-test',
    enabled: true,
    modules: { metrics: false, projectOrganizer: true },
    projectOrganizer: {
      viewMode: 'categories',
      categories: [{ id: 'cat_dev', name: '开发工具', collapsed: false }],
      projectCategory: { p1: 'cat_dev' },
      hibernatedProjectIds: ['p2'],
      expandedProjectIds: [],
      uncategorizedCollapsed: false,
      projectNames: {}
    }
  };

  const code = script.replace('})(__AG_BOOT_PAYLOAD__);', `})(${JSON.stringify(bootPayload)});`);
  vm.runInNewContext(code, sandbox);

  assert.ok(elementsById.get('ag-project-organizer-bar'), 'Toolbar should mount');
  assert.ok(elementsById.get('ag-project-organizer-body'), 'Organizer body should mount');
  assert.equal(host.getAttribute('data-ag-po-mode'), 'categories');
  assert.ok(elementsById.get('ag-project-organizer-body').innerHTML.includes('开发工具'));
  assert.ok(elementsById.get('ag-project-organizer-body').innerHTML.includes('Antigravity客户端功能'));
  assert.ok(!elementsById.get('ag-project-organizer-body').innerHTML.includes('电商运营'), 'Hibernated project must be hidden from categories view');
  assert.ok(elementsById.get('ag-project-organizer-bar').innerHTML.includes('id="ag-po-mode-btn"'), 'Mode dropdown button should render');
  const modeBtn = makeEl('button');
  modeBtn.closest = (sel) => (sel === '#ag-po-mode-btn' ? modeBtn : null);
  elementsById.get('ag-project-organizer-bar').dispatch('click', {
    target: modeBtn,
    preventDefault() {},
    stopPropagation() {}
  });
  assert.ok(elementsById.get('ag-po-menu')?.innerHTML.includes('>1<'), 'Hibernated badge count should show 1 inside mode dropdown');

  // Re-run with projectOrganizer disabled -> must restore native list cleanly
  const offCode = script.replace(
    '})(__AG_BOOT_PAYLOAD__);',
    `})(${JSON.stringify({ ...bootPayload, modules: { ...bootPayload.modules, projectOrganizer: false } })});`
  );
  vm.runInNewContext(offCode, sandbox);
  assert.equal(elementsById.get('ag-project-organizer-bar'), undefined);
  assert.equal(elementsById.get('ag-project-organizer-body'), undefined);
  assert.equal(host.hasAttribute('data-ag-po-host'), false);
});

test('Project organizer renders running/completed highlight states across category/project/conv and syncs immediately via live probe', async () => {
  const runtimeDir = path.join(ROOT_DIR, 'core', 'runtime');
  const script = ['00-head.js', '20-theme-sync.js', '68-project-organizer.js', '90-tail.js']
    .map((f) => fs.readFileSync(path.join(runtimeDir, f), 'utf8'))
    .join('\n');

  const elementsById = new Map();
  const makeEl = (tag) => {
    const attrs = new Map();
    return {
      tagName: String(tag || 'DIV').toUpperCase(),
      id: '',
      children: [],
      parentElement: null,
      parentNode: null,
      textContent: '',
      innerHTML: '',
      scrollTop: 0,
      style: { removeProperty() {}, setProperty() {} },
      classList: { contains() { return false; }, toggle() {}, add() {}, remove() {} },
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k === 'id') {
          this.id = String(v);
          elementsById.set(this.id, this);
        }
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      hasAttribute(k) {
        return attrs.has(k);
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      appendChild(child) {
        child.parentElement = this;
        child.parentNode = this;
        if (child.id) elementsById.set(child.id, child);
        this.children.push(child);
        return child;
      },
      insertBefore(child, ref) {
        child.parentElement = this;
        child.parentNode = this;
        if (child.id) elementsById.set(child.id, child);
        const idx = this.children.indexOf(ref);
        if (idx >= 0) this.children.splice(idx, 0, child);
        else this.children.push(child);
        return child;
      },
      remove() {
        if (this.id && elementsById.get(this.id) === this) elementsById.delete(this.id);
        if (this.parentElement) {
          const idx = this.parentElement.children.indexOf(this);
          if (idx >= 0) this.parentElement.children.splice(idx, 1);
        }
        this.parentElement = null;
        this.parentNode = null;
      },
      addEventListener(type, fn) {
        if (!this._listeners) this._listeners = new Map();
        const arr = this._listeners.get(type) || [];
        arr.push(fn);
        this._listeners.set(type, arr);
      },
      dispatch(type, ev) {
        for (const fn of (this._listeners?.get(type) || [])) fn(ev);
      },
      removeEventListener() {},
      getBoundingClientRect() {
        return { left: 8, right: 80, top: 8, bottom: 36, width: 72, height: 28 };
      },
      querySelectorAll() {
        return [];
      },
      querySelector() {
        return null;
      },
      contains() {
        return false;
      }
    };
  };

  const host = makeEl('div');
  const nativeList = makeEl('div');
  nativeList.setAttribute('data-testid', 'conversation-list-sidebar');
  nativeList.__reactFiber$test = {
    memoizedProps: {
      items: [
        { type: 'header', id: 'header-p1', label: 'Antigravity客户端功能', count: 2 },
        { type: 'header', id: 'header-p2', label: '电商运营', count: 1 }
      ]
    },
    return: null
  };
  host.appendChild(nativeList);

  const head = makeEl('head');
  const body = makeEl('body');
  body.appendChild(host);
  const docEl = makeEl('html');

  const doc = {
    head,
    body,
    documentElement: docEl,
    hidden: false,
    createElement: (tag) => makeEl(tag),
    getElementById: (id) => elementsById.get(id) || null,
    getElementsByTagName: (tag) => (tag === 'head' ? [head] : []),
    querySelector: (sel) => (sel === '[data-testid="conversation-list-sidebar"]' ? nativeList : null),
    querySelectorAll: (sel) => (sel === '[data-ag-po-host]' && host.hasAttribute('data-ag-po-host') ? [host] : []),
    addEventListener() {},
    removeEventListener() {},
    createTreeWalker: () => ({ nextNode: () => false })
  };

  const intervals = [];
  let liveState = { matched: true, hasProvider: true, hasTrajectory: true, effRunStatus: 2, execCase: '', stopBtnActive: true };
  let lastReqId = '';

  const sandbox = {
    console,
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: (fn, ms) => {
      intervals.push({ fn, ms });
      return intervals.length;
    },
    clearInterval() {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    navigator: { platform: 'MacIntel' },
    document: doc,
    location: { pathname: '/c/conv-active', search: '', protocol: 'https:', hostname: '127.0.0.1' },
    addEventListener() {},
    removeEventListener() {},
    readLiveCascadeRuntimeState: () => liveState,
    __agGetProjectOrganizerData(raw) {
      const parsed = JSON.parse(raw);
      lastReqId = parsed.reqId;
    },
    __agSaveProjectOrganizerConfig() {}
  };
  sandbox.window = sandbox;
  sandbox.window.top = sandbox;

  const bootPayload = {
    version: '1.4.1-test',
    enabled: true,
    modules: { metrics: false, projectOrganizer: true },
    projectOrganizer: {
      viewMode: 'categories',
      categories: [
        { id: 'cat_dev', name: '工具软件', collapsed: false },
        { id: 'cat_biz', name: '电商业务', collapsed: true }
      ],
      projectCategory: { p1: 'cat_dev', p2: 'cat_biz' },
      hibernatedProjectIds: [],
      expandedProjectIds: ['p1'],
      uncategorizedCollapsed: false,
      projectNames: {}
    }
  };

  const code = script.replace('})(__AG_BOOT_PAYLOAD__);', `})(${JSON.stringify(bootPayload)});`);
  vm.runInNewContext(code, sandbox);

  // Feed initial LS conversations: conv-active (p1) running, conv-bg (p2) running
  assert.ok(lastReqId);
  sandbox.__ag_on_project_organizer_data(lastReqId, {
    ok: true,
    lsAvailable: true,
    conversations: [
      { id: 'conv-active', projectId: 'p1', title: '当前对话', runState: 'RUN_STATE_RUNNING', updateTimeMs: Date.now() },
      { id: 'conv-bg', projectId: 'p2', title: '后台任务', runState: 'RUN_STATE_RUNNING', updateTimeMs: Date.now() - 1000 }
    ]
  });
  await Promise.resolve();
  await Promise.resolve();

  const bodyHtmlRunning = elementsById.get('ag-project-organizer-body').innerHTML;
  assert.ok(bodyHtmlRunning.includes('data-run-state="running"'), 'Should render running state attribute');
  assert.ok(bodyHtmlRunning.includes('运行中'), 'Should display 运行中 status label');

  // Even while LS still reports RUN_STATE_RUNNING, live probe detects active conversation stopped -> immediate completed state
  liveState = { matched: true, hasProvider: true, hasTrajectory: true, effRunStatus: 1, execCase: '', stopBtnActive: false };
  const jobs = intervals.filter(j => j.ms === 1000);
  assert.equal(jobs.length, 2, '路由与实时探测均每秒触发');
  doc.hidden = true;
  for (const job of jobs) job.fn();
  assert.equal(elementsById.get('ag-project-organizer-body').innerHTML, bodyHtmlRunning);
  doc.hidden = false;
  for (const job of jobs) job.fn();

  const bodyHtmlDoneActive = elementsById.get('ag-project-organizer-body').innerHTML;
  assert.ok(bodyHtmlDoneActive.includes('data-conv-id="conv-active" data-active="1" data-run-state="completed"'), 'Active conv should flip to completed immediately via live probe');
  assert.ok(bodyHtmlDoneActive.includes('已完成'), 'Should display 已完成 status label');

  // Background conversation finishes in LS -> collapsed category should bubble up completed highlight state
  assert.ok(lastReqId);
  sandbox.__ag_on_project_organizer_data(lastReqId, {
    ok: true,
    lsAvailable: true,
    conversations: [
      { id: 'conv-active', projectId: 'p1', title: '当前对话', runState: 'RUN_STATE_IDLE', updateTimeMs: Date.now() },
      { id: 'conv-bg', projectId: 'p2', title: '后台任务', runState: 'RUN_STATE_IDLE', updateTimeMs: Date.now() }
    ]
  });
  await Promise.resolve();
  await Promise.resolve();
  const bodyHtmlDoneBg = elementsById.get('ag-project-organizer-body').innerHTML;
  assert.ok(
    bodyHtmlDoneBg.includes('data-cat-toggle="cat_biz" data-open="0" data-run-state="completed"'),
    'Collapsed category with completed background conversation should show completed highlight state'
  );
});

test('Project organizer project menu wires native Project Settings, Reveal in Finder, capability guards, and fallbacks', () => {
  const runtimeDir = path.join(ROOT_DIR, 'core', 'runtime');
  const script = ['00-head.js', '20-theme-sync.js', '68-project-organizer.js', '90-tail.js']
    .map((f) => fs.readFileSync(path.join(runtimeDir, f), 'utf8'))
    .join('\n');

  const elementsById = new Map();
  const makeEl = (tag) => {
    const attrs = new Map();
    const listeners = new Map();
    return {
      tagName: String(tag || 'DIV').toUpperCase(),
      id: '',
      children: [],
      parentElement: null,
      parentNode: null,
      textContent: '',
      innerHTML: '',
      scrollTop: 0,
      offsetWidth: 200,
      offsetHeight: 180,
      style: { removeProperty() {}, setProperty() {} },
      classList: { contains() { return false; }, toggle() {}, add() {}, remove() {} },
      getBoundingClientRect() {
        return { left: 20, right: 220, top: 40, bottom: 68, width: 200, height: 28 };
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k === 'id') {
          this.id = String(v);
          elementsById.set(this.id, this);
        }
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      hasAttribute(k) {
        return attrs.has(k);
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      appendChild(child) {
        child.parentElement = this;
        child.parentNode = this;
        if (child.id) elementsById.set(child.id, child);
        this.children.push(child);
        return child;
      },
      insertBefore(child, ref) {
        child.parentElement = this;
        child.parentNode = this;
        if (child.id) elementsById.set(child.id, child);
        const idx = this.children.indexOf(ref);
        if (idx >= 0) this.children.splice(idx, 0, child);
        else this.children.push(child);
        return child;
      },
      remove() {
        if (this.id && elementsById.get(this.id) === this) elementsById.delete(this.id);
        if (this.parentElement) {
          const idx = this.parentElement.children.indexOf(this);
          if (idx >= 0) this.parentElement.children.splice(idx, 1);
        }
        this.parentElement = null;
        this.parentNode = null;
      },
      addEventListener(type, fn) {
        const arr = listeners.get(type) || [];
        arr.push(fn);
        listeners.set(type, arr);
      },
      removeEventListener(type, fn) {
        const arr = listeners.get(type) || [];
        listeners.set(
          type,
          arr.filter((f) => f !== fn)
        );
      },
      dispatch(type, ev) {
        const arr = listeners.get(type) || [];
        for (const fn of arr) fn(ev);
      },
      querySelectorAll() {
        return [];
      },
      querySelector() {
        return null;
      },
      contains() {
        return false;
      }
    };
  };

  const navCalls = [];
  const enrichedIds = [];
  const revealedUris = [];
  const assignedUrls = [];

  const projectStates = {
    'p-local': {
      project: { id: 'p-local', name: '本地项目', backendType: 0, isWorkspaceOnly: false }
    },
    'p-pms-fallback': {
      project: {
        id: 'p-pms-fallback',
        name: '中文目录项目',
        backendType: 0,
        isWorkspaceOnly: false,
        projectResources: {
          resources: [
            { type: { case: 'folderUri', value: 'file:///Users/demo/Dev/电商运营' } },
            { type: { case: 'gitFolder', value: { folderUri: '/Users/demo/Dev/repo #1' } } }
          ]
        }
      }
    },
    'p-virtual': {
      project: { id: 'p-virtual', name: '无本地目录项目', backendType: 0, isWorkspaceOnly: false, projectResources: { resources: [] } }
    },
    'p-ws-only': {
      project: { id: 'p-ws-only', name: '仅工作区项目', backendType: 0, isWorkspaceOnly: true }
    },
    'p-cloud': {
      project: { id: 'p-cloud', name: '云端项目', backendType: 3, isWorkspaceOnly: false },
      isPlaceholder: false
    },
    'p-hidden': {
      project: { id: 'p-hidden', name: '隐藏操作项目', backendType: 0, isWorkspaceOnly: false }
    }
  };

  const mockRouter = {
    navigate(opts) {
      navCalls.push(opts);
    },
    buildLocation() {
      return {};
    }
  };
  const mockPms = {
    enrichProject(id) {
      enrichedIds.push(id);
    },
    getProjectStateProvider(id) {
      return { getState: () => projectStates[id] || null };
    },
    projectsStateProvider: {
      getState: () => Object.values(projectStates)
    }
  };
  const mockStore = {
    getState: () => ({
      sidebarProjects: [
        {
          id: 'p-local',
          name: '本地项目',
          folderUris: [
            'file:///Users/demo/Workspace/app-a',
            'file:///Users/demo/Workspace/app-b',
            'file:///Users/demo/Workspace/app-a'
          ]
        },
        { id: 'p-virtual', name: '无本地目录项目', folderUris: [] },
        { id: 'p-ws-only', name: '仅工作区项目', folderUris: ['file:///Users/demo/ws-only'] },
        { id: 'p-cloud', name: '云端项目', folderUris: ['file:///Users/demo/cloud-ignored'] },
        { id: 'p-hidden', name: '隐藏操作项目', folderUris: ['file:///Users/demo/hidden'] }
      ]
    })
  };
  let allowRegistryReveal = true;
  const mockFeatureRegistry = {
    runtimeEnvironment: { platform: 'macos' },
    get(key) {
      if (key === 'electronNativeFeature') {
        return allowRegistryReveal
          ? {
              revealInFilePicker: (uri) => {
                revealedUris.push(uri);
                return Promise.resolve();
              }
            }
          : {};
      }
      if (key === 'conversationLocations') {
        return {
          locationIdForProject: (pid) => (pid === 'p-hidden' ? 'loc-restricted' : 'local'),
          locationsProvider: {
            getState: () => [
              { id: 'local', availability: 'online', hiddenProjectActions: [] },
              { id: 'loc-restricted', availability: 'online', hiddenProjectActions: ['settings', 'reveal'] }
            ]
          }
        };
      }
      return null;
    }
  };

  const host = makeEl('div');
  const nativeList = makeEl('div');
  nativeList.setAttribute('data-testid', 'conversation-list-sidebar');
  nativeList.__reactFiber$test = {
    memoizedProps: {
      items: Object.keys(projectStates).map((id) => ({
        type: 'header',
        id: 'header-' + id,
        label: projectStates[id].project.name,
        count: 1
      }))
    },
    dependencies: {
      firstContext: {
        memoizedValue: mockRouter,
        next: {
          memoizedValue: { core: { projectManagementService: mockPms } },
          next: {
            memoizedValue: { store: mockStore },
            next: {
              memoizedValue: mockFeatureRegistry,
              next: null
            }
          }
        }
      }
    },
    return: null
  };
  host.appendChild(nativeList);

  const head = makeEl('head');
  const body = makeEl('body');
  body.appendChild(host);
  const docEl = makeEl('html');

  const doc = {
    head,
    body,
    documentElement: docEl,
    hidden: false,
    createElement: (tag) => makeEl(tag),
    getElementById: (id) => elementsById.get(id) || null,
    getElementsByTagName: (tag) => (tag === 'head' ? [head] : []),
    querySelector: (sel) => (sel === '[data-testid="conversation-list-sidebar"]' ? nativeList : null),
    querySelectorAll: (sel) => (sel === '[data-ag-po-host]' && host.hasAttribute('data-ag-po-host') ? [host] : []),
    addEventListener() {},
    removeEventListener() {},
    createTreeWalker: () => ({ nextNode: () => false })
  };

  const sandbox = {
    console,
    URL,
    URLSearchParams,
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    navigator: { platform: 'MacIntel' },
    document: doc,
    location: {
      pathname: '/c/conv-1',
      search: '?tab=x&settingsScreen=General&settingsSection=sec1&settingsLocationId=loc0',
      hash: '',
      protocol: 'https:',
      hostname: '127.0.0.1',
      assign(url) {
        assignedUrls.push(url);
      }
    },
    addEventListener() {},
    removeEventListener() {},
    __agGetProjectOrganizerData() {},
    __agSaveProjectOrganizerConfig() {}
  };
  sandbox.window = sandbox;
  sandbox.window.top = sandbox;

  const bootPayload = {
    version: '1.4.1-test',
    enabled: true,
    modules: { metrics: false, projectOrganizer: true },
    projectOrganizer: {
      viewMode: 'categories',
      categories: [{ id: 'cat_dev', name: '开发', collapsed: false }],
      projectCategory: { 'p-local': 'cat_dev' },
      hibernatedProjectIds: [],
      expandedProjectIds: [],
      uncategorizedCollapsed: false,
      projectNames: {}
    }
  };

  const code = script.replace('})(__AG_BOOT_PAYLOAD__);', `})(${JSON.stringify(bootPayload)});`);
  vm.runInNewContext(code, sandbox);

  const organizerBody = elementsById.get('ag-project-organizer-body');
  assert.ok(organizerBody.innerHTML.includes('title="项目操作"'), 'Project menu button should have updated title');

  const openMenuFor = (pid) => {
    const rowEl = makeEl('div');
    const menuBtn = makeEl('button');
    menuBtn.setAttribute('data-proj-menu', pid);
    menuBtn.closest = (sel) => {
      if (sel === '[data-proj-menu]') return menuBtn;
      if (sel === '.ag-po-proj-head') return rowEl;
      return null;
    };
    organizerBody.dispatch('click', {
      target: menuBtn,
      preventDefault() {},
      stopPropagation() {}
    });
    return elementsById.get('ag-po-menu');
  };

  const clickMenuAction = (menu, act) => {
    const btn = makeEl('button');
    btn.setAttribute('data-act', act);
    btn.closest = (sel) => (sel === '[data-act]' ? btn : null);
    menu.dispatch('click', {
      target: btn,
      stopPropagation() {}
    });
  };

  // 1) Local project: both Project Settings & Reveal in Finder should appear and work natively
  const localMenu = openMenuFor('p-local');
  assert.ok(localMenu, 'Menu should open for local project');
  assert.ok(localMenu.innerHTML.includes('data-act="project-settings"'), 'Local project menu should include Project Settings');
  assert.ok(localMenu.innerHTML.includes('项目设置'));
  assert.ok(localMenu.innerHTML.includes('data-act="reveal-finder"'), 'Local project menu should include Reveal in Finder');
  assert.ok(localMenu.innerHTML.includes('在访达中显示'));

  clickMenuAction(localMenu, 'project-settings');
  assert.deepEqual(enrichedIds, ['p-local'], 'Should call enrichProject before navigating to project settings');
  assert.equal(navCalls.length, 1);
  assert.equal(navCalls[0].unsafeRelative, 'path');
  const nextSearch = navCalls[0].search({
    tab: 'x',
    settingsScreen: 'General',
    settingsSection: 'sec1',
    settingsLocationId: 'loc0'
  });
  assert.deepEqual({ ...nextSearch }, {
    tab: 'x',
    settingsOpen: true,
    settingsProjectId: 'p-local'
  });

  const localMenu2 = openMenuFor('p-local');
  clickMenuAction(localMenu2, 'reveal-finder');
  assert.deepEqual(revealedUris, [
    'file:///Users/demo/Workspace/app-a',
    'file:///Users/demo/Workspace/app-b'
  ]);

  // 2) Fallback to projectManagementService projectResources + URI encoding for Chinese & POSIX paths
  revealedUris.length = 0;
  const pmsMenu = openMenuFor('p-pms-fallback');
  assert.ok(pmsMenu.innerHTML.includes('data-act="reveal-finder"'));
  clickMenuAction(pmsMenu, 'reveal-finder');
  assert.deepEqual(revealedUris, [
    'file:///Users/demo/Dev/%E7%94%B5%E5%95%86%E8%BF%90%E8%90%A5',
    'file:///Users/demo/Dev/repo%20%231'
  ]);

  // 3) Virtual project without folders: shows Project Settings, omits Reveal in Finder
  const virtualMenu = openMenuFor('p-virtual');
  assert.ok(virtualMenu.innerHTML.includes('data-act="project-settings"'));
  assert.ok(!virtualMenu.innerHTML.includes('data-act="reveal-finder"'));

  // 4) Workspace-only project: omits Project Settings, keeps Reveal in Finder
  const wsMenu = openMenuFor('p-ws-only');
  assert.ok(!wsMenu.innerHTML.includes('data-act="project-settings"'));
  assert.ok(wsMenu.innerHTML.includes('data-act="reveal-finder"'));

  // 5) Cloud project (backendType === 3) and restricted location: omit both native actions
  const cloudMenu = openMenuFor('p-cloud');
  assert.ok(!cloudMenu.innerHTML.includes('data-act="project-settings"'));
  assert.ok(!cloudMenu.innerHTML.includes('data-act="reveal-finder"'));

  const hiddenMenu = openMenuFor('p-hidden');
  assert.ok(!hiddenMenu.innerHTML.includes('data-act="project-settings"'));
  assert.ok(!hiddenMenu.innerHTML.includes('data-act="reveal-finder"'));

  // 6) SSH remote without registry reveal disables electronNative.revealInFilePicker fallback
  allowRegistryReveal = false;
  sandbox.electronNative = {
    revealInFilePicker: (uri) => {
      revealedUris.push(uri);
      return Promise.resolve();
    }
  };
  sandbox.sshRemote = { kind: 'ssh' };
  const sshMenu = openMenuFor('p-local');
  assert.ok(!sshMenu.innerHTML.includes('data-act="reveal-finder"'), 'SSH remote should hide local Reveal in Finder');

  // Local window.electronNative fallback works when not SSH
  sandbox.sshRemote = { kind: 'local' };
  revealedUris.length = 0;
  openMenuFor('p-local'); // toggle closed from previous p-local menu
  const fallbackRevealMenu = openMenuFor('p-local');
  assert.ok(fallbackRevealMenu.innerHTML.includes('data-act="reveal-finder"'));
  clickMenuAction(fallbackRevealMenu, 'reveal-finder');
  assert.deepEqual(revealedUris, [
    'file:///Users/demo/Workspace/app-a',
    'file:///Users/demo/Workspace/app-b'
  ]);

  // 7) Router-less fallback updates window.location.assign cleanly
  mockRouter.navigate = () => {
    throw new Error('router unavailable');
  };
  const fallbackSettingsMenu = openMenuFor('p-local');
  clickMenuAction(fallbackSettingsMenu, 'project-settings');
  assert.equal(assignedUrls.length, 1);
  assert.equal(assignedUrls[0], '/c/conv-1?tab=x&settingsOpen=true&settingsProjectId=p-local');
});

test('Project organizer renders mixed running/completed category badge, acknowledges completed conv on click, and respects hidden-tab hold', async () => {
  const runtimeDir = path.join(ROOT_DIR, 'core', 'runtime');
  const script = ['00-head.js', '20-theme-sync.js', '68-project-organizer.js', '90-tail.js']
    .map((f) => fs.readFileSync(path.join(runtimeDir, f), 'utf8'))
    .join('\n');

  const elementsById = new Map();
  const docListeners = new Map();
  const makeEl = (tag) => {
    const attrs = new Map();
    const listeners = new Map();
    return {
      tagName: String(tag || 'DIV').toUpperCase(),
      id: '',
      children: [],
      parentElement: null,
      parentNode: null,
      textContent: '',
      innerHTML: '',
      scrollTop: 0,
      style: { removeProperty() {}, setProperty() {} },
      classList: { contains() { return false; }, toggle() {}, add() {}, remove() {} },
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k === 'id') {
          this.id = String(v);
          elementsById.set(this.id, this);
        }
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      hasAttribute(k) {
        return attrs.has(k);
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      appendChild(child) {
        child.parentElement = this;
        child.parentNode = this;
        if (child.id) elementsById.set(child.id, child);
        this.children.push(child);
        return child;
      },
      insertBefore(child, ref) {
        child.parentElement = this;
        child.parentNode = this;
        if (child.id) elementsById.set(child.id, child);
        const idx = this.children.indexOf(ref);
        if (idx >= 0) this.children.splice(idx, 0, child);
        else this.children.push(child);
        return child;
      },
      remove() {
        if (this.id && elementsById.get(this.id) === this) elementsById.delete(this.id);
        this.parentElement = null;
        this.parentNode = null;
      },
      addEventListener(type, fn) {
        const arr = listeners.get(type) || [];
        arr.push(fn);
        listeners.set(type, arr);
      },
      removeEventListener() {},
      dispatch(type, ev) {
        for (const fn of listeners.get(type) || []) fn(ev);
      },
      querySelectorAll() {
        return [];
      },
      querySelector() {
        return null;
      },
      contains() {
        return false;
      }
    };
  };

  const host = makeEl('div');
  const nativeList = makeEl('div');
  nativeList.setAttribute('data-testid', 'conversation-list-sidebar');
  nativeList.__reactFiber$test = {
    memoizedProps: {
      items: [
        { type: 'header', id: 'header-p1', label: '项目A', count: 2 },
        { type: 'header', id: 'header-p2', label: '项目B', count: 1 }
      ]
    },
    return: null
  };
  host.appendChild(nativeList);

  const head = makeEl('head');
  const body = makeEl('body');
  body.appendChild(host);
  const docEl = makeEl('html');

  const doc = {
    head,
    body,
    documentElement: docEl,
    hidden: false,
    createElement: (tag) => makeEl(tag),
    getElementById: (id) => elementsById.get(id) || null,
    getElementsByTagName: (tag) => (tag === 'head' ? [head] : []),
    querySelector: (sel) => (sel === '[data-testid="conversation-list-sidebar"]' ? nativeList : null),
    querySelectorAll: (sel) => (sel === '[data-ag-po-host]' && host.hasAttribute('data-ag-po-host') ? [host] : []),
    addEventListener(type, fn) {
      const arr = docListeners.get(type) || [];
      arr.push(fn);
      docListeners.set(type, arr);
    },
    removeEventListener() {},
    createTreeWalker: () => ({ nextNode: () => false })
  };

  let lastReqId = '';
  const sandbox = {
    console,
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: () => 1,
    clearInterval() {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    navigator: { platform: 'MacIntel' },
    document: doc,
    location: { pathname: '/c/conv-other', search: '', protocol: 'https:', hostname: '127.0.0.1', assign() {} },
    addEventListener() {},
    removeEventListener() {},
    __agGetProjectOrganizerData(raw) {
      lastReqId = JSON.parse(raw).reqId;
    },
    __agSaveProjectOrganizerConfig() {}
  };
  sandbox.window = sandbox;
  sandbox.window.top = sandbox;

  const bootPayload = {
    version: '1.4.1-test',
    enabled: true,
    modules: { metrics: false, projectOrganizer: true },
    projectOrganizer: {
      viewMode: 'categories',
      categories: [{ id: 'cat_mix', name: '混合分类', collapsed: false }],
      projectCategory: { p1: 'cat_mix', p2: 'cat_mix' },
      hibernatedProjectIds: [],
      expandedProjectIds: ['p1', 'p2'],
      uncategorizedCollapsed: false,
      projectNames: {}
    }
  };

  const code = script.replace('})(__AG_BOOT_PAYLOAD__);', `})(${JSON.stringify(bootPayload)});`);
  vm.runInNewContext(code, sandbox);

  const organizerBar = elementsById.get('ag-project-organizer-bar');
  const triggerRefresh = () => {
    lastReqId = '';
    const refBtn = makeEl('button');
    refBtn.id = 'ag-po-refresh-btn';
    refBtn.closest = (sel) => (sel === '#ag-po-refresh-btn' ? refBtn : null);
    organizerBar.dispatch('click', {
      target: refBtn,
      preventDefault() {},
      stopPropagation() {}
    });
    assert.ok(lastReqId, 'Refresh button should trigger __agGetProjectOrganizerData');
  };

  // Both c1 (p1) and c2 (p2) start running
  sandbox.__ag_on_project_organizer_data(lastReqId, {
    ok: true,
    lsAvailable: true,
    conversations: [
      { id: 'c1', projectId: 'p1', title: '任务1', runState: 'RUN_STATE_RUNNING', updateTimeMs: Date.now() - 2000 },
      { id: 'c2', projectId: 'p2', title: '任务2', runState: 'RUN_STATE_RUNNING', updateTimeMs: Date.now() - 1000 }
    ]
  });
  await Promise.resolve();
  await Promise.resolve();

  // c2 finishes while c1 is still running -> category shows mixed "1跑·1完", project order stays fixed (no jumping)
  triggerRefresh();
  sandbox.__ag_on_project_organizer_data(lastReqId, {
    ok: true,
    lsAvailable: true,
    conversations: [
      { id: 'c1', projectId: 'p1', title: '任务1', runState: 'RUN_STATE_RUNNING', updateTimeMs: Date.now() - 2000 },
      { id: 'c2', projectId: 'p2', title: '任务2', runState: 'RUN_STATE_IDLE', updateTimeMs: Date.now() }
    ]
  });
  await Promise.resolve();
  await Promise.resolve();

  const organizerBody = elementsById.get('ag-project-organizer-body');
  assert.ok(organizerBody.innerHTML.includes('1跑·1完'), 'Category header should summarize mixed running and completed counts');
  assert.ok(
    organizerBody.innerHTML.indexOf('data-project-id="p1"') < organizerBody.innerHTML.indexOf('data-project-id="p2"'),
    'Project order should remain fixed in its seeded order'
  );

  // Clicking completed conversation c2 acknowledges and clears its unread completed state
  const convLink = makeEl('a');
  convLink.setAttribute('data-conv-id', 'c2');
  convLink.closest = (sel) => (sel === '[data-conv-id]' ? convLink : null);
  organizerBody.dispatch('click', {
    target: convLink,
    preventDefault() {},
    stopPropagation() {}
  });
  assert.equal(sandbox.__ag_po_runtime_state.completed.c2, undefined, 'Clicking unread completed conv should clear completed badge');
  assert.ok(!organizerBody.innerHTML.includes('1跑·1完'), 'Mixed badge should clear after acknowledging completed conv');

  // Active conv finishes while window is hidden -> persists completed (dismissAt=0) until window becomes visible (5s hold)
  sandbox.location.pathname = '/c/c1';
  doc.hidden = true;
  triggerRefresh();
  sandbox.__ag_on_project_organizer_data(lastReqId, {
    ok: true,
    lsAvailable: true,
    conversations: [
      { id: 'c1', projectId: 'p1', title: '任务1', runState: 'RUN_STATE_IDLE', updateTimeMs: Date.now() },
      { id: 'c2', projectId: 'p2', title: '任务2', runState: 'RUN_STATE_IDLE', updateTimeMs: Date.now() }
    ]
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.ok(sandbox.__ag_po_runtime_state.completed.c1, 'Completed state should be recorded while hidden');
  assert.equal(sandbox.__ag_po_runtime_state.completed.c1.dismissAt, 0, 'Hidden-tab completion should stay unread until visible');

  doc.hidden = false;
  for (const fn of docListeners.get('visibilitychange') || []) fn();
  assert.ok(
    sandbox.__ag_po_runtime_state.completed.c1 && sandbox.__ag_po_runtime_state.completed.c1.dismissAt > Date.now(),
    'Becoming visible should convert active completed conv to timed hold'
  );
});

async function createOrganizerMenuFixture(config = {}, { cloudProjectOrganizer, localStorage, storageReady = true, pmsReady = true, mounted = true, running = true } = {}) {
  const runtimeDir = path.join(ROOT_DIR, 'core', 'runtime');
  const script = ['00-head.js', '20-theme-sync.js', '68-project-organizer.js', '90-tail.js']
    .map((f) => fs.readFileSync(path.join(runtimeDir, f), 'utf8'))
    .join('\n');

  const elementsById = new Map();
  const makeEl = (tag) => {
    const attrs = new Map();
    const listeners = new Map();
    return {
      tagName: String(tag || 'DIV').toUpperCase(),
      id: '',
      value: '',
      disabled: false,
      children: [],
      parentElement: null,
      parentNode: null,
      textContent: '',
      innerHTML: '',
      scrollTop: 0,
      offsetWidth: 200,
      offsetHeight: 220,
      style: { removeProperty() {}, setProperty() {} },
      classList: { contains() { return false; }, toggle() {}, add() {}, remove() {} },
      getBoundingClientRect() {
        return { left: 20, right: 220, top: 40, bottom: 68, width: 200, height: 28 };
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k === 'id') {
          this.id = String(v);
          elementsById.set(this.id, this);
        }
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      hasAttribute(k) {
        return attrs.has(k);
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      appendChild(child) {
        child.parentElement = this;
        child.parentNode = this;
        if (child.id) elementsById.set(child.id, child);
        this.children.push(child);
        return child;
      },
      insertBefore(child, ref) {
        child.parentElement = this;
        child.parentNode = this;
        if (child.id) elementsById.set(child.id, child);
        const idx = this.children.indexOf(ref);
        if (idx >= 0) this.children.splice(idx, 0, child);
        else this.children.push(child);
        return child;
      },
      remove() {
        if (this.id && elementsById.get(this.id) === this) elementsById.delete(this.id);
        if (this.parentElement) {
          const idx = this.parentElement.children.indexOf(this);
          if (idx >= 0) this.parentElement.children.splice(idx, 1);
        }
        this.parentElement = null;
        this.parentNode = null;
      },
      addEventListener(type, fn) {
        const arr = listeners.get(type) || [];
        arr.push(fn);
        listeners.set(type, arr);
      },
      removeEventListener() {},
      dispatch(type, ev) {
        for (const fn of listeners.get(type) || []) fn(ev);
      },
      querySelectorAll() {
        return [];
      },
      querySelector() {
        return null;
      },
      contains() {
        return false;
      },
      focus() {},
      select() {}
    };
  };

  const navCalls = [];
  const dispatchedActions = [];
  const annotCalls = [];
  const stopCalls = [];
  const deleteCalls = [];
  const forkCalls = [];
  const copiedTexts = [];
  const storageMap = new Map();
  const savedConfigs = [];
  const saves = [];
  const requests = [];
  const reduxListeners = new Set();
  const timers = [];
  function advanceTimers(ms) {
    for (const timer of timers.slice().sort((a, b) => a.ms - b.ms)) {
      if (timer.cancelled || timer.ms > ms) continue;
      timer.cancelled = true;
      timer.fn();
    }
  }
  let lastNativeMenuPayload = null;
  let nextNativeMenuResult = null;

  const mockState = {
    trajectorySummaries: {
      summaries: {
        'c-run': {
          summary: '正在运行的对话',
          status: 2,
          notFullyIdle: false,
          lastModifiedTime: { seconds: 2000n, nanos: 0 },
          workspaces: [
            {
              workspaceFolderAbsoluteUri: 'file:///Users/demo/Dev/antigravity-app',
              gitRootAbsoluteUri: 'file:///Users/demo/Dev/antigravity-app'
            }
          ],
          annotations: { title: '正在运行的对话', pinned: false, archived: false, markedAsUnread: true },
          trajectoryMetadata: { projectId: 'p1', workspaceUris: ['file:///Users/demo/Dev/antigravity-app'] }
        }
      }
    },
    multiConvoLayout: {
      rootNode: { type: 'pane', id: 'pane-1', cascadeId: 'c-other' },
      focusedPaneId: 'pane-1'
    },
    conversation: { localLastViewedTimes: {} },
    sidebarProjects: [{ id: 'p1', name: '核心项目', folderUris: ['file:///Users/demo/Dev/antigravity-app'] }]
  };

  if (!running) mockState.trajectorySummaries.summaries = {};
  const mockStore = {
    subscribe(fn) {
      reduxListeners.add(fn);
      return () => reduxListeners.delete(fn);
    },
    getState: () => mockState,
    dispatch(action) {
      dispatchedActions.push(action);
      if (action && action.type === 'trajectorySummaries/applyOptimisticAnnotation') {
        const { cascadeId, annotations } = action.payload;
        if (mockState.trajectorySummaries.summaries[cascadeId]) {
          Object.assign(mockState.trajectorySummaries.summaries[cascadeId].annotations, annotations);
        }
      }
    }
  };
  const mockRouter = {
    navigate(opts) {
      navCalls.push(opts);
    },
    buildLocation() {
      return {};
    }
  };
  const listeners = new Set();
  const mockStorage = {
    get: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    store(k, v) {
      storageMap.set(k, v);
      for (const fn of listeners) fn({ [k]: v });
    },
    onDidChange(fn) {
      listeners.add(fn);
      return { dispose: () => listeners.delete(fn) };
    }
  };
  const projectNames = new Map([
    ['p1', '核心项目'], ['p2', '归档项目'], ['local', '本地项目'], ['cloud', '云端项目'],
    ['enterprise', '企业项目'], ['outside-of-project', 'Outside of Project']
  ]);
  const mockPms = {
    cloudEnabledProvider: { getState: () => true },
    getProjectStateProvider(id) {
      if (!projectNames.has(id)) return null;
      const project = {
        id, name: projectNames.get(id), backendType: id === 'cloud' ? 2 : id === 'enterprise' ? 3 : 0,
        isWorkspaceOnly: false,
        environments: { environments: [{ id: 'wt', name: 'feature-a' }, { id: 'sub', name: 'subagent-self-demo' }] }
      };
      return { getState: () => ({ project }) };
    }
  };
  const core = { projectManagementService: pmsReady ? mockPms : null, storageService: storageReady ? mockStorage : null };
  const mockAgentService = {
    updateConversationAnnotations(ids, annotations, merge) {
      annotCalls.push({ ids, annotations, merge });
      return Promise.resolve();
    },
    deleteCascadeTrajectory(id) {
      deleteCalls.push(id);
      return Promise.resolve();
    },
    forceStopCascadeTree(req) {
      stopCalls.push(req);
      return Promise.resolve();
    },
    forkConversation(req) {
      forkCalls.push(req);
      return Promise.resolve({ newCascadeId: 'c-forked-1' });
    }
  };
  const mockFeatureRegistry = {
    runtimeEnvironment: { platform: 'macos' },
    get(key) {
      if (key === 'extensibility') return { showUISidecars: { getState: () => true } };
      if (key === 'customFilters') return [{ id: 'extra', label: '额外', defaultOn: true }];
      if (key === 'decorators') return [{ id: 'github', order: 1, sidebar: { displayOption: {
        persistentKey: 'conversationDecorationPullRequests', label: 'Pull Requests', defaultOn: false
      } } }];
      if (key === 'contextMenuSystem') return { enabled: true, useNativeMenu: true };
      if (key === 'conversationArchiving') return { enabled: true };
      if (key === 'conversationView') return { conversationForkingEnabled: true, conversationForkingNewWorktree: true };
      return null;
    }
  };

  const host = makeEl('div');
  const nativeList = makeEl('div');
  nativeList.setAttribute('data-testid', 'conversation-list-sidebar');
  nativeList.__reactFiber$test = {
    memoizedProps: {
      items: [{ type: 'header', id: 'header-p1', label: '核心项目', count: 1 }]
    },
    dependencies: {
      firstContext: {
        memoizedValue: mockRouter,
        next: {
          memoizedValue: { core },
          next: {
            memoizedValue: { store: mockStore },
            next: {
              memoizedValue: mockFeatureRegistry,
              next: {
                memoizedValue: mockAgentService,
                next: null
              }
            }
          }
        }
      }
    },
    return: null
  };
  if (mounted) host.appendChild(nativeList);

  const head = makeEl('head');
  const body = makeEl('body');
  body.appendChild(host);
  const docEl = makeEl('html');

  const doc = {
    head,
    body,
    documentElement: docEl,
    hidden: false,
    createElement: (tag) => makeEl(tag),
    getElementById: (id) => elementsById.get(id) || null,
    getElementsByTagName: (tag) => (tag === 'head' ? [head] : []),
    querySelector: (sel) => (sel === '[data-testid="conversation-list-sidebar"]' ? nativeList : null),
    querySelectorAll: (sel) => (sel === '[data-ag-po-host]' && host.hasAttribute('data-ag-po-host') ? [host] : []),
    addEventListener: docEl.addEventListener,
    dispatch: docEl.dispatch,
    removeEventListener() {},
    createTreeWalker: () => ({ nextNode: () => false })
  };

  let lastReqId = '';
  const observers = new Map();
  const frames = [];
  const sandbox = {
    Date,
    MutationObserver: class {
      constructor(fn) { this.fn = fn; }
      observe(root) { observers.set(root, this.fn); }
      disconnect() {}
    },
    localStorage,
    console,
    URL,
    URLSearchParams,
    setTimeout(fn, ms) {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimeout(id) {
      if (timers[id - 1]) timers[id - 1].cancelled = true;
    },
    setInterval: () => 1,
    clearInterval() {},
    requestAnimationFrame: (fn) => {
      frames.push(fn);
      return frames.length;
    },
    cancelAnimationFrame() {},
    navigator: {
      platform: 'MacIntel',
      clipboard: {
        writeText(txt) {
          copiedTexts.push(txt);
          return Promise.resolve();
        }
      }
    },
    electronNative: {
      showContextMenu(items) {
        lastNativeMenuPayload = items;
        return Promise.resolve(nextNativeMenuResult);
      }
    },
    document: doc,
    location: { pathname: '/c/c-other', search: '', hash: '', protocol: 'https:', hostname: '127.0.0.1', assign() {} },
    addEventListener() {},
    removeEventListener() {},
    __agGetProjectOrganizerData(raw) {
      requests.push(JSON.parse(raw));
      lastReqId = requests.at(-1).reqId;
    },
    __agSaveProjectOrganizerConfig(raw) {
      saves.push(JSON.parse(raw));
      savedConfigs.push(saves.at(-1).projectOrganizer);
      sandbox.__ag_on_project_organizer_saved(saves.at(-1).reqId,{ok:true});
    }
  };
  sandbox.window = sandbox;
  sandbox.window.top = sandbox;

  const bootPayload = {
    cloudProjectOrganizer,
    version: '1.4.1-test',
    enabled: true,
    modules: { metrics: false, projectOrganizer: true },
    projectOrganizer: {
      viewMode: 'categories',
      categories: [{ id: 'cat_dev', name: '研发', collapsed: false }],
      projectCategory: { p1: 'cat_dev' },
      hibernatedProjectIds: [],
      expandedProjectIds: ['p1'],
      uncategorizedCollapsed: false,
      projectNames: { p1: '核心项目' },
      ...config
    }
  };

  const code = script.replace('})(__AG_BOOT_PAYLOAD__);', `})(${JSON.stringify(bootPayload)});`);
  vm.runInNewContext(code, sandbox);

  const flushMicrotasks = () => new Promise((r) => setImmediate(r));

  sandbox.__ag_on_project_organizer_data(lastReqId, {
    ok: true,
    lsAvailable: true,
    conversations: running ? [
      { id: 'c-run', projectId: 'p1', title: '正在运行的对话', runState: 'RUN_STATE_RUNNING', updateTimeMs: Date.now() }
    ] : []
  });
  await flushMicrotasks();

  const organizerBody = elementsById.get('ag-project-organizer-body');
  const bar = elementsById.get('ag-project-organizer-bar');
  const click = (el, attr, value) => {
    const btn = makeEl('button');
    const selector = attr.startsWith('#') ? attr : '[' + attr + ']';
    if (value) {
      assert.ok(el.innerHTML.includes(attr + '="' + value + '"'), 'Missing ' + value);
      btn.setAttribute(attr, value);
    }
    btn.closest = sel => sel === selector ? btn : null;
    el.dispatch('click', { target: btn, preventDefault() {}, stopPropagation() {} });
  };
  const choose = (group, item) => {
    if (!elementsById.has('ag-po-menu')) click(bar, '#ag-po-view-options-btn');
    click(elementsById.get('ag-po-menu'), 'data-view-action', group);
    if (item) click(elementsById.get('ag-po-submenu'), 'data-view-action', item);
  };
  const pickMode = (mode) => {
    click(bar, '#ag-po-mode-btn');
    const menu = elementsById.get('ag-po-menu');
    assert.ok(menu && menu.getAttribute('data-po-dropdown') === 'mode', 'Expected mode dropdown menu');
    click(menu, 'data-po-tab', mode);
  };
  const pickEnv = (envKey) => {
    click(bar, '#ag-po-env-btn');
    const menu = elementsById.get('ag-po-menu');
    assert.ok(menu && menu.getAttribute('data-po-dropdown') === 'env', 'Expected env dropdown menu');
    const btn = makeEl('button');
    assert.ok(menu.innerHTML.includes('data-po-env="' + envKey + '"'), 'Missing env option ' + envKey);
    btn.setAttribute('data-po-env', envKey);
    btn.closest = sel => sel === '[data-po-env]' ? btn : null;
    menu.dispatch('click', { target: btn, preventDefault() {}, stopPropagation() {} });
  };
  return {
    nativeList, host, observers, frames, savedConfigs, saves, requests, mockRouter, reduxListeners, timers, advanceTimers, mockFeatureRegistry, headers: nativeList.__reactFiber$test.memoizedProps.items,
    core, organizerBody, bar, click, choose, pickMode, pickEnv, elementsById, makeEl, sandbox, flushMicrotasks, mockState, mockStorage,
    storageMap, listeners, annotCalls, dispatchedActions, navCalls, forkCalls, stopCalls, deleteCalls, copiedTexts,
    get menu() { return lastNativeMenuPayload; },
    set result(id) { nextNativeMenuResult = id; }
  };
}

test('存储通知忽略布局变更，兼容多键对象、字符串、key 和无键事件', async () => {
  const { listeners, mockStorage, storageMap, organizerBody } = await createOrganizerMenuFixture();
  const [notify] = listeners;
  storageMap.set('projectsArchivedOnlyView', 'true');
  mockStorage.store('sidebarWidth', 300);
  notify('layout');
  notify({ key: 'layout' });
  assert.doesNotMatch(organizerBody.innerHTML, /当前仅看已归档/);
  for (const event of [{ layout: 1, projectsArchivedOnlyView: 'true' }, 'projectsArchivedOnlyView',
    { key: 'projectsArchivedOnlyView' }, {}]) {
    const archived = storageMap.get('projectsArchivedOnlyView') === 'true';
    notify(event);
    assert.equal(organizerBody.innerHTML.includes('当前仅看已归档'), archived);
    storageMap.set('projectsArchivedOnlyView', String(!archived));
  }
});

for (const empty of [false, true]) {
  test(`分类卡${empty ? '原生列表为空时' : ''}不从顶层对话补回已删项目和项目外对话池`, async () => {
    const config = { hibernatedProjectIds: ['sleep'], projectNames: { p1: '核心项目', ghost2: '已删缓存项目' } };
    const { headers, mockState, mockStorage, sandbox, organizerBody: body, pickMode, savedConfigs } =
      await createOrganizerMenuFixture(config);
    if (empty) headers.length = 0;
    const ts = mockState.trajectorySummaries;
    ts.indexes = { sidebar: { 'c-run': true }, archived: {} };
    for (const projectId of ['p1', 'p2', 'ghost1', 'ghost2', 'outside-of-project']) {
      for (const archived of [false, true]) {
        const id = projectId + (archived ? '-old' : '-new');
        ts.indexes[archived ? 'archived' : 'sidebar'][id] = true;
        ts.summaries[id] = {
          summary: id, lastModifiedTime: Date.now(), annotations: { archived }, trajectoryMetadata: { projectId }
        };
      }
    }
    const checkProjects = () => {
      assert.match(body.innerHTML, /data-project-id="p1"/);
      assert.match(body.innerHTML, /data-project-id="p2"/);
      assert.doesNotMatch(body.innerHTML, /ghost1|ghost2|已删缓存项目|outside-of-project|Outside of Project/);
    };
    sandbox.__ag_on_project_organizer_sync(config);
    checkProjects();
    mockStorage.store('sidebar_last_activity_days', '7');
    checkProjects();
    mockStorage.store('projectsArchivedOnlyView', 'true');
    checkProjects();
    pickMode('hibernated');
    assert.match(body.innerHTML, /data-project-id="sleep"/);
    assert.deepEqual(savedConfigs.at(-1).projectOrder.sort(), ['p1', 'p2', 'sleep']);
    if (empty) {
      mockStorage.store('projectsArchivedOnlyView', 'false');
      mockStorage.store('sidebar_last_activity_days', 'any');
      const projectOrder = ['ghost1', 'ghost2', 'outside-of-project'];
      for (const pid of projectOrder) {
        delete ts.summaries[pid + '-new'];
        delete ts.summaries[pid + '-old'];
      }
      sandbox.__ag_on_project_organizer_sync({ ...config, projectOrder });
      checkProjects();
    }
  });
}

test('分类卡无项目管理服务时只补齐已知名称和休眠项目，保留原生列表明确展示的项目外条目', async () => {
  const config = {
    projectNames: { p1: '核心项目', p2: '已知项目', 'outside-of-project': 'Outside of Project' },
    hibernatedProjectIds: ['sleep']
  };
  const { headers, mockState, sandbox, organizerBody: body, pickMode, savedConfigs } =
    await createOrganizerMenuFixture(config, { pmsReady: false });
  for (const projectId of ['ghost1', 'outside-of-project', 'p2']) {
    mockState.trajectorySummaries.summaries[projectId] = { summary: projectId, trajectoryMetadata: { projectId } };
  }
  for (const length of [1, 0]) {
    headers.length = length;
    sandbox.__ag_on_project_organizer_sync(config);
    assert.match(body.innerHTML, /data-project-id="p2"/);
    assert.doesNotMatch(body.innerHTML, /ghost1|outside-of-project|Outside of Project/);
    pickMode('hibernated');
    assert.match(body.innerHTML, /data-project-id="sleep"/);
    assert.deepEqual(savedConfigs.at(-1).projectOrder.sort(), ['p1', 'p2', 'sleep']);
  }
  headers.push({ type: 'header', id: 'header-outside-of-project', label: '官方项目外条目', count: 1 });
  sandbox.__ag_on_project_organizer_sync(config);
  assert.match(body.innerHTML, /官方项目外条目/);
});

test('无任务对话的真实项目保留在列表中，排除内部占位项目并响应项目增删', async () => {
  const { core, sandbox, organizerBody: body, mockStorage } = await createOrganizerMenuFixture({
    projectCategory: { p1: 'cat_dev', 'p-empty': 'cat_dev' },
    expandedProjectIds: ['p-empty']
  });
  const projListeners = new Set();
  let managed = [
    { project: { id: 'p1', name: '核心项目', backendType: 0, isWorkspaceOnly: false } },
    { project: { id: 'p-empty', name: '空对话项目', backendType: 0, isWorkspaceOnly: false } },
    { project: { id: 'default-cli-project', name: 'CLI Project', backendType: 0 } },
    { project: { id: 'outside-of-project', name: 'Outside of Project', backendType: 0 } },
    { project: { id: 'p-sidecar', name: 'swarm/swarm_board', backendType: 0, sidecar: { sidecarId: 'swarm/swarm_board' } } },
    { project: { id: 'p-coord', name: '协调器项目', backendType: 0, coordinator: true } },
    { project: { id: 'p-arch', name: '已归档项目', backendType: 0, archived: true } },
    { project: { id: 'p-ph', name: '占位项目', backendType: 0 }, isPlaceholder: true }
  ];
  core.projectManagementService.projectsStateProvider = {
    getState: () => managed,
    onDidChange(fn) {
      projListeners.add(fn);
      return { dispose: () => projListeners.delete(fn) };
    }
  };
  sandbox.__ag_on_project_organizer_sync({
    projectCategory: { p1: 'cat_dev', 'p-empty': 'cat_dev' },
    expandedProjectIds: ['p-empty']
  });
  assert.match(body.innerHTML, /data-project-id="p-empty"/);
  assert.match(body.innerHTML, /空对话项目/);
  assert.match(body.innerHTML, /暂无活跃对话/);
  assert.doesNotMatch(body.innerHTML, /default-cli-project|outside-of-project|p-sidecar|p-coord|p-arch|p-ph/);

  // 环境筛选（本地）下空对话本地项目依然保留显示
  mockStorage.store('projectsFilterBy', '["env:local","scheduled","plugins"]');
  assert.match(body.innerHTML, /data-project-id="p-empty"/);

  // 动态新建空项目 -> 立即出现；删除项目 -> 立即消失
  managed = [
    ...managed,
    { project: { id: 'p-new-empty', name: '新建空项目', backendType: 0, isWorkspaceOnly: false } }
  ];
  for (const fn of projListeners) fn();
  assert.match(body.innerHTML, /data-project-id="p-new-empty"/);
  assert.match(body.innerHTML, /新建空项目/);

  managed = managed.filter((item) => item.project.id !== 'p-empty');
  for (const fn of projListeners) fn();
  assert.doesNotMatch(body.innerHTML, /data-project-id="p-empty"/);
  assert.match(body.innerHTML, /data-project-id="p-new-empty"/);
});

test('来源开关保留空分类和项目，环境按项目过滤，时间筛选隐藏空项目', async () => {
  const { headers, organizerBody: body, mockStorage } = await createOrganizerMenuFixture({ projectCategory: {} });
  for (const id of ['local', 'cloud', 'enterprise']) headers.push({ type: 'header', id: 'header-' + id, label: id, count: 0 });
  const visible = id => body.innerHTML.includes('data-project-id="' + id + '"');
  mockStorage.store('projectsFilterBy', '["extra"]');
  assert.match(body.innerHTML, /data-cat-id="cat_dev"/);
  assert.ok(visible('local') && visible('cloud') && visible('enterprise'));
  mockStorage.store('projectsFilterBy', '["scheduled","plugins","extra","env:local"]');
  assert.ok(visible('local') && !visible('cloud') && !visible('enterprise'));
  assert.match(body.innerHTML, /data-cat-id="cat_dev"/);
  mockStorage.store('projectsFilterBy', '["env:cloud"]');
  assert.doesNotMatch(body.innerHTML, /data-cat-id="cat_dev"/);
  assert.ok(!visible('local') && visible('cloud') && visible('enterprise'));
  mockStorage.store('sidebar_last_activity_days', '7');
  assert.ok(!visible('cloud') && !visible('enterprise'));
});

test('自定义筛选传入工作区和活动时间，兼容 predicate', async () => {
  const { mockFeatureRegistry, mockState, mockStorage, organizerBody: body } = await createOrganizerMenuFixture();
  const sum = mockState.trajectorySummaries.summaries['c-run'];
  sum.workspaces = [null, {}, { workspaceFolderAbsoluteUri: 'file:///one' }];
  const get = mockFeatureRegistry.get;
  let input;
  const filter = { id: 'extra', defaultOn: true, filterConversation(data) { input = data; return false; } };
  mockFeatureRegistry.get = key => key === 'currentWorkspace' ? { workspaceUri: 'file:///active' } :
    key === 'customFilters' ? [filter] : get(key);
  mockStorage.store('projectsFilterBy', '["extra"]');
  assert.deepEqual([...input.workspaceUris], ['file:///one']);
  assert.equal(input.activeWorkspaceUri, 'file:///active');
  assert.ok(input.lastModifiedTimeMs > 0);
  assert.doesNotMatch(body.innerHTML, /data-conv-id="c-run"/);
  delete filter.filterConversation;
  filter.predicate = value => value === sum;
  mockStorage.store('projectsFilterBy', '["extra","plugins"]');
  assert.match(body.innerHTML, /data-conv-id="c-run"/);
  filter.predicate = () => false;
  mockStorage.store('projectsFilterBy', '["extra"]');
  assert.doesNotMatch(body.innerHTML, /data-conv-id="c-run"/);
});

test('视图开关连续点击保持展开，归档收起并禁用筛选，单选后关闭', async () => {
  const { choose, click, elementsById, sandbox } = await createOrganizerMenuFixture();
  choose('filters', 'filter:scheduled');
  const menu = elementsById.get('ag-po-menu');
  const sub = elementsById.get('ag-po-submenu');
  assert.match(sub.innerHTML, /filter:scheduled"[^>]*aria-checked="false"/);
  click(sub, 'data-view-action', 'filter:plugins');
  assert.equal(elementsById.get('ag-po-submenu'), sub);
  assert.match(sub.innerHTML, /filter:plugins"[^>]*aria-checked="false"/);
  click(menu, 'data-view-action', 'projectsArchivedOnlyView');
  assert.equal(elementsById.get('ag-po-menu'), menu);
  assert.ok(!elementsById.has('ag-po-submenu'));
  assert.match(menu.innerHTML, /projectsArchivedOnlyView"[^>]*aria-checked="true".*data-view-action="filters" disabled/);
  click(menu, 'data-view-action', 'projectsArchivedOnlyView');
  assert.doesNotMatch(menu.innerHTML, /data-view-action="filters" disabled/);
  for (const [group, key] of [['subtitles', 'projectsSubtitleOptionV3'], ['decorators', 'conversationDecorationPullRequests']]) {
    choose(group, key);
    assert.match(elementsById.get('ag-po-submenu').innerHTML, new RegExp(key + '"[^>]*aria-checked="true"'));
  }
  for (const [type, event] of [['keydown', { key: 'Escape' }], ['click', { target: sandbox.document.body }]]) {
    choose('filters', 'filter:scheduled');
    sandbox.document.dispatch(type, event);
    assert.ok(!elementsById.has('ag-po-menu') && !elementsById.has('ag-po-submenu'));
  }
  for (const id of ['days:7', 'env:local']) {
    choose('filters', id);
    assert.ok(!elementsById.has('ag-po-menu') && !elementsById.has('ag-po-submenu'));
  }
});

test('官方存储延迟挂载时临时保留筛选，恢复后接管同步', async () => {
  const { core, organizerBody, choose, mockStorage, storageMap, listeners } = await createOrganizerMenuFixture({}, { storageReady: false });
  choose('filters', 'filter:scheduled');
  assert.match(organizerBody.innerHTML, /隐藏自动化任务/);
  assert.equal(storageMap.size, 0);
  core.storageService = mockStorage;
  choose('filters', 'days:14');
  assert.equal(listeners.size, 1);
  assert.equal(storageMap.get('projectsFilterBy'), '["plugins","extra"]');
  mockStorage.store('projectsFilterBy', '["scheduled","plugins","extra"]');
  assert.doesNotMatch(organizerBody.innerHTML, /隐藏自动化任务/);
  assert.match(organizerBody.innerHTML, /最近 14 天/);
});

test('分类卡普通与归档视图只展示侧栏顶层对话，子轨迹不计入运行中', async () => {
  const { organizerBody: body, mockState, mockStorage } = await createOrganizerMenuFixture();
  const ts = mockState.trajectorySummaries;
  const sums = ts.summaries;
  const child = { projectId: 'p1', parentConversationId: 'main', nestingDepth: 1, environmentId: 'sub' };
  // c-run 已由后台返回，其余轨迹只存在于 Redux。
  sums['c-run'].trajectoryMetadata = child;
  sums.agent = { status: 2, trajectoryMetadata: child };
  sums.oldAgent = { ...sums.agent, annotations: { archived: true } };
  sums.main = { summary: '侧栏主对话', trajectoryMetadata: { projectId: 'p1' } };
  sums.old = { ...sums.main, summary: '归档主对话', annotations: { archived: true } };
  sums.hidden = { ...sums.main, summary: '未索引对话', status: 2 };
  sums.btw = { status: 2, trajectoryMetadata: { projectId: 'p1', parentConversationId: 'main' } };
  sums.deep = { status: 2, trajectoryMetadata: { projectId: 'p1', nestingDepth: 1 } };
  sums.fork = { status: 2, trajectoryMetadata: { projectId: 'p1', isBattleModeFork: true } };
  mockStorage.store('projectsSubtitleOptionV3', 'on');
  assert.match(body.innerHTML, /未索引对话/);
  assert.doesNotMatch(body.innerHTML, /data-conv-id="(?:c-run|agent|btw|deep|fork)"|subagent-self-demo/);

  ts.indexes = { sidebar: { main: true, btw: true, deep: true, fork: true }, archived: { old: true } };
  for (const archived of [false, true]) {
    mockStorage.store('projectsArchivedOnlyView', String(archived));
    assert.match(body.innerHTML, archived ? /归档主对话/ : /侧栏主对话/);
    assert.doesNotMatch(body.innerHTML, archived ? /侧栏主对话/ : /归档主对话/);
    assert.doesNotMatch(body.innerHTML, /未命名对话|subagent-self-demo|未索引对话|运行中|data-conv-id="c-run"/);
  }
});

test('分类卡双向同步归档开关，补齐 Redux 归档项目并能取消归档、退出及释放订阅', async () => {
  const { organizerBody: body, bar, click, choose, mockState, mockStorage, storageMap, elementsById, listeners,
    annotCalls, sandbox } = await createOrganizerMenuFixture({ expandedProjectIds: ['p1', 'p2'] });
  assert.equal(listeners.size, 1);
  assert.match(bar.innerHTML, /ag-po-view-options-btn.*ag-po-add-cat-btn/);
  mockState.trajectorySummaries.summaries.old = {
    summary: '旧归档', annotations: { archived: true }, trajectoryMetadata: { projectId: 'p2' }
  };
  mockStorage.store('sidebar_last_activity_days', '7');
  mockStorage.store('projectsArchivedOnlyView', 'true');
  assert.match(body.innerHTML, /当前仅看已归档对话.*退出.*旧归档/);
  assert.doesNotMatch(body.innerHTML, /data-cat-id="cat_dev"|data-conv-id="c-run"/);
  assert.match(bar.innerHTML, /ag-po-view-options-btn[^>]*data-active="1"/);
  click(bar, '#ag-po-view-options-btn');
  assert.match(elementsById.get('ag-po-menu').innerHTML, /data-view-action="filters" disabled/);
  click(body, 'data-conv-menu', 'old');
  const menu = elementsById.get('ag-po-menu');
  assert.match(menu.innerHTML, /取消归档/);
  click(menu, 'data-conv-act', 'archive');
  assert.equal(annotCalls.at(-1).annotations.archived, false);
  assert.match(body.innerHTML, /暂无已归档对话/);
  click(body, 'data-view-reset', '1');
  assert.equal(storageMap.get('projectsArchivedOnlyView'), 'false');
  assert.match(body.innerHTML, /已筛选/);
  choose('projectsArchivedOnlyView');
  assert.equal(storageMap.get('projectsArchivedOnlyView'), 'true');
  for (const cleanup of sandbox.__ag_cleanup_fns) cleanup();
  assert.equal(listeners.size, 0);
});

test('分类卡迁移七天选项，按活动时间、运行环境和 sidecar 来源筛选，重置后保留休眠项目', async () => {
  const { organizerBody: body, click, choose, pickMode, mockState, mockStorage, storageMap } =
    await createOrganizerMenuFixture({ hibernatedProjectIds: ['sleep'], expandedProjectIds: ['p1', 'sleep', 'cloud', 'enterprise'] });
  const sums = mockState.trajectorySummaries.summaries;
  const add = (id, days, meta = {}) => {
    sums[id] = { summary: id, lastModifiedTime: Date.now() - days * 86400000, trajectoryMetadata: { projectId: 'p1', ...meta } };
  };
  for (const age of [5, 10, 18, 22]) add('age' + age, age);
  add('remote', 1, { projectId: 'cloud' });
  add('business', 1, { projectId: 'enterprise' });
  add('mixed', 1);
  sums.mixed.cloud = true;
  add('sleeping', 30, { projectId: 'sleep' });
  for (const [id, value] of [['auto', { sidecarId: 'daily' }], ['plug', { sidecarId: 'x/y' }], ['web', { config: { hasWebUi: true } }]]) {
    add(id, 1, { sourceMetadata: { payload: { case: 'sidecar', value } } });
  }
  const visible = id => body.innerHTML.includes('data-conv-id="' + id + '"');
  mockStorage.store('projectsFilterBy', '["last_7_days","scheduled","plugins","extra"]');
  assert.ok(visible('age5') && !visible('age10') && visible('auto') && visible('plug'));
  for (const days of [14, 21, 7]) {
    choose('filters', 'days:' + days);
    assert.equal(storageMap.get('sidebar_last_activity_days'), String(days));
    assert.equal(storageMap.get('projectsFilterBy'), '["scheduled","plugins","extra"]');
    if (days === 14) click(body, 'data-proj-more', 'p1');
    for (const age of [5, 10, 18, 22]) assert.equal(visible('age' + age), age < days);
  }
  choose('filters', 'env:cloud');
  assert.ok(visible('remote') && visible('business') && !visible('mixed') && !visible('age5'));
  choose('filters', 'env:local');
  assert.ok(!visible('remote') && !visible('business') && !visible('mixed') && visible('age5'));
  choose('filters', 'filter:scheduled');
  assert.ok(!visible('auto') && visible('plug'));
  choose('filters', 'filter:plugins');
  assert.ok(!visible('web') && !visible('plug') && visible('age5'));
  choose('filters', 'filter:extra');
  assert.deepEqual(JSON.parse(storageMap.get('projectsFilterBy')), ['env:local']);
  pickMode('hibernated');
  assert.match(body.innerHTML, /data-project-id="sleep"/);
  assert.ok(!visible('sleeping'));
  click(body, 'data-view-reset', '1');
  assert.equal(storageMap.get('sidebar_last_activity_days'), 'any');
  assert.equal(storageMap.get('projectsFilterBy'), '["scheduled","plugins","extra"]');
  assert.ok(visible('sleeping'));
  assert.doesNotMatch(body.innerHTML, /ag-po-filter-banner/);
  choose('projectsArchivedOnlyView');
  assert.match(body.innerHTML, /data-project-id="sleep"/);
  assert.ok(!visible('sleeping'));
});

test('分类卡兼容旧副标题，按注册项展示工作树和子会话 PR，点击徽标只打开 PR', async () => {
  const { organizerBody: body, click, choose, mockState, mockStorage, storageMap, sandbox, navCalls } = await createOrganizerMenuFixture();
  const ts = mockState.trajectorySummaries;
  ts.summaries['c-run'].trajectoryMetadata.environmentId = 'wt';
  ts.summaries.other = { summary: '普通对话', trajectoryMetadata: { projectId: 'p1' } };
  ts.indexes = { byParent: { 'c-run': ['child'] } };
  ts.summaries.child = { codeReviewIds: ['demo/repo#123'] };
  const url = 'https://github.com/demo/repo/pull/123';
  mockState.githubApi = { queries: {
    'getGitHubPrStatuses({})': { data: { statuses: [
      { hostname: 'github.com', owner: 'demo', repo: 'repo', prNumber: 123, reviewState: 'approved' },
      { hostname: 'github.example.org', owner: 'demo', repo: 'repo', number: 123, reviewState: 'pending' }
    ] } },
    'getGitHubPullRequest({})': { data: { url, title: 'Fix <UI>' } }
  } };
  mockStorage.store('projectsSubtitleOptionV2', 'on');
  assert.match(body.innerHTML, /ag-po-conv-sub">feature-a/);
  assert.equal(body.innerHTML.match(/ag-po-conv-sub/g).length, 1);
  choose('subtitles', 'projectsSubtitleOptionV3');
  assert.equal(storageMap.get('projectsSubtitleOptionV3'), 'off');
  assert.doesNotMatch(body.innerHTML, /ag-po-conv-sub|ag-po-pr-badge/);
  mockStorage.store('projectsSubtitleOptionV3', 'on');
  assert.match(body.innerHTML, /feature-a/);
  mockState.newConvoWorkspace = { convosWithPendingCreationEnvs: { other: 'worktree' } };
  choose('decorators', 'conversationDecorationPullRequests');
  assert.equal(storageMap.get('conversationDecorationPullRequests'), 'true');
  assert.match(body.innerHTML, /正在创建工作树…/);
  assert.match(body.innerHTML, /ag-po-pr-badge.*data-state="approved".*Fix &lt;UI&gt;.*#123/);
  let opened;
  sandbox.open = href => { opened = href; };
  click(body, 'data-pr-url', url);
  assert.equal(opened, url);
  assert.equal(navCalls.length, 0);
  ts.summaries.child.codeReviewIds = ['https://github.example.org/demo/repo/pull/123'];
  mockStorage.store('projectsSubtitleOptionV3', 'off');
  assert.match(body.innerHTML, /data-pr-url="https:\/\/github.example.org\/demo\/repo\/pull\/123" data-state="pending"/);
  mockStorage.store('conversationDecorationPullRequests', 'false');
  assert.doesNotMatch(body.innerHTML, /ag-po-pr-badge/);
});

test('Project organizer conversation rows support native right-click menu, vertical kebab menu with submenus, inline rename, archive+undo, and delete confirm', async () => {
  const fixture = await createOrganizerMenuFixture();
  const { organizerBody, elementsById, makeEl, flushMicrotasks, storageMap, annotCalls, dispatchedActions,
    navCalls, forkCalls, stopCalls, deleteCalls, copiedTexts } = fixture;
  assert.ok(!organizerBody.innerHTML.includes('data-conv-archive='), 'Conversation row should not render hover archive button');
  assert.ok(organizerBody.innerHTML.includes('data-conv-menu="c-run"'), 'Conversation row should render vertical kebab menu button');

  // 1) Right-click invokes native electronNative.showContextMenu with full native item parity
  const fakeRow = makeEl('div');
  fakeRow.setAttribute('data-conv-id', 'c-run');
  fakeRow.closest = (sel) => (sel === '.ag-po-conv[data-conv-id]' ? fakeRow : null);

  fixture.result = 'fork-1';
  organizerBody.dispatch('contextmenu', {
    target: fakeRow,
    clientX: 120,
    clientY: 160,
    preventDefault() {},
    stopPropagation() {}
  });
  await flushMicrotasks();

  assert.ok(Array.isArray(fixture.menu), 'Right-click should serialize items to native showContextMenu');
  const ids = fixture.menu.map((it) => it.id);
  assert.ok(ids.includes('rename'));
  assert.ok(ids.includes('pin'));
  assert.ok(ids.includes('pin-workspace'));
  assert.ok(ids.includes('mark-read'));
  assert.ok(ids.includes('copy'));
  assert.ok(ids.includes('fork'));
  assert.ok(ids.includes('split'));
  assert.ok(ids.includes('stop'), 'Running conversation should include Stop action');
  assert.ok(ids.includes('archive'));
  assert.ok(ids.includes('delete'));
  const forkItem = fixture.menu.find((it) => it.id === 'fork');
  assert.equal(forkItem.submenu.length, 2, 'Git repo conversation should offer both Current Folder and New Git Worktree fork options');
  assert.deepEqual(
    { ...forkCalls[0] },
    { sourceCascadeId: 'c-run', forkAtStepIndex: -1, targetForkWorkspace: 2 }
  );
  assert.equal(navCalls.at(-1).to, '/c/$cascadeId');
  assert.equal(navCalls.at(-1).params.cascadeId, 'c-forked-1');

  // 2) Right-click selecting pin-workspace updates storageService pinnedProjectIds
  fixture.result = 'pin-workspace';
  organizerBody.dispatch('contextmenu', {
    target: fakeRow,
    clientX: 120,
    clientY: 160,
    preventDefault() {},
    stopPropagation() {}
  });
  await flushMicrotasks();
  assert.equal(storageMap.get('pinnedProjectIds'), JSON.stringify(['p1']));

  // 3) Clicking vertical kebab opens DOM menu & submenu (Copy -> Conversation ID, Split -> Split Right)
  const kebabBtn = makeEl('button');
  kebabBtn.setAttribute('data-conv-menu', 'c-run');
  kebabBtn.closest = (sel) => {
    if (sel === '[data-conv-menu]') return kebabBtn;
    if (sel === '.ag-po-conv') return fakeRow;
    return null;
  };
  organizerBody.dispatch('click', {
    target: kebabBtn,
    preventDefault() {},
    stopPropagation() {}
  });
  const domMenu = elementsById.get('ag-po-menu');
  assert.ok(domMenu, 'Kebab click should open floating DOM menu');
  assert.ok(domMenu.innerHTML.includes('data-conv-act="copy"'));
  assert.ok(domMenu.innerHTML.includes('data-conv-act="split"'));

  const clickDomMenuItem = (menuEl, attr, val) => {
    const btn = makeEl('button');
    btn.setAttribute(attr, val);
    btn.closest = (sel) => (sel === '[' + attr + ']' ? btn : null);
    menuEl.dispatch('click', { target: btn, stopPropagation() {} });
  };

  clickDomMenuItem(domMenu, 'data-conv-act', 'copy');
  const copySub = elementsById.get('ag-po-submenu');
  assert.ok(copySub, 'Clicking Copy submenu item should open #ag-po-submenu');
  assert.ok(copySub.innerHTML.includes('对话名称'));
  assert.ok(copySub.innerHTML.includes('会话 ID'));
  assert.ok(copySub.innerHTML.includes('工作区名称'));
  assert.ok(copySub.innerHTML.includes('项目名称'));
  clickDomMenuItem(copySub, 'data-sub-act', 'copy-1');
  assert.deepEqual(copiedTexts, ['c-run']);

  // Split Right via kebab submenu
  organizerBody.dispatch('click', { target: kebabBtn, preventDefault() {}, stopPropagation() {} });
  clickDomMenuItem(elementsById.get('ag-po-menu'), 'data-conv-act', 'split');
  clickDomMenuItem(elementsById.get('ag-po-submenu'), 'data-sub-act', 'split-right');
  const splitAct = dispatchedActions.find((a) => a && a.type === 'multiConvoLayout/splitPane');
  assert.ok(splitAct, 'Split Right should dispatch multiConvoLayout/splitPane');
  assert.deepEqual({ ...splitAct.payload }, { targetPaneId: 'pane-1', cascadeId: 'c-run', direction: 'horizontal' });

  // 4) Inline rename via kebab menu
  organizerBody.dispatch('click', { target: kebabBtn, preventDefault() {}, stopPropagation() {} });
  clickDomMenuItem(elementsById.get('ag-po-menu'), 'data-conv-act', 'rename');
  assert.ok(organizerBody.innerHTML.includes('id="ag-po-conv-rename-form"'), 'Rename should render inline form');
  const renameInp = makeEl('input');
  renameInp.id = 'ag-po-conv-rename-input';
  renameInp.value = '新会话标题';
  elementsById.set('ag-po-conv-rename-input', renameInp);
  const renameFormEl = makeEl('form');
  renameFormEl.id = 'ag-po-conv-rename-form';
  renameFormEl.setAttribute('data-rename-conv-id', 'c-run');
  organizerBody.dispatch('submit', { target: renameFormEl, preventDefault() {}, stopPropagation() {} });
  await flushMicrotasks();
  assert.ok(organizerBody.innerHTML.includes('新会话标题'));
  assert.equal(annotCalls[annotCalls.length - 1].annotations.title, '新会话标题');

  // 5) Archive via kebab menu archives conversation immediately + Undo toast restores it
  organizerBody.dispatch('click', { target: kebabBtn, preventDefault() {}, stopPropagation() {} });
  clickDomMenuItem(elementsById.get('ag-po-menu'), 'data-conv-act', 'archive');
  await flushMicrotasks();
  assert.ok(!organizerBody.innerHTML.includes('data-conv-id="c-run"'), 'Archived conversation should disappear immediately');
  assert.equal(annotCalls[annotCalls.length - 1].annotations.archived, true);
  assert.equal(stopCalls[stopCalls.length - 1].conversationId, 'c-run');

  const archiveToast = dispatchedActions.find(
    (a) => a && a.type === 'notifications/addNotification' && a.payload && a.payload.tag === 'archive-conversation-c-run'
  );
  assert.ok(archiveToast && typeof archiveToast.payload.actionCallback === 'function', 'Archive should push Undo toast');
  archiveToast.payload.actionCallback();
  await flushMicrotasks();
  assert.ok(organizerBody.innerHTML.includes('data-conv-id="c-run"'), 'Undo toast callback should restore archived conversation');
  assert.equal(annotCalls[annotCalls.length - 1].annotations.archived, false);

  // 6) Delete opens confirm modal; confirming calls deleteCascadeTrajectory and removes row
  organizerBody.dispatch('click', { target: kebabBtn, preventDefault() {}, stopPropagation() {} });
  clickDomMenuItem(elementsById.get('ag-po-menu'), 'data-conv-act', 'delete');
  const backdrop = elementsById.get('ag-po-confirm-backdrop');
  assert.ok(backdrop, 'Delete should open confirmation modal');
  const okBtn = makeEl('button');
  okBtn.setAttribute('data-po-confirm-ok', '1');
  okBtn.closest = (sel) => (sel === '[data-po-confirm-ok]' ? okBtn : null);
  backdrop.dispatch('click', { target: okBtn, stopPropagation() {} });
  await flushMicrotasks();
  assert.deepEqual(deleteCalls, ['c-run']);
  assert.ok(!organizerBody.innerHTML.includes('data-conv-id="c-run"'));
});

test('Side question (/btw) tracks running & completed states across aux tabs, header pill, aux toggle, sidebar rows, and native completion toast', async () => {
  const runtimeDir = path.join(ROOT_DIR, 'core', 'runtime');
  const script = ['00-head.js', '20-theme-sync.js', '68-project-organizer.js', '90-tail.js']
    .map((f) => fs.readFileSync(path.join(runtimeDir, f), 'utf8'))
    .join('\n');

  const elementsById = new Map();
  const makeEl = (tag) => {
    const attrs = new Map();
    const listeners = new Map();
    return {
      tagName: String(tag || 'DIV').toUpperCase(),
      id: '',
      value: '',
      children: [],
      parentElement: null,
      parentNode: null,
      textContent: '',
      innerHTML: '',
      scrollTop: 0,
      style: { removeProperty() {}, setProperty() {} },
      classList: { contains() { return false; }, toggle() {}, add() {}, remove() {} },
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k === 'id') {
          this.id = String(v);
          elementsById.set(this.id, this);
        }
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      hasAttribute(k) {
        return attrs.has(k);
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      appendChild(child) {
        child.parentElement = this;
        child.parentNode = this;
        if (child.id) elementsById.set(child.id, child);
        this.children.push(child);
        return child;
      },
      insertBefore(child, ref) {
        child.parentElement = this;
        child.parentNode = this;
        if (child.id) elementsById.set(child.id, child);
        const idx = this.children.indexOf(ref);
        if (idx >= 0) this.children.splice(idx, 0, child);
        else this.children.push(child);
        return child;
      },
      remove() {
        if (this.id && elementsById.get(this.id) === this) elementsById.delete(this.id);
        if (this.parentElement) {
          const idx = this.parentElement.children.indexOf(this);
          if (idx >= 0) this.parentElement.children.splice(idx, 1);
        }
        this.parentElement = null;
        this.parentNode = null;
      },
      addEventListener(type, fn) {
        const arr = listeners.get(type) || [];
        arr.push(fn);
        listeners.set(type, arr);
      },
      removeEventListener() {},
      dispatch(type, ev) {
        for (const fn of listeners.get(type) || []) fn(ev);
      },
      querySelectorAll() {
        return [];
      },
      querySelector() {
        return null;
      },
      contains() {
        return false;
      }
    };
  };

  // Mock OptimisticTrajectoryProvider registry with reactive emitter
  const sideStates = new Map([
    ['sq-1', { status: 2, fullyIdle: false, backgroundTasks: [] }],
    ['sq-2', { status: 1, fullyIdle: true, backgroundTasks: [] }]
  ]);
  const sideListeners = new Map();
  let disposedSubCount = 0;
  const mockRegistry = {
    subscribe(cid) {
      let listeners = sideListeners.get(cid);
      if (!listeners) {
        listeners = new Set();
        sideListeners.set(cid, listeners);
      }
      const makeChannel = () => ({
        getState: () => ({ agentState: sideStates.get(cid) }),
        onDidChange(fn) {
          listeners.add(fn);
          return {
            dispose() {
              listeners.delete(fn);
            }
          };
        }
      });
      return {
        state: { trueState: makeChannel(), optimisticState: { getState: () => ({ agentState: undefined }), onDidChange: () => ({ dispose() {} }) } },
        dispose() {
          disposedSubCount += 1;
        }
      };
    },
    peek(cid) {
      return {
        trueState: { getState: () => ({ agentState: sideStates.get(cid) }) },
        optimisticState: { getState: () => ({ agentState: undefined }) }
      };
    }
  };
  const emitSideState = (cid, nextAgentState) => {
    sideStates.set(cid, nextAgentState);
    const set = sideListeners.get(cid);
    if (set) {
      for (const fn of set) fn();
    }
  };

  const navCalls = [];
  const dispatchedActions = [];
  const mockState = {
    conversation: { startingConversations: [] },
    ephemeralFork: {
      forks: {
        'sq-1': { parentConversationId: 'owner-1', question: '检查 ROS 测速', startTimestamp: Date.now() }
      }
    },
    sidePanel: {
      conversationPanes: {
        'owner-1': { isPaneOpen: true }
      }
    },
    sidePanelV2: {
      conversationPanes: {
        'owner-1': {
          tabs: [
            { id: 'side_question__sq-1', content: { type: 'sideQuestionView', sideQuestionView: { cascadeId: 'sq-1', parentCascadeId: 'owner-1' } } },
            { id: 'side_question__sq-2', content: { type: 'sideQuestionView', sideQuestionView: { cascadeId: 'sq-2', parentCascadeId: 'owner-1' } } }
          ],
          activeTabId: 'side_question__sq-1'
        }
      }
    },
    trajectorySummaries: {
      summaries: {
        'owner-1': {
          summary: 'Office AP Network Setup',
          status: 1,
          annotations: {
            title: 'Office AP Network Setup',
            sideQuestionCascadeIds: ['sq-1', 'sq-2'],
            sideQuestionTitles: { 'sq-1': 'ROS Shenzhen Speed Test', 'sq-2': 'Switch Scan' }
          }
        }
      }
    }
  };
  const mockStore = {
    getState: () => mockState,
    dispatch(act) {
      dispatchedActions.push(act);
    }
  };

  // DOM structure: sidebar host + aux tabs + side-question header + toggle-aux-sidebar
  const host = makeEl('div');
  const nativeList = makeEl('div');
  nativeList.setAttribute('data-testid', 'conversation-list-sidebar');
  host.appendChild(nativeList);

  // Place registry at depth 100 via memoizedProps.value (matching real Antigravity fiber tree)
  let topFiber = {
    memoizedProps: { value: { registry: mockRegistry } },
    dependencies: {
      firstContext: {
        memoizedValue: { navigate(opts) { navCalls.push(opts); }, buildLocation: () => ({ href: '/' }) },
        next: { memoizedValue: { store: mockStore }, next: null }
      }
    },
    return: null
  };
  let chain = topFiber;
  for (let i = 0; i < 95; i++) {
    chain = { memoizedProps: {}, return: chain };
  }
  nativeList.__reactFiber$test = {
    memoizedProps: { items: [{ type: 'header', id: 'header-p1', label: '网络设置', count: 1 }] },
    return: chain
  };

  const tab1Wrap = makeEl('div');
  const tab1Btn = makeEl('button');
  tab1Btn.setAttribute('data-tab-id', 'side_question__sq-1');
  tab1Btn.setAttribute('title', 'ROS Shenzhen Speed Test');
  tab1Btn.closest = (sel) => (sel === '.agy-aux-tab' ? tab1Wrap : null);
  tab1Wrap.appendChild(tab1Btn);

  const tab2Wrap = makeEl('div');
  const tab2Btn = makeEl('button');
  tab2Btn.setAttribute('data-tab-id', 'side_question__sq-2');
  tab2Btn.setAttribute('title', 'Switch Scan');
  tab2Btn.closest = (sel) => (sel === '.agy-aux-tab' ? tab2Wrap : null);
  tab2Wrap.appendChild(tab2Btn);

  const headerTitleHost = makeEl('div');
  const headerTitleSpan = makeEl('span');
  headerTitleSpan.setAttribute('data-testid', 'side-question-tab-header-title');
  headerTitleHost.appendChild(headerTitleSpan);

  const sqConvEl = makeEl('div');
  sqConvEl.setAttribute('data-testid', 'side-question-tab-conversation');
  sqConvEl.setAttribute('data-cascade-id', 'sq-1');

  const toggleAuxBtn = makeEl('button');
  toggleAuxBtn.setAttribute('data-testid', 'toggle-aux-sidebar');
  toggleAuxBtn.setAttribute('aria-expanded', 'true');

  let liveProbeFn = null;
  const intervals = [];
  let lastReqId = '';
  const body = makeEl('body');
  const doc = {
    readyState: 'complete',
    head: makeEl('head'),
    body,
    hidden: false,
    documentElement: makeEl('html'),
    createElement: makeEl,
    getElementById: (id) => elementsById.get(id) || null,
    querySelector(sel) {
      if (sel === '[data-testid="conversation-list-sidebar"]') return nativeList;
      if (sel === '[data-testid="side-question-tab-conversation"][data-cascade-id]') return sqConvEl;
      if (sel === '[data-testid="side-question-tab-header-title"]') return headerTitleSpan;
      if (sel === '[data-testid="toggle-aux-sidebar"]') return toggleAuxBtn;
      if (sel === '[data-tab-id="side_question__sq-1"]') return tab1Btn;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '[data-side-panel-strip="true"] [data-tab-id^="side_question__"]') return [tab1Btn, tab2Btn];
      if (sel === '[data-ag-sq-state]') return [tab1Wrap, tab2Wrap].filter((el) => el.hasAttribute('data-ag-sq-state'));
      if (sel === '[data-ag-sq-aux-state]') return toggleAuxBtn.hasAttribute('data-ag-sq-aux-state') ? [toggleAuxBtn] : [];
      return [];
    },
    addEventListener() {},
    removeEventListener() {}
  };

  const sandbox = {
    __agGetProjectOrganizerData(raw) {
      lastReqId = JSON.parse(raw).reqId;
    },
    __agSaveProjectOrganizerConfig() {},
    document: doc,
    location: { pathname: '/c/owner-1', href: 'https://127.0.0.1/c/owner-1', protocol: 'https:', hostname: '127.0.0.1', search: '', hash: '', assign() {} },
    history: { replaceState() {} },
    addEventListener() {},
    removeEventListener() {},
    setInterval(fn, ms) {
      intervals.push({ fn, ms });
      if (ms === 1000) liveProbeFn = fn;
      return intervals.length;
    },
    clearInterval() {},
    setTimeout(fn, ms) {
      const t = setTimeout(fn, ms);
      if (t && typeof t.unref === 'function') t.unref();
      return t;
    },
    clearTimeout,
    requestAnimationFrame: (fn) => { fn(); return 1; },
    cancelAnimationFrame() {},
    navigator: { platform: 'MacIntel' },
    console
  };
  sandbox.window = sandbox;
  sandbox.window.top = sandbox;
  sandbox.globalThis = sandbox;
  const bootPayload = {
    enabled: true,
    version: '1.4.1-test',
    modules: { projectOrganizer: true, metrics: false, promptSuggestions: false },
    projectOrganizer: {
      viewMode: 'categories',
      categories: [{ id: 'cat-net', name: '运维', collapsed: false }],
      projectCategory: { p1: 'cat-net' },
      expandedProjectIds: ['p1'],
      hibernatedProjectIds: [],
      projectNames: { p1: '网络设置' }
    }
  };
  const code = script.replace('})(__AG_BOOT_PAYLOAD__);', `})(${JSON.stringify(bootPayload)});`);
  vm.runInNewContext(code, sandbox);

  const flushMicrotasks = () => new Promise((r) => setImmediate(r));
  const flushTimers = () => new Promise((r) => setTimeout(r, 90));

  // Feed main conversation (IDLE) while its side question sq-1 is RUNNING
  sandbox.__ag_on_project_organizer_data(lastReqId, {
    ok: true,
    lsAvailable: true,
    conversations: [
      { id: 'owner-1', projectId: 'p1', title: 'Office AP Network Setup', runState: 'RUN_STATE_IDLE', updateTimeMs: Date.now() }
    ]
  });
  await flushMicrotasks();
  liveProbeFn();

  // 1) Running indicators on tab strip, header pill, aux toggle, and sidebar category row
  assert.equal(tab1Wrap.getAttribute('data-ag-sq-state'), 'running', 'Running side question tab should show running state');
  assert.equal(tab2Wrap.getAttribute('data-ag-sq-state'), null, 'Idle side question tab should have no state');
  const headerPill = elementsById.get('ag-sq-header-status');
  assert.ok(headerPill, 'Active running side question should render #ag-sq-header-status pill');
  assert.equal(headerPill.getAttribute('data-state'), 'running');
  assert.ok(headerPill.innerHTML.includes('进行中'));
  assert.equal(toggleAuxBtn.getAttribute('data-ag-sq-aux-state'), 'running', 'Aux toggle button should reflect running side question');

  const organizerBody = elementsById.get('ag-project-organizer-body');
  assert.ok(organizerBody.innerHTML.includes('data-side-state="running"'), 'Sidebar row should reflect running side question');
  assert.ok(organizerBody.innerHTML.includes('旁路·跑'), 'Sidebar row should render side-question running chip');
  assert.ok(organizerBody.innerHTML.includes('data-state="running"'), 'Project & category status should roll up running side question');

  // 2) User switches to another side-question tab (sq-2) while sq-1 finishes in background -> persistent completed + native toast
  mockState.sidePanelV2.conversationPanes['owner-1'].activeTabId = 'side_question__sq-2';
  sqConvEl.setAttribute('data-cascade-id', 'sq-2');
  emitSideState('sq-1', { status: 1, fullyIdle: true, backgroundTasks: [] });
  await flushTimers();

  assert.equal(tab1Wrap.getAttribute('data-ag-sq-state'), 'completed', 'Completed background side question tab should show completed state');
  assert.equal(toggleAuxBtn.getAttribute('data-ag-sq-aux-state'), 'completed', 'Aux toggle button should switch to completed badge');
  assert.ok(organizerBody.innerHTML.includes('data-side-state="completed"'), 'Sidebar row should show side-question completed state');
  assert.ok(organizerBody.innerHTML.includes('旁路·完'), 'Sidebar row should render side-question completed chip');
  assert.equal(sandbox.__ag_po_runtime_state.sideCompleted['sq-1'].dismissAt, 0, 'Unseen background completion should persist until viewed');

  const doneToast = dispatchedActions.find(
    (a) => a && a.type === 'notifications/addNotification' && a.payload && a.payload.tag === 'ag-side-question-done-sq-1'
  );
  assert.ok(doneToast, 'Background side question completion should dispatch native notification toast');
  assert.equal(doneToast.payload.title, '旁路提问已完成');
  assert.ok(doneToast.payload.message.includes('ROS Shenzhen Speed Test'));
  assert.equal(doneToast.payload.primaryAction.label, '查看');

  // 3) Clicking "查看" in toast opens sidePanelV2 tab + opens sidePanel + removes notification
  doneToast.payload.actionCallback();
  const setContentAct = dispatchedActions.find((a) => a && a.type === 'sidePanelV2/setContent');
  const openPanelAct = dispatchedActions.find((a) => a && a.type === 'sidePanel/setSidePanelOpen');
  const removeNotifAct = dispatchedActions.find(
    (a) => a && a.type === 'notifications/removeNotification' && a.payload === 'ag-side-question-done-sq-1'
  );
  assert.ok(setContentAct && setContentAct.payload.tabId === 'side_question__sq-1', 'Toast action should open sq-1 tab');
  assert.ok(openPanelAct && openPanelAct.payload.isOpen === true, 'Toast action should open side panel');
  assert.ok(removeNotifAct, 'Toast action should dismiss completion notification');
  assert.ok(
    sandbox.__ag_po_runtime_state.sideCompleted['sq-1'].dismissAt > Date.now(),
    'Opening completed side question should convert persistent badge to timed hold'
  );

  // 4) Clicking side-chip in sidebar also opens side question directly
  const prevSetCount = dispatchedActions.filter((a) => a && a.type === 'sidePanelV2/setContent').length;
  const chipBtn = makeEl('button');
  chipBtn.setAttribute('data-side-jump-owner', 'owner-1');
  chipBtn.setAttribute('data-side-jump-cid', 'sq-1');
  chipBtn.closest = (sel) => (sel === '[data-side-jump-cid]' ? chipBtn : null);
  organizerBody.dispatch('click', { target: chipBtn, preventDefault() {}, stopPropagation() {} });
  assert.equal(
    dispatchedActions.filter((a) => a && a.type === 'sidePanelV2/setContent').length,
    prevSetCount + 1,
    'Clicking sidebar side-chip should jump directly to that side question'
  );

  // 5) Cleanup disposes all registry subscriptions and removes DOM markers
  for (const fn of sandbox.__ag_cleanup_fns) fn();
  assert.ok(disposedSubCount >= 1, 'Cleanup must dispose trajectory registry subscriptions');
  assert.equal(elementsById.get('ag-sq-header-status'), undefined, 'Cleanup must remove #ag-sq-header-status');
  assert.equal(tab1Wrap.getAttribute('data-ag-sq-state'), null, 'Cleanup must clear data-ag-sq-state');
  assert.equal(toggleAuxBtn.getAttribute('data-ag-sq-aux-state'), null, 'Cleanup must clear data-ag-sq-aux-state');
});

test('Project organizer keeps project order fixed while running and supports long-press drag reorder for projects and categories', async () => {
  const runtimeDir = path.join(ROOT_DIR, 'core', 'runtime');
  const script = ['00-head.js', '20-theme-sync.js', '68-project-organizer.js', '90-tail.js']
    .map((f) => fs.readFileSync(path.join(runtimeDir, f), 'utf8'))
    .join('\n');

  const elementsById = new Map();
  const docListeners = new Map();
  const winListeners = new Map();
  let nextTimerId = 1;
  const fakeTimers = new Map();

  const makeEl = (tag) => {
    const attrs = new Map();
    const listeners = new Map();
    const el = {
      tagName: String(tag || 'DIV').toUpperCase(),
      id: '',
      children: [],
      parentElement: null,
      parentNode: null,
      textContent: '',
      innerHTML: '',
      scrollTop: 0,
      scrollHeight: 600,
      clientHeight: 600,
      style: {
        display: '',
        left: '',
        top: '',
        width: '',
        removeProperty() {},
        setProperty() {}
      },
      classList: { contains() { return false; }, toggle() {}, add() {}, remove() {} },
      _rect: { left: 0, top: 0, right: 260, bottom: 500, width: 260, height: 500 },
      getBoundingClientRect() {
        return this._rect;
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k === 'id') {
          this.id = String(v);
          elementsById.set(this.id, this);
        }
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      hasAttribute(k) {
        return attrs.has(k);
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      appendChild(child) {
        child.parentElement = this;
        child.parentNode = this;
        if (child.id) elementsById.set(child.id, child);
        this.children.push(child);
        return child;
      },
      insertBefore(child, ref) {
        child.parentElement = this;
        child.parentNode = this;
        if (child.id) elementsById.set(child.id, child);
        const idx = this.children.indexOf(ref);
        if (idx >= 0) this.children.splice(idx, 0, child);
        else this.children.push(child);
        return child;
      },
      remove() {
        if (this.id && elementsById.get(this.id) === this) elementsById.delete(this.id);
        if (this.parentElement) {
          const idx = this.parentElement.children.indexOf(this);
          if (idx >= 0) this.parentElement.children.splice(idx, 1);
        }
        this.parentElement = null;
        this.parentNode = null;
      },
      addEventListener(evt, fn) {
        if (!listeners.has(evt)) listeners.set(evt, []);
        listeners.get(evt).push(fn);
      },
      removeEventListener(evt, fn) {
        const arr = listeners.get(evt);
        if (!arr) return;
        const idx = arr.indexOf(fn);
        if (idx >= 0) arr.splice(idx, 1);
      },
      dispatch(evt, evObj) {
        for (const fn of (listeners.get(evt) || []).slice()) fn(evObj);
      },
      closest() {
        return null;
      },
      querySelector() {
        return null;
      },
      querySelectorAll() {
        return [];
      },
      contains() {
        return false;
      }
    };
    return el;
  };

  const host = makeEl('div');
  const nativeList = makeEl('div');
  nativeList.setAttribute('data-testid', 'conversation-list-sidebar');
  const nativeItems = [
    { type: 'header', id: 'header-p1', label: '我的手机', count: 2 },
    { type: 'header', id: 'header-p2', label: '网络设置', count: 3 },
    { type: 'header', id: 'header-p3', label: '环境与浏览器', count: 1 },
    { type: 'header', id: 'header-p4', label: '工具项目', count: 1 }
  ];
  nativeList.__reactFiber$test = {
    memoizedProps: { items: nativeItems },
    return: null
  };
  host.appendChild(nativeList);

  const head = makeEl('head');
  const body = makeEl('body');
  body.appendChild(host);
  const docEl = makeEl('html');

  const doc = {
    head,
    body,
    documentElement: docEl,
    readyState: 'complete',
    hidden: false,
    createElement: (tag) => makeEl(tag),
    getElementById: (id) => elementsById.get(id) || null,
    getElementsByTagName: (tag) => (tag === 'head' ? [head] : []),
    querySelector: (sel) => (sel === '[data-testid="conversation-list-sidebar"]' ? nativeList : null),
    querySelectorAll: (sel) => (sel === '[data-ag-po-host]' && host.hasAttribute('data-ag-po-host') ? [host] : []),
    addEventListener(evt, fn) {
      if (!docListeners.has(evt)) docListeners.set(evt, []);
      docListeners.get(evt).push(fn);
    },
    removeEventListener(evt, fn) {
      const arr = docListeners.get(evt);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    createTreeWalker: () => ({ nextNode: () => false })
  };

  let lastReqId = '';
  const savedConfigs = [];

  const sandbox = {
    console,
    setTimeout(fn, delay) {
      const id = nextTimerId++;
      fakeTimers.set(id, { fn, delay: Number(delay) || 0 });
      return id;
    },
    clearTimeout(id) {
      fakeTimers.delete(id);
    },
    setInterval: () => 1,
    clearInterval() {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    navigator: { platform: 'MacIntel' },
    document: doc,
    location: { pathname: '/c/conv-1', search: '', protocol: 'https:', hostname: '127.0.0.1' },
    addEventListener(evt, fn) {
      if (!winListeners.has(evt)) winListeners.set(evt, []);
      winListeners.get(evt).push(fn);
    },
    removeEventListener(evt, fn) {
      const arr = winListeners.get(evt);
      if (!arr) return;
      const idx = arr.indexOf(fn);
      if (idx >= 0) arr.splice(idx, 1);
    },
    __agGetProjectOrganizerData(raw) {
      const parsed = JSON.parse(raw);
      lastReqId = parsed.reqId;
    },
    __agSaveProjectOrganizerConfig(raw) {
      const parsed = JSON.parse(raw);
      savedConfigs.push(parsed.projectOrganizer);
    }
  };
  sandbox.window = sandbox;
  sandbox.window.top = sandbox;

  const dispatchWin = (evt, evObj) => {
    for (const fn of (winListeners.get(evt) || []).slice()) fn(evObj);
  };
  const dispatchDoc = (evt, evObj) => {
    for (const fn of (docListeners.get(evt) || []).slice()) fn(evObj);
  };
  const fireDragTimer = () => {
    for (const [id, t] of Array.from(fakeTimers.entries())) {
      if (t.delay === 240) {
        fakeTimers.delete(id);
        t.fn();
        return true;
      }
    }
    return false;
  };

  const bootPayload = {
    version: '1.4.1-test',
    enabled: true,
    modules: { metrics: false, projectOrganizer: true },
    projectOrganizer: {
      viewMode: 'categories',
      categories: [
        { id: 'cat_ops', name: '设备与运维', collapsed: false },
        { id: 'cat_tools', name: '工具软件', collapsed: false },
        { id: 'cat_idle', name: '归档分类', collapsed: true }
      ],
      projectCategory: { p1: 'cat_ops', p2: 'cat_ops', p3: 'cat_ops', p4: 'cat_tools' },
      projectOrder: ['p1', 'p2', 'p3', 'p4'],
      hibernatedProjectIds: [],
      expandedProjectIds: [],
      uncategorizedCollapsed: false,
      projectNames: { p1: '我的手机', p2: '网络设置', p3: '环境与浏览器', p4: '工具项目' }
    }
  };

  vm.runInNewContext(script.replace('})(__AG_BOOT_PAYLOAD__);', `})(${JSON.stringify(bootPayload)});`), sandbox);

  // 1) p3 starts running with newest updateTimeMs AND nativeItems flips order -> p1, p2, p3 MUST stay fixed!
  nativeItems.reverse();
  sandbox.__ag_on_project_organizer_data(lastReqId, {
    ok: true,
    lsAvailable: true,
    conversations: [
      { id: 'c1', projectId: 'p1', title: '任务1', runState: 'RUN_STATE_IDLE', updateTimeMs: 1000 },
      { id: 'c2', projectId: 'p2', title: '任务2', runState: 'RUN_STATE_IDLE', updateTimeMs: 2000 },
      { id: 'c3', projectId: 'p3', title: '任务3', runState: 'RUN_STATE_RUNNING', updateTimeMs: 99999999 }
    ]
  });
  await Promise.resolve();
  await Promise.resolve();

  const organizerBody = elementsById.get('ag-project-organizer-body');
  const idxP1 = organizerBody.innerHTML.indexOf('data-project-id="p1"');
  const idxP2 = organizerBody.innerHTML.indexOf('data-project-id="p2"');
  const idxP3 = organizerBody.innerHTML.indexOf('data-project-id="p3"');
  assert.ok(idxP1 < idxP2 && idxP2 < idxP3, 'Running project & native sidebar reorder must NOT make projects jump');

  // Helper to attach mock geometric tree onto organizerBody matching current rendered structure
  const buildMockGeometry = (catSpec) => {
    organizerBody._rect = { left: 0, top: 0, right: 260, bottom: 520, width: 260, height: 520 };
    const catEls = [];
    const projEls = new Map();
    const projHeadEls = new Map();
    const catHeadEls = new Map();

    let y = 10;
    for (const spec of catSpec) {
      const catEl = makeEl('div');
      if (spec.id) catEl.setAttribute('data-cat-id', spec.id);
      else catEl.setAttribute('data-uncat', '1');

      const headEl = makeEl('div');
      headEl.setAttribute('data-cat-toggle', spec.id || '__uncat__');
      headEl._rect = { left: 8, top: y, right: 252, bottom: y + 31, width: 244, height: 31 };
      const nameEl = makeEl('span');
      nameEl.textContent = spec.name;
      headEl.querySelector = (sel) => (sel === '.ag-po-cat-name' ? nameEl : null);
      headEl.closest = (sel) => {
        if (sel === '.ag-po-cat-head[data-cat-toggle]') return headEl;
        if (sel === '.ag-po-cat[data-cat-id]') return spec.id ? catEl : null;
        if (sel === '.ag-po-cat') return catEl;
        return null;
      };
      catHeadEls.set(spec.id || '__uncat__', headEl);

      const topY = y;
      y += 35;

      let listEl = null;
      const childProjEls = [];
      if (!spec.collapsed) {
        listEl = makeEl('div');
        const listTop = y;
        for (const p of spec.projects) {
          const pEl = makeEl('div');
          pEl.setAttribute('data-project-id', p.id);
          pEl._rect = { left: 26, top: y, right: 252, bottom: y + 32, width: 226, height: 32 };
          pEl.closest = (sel) => (sel === '.ag-po-cat' ? catEl : sel === '.ag-po-proj[data-project-id]' ? pEl : null);

          const pHead = makeEl('div');
          pHead.setAttribute('data-proj-toggle', p.id);
          pHead._rect = pEl._rect;
          const pName = makeEl('span');
          pName.textContent = p.name;
          pHead.querySelector = (sel) => (sel === '.ag-po-proj-name' ? pName : null);
          pHead.closest = (sel) => {
            if (sel === '.ag-po-proj-head[data-proj-toggle]' || sel === '[data-proj-toggle]') return pHead;
            if (sel === '.ag-po-proj[data-project-id]') return pEl;
            if (sel === '.ag-po-cat') return catEl;
            return null;
          };
          childProjEls.push(pEl);
          projEls.set(p.id, pEl);
          projHeadEls.set(p.id, pHead);
          y += 34;
        }
        listEl._rect = { left: 18, top: listTop, right: 252, bottom: Math.max(listTop + 20, y), width: 234, height: Math.max(20, y - listTop) };
        listEl.querySelectorAll = (sel) => (sel === '.ag-po-proj[data-project-id]' ? childProjEls : []);
      }

      catEl._rect = { left: 8, top: topY, right: 252, bottom: y, width: 244, height: y - topY };
      catEl.querySelector = (sel) => {
        if (sel === '.ag-po-cat-head') return headEl;
        if (sel === '.ag-po-cat-list') return listEl;
        return null;
      };
      catEl.querySelectorAll = (sel) => (sel === '.ag-po-proj[data-project-id]' ? childProjEls : []);
      catEls.push(catEl);
      y += 9;
    }

    organizerBody.querySelectorAll = (sel) => {
      if (sel === '.ag-po-cat[data-cat-id]') return catEls.filter((el) => el.hasAttribute('data-cat-id'));
      if (sel === '.ag-po-cat') return catEls;
      if (sel === '.ag-po-proj[data-project-id]') return Array.from(projEls.values());
      return [];
    };

    return { catEls, projEls, projHeadEls, catHeadEls };
  };

  let geom = buildMockGeometry([
    {
      id: 'cat_ops',
      name: '设备与运维',
      collapsed: false,
      projects: [
        { id: 'p1', name: '我的手机' },
        { id: 'p2', name: '网络设置' },
        { id: 'p3', name: '环境与浏览器' }
      ]
    },
    { id: 'cat_tools', name: '工具软件', collapsed: false, projects: [{ id: 'p4', name: '工具项目' }] },
    { id: 'cat_idle', name: '归档分类', collapsed: true, projects: [] }
  ]);

  // 2) Short click (<240ms) cancels arming and toggles project expansion normally
  const p1Head = geom.projHeadEls.get('p1');
  organizerBody.dispatch('pointerdown', { button: 0, pointerId: 1, clientX: 60, clientY: 50, target: p1Head });
  assert.equal(p1Head.getAttribute('data-press-arming'), '1', 'Pointerdown should arm long-press');
  dispatchWin('pointerup', { pointerId: 1, clientX: 60, clientY: 50 });
  assert.equal(elementsById.get('ag-po-drag-ghost'), undefined, 'Quick release must not activate drag ghost');
  assert.equal(p1Head.getAttribute('data-press-arming'), null);
  organizerBody.dispatch('click', { target: p1Head, preventDefault() {}, stopPropagation() {} });
  assert.ok(savedConfigs.length >= 1 && savedConfigs[savedConfigs.length - 1].expandedProjectIds.includes('p1'), 'Quick click must still toggle project expand');

  // 3) Moving > 6px before 240ms cancels arming
  const p2Head = geom.projHeadEls.get('p2');
  organizerBody.dispatch('pointerdown', { button: 0, pointerId: 2, clientX: 60, clientY: 90, target: p2Head });
  dispatchWin('pointermove', { pointerId: 2, clientX: 60, clientY: 105 });
  assert.equal(p2Head.getAttribute('data-press-arming'), null, 'Moving past slop before long-press must cancel arming');
  assert.equal(fireDragTimer(), false, 'Cancelled arming timer must be cleared');

  // 4) Long-press p3 and drag above p1 within cat_ops -> projectOrder becomes [p3, p1, p2, p4], trailing click suppressed
  const p3Head = geom.projHeadEls.get('p3');
  const prevSavedCount = savedConfigs.length;
  organizerBody.dispatch('pointerdown', { button: 0, pointerId: 3, clientX: 60, clientY: 125, target: p3Head });
  assert.equal(fireDragTimer(), true, 'Holding 240ms should activate drag');
  assert.ok(elementsById.get('ag-po-drag-ghost'), 'Active drag should render #ag-po-drag-ghost');
  assert.equal(docEl.getAttribute('data-ag-po-dragging'), 'project');
  // Move above p1 (p1 is at y=45..77, mid=61 -> y=48 places insertIndex=0)
  dispatchWin('pointermove', { pointerId: 3, clientX: 60, clientY: 48, preventDefault() {} });
  assert.equal(elementsById.get('ag-po-drop-line').style.display, 'block', 'Drop indicator line should be visible');
  dispatchWin('pointerup', { pointerId: 3, clientX: 60, clientY: 48 });

  assert.equal(elementsById.get('ag-po-drag-ghost'), undefined, 'Ghost should be removed after drop');
  assert.equal(docEl.getAttribute('data-ag-po-dragging'), null, 'Dragging attribute should clear after drop');
  assert.equal(savedConfigs.length, prevSavedCount + 1, 'Project reorder should persist config');
  assert.deepEqual(savedConfigs[savedConfigs.length - 1].projectOrder, ['p3', 'p1', 'p2', 'p4']);
  assert.equal(savedConfigs[savedConfigs.length - 1].projectCategory.p3, 'cat_ops');

  // Trailing synthetic click immediately after drag release must be swallowed (must NOT toggle p3 expand)
  let clickPrevented = false;
  organizerBody.dispatch('click', {
    target: p3Head,
    preventDefault() { clickPrevented = true; },
    stopPropagation() {}
  });
  assert.equal(clickPrevented, true, 'Trailing click after long-press drag must be suppressed');
  assert.equal(savedConfigs[savedConfigs.length - 1].expandedProjectIds.includes('p3'), false);

  // 5) Long-press p2 and drag onto collapsed category header cat_idle -> moves p2 into cat_idle
  geom = buildMockGeometry([
    {
      id: 'cat_ops',
      name: '设备与运维',
      collapsed: false,
      projects: [
        { id: 'p3', name: '环境与浏览器' },
        { id: 'p1', name: '我的手机' },
        { id: 'p2', name: '网络设置' }
      ]
    },
    { id: 'cat_tools', name: '工具软件', collapsed: false, projects: [{ id: 'p4', name: '工具项目' }] },
    { id: 'cat_idle', name: '归档分类', collapsed: true, projects: [] }
  ]);
  const idleHead = geom.catHeadEls.get('cat_idle');
  const idleMidY = (idleHead._rect.top + idleHead._rect.bottom) / 2;
  organizerBody.dispatch('pointerdown', { button: 0, pointerId: 4, clientX: 60, clientY: 120, target: geom.projHeadEls.get('p2') });
  assert.equal(fireDragTimer(), true);
  dispatchWin('pointermove', { pointerId: 4, clientX: 60, clientY: idleMidY, preventDefault() {} });
  assert.equal(idleHead.getAttribute('data-drop-into'), '1', 'Hovering collapsed category should highlight drop-into target');
  dispatchWin('pointerup', { pointerId: 4, clientX: 60, clientY: idleMidY });
  assert.equal(savedConfigs[savedConfigs.length - 1].projectCategory.p2, 'cat_idle', 'Project should move into collapsed target category');

  // 6) Long-press category cat_tools and drag above cat_ops -> categories reordered
  geom = buildMockGeometry([
    {
      id: 'cat_ops',
      name: '设备与运维',
      collapsed: false,
      projects: [
        { id: 'p3', name: '环境与浏览器' },
        { id: 'p1', name: '我的手机' }
      ]
    },
    { id: 'cat_tools', name: '工具软件', collapsed: false, projects: [{ id: 'p4', name: '工具项目' }] },
    { id: 'cat_idle', name: '归档分类', collapsed: true, projects: [] }
  ]);
  const toolsHead = geom.catHeadEls.get('cat_tools');
  organizerBody.dispatch('pointerdown', {
    button: 0,
    pointerId: 5,
    clientX: 60,
    clientY: toolsHead._rect.top + 10,
    target: toolsHead
  });
  assert.equal(fireDragTimer(), true, 'Long-press on category header should activate category drag');
  assert.equal(docEl.getAttribute('data-ag-po-dragging'), 'category');
  dispatchWin('pointermove', { pointerId: 5, clientX: 60, clientY: 18, preventDefault() {} });
  dispatchWin('pointerup', { pointerId: 5, clientX: 60, clientY: 18 });
  assert.deepEqual(
    savedConfigs[savedConfigs.length - 1].categories.map((c) => c.id),
    ['cat_tools', 'cat_ops', 'cat_idle'],
    'Dragging category upward should persist reordered categories'
  );

  // 7) Escape cancels active drag without saving
  const savedBeforeEsc = savedConfigs.length;
  const opsHead = geom.catHeadEls.get('cat_ops');
  organizerBody.dispatch('pointerdown', { button: 0, pointerId: 6, clientX: 60, clientY: 30, target: opsHead });
  assert.equal(fireDragTimer(), true);
  dispatchDoc('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(elementsById.get('ag-po-drag-ghost'), undefined, 'Escape should cancel active drag and remove ghost');
  assert.equal(docEl.getAttribute('data-ag-po-dragging'), null);
  assert.equal(savedConfigs.length, savedBeforeEsc, 'Cancelled drag must not persist config');

  // 同一来源区内已有合法落点，指针松开时已越过分区边界，不能沿用原落点。
  const section = makeEl('section');
  section.setAttribute('data-po-location', '');
  section._rect = {left:0,top:0,right:260,bottom:300,width:260,height:300};
  section.querySelectorAll = organizerBody.querySelectorAll;
  for (const head of [opsHead, geom.projHeadEls.get('p1')]) {
    const closest = head.closest;
    head.closest = sel => sel === '[data-po-location]' ? section : closest(sel);
    organizerBody.dispatch('pointerdown', {button:0, pointerId:7, clientX:60, clientY:50, target:head});
    assert.equal(fireDragTimer(),true);
    dispatchWin('pointermove',{pointerId:7,clientX:60,clientY:210,preventDefault() {}});
    dispatchWin('pointerup',{pointerId:7,clientX:60,clientY:310});
    assert.equal(savedConfigs.length,savedBeforeEsc);
  }

  for (const fn of sandbox.__ag_cleanup_fns) fn();
});

test('Project organizer keeps conversations running during background tasks/subagents and avoids premature 已完成 badges', async () => {
  const runtimeDir = path.join(ROOT_DIR, 'core', 'runtime');
  const script = ['00-head.js', '20-theme-sync.js', '68-project-organizer.js', '90-tail.js']
    .map((f) => fs.readFileSync(path.join(runtimeDir, f), 'utf8'))
    .join('\n');

  const elementsById = new Map();
  let liveProbeFn = null;
  let liveStateVal = {
    hasProvider: true,
    matched: true,
    hasTrajectory: true,
    effRunStatus: 1,
    stopBtnActive: false,
    activeBgTaskCount: 1,
    hasActiveBackgroundTasks: true,
    hasBackgroundWork: true
  };

  function makeEl(tag, id = '') {
    const attrs = new Map();
    const el = {
      tagName: String(tag || 'DIV').toUpperCase(),
      nodeType: 1,
      id,
      className: '',
      style: {},
      children: [],
      parentElement: null,
      _html: '',
      get innerHTML() { return this._html; },
      set innerHTML(v) { this._html = String(v || ''); },
      get textContent() { return this._html.replace(/<[^>]+>/g, ''); },
      set textContent(v) { this._html = String(v || ''); },
      setAttribute(k, v) { attrs.set(k, String(v)); if (k === 'id') { this.id = String(v); elementsById.set(this.id, this); } },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      removeAttribute(k) { attrs.delete(k); },
      hasAttribute(k) { return attrs.has(k); },
      addEventListener(type, fn) {
        if (!this._listeners) this._listeners = new Map();
        const arr = this._listeners.get(type) || [];
        arr.push(fn);
        this._listeners.set(type, arr);
      },
      dispatch(type, ev) {
        for (const fn of (this._listeners?.get(type) || [])) fn(ev);
      },
      removeEventListener() {},
      getBoundingClientRect() {
        return { left: 8, right: 80, top: 8, bottom: 36, width: 72, height: 28 };
      },
      appendChild(c) { c.parentElement = this; this.children.push(c); if (c.id) elementsById.set(c.id, c); return c; },
      insertBefore(c) { c.parentElement = this; this.children.unshift(c); if (c.id) elementsById.set(c.id, c); return c; },
      remove() { if (this.id) elementsById.delete(this.id); },
      closest() { return null; },
      querySelector() { return null; },
      querySelectorAll() { return []; }
    };
    if (id) elementsById.set(id, el);
    return el;
  }

  const sidebar = makeEl('div', 'native-sidebar');
  sidebar.setAttribute('data-testid', 'conversation-list-sidebar');
  const nativeBgIcon = makeEl('svg');
  nativeBgIcon.setAttribute('data-testid', 'status-task-running');
  const rowLink = makeEl('a');
  rowLink.setAttribute('href', '/c/conv-bg-2');
  const nativeRow = makeEl('div');
  nativeRow.setAttribute('data-testid', 'conversation-row-sidebar');
  nativeRow.querySelector = (sel) => {
    if (sel.includes('a[href^="/c/"]')) return rowLink;
    if (sel.includes('status-task-running') && nativeBgIcon.attached) return nativeBgIcon;
    return null;
  };
  nativeBgIcon.attached = true;
  sidebar.querySelectorAll = (sel) => (sel.includes('conversation-row-sidebar') ? [nativeRow] : []);

  const mockReduxState = {
    trajectorySummaries: {
      summaries: {
        'conv-bg-1': { status: 1, notFullyIdle: true, backgroundTaskCount: 1, hasRunningSubagents: false, annotations: {} },
        'conv-bg-2': { status: 1, notFullyIdle: false, backgroundTaskCount: 0, hasRunningSubagents: false, annotations: {} }
      },
      indexes: { active: { 'conv-bg-1': true }, activeSubagentsByParent: {} }
    },
    sidePanelV2: { conversationPanes: {} },
    sidePanel: { conversationPanes: {} }
  };
  sidebar.__reactFiber$test = {
    memoizedProps: {
      items: [{ type: 'header', id: 'header-p1', label: '发票系统', count: 2 }]
    },
    return: {
      memoizedProps: { value: { store: { getState: () => mockReduxState, dispatch() {} } } },
      return: null
    }
  };

  const scrollHost = makeEl('div');
  scrollHost.className = 'flex-1 overflow-y-auto';
  scrollHost.appendChild(sidebar);
  sidebar.parentElement = scrollHost;

  const doc = {
    hidden: false,
    head: makeEl('head'),
    documentElement: makeEl('html'),
    body: makeEl('body'),
    getElementById: (id) => elementsById.get(id) || null,
    getElementsByTagName: () => [],
    createElement: (tag) => makeEl(tag),
    querySelector: (sel) => (sel === '[data-testid="conversation-list-sidebar"]' ? sidebar : null),
    querySelectorAll: () => [],
    addEventListener() {},
    removeEventListener() {}
  };

  let lastReqId = '';
  const timeouts = [];
  const sandbox = {
    window: null,
    document: doc,
    navigator: { platform: 'MacIntel' },
    addEventListener() {},
    removeEventListener() {},
    location: { pathname: '/c/conv-bg-1', href: 'http://127.0.0.1/c/conv-bg-1' },
    history: { pushState() {}, replaceState() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: (fn) => { fn(); return 1; },
    cancelAnimationFrame() {},
    setTimeout: (fn, ms) => {
      const rec = { id: timeouts.length + 1, fn, ms, cleared: false };
      timeouts.push(rec);
      return rec.id;
    },
    clearTimeout: (id) => {
      const rec = timeouts.find((t) => t.id === id);
      if (rec) rec.cleared = true;
    },
    setInterval: (fn, ms) => { if (ms === 1000) liveProbeFn = fn; return 1; },
    clearInterval() {},
    console,
    Date,
    Math,
    JSON,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Promise,
    RegExp,
    Error,
    readLiveCascadeRuntimeState: () => liveStateVal,
    __agGetProjectOrganizerData(raw) {
      const parsed = JSON.parse(raw);
      lastReqId = parsed.reqId;
    },
    __agSaveProjectOrganizerConfig: () => {}
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.top = sandbox;

  const triggerRefresh = () => {
    const pending = timeouts.filter((t) => !t.cleared);
    const next = pending[pending.length - 1];
    if (next) {
      next.cleared = true;
      next.fn();
    }
  };

  const bootPayload = {
    enabled: true,
    version: '1.5.1-test',
    modules: { projectOrganizer: true, metrics: false, promptSuggestions: false },
    projectOrganizer: {
      viewMode: 'categories',
      categories: [{ id: 'cat-1', name: '业务', collapsed: false }],
      projectCategory: { p1: 'cat-1' },
      expandedProjectIds: ['p1'],
      hibernatedProjectIds: [],
      projectNames: { p1: '发票系统' }
    }
  };
  vm.runInNewContext(script.replace('})(__AG_BOOT_PAYLOAD__);', `})(${JSON.stringify(bootPayload)});`), sandbox);

  try {
    // 1) Initial load: both conversations running
    assert.ok(lastReqId, 'Initial fetchOrganizerData should issue a request');
    sandbox.__ag_on_project_organizer_data(lastReqId, {
      ok: true,
      lsAvailable: true,
      conversations: [
        { id: 'conv-bg-1', projectId: 'p1', title: '核查发票接口', runState: 'RUN_STATE_RUNNING', updateTimeMs: Date.now() },
        { id: 'conv-bg-2', projectId: 'p1', title: '后台巡检任务', runState: 'RUN_STATE_RUNNING', updateTimeMs: Date.now() }
      ]
    });
    await new Promise((r) => setImmediate(r));
    liveProbeFn();

    const body = elementsById.get('ag-project-organizer-body');
    assert.ok(body, 'ag-project-organizer-body should be mounted');
    assert.ok(body.innerHTML.includes('2 运行中'), 'Both background-working conversations must remain running');
    assert.ok(!body.innerHTML.includes('已完成'), 'Must NOT display 已完成 while background tasks are active');
    assert.equal(sandbox.__ag_po_runtime_state.completed['conv-bg-1'], undefined);
    assert.equal(sandbox.__ag_po_runtime_state.completed['conv-bg-2'], undefined);

    // 2) Daemon reports RUN_STATE_IDLE while conv-bg-1 has Redux notFullyIdle/backgroundTaskCount=1 + live hasBackgroundWork,
    //    and conv-bg-2 has native sidebar [data-testid="status-task-running"] icon -> BOTH must remain running!
    triggerRefresh();
    sandbox.__ag_on_project_organizer_data(lastReqId, {
      ok: true,
      lsAvailable: true,
      conversations: [
        { id: 'conv-bg-1', projectId: 'p1', title: '核查发票接口', runState: 'RUN_STATE_IDLE', updateTimeMs: Date.now() },
        { id: 'conv-bg-2', projectId: 'p1', title: '后台巡检任务', runState: 'RUN_STATE_IDLE', updateTimeMs: Date.now() }
      ]
    });
    await new Promise((r) => setImmediate(r));
    liveProbeFn();
    assert.ok(body.innerHTML.includes('2 运行中'), 'Must remain 2 运行中 when daemon reports IDLE during active background tasks');
    assert.ok(!body.innerHTML.includes('已完成'), 'Must NOT display 已完成 while background tasks are still active');

    // 3) Once real background work finishes (notFullyIdle=false, even if a daemon keeps backgroundTaskCount=1) -> transitions to 已完成
    mockReduxState.trajectorySummaries.summaries['conv-bg-1'] = { status: 1, notFullyIdle: false, backgroundTaskCount: 1, hasRunningSubagents: false, annotations: {} };
    mockReduxState.trajectorySummaries.indexes.active = {};
    liveStateVal = {
      hasProvider: true,
      matched: true,
      hasTrajectory: true,
      effRunStatus: 1,
      stopBtnActive: false,
      activeBgTaskCount: 0,
      hasActiveBackgroundTasks: false,
      hasBackgroundWork: false
    };
    nativeBgIcon.attached = false;
    liveProbeFn();

    assert.ok(body.innerHTML.includes('2 已完成'), 'Should transition cleanly to 2 已完成 once background tasks finish');

    // Explicit Redux idle must clear stale ListConversations state, with and without a native row.
    const idleLiveState = liveStateVal;
    liveStateVal = { matched: false, hasProvider: false };
    sandbox.__ag_on_project_organizer_data(lastReqId, {
      ok: true,
      lsAvailable: true,
      conversations: [
        { id: 'conv-bg-1', projectId: 'p1', title: '核查发票接口（旧运行状态）', runState: 'RUN_STATE_RUNNING' },
        { id: 'conv-bg-2', projectId: 'p1', title: '后台巡检任务', runState: 'RUN_STATE_RUNNING' }
      ]
    });
    await new Promise((r) => setImmediate(r));
    liveProbeFn();
    assert.ok(body.innerHTML.includes('核查发票接口（旧运行状态）'), 'Stale ListConversations response must be rendered');
    assert.ok(!body.innerHTML.includes('data-run-state="running"'), 'Explicit Redux idle must override stale list running state');

    // Cached metrics from a previous visit must not revive a finished background conversation.
    liveStateVal = idleLiveState;
    sandbox.__ag_metrics_by_cid = {
      'conv-bg-1': { session: { status: 'running' } },
      'conv-bg-2': { status: { pendingKind: 'tool' } }
    };
    sandbox.__ag_metrics_received_at = { 'conv-bg-1': Date.now() - 1000, 'conv-bg-2': Date.now() - 1000 };
    liveProbeFn();
    assert.ok(!body.innerHTML.includes('data-run-state="running"'), 'Background stale tool metrics must be ignored');
    liveStateVal = { matched: false, hasProvider: false };
    for (const nextCid of ['conv-bg-2', 'conv-bg-1', 'conv-bg-2']) {
      sandbox.location.pathname = '/c/' + nextCid;
      liveProbeFn();
      assert.ok(!body.innerHTML.includes('data-run-state="running"'), 'Navigation must not revive finished conversations from stale metrics');
    }
    sandbox.__ag_metrics_received_at['conv-bg-2'] = Date.now();
    liveProbeFn();
    assert.ok(body.innerHTML.includes('data-run-state="running"'), 'Fresh active metrics must still report running');

  } finally {
    for (const fn of sandbox.__ag_cleanup_fns || []) fn();
  }
});

test('Main conversation titlebar renders side-question-style status pill (running elapsed, completed hold, split panes, native view, and cleanup)', async () => {
  const runtimeDir = path.join(ROOT_DIR, 'core', 'runtime');
  const script = ['00-head.js', '20-theme-sync.js', '68-project-organizer.js', '90-tail.js']
    .map((f) => fs.readFileSync(path.join(runtimeDir, f), 'utf8'))
    .join('\n');

  let fakeNow = 1797299000000;
  class FakeDate extends Date {
    constructor(...args) {
      super(...(args.length ? args : [fakeNow]));
    }
    static now() {
      return fakeNow;
    }
  }

  const elementsById = new Map();
  const allCreatedEls = new Set();
  const makeEl = (tag) => {
    const attrs = new Map();
    const el = {
      tagName: String(tag || 'div').toUpperCase(),
      attrs,
      children: [],
      parentElement: null,
      _id: '',
      className: '',
      innerHTML: '',
      textContent: '',
      style: {},
      get id() { return this._id; },
      set id(v) {
        if (this._id && elementsById.get(this._id) === this) elementsById.delete(this._id);
        this._id = String(v || '');
        if (this._id) elementsById.set(this._id, this);
      },
      setAttribute(k, v) {
        if (k === 'id') { this.id = v; return; }
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        if (k === 'id') return this._id || null;
        return attrs.has(k) ? attrs.get(k) : null;
      },
      hasAttribute(k) { return k === 'id' ? Boolean(this._id) : attrs.has(k); },
      removeAttribute(k) {
        if (k === 'id') { this.id = ''; return; }
        attrs.delete(k);
      },
      appendChild(child) {
        if (child.parentElement && child.parentElement !== this) {
          child.parentElement.children = child.parentElement.children.filter((c) => c !== child);
        }
        child.parentElement = this;
        if (!this.children.includes(child)) this.children.push(child);
        return child;
      },
      insertBefore(child, ref) {
        if (child.parentElement) {
          child.parentElement.children = child.parentElement.children.filter((c) => c !== child);
        }
        child.parentElement = this;
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx >= 0) this.children.splice(idx, 0, child);
        else this.children.push(child);
        return child;
      },
      remove() {
        if (this.parentElement) {
          this.parentElement.children = this.parentElement.children.filter((c) => c !== this);
          this.parentElement = null;
        }
        if (this._id && elementsById.get(this._id) === this) elementsById.delete(this._id);
        allCreatedEls.delete(this);
      },
      contains(target) {
        let cur = target;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentElement;
        }
        return false;
      },
      closest(sel) {
        let cur = this;
        while (cur) {
          if (sel === 'nav' && cur.tagName === 'NAV') return cur;
          cur = cur.parentElement;
        }
        return null;
      },
      querySelector(sel) {
        const stack = [...this.children];
        while (stack.length) {
          const cur = stack.shift();
          if (sel === '[data-testid="breadcrumb-segment"]' && cur.getAttribute('data-testid') === 'breadcrumb-segment') return cur;
          if (sel === 'nav' && cur.tagName === 'NAV') return cur;
          stack.push(...cur.children);
        }
        return null;
      },
      querySelectorAll() { return []; },
      addEventListener() {},
      removeEventListener() {}
    };
    allCreatedEls.add(el);
    return el;
  };

  const makeTitlebar = (cid, titleText) => {
    const tb = makeEl('div');
    tb.className = 'flex w-full min-w-0 select-none items-center justify-between overflow-hidden @container/titlebar';
    const leftWrap = makeEl('div');
    leftWrap.className = 'agy-layout-vars flex items-center gap-1 min-w-0 pl-2 text-secondary-foreground';
    const navWrap = makeEl('div');
    navWrap.className = 'flex items-center min-w-0';
    const nav = makeEl('nav');
    const ol = makeEl('ol');
    const li = makeEl('li');
    const seg = makeEl('span');
    seg.setAttribute('data-testid', 'breadcrumb-segment');
    seg.textContent = titleText;
    li.appendChild(seg);
    ol.appendChild(li);
    nav.appendChild(ol);
    navWrap.appendChild(nav);
    leftWrap.appendChild(navWrap);
    const rightToolbar = makeEl('div');
    rightToolbar.setAttribute('data-testid', 'pane-titlebar-toolbar');
    tb.appendChild(leftWrap);
    tb.appendChild(rightToolbar);
    if (cid) {
      tb.__reactFiber$test = { memoizedProps: {}, return: { memoizedProps: { cascadeId: cid }, return: null } };
    }
    return { tb, leftWrap, navWrap, rightToolbar };
  };

  const primaryTb = makeTitlebar('conv-main-1', '对话提前结束异常反馈');
  const splitTb = makeTitlebar('conv-split-2', '分屏并行任务');
  let activeTitlebars = [primaryTb.tb];

  const mockReduxState = {
    trajectorySummaries: {
      summaries: {
        'conv-main-1': {
          status: 2,
          notFullyIdle: true,
          lastUserInputStepIndex: 10,
          lastUserInputTime: { seconds: BigInt(Math.floor((fakeNow - 4000) / 1000)), nanos: 0 },
          annotations: {}
        },
        'conv-split-2': {
          status: 2,
          notFullyIdle: true,
          lastUserInputTime: { seconds: BigInt(Math.floor((fakeNow - 9000) / 1000)), nanos: 0 },
          annotations: {}
        }
      },
      indexes: { active: { 'conv-main-1': true, 'conv-split-2': true }, activeSubagentsByParent: {} }
    },
    sidePanelV2: { conversationPanes: {} },
    sidePanel: { isOpen: false }
  };
  const mockStore = { getState: () => mockReduxState, dispatch: () => {} };

  const sidebarHost = makeEl('div');
  const sidebarList = makeEl('div');
  sidebarList.setAttribute('data-testid', 'conversation-list-sidebar');
  sidebarList.__reactFiber$test = {
    memoizedProps: { items: [{ type: 'header', id: 'header-p1', label: 'Antigravity客户端功能', count: 2 }] },
    return: {
      dependencies: { firstContext: { memoizedValue: { store: mockStore }, next: null } },
      return: null
    }
  };
  sidebarHost.appendChild(sidebarList);

  let liveStateVal = {
    hasProvider: true,
    matched: true,
    hasTrajectory: true,
    effRunStatus: 2,
    stopBtnActive: true,
    hasBackgroundWork: false
  };
  let liveProbeFn = null;
  let routeFn = null;
  let lastReqId = '';
  const body = makeEl('body');
  const doc = {
    readyState: 'complete',
    head: makeEl('head'),
    body,
    hidden: false,
    documentElement: makeEl('html'),
    getElementsByTagName: (t) => (t === 'head' ? [doc.head] : []),
    createElement: makeEl,
    getElementById: (id) => elementsById.get(id) || null,
    querySelector(sel) {
      if (sel === '[data-testid="conversation-list-sidebar"]') return sidebarList;
      if (sel === '[class*="@container/titlebar"]') return activeTitlebars[0] || null;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '[class*="@container/titlebar"]') return activeTitlebars.slice();
      if (sel === '.ag-main-header-status') {
        return Array.from(allCreatedEls).filter((el) => el.parentElement && el.className === 'ag-main-header-status');
      }
      return [];
    },
    addEventListener() {},
    removeEventListener() {}
  };

  const loc = {
    pathname: '/c/conv-main-1',
    href: 'http://127.0.0.1/c/conv-main-1',
    protocol: 'http:',
    hostname: '127.0.0.1',
    search: '',
    hash: ''
  };

  const sandbox = {
    document: doc,
    location: loc,
    navigator: { platform: 'MacIntel' },
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: (fn) => { fn(); return 1; },
    cancelAnimationFrame() {},
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: (fn, ms) => {
      if (ms === 1000) {
        if (!routeFn) routeFn = fn;
        else liveProbeFn = fn;
      }
      return 1;
    },
    clearInterval() {},
    console,
    Date: FakeDate,
    Math,
    JSON,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Promise,
    RegExp,
    Error,
    BigInt,
    readLiveCascadeRuntimeState: () => liveStateVal,
    __agGetProjectOrganizerData(raw) { lastReqId = JSON.parse(raw).reqId; },
    __agSaveProjectOrganizerConfig() {}
  };
  sandbox.window = sandbox;
  sandbox.self = sandbox;
  sandbox.top = sandbox;

  const bootPayload = {
    enabled: true,
    version: '1.5.1-test',
    modules: { projectOrganizer: true, metrics: false, promptSuggestions: false },
    projectOrganizer: {
      viewMode: 'categories',
      categories: [{ id: 'cat-1', name: '项目', collapsed: false }],
      projectCategory: { p1: 'cat-1' },
      expandedProjectIds: ['p1'],
      hibernatedProjectIds: [],
      projectNames: { p1: 'Antigravity客户端功能' }
    }
  };
  vm.runInNewContext(script.replace('})(__AG_BOOT_PAYLOAD__);', `})(${JSON.stringify(bootPayload)});`), sandbox);

  try {
    sandbox.__ag_on_project_organizer_data(lastReqId, {
      ok: true,
      lsAvailable: true,
      conversations: [
        { id: 'conv-main-1', projectId: 'p1', title: '对话提前结束异常反馈', runState: 'RUN_STATE_IDLE', updateTimeMs: fakeNow },
        { id: 'conv-split-2', projectId: 'p1', title: '分屏并行任务', runState: 'RUN_STATE_RUNNING', updateTimeMs: fakeNow }
      ]
    });
    await new Promise((r) => setImmediate(r));
    liveProbeFn();

    // 1) Running capsule mounted directly inside leftWrap right after breadcrumb navWrap, using Redux lastUserInputTime (4s ago)
    const mainPill = elementsById.get('ag-main-header-status');
    assert.ok(mainPill, 'Running main conversation should mount #ag-main-header-status');
    assert.equal(mainPill.parentElement, primaryTb.leftWrap, 'Capsule must mount inside leftWrap right beside breadcrumb title');
    assert.equal(primaryTb.leftWrap.children[primaryTb.leftWrap.children.length - 1], mainPill, 'Capsule must be appended after breadcrumb wrapper');
    assert.equal(mainPill.getAttribute('data-state'), 'running');
    assert.ok(mainPill.innerHTML.includes('进行中 · 4s'), `Expected 4s elapsed from lastUserInputTime, got: ${mainPill.innerHTML}`);

    // 2) Elapsed time increments on subsequent ticks
    fakeNow += 3000;
    liveProbeFn();
    assert.ok(mainPill.innerHTML.includes('进行中 · 7s'), `Expected 7s elapsed, got: ${mainPill.innerHTML}`);

    // 3) Split-pane support: both titlebars render independent capsules; only active pane holds unique #ag-main-header-status
    activeTitlebars = [primaryTb.tb, splitTb.tb];
    liveProbeFn();
    const splitPill = splitTb.leftWrap.children.find((c) => c.className === 'ag-main-header-status');
    assert.ok(splitPill, 'Second split-pane titlebar should render its own status capsule');
    assert.equal(splitPill.id, '', 'Non-primary split-pane capsule must not duplicate #ag-main-header-status id');
    assert.equal(splitPill.getAttribute('data-cascade-id'), 'conv-split-2');
    assert.ok(splitPill.innerHTML.includes('进行中 · 12s'), `Expected split pane 12s elapsed, got: ${splitPill.innerHTML}`);
    assert.equal(elementsById.get('ag-main-header-status'), mainPill, 'Primary active pane keeps #ag-main-header-status');

    // 4) Primary conversation finishes -> transitions to completed green pill, then expires after 12s hold
    activeTitlebars = [primaryTb.tb];
    mockReduxState.trajectorySummaries.summaries['conv-main-1'] = { status: 1, notFullyIdle: false, annotations: {} };
    delete mockReduxState.trajectorySummaries.indexes.active['conv-main-1'];
    liveStateVal = { hasProvider: true, matched: true, hasTrajectory: true, effRunStatus: 1, stopBtnActive: false, hasBackgroundWork: false };
    liveProbeFn();
    assert.equal(mainPill.getAttribute('data-state'), 'completed');
    assert.ok(mainPill.innerHTML.includes('已完成'), `Expected 已完成 pill, got: ${mainPill.innerHTML}`);
    assert.equal(splitTb.leftWrap.children.find((c) => c.className === 'ag-main-header-status'), undefined, 'Removed split pane pill must be cleaned up');

    // Same user input wakes up after a brief idle state; backend metrics covers missing live state.
    const sameInput = { lastUserInputStepIndex: 10,
      lastUserInputTime: { seconds: BigInt(Math.floor((fakeNow - 7000) / 1000)), nanos: 0 } };
    Object.assign(mockReduxState.trajectorySummaries.summaries['conv-main-1'], sameInput);
    sandbox.__ag_metrics_by_cid = { 'conv-main-1': { session: { status: 'running' } } };
    liveStateVal = { matched: false, hasProvider: false };
    fakeNow += 2000;
    liveProbeFn();
    assert.equal(mainPill.getAttribute('data-state'), 'running');
    assert.ok(mainPill.innerHTML.includes('进行中 · 9s'), mainPill.innerHTML);
    sandbox.__ag_metrics_by_cid['conv-main-1'] = { status: { pendingKind: 'tool' } };
    liveProbeFn();
    assert.equal(mainPill.getAttribute('data-state'), 'running');
    // Explicit live idle wins over stale backend metrics.
    liveStateVal = { hasProvider: true, matched: true, hasTrajectory: true, effRunStatus: 1 };
    liveProbeFn();
    assert.equal(mainPill.getAttribute('data-state'), 'completed');
    delete sandbox.__ag_metrics_by_cid;

    fakeNow += 13000;
    liveProbeFn();
    assert.equal(elementsById.get('ag-main-header-status'), undefined, 'Completed pill must disappear after ACTIVE_DONE_HOLD_MS');

    // 5) Starting a fresh turn (idle -> running) resets timer from now instead of stale lastUserInputTime
    mockReduxState.trajectorySummaries.summaries['conv-main-1'] = {
      status: 2,
      notFullyIdle: true,
      lastUserInputStepIndex: 20,
      lastUserInputTime: { seconds: BigInt(Math.floor((fakeNow - 60000) / 1000)), nanos: 0 },
      annotations: {}
    };
    mockReduxState.trajectorySummaries.indexes.active['conv-main-1'] = true;
    liveStateVal = { hasProvider: true, matched: true, hasTrajectory: true, effRunStatus: 2, stopBtnActive: true, hasBackgroundWork: false };
    liveProbeFn();
    const restartedPill = elementsById.get('ag-main-header-status');
    assert.ok(restartedPill, 'Restarted conversation should mount status pill');
    assert.ok(restartedPill.innerHTML.includes('进行中') && !restartedPill.innerHTML.includes('1m'), `Fresh turn must start from 0s, got: ${restartedPill.innerHTML}`);
    fakeNow += 2000;
    liveProbeFn();
    assert.ok(restartedPill.innerHTML.includes('进行中 · 2s'), `Expected 2s after restart, got: ${restartedPill.innerHTML}`);

    // 6) Navigating away to non-conversation route removes the pill immediately
    loc.pathname = '/';
    loc.href = 'http://127.0.0.1/';
    primaryTb.tb.__reactFiber$test = { memoizedProps: {}, return: null };
    routeFn();
    assert.equal(elementsById.get('ag-main-header-status'), undefined, 'Non-conversation route must remove header status pill');
  } finally {
    for (const fn of sandbox.__ag_cleanup_fns || []) fn();
  }

  // 7) Native viewMode (viewMode: 'native') also keeps main conversation header status pill working and cleans up on dispose
  const nativeElementsById = new Map();
  const nativeCreated = new Set();
  const makeNativeEl = (tag) => {
    const el = makeEl(tag);
    Object.defineProperty(el, 'id', {
      get() { return this._id; },
      set(v) {
        if (this._id && nativeElementsById.get(this._id) === this) nativeElementsById.delete(this._id);
        this._id = String(v || '');
        if (this._id) nativeElementsById.set(this._id, this);
      }
    });
    const origRemove = el.remove.bind(el);
    el.remove = () => {
      if (el._id && nativeElementsById.get(el._id) === el) nativeElementsById.delete(el._id);
      nativeCreated.delete(el);
      origRemove();
    };
    nativeCreated.add(el);
    return el;
  };
  const nativeTb = makeNativeEl('div');
  nativeTb.className = 'flex w-full @container/titlebar';
  const nativeLeft = makeNativeEl('div');
  const nativeNav = makeNativeEl('nav');
  const nativeSeg = makeNativeEl('span');
  nativeSeg.setAttribute('data-testid', 'breadcrumb-segment');
  nativeNav.appendChild(nativeSeg);
  nativeLeft.appendChild(nativeNav);
  nativeTb.appendChild(nativeLeft);
  const nativeRedux = {
    trajectorySummaries: {
      summaries: { 'conv-native-1': { status: 2, notFullyIdle: true, annotations: {} } },
      indexes: { active: { 'conv-native-1': true }, activeSubagentsByParent: {} }
    },
    sidePanelV2: { conversationPanes: {} },
    sidePanel: { isOpen: false }
  };
  nativeTb.__reactFiber$test = {
    memoizedProps: { cascadeId: 'conv-native-1' },
    dependencies: { firstContext: { memoizedValue: { store: { getState: () => nativeRedux, dispatch: () => {} } }, next: null } },
    return: null
  };
  let nativeProbeFn = null;
  const nativeDoc = {
    readyState: 'complete',
    head: makeNativeEl('head'),
    body: makeNativeEl('body'),
    hidden: false,
    documentElement: makeNativeEl('html'),
    getElementsByTagName: (t) => (t === 'head' ? [nativeDoc.head] : []),
    createElement: makeNativeEl,
    getElementById: (id) => nativeElementsById.get(id) || null,
    querySelector: (sel) => (sel === '[class*="@container/titlebar"]' ? nativeTb : null),
    querySelectorAll: (sel) => {
      if (sel === '[class*="@container/titlebar"]') return [nativeTb];
      if (sel === '.ag-main-header-status') return Array.from(nativeCreated).filter((e) => e.parentElement && e.className === 'ag-main-header-status');
      return [];
    },
    addEventListener() {},
    removeEventListener() {}
  };
  const nativeSandbox = {
    document: nativeDoc,
    location: { pathname: '/c/conv-native-1', href: 'http://127.0.0.1/c/conv-native-1', protocol: 'http:', hostname: '127.0.0.1', search: '', hash: '' },
    navigator: { platform: 'MacIntel' },
    addEventListener() {},
    removeEventListener() {},
    requestAnimationFrame: (fn) => { fn(); return 1; },
    cancelAnimationFrame() {},
    setTimeout: () => 1,
    clearTimeout() {},
    setInterval: (fn, ms) => { if (ms === 1000) nativeProbeFn = fn; return 1; },
    clearInterval() {},
    console,
    Date: FakeDate,
    Math, JSON, Map, Set, Array, Object, String, Number, Boolean, Promise, RegExp, Error, BigInt,
    __agGetProjectOrganizerData() {},
    __agSaveProjectOrganizerConfig() {}
  };
  nativeSandbox.window = nativeSandbox;
  nativeSandbox.self = nativeSandbox;
  nativeSandbox.top = nativeSandbox;
  const nativeBoot = {
    enabled: true,
    version: '1.5.1-test',
    modules: { projectOrganizer: true, metrics: false, promptSuggestions: false },
    projectOrganizer: { viewMode: 'native', categories: [], projectCategory: {}, expandedProjectIds: [], hibernatedProjectIds: [], projectNames: {} }
  };
  vm.runInNewContext(script.replace('})(__AG_BOOT_PAYLOAD__);', `})(${JSON.stringify(nativeBoot)});`), nativeSandbox);

  nativeProbeFn();
  const nPill = nativeElementsById.get('ag-main-header-status');
  assert.ok(nPill, 'Native viewMode must still render main conversation header status pill without sidebar');
  assert.equal(nPill.getAttribute('data-state'), 'running');
  assert.ok(nPill.innerHTML.includes('进行中'));

  nativeRedux.trajectorySummaries.summaries['conv-native-1'] = { status: 1, notFullyIdle: false, annotations: {} };
  delete nativeRedux.trajectorySummaries.indexes.active['conv-native-1'];
  nativeProbeFn();
  assert.equal(nPill.getAttribute('data-state'), 'completed');
  assert.ok(nPill.innerHTML.includes('已完成'));
  nativeSandbox.__ag_metrics_by_cid = { 'conv-native-1': { status: { pendingKind: 'compact' } } };
  nativeProbeFn();
  assert.equal(nPill.getAttribute('data-state'), 'running');
  nativeSandbox.readLiveCascadeRuntimeState = () => ({
    matched: true, hasProvider: true, hasTrajectory: true, effRunStatus: 1
  });
  nativeProbeFn();
  assert.equal(nPill.getAttribute('data-state'), 'completed');

  for (const fn of nativeSandbox.__ag_cleanup_fns || []) fn();
  assert.equal(nativeElementsById.get('ag-main-header-status'), undefined, 'Cleanup must remove #ag-main-header-status');
});

async function remoteOrganizerFixture() {
  const f = await createOrganizerMenuFixture();
  const { mockFeatureRegistry, mockState, mockStorage, sandbox, headers } = f;
  const changes = new Set();
  const get = mockFeatureRegistry.get.bind(mockFeatureRegistry);
  const locations = {
    locationsProvider: {
      getState: () => [{ id: 'local' }, { id: 'rc~peer', label: '工作站' }],
      onDidChange(fn) {
        changes.add(fn);
        return { dispose: () => changes.delete(fn) };
      }
    },
    locationIdForProject: () => ''
  };
  mockFeatureRegistry.get = key => key === 'conversationLocations' ? locations : get(key);
  headers.push({ type: 'header', id: 'header-rc~peer~proj', label: '远程项目' });
  const ts = mockState.trajectorySummaries;
  ts.summaries['rc~peer~conv'] = { summary: '裸项目对话', trajectoryMetadata: { projectId: 'proj' } };
  ts.summaries['rc~peer~indexed'] = {
    annotations: { title: ' 索引归属 ', pinned: true }, trajectoryMetadata: { projectId: 'wrong' }
  };
  ts.summaries['rc~peer~archived'] = { summary: '归档孤儿', trajectoryMetadata: { projectId: 'proj' } };
  ts.summaries['rc~peer~child'] = { summary: '子会话', trajectoryMetadata: { parentConversationId: 'main' } };
  ts.indexes = {
    sidebar: { 'c-run': true }, archived: { 'rc~peer~archived': true }, topLevel: { 'rc~peer~conv': true },
    byProject: { 'rc~peer~proj': { 'rc~peer~indexed': Date.now(), 'rc~peer~child': Date.now() } }
  };
  const state = { peers: {
    other: { deviceId: 'other', displayLabel: '工作站', projectIds: ['unrelated'] },
    workstation: { deviceId: 'workstation', hostname: 'pc', projectIds: [], config: {
      viewMode: 'hibernated', categories: [{ id: 'cat_dev', name: '远端研发' }],
      projectCategory: { proj: 'cat_dev' }, projectNames: { proj: '远程项目' }, projectOrder: ['proj']
    } }
  } };
  sandbox.__ag_on_remote_organizers_sync(state);
  const select = env => mockStorage.store('projectsFilterBy', JSON.stringify(['scheduled', 'plugins', 'extra', ...(env ? [env] : [])]));
  return { ...f, changes, select, state };
}

test('远程裸项目与索引对话支持展开、路径解码、高亮及三级导航', async () => {
  const { organizerBody: body, bar, click, select, sandbox, navCalls, mockRouter, requests, saves, flushMicrotasks, core, mockState } =
    await remoteOrganizerFixture();
  const prevPmsList = core.projectManagementService.projectsStateProvider?.getState?.() || [];
  core.projectManagementService.projectsStateProvider = {
    getState: () => [
      ...prevPmsList,
      { project: { id: 'rc~peer~proj', name: '远程项目' } },
      { project: { id: 'rc~peer~default-cli-project', name: 'CLI Project' } },
      { project: { id: 'rc~peer~outside-of-project', name: 'Outside of Project' } }
    ]
  };
  mockState.trajectorySummaries.summaries['rc~peer~ghost-conv'] = {
    summary: '已删项目旧对话', trajectoryMetadata: { projectId: '8d6fb197-7e56-4981-dead' }
  };
  mockState.trajectorySummaries.indexes.sidebar['rc~peer~ghost-conv'] = true;
  select('env:rc~peer');
  assert.match(body.innerHTML, /远端研发.*远程项目/);
  assert.doesNotMatch(body.innerHTML, /ag-po-device-sync|ag-po-filter-banner|CLI Project|Outside of Project|8d6fb197-7e56-4981-dead/);
  sandbox.location.pathname = '/c/rc%7Epeer%7Econv';
  click(body, 'data-proj-toggle', 'rc~peer~proj');
  assert.match(body.innerHTML, /data-conv-id="rc~peer~conv" data-active="1"/);
  assert.match(body.innerHTML, /裸项目对话/);
  assert.match(body.innerHTML, /data-conv-id="rc~peer~indexed"[^>]*data-pinned="1"[^>]*data-conv-project="rc~peer~proj"[^>]*索引归属/);
  assert.doesNotMatch(body.innerHTML, /归档孤儿|子会话|核心项目/);
  sandbox.location.pathname = '/c/rc~peer~indexed';
  select('env:rc~peer');
  assert.match(body.innerHTML, /data-conv-id="rc~peer~indexed" data-active="1"/);
  click(body, 'data-conv-id', 'rc~peer~conv');
  assert.equal(navCalls.at(-1).to, '/c/$cascadeId');
  assert.equal(navCalls.at(-1).params.cascadeId, 'rc~peer~conv');
  mockRouter.navigate = async opts => {
    navCalls.push(opts);
    throw new Error('模拟旧路由');
  };
  let assigned;
  sandbox.location.assign = url => { assigned = url; };
  click(body, 'data-conv-id', 'rc~peer~conv');
  await flushMicrotasks();
  assert.equal(navCalls.at(-1).to, '/c/rc~peer~conv');
  assert.equal(assigned, '/c/rc~peer~conv');
  click(bar, '#ag-po-refresh-btn');
  const req = requests.at(-1);
  assert.deepEqual(req.localProjectIds, ['p1']);
  assert.deepEqual(req.remoteLocations, [{ id: 'rc~peer', label: '工作站', projectIds: ['proj'] }]);
  sandbox.__ag_on_project_organizer_data(req.reqId, { ok: true, config: {}, conversations: [] });
  await flushMicrotasks();
  assert.match(body.innerHTML, /裸项目对话/);
  assert.deepEqual(saves.at(-1).projectOrganizer.expandedProjectIds, ['proj']);
});

test('单设备创建、归类、休眠与恢复均使用原生项目 ID，切回本机保留原配置', async () => {
  const { organizerBody: body, click, select, pickMode, bar, makeEl, elementsById, saves } = await remoteOrganizerFixture();
  select('env:rc~peer');
  click(bar, '#ag-po-add-cat-btn');
  const input = makeEl('input');
  input.setAttribute('id', 'ag-po-create-input');
  input.value = '设备独立分类';
  body.dispatch('submit', { target: { id: 'ag-po-create-form' }, preventDefault() {}, stopPropagation() {} });
  const cat = saves.at(-1).projectOrganizer.categories.at(-1);
  assert.equal(cat.name, '设备独立分类');
  click(body, 'data-proj-menu', 'rc~peer~proj');
  const menu = elementsById.get('ag-po-menu');
  assert.ok(menu.innerHTML.includes(cat.id));
  const btn = makeEl('button');
  btn.setAttribute('data-act', 'assign');
  btn.setAttribute('data-cat-id', cat.id);
  btn.closest = () => btn;
  menu.dispatch('click', { target: btn, stopPropagation() {} });
  assert.deepEqual(saves.at(-1).projectOrganizer.projectCategory, { proj: cat.id });
  click(body, 'data-proj-menu', 'rc~peer~proj');
  click(elementsById.get('ag-po-menu'), 'data-act', 'hibernate');
  assert.deepEqual(saves.at(-1).projectOrganizer.hibernatedProjectIds, ['proj']);
  pickMode('hibernated');
  click(body, 'data-proj-restore', 'rc~peer~proj');
  assert.deepEqual(saves.at(-1).projectOrganizer.hibernatedProjectIds, []);
  pickMode('categories');
  for (const save of saves) {
    assert.deepEqual(save.scope, { kind: 'remote', locationId: 'rc~peer', deviceId: 'workstation' });
    assert.doesNotMatch(JSON.stringify(save.projectOrganizer), /rc~|"p1"/);
  }
  select('env:local');
  assert.match(body.innerHTML, /核心项目/);
  assert.doesNotMatch(body.innerHTML, /远端研发|设备独立分类|远程项目/);
  click(body, 'data-proj-toggle', 'p1');
  assert.deepEqual(saves.at(-1).scope, { kind: 'local' });
  assert.deepEqual(saves.at(-1).projectOrganizer.projectCategory, { p1: 'cat_dev' });
  assert.doesNotMatch(JSON.stringify(saves.at(-1)), /rc~|设备独立分类/);
});

test('全部视图按设备分区，热更新与同名分类隔离，延迟到达的项目和对话触发刷新', async () => {
  const { organizerBody: body, click, saves, sandbox, state, changes, mockState, timers, reduxListeners, headers } =
    await remoteOrganizerFixture();
  assert.match(body.innerHTML, /核心项目.*ag-po-env-header.*工作站.*远端研发.*远程项目/);
  click(body, 'data-proj-toggle', 'rc~peer~proj');
  assert.equal(saves.at(-1).scope.deviceId, 'workstation');
  assert.match(body.innerHTML, /裸项目对话/);
  const next = structuredClone(state);
  next.peers.workstation.config.categories[0].name = '热更新分类';
  next.peers.workstation.config.expandedProjectIds = ['proj'];
  sandbox.__ag_on_remote_organizers_sync(next);
  assert.match(body.innerHTML, /核心项目.*热更新分类.*裸项目对话/);
  assert.equal(changes.size, 1);
  headers.push({ type: 'header', id: 'header-rc~peer~late', label: '延迟项目' });
  for (const fn of changes) fn();
  assert.match(body.innerHTML, /延迟项目/);
  const ts = mockState.trajectorySummaries;
  const count = timers.length;
  for (const fn of reduxListeners) fn();
  assert.equal(timers.length, count);
  ts.summaries['rc~peer~conv'].summary = '延迟对话';
  mockState.trajectorySummaries = { ...ts };
  for (const fn of reduxListeners) fn();
  timers.at(-1).fn();
  assert.match(body.innerHTML, /延迟对话/);
  click(body, 'data-proj-menu', 'rc~peer~proj');
  click(sandbox.document.getElementById('ag-po-menu'), 'data-act', 'hibernate');
  assert.deepEqual(saves.at(-1).projectOrganizer.hibernatedProjectIds, ['proj']);
  assert.equal(saves.at(-1).scope.kind, 'remote');
  click(body, 'data-proj-toggle', 'p1');
  assert.equal(saves.at(-1).scope.kind, 'local');
  assert.doesNotMatch(JSON.stringify(saves.at(-1)), /rc~|热更新分类/);
  for (const cleanup of sandbox.__ag_cleanup_fns) cleanup();
  assert.equal(changes.size + reduxListeners.size, 0);
  assert.equal(sandbox.__ag_on_remote_organizers_sync, null);
});

test('唯一设备名配对、重名回退与本地独立分组，刷新晚到时保留展开状态', async () => {
  const { organizerBody: body, bar, click, select, sandbox, requests, saves, flushMicrotasks } =
    await remoteOrganizerFixture();
  select('env:rc~peer');
  const peer = { deviceId: 'nameMatch', hostname: ' 工作站 ', config: {
    categories: [{ id: 'other', name: '按设备名配对' }]
  } };
  click(bar, '#ag-po-refresh-btn');
  sandbox.__ag_on_project_organizer_data(requests.at(-1).reqId, {
    ok: true, remoteOrganizers: { peers: { nameMatch: peer } }
  });
  await flushMicrotasks();
  assert.match(body.innerHTML, /按设备名配对/);
  assert.doesNotMatch(body.innerHTML, /ag-po-device-sync/);
  const unmatched = {
    peers: { nameMatch: peer, second: { ...peer, deviceId: 'second' } },
    fallbackByLocation: { 'rc~peer': { config: {
      categories: [{ id: 'solo', name: '独立分类' }], projectCategory: { proj: 'solo' }
    } } }
  };
  sandbox.__ag_on_remote_organizers_sync(structuredClone(unmatched));
  assert.match(body.innerHTML, /独立分类/);
  assert.doesNotMatch(body.innerHTML, /ag-po-device-sync/);
  click(bar, '#ag-po-refresh-btn');
  click(body, 'data-proj-toggle', 'rc~peer~proj');
  assert.deepEqual(saves.at(-1).scope, { kind: 'remote', locationId: 'rc~peer', deviceId: '' });
  sandbox.__ag_on_project_organizer_data(requests.at(-1).reqId, { ok: true, remoteOrganizers: unmatched });
  await flushMicrotasks();
  assert.match(body.innerHTML, /裸项目对话/);
});

test('全部视图同 ID 分类的折叠和菜单操作绑定所在分区', async () => {
  const { organizerBody: body, click, makeEl, saves, elementsById } = await remoteOrganizerFixture();
  const section = makeEl('section');
  section.setAttribute('data-po-location', 'rc~peer');
  const target = makeEl('button');
  for (const attr of ['data-cat-toggle', 'data-cat-menu']) {
    target.setAttribute(attr, 'cat_dev');
    target.closest = sel => sel === '[data-po-location]' ? section : sel === '[' + attr + ']' ? target : null;
    body.dispatch('click', { target, preventDefault() {}, stopPropagation() {} });
  }
  assert.equal(saves.at(-1).scope.deviceId, 'workstation');
  assert.equal(saves.at(-1).projectOrganizer.categories[0].collapsed, true);
  assert.match(body.innerHTML, /核心项目/);
  assert.doesNotMatch(body.innerHTML, /远程项目/);
  click(elementsById.get('ag-po-menu'), 'data-act', 'delete');
  assert.equal(saves.at(-1).scope.kind, 'remote');
  assert.deepEqual(saves.at(-1).projectOrganizer.categories, []);
  assert.match(body.innerHTML, /研发.*核心项目.*未分类.*远程项目/);
});

test('全部及单设备视图只读浏览 1.5 秒不会写回远端名称和排序', async () => {
  for (const env of ['', 'env:rc~peer']) {
    const { headers, select, advanceTimers, saves, click, organizerBody } = await remoteOrganizerFixture();
    headers.find(h => h.id === 'header-rc~peer~proj').label = '新项目名';
    headers.push({ type: 'header', id: 'header-rc~peer~new', label: '新发现项目' });
    select(env);
    assert.match(organizerBody.innerHTML, /新项目名.*新发现项目/);
    advanceTimers(1500);
    assert.ok(saves.every(save => save.scope.kind === 'local'));
    click(organizerBody, 'data-proj-toggle', 'rc~peer~proj');
    const edited = saves.at(-1);
    assert.equal(edited.scope.deviceId, 'workstation');
    assert.deepEqual(edited.projectOrganizer.projectOrder, ['proj', 'new']);
    assert.deepEqual(edited.projectOrganizer.projectNames, { proj: '新项目名', new: '新发现项目' });
  }
});

test('首次挂载和运行中强刷只刷新本机，轮询期间的手动刷新单独请求云端', async () => {
  const { requests, advanceTimers, sandbox, click, bar, flushMicrotasks } = await createOrganizerMenuFixture();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].maxPages, 4);
  advanceTimers(29999);
  assert.equal(requests.length, 1);
  advanceTimers(30000);
  assert.equal(requests.length, 2);
  assert.equal(requests[1].maxPages, 1);
  for (const req of requests) {
    assert.equal(req.force, true);
    assert.equal(Object.hasOwn(req, 'forceSync'), false);
  }
  click(bar, '#ag-po-refresh-btn');
  sandbox.__ag_on_project_organizer_data(requests[1].reqId, { ok: true });
  await flushMicrotasks();
  assert.equal(requests.length, 3);
  assert.equal(requests[2].forceSync, true);
  assert.equal(requests[2].maxPages, 4);
});

test('侧栏尚未挂载时恢复窗口可静默读取会话', async () => {
  const { requests, sandbox, flushMicrotasks } = await createOrganizerMenuFixture({}, { mounted: false });
  assert.equal(requests.length, 0);
  sandbox.document.dispatch('visibilitychange', {});
  await flushMicrotasks();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].force, false);
  assert.equal(requests[0].forceSync, undefined);
  sandbox.__ag_on_project_organizer_data(requests[0].reqId, { ok: true, conversations: [] });
  await flushMicrotasks();
});

test('首次配对空设备保留独立分类，交互时迁入设备，已有版本的清空操作优先', async () => {
  const { sandbox, click, organizerBody, saves, select } = await remoteOrganizerFixture();
  const fallback = { config: {
    categories: [{ id: 'offline', name: '离线分组' }], projectCategory: { proj: 'offline' }
  } };
  const state = { peers: {}, fallbackByLocation: { 'rc~peer': fallback } };
  sandbox.__ag_on_remote_organizers_sync(state);
  select('env:rc~peer');
  assert.match(organizerBody.innerHTML, /离线分组/);
  assert.doesNotMatch(organizerBody.innerHTML, /ag-po-device-sync|ag-po-filter-banner/);
  const peer = { deviceId: 'pc', projectIds: ['proj'], config: {}, updatedAtMs: 0 };
  const matched = { ...state, peers: { pc: peer } };
  sandbox.__ag_on_remote_organizers_sync(matched);
  assert.match(organizerBody.innerHTML, /离线分组.*远程项目/);
  assert.doesNotMatch(organizerBody.innerHTML, /ag-po-device-sync/);
  assert.equal(saves.length, 0);
  click(organizerBody, 'data-proj-toggle', 'rc~peer~proj');
  assert.equal(saves.at(-1).scope.deviceId, 'pc');
  assert.deepEqual(saves.at(-1).projectOrganizer.projectCategory, { proj: 'offline' });
  assert.deepEqual(matched.fallbackByLocation, {});
  sandbox.__ag_on_remote_organizers_sync({
    fallbackByLocation: { 'rc~peer': fallback }, peers: { pc: { ...peer, updatedAtMs: 1 } }
  });
  assert.doesNotMatch(organizerBody.innerHTML, /离线分组/);
});

function envClick(f, location, attr) {
  const section = f.makeEl('section');
  section.setAttribute('data-po-location', location);
  const button = f.makeEl('button');
  button.closest = sel => sel === '[data-po-location]' ? section : sel === '[' + attr + ']' ? button : null;
  f.organizerBody.dispatch('click', { target: button, preventDefault() {}, stopPropagation() {} });
}

function submitCategory(f, name) {
  const input = f.makeEl('input');
  input.setAttribute('id', 'ag-po-create-input');
  input.value = name;
  f.organizerBody.dispatch('submit', {target: {id:'ag-po-create-form'}, preventDefault() {}, stopPropagation() {}});
}

test('云端迁移分类定义与项目状态，保留本地分类，云端编辑与窗口同步隔离', async () => {
  const f = await createOrganizerMenuFixture({
    categories: [{id:'both',name:'共享',collapsed:true},{id:'own',name:'仅本机'}],
    projectOrder:['cloud','p1'], projectNames:{cloud:'旧云端名称',p1:'核心项目'},
    projectCategory:{cloud:'both',p1:'both'}, expandedProjectIds:['cloud','p1'], hibernatedProjectIds:['cloud']
  });
  const cloud = f.saves.find(save => save.scope.kind === 'cloud').projectOrganizer;
  const local = f.saves.find(save => save.scope.kind === 'local').projectOrganizer;
  assert.deepEqual(cloud.categories,[{id:'both',name:'共享',collapsed:true}]);
  assert.deepEqual(cloud.projectCategory,{cloud:'both'});
  assert.deepEqual(cloud.projectOrder,['cloud']);
  assert.deepEqual(cloud.expandedProjectIds,['cloud']);
  assert.deepEqual(cloud.hibernatedProjectIds,['cloud']);
  assert.equal(cloud.projectNames.cloud,'旧云端名称');
  assert.equal(local.categories.length,2);
  assert.doesNotMatch(JSON.stringify(local),/cloud/);
  f.pickMode('hibernated');
  f.click(f.organizerBody,'data-proj-restore','cloud');
  assert.equal(f.saves.at(-1).scope.kind,'cloud');
  assert.deepEqual(f.saves.at(-1).projectOrganizer.hibernatedProjectIds,[]);
  f.pickMode('categories');
  f.sandbox.__ag_on_cloud_organizer_sync({categories:[{id:'both',name:'独立分类'}],projectCategory:{cloud:'both'}});
  assert.match(f.organizerBody.innerHTML,/共享.*独立分类.*云端项目/);
  f.click(f.organizerBody,'data-proj-toggle','cloud');
  assert.equal(f.saves.at(-1).scope.kind,'cloud');
  assert.doesNotMatch(JSON.stringify(f.saves.at(-1)),/核心项目/);
});

test('双下拉单选保留状态小圆点与其他筛选，切换和原生模式收起环境按钮', async () => {
  const f = await remoteOrganizerFixture();
  const {bar,click,pickMode,pickEnv,organizerBody:body,choose,storageMap,elementsById} = f;
  assert.match(bar.innerHTML,/id="ag-po-mode-btn"[^>]*data-po-mode-current="categories".*分类/);
  assert.match(bar.innerHTML,/id="ag-po-env-btn"[^>]*data-po-env-current="".*data-state="running".*全部/);
  assert.doesNotMatch(body.innerHTML,/data-po-env-kind="cloud"/);
  click(bar,'#ag-po-env-btn');
  assert.match(elementsById.get('ag-po-menu').innerHTML,/data-po-env="".*全部.*env:local.*本地.*data-state="running".*env:cloud.*云端.*env:rc~peer.*工作站/);
  click(bar,'#ag-po-env-btn');
  assert.equal(elementsById.has('ag-po-menu'), false);
  pickEnv('env:rc~peer');
  assert.equal(elementsById.has('ag-po-menu'), false);
  assert.deepEqual(JSON.parse(storageMap.get('projectsFilterBy')),['scheduled','plugins','extra','env:rc~peer']);
  assert.match(bar.innerHTML,/id="ag-po-env-btn"[^>]*data-po-env-current="env:rc~peer"[^>]*data-filtered="1"[^>]*>.*data-state="running".*工作站/);
  f.mockState.trajectorySummaries.summaries['c-run'].status = 1;
  click(bar,'#ag-po-refresh-btn');
  f.sandbox.__ag_on_project_organizer_data(f.requests.at(-1).reqId, {
    ok: true, lsAvailable: true, conversations: [
      { id: 'c-run', projectId: 'p1', title: '运行结束', runState: 'RUN_STATE_IDLE', updateTimeMs: Date.now() }
    ]
  });
  await f.flushMicrotasks();
  assert.match(bar.innerHTML, /id="ag-po-env-btn"[^>]*>.*<span class="ag-po-dot" data-state="completed"/);
  click(bar,'#ag-po-env-btn');
  assert.match(elementsById.get('ag-po-menu').innerHTML, /env:local".*本地.*<span class="ag-po-dot" data-state="completed"/);
  click(bar,'#ag-po-env-btn');
  assert.doesNotMatch(body.innerHTML,/ag-po-env-section|核心项目/);
  choose('filters','env:local');
  assert.match(bar.innerHTML,/id="ag-po-env-btn"[^>]*data-po-env-current="env:local"[^>]*data-filtered="1".*本地/);
  pickMode('hibernated');
  assert.match(bar.innerHTML,/id="ag-po-mode-btn"[^>]*data-po-mode-current="hibernated"[^>]*>.*<span class="ag-po-dot" data-state="completed".*休眠/);
  pickMode('native');
  assert.doesNotMatch(bar.innerHTML,/id="ag-po-env-btn"/);
  assert.match(bar.innerHTML,/id="ag-po-mode-btn"[^>]*data-po-mode-current="native"[^>]*>.*<span class="ag-po-dot" data-state="completed".*原生/);
});

test('大区折叠跨启动记忆，大区加号锁定云端，顶部选择环境后展开', async () => {
  const storage = new Map();
  const localStorage = { getItem:key => storage.get(key), setItem:(key,value) => storage.set(key,value) };
  const setup = () => createOrganizerMenuFixture({}, {localStorage,cloudProjectOrganizer:{projectOrder:['cloud']}});
  const f = await setup();
  assert.match(f.organizerBody.innerHTML,/data-po-env-kind="local".*data-po-location="cloud".*云端项目/);
  envClick(f,'cloud','data-po-env-toggle');
  assert.doesNotMatch(f.organizerBody.innerHTML,/data-project-id="cloud"/);
  const g = await setup();
  assert.match(g.organizerBody.innerHTML,/data-po-location="cloud".*aria-expanded="false"/);
  envClick(g,'cloud','data-po-env-add');
  assert.match(g.organizerBody.innerHTML,/data-po-location="cloud".*ag-po-create-form/);
  assert.doesNotMatch(g.organizerBody.innerHTML,/ag-po-create-env/);
  submitCategory(g,'云端独立');
  assert.equal(g.saves.at(-1).scope.kind,'cloud');
  envClick(g,'cloud','data-po-env-toggle');
  g.click(g.bar,'#ag-po-add-cat-btn');
  assert.match(g.organizerBody.innerHTML,/ag-po-create-env.*env:local.*env:cloud.*ag-po-env-section/);
  const picker = g.makeEl('select');
  picker.setAttribute('id','ag-po-create-env');
  picker.value='env:cloud';
  submitCategory(g,'第二个分类');
  assert.equal(g.saves.at(-1).scope.kind,'cloud');
  assert.match(g.organizerBody.innerHTML,/云端独立.*第二个分类/);
  assert.deepEqual(JSON.parse(storage.get('ag_po_collapsed_envs_v1')),[]);
});

test('全部休眠视图按环境隔离同名项目，恢复后隐藏空区', async () => {
  const f = await createOrganizerMenuFixture({hibernatedProjectIds:['p1']},
    {cloudProjectOrganizer:{hibernatedProjectIds:['cloud']}});
  f.headers.push({type:'header',id:'header-cloud',label:'核心项目'});
  f.pickMode('hibernated');
  assert.match(f.bar.innerHTML,/id="ag-po-mode-btn".*休眠.*ag-po-tab-badge">2</);
  const body = f.organizerBody;
  assert.match(body.innerHTML,/data-po-env-kind="local".*data-proj-restore="p1".*data-po-env-kind="cloud".*data-proj-restore="cloud"/);
  envClick(f,'cloud','data-po-env-toggle');
  assert.doesNotMatch(body.innerHTML,/data-proj-restore="cloud"/);
  envClick(f,'cloud','data-po-env-toggle');
  f.click(body,'data-proj-restore','cloud');
  assert.equal(f.saves.at(-1).scope.kind,'cloud');
  assert.doesNotMatch(body.innerHTML,/ag-po-env-section|data-proj-restore="cloud"/);
  f.click(body,'data-proj-restore','p1');
  assert.equal(f.saves.at(-1).scope.kind,'local');
  assert.equal(body.innerHTML.match(/暂无休眠项目/g)?.length,1);
});

test('分区吸顶层使用侧栏背景，顶栏单排且下拉按钮支持省略号截断', () => {
  const css = fs.readFileSync(path.join(ROOT_DIR,'core/styles/42-project-organizer.css'),'utf8');
  assert.match(css,/#ag-project-organizer-bar\s*\{[^}]*flex-wrap: nowrap/);
  assert.match(css,/\.ag-po-env-header\s*\{[^}]*position: sticky;[^}]*top: 0;[^}]*background: var\(--ag-po-bg\)/);
  assert.match(css,/\.ag-po-select-label\s*\{[^}]*text-overflow: ellipsis/);
  assert.match(css,/#ag-po-menu,\s*#ag-po-submenu\s*\{[^}]*position: fixed/);
});

test('侧栏运行中与选中态采用分色与形态分离（蓝实底选中、橙双色环与胶囊运行中、绿已完成）', () => {
  const css = fs.readFileSync(path.join(ROOT_DIR,'core/styles/42-project-organizer.css'),'utf8');
  assert.match(css,/--ag-po-run-dot:\s*#ea580c/);
  assert.match(css,/--ag-po-run-dot:\s*#fb923c/);
  assert.match(css,/\.ag-po-conv\s+\.ag-po-dot\[data-state="running"\][^{]*\{[^}]*border-right-color:\s*var\(--ag-po-run-dot\)/);
  assert.match(css,/\.ag-po-conv\[data-active="1"\]\[data-run-state="running"\],\s*\.ag-po-conv\[data-active="1"\]\[data-run-state="completed"\]\s*\{[^}]*background-color:\s*var\(--ag-po-conv-active-bg\)/);
  assert.match(css,/\.ag-po-conv\[data-active="1"\]\[data-run-state="running"\]\s+\.ag-po-conv-time\s*\{[^}]*background:\s*var\(--ag-po-run-pill-solid\)/);
  assert.match(css,/\.ag-po-conv\[data-run-state="running"\]\s+\.ag-po-conv-time,\s*\.ag-po-conv\[data-run-state="completed"\]\s+\.ag-po-conv-time\s*\{[^}]*border-radius:\s*999px/);
});

test('分类卡云端已有内容时保留独立配置，环境顶部可指定远程或本地', async () => {
  const f = await remoteOrganizerFixture();
  f.sandbox.__ag_on_cloud_organizer_sync({categories:[{id:'cat_dev',name:'云业务'}]});
  f.sandbox.__ag_on_project_organizer_sync({categories:[{id:'cat_dev',name:'本机业务'}],projectCategory:{cloud:'cat_dev'}});
  assert.match(f.organizerBody.innerHTML,/本机业务.*云业务/);
  f.click(f.bar,'#ag-po-add-cat-btn');
  assert.match(f.organizerBody.innerHTML,/ag-po-create-env.*env:rc~peer/);
  const localPicker = f.makeEl('select');
  localPicker.setAttribute('id','ag-po-create-env');
  localPicker.value='env:local';
  submitCategory(f,'本机新增');
  assert.equal(f.saves.at(-1).scope.kind,'local');
  f.click(f.bar,'#ag-po-add-cat-btn');
  const picker = f.makeEl('select');
  picker.setAttribute('id','ag-po-create-env');
  picker.value='env:rc~peer';
  submitCategory(f,'工作站新增');
  assert.equal(f.saves.at(-1).scope.deviceId,'workstation');
  assert.doesNotMatch(JSON.stringify(f.saves.at(-1)),/本机新增|云业务/);
  f.select('env:cloud');
  f.click(f.bar,'#ag-po-add-cat-btn');
  assert.doesNotMatch(f.organizerBody.innerHTML,/ag-po-create-env/);
  submitCategory(f,'官方新增');
  assert.equal(f.saves.at(-1).scope.kind,'cloud');
  assert.match(f.organizerBody.innerHTML,/云业务.*官方新增/);
  assert.doesNotMatch(f.organizerBody.innerHTML,/工作站新增|本机业务/);
});

test('单环境精简显示，云端项目出现后同名分类只在目标大区移动', async () => {
  const f = await createOrganizerMenuFixture();
  f.core.projectManagementService.cloudEnabledProvider.getState = () => false;
  f.mockStorage.store('projectsFilterBy','["scheduled","plugins"]');
  assert.doesNotMatch(f.bar.innerHTML,/id="ag-po-env-btn"/);
  f.headers.push({type:'header',id:'header-cloud',label:'云端项目'});
  f.sandbox.__ag_on_cloud_organizer_sync({categories:[{id:'cat_dev',name:'云业务'}]});
  assert.match(f.bar.innerHTML,/id="ag-po-env-btn"/);
  f.click(f.organizerBody,'data-proj-menu','cloud');
  const menu = f.elementsById.get('ag-po-menu');
  assert.match(menu.innerHTML,/云业务/);
  assert.doesNotMatch(menu.innerHTML,/研发/);
  const button = f.makeEl('button');
  button.setAttribute('data-act','assign');
  button.setAttribute('data-cat-id','cat_dev');
  button.closest = () => button;
  menu.dispatch('click',{target:button,stopPropagation() {}});
  assert.equal(f.saves.at(-1).scope.kind,'cloud');
  assert.deepEqual(f.saves.at(-1).projectOrganizer.projectCategory,{cloud:'cat_dev'});
  envClick(f,'cloud','data-po-env-toggle');
  f.pickEnv('env:cloud');
  assert.match(f.organizerBody.innerHTML,/云业务.*云端项目/);
  assert.doesNotMatch(f.organizerBody.innerHTML,/ag-po-env-section/);
});

test('云端写入失败时本机仍保留旧分类映射', async () => {
  const f = await createOrganizerMenuFixture();
  const errors = [];
  f.sandbox.console = { ...console, warn: (...args) => errors.push(args) };
  f.sandbox.__agSaveProjectOrganizerConfig = raw => {
    const save = JSON.parse(raw);
    f.saves.push(save);
    f.sandbox.__ag_on_project_organizer_saved(save.reqId,{ok:false,error:'保存失败'});
  };
  f.sandbox.__ag_on_project_organizer_sync({categories:[{id:'src',name:'升级前'}],projectCategory:{cloud:'src'}});
  await f.flushMicrotasks();
  assert.deepEqual(f.saves.map(save => save.scope.kind),['cloud']);
  assert.equal(errors.at(-1).at(-1),'保存失败');
  f.click(f.organizerBody,'data-proj-toggle','p1');
  assert.deepEqual(f.saves.at(-1).projectOrganizer.projectCategory,{cloud:'src'});
});

test('分类卡片休眠连带卡内项目进入休眠，支持整卡恢复、单项目恢复与空分类休眠', async () => {
  const f = await createOrganizerMenuFixture({
    categories: [
      { id: 'cat_a', name: '业务线A', collapsed: false },
      { id: 'cat_b', name: '空分类B', collapsed: false }
    ],
    projectCategory: { p1: 'cat_a', p2: 'cat_a' },
    hibernatedProjectIds: [],
    hibernatedCategoryIds: []
  });
  f.headers.push(
    { type: 'header', id: 'header-p2', label: '项目二' },
    { type: 'header', id: 'header-p3', label: '未归类项目' }
  );
  f.sandbox.__ag_on_project_organizer_sync({
    viewMode: 'categories',
    categories: [
      { id: 'cat_a', name: '业务线A', collapsed: false },
      { id: 'cat_b', name: '空分类B', collapsed: false }
    ],
    projectCategory: { p1: 'cat_a', p2: 'cat_a' },
    hibernatedProjectIds: [],
    hibernatedCategoryIds: []
  });

  const clickMenuAct = (act) => {
    const menu = f.elementsById.get('ag-po-menu');
    assert.ok(menu, 'Menu should be open');
    const btn = f.makeEl('button');
    btn.setAttribute('data-act', act);
    btn.closest = () => btn;
    menu.dispatch('click', { target: btn, stopPropagation() {} });
  };

  // 1) 在「分类」视图休眠分类卡 cat_a：卡内 p1、p2 连带进入休眠
  f.click(f.organizerBody, 'data-cat-menu', 'cat_a');
  assert.match(f.elementsById.get('ag-po-menu').innerHTML, /休眠分类（含卡内项目）/);
  clickMenuAct('hibernate');
  assert.deepEqual(f.saves.at(-1).projectOrganizer.hibernatedCategoryIds, ['cat_a']);
  assert.deepEqual(f.saves.at(-1).projectOrganizer.hibernatedProjectIds.sort(), ['p1', 'p2']);
  assert.doesNotMatch(f.organizerBody.innerHTML, /业务线A|data-project-id="p1"|data-project-id="p2"/);
  assert.match(f.organizerBody.innerHTML, /空分类B/);
  assert.match(f.organizerBody.innerHTML, /data-project-id="p3"/);

  // 未休眠项目的「移至分类」菜单不显示已休眠分类 cat_a
  f.click(f.organizerBody, 'data-proj-menu', 'p3');
  assert.doesNotMatch(f.elementsById.get('ag-po-menu').innerHTML, /业务线A/);
  assert.match(f.elementsById.get('ag-po-menu').innerHTML, /空分类B/);
  f.click(f.organizerBody, 'data-proj-menu', 'p3');

  // 2) 休眠空分类卡 cat_b，切到「休眠」视图：休眠徽章计入 2 个项目 + 1 个空分类 = 3
  f.click(f.organizerBody, 'data-cat-menu', 'cat_b');
  clickMenuAct('hibernate');
  assert.deepEqual(f.saves.at(-1).projectOrganizer.hibernatedCategoryIds, ['cat_a', 'cat_b']);
  f.pickMode('hibernated');
  assert.match(f.bar.innerHTML, /id="ag-po-mode-btn".*休眠.*ag-po-tab-badge">3</);
  assert.match(f.organizerBody.innerHTML, /data-cat-id="cat_a" data-hibernated="1"/);
  assert.match(f.organizerBody.innerHTML, /data-cat-restore="cat_a"/);
  assert.match(f.organizerBody.innerHTML, /data-cat-id="cat_b" data-hibernated="1"/);
  assert.doesNotMatch(f.organizerBody.innerHTML, /原属：业务线A/);

  // 3) 休眠视图内对 cat_b 上移排序，顺序变更为 cat_b -> cat_a
  f.click(f.organizerBody, 'data-cat-menu', 'cat_b');
  assert.match(f.elementsById.get('ag-po-menu').innerHTML, /恢复分类（含卡内项目）/);
  assert.match(f.elementsById.get('ag-po-menu').innerHTML, /上移/);
  clickMenuAct('up');
  assert.deepEqual(f.saves.at(-1).projectOrganizer.categories.map((c) => c.id), ['cat_b', 'cat_a']);

  // 4) 单独恢复休眠分类卡 cat_a 里的 p1：p1 回到未分类，cat_a 与 p2 继续留在休眠视图
  f.click(f.organizerBody, 'data-proj-restore', 'p1');
  assert.deepEqual(f.saves.at(-1).projectOrganizer.hibernatedCategoryIds, ['cat_a', 'cat_b']);
  assert.deepEqual(f.saves.at(-1).projectOrganizer.hibernatedProjectIds, ['p2']);
  assert.equal(f.saves.at(-1).projectOrganizer.projectCategory.p1, undefined);
  assert.equal(f.saves.at(-1).projectOrganizer.projectCategory.p2, 'cat_a');

  // 5) 点击 cat_a 的整卡「恢复」按钮：cat_a 与卡内剩余项目 p2 连带恢复活跃
  f.click(f.organizerBody, 'data-cat-restore', 'cat_a');
  assert.deepEqual(f.saves.at(-1).projectOrganizer.hibernatedCategoryIds, ['cat_b']);
  assert.deepEqual(f.saves.at(-1).projectOrganizer.hibernatedProjectIds, []);
  assert.doesNotMatch(f.organizerBody.innerHTML, /data-cat-id="cat_a"/);
  assert.match(f.organizerBody.innerHTML, /data-cat-id="cat_b"/);

  // 切回「分类」视图验证恢复结果
  f.pickMode('categories');
  assert.match(f.organizerBody.innerHTML, /data-cat-id="cat_a".*data-project-id="p2"/);
  assert.match(f.organizerBody.innerHTML, /data-uncat="1".*data-project-id="p1"/);

  // 6) 删除休眠中的空分类 cat_b 后休眠列表归零
  f.pickMode('hibernated');
  f.click(f.organizerBody, 'data-cat-menu', 'cat_b');
  clickMenuAct('delete');
  assert.deepEqual(f.saves.at(-1).projectOrganizer.hibernatedCategoryIds, []);
  assert.match(f.organizerBody.innerHTML, /暂无休眠项目/);
});

test('空闲 120 秒全量对账', async () => {
  const { requests, advanceTimers } =
    await createOrganizerMenuFixture({}, { running: false });
  advanceTimers(119999);
  assert.equal(requests.length, 1);
  advanceTimers(120000);
  assert.equal(requests[1].maxPages, 4);
  assert.equal(requests[1].force, false);
});

test('挂载监听忽略插件和对话内容变更，侧栏替换时复用宿主属性', async () => {
  const { bar, organizerBody, nativeList, host, sandbox, observers, frames } = await createOrganizerMenuFixture();
  nativeList.isConnected = true;
  bar.isConnected = organizerBody.isConnected = true;
  const observe = observers.get(sandbox.document.body);
  const count = frames.length;
  const writes = [];
  const original = host.setAttribute.bind(host);
  host.setAttribute = (name, value) => {
    writes.push(name);
    original(name, value);
  };
  observe([{ target: { closest: () => bar }, addedNodes: [{ nodeType: 1 }] }]);
  observe([{ target: {}, addedNodes: [{ nodeType: 1, matches: () => false, querySelector: () => null }] }]);
  assert.equal(frames.length, count);
  observe([{ target: {}, addedNodes: [{ nodeType: 1, matches: sel => sel.includes('conversation-list-sidebar') }] }]);
  assert.equal(frames.length, count + 1);
  frames.pop()();
  assert.deepEqual(writes, []);
  bar.isConnected = false;
  observe([{ target: host, addedNodes: [] }]);
  assert.equal(frames.length, count + 1);
});

test('原生侧栏变更每 20 秒最多轻刷一次，隐藏时跳过', async t => {
  const { nativeList, observers, requests, sandbox, advanceTimers, flushMicrotasks } = await createOrganizerMenuFixture();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const mutate = observers.get(nativeList);
  const tick = () => {
    mutate();
    advanceTimers(120);
  };
  tick();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].maxPages, 1);
  sandbox.__ag_on_project_organizer_data(requests[1].reqId, { ok: true });
  await flushMicrotasks();
  now += 19999;
  tick();
  assert.equal(requests.length, 2);
  now += 1;
  sandbox.document.hidden = true;
  tick();
  assert.equal(requests.length, 2);
  sandbox.document.hidden = false;
  tick();
  assert.equal(requests.length, 3);
  assert.equal(requests[2].maxPages, 1);
});
