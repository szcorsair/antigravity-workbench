import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { duplexPair } from 'node:stream';
import { randomUUID, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { applyStagedWorkspaceSync, copyUserTemplates } from '../core/installer/github-sync.mjs';
import { buildManifest } from '../core/installer/manifest.mjs';
import { createFamilyScanner } from '../core/daemon/family-scanner.mjs';
import { createFamilyChatScanner } from '../core/daemon/family-chat-scanner.mjs';
import { createFamilyReporter, validateReportUrl } from '../core/daemon/family-reporter.mjs';
import { createQuotaClient } from '../core/daemon/quota-client.mjs';

const fields = ['source', 'hourBucket', 'model', 'inTok', 'cacheRead', 'cacheWrite', 'outTok', 'thinkTok', 'calls', 'estCostUsd'];
const now = Math.floor(Date.now() / 3600000) * 3600000;
const email = 'alice@example.test';
const secrets = 'PRIVATE_PROMPT PRIVATE_CODE PRIVATE_TITLE /home/private/path PRIVATE_REPLY PRIVATE_ERROR';
const hourBucket = new Date(now).toISOString().replace('.000Z', 'Z');
const sample = { source: 'cli', hourBucket, model: 'gemini-4-neon-high', inTok: 10, cacheRead: 5,
  cacheWrite: 4, outTok: 7, thinkTok: 2, calls: 1, estCostUsd: 0.00014775 };

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'family-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sources = ['desktop', 'ide', 'cli'].map(source => ({ source, dir: path.join(dir, source) }));
  for (const item of sources) fs.mkdirSync(item.dir);
  return { dir, sources, cacheFile: path.join(dir, 'cache.json'), deviceFile: path.join(dir, 'user/device.json') };
}

function vint(n) {
  const bytes = [];
  while (n >= 128) { bytes.push((n & 127) | 128); n = Math.floor(n / 128); }
  return Buffer.from([...bytes, n]);
}
function field(k, value) {
  if (typeof value === 'number') return Buffer.concat([vint(k * 8), vint(value)]);
  const b = Buffer.from(value);
  return Buffer.concat([vint(k * 8 + 2), vint(b.length), b]);
}
function database(dir, id, steps, parent) {
  const file = path.join(dir, id + '.db');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE steps(idx INTEGER, metadata BLOB, step_payload TEXT, title TEXT);
    CREATE TABLE gen_metadata(idx INTEGER, data BLOB);
    CREATE TABLE parent_references(data BLOB);
    CREATE TABLE trajectory_metadata_blob(data BLOB)`);
  db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?)').run(field(2, field(1, now / 1000)));
  if (parent) db.prepare('INSERT INTO parent_references VALUES (?)')
    .run(Buffer.concat([field(6, parent), field(2, 2)]));
  for (const [idx, ms, model = 'gemini-4-neon', display = 'Gemini 4 Neon (High)', planner] of steps) {
    db.prepare('INSERT INTO steps VALUES (?,?,?,?)').run(idx, ms ? field(1, field(1, ms / 1000)) : null, secrets, secrets);
    const usage = Buffer.concat([field(2, 10), field(3, 7), field(4, 4), field(5, 5), field(9, 2)]);
    const chat = Buffer.concat([field(4, usage), field(19, model), field(21, display),
      field(17, field(3, secrets))]);
    db.prepare('INSERT INTO gen_metadata VALUES (?,?)').run(idx, idx == null ? field(1, chat) : Buffer.concat([field(1, chat), field(2, idx), ...(planner ? [field(3, field(28, planner))] : [])]));
  }
  db.close();
  return file;
}

async function mock(t, respond) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push({ url: req.url, headers: req.headers, body: JSON.parse(raw) });
    const [code, response] = respond(req.url);
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(response));
  });
  // 在内存流上走完整 HTTP 编解码，无须监听端口。
  t.mock.method(globalThis, 'fetch', (input, options) => new Promise((resolve, reject) => {
    const req = http.request(input, {
      method: options.method, headers: options.headers, signal: options.signal,
      createConnection() {
        const [client, peer] = duplexPair();
        server.emit('connection', peer);
        return client;
      }
    }, async res => {
      let body = '';
      for await (const chunk of res) body += chunk;
      resolve(new Response(body, { status: res.statusCode }));
    });
    req.on('error', reject);
    req.end(options.body);
  }));
  t.after(() => server.close());
  return { requests, env: { AG_FAMILY_REPORT_URL: 'http://127.0.0.1:12345' } };
}

test('three sources, newest UUID, foreign fork, timestamp fallback and cache invalidation', async t => {
  const opts = temp(t);
  const [desktop, ide, cli] = opts.sources.map(s => s.dir);
  const parent = randomUUID();
  const parentFile = database(desktop, parent, [[1, now], [2, now + 1000]]);
  database(cli, randomUUID(), [[1, now], [2, now], [3, now], [4, now - 3600000]], parent);
  const id = randomUUID();
  const older = database(desktop, id, [[1, now], [2, now]]);
  fs.utimesSync(older, 1, 1);
  database(ide, id, [[1, null]]);
  const scanner = createFamilyScanner(opts);
  const buckets = await scanner.scan({ sinceMs: now });
  assert.deepEqual(buckets.map(b => [b.source, b.calls]).sort(), [['cli', 1], ['desktop', 2], ['ide', 1]]);
  assert.deepEqual(buckets.find(b => b.source === 'cli'), sample);
  for (const b of buckets) assert.deepEqual(Object.keys(b).sort(), [...fields].sort());
  assert.equal(fs.statSync(opts.cacheFile).mode & 0o777, 0o600);
  assert.doesNotMatch(fs.readFileSync(opts.cacheFile, 'utf8'), /PRIVATE|home\/private/);
  assert.equal((await createFamilyScanner(opts).scan()).length, 4);
  assert.deepEqual((await scanner.scan({ sinceMs: now + 1 })).map(b => b.calls), [1]);
  fs.unlinkSync(parentFile);
  assert.equal((await scanner.scan({ sinceMs: now })).find(b => b.source === 'cli').calls, 3);
});

test('pending -> approved, hashed enrollment, authenticated private aggregates, account pause and revocation', async t => {
  const opts = temp(t);
  const id = randomUUID();
  database(opts.sources[0].dir, id, [[1, now]]);
  let current = email, pending = true, refusal;
  const { requests, env } = await mock(t, route => {
    if (pending) return [202, { status: 'pending', collabEnabled: false, collabSyncRules:true, deviceSecret: 'ignored' }];
    if (refusal && route === '/api/report') return [403, { status: refusal, collabSyncRules:refusal === 'account_mismatch' }];
    return [200, { status: 'approved', bindMode: 'quota_primary', syncIntervalSec: 301, collabEnabled: true, extra: secrets }];
  });
  const logs = [], policies = [];
  const quotaClient = { getUserEmail: async () => current, getCachedQuota: () => ({
    fetchedAtMs: Date.now(), pools: Object.fromEntries(['gemini', 'claude', 'argon'].map(k =>
      [k, { weekly: { available: true, remainingPct: 42, resetAtMs: Date.now() + 60000, private: secrets } }]))
  }) };
  const reporter = createFamilyReporter({ ...opts, env, quotaClient, onCollabPolicyChange: value => policies.push(value), log: msg => logs.push(msg) });
  assert.equal((await reporter.tick()).status, 'pending');
  assert.equal(requests.length, 1);
  const state = () => JSON.parse(fs.readFileSync(opts.deviceFile));
  const { deviceId, deviceSecret } = state();
  assert.match(deviceSecret, /^[a-f0-9]{64}$/);
  assert.equal(fs.statSync(opts.deviceFile).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(opts.deviceFile)).mode & 0o777, 0o700);
  assert.equal(requests[0].body.deviceSecretHash, createHash('sha256').update(deviceSecret).digest('hex'));
  assert.equal(requests[0].headers.authorization, undefined);
  assert.equal(Object.hasOwn(requests[0].body, 'deviceSecret'), false);
  pending = false;
  assert.equal((await reporter.tick()).status, 'approved');
  assert.equal(state().boundEmail, email);
  assert.equal(state().syncIntervalSec, 301);
  assert.equal(state().collabEnabled, true);
  assert.equal(state().collabSyncRules, true);
  assert.deepEqual(policies, [false, true]);
  assert.equal(state().extra, undefined);
  assert.deepEqual(requests.map(r => r.url), ['/api/enroll', '/api/enroll', '/api/report', '/api/quota']);
  assert.deepEqual(requests[2].body, { email, buckets: [{ ...sample, source: 'desktop' }] });
  for (const r of requests.slice(2)) {
    assert.equal(r.headers.authorization, 'Bearer ' + deviceSecret);
    assert.equal(r.headers['x-device-id'], deviceId);
  }
  assert.deepEqual(requests[3].body.snapshots.map(s => s.poolKey), ['gemini', 'claude']);
  for (const s of requests[3].body.snapshots)
    assert.deepEqual(Object.keys(s).sort(), ['observedAtMs', 'poolKey', 'remainingPct', 'resetAtMs']);
  const json = JSON.stringify(requests.map(r => r.body));
  for (const value of [...secrets.split(' '), id, opts.dir, deviceSecret]) assert.ok(!json.includes(value));
  for (const value of [deviceSecret, email]) assert.ok(!JSON.stringify([logs, reporter.getStatus()]).includes(value));
  const lastSync = state().lastSyncMs;
  refusal = 'account_mismatch';
  assert.equal((await reporter.tick()).status, 'paused');
  assert.equal(requests.length, 5);
  assert.equal(state().accountPaused, true);
  assert.equal(state().accountPausedFromMs, lastSync);
  for (current of ['personal@example.test', null]) {
    assert.equal((await reporter.tick({ force: true })).status, 'paused');
    assert.equal(requests.length, 5);
  }
  current = email;
  refusal = 'revoked';
  const resumed = createFamilyReporter({ ...opts, env, quotaClient, onCollabPolicyChange: value => policies.push(value),
    scanner: { scan: () => [sample] }, log: () => {} });
  assert.equal((await resumed.tick()).status, 'revoked');
  await resumed.tick();
  assert.equal(requests.length, 6);
  assert.equal(state().status, 'revoked');
  assert.equal(state().collabEnabled, false);
  assert.equal(state().collabSyncRules, true);
  assert.deepEqual(policies, [false, true, false]);
});

test('headless fallback, LS priority, non-primary chunking and whitelist rejection', async t => {
  const opts = temp(t);
  const { requests, env } = await mock(t, () => [200, { status: 'approved', bindMode: 'family_dedicated' }]);
  env.AG_FAMILY_EMAIL = email;
  let current = null;
  let buckets = Array.from({ length: 401 }, (_, i) => ({ ...sample, model: 'gemini-' + i }));
  buckets[0].model = 'gemini-4-neon';
  buckets[400].model = 'gemini-4-neon-high';
  const reporter = createFamilyReporter({ ...opts, env, allowStaticEmailFallback: true,
    config: { isFamilyDedicated: true }, log: () => {}, scanner: { scan: () => buckets },
    quotaClient: { getUserEmail: () => current, getCachedQuota: () => assert.fail('non-primary') } });
  assert.equal((await reporter.tick()).status, 'approved');
  assert.equal(requests[0].body.isFamilyDedicated, true);
  assert.equal(requests[0].body.email, email);
  assert.deepEqual(requests.slice(1).map(r => r.body.buckets.length), [200, 200, 1]);
  assert.ok(requests[1].body.buckets.some(b => b.model === 'gemini-4-neon-high'));
  current = 'other@example.test';
  buckets = [sample];
  await reporter.tick();
  assert.equal(requests.at(-1).body.email, current);
  for (const bad of [{ title: secrets }, { inTok: NaN }, { model: '/home/private/path' }]) {
    buckets = [{ ...sample, ...bad }];
    assert.equal((await reporter.tick()).status, 'error');
  }
  assert.equal(requests.length, 5);
});

test('local GetUserStatus normalization, TTL, force and failure', async () => {
  let time = 0, calls = 0, value = ' Alice@EXAMPLE.test ';
  const client = createQuotaClient({ nowFn: () => time,
    discoverProcessesFn: async () => [{ pid: 4321, ports: [4567] }],
    resolveCredentialFn: async () => ({ source: 'ls-daemon-json', pid: 4321, port: 4567 }),
    rpcFn: async (server, method) => {
      calls++;
      assert.equal(server.port, 4567);
      assert.equal(method, 'GetUserStatus');
      if (!value) throw new Error('offline');
      return { userStatus: { email: value } };
    } });
  assert.equal(await client.getUserEmail(), email);
  time = 59999;
  assert.equal(await client.getUserEmail(), email);
  assert.equal(calls, 1);
  time++;
  value = 'bad';
  assert.equal(await client.getUserEmail(), null);
  value = null;
  assert.equal(await client.getUserEmail({ force: true }), null);
  assert.equal(calls, 3);
});

test('empty endpoint stays idle, desktop ignores static email, remote HTTP blocked', async t => {
  const opts = temp(t);
  for (const host of ['example.test', 'localhost.evil.test', '192.168.0.1', 'localhost@evil.test'])
    assert.throws(() => validateReportUrl('http://' + host));
  for (const host of ['localhost', '127.0.0.1', '[::1]']) assert.ok(validateReportUrl('http://' + host));
  assert.ok(validateReportUrl('https://example.test'));
  const env = { AG_FAMILY_EMAIL: email };
  const reporter = createFamilyReporter({ ...opts, env, config: { reportUrl: '' } });
  assert.equal((await reporter.tick()).status, 'idle');
  assert.ok(!fs.existsSync(opts.deviceFile));
  env.AG_FAMILY_REPORT_URL = 'http://example.test';
  assert.equal((await reporter.tick()).status, 'error');
  assert.ok(!fs.existsSync(opts.deviceFile));
  env.AG_FAMILY_REPORT_URL = 'http://localhost:1';
  assert.equal((await reporter.tick()).status, 'paused');
});

test('newer WAL wins across directories and cached results track WAL updates', async t => {
  const opts = temp(t);
  const id = randomUUID();
  const file = database(opts.sources[0].dir, id, [[1, now]]);
  const other = database(opts.sources[1].dir, id, [[1, now], [2, now]]);
  const writer = new DatabaseSync(file);
  t.after(() => writer.close());
  writer.exec('PRAGMA journal_mode=WAL; UPDATE steps SET title=NULL');
  fs.utimesSync(file, 1, 1);
  fs.utimesSync(other, 2, 2);
  const scanner = createFamilyScanner(opts);
  const [bucket] = await scanner.scan();
  assert.equal(bucket.source, 'desktop');
  assert.equal(bucket.calls, 1);
  writer.exec('INSERT INTO gen_metadata SELECT * FROM gen_metadata');
  assert.equal((await scanner.scan())[0].calls, 2);
});

test('state URL, dedicated primary, invalid weekly snapshots and denial backoff', async t => {
  const opts = temp(t);
  const policies = [];
  const { requests, env } = await mock(t, route => route === '/api/report'
    ? [200, { collabEnabled: true }] : [403, { status: 'denied' }]);
  fs.mkdirSync(path.dirname(opts.deviceFile));
  fs.writeFileSync(opts.deviceFile, JSON.stringify({
    reportUrl: env.AG_FAMILY_REPORT_URL, status: 'approved', bindMode: 'family_dedicated_primary', tierBackfillVersion: 1,
    deviceId: randomUUID(), deviceSecret: 'a'.repeat(64), emailOverride: email
  }));
  const snapshot = { available: true, resetAtMs: Date.now() + 60000, remainingPct: 101 };
  const reporter = createFamilyReporter({ ...opts, env: {}, onCollabPolicyChange: value => policies.push(value), config: { reportUrl: 'http://example.test' },
    log: () => {}, allowStaticEmailFallback: true, quotaClient: {
      getUserEmail: async () => null, getCachedQuota: () => ({ fetchedAtMs: Date.now(),
        pools: { gemini: { weekly: snapshot }, claude: { weekly: { ...snapshot, available: false } } } })
    } });
  assert.equal((await reporter.tick()).status, 'approved');
  assert.deepEqual(requests.map(r=>r.url), ['/api/report']);
  assert.deepEqual(requests[0].body.buckets, []);
  snapshot.remainingPct = 0;
  assert.equal((await reporter.tick()).status, 'denied');
  assert.equal((await reporter.tick()).status, 'denied');
  assert.deepEqual(requests.map(r=>r.url), ['/api/report','/api/report','/api/quota']);
  assert.equal(requests[2].body.snapshots.length, 1);
  assert.deepEqual(policies, [true,false]);
  assert.equal(JSON.parse(fs.readFileSync(opts.deviceFile)).collabEnabled,false);
});

test('quota accepts missing timers only for unused buckets and reports optional 5h data', async t => {
  const opts = temp(t);
  const { env, requests } = await mock(t, () => [200, { status: 'approved', bindMode: 'quota_primary' }]);
  const observedAtMs = Date.now();
  const reset5hAtMs = observedAtMs + 60000;
  const pools = {
    gemini: { weekly: { available: true, remainingPct: 100, resetAtMs: null },
      '5h': { available: true, remainingPct: 60, resetAtMs: reset5hAtMs } },
    claude: { weekly: { available: true, remainingPct: 80, resetAtMs: null } }
  };
  const reporter = createFamilyReporter({ ...opts, env, log: () => {}, quotaClient: {
    getUserEmail: () => email, getCachedQuota: () => ({ fetchedAtMs: observedAtMs, pools })
  } });
  const unused = { poolKey: 'gemini', remainingPct: 100, resetAtMs: null, observedAtMs };
  await reporter.tick();
  delete pools.gemini['5h'];
  pools.claude.weekly = { available: true, remainingPct: 100 };
  pools.claude['5h'] = { available: true, remainingPct: 100 };
  await reporter.tick();
  assert.deepEqual(requests.filter(r => r.url === '/api/quota').map(r => r.body.snapshots), [
    [{ ...unused, remaining5hPct: 60, reset5hAtMs }],
    [unused, { ...unused, poolKey: 'claude', remaining5hPct: 100, reset5hAtMs: null }]
  ]);
});

test('offline desktop pauses only this tick and refreshes primary quota before reading it', async t => {
  const opts = temp(t);
  const { env, requests } = await mock(t, () => [200, { status: 'approved', bindMode: 'quota_primary' }]);
  let current = email;
  const calls = [];
  const reporter = createFamilyReporter({ ...opts, env, log: () => {}, quotaClient: {
    getUserEmail: () => current,
    refreshQuota: async ({ force }) => { await Promise.resolve(); calls.push(force); },
    getCachedQuota: () => { calls.push('read'); }
  } });
  assert.equal((await reporter.tick()).status, 'approved');
  const before = fs.readFileSync(opts.deviceFile, 'utf8');
  for (current of [null, '']) {
    assert.equal((await reporter.tick()).status, 'paused');
    assert.equal(fs.readFileSync(opts.deviceFile, 'utf8'), before);
  }
  database(opts.sources[0].dir, randomUUID(), [[1, now]]);
  current = email;
  assert.equal((await reporter.tick({ force: true })).status, 'approved');
  assert.deepEqual(calls, [true, 'read', true, 'read']);
  assert.deepEqual(requests.map(r => r.url), ['/api/enroll', '/api/report', '/api/report']);
  assert.deepEqual(requests[1].body.buckets, []);
  assert.equal(requests[2].body.buckets[0].calls, 1);
});

test('same UTC hour retains family usage on both sides of an inclusive account exclusion', async t => {
  const opts = temp(t);
  const { env, requests } = await mock(t, () => [200, { status: 'approved', bindMode: 'shared_device' }]);
  let current = email, time = now + 10000;
  t.mock.method(Date, 'now', () => time);
  const scanner = createFamilyScanner(opts);
  const reporter = createFamilyReporter({ ...opts, env, scanner, log: () => {},
    quotaClient: { getUserEmail: () => current } });
  database(opts.sources[2].dir, randomUUID(), [[1, now]]);
  await reporter.tick();
  current = 'personal@example.test';
  time = now + 20000;
  assert.equal((await reporter.tick()).status, 'paused');
  const state = () => JSON.parse(fs.readFileSync(opts.deviceFile));
  assert.equal(state().accountPausedFromMs, now + 10000);
  database(opts.sources[2].dir, randomUUID(), [[1, now + 10000], [2, time], [3, now + 30000]]);
  assert.equal((await scanner.scan())[0].calls, 4);
  time = now + 30000;
  current = email;
  assert.equal((await reporter.tick()).status, 'approved');
  assert.deepEqual(state().excludeRanges, [[now + 10000, time]]);
  assert.equal(state().accountPausedFromMs, undefined);
  assert.deepEqual(requests.at(-1).body.buckets, [sample]);
  time += 10000;
  database(opts.sources[2].dir, randomUUID(), [[1, time]]);
  await reporter.tick();
  const [bucket] = requests.at(-1).body.buckets;
  assert.equal(bucket.hourBucket, hourBucket);
  assert.equal(bucket.calls, 2);
  assert.equal(bucket.inTok, 20);
  assert.equal((await scanner.scan())[0].calls, 5);
});

test('non-forked usage without step_indices falls back to trajectory time', async t => {
  const opts = temp(t);
  database(opts.sources[2].dir, randomUUID(), [[null, null]]);
  assert.deepEqual(await createFamilyScanner(opts).scan(), [sample]);
});

test('GitHub sync and install --sync-user skip device secrets while copying templates', t => {
  const { dir } = temp(t);
  const src = path.join(dir, 'staged'), dest = path.join(dir, 'workspace');
  const user = path.join(src, 'user'), target = path.join(dest, 'user');
  const identity = path.join(target, 'family-device.json');
  fs.mkdirSync(user, { recursive: true });
  fs.mkdirSync(path.join(src, 'core'));
  for (const file of ['install.mjs', 'package.json', 'core/daemon.mjs'])
    fs.writeFileSync(path.join(src, file), '{}');
  buildManifest(src);
  fs.writeFileSync(path.join(user, 'family-device.json'), 'foreign');
  fs.writeFileSync(path.join(user, 'remote-organizers.json'), 'foreign');
  fs.writeFileSync(path.join(user, 'config.json'), 'default');
  applyStagedWorkspaceSync(src, dest);
  assert.deepEqual(fs.readdirSync(target), ['config.json']);
  copyUserTemplates(user, target, true);
  assert.ok(!fs.existsSync(identity));
  assert.ok(!fs.existsSync(path.join(target, 'remote-organizers.json')));
  fs.writeFileSync(identity, 'local');
  fs.writeFileSync(path.join(user, 'config.json'), 'updated');
  copyUserTemplates(user, target, true);
  assert.equal(fs.readFileSync(identity, 'utf8'), 'local');
  assert.equal(fs.readFileSync(path.join(target, 'config.json'), 'utf8'), 'updated');
});

test('分类卡复用设备认证，未批准、账号不符及断网跳过，不扫描用量', async t => {
  const { deviceFile } = temp(t);
  const result = { ok:true, status:'approved', selfDeviceId:'mac', self:null, peers:[] };
  const { requests, env } = await mock(t, () => [200,result]);
  const reporter = createFamilyReporter({ deviceFile, env, quotaClient:{getUserEmail:async()=>email},
    scanner:{scan:()=>assert.fail('分类卡不应扫描用量')},log:()=>{} });
  const skipped = {ok:false,skipped:true};
  assert.deepEqual(await reporter.syncOrganizers(),skipped);
  fs.mkdirSync(path.dirname(deviceFile));
  const deviceSecret = randomUUID();
  const save = (status,boundEmail=email) => fs.writeFileSync(deviceFile,JSON.stringify({
    deviceId:'mac',deviceSecret,boundEmail,status,bindMode:'shared_device'
  }));
  save('pending');
  assert.deepEqual(await reporter.syncOrganizers(),skipped);
  save('approved','other@example.test');
  assert.deepEqual(await reporter.syncOrganizers(),skipped);
  assert.equal(requests.length,0);
  save('approved');
  const own = {ownConfig:{projectOrder:['a']},ownUpdatedAtMs:42,ownProjectIds:['a']};
  const writes = [{targetDeviceId:'pc',config:{},updatedAtMs:43}];
  assert.deepEqual(await reporter.syncOrganizers({...own,pendingWrites:writes}),
    {ok:true,selfDeviceId:'mac',self:null,peers:[]});
  assert.equal(requests[0].url,'/api/organizer/sync');
  assert.equal(requests[0].headers.authorization,'Bearer '+deviceSecret);
  assert.equal(requests[0].headers['x-device-id'],'mac');
  assert.deepEqual(requests[0].body,{email,...own,writes});
  t.mock.method(globalThis,'fetch',async()=>{ throw new TypeError('断网'); });
  assert.deepEqual(await reporter.syncOrganizers(),skipped);
});

test('分类卡同步遇旧版服务端返回 400 时自动去掉 hibernatedCategoryIds 重试', async t => {
  const { deviceFile } = temp(t);
  fs.mkdirSync(path.dirname(deviceFile));
  const deviceSecret = randomUUID();
  fs.writeFileSync(deviceFile, JSON.stringify({
    deviceId: 'mac', deviceSecret, boundEmail: email, status: 'approved', bindMode: 'shared_device'
  }));
  let callCount = 0;
  const { requests, env } = await mock(t, () => {
    callCount += 1;
    if (callCount === 1) return [400, { ok: false, error: 'unexpected_field' }];
    return [200, { ok: true, status: 'approved', selfDeviceId: 'mac', self: null, peers: [] }];
  });
  const reporter = createFamilyReporter({ deviceFile, env, quotaClient: { getUserEmail: async () => email },
    scanner: { scan: () => assert.fail('分类卡不应扫描用量') }, log: () => {} });
  const res = await reporter.syncOrganizers({
    ownConfig: { categories: [{ id: 'c1', name: '旧项', collapsed: false }], hibernatedCategoryIds: ['c1'] },
    ownUpdatedAtMs: 99,
    ownProjectIds: [],
    pendingWrites: [{ targetDeviceId: 'pc', config: { hibernatedCategoryIds: ['c2'] }, updatedAtMs: 100 }]
  });
  assert.equal(res.ok, true);
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0].body.ownConfig.hibernatedCategoryIds, ['c1']);
  assert.equal('hibernatedCategoryIds' in requests[1].body.ownConfig, false);
  assert.equal('hibernatedCategoryIds' in requests[1].body.writes[0].config, false);
});

test('v4 重扫、显式档次优先级与参考定价', async t => {
  const opts = temp(t);
  const file = database(opts.sources[0].dir, randomUUID(), [
    [1, now, 'gemini-4-helium', 'Medium'], [2, now, 'gemini-4-hydrogen', 'High', 'Low'],
    [3, now, 'gemini-4-neon-high', 'Low'], [4, now, 'gemini-4-neon', 'Neon'],
    ...['xhigh','x-high','x_high','extra high','extra-high','minimal','max'].map((tag,i) =>
      [5+i, now, 'gemini-4-neon', 'Neon ('+tag+')'])
  ]);
  const rows = await createFamilyScanner(opts).scan();
  const byId = Object.fromEntries(rows.map(b => [b.model,b]));
  assert.equal(byId['gemini-4-neon-high'].estCostUsd, sample.estCostUsd);
  assert.equal(byId['gemini-4-neon-xhigh'].calls, 5);
  for (const suffix of ['', '-minimal','-max']) assert.equal(byId['gemini-4-neon'+suffix].calls, 1);
  for (const id of ['gemini-4-helium-medium','gemini-4-hydrogen-low'])
    assert.equal(byId[id].estCostUsd, sample.estCostUsd/2);
  const cache = JSON.parse(fs.readFileSync(opts.cacheFile));
  assert.match(cache[file].sig, /^v4:/);
  cache[file].sig = cache[file].sig.replace('v4:', 'v3:');
  cache[file].rows = [];
  fs.writeFileSync(opts.cacheFile, JSON.stringify(cache));
  assert.deepEqual(await createFamilyScanner(opts).scan(), rows);
});

test('整组分批，旧服务端等待升级，历史部分失败后重试且仅补齐一次', async t => {
  const opts = temp(t);
  let upgraded = false, failAt, reports = 0;
  const {requests,env} = await mock(t, url => {
    if (url === '/api/report' && ++reports === failAt) return [500,{}];
    return [200,{status:'approved',tierReplace:upgraded}];
  });
  const windows = [], rows = Array.from({length:199},(_,i)=>({...sample,model:'gemini-'+i}));
  rows.splice(1,0,{...sample,source:'ide'});
  rows.push({...sample,source:'ide',model:'gemini-4-neon'});
  const reporter = createFamilyReporter({...opts,env,log:()=>{},quotaClient:{getUserEmail:()=>email},
    scanner:{scan:({sinceMs})=>{
      const days = Math.round((Date.now()-sinceMs)/86400000);
      windows.push(days);
      return days===3 ? [] : rows;
    }}});
  const state = () => JSON.parse(fs.readFileSync(opts.deviceFile));
  await reporter.tick();
  assert.deepEqual(requests.slice(1).map(r=>r.body.buckets.length),[199,2]);
  await reporter.tick();
  assert.deepEqual(windows,[180,3]);
  assert.equal(state().tierBackfillVersion,undefined);
  upgraded = true;
  failAt = reports+3;
  assert.equal((await reporter.tick()).status,'error');
  assert.equal(state().tierBackfillVersion,undefined);
  await reporter.tick();
  assert.equal(state().tierBackfillVersion,1);
  await reporter.tick();
  assert.deepEqual(windows,[180,3,3,30,3,30,3]);
});

test('新设备首次同步支持档次替换时直接完成', async t => {
  const opts = temp(t);
  const {env} = await mock(t, () => [200,{status:'approved',tierReplace:true}]);
  let scans = 0;
  const reporter = createFamilyReporter({...opts,env,log:()=>{},quotaClient:{getUserEmail:()=>email},
    scanner:{scan:()=>{ scans++; return [sample]; }}});
  await reporter.tick();
  assert.equal(scans,1);
  assert.equal(JSON.parse(fs.readFileSync(opts.deviceFile)).tierBackfillVersion,1);
});

test('缺少 backfilledDays 的老设备先补档次，再按扩大后的初始窗口回填一次', async t => {
  const opts = temp(t);
  const {env} = await mock(t, () => [200,{status:'approved',tierReplace:true}]);
  fs.mkdirSync(path.dirname(opts.deviceFile));
  fs.writeFileSync(opts.deviceFile,JSON.stringify({
    deviceId:randomUUID(),deviceSecret:randomUUID(),boundEmail:email,status:'approved',lastSyncMs:now
  }));
  const windows = [];
  const make = initialLookbackDays => createFamilyReporter({...opts,env,config:{initialLookbackDays},
    log:()=>{},quotaClient:{getUserEmail:()=>email},scanner:{scan:({sinceMs})=>{
      windows.push(Math.round((Date.now()-sinceMs)/86400000));
      return [sample];
    }}});
  await make(30).tick();
  assert.equal(JSON.parse(fs.readFileSync(opts.deviceFile)).tierBackfillVersion,1);
  const reporter = make(90);
  await reporter.tick();
  assert.equal(JSON.parse(fs.readFileSync(opts.deviceFile)).backfilledDays,90);
  await reporter.tick();
  assert.deepEqual(windows,[3,30,90,3]);
});

function chatDb(dir, id, steps, { parent, parentCutoff = 2, workspaceUri = 'file:///Users/alice/Dev/%E9%A1%B9%E7%9B%AE%E7%94%B2' } = {}) {
  const file = path.join(dir, id + '.db');
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE steps(idx INTEGER, step_type INTEGER, metadata BLOB, step_payload BLOB);
    CREATE TABLE gen_metadata(idx INTEGER, data BLOB);
    CREATE TABLE parent_references(data BLOB);
    CREATE TABLE trajectory_metadata_blob(data BLOB)`);
  db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?)').run(
    Buffer.concat([field(2, field(1, Math.floor(now / 1000))), field(7, workspaceUri)])
  );
  if (parent) {
    db.prepare('INSERT INTO parent_references VALUES (?)').run(Buffer.concat([field(6, parent), field(2, parentCutoff)]));
  }
  for (const s of steps) {
    const meta = s.ms ? field(1, field(1, Math.floor(s.ms / 1000))) : null;
    db.prepare('INSERT INTO steps VALUES (?,?,?,?)').run(s.idx, s.type, meta, s.payload);
    if (s.model) {
      const chat = Buffer.concat([field(19, s.model)]);
      db.prepare('INSERT INTO gen_metadata VALUES (?,?)').run(s.idx, Buffer.concat([field(1, chat), field(2, s.idx)]));
    }
  }
  db.close();
  return file;
}

test('聊天扫描：大文件仅存文件名、图片仅存标识、去思考、去分叉、截断超长文且缓存不存原文', async t => {
  const opts = temp(t);
  const stateFile = path.join(opts.dir, 'chat-state.json');
  const [desktop, cli] = [opts.sources[0].dir, opts.sources[2].dir];
  const parentId = randomUUID();
  const childId = randomUUID();
  const hugeBinary = Buffer.alloc(4096, 0xab);
  const fakeB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b0AAAAASUVORK5CYII=';

  const userPayload = (text, extras = []) => field(19, Buffer.concat([field(2, text), ...extras]));
  const assistantPayload = (reply, thought = 'INTERNAL_THOUGHT_SKIP') => field(20, Buffer.concat([
    ...(reply ? [field(1, reply)] : []),
    field(3, thought),
    field(7, field(2, 'run_command'))
  ]));

  const mediaXlsx = field(9, Buffer.concat([
    field(1, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'),
    field(4, '2026报表.xlsx'),
    field(5, '/Users/alice/Downloads/media_001.xlsx'),
    field(6, hugeBinary)
  ]));
  const mediaPng = field(9, Buffer.concat([
    field(1, 'image/png'),
    field(4, '截屏1.png'),
    field(5, '/Users/alice/.gemini/antigravity/brain/abc/media_img_99.png'),
    field(6, hugeBinary)
  ]));
  const refFile = field(7, field(1, 'file:///Users/alice/docs/%E9%9C%80%E6%B1%82.pdf'));
  const toolGenImgPayload = field(140, Buffer.concat([
    field(1, 'image-generator'),
    field(2, 'saved to /Users/alice/.gemini/antigravity/brain/abc/nano_out_01.webp')
  ]));

  chatDb(desktop, parentId, [
    { idx: 0, type: 14, ms: now - 50000, payload: userPayload('父会话问题', [mediaXlsx, mediaPng, refFile]) },
    { idx: 1, type: 15, ms: now - 45000, payload: assistantPayload(''), model: 'gemini-4-neon-high' }, // 纯工具调用无回复应跳过
    { idx: 2, type: 132, ms: now - 44000, payload: toolGenImgPayload },
    { idx: 3, type: 15, ms: now - 40000, payload: assistantPayload(
      '看这张图 ![结果](/Users/alice/secret/dir/chart.png) 和 <img src="/Users/alice/a/b/preview.jpg"> 及 data:image/png;base64,' + fakeB64
    ), model: 'gemini-4-neon-high' },
    { idx: 4, type: 14, ms: now - 30000, payload: userPayload('个人号期间不该传') },
    { idx: 5, type: 14, ms: now - 10000, payload: userPayload('长'.repeat(500)) }
  ]);
  chatDb(cli, childId, [
    { idx: 0, type: 14, ms: now - 50000, payload: userPayload('重复父历史不应再传') },
    { idx: 3, type: 14, ms: now - 5000, payload: userPayload('分叉后的新问题') }
  ], { parent: parentId, parentCutoff: 2 });

  const scanner = createFamilyChatScanner({ sources: opts.sources, stateFile });
  const first = await scanner.collectBatches({
    excludeRanges: [[now - 35000, now - 25000]],
    maxContentChars: 120
  });
  assert.equal(first.hasMore, false);
  assert.equal(first.batches.length, 1);
  const batch = first.batches[0];
  assert.equal(batch.conversations.find(c => c.conversationId === parentId).workspaceName, '项目甲');
  assert.doesNotMatch(JSON.stringify(batch), /Users\/alice|INTERNAL_THOUGHT_SKIP|base64,|重复父历史|个人号期间/);

  const parentMsgs = batch.messages.filter(m => m.conversationId === parentId);
  assert.deepEqual(parentMsgs.map(m => [m.stepIdx, m.role]), [[0, 'user'], [3, 'assistant'], [5, 'user']]);
  assert.deepEqual(parentMsgs[0].attachments, [
    { kind: 'file', name: '2026报表.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
    { kind: 'image', name: '截屏1.png', mime: 'image/png', ref: 'media_img_99.png' },
    { kind: 'file', name: '需求.pdf' }
  ]);
  assert.equal(parentMsgs[1].model, 'gemini-4-neon-high');
  assert.ok(parentMsgs[1].content.includes('![结果]([图片:chart.png])'));
  assert.ok(parentMsgs[1].content.includes('[图片:preview.jpg]'));
  assert.match(parentMsgs[1].content, /\[图片:inline-[0-9a-f]{8}\]/);
  assert.deepEqual(parentMsgs[1].attachments.map(a => a.name).sort(),
    ['chart.png', 'nano_out_01.webp', 'preview.jpg', parentMsgs[1].attachments.find(a => a.name.startsWith('inline-')).name].sort());
  assert.equal(parentMsgs[2].content.length, 120);
  assert.equal(parentMsgs[2].contentTruncated, true);
  assert.equal(parentMsgs[2].originalChars, 500);

  const childMsgs = batch.messages.filter(m => m.conversationId === childId);
  assert.deepEqual(childMsgs.map(m => [m.stepIdx, m.content]), [[3, '分叉后的新问题']]);

  scanner.markBatchUploaded(batch);
  assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600);
  assert.doesNotMatch(fs.readFileSync(stateFile, 'utf8'), /父会话问题|分叉后的新问题|看这张图/);

  // 无变更再次扫描返回空
  const second = await scanner.collectBatches({ excludeRanges: [[now - 35000, now - 25000]], maxContentChars: 120 });
  assert.equal(second.batches.length, 0);

  // 追加新消息后只增量返回新消息
  const db = new DatabaseSync(path.join(cli, childId + '.db'));
  db.prepare('INSERT INTO steps VALUES (?,?,?,?)').run(
    4, 15, field(1, field(1, Math.floor((now - 1000) / 1000))), assistantPayload('新增的增量回答')
  );
  db.close();
  const third = await scanner.collectBatches({ maxContentChars: 120 });
  assert.equal(third.batches.length, 1);
  assert.deepEqual(third.batches[0].messages.map(m => [m.stepIdx, m.content]), [[4, '新增的增量回答']]);
});

test('上报器聊天断点续传、旧服务端 404 静默降级与切账号暂停', async t => {
  const opts = temp(t);
  const stateFile = path.join(opts.dir, 'chat-state.json');
  const convId = randomUUID();
  const u = txt => field(19, field(2, txt));
  chatDb(opts.sources[0].dir, convId, [
    { idx: 0, type: 14, ms: now - 3000, payload: u('消息一') },
    { idx: 1, type: 14, ms: now - 2000, payload: u('消息二') },
    { idx: 2, type: 14, ms: now - 1000, payload: u('消息三') }
  ]);
  fs.mkdirSync(path.dirname(opts.deviceFile), { recursive: true });
  fs.writeFileSync(opts.deviceFile, JSON.stringify({
    deviceId: 'mac', deviceSecret: randomUUID(), boundEmail: email, status: 'approved', bindMode: 'shared_device'
  }));

  let chatCalls = 0;
  let mode = 'partial_fail';
  const { requests, env } = await mock(t, url => {
    if (url === '/api/report') return [200, { status: 'approved', tierReplace: true }];
    if (url === '/api/chat/sync') {
      chatCalls++;
      if (mode === 'old_server') return [404, { ok: false, error: 'not_found' }];
      if (mode === 'partial_fail' && chatCalls === 2) return [500, { ok: false }];
      return [200, { ok: true, status: 'approved', accepted: 1, chatSync: true }];
    }
    return [200, { status: 'approved' }];
  });

  const chatScanner = createFamilyChatScanner({ sources: opts.sources, stateFile });
  const reporter = createFamilyReporter({
    deviceFile: opts.deviceFile,
    env,
    log: () => {},
    config: { chatBatchMaxMessages: 1, chatMaxBatchesPerTick: 2 },
    quotaClient: { getUserEmail: async () => email },
    scanner: { scan: async () => [sample], sources: ['desktop'] },
    chatScanner
  });

  // 第一轮：第 1 批成功落盘，第 2 批 500 失败但不影响整体状态
  assert.equal((await reporter.tick()).status, 'approved');
  const sent1 = requests.filter(r => r.url === '/api/chat/sync').map(r => r.body.messages[0].content);
  assert.deepEqual(sent1, ['消息一', '消息二']);

  // 第二轮恢复正常：只续传未成功的 消息二、消息三（绝不重传消息一）
  mode = 'ok';
  assert.equal((await reporter.tick()).status, 'approved');
  const sent2 = requests.filter(r => r.url === '/api/chat/sync').slice(2).map(r => r.body.messages[0].content);
  assert.deepEqual(sent2, ['消息二', '消息三']);

  // 旧服务端 404 时静默降级不报错
  mode = 'old_server';
  const conv2 = randomUUID();
  chatDb(opts.sources[0].dir, conv2, [{ idx: 0, type: 14, ms: now, payload: u('待旧服务端跳过') }]);
  assert.equal((await reporter.tick()).status, 'approved');
});

test('只变更规则下发也落盘并通知宿主，缺字段保留原值',async t=>{
  const opts = temp(t);
  const changes = [];
  let policy = {collabSyncRules:true};
  const {env} = await mock(t,()=>[200,{status:'approved',collabEnabled:true,...policy}]);
  const reporter = createFamilyReporter({...opts,env,quotaClient:{getUserEmail:()=>email},scanner:{scan:()=>[]},
    onCollabPolicyChange:(enabled,state)=>changes.push([enabled,state])});
  await reporter.tick();
  policy = {collabSyncRules:false};
  await reporter.tick({force:true});
  policy = {};
  await reporter.tick({force:true});
  assert.equal(JSON.parse(fs.readFileSync(opts.deviceFile)).collabSyncRules,false);
  assert.deepEqual(changes,[
    [true,{collabEnabled:true,collabSyncRules:true}],
    [true,{collabEnabled:true,collabSyncRules:false}]
  ]);
});
