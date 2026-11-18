'use strict';

const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');
const { localizeRendererSelectors } = require('../src/renderer.cjs');

test('增强功能同时识别原文、简体和繁体宿主控件', () => {
  const selectors = `b.textContent.trim() === 'General' || b.textContent.trim() === '常规'
/^(Give Feedback|提供反馈|发送反馈)$/
'button[aria-label="Send message"]:not(:disabled)'
'button[aria-label="Send message"]'`;
  const patched = localizeRendererSelectors(selectors);
  const [general, feedback, send, wake] = patched.split('\n');
  for (const label of ['General', '常规', '通用常规', '一般']) {
    assert.equal(vm.runInNewContext(general, { b: { textContent: label } }), true);
  }
  for (const label of ['Give Feedback', '提供反馈', '提供意見回饋']) {
    assert.equal(vm.runInNewContext(feedback).test(label), true);
  }
  for (const label of ['Send message', '发送消息', '傳送訊息']) {
    assert.ok(send.includes(`aria-label="${label}"`));
    assert.ok(wake.includes(`aria-label="${label}"`));
  }
  assert.match(send, /:not\(:disabled\)/);
  assert.throws(() => localizeRendererSelectors('新版定位方式'), /定位方式已变化/);
});

test('仅在当前宿主界面挂载增强，导航后不传入统计服务配置', async () => {
  const hook = fs.readFileSync(path.join(__dirname, '../src/hub-hook.js'), 'utf8');
  const app = new EventEmitter();
  app.whenReady = async () => {};
  app.getPath = () => '/mock/user-data';
  const contents = new EventEmitter();
  let url = 'https://example.invalid/';
  contents.getURL = () => url;
  contents.isDestroyed = () => false;
  contents.isLoading = () => true;
  const executed = [];
  contents.executeJavaScript = async script => executed.push(script);
  let finishService;
  let calls = 0;
  const service = { config: { token: 'unit-test-value' } };
  const window = { isDestroyed: () => false };
  vm.runInNewContext(hook, {
    electron_1: { app },
    utils_1: { getHubWindows: () => [window], getHubWebContents: () => contents },
    process: { resourcesPath: '/bundle' },
    require(name) {
      if (name === 'node:fs') return { readFileSync: () => 'renderer();' };
      if (name === 'node:path') return path;
      assert.equal(name, '/bundle/workbench/backend-service.js');
      return {
        start(options) {
          calls += 1;
          assert.equal(options.publish, false);
          assert.equal(options.stateDir, '/mock/user-data/Antigravity Workbench');
          return new Promise(resolve => { finishService = () => resolve(service); });
        },
      };
    },
  });

  await Promise.resolve();
  app.emit('browser-window-created', null, window);
  assert.equal(contents.listenerCount('did-finish-load'), 1);
  contents.emit('did-finish-load');
  assert.equal(calls, 0);

  url = 'https://127.0.0.1:1234/';
  contents.emit('did-finish-load');
  assert.equal(calls, 1);
  url = 'https://example.invalid/';
  finishService();
  await new Promise(setImmediate);
  assert.deepEqual(executed, []);

  url = 'https://127.0.0.1:1234/';
  contents.emit('did-finish-load');
  finishService();
  await new Promise(setImmediate);
  assert.equal(executed.length, 1);
  assert.match(executed[0], /unit-test-value.*\nrenderer\(\);/);
});
