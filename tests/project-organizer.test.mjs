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
    projectCategory: {
      'proj-1': 'cat_dev',
      'proj-2': 'cat_deleted',
      'proj-3': 'cat_ops'
    },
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
  assert.deepEqual(res.projectCategory, {
    'proj-1': 'cat_dev',
    'proj-3': 'cat_ops'
  });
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
    preset: 'codex-pure-white',
    modules: { theme: true, i18n: true, projectOrganizer: true }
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
  assert.equal(next.preset, 'codex-pure-white');
  assert.equal(next.modules.theme, true);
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

  // Within TTL -> cached
  now += 1000;
  const second = await qc.listConversations();
  assert.equal(second.conversations.length, 2);
  assert.equal(rpcCalls, 2);

  // Forced refresh bypasses cache
  const third = await qc.listConversations({ force: true });
  assert.equal(third.ok, true);
  assert.equal(rpcCalls, 4);
  qc.stop();
});

test('Project organizer runtime bundle executes cleanly in isolated VM without ReferenceError and cleans up on disable', () => {
  const runtimeDir = path.join(ROOT_DIR, 'core', 'runtime');
  const script = ['00-head.js', '68-project-organizer.js', '90-tail.js']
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
      classList: { toggle() {}, add() {}, remove() {} },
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
      addEventListener() {},
      removeEventListener() {},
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
    modules: { theme: false, i18n: false, metrics: false, projectOrganizer: true },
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
  assert.ok(elementsById.get('ag-project-organizer-bar').innerHTML.includes('>1<'), 'Hibernated badge count should show 1');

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
