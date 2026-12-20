import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { duplexPair } from 'node:stream';
import { request } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashAdminPassword, loadConfig, rules, verifyAdminPassword } from '../family-server/src/config.mjs';
import { openDb, prune } from '../family-server/src/db.mjs';
import { createFamilyServer } from '../family-server/src/server.mjs';
import { computeWeightedTokens, resolvePoolKey, rangeStart } from '../family-server/src/analytics.mjs';

const password = randomBytes(24).toString('hex');
const hash = hashAdminPassword(password);
const admin = 'admin.invalid', report = 'report.invalid';
const env = {REPORT_HOST:report,ADMIN_HOST:admin,ADMIN_PASSWORD_HASH:hash,TRUST_PROXY_CF:'1'};
const secret = randomBytes(32).toString('hex');
const sha = x => createHash('sha256').update(x).digest('hex');
const email = 'alice@example.invalid';
const registration = {deviceId:'mac',deviceSecretHash:sha(secret),email,hostname:'Laptop',platform:'darwin',arch:'arm64',sources:['cli']};
const auth = {'X-Device-Id':'mac',Authorization:'Bearer '+secret};
const hour = 3600000;
const bucket = {source:'cli',hourBucket:new Date().toISOString().slice(0,13)+':00:00Z',model:'gemini-4',
  inTok:100,cacheRead:10,cacheWrite:4,outTok:8,thinkTok:3,calls:2,estCostUsd:1};
const approved = {ok:true,status:'approved',bindMode:'shared_device',syncIntervalSec:300};

async function fixture(t, overrides={}, options) {
  const dir = mkdtempSync(join(tmpdir(),'family-test-'));
  const path = join(dir,'test.db');
  const db = openDb(path);
  assert.equal(statSync(path).mode & 0o777,0o600);
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'wal');
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys,1);
  const server = createFamilyServer(loadConfig({...env,...overrides}),db,options);
  // 走 Node 的 HTTP 编解码与服务端连接处理，无须开放监听端口。
  function createConnection() {
    const [client, peer] = duplexPair();
    peer.remoteAddress = '127.0.0.1';
    server.emit('connection',peer);
    return client;
  }
  t.after(async()=>{
    await new Promise(resolve=>server.close(resolve));
    db.close();
    rmSync(dir,{recursive:true});
  });
  const call = (host,path,method='GET',body,headers={}) => new Promise((resolve,reject)=>{
    const req = request({createConnection,method,path,headers:{Connection:'close',Host:host,...headers}},res=>{
      let text = '';
      res.setEncoding('utf8');
      res.on('data',s=>text+=s);
      res.on('end',()=>resolve({code:res.statusCode,headers:res.headers,
        body:res.headers['content-type'].includes('json')?JSON.parse(text):text}));
    });
    req.on('error',reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  let cookie = '';
  const api = (path,method='GET',body,headers={})=>call(admin,'/api/admin/'+path,method,body,
    {Cookie:cookie,'X-Requested-With':'family-admin',...headers});
  async function login() {
    const res = await api('login','POST',{password});
    assert.equal(res.code,200);
    cookie = res.headers['set-cookie'][0].split(';')[0];
    return cookie;
  }
  const enroll = (changes={},headers={})=>call(report,'/api/enroll','POST',{...registration,...changes},headers);
  const send = (body,headers=auth,path='report')=>call(report,'/api/'+path,'POST',body,headers);
  const quota = (snapshots,headers=auth)=>send({email,snapshots},headers,'quota');
  async function member() {
    await login();
    const result = await api('members','POST',{displayName:'甲',email:email.toUpperCase()});
    assert.equal(result.code,200);
    return result.body.id;
  }
  async function approve(options={}) {
    const id = await member();
    assert.equal((await enroll()).code,202);
    const res = await api('pending/mac/approve','POST',options);
    assert.equal(res.code,200);
    return {id,body:res.body};
  }
  return {db,call,api,login,enroll,send,quota,member,approve};
}

test('配置、模型归组、加权、北京时间周一及密码校验',()=>{
  assert.throws(()=>loadConfig({...env,ADMIN_HOST:report.toUpperCase()}));
  assert.equal(verifyAdminPassword(password,hash),true);
  assert.equal(verifyAdminPassword('bad',hash),false);
  assert.equal(computeWeightedTokens(bucket),146);
  assert.equal(resolvePoolKey('gpt-5'),'claude');
  assert.equal(resolvePoolKey('argon'),'gemini');
  assert.equal(resolvePoolKey('unknown'),null);
  assert.equal(rangeStart('week',Date.parse('2026-01-07T00:00Z')),Date.parse('2026-01-04T16:00Z'));
});

test('白名单、待批幂等、队列容量、过期与 IP 限流',async t=>{
  const {db,member,enroll,api} = await fixture(t);
  const stranger = await enroll();
  assert.equal(stranger.code,403);
  assert.deepEqual(stranger.body,{ok:false,status:'denied'});
  assert.equal(db.prepare('SELECT total_changes() n').get().n,0);
  await member();
  assert.equal((await api('members')).body.members[0].email,email);
  const pending = await enroll();
  assert.equal(pending.code,202);
  assert.deepEqual(pending.body,{...approved,status:'pending',bindMode:'pending'});
  assert.equal((await enroll()).code,202);
  assert.equal((await enroll({deviceSecretHash:sha('other')})).code,403);
  for (let i=1;i<20;i++) assert.equal((await enroll({deviceId:'d'+i},{'cf-connecting-ip':'test-'+i})).code,202);
  assert.equal((await enroll({deviceId:'full'})).body.error,'queue_full');
  db.exec("UPDATE pending_devices SET expires_at_ms=1 WHERE device_id='mac'");
  assert.equal((await enroll({deviceId:'new'})).code,202);
  assert.equal((await api('devices')).body.pending.length,20);
  assert.equal((await api('pending/new/reject','POST')).code,200);
  const headers = {'cf-connecting-ip':'rate-test'};
  for (let i=0;i<20;i++) assert.equal((await enroll({deviceId:'d1'},headers)).code,202);
  assert.equal((await enroll({deviceId:'d1'},headers)).code,429);
});

test('登录限流、会话散列、CSRF、管理页及登出',async t=>{
  const {call,db,api,login} = await fixture(t);
  for (const path of ['session','overview','devices','members','config','unknown'])
    assert.equal((await api(path)).code,401);
  assert.equal((await call(admin,'/api/admin/login','POST',{password})).code,403);
  const headers = {'cf-connecting-ip':'failed'};
  for (let i=0;i<5;i++) assert.equal((await api('login','POST',{password:'wrong'},headers)).code,401);
  assert.equal((await api('login','POST',{password},headers)).code,429);
  const res = await call(admin,'/api/admin/login','POST',{password},{Origin:'https://'+admin});
  const cookie = res.headers['set-cookie'][0];
  for (const flag of ['HttpOnly','SameSite=Lax','Path=/','Secure']) assert.ok(cookie.includes(flag));
  assert.equal(db.prepare('SELECT token_hash FROM admin_sessions').get().token_hash,sha(cookie.slice(15,79)));
  const c = await login();
  assert.equal((await api('session')).code,200);
  assert.equal((await call(admin,'/api/admin/members','POST',{}, {Cookie:c})).code,403);
  assert.equal((await api('config','PATCH',{minDropPct:4},{Origin:'https://'+report})).code,403);
  assert.equal((await api('config','PATCH',{minDropPct:4,explainTolerance:2})).code,400);
  assert.equal((await api('config')).body.config.minDropPct,2);
  assert.equal((await api('config','PATCH',{minDropPct:3})).body.config.minDropPct,3);
  await api('members','POST',{email,displayName:'<script>alert(1)</script>'});
  const html = await call(admin,'/');
  assert.equal(html.headers['x-frame-options'],'DENY');
  assert.match(html.headers['content-security-policy'],/default-src 'self'/);
  assert.doesNotMatch(html.body,/alert\(1\)|innerHTML|example\.invalid/);
  const script = html.body.match(/<script nonce="([^"]+)">([\s\S]+)<\/script>/);
  for (const directive of ['script-src','style-src'])
    assert.ok(html.headers['content-security-policy'].includes(directive+" 'nonce-"+script[1]+"'"));
  assert.ok(html.body.includes('<style nonce="'+script[1]+'">'));
  assert.doesNotMatch(html.body,/\sstyle\s*=|insertAdjacentHTML|document\.write/);
  assert.doesNotThrow(()=>new Function(script[2]));
  assert.equal((await api('logout','POST')).code,200);
  assert.equal((await api('session')).code,401);
  await login();
  db.exec('UPDATE admin_sessions SET expires_at_ms=0');
  assert.equal((await api('session')).code,401);
});

test('审批、Host 隔离、设备认证、整批白名单与独立高水位',async t=>{
  const {call,db,api,send,approve,enroll} = await fixture(t);
  assert.deepEqual((await approve()).body,approved);
  assert.deepEqual((await enroll()).body,approved);
  assert.equal((await enroll({deviceSecretHash:sha('wrong')})).code,403);
  for (const path of ['/','/api/admin/overview','/api/admin/members','/api/admin/devices','/api/summary','/api/report']) {
    const r = await call(report,path,'GET',undefined,auth);
    assert.equal(r.code,404);
    assert.deepEqual(r.body,{ok:false,error:'not_found'});
  }
  assert.equal((await call('unknown.invalid','/api/health')).code,404);
  assert.equal((await call(report.toUpperCase()+':3088','/api/health')).code,200);
  assert.equal((await call(admin,'/api/report','POST',{},auth)).code,404);
  const valid = {email,buckets:[bucket]};
  assert.equal((await send(valid,{...auth,Authorization:'Bearer invalid'})).code,403);
  for (const address of [undefined,'other@example.invalid']) {
    const r = await send({...valid,email:address});
    assert.equal(r.code,403);
    assert.deepEqual(r.body,{...approved,ok:false,status:'account_mismatch'});
  }
  for (const key of ['prompt','reply','code','path','title','token','oauth','__proto__']) {
    assert.equal((await send({...valid,[key]:'x'})).code,400);
    assert.equal((await send({email,buckets:[bucket,{...bucket,[key]:'x'}]})).code,400);
  }
  for (const bad of [{source:'web'},{hourBucket:'2026-02-31T10:00:00Z'},{model:'gemini/path'},{inTok:-1},{calls:0.5},{outTok:'1'}])
    assert.equal((await send({email,buckets:[{...bucket,...bad}]})).code,400);
  assert.equal((await send({prompt:'x'.repeat(262144)})).code,413);
  assert.equal(db.prepare('SELECT count(*) n FROM usage_hourly').get().n,0);
  for (const row of [bucket,bucket,{...bucket,calls:1,inTok:1,estCostUsd:0},{...bucket,calls:3,estCostUsd:0}]) {
    const result = await send({email,buckets:[row]},{...auth,'cf-connecting-ip':'local','cf-ipcountry':'ZZ'});
    assert.equal(result.code,200);
    assert.deepEqual(result.body,approved);
  }
  const rows = db.prepare('SELECT * FROM usage_hourly').all();
  assert.equal(rows.length,1);
  assert.deepEqual([rows[0].in_tok,rows[0].calls,rows[0].weighted_tok,rows[0].est_cost_usd],[100,3,146,1]);
  const device = (await api('devices')).body.devices[0];
  assert.equal(device.lastIp,'local');
  assert.equal(device.ipCountry,'ZZ');
  for (const route of ['devices','members','overview']) {
    const data = JSON.stringify((await api(route)).body);
    assert.ok(!data.includes(sha(secret)));
    assert.doesNotMatch(data,/secret|token_hash/i);
  }
});

test('主账号授权、跨周期标尺、两种掉额、占比与撤销',async t=>{
  const {api,quota,approve,send,db,enroll} = await fixture(t);
  const {id} = await approve();
  const now = Date.now(), start = now-3*hour;
  const snapshot = {poolKey:'gemini',remainingPct:99,resetAtMs:start+168*hour,observedAtMs:now-60000};
  assert.equal((await quota([snapshot])).code,403);
  await api('members/'+id,'PATCH',{isPrimary:true});
  assert.equal((await enroll()).body.bindMode,'quota_primary');
  for (const invalid of [{token:'x'},{poolKey:'bad'},{remainingPct:101},{observedAtMs:now+700000},{observedAtMs:now-169*hour}])
    assert.equal((await quota([{...snapshot,...invalid}])).code,400);
  assert.equal((await send({email,snapshots:[snapshot],title:'x'},auth,'quota')).code,400);
  assert.equal(db.prepare('SELECT count(*) n FROM quota_snapshots').get().n,0);
  const old = {...bucket,hourBucket:new Date(start-2*hour).toISOString().slice(0,13)+':00:00Z',estCostUsd:50};
  assert.equal((await send({email,buckets:[old]})).code,200);
  assert.equal((await quota([{...snapshot,resetAtMs:start,observedAtMs:start-1,remainingPct:50},snapshot])).code,200);
  const card = async()=> (await api('overview')).body.pools.gemini;
  assert.equal((await card()).isEstimated,true);
  assert.equal((await card()).priorCostPer1Pct,1);
  const next = {...snapshot,resetAtMs:snapshot.resetAtMs+600000,remainingPct:97,observedAtMs:now-30000};
  await quota([next,next]);
  assert.equal((await card()).dropEvents.length,1);
  assert.equal((await card()).dropEvents[0].reason,'no_usage_reported');
  await send({email,buckets:[bucket]});
  await quota([{...snapshot,remainingPct:92,observedAtMs:now}]);
  const current = await card();
  assert.equal(current.isEstimated,false);
  assert.equal(current.dropEvents[0].reason,'under_reported_drop');
  assert.equal(current.unattributedPct,6);
  assert.equal(current.attributablePct,2);
  assert.equal((await api('overview?range=30d')).body.members[0].poolBreakdown.gemini.estimatedPoolPct,2);
  await api('members/'+id,'PATCH',{isPrimary:false});
  await api('devices/mac','PATCH',{isFamilyDedicated:true,canReportQuota:true});
  assert.equal((await enroll()).body.bindMode,'family_dedicated_primary');
  assert.equal((await send({snapshots:[snapshot]},auth,'quota')).code,200);
  assert.equal((await api('devices/mac/revoke','POST')).code,200);
  assert.equal((await enroll()).body.status,'revoked');
  assert.equal((await send({email,buckets:[bucket]})).code,403);
  assert.equal((await quota([snapshot])).code,403);
});

test('零活动、专用设备免邮箱、多成员分摊及设备限流',async t=>{
  const {api,approve,send,enroll} = await fixture(t);
  await approve();
  const empty = (await api('overview')).body;
  assert.equal(empty.members[0].poolBreakdown.gemini.sharePct,0);
  assert.equal(empty.pools.claude.remainingPct,null);
  const second = await api('members','POST',{email:'b@example.invalid',displayName:'乙'});
  await enroll({deviceId:'win'});
  const r = await api('pending/win/approve','POST',{memberId:second.body.id,displayLabel:'工作站',isFamilyDedicated:true});
  assert.equal(r.body.bindMode,'family_dedicated');
  const headers = {...auth,'X-Device-Id':'win'};
  assert.equal((await send({buckets:[{...bucket,estCostUsd:3}]},headers)).code,200);
  await send({email,buckets:[bucket]});
  for (const range of ['today','week','30d']) {
    const {members} = (await api('overview?range='+range)).body;
    assert.deepEqual(members.map(m=>m.poolBreakdown.gemini.sharePct),[75,25]);
    assert.equal(members[0].devices[0].bySource.cli.calls,2);
    assert.equal(members[0].devices[0].label,'工作站');
  }
  for (let i=1;i<60;i++) assert.equal((await send({buckets:[bucket]},headers)).code,200);
  assert.equal((await send({buckets:[bucket]},headers)).code,429);
  const other = await api('members','POST',{email:'c@example.invalid',displayName:'丙'});
  assert.equal((await api('members/'+other.body.id,'DELETE')).code,200);
  assert.equal((await api('members/'+second.body.id,'DELETE')).code,409);
});

test('代理默认不可信、本地 Cookie 例外、历史清理与阈值持久化',async t=>{
  const {db,api,send,approve,quota} = await fixture(t,{TRUST_PROXY_CF:'0',ALLOW_INSECURE_COOKIE:'1'});
  const login = await api('login','POST',{password},{Origin:'http://'+admin});
  assert.doesNotMatch(login.headers['set-cookie'][0],/; Secure/);
  await approve({canReportQuota:true});
  await api('config','PATCH',{minDropPct:5});
  const now = Date.now();
  const s = {poolKey:'claude',remainingPct:100,resetAtMs:now+hour,observedAtMs:now-10000};
  assert.equal((await quota([s,{...s,remainingPct:97,observedAtMs:now-5000}])).code,200);
  assert.equal(db.prepare('SELECT count(*) n FROM drop_events').get().n,0);
  await quota([{...s,remainingPct:92,observedAtMs:now}]);
  assert.equal(db.prepare('SELECT count(*) n FROM drop_events').get().n,1);
  await send({email,buckets:[bucket]},{...auth,'cf-connecting-ip':'spoofed'});
  assert.equal((await api('devices')).body.devices[0].lastIp,'127.0.0.1');
  prune(db,now+183*24*hour);
  for (const table of ['admin_sessions','usage_hourly','drop_events','quota_snapshots'])
    assert.equal(db.prepare('SELECT count(*) n FROM '+table).get().n,0);
  assert.equal(db.prepare('SELECT count(*) n FROM devices').get().n,1);
  assert.equal(db.prepare('SELECT value_json FROM app_settings').get().value_json,'5');
});

test('仅信任已启用 CF 代理的两字母国家码，统一转大写',async t=>{
  for (const trust of ['0','1']) {
    const {member,enroll,db} = await fixture(t,{TRUST_PROXY_CF:trust});
    await member();
    const cases = trust === '0' ? [['US',null]] : [['USA',null],['A1',null],['cN','CN'],['US','US']];
    for (const [value,expected] of cases) {
      const res = await enroll({deviceId:value},{'cf-ipcountry':value});
      assert.equal(res.code,202);
      assert.equal(db.prepare('SELECT ip_country FROM pending_devices WHERE device_id=?').get(value).ip_country,expected);
    }
  }
});

test('限流键满时拒绝新键，保留已锁定的登录 IP',async t=>{
  const {api,enroll} = await fixture(t,{}, {maxLimitKeys:2});
  const login = (ip,password)=>api('login','POST',{password},{'cf-connecting-ip':ip});
  for (let i=0;i<rules.单IP登录失败次数;i++) assert.equal((await login('192.0.2.1','wrong')).code,401);
  assert.equal((await login('192.0.2.2','wrong')).code,401);
  const res = await enroll();
  assert.equal(res.code,429);
  assert.equal(res.body.error,'rate_limited');
  assert.equal((await login('192.0.2.2',password)).code,200);
  assert.equal((await login('192.0.2.1',password)).code,429);
});

test('限流键满时先回收过期键',async t=>{
  const {api} = await fixture(t,{}, {maxLimitKeys:1});
  const now = Date.now();
  const clock = t.mock.method(Date,'now',()=>now);
  assert.equal((await api('login','POST',{password:'wrong'})).code,401);
  clock.mock.mockImplementation(()=>now+rules.限流窗口分钟*60000);
  assert.equal((await api('login','POST',{password},{'cf-connecting-ip':'192.0.2.3'})).code,200);
});

test('密码脚本读取一行后输出有效 scrypt 哈希并退出，无需等待 EOF',async()=>{
  const script = fileURLToPath(new URL('../family-server/src/set-password.mjs',import.meta.url));
  const result = await new Promise((resolve,reject)=>{
    const child = execFile(process.execPath,[script],{timeout:5000},(err,stdout)=>err ? reject(err) : resolve(stdout));
    child.stdin.write(password+'\n');
  });
  assert.ok(verifyAdminPassword(password,result.trim()));
});

test('双周期额度、满额待计时、可选字段和严格校验',async t=>{
  const {approve,quota,api,db} = await fixture(t);
  await approve({canReportQuota:true});
  const now = Date.now();
  const idle = {poolKey:'gemini',remainingPct:100,resetAtMs:null,observedAtMs:now-1000};
  for (const bad of [{remainingPct:99},{resetAtMs:0},{remaining5hPct:-1},{remaining5hPct:101},
    {remaining5hPct:'1'},{reset5hAtMs:0},{reset5hAtMs:1.5},{prompt:'x'}])
    assert.equal((await quota([{...idle,...bad}])).code,400);
  const active = {...idle,poolKey:'claude',remainingPct:70,resetAtMs:now+hour,remaining5hPct:53.5,reset5hAtMs:now+1000};
  assert.equal((await quota([idle,active])).code,200);
  assert.equal(db.prepare("SELECT reset_at_ms FROM quota_snapshots WHERE pool_key='gemini'").get().reset_at_ms,0);
  const {gemini,claude} = (await api('overview')).body.pools;
  assert.deepEqual([gemini.resetAtMs,gemini.idleFull,gemini.remaining5hPct,gemini.reset5hAtMs],[null,true,null,null]);
  assert.deepEqual([claude.resetAtMs,claude.remaining5hPct,claude.reset5hAtMs,claude.idleFull],[active.resetAtMs,53.5,active.reset5hAtMs,false]);
  await quota([{...active,poolKey:'gemini',observedAtMs:now,remaining5hPct:null,reset5hAtMs:null}]);
  assert.equal((await api('overview')).body.summary.totalDropEvents,0);
});

test('按来源筛选概览、相邻日、北京时间节律、模型定价及缓存统计',async t=>{
  const {approve,api,send} = await fixture(t);
  await approve();
  const cli = {...bucket,model:'gemini-4-neon',cacheRead:1000000,estCostUsd:3};
  const desktop = {...bucket,source:'desktop',model:'claude-sonnet-4.6'};
  const yesterday = {...cli,hourBucket:new Date(Date.parse(cli.hourBucket)-24*hour).toISOString().replace('.000Z','Z')};
  assert.equal((await send({email,buckets:[cli,desktop,yesterday]})).code,200);
  const get = async query=>(await api('overview?'+query)).body;
  const {summary:s,rhythm24h,dailySeries,modelBreakdown,members} = await get('range=today');
  assert.equal(s.totalTokens,1000234);
  assert.equal(s.prevPeriodTokens,1000112);
  assert.equal(s.deltaTokensPct,122/1000112*100);
  assert.equal(s.cacheHitPct,1000010/1000218*100);
  assert.ok(Math.abs(s.cacheSavedUsd-2.850027)<1e-10);
  assert.equal(s.sourceMix.desktop.tokens,122);
  assert.equal(s.sourceMix.cli.calls,2);
  assert.equal(s.onlineDevices,1);
  assert.equal(rhythm24h.length,24);
  assert.equal(rhythm24h.at(-1).hourUtc,bucket.hourBucket);
  assert.equal(rhythm24h.at(-1).label,new Date(Date.parse(bucket.hourBucket)+8*hour).toISOString().slice(11,16));
  assert.deepEqual(rhythm24h.at(-1).byMember,[{memberId:members[0].memberId,tokens:s.totalTokens,costUsd:4,sharePct:100}]);
  assert.equal(dailySeries.length,7);
  assert.equal(dailySeries.at(-2).totalTokens,1000112);
  assert.equal(dailySeries.at(-1).totalCostUsd,4);
  assert.equal((await get('range=30d')).dailySeries.length,30);
  assert.deepEqual(modelBreakdown.map(m=>[m.model,m.sharePct,m.pricingLabel]),
    [[cli.model,75,'$3/$15/$0.15'],[desktop.model,25,'$3/$15/$0.3']]);
  assert.equal(members[0].topModel,cli.model);
  const filtered = await get('source=desktop');
  assert.equal(filtered.summary.totalTokens,122);
  assert.equal(filtered.summary.deltaTokensPct,null);
  assert.equal(filtered.members[0].devices[0].calls,2);
  assert.equal(filtered.rhythm24h.at(-1).totalTokens,122);
  assert.equal(filtered.dailySeries.at(-2).totalTokens,0);
  assert.equal((await get('source=cli')).summary.totalTokens,1000112);
  assert.equal((await api('overview?source=other')).code,400);
});

test('导出需要管理员会话并隔离 Host，转义 CSV 公式、引号和换行',async t=>{
  const {api,call,approve,send} = await fixture(t);
  const route = 'export.csv?range=week&source=cli';
  assert.equal((await api(route)).code,401);
  assert.equal((await call(report,'/api/admin/'+route)).code,404);
  const {id} = await approve({displayLabel:'@x,"y"\nnext'});
  await api('members/'+id,'PATCH',{displayName:'=SUM(1,2)'});
  await send({email,buckets:[bucket,{...bucket,source:'desktop',calls:99}]});
  const csv = await api(route);
  assert.equal(csv.code,200);
  assert.match(csv.headers['content-type'],/^text\/csv/);
  assert.ok(csv.body.startsWith('\uFEFF'));
  assert.ok(csv.body.includes('"\'=SUM(1,2)"'));
  assert.ok(csv.body.includes('"\'@x,""y""\nnext"'));
  assert.equal(csv.body.match(/"122"/g).length,2);
  assert.doesNotMatch(csv.body,/"101"|alice@/);
  assert.equal((await api('export.csv?range=bad')).code,400);
});

test('成员软限额、新增与清空、主号和 IP 脱敏',async t=>{
  const {api,approve,send,quota} = await fixture(t);
  const {id} = await approve();
  const second = await api('members','POST',{displayName:'乙',email:'b@example.invalid',quotaLimitPct:25});
  assert.equal(second.code,200);
  assert.equal((await api('members')).body.members.find(m=>m.id===second.body.id).quotaLimitPct,25);
  for (const quotaLimitPct of [0,101,'25',false])
    assert.equal((await api('members/'+id,'PATCH',{quotaLimitPct})).code,400);
  await api('members/'+id,'PATCH',{quotaLimitPct:10,isPrimary:true});
  await send({email,buckets:[bucket]});
  const now = Date.now();
  await quota([{poolKey:'gemini',remainingPct:72,resetAtMs:now+hour,observedAtMs:now}],{...auth,'cf-connecting-ip':'104.233.10.2'});
  const {summary,members} = (await api('overview')).body;
  assert.equal(summary.primaryEmailMasked,'al***@example.invalid');
  assert.equal(members[0].devices[0].maskedIp,'104.233.*.*');
  assert.equal(members[0].devices[0].lastIp,undefined);
  assert.equal(summary.overLimitCount,1);
  assert.equal(members[0].overLimitRatio,2.8);
  await api('members/'+id,'PATCH',{quotaLimitPct:null});
  assert.equal((await api('overview')).body.summary.overLimitCount,0);
});

test('旧库重复打开保留数据及 NOT NULL 约束，兼容待计时写入',async t=>{
  const {DatabaseSync} = await import('node:sqlite');
  const {recordSnapshot} = await import('../family-server/src/ledger.mjs');
  const dir = mkdtempSync(join(tmpdir(),'family-legacy-'));
  const path = join(dir,'legacy.db');
  t.after(()=>rmSync(dir,{recursive:true}));
  const legacy = new DatabaseSync(path);
  legacy.exec(`CREATE TABLE members(id INTEGER PRIMARY KEY,display_name TEXT,email TEXT,is_primary INTEGER,notes TEXT,created_at_ms INTEGER,updated_at_ms INTEGER);
    INSERT INTO members VALUES(5,'甲','a@example.invalid',1,'保留',1,2);
    CREATE TABLE quota_snapshots(id INTEGER PRIMARY KEY,pool_key TEXT,cycle_key TEXT,cycle_start_ms INTEGER,
      reset_at_ms INTEGER NOT NULL,remaining_pct REAL,used_pct REAL,reported_cost_usd REAL,reported_weighted_tok INTEGER,
      reported_calls INTEGER,observed_at_ms INTEGER,device_id TEXT);
    INSERT INTO quota_snapshots VALUES(7,'claude','old',1,500,50,50,12,3,2,100,'d');`);
  legacy.close();
  openDb(path).close();
  const db = openDb(path);
  t.after(()=>db.close());
  const member = db.prepare('SELECT * FROM members WHERE id=5').get();
  assert.equal(member.notes,'保留');
  assert.equal(member.quota_limit_pct,null);
  assert.equal(db.prepare('SELECT reported_cost_usd FROM quota_snapshots WHERE id=7').get().reported_cost_usd,12);
  assert.equal(db.prepare('PRAGMA table_info(quota_snapshots)').all().find(c=>c.name==='reset_at_ms').notnull,1);
  const now = Date.now();
  recordSnapshot(db,{poolKey:'gemini',remainingPct:100,resetAtMs:null,observedAtMs:now,remaining5hPct:84},'d',now,{});
  const row = db.prepare("SELECT * FROM quota_snapshots WHERE pool_key='gemini'").get();
  assert.deepEqual([row.reset_at_ms,row.remaining_5h_pct,row.reset_5h_at_ms],[0,84,null]);
});

test('人民币汇率换算、月订阅费分摊、配置校验与 CSV 新增两列',async t=>{
  const {api,approve,send,enroll} = await fixture(t);
  await approve();
  const second = await api('members','POST',{email:'b@example.invalid',displayName:'乙'});
  await enroll({deviceId:'win'});
  await api('pending/win/approve','POST',{memberId:second.body.id,displayLabel:'工作站',isFamilyDedicated:true});
  const cli = {...bucket,model:'gemini-4-neon',cacheRead:1000000,estCostUsd:3};
  const winBucket = {...bucket,estCostUsd:1};
  await send({email,buckets:[cli]});
  await send({buckets:[winBucket]},{...auth,'X-Device-Id':'win'});

  // 默认汇率 7.2、未设月费
  const initial = (await api('overview?range=today')).body;
  assert.equal(initial.summary.usdCnyRate,7.2);
  assert.equal(initial.summary.monthlyPlanCostCny,0);
  assert.equal(initial.summary.periodPlanCostCny,null);
  assert.equal(initial.summary.valueMultiple,null);
  assert.ok(Math.abs(initial.summary.costCny - 4 * 7.2) < 1e-9);
  assert.ok(Math.abs(initial.summary.cacheSavedCny - initial.summary.cacheSavedUsd * 7.2) < 1e-9);
  assert.equal(initial.members[0].planCostCny,null);
  assert.equal(initial.members[0].devices[0].planCostCny,null);

  // 非法汇率校验
  for (const badRate of [0,-1,1001]) {
    assert.equal((await api('config','PATCH',{usdCnyRate:badRate})).code,400);
  }
  assert.equal((await api('config','PATCH',{monthlyPlanCostCny:-10})).code,400);

  // 修改汇率与月订阅费
  const patched = await api('config','PATCH',{usdCnyRate:7.5,monthlyPlanCostCny:1800});
  assert.equal(patched.code,200);
  assert.equal(patched.body.config.usdCnyRate,7.5);
  assert.equal(patched.body.config.monthlyPlanCostCny,1800);

  const expectedPeriod = {today:60,week:420,'30d':1800};
  for (const [range,periodPlan] of Object.entries(expectedPeriod)) {
    const data = (await api('overview?range='+range)).body;
    assert.equal(data.summary.usdCnyRate,7.5);
    assert.equal(data.summary.monthlyPlanCostCny,1800);
    assert.ok(Math.abs(data.summary.periodPlanCostCny - periodPlan) < 1e-9);
    assert.ok(Math.abs(data.summary.costCny - 4 * 7.5) < 1e-9);
    assert.ok(Math.abs(data.summary.valueMultiple - (30 / periodPlan)) < 1e-9);
    assert.ok(Math.abs(data.members[0].planCostCny - periodPlan * 0.75) < 1e-9);
    assert.ok(Math.abs(data.members[1].planCostCny - periodPlan * 0.25) < 1e-9);
    assert.ok(Math.abs(data.members[0].devices[0].planCostCny - periodPlan * 0.75) < 1e-9);
    assert.ok(Math.abs(data.members[1].devices[0].planCostCny - periodPlan * 0.25) < 1e-9);
    assert.ok(Math.abs(data.modelBreakdown[0].costCny - data.modelBreakdown[0].costUsd * 7.5) < 1e-9);
  }

  // CSV 导出新增两列
  const csv = (await api('export.csv?range=30d&source=all')).body;
  const lines = csv.replace(/^\uFEFF/,'').trim().split('\r\n');
  assert.ok(lines[0].endsWith(',"参考美元","参考人民币","分摊订阅费(人民币)"'));
  assert.ok(lines.some(line => line.includes('"22.5000","1350"')));
  assert.ok(lines.some(line => line.includes('"7.5000","450"')));
});

test('服务端对历史 0 美元上报自动补算费用并归池（含 helium / gpt-6.3-astra）',async t=>{
  const {db,api,approve,send,quota} = await fixture(t);
  await approve({canReportQuota:true});
  const baseBucket = {source:'cli',hourBucket:new Date().toISOString().slice(0,13)+':00:00Z',
    inTok:1_000_000,cacheRead:1_000_000,cacheWrite:0,outTok:1_000_000,thinkTok:0,calls:1,estCostUsd:0};
  const h1 = {...baseBucket,model:'gemini-4-helium'};
  const h2 = {...baseBucket,model:'gemini-helium-tiered-xhigh'};
  const g1 = {...baseBucket,model:'gpt-6.3-astra'};
  assert.equal(resolvePoolKey('gemini-4-helium'),'gemini');
  assert.equal(resolvePoolKey('gemini-helium-tiered-xhigh'),'gemini');
  assert.equal(resolvePoolKey('gpt-6.3-astra'),'claude');
  assert.equal((await send({email,buckets:[h1,h2,g1]})).code,200);

  // 旧客户端上报时直接以补算后的真实金额入库
  const storedH1 = db.prepare("SELECT est_cost_usd FROM usage_hourly WHERE model='gemini-4-helium'").get();
  const storedG1 = db.prepare("SELECT est_cost_usd FROM usage_hourly WHERE model='gpt-6.3-astra'").get();
  assert.ok(Math.abs(storedH1.est_cost_usd - 9.075) < 1e-9);
  assert.ok(Math.abs(storedG1.est_cost_usd - 24.2) < 1e-9);

  const data = (await api('overview?range=today')).body;
  // helium: 1.5 + 0.075 + 7.5 = 9.075 each (x2 = 18.15)
  // gpt-6.3-astra: 4 + 0.2 + 20 = 24.2
  // total = 42.35
  assert.ok(Math.abs(data.summary.costUsd - 42.35) < 1e-9);
  assert.ok(Math.abs(data.summary.costCny - 42.35 * 7.2) < 1e-9);
  assert.ok(Math.abs(data.members[0].poolBreakdown.gemini.costUsd - 18.15) < 1e-9);
  assert.ok(Math.abs(data.members[0].poolBreakdown.claude.costUsd - 24.2) < 1e-9);
  assert.ok(Math.abs(data.rhythm24h.at(-1).totalCostUsd - 42.35) < 1e-9);
  assert.ok(Math.abs(data.dailySeries.at(-1).totalCostUsd - 42.35) < 1e-9);

  // 模拟历史已落库 est_cost_usd = 0 的记录，触发额度快照时不误报 no_usage_reported
  db.prepare("UPDATE usage_hourly SET est_cost_usd=0 WHERE model='gemini-4-helium' OR model='gemini-helium-tiered-xhigh'").run();
  const now = Date.now();
  const bucketStart = Date.parse(bucket.hourBucket);
  const s1 = {poolKey:'gemini',remainingPct:99,resetAtMs:now+165*hour,observedAtMs:bucketStart-60000};
  const s2 = {poolKey:'gemini',remainingPct:95,resetAtMs:now+165*hour,observedAtMs:now};
  assert.equal((await quota([s1,s2])).code,200);
  const snap = db.prepare("SELECT reported_cost_usd FROM quota_snapshots WHERE pool_key='gemini' ORDER BY observed_at_ms DESC LIMIT 1").get();
  assert.ok(Math.abs(snap.reported_cost_usd - 18.15) < 1e-9);
  const drops = (await api('overview?range=today')).body.pools.gemini.dropEvents;
  assert.equal(drops.filter(e => e.reason === 'no_usage_reported').length,0);
});
