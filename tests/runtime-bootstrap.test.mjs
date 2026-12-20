import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const mac = fs.readFileSync('install-mac.sh', 'utf8');
const functions = mac.slice(mac.indexOf('NODE_ROOT='), mac.indexOf('NODE_BIN="$(resolve_node'));
const bash = (script, options) => spawnSync('/bin/bash', ['-c', 'set -euo pipefail\n' + script], {
  encoding: 'utf8', timeout: 15000, ...options
});

test('update-client 帮助列出 --no-relaunch', () => {
  const help = execFileSync(process.execPath, ['install.mjs', '--help'], { encoding: 'utf8' });
  assert.match(help, /update-client .*?\[--no-relaunch\]/);
});

test('macOS 脚本语法、真实芯片和清单筛选', { skip: process.platform === 'win32' }, () => {
  execFileSync('bash', ['-n', 'install-mac.sh']);
  const hash = 'a'.repeat(64);
  const row = hash + '  node-v22.13.0-darwin-arm64.tar.gz';
  const invalid = [row.replace('13.0', '12.9'), row.replace('arm64', 'x64'), row.slice(1), row + '.bad'].join('\n');
  const parse = input => bash(functions + '\nnode_release arm64', { input });
  assert.notEqual(parse(invalid).status, 0);
  assert.equal(parse(invalid + '\n' + row).stdout.trim(), row.replace('  ', ' ') + ' 22.13.0');
  assert.equal(bash(functions + '\nsysctl() { echo 1; }; uname() { echo x86_64; }; native_arch').stdout.trim(), 'arm64');
});

test('macOS 只清理超过一天的旧暂存目录，保护当前目录、其他安装、备份和链接', { skip: process.platform !== 'darwin' }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ag cleanup-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const old = new Date(Date.now() - 48 * 3600_000);
  for (const name of ['.staging-old', '.staging-current', '.staging-recent', '.bak-old', 'node']) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'marker'), name);
    if (name !== '.staging-recent') fs.utimesSync(dir, old, old);
  }
  const link = path.join(root, '.staging-link');
  fs.symlinkSync(path.join(root, 'node'), link);
  fs.lutimesSync(link, old, old);
  const result = bash(functions + '\ncleanup_node_staging "$PWD/.staging-current"', { cwd: root });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(fs.readdirSync(root).sort(), ['.bak-old', '.staging-current', '.staging-link', '.staging-recent', 'node']);
  assert.equal(fs.readFileSync(path.join(link, 'marker'), 'utf8'), 'node');
});

test('离线模拟官方源，校验失败保留旧目录，成功后优先使用托管 Node', { skip: process.platform !== 'darwin' }, t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ag node-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = path.join(home, '.gemini/antigravity/runtime');
  fs.mkdirSync(path.join(root, 'node'), { recursive: true });
  fs.writeFileSync(path.join(root, 'node/old'), 'preserve');
  fs.mkdirSync(path.join(home, 'release/bin'), { recursive: true });
  fs.writeFileSync(path.join(home, 'release/bin/node'), '#!/bin/sh\necho 22.13.0\n', { mode: 0o755 });
  execFileSync('/usr/bin/tar', ['-czf', 'archive', 'release'], { cwd: home });
  const hash = createHash('sha256').update(fs.readFileSync(path.join(home, 'archive'))).digest('hex');
  // 只在内存中的脚本副本替换 curl，生产脚本没有源地址覆盖入口。
  const script = functions.replace('/usr/bin/curl', 'fake_curl') + String.raw`
native_arch() { echo arm64; }
fake_curl() {
  while [[ "$1" != -D ]]; do shift; done
  case "$3" in
    https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt) file="$HOME/sums" ;;
    https://nodejs.org/dist/v22.13.0/node-v22.13.0-darwin-arm64.tar.gz) file="$HOME/archive" ;;
    *) exit 99 ;;
  esac
  printf 'HTTP/2 %s\r\nContent-Length: %s\r\n\r\n' "$CODE" "$(( $(stat -f%z "$file") + EXTRA ))" >"$2"
  cat "$file"
}
mv() {
  if [[ "$FAIL_MOVE" == 1 && "$1" == */.staging-*/node ]]; then return 1; fi
  /bin/mv "$@"
}
install_private_node
resolve_node
`;
  function run(digest, CODE = '200', EXTRA = '0', FAIL_MOVE = '0') {
    fs.writeFileSync(path.join(home, 'sums'), digest + '  node-v22.13.0-darwin-arm64.tar.gz\n');
    const result = bash(script, { env: { ...process.env, HOME: home, CODE, EXTRA, FAIL_MOVE } });
    assert.equal(result.error, undefined);
    assert.ok(!fs.readdirSync(root).some(n => n.startsWith('.staging-')), result.stderr);
    return result;
  }
  assert.match(run(hash, '302').stderr, /重定向/);
  assert.match(run(hash, '200', '1').stderr, /长度不符/);
  assert.match(run('0'.repeat(64)).stderr, /SHA-256 校验失败/);
  assert.match(run(hash, '200', '0', '1').stderr, /无法部署/);
  assert.ok(fs.existsSync(path.join(root, 'node/old')));
  const result = run(hash);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim().split('\n').at(-1), path.join(root, 'node/bin/node'));
  assert.ok(!fs.existsSync(path.join(root, 'node/old')));
  assert.ok(!fs.readdirSync(root).some(n => n.startsWith('.bak-')));
});

test('tar 拒绝绝对路径和上级目录，校验失败时不解压', { skip: process.platform === 'win32' }, t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-tar-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const script = functions.replaceAll('/usr/bin/tar', 'fake_tar') + String.raw`
fake_tar() {
  if [[ "$1" == -tzf ]]; then echo "$ENTRY"; else echo "unexpected extraction"; fi
}
extract_node
`;
  for (const ENTRY of ['/tmp/node', 'node/../other', 'node/bin/..']) {
    const result = bash(script, { cwd, env: { ...process.env, ENTRY } });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /路径非法/);
    assert.equal(result.stdout, '');
  }
});

test('macOS 服务保持托管 Node 路径', { skip: process.platform !== 'darwin' }, t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-service-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const managed = path.join(home, '.gemini/antigravity/runtime/node/bin/node');
  fs.mkdirSync(path.dirname(managed), { recursive: true });
  fs.symlinkSync(process.execPath, managed);
  const script = "import {resolveStableNodeExecPath} from './core/shared.mjs'; console.log(resolveStableNodeExecPath())";
  assert.equal(execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8', env: { ...process.env, HOME: home }
  }).trim(), managed);
});
