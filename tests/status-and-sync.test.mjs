/**
 * tests/status-and-sync.test.mjs — Workspace-to-Target Sync Diff & Daemon Status Tests
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compareWorkspaceWithTarget } from '../core/installer/manifest.mjs';
import { inspectSystemService, stopRunningDaemonProcesses } from '../core/installer/service.mjs';
import { isDaemonCommandLine } from '../core/shared.mjs';
import { acquireDaemonPidLock } from '../core/daemon/cdp-bridge.mjs';

test('compareWorkspaceWithTarget detects uninstalled target, modified files, added files, and clean sync', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-sync-test-'));
  try {
    const ws = path.join(tmp, 'workspace');
    const tg = path.join(tmp, 'target');
    fs.mkdirSync(path.join(ws, 'core', 'styles'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'core', 'daemon.mjs'), 'export const v = 1;\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'core', 'styles', '00-base.css'), 'body { color: #111; }\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'install.mjs'), '// v1\n', 'utf8');

    const uninstalled = compareWorkspaceWithTarget(ws, tg);
    assert.equal(uninstalled.installed, false);
    assert.equal(uninstalled.inSync, false);
    assert.equal(uninstalled.changedCount, 2);

    fs.mkdirSync(path.join(tg, 'core', 'styles'), { recursive: true });
    fs.writeFileSync(path.join(tg, 'core', 'daemon.mjs'), 'export const v = 1;\n', 'utf8');
    fs.writeFileSync(path.join(tg, 'core', 'styles', '00-base.css'), 'body { color: #111; }\n', 'utf8');
    fs.writeFileSync(path.join(tg, 'install.mjs'), '// v1\n', 'utf8');

    const clean = compareWorkspaceWithTarget(ws, tg);
    assert.equal(clean.installed, true);
    assert.equal(clean.inSync, true);
    assert.equal(clean.changedCount, 0);

    // Modify CSS & add new runtime file in workspace -> immediately detected without needing manifest rebuild
    fs.writeFileSync(path.join(ws, 'core', 'styles', '00-base.css'), 'body { color: #222; }\n', 'utf8');
    fs.mkdirSync(path.join(ws, 'core', 'runtime'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'core', 'runtime', '99-extra.js'), 'void 0;\n', 'utf8');

    const dirty = compareWorkspaceWithTarget(ws, tg);
    assert.equal(dirty.inSync, false);
    assert.deepEqual(dirty.changedFiles, [
      { file: 'core/runtime/99-extra.js', status: 'added' },
      { file: 'core/styles/00-base.css', status: 'modified' }
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('inspectSystemService returns structured daemon status without side effects', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-svc-inspect-'));
  try {
    const res = inspectSystemService(tmp);
    assert.equal(typeof res.platform, 'string');
    assert.equal(typeof res.installed, 'boolean');
    assert.equal(typeof res.running, 'boolean');
    assert.equal(typeof res.outLog, 'string');
    assert.equal(typeof res.errLog, 'string');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('daemon singleton lock & stopRunningDaemonProcesses recognize workbench/legacy daemons and detect takeover', () => {
  assert.equal(isDaemonCommandLine('/opt/homebrew/bin/node /Users/x/.gemini/antigravity/scripts/antigravity-workbench-daemon.mjs'), true);
  assert.equal(isDaemonCommandLine('/opt/homebrew/bin/node /Users/x/.gemini/antigravity/scripts/antigravity-codex-daemon.mjs'), true);
  assert.equal(isDaemonCommandLine('/opt/homebrew/bin/node /Users/x/workbench-theme/install.mjs status'), false);
  assert.equal(isDaemonCommandLine('/opt/homebrew/bin/node /Users/x/workbench-theme/core/daemon.mjs --once'), false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-singleton-test-'));
  try {
    const legacyPidFile = path.join(tmp, 'ag-codex-daemon-default.pid');
    fs.writeFileSync(legacyPidFile, '424242', 'utf8');
    const terminated = [];
    const alive = new Set([424242, 515151]);

    const lock = acquireDaemonPidLock(null, false, null, {
      pidDir: tmp,
      pidDirs: [tmp],
      selfPid: 515151,
      registerSignals: false,
      findRunningDaemonPidsImpl: () => [424242],
      isConfirmedDaemonPidImpl: (p) => p === 424242,
      isPidAliveImpl: (p) => alive.has(p),
      terminateDaemonPidsImpl: (pids) => {
        for (const p of pids) {
          terminated.push(p);
          alive.delete(p);
        }
        return { attempted: pids, stopped: pids, stillAlive: [] };
      }
    });

    assert.deepEqual(terminated, [424242]);
    assert.equal(lock.isOwner(), true);

    // Simulate newer daemon taking over pid file
    alive.add(626262);
    fs.writeFileSync(lock.pidFile, '626262', 'utf8');
    assert.equal(lock.isOwner(), false);
    assert.equal(lock.getOwnerPid(), 626262);

    const stopped = stopRunningDaemonProcesses({
      pidDirs: [tmp],
      excludePids: [515151],
      findRunningDaemonPidsImpl: () => [626262],
      inspectDaemonPidStatusImpl: (p) => (alive.has(p) ? 'daemon' : 'dead'),
      isPidAliveImpl: (p) => alive.has(p),
      terminateDaemonPidsImpl: (pids) => {
        for (const p of pids) alive.delete(p);
        return { attempted: pids, stopped: pids, stillAlive: [] };
      }
    });
    assert.deepEqual(stopped, [626262]);
    assert.equal(fs.existsSync(lock.pidFile), false);
    assert.equal(fs.existsSync(legacyPidFile), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
