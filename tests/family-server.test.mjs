import test from 'node:test';
import assert from 'node:assert/strict';
import { duplexPair } from 'node:stream';
import { request } from 'node:http';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, rules } from '../family-server/src/config.mjs';
import { openDb, prune } from '../family-server/src/db.mjs';
import { createFamilyServer } from '../family-server/src/server.mjs';
import { overview } from '../family-server/src/ledger.mjs';
import { parseModelEffort, effectiveRowCostUsd, computeWeightedTokens, resolvePoolKey, rangeStart, windowBounds } from '../family-server/src/analytics.mjs';

import { createCfAccessVerifier } from '../family-server/src/cf-access.mjs';

const admin = 'admin.invalid', report = 'report.invalid';
const iss = 'https://test-team.cloudflareaccess.com', aud = 'test-aud_123456789';
const env = {REPORT_HOST:report,ADMIN_HOST:admin,CF_ACCESS_TEAM_DOMAIN:iss,CF_ACCESS_AUD:aud,TRUST_PROXY_CF:'1'};
const adminAddress = 'admin@example.invalid';
const seconds = Math.floor(Date.now()/1000);
function pair(kid) {
  const {privateKey,publicKey} = generateKeyPairSync('rsa',{modulusLength:2048});
  return {privateKey,jwk:{...publicKey.export({format:'jwk'}),kid}};
}
const first = pair('one'), second = pair('two');
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
function jwt(claims={},header={},key=first) {
  const input = encode({alg:'RS256',kid:key.jwk.kid,...header})+'.'+
    encode({iss,aud,exp:seconds+7200,email:adminAddress,...claims});
  return input+'.'+sign('RSA-SHA256',Buffer.from(input),key.privateKey).toString('base64url');
}
const assertion = token => ({'cf-access-jwt-assertion':token});
const ticket = assertion(jwt());
const fetchCerts = async()=>Response.json({keys:[first.jwk]});
const secret = randomBytes(32).toString('hex');
const sha = x => createHash('sha256').update(x).digest('hex');
const email = 'alice@example.invalid';
const registration = {deviceId:'mac',deviceSecretHash:sha(secret),email,hostname:'Laptop',platform:'darwin',arch:'arm64',sources:['cli']};
const auth = {'X-Device-Id':'mac',Authorization:'Bearer '+secret};
const hour = 3600000;
const bucket = {source:'cli',hourBucket:new Date().toISOString().slice(0,13)+':00:00Z',model:'gemini-4',
  inTok:100,cacheRead:10,cacheWrite:4,outTok:8,thinkTok:3,calls:2,estCostUsd:1};
const approved = {ok:true,status:'approved',bindMode:'shared_device',syncIntervalSec:300,collabEnabled:false,collabSyncRules:false};

async function fixture(t, overrides={}, options) {
  const dir = mkdtempSync(join(tmpdir(),'family-test-'));
  const path = join(dir,'test.db');
  const db = openDb(path);
  assert.equal(statSync(path).mode & 0o777,0o600);
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode,'wal');
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys,1);
  const server = createFamilyServer(loadConfig({...env,...overrides}),db,{cfAccess:{fetchCerts},...options});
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
  const api = (path,method='GET',body,headers={})=>call(admin,'/api/admin/'+path,method,body,
    {...ticket,'X-Requested-With':'family-admin',...headers});
  const enroll = (changes={},headers={})=>call(report,'/api/enroll','POST',{...registration,...changes},headers);
  const send = (body,headers=auth,path='report')=>call(report,'/api/'+path,'POST',body,headers);
  const quota = (snapshots,headers=auth)=>send({email,snapshots},headers,'quota');
  async function member() {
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
  return {db,call,api,enroll,send,quota,member,approve};
}

test('公司协同按设备审批，编辑保留未传字段，登记、用量与额度同步策略',async t=>{
  const {api,approve,enroll,send,quota} = await fixture(t);
  const {body} = await approve({collabEnabled:true,canReportQuota:true});
  assert.equal(body.collabEnabled,true);
  assert.equal(body.collabSyncRules,true);
  const policy = async () => (await api('devices')).body.devices[0].collabEnabled;
  assert.equal(await policy(),true);
  assert.equal((await api('devices/mac','PATCH',{collabEnabled:1})).code,400);
  assert.equal((await api('devices/mac','PATCH',{displayLabel:'办公机'})).code,200);
  assert.equal((await api('devices')).body.devices[0].collabSyncRules,true);
  assert.equal((await enroll()).body.collabEnabled,true);
  assert.equal((await send({email,buckets:[]})).body.collabEnabled,true);
  const now = Date.now();
  const snapshot = {poolKey:'gemini',remainingPct:99,resetAtMs:now+168*hour,observedAtMs:now};
  assert.equal((await quota([snapshot])).body.collabEnabled,true);
  for (const response of [await enroll(),await send({email,buckets:[]}),await quota([snapshot]),
    await send({email},auth,'organizer/sync'),await send({email,conversations:[],messages:[]},auth,'chat/sync')]) {
    assert.equal(response.body.collabSyncRules,true,JSON.stringify(response.body));
  }
  for (const collabEnabled of [false,true]) {
    assert.equal((await api('devices/mac','PATCH',{collabEnabled})).code,200);
    assert.equal(await policy(),collabEnabled);
    assert.equal((await api('devices')).body.devices[0].collabSyncRules,true);
    assert.equal((await enroll()).body.collabSyncRules,collabEnabled);
    assert.equal((await send({email,buckets:[]})).body.collabEnabled,collabEnabled);
  }
  assert.equal((await send({email:'other@example.invalid',buckets:[]})).body.collabEnabled,false);
});

test('Access 配置规范化、邮箱去重与 SSRF 拦截',()=>{
  assert.throws(()=>loadConfig({...env,ADMIN_HOST:report.toUpperCase()}));
  const load = changes => loadConfig({...env,...changes});
  for (const domain of [iss.toUpperCase()+'/',iss.slice(8),iss.slice(8)+'/']) {
    const config = load({CF_ACCESS_TEAM_DOMAIN:domain,CF_ACCESS_AUD:' '+aud+' ',
      CF_ACCESS_ALLOWED_EMAILS:' ADMIN@EXAMPLE.INVALID, '+adminAddress+',owner+ops@example.invalid '});
    assert.equal(config.cfAccessTeamDomain,iss);
    assert.equal(config.cfAccessAud,aud);
    assert.deepEqual(config.cfAccessAllowedEmails,[adminAddress,'owner+ops@example.invalid']);
  }
  for (const domain of [undefined,'','http://test-team.cloudflareaccess.com','127.0.0.1',iss+':443',iss+'/x',
    iss+'@localhost',iss+'.invalid',iss+'?x',iss+'#x','a.b.cloudflareaccess.com','-x.cloudflareaccess.com',
    'x-.cloudflareaccess.com','a'.repeat(64)+'.cloudflareaccess.com'])
    assert.throws(()=>load({CF_ACCESS_TEAM_DOMAIN:domain}),/CF_ACCESS_TEAM_DOMAIN/);
  for (const value of [undefined,' ','short',aud+'@','a'.repeat(129)])
    assert.throws(()=>load({CF_ACCESS_AUD:value}),/CF_ACCESS_AUD/);
  for (const value of [undefined,'  ']) assert.deepEqual(load({CF_ACCESS_ALLOWED_EMAILS:value}).cfAccessAllowedEmails,[]);
  for (const value of ['bad','a@b','a@b..invalid',adminAddress+',','a b@example.invalid',adminAddress+',bad'])
    assert.throws(()=>load({CF_ACCESS_ALLOWED_EMAILS:value}),/CF_ACCESS_ALLOWED_EMAILS/);
});

test('模型归组、加权、北京时间周一',()=>{
  assert.equal(computeWeightedTokens(bucket),146);
  assert.equal(resolvePoolKey('gpt-5'),'claude');
  assert.equal(resolvePoolKey('argon'),'gemini');
  assert.equal(resolvePoolKey('unknown'),null);
  assert.equal(rangeStart('week',Date.parse('2026-01-07T00:00Z')),Date.parse('2026-01-04T16:00Z'));
});

test('七档统计范围的北京时间起点、上一期与趋势窗口',()=>{
  const now = Date.parse('2026-01-07T12:34:00Z');
  const day = 24*hour;
  const today = Date.parse('2026-01-06T16:00:00Z');
  const firstHour = Date.parse('2026-01-06T13:00:00Z');
  const cases = [
    ['today',today,today-day,7],
    ['week',today-2*day,today-9*day,7],
    ['month',Date.parse('2025-12-31T16:00:00Z'),Date.parse('2025-11-30T16:00:00Z'),30],
    ['24h',firstHour,firstHour-24*hour,7],
    ['7d',today-6*day,today-13*day,7],
    ['30d',today-29*day,today-59*day,30],
    ['90d',today-89*day,today-179*day,90]
  ];
  for (const [range,start,previous,days] of cases) {
    assert.equal(rangeStart(range,now),start,range);
    assert.deepEqual(windowBounds(range,now),{start,previous,days,firstDay:today-(days-1)*day,firstHour},range);
  }
  for (const [date,previous] of [['2024-03-01T00:00:00+08:00','2024-02-01T00:00:00+08:00'],
    ['2025-03-31T23:59:59+08:00','2025-02-01T00:00:00+08:00']]) {
    assert.equal(windowBounds('month',Date.parse(date)).previous,Date.parse(previous));
  }
});

test('白名单、待批幂等、队列容量、过期与 IP 限流',async t=>{
  const {db,member,enroll,api} = await fixture(t);
  const stranger = await enroll();
  assert.equal(stranger.code,403);
  assert.deepEqual(stranger.body,{ok:false,status:'denied',collabEnabled:false,collabSyncRules:false});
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

test('管理全路径先验签，拒绝裸邮箱、旧 Cookie 和冲突凭据',async t=>{
  const {call,db} = await fixture(t);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='admin_sessions'").get(),undefined);
  assert.equal((await call(admin,'/api/health')).code,200);
  for (const path of ['/','/unknown',...['session','overview','devices','members','config','export.csv','unknown'].map(x=>'/api/admin/'+x)]) {
    const res = await call(admin,path);
    assert.equal(res.code,401);
    if (path==='/') assert.equal(res.body,'unauthorized');
    else assert.deepEqual(res.body,{ok:false,error:'unauthorized'});
  }
  const token = jwt({email:' ADMIN@example.invalid ',aud:['other',aud],type:'app'});
  const cookie = {Cookie:'x=1; CF_Authorization='+token+'; y=2'};
  for (const headers of [cookie,assertion(token),assertion([token,token]),{...assertion(token),Cookie:'CF_Authorization=invalid'}]) {
    const res = await call(admin,'/api/admin/session','GET',undefined,headers);
    assert.deepEqual(res.body,{ok:true,authenticated:true,email:adminAddress});
    assert.equal(res.headers['set-cookie'],undefined);
  }
  for (const headers of [{'cf-access-authenticated-user-email':adminAddress},{Cookie:'family_session='+'a'.repeat(64)},
    {...cookie,...assertion('bad')},assertion([token,jwt()])])
    assert.equal((await call(admin,'/','GET',undefined,headers)).code,401);
});

test('CSRF、管理页 CSP 与 Access 退出',async t=>{
  const {call,api} = await fixture(t);
  for (const path of ['login','logout']) assert.equal((await api(path,'POST',{})).code,404);
  const patch = headers=>call(admin,'/api/admin/config','PATCH',{minDropPct:2},{...ticket,...headers});
  for (const headers of [{},{Origin:'https://'+report},{Origin:'http://'+admin},{Origin:'https://'+report,'X-Requested-With':'family-admin'}])
    assert.deepEqual((await patch(headers)).body,{ok:false,error:'csrf'});
  assert.equal((await patch({Origin:'https://'+admin})).code,200);
  assert.equal((await patch({'X-Requested-With':'family-admin'})).code,200);
  assert.equal((await api('config','PATCH',{minDropPct:4,explainTolerance:2})).code,400);
  assert.equal((await api('config')).body.config.minDropPct,2);
  assert.equal((await api('config','PATCH',{minDropPct:3})).body.config.minDropPct,3);
  await api('members','POST',{email,displayName:'<script>alert(1)</script>'});
  const html = await call(admin,'/','GET',undefined,ticket);
  assert.equal(html.headers['x-content-type-options'],'nosniff');
  assert.equal(html.headers['referrer-policy'],'no-referrer');
  assert.ok(html.body.includes('<a id="logout" class="plain" href="/cdn-cgi/access/logout">退出</a>'));
  assert.doesNotMatch(html.body,/id="login"|password|<main hidden|<[^>]+\son\w+=/);
  for (const text of ['重新验证','location.reload()','当前邮箱无管理权限','身份校验服务暂时不可用'])
    assert.ok(html.body.includes(text));
  assert.match(html.body,/\{today:'今天',week:'本周',month:'本月','24h':'24H','7d':'7D','30d':'30D','90d':'90D'\}/);
  assert.equal(html.headers['x-frame-options'],'DENY');
  assert.doesNotMatch(html.body,/估算/);
  assert.match(html.body,/<select id="device" aria-label="设备筛选">/);
  for (const text of ['按成员','按设备','单机明细分析','快速切换设备','返回全部设备','按端侧拆解','模型池周额度','本周期周额度','思考档次分布','Extra High','未记档','查看单机分析 →'])
    assert.ok(html.body.includes(text),text);
  assert.match(html.headers['content-security-policy'],/default-src 'self'/);
  assert.doesNotMatch(html.body,/alert\(1\)|innerHTML|example\.invalid/);
  const script = html.body.match(/<script nonce="([^"]+)">([\s\S]+)<\/script>/);
  for (const directive of ['script-src','style-src'])
    assert.ok(html.headers['content-security-policy'].includes(directive+" 'nonce-"+script[1]+"'"));
  assert.ok(html.body.includes('<style nonce="'+script[1]+'">'));
  assert.doesNotMatch(html.body,/\sstyle\s*=|insertAdjacentHTML|document\.write/);
  assert.doesNotThrow(()=>new Function(script[2]));
  const tokMatch = script[2].match(/const tok = ([^;]+);/);
  assert.ok(tokMatch);
  const fmtTok = new Function('return ('+tokMatch[1]+')')();
  assert.equal(fmtTok(999),'999');
  assert.equal(fmtTok(1500),'1.5k');
  assert.equal(fmtTok(1500000),'1.50M');
  assert.equal(fmtTok(1000000000),'1.00B');
  assert.equal(fmtTok(2345000000),'2.35B');
  assert.equal(fmtTok(1230000000000),'1.23T');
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
  assert.equal((await call(admin,'/api/report','POST',{},{...auth,...ticket})).code,404);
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
    assert.deepEqual(result.body,{...approved,tierReplace:true});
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
  for (const range of ['today','week','month','24h','7d','30d','90d']) {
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

test('代理默认不可信、历史清理与阈值持久化',async t=>{
  const {db,api,send,approve,quota} = await fixture(t,{TRUST_PROXY_CF:'0'});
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
  for (const table of ['usage_hourly','drop_events','quota_snapshots'])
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

test('限流键满时拒绝新键，保留已锁定的登记 IP，过期后回收',async t=>{
  const {enroll} = await fixture(t,{}, {maxLimitKeys:2});
  const now = Date.now();
  const clock = t.mock.method(Date,'now',()=>now);
  const attempt = ip=>enroll({},{'cf-connecting-ip':ip});
  for (let i=0;i<rules.单IP登记次数;i++) assert.equal((await attempt('192.0.2.1')).code,403);
  assert.equal((await attempt('192.0.2.2')).code,403);
  assert.equal((await attempt('192.0.2.3')).code,429);
  assert.equal((await attempt('192.0.2.1')).body.error,'rate_limited');
  assert.equal((await attempt('192.0.2.2')).code,403);
  clock.mock.mockImplementation(()=>now+rules.限流窗口分钟*60000);
  assert.equal((await attempt('192.0.2.3')).code,403);
});

test('双周期额度、满额待计时、可选字段和严格校验',async t=>{
  const {approve,quota,api,db,send} = await fixture(t);
  await approve({canReportQuota:true});
  await send({email,buckets:[bucket]});
  const now = Date.now();
  const idle = {poolKey:'gemini',remainingPct:100,resetAtMs:null,observedAtMs:now-1000};
  for (const bad of [{remainingPct:99},{resetAtMs:0},{remaining5hPct:-1},{remaining5hPct:101},
    {remaining5hPct:'1'},{reset5hAtMs:0},{reset5hAtMs:1.5},{prompt:'x'}])
    assert.equal((await quota([{...idle,...bad}])).code,400);
  const active = {...idle,poolKey:'claude',remainingPct:70,resetAtMs:now+hour,remaining5hPct:53.5,reset5hAtMs:now+1000};
  assert.equal((await quota([idle,active])).code,200);
  assert.equal(db.prepare("SELECT reset_at_ms FROM quota_snapshots WHERE pool_key='gemini'").get().reset_at_ms,0);
  const {gemini,claude} = (await api('overview')).body.pools;
  assert.equal((await api('overview')).body.devices[0].poolBreakdown.gemini.cycleTokens,0);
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

test('导出需要管理员 JWT并隔离 Host，转义 CSV 公式、引号和换行',async t=>{
  const {api,call,approve,send} = await fixture(t);
  const route = 'export.csv?range=week&source=cli';
  assert.equal((await call(admin,'/api/admin/'+route)).code,401);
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
  legacy.exec(`CREATE TABLE admin_sessions(token_hash TEXT PRIMARY KEY,created_at_ms INTEGER,expires_at_ms INTEGER,ip TEXT);
    INSERT INTO admin_sessions VALUES('legacy',1,2,'local');
    CREATE TABLE members(id INTEGER PRIMARY KEY,display_name TEXT,email TEXT,is_primary INTEGER,notes TEXT,created_at_ms INTEGER,updated_at_ms INTEGER);
    INSERT INTO members VALUES(5,'甲','a@example.invalid',1,'保留',1,2);
    CREATE TABLE devices(device_id TEXT PRIMARY KEY,secret_hash TEXT,member_id INTEGER);
    INSERT INTO devices VALUES('old','hash',5);
    CREATE TABLE quota_snapshots(id INTEGER PRIMARY KEY,pool_key TEXT,cycle_key TEXT,cycle_start_ms INTEGER,
      reset_at_ms INTEGER NOT NULL,remaining_pct REAL,used_pct REAL,reported_cost_usd REAL,reported_weighted_tok INTEGER,
      reported_calls INTEGER,observed_at_ms INTEGER,device_id TEXT);
    INSERT INTO quota_snapshots VALUES(7,'claude','old',1,500,50,50,12,3,2,100,'d');`);
  legacy.close();
  openDb(path).close();
  const db = openDb(path);
  t.after(()=>db.close());
  prune(db,1000);
  assert.equal(db.prepare('SELECT token_hash FROM admin_sessions').get().token_hash,'legacy');
  const member = db.prepare('SELECT * FROM members WHERE id=5').get();
  assert.equal(member.notes,'保留');
  assert.equal(member.quota_limit_pct,null);
  assert.equal(db.prepare("SELECT collab_sync_rules FROM devices WHERE device_id='old'").get().collab_sync_rules,1);
  assert.equal(db.prepare("SELECT collab_enabled FROM devices WHERE device_id='old'").get().collab_enabled,0);
  assert.equal(db.prepare('PRAGMA table_info(devices)').all().find(c=>c.name==='collab_enabled').notnull,1);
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

  const expectedPeriod = {today:60,week:420,month:1800,'24h':60,'7d':420,'30d':1800,'90d':5400};
  const expectedDays = {today:7,week:7,month:30,'24h':7,'7d':7,'30d':30,'90d':90};
  for (const [range,periodPlan] of Object.entries(expectedPeriod)) {
    const response = await api('overview?range='+range);
    assert.equal(response.code,200,range);
    const data = response.body;
    assert.equal(data.range,range);
    assert.equal(data.dailySeries.length,expectedDays[range]);
    assert.equal((await api('export.csv?range='+range+'&source=all')).code,200,range);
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

test('RS256 签名、格式、声明类型和时间容差边界',async t=>{
  const {api} = await fixture(t,{}, {cfAccess:{fetchCerts,now:()=>seconds*1000}});
  const skew = rules.CF令牌时钟容差秒;
  const [head,,signature] = jwt().split('.');
  const changed = jwt({sub:'changed'}).split('.')[1];
  const bad = ['a.b', 'a.b.c.d','a.*.b','a'.repeat(8193),head+'.'+changed+'.'+signature,
    jwt({},{kid:first.jwk.kid},second),jwt({},{alg:'none'}),jwt({},{alg:'HS256'}),
    ...['',' ',null,12,'x'.repeat(129)].map(kid=>jwt({},{kid})),
    ...[{iss:iss+'/'},{aud:'other'},{aud:['other']},{aud:null},{exp:seconds-skew},{exp:undefined},{exp:'123'},
      {nbf:seconds+skew+1},{nbf:null},{iat:seconds+skew+1},{iat:'0'},{type:'meta'},{type:null},
      {email:undefined},{email:'bad'},{email:42}].map(claims=>jwt(claims))];
  for (const token of bad) {
    const res = await api('session','GET',undefined,assertion(token));
    assert.equal(res.code,401);
    assert.deepEqual(res.body,{ok:false,error:'unauthorized'});
  }
  const verifier = createCfAccessVerifier(loadConfig(env),{fetchCerts,now:()=>seconds*1000});
  const exp = seconds-skew+1;
  assert.deepEqual(await verifier.verifyRequest({headers:assertion(jwt({exp,iat:seconds+skew,nbf:seconds+skew}))}),
    {email:adminAddress,sub:null,exp});
  assert.equal((await verifier.verifyRequest({headers:assertion(jwt({sub:'subject'}))})).sub,'subject');
});

test('邮箱白名单拒绝和公钥故障均不返回看板，健康检查与上报独立',async t=>{
  for (const [code,error,overrides,options] of [
    [403,'forbidden',{CF_ACCESS_ALLOWED_EMAILS:email},{}],
    [503,'auth_unavailable',{}, {cfAccess:{fetchCerts:async()=>new Response(null,{status:502})}}]
  ]) {
    const {call,api,enroll} = await fixture(t,overrides,options);
    const root = await call(admin,'/','GET',undefined,{...ticket,'cf-access-authenticated-user-email':email});
    assert.equal(root.code,code);
    assert.equal(root.body,error);
    assert.equal(root.headers['x-frame-options'],'DENY');
    const res = await api('overview');
    assert.equal(res.code,code);
    assert.deepEqual(res.body,{ok:false,error});
    for (const host of [admin,report]) assert.equal((await call(host,'/api/health')).code,200);
    assert.equal((await enroll()).code,403);
  }
  const {api} = await fixture(t,{CF_ACCESS_ALLOWED_EMAILS:adminAddress.toUpperCase()});
  assert.equal((await api('session')).code,200);
});

test('公钥并发合并、未知 kid 冷却、轮换及过期后禁止沿用旧钥',async()=>{
  let time = seconds*1000, calls = 0, keys = [first.jwk];
  const cooldown = rules.CF公钥刷新最小间隔秒*1000;
  const verifier = createCfAccessVerifier(loadConfig(env),{now:()=>time,fetchCerts:async(url,options)=>{
    calls++;
    assert.equal(url,iss+'/cdn-cgi/access/certs');
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(options.redirect,'error');
    if (!keys) throw new Error('offline');
    return Response.json({keys});
  }});
  const check = headers=>verifier.verifyRequest({headers});
  const burst = headers=>Promise.all(Array.from({length:10},()=>check(headers)));
  const rotated = assertion(jwt({},{},second));
  await burst(ticket);
  assert.equal(calls,1);
  keys = [second.jwk];
  time += cooldown-1;
  for (let i=0;i<10;i++) await assert.rejects(check(assertion(jwt({},{kid:'unknown'+i}))),{code:401});
  assert.equal(calls,1);
  time++;
  await burst(rotated);
  assert.equal(calls,2);
  await assert.rejects(check(ticket),{code:401});
  keys = null;
  time += cooldown;
  await assert.rejects(check(ticket),{code:503,error:'auth_unavailable'});
  await check(rotated);
  assert.equal(calls,3);
  time += rules.CF公钥缓存分钟*60000-cooldown;
  for (let i=0;i<5;i++) await assert.rejects(check(rotated),{code:503,error:'auth_unavailable'});
  assert.equal(calls,4);
  time += cooldown;
  keys = [second.jwk];
  await check(rotated);
  assert.equal(calls,5);
});

test('JWKS 异常、空值及不适用的公钥不能通过验证',async()=>{
  for (const response of [new Response('bad'),Response.json({}),Response.json({keys:{}}),
    Response.json({keys:[null,{kty:'EC'}, {...first.jwk,kid:''},{kty:'RSA',kid:'one'}]})]) {
    const verifier = createCfAccessVerifier(loadConfig(env),{fetchCerts:async()=>response});
    await assert.rejects(verifier.verifyRequest({headers:ticket}),{code:503,error:'auth_unavailable'});
  }
});

test('分类卡同步鉴权、同成员写回、版本冲突及设备转移隔离', async t => {
  const {api,db,send,approve,enroll} = await fixture(t);
  const {id} = await approve();
  const sync = (body={},headers=auth) => send({email,...body},headers,'organizer/sync');
  assert.equal((await sync({},{})).code,403);
  assert.equal((await sync({},{...auth,Authorization:'Bearer invalid'})).code,403);
  assert.equal((await sync({email:'other@example.invalid'})).body.status,'account_mismatch');
  assert.equal((await sync({ownConfig:{},ownUpdatedAtMs:0})).body.self,null);
  for (const deviceId of ['peer','pending']) assert.equal((await enroll({deviceId})).code,202);
  await api('pending/peer/approve','POST',{});
  const peerAuth = {...auth,'X-Device-Id':'peer'};
  const config = {categories:[{id:'cat',name:'分类'}],hibernatedCategoryIds:['cat','missing'],projectOrder:['a','rc~pc~a'],
    projectCategory:{a:'cat','rc~pc~b':'cat'},projectNames:{a:'本地','rc~pc~b':'远端'},
    hibernatedProjectIds:['rc~pc~a'],expandedProjectIds:['rc~pc~b']};
  const write = {targetDeviceId:'peer',config,updatedAtMs:20};
  const result = await sync({ownConfig:config,ownUpdatedAtMs:10,ownProjectIds:['a','rc~pc~b'],writes:[write]});
  assert.equal(result.code,200);
  assert.equal(result.body.selfDeviceId,'mac');
  assert.deepEqual(result.body.self.projectIds,['a']);
  assert.deepEqual(result.body.peers.map(p=>p.deviceId),['peer']);
  assert.doesNotMatch(JSON.stringify(result.body),/rc~/);
  const old = await sync({ownUpdatedAtMs:8,ownConfig:{},ownProjectIds:['b'],writes:[{...write,config:{}}]});
  assert.deepEqual(old.body.self.projectIds,['b']);
  assert.deepEqual(old.body.self.config.projectOrder,['a']);
  assert.deepEqual(old.body.self.config.hibernatedCategoryIds,['cat']);
  const peer = (await sync({ownConfig:{},ownUpdatedAtMs:19},peerAuth)).body.self;
  assert.equal(peer.updatedByDeviceId,'mac');
  assert.equal(peer.updatedAtMs,20);
  assert.deepEqual(peer.config.projectNames,{a:'本地'});
  assert.equal((await sync({writes:[{...write,targetDeviceId:'pending'}]})).code,403);
  const other = (await api('members','POST',{displayName:'乙',email:'other@example.invalid'})).body.id;
  assert.equal((await api('devices/peer','PATCH',{memberId:other})).code,200);
  assert.equal(db.prepare("SELECT member_id FROM device_organizers WHERE device_id='peer'").get().member_id,other);
  assert.equal((await sync({ownUpdatedAtMs:99,writes:[write]})).body.status,'denied');
  const after = (await sync()).body;
  assert.equal(after.self.updatedAtMs,10);
  assert.deepEqual(after.peers,[]);
  await api('devices/peer','PATCH',{memberId:id});
  await api('devices/peer/revoke','POST');
  assert.equal((await sync({writes:[write]})).code,403);
  assert.equal((await sync({},peerAuth)).body.status,'revoked');
  assert.deepEqual((await sync()).body.peers,[]);
});

test('分类卡字段白名单、数量与时间边界', async t => {
  const {approve,send} = await fixture(t);
  await approve({isFamilyDedicated:true});
  const sync = body => send(body,auth,'organizer/sync');
  assert.equal((await sync({})).code,200);
  const write = {targetDeviceId:'mac',config:{},updatedAtMs:0};
  for (const body of [{unexpected:true},{ownUpdatedAtMs:-1},{ownUpdatedAtMs:null},
    {ownUpdatedAtMs:Number.MAX_SAFE_INTEGER+1},{writes:[{...write,updatedAtMs:1.5}]},
    {writes:Array(9).fill(write)},{ownConfig:{categories:Array(65).fill({})}},
    {ownConfig:{hibernatedCategoryIds:Array(65).fill('c')}},
    {ownConfig:{projectOrder:Array(513).fill('a')}},{ownConfig:{expandedProjectIds:Array(129).fill('a')}},
    {ownConfig:{hibernatedProjectIds:Array(257).fill('a')}},{ownConfig:{projectNames:[]}}])
    assert.equal((await sync(body)).code,400);
});

test('多设备滞后旧缓存回弹不误报，跌破低水位时 startMs 取最后正常低水位时间', async t => {
  const {api,approve,quota} = await fixture(t);
  await approve({canReportQuota:true});
  const base = Math.floor(Date.now()/hour)*hour;
  const clock = t.mock.method(Date,'now',()=>base+40*60000);
  const resetAtMs = base+166*hour;

  // claude 池：19.8% -> 旧缓存回弹 22.9% -> 回到 19.8% 零误报
  assert.equal((await quota([
    {poolKey:'claude',remainingPct:19.8,resetAtMs,observedAtMs:base+1*60000},
    {poolKey:'claude',remainingPct:22.9,resetAtMs,observedAtMs:base+2*60000},
    {poolKey:'claude',remainingPct:19.8,resetAtMs,observedAtMs:base+3*60000}
  ])).code,200);

  // gemini 池：89.3% -> 旧缓存回弹 92.7% -> 回到 89.3% 零误报
  assert.equal((await quota([
    {poolKey:'gemini',remainingPct:89.3,resetAtMs,observedAtMs:base+1*60000},
    {poolKey:'gemini',remainingPct:92.7,resetAtMs,observedAtMs:base+2*60000},
    {poolKey:'gemini',remainingPct:89.3,resetAtMs,observedAtMs:base+30*60000}
  ])).code,200);

  let poolsData = (await api('overview')).body.pools;
  assert.equal(poolsData.claude.dropEvents.length,0);
  assert.equal(poolsData.gemini.dropEvents.length,0);

  // 随后真正跌破低水位到 85.3%，报出 4% 掉额且 startMs 为最后一次正常低水位（+30min）
  clock.mock.mockImplementation(()=>base+45*60000);
  assert.equal((await quota([
    {poolKey:'gemini',remainingPct:85.3,resetAtMs,observedAtMs:base+35*60000}
  ])).code,200);

  poolsData = (await api('overview')).body.pools;
  assert.equal(poolsData.claude.dropEvents.length,0);
  assert.equal(poolsData.gemini.dropEvents.length,1);
  const ev = poolsData.gemini.dropEvents[0];
  assert.ok(Math.abs(ev.dropPct - 4) < 1e-9);
  assert.equal(ev.startMs,base+30*60000);
  assert.equal(ev.endMs,base+35*60000);
});

test('用量先上报、额度 2 分钟后才刷新下降，不误报 no_usage_reported 且费用归入本次掉额', async t => {
  const {api,approve,quota,send} = await fixture(t);
  await approve({canReportQuota:true});
  const base = Math.floor(Date.now()/hour)*hour;
  t.mock.method(Date,'now',()=>base+10*60000);
  const start = base-2*hour;
  const resetAtMs = start+168*hour;
  const curBucket = new Date(base).toISOString().replace('.000Z','Z');
  const oldBucket = new Date(start-2*hour).toISOString().replace('.000Z','Z');

  // 写入上一周期标尺（1% = $1）
  assert.equal((await send({email,buckets:[{...bucket,hourBucket:oldBucket,estCostUsd:50}]})).code,200);
  assert.equal((await quota([
    {poolKey:'gemini',remainingPct:50,resetAtMs:start,observedAtMs:start-1},
    {poolKey:'gemini',remainingPct:89.3,resetAtMs,observedAtMs:base+1*60000}
  ])).code,200);

  // 用量先到达（$2），1 分钟后额度仍未刷新（89.3%），2 分钟后才降至 85.3%
  assert.equal((await send({email,buckets:[{...bucket,hourBucket:curBucket,estCostUsd:2}]})).code,200);
  assert.equal((await quota([
    {poolKey:'gemini',remainingPct:89.3,resetAtMs,observedAtMs:base+2*60000},
    {poolKey:'gemini',remainingPct:85.3,resetAtMs,observedAtMs:base+3*60000}
  ])).code,200);

  const drops = (await api('overview')).body.pools.gemini.dropEvents;
  assert.equal(drops.length,1);
  assert.equal(drops[0].reason,'under_reported_drop');
  assert.ok(Math.abs(drops[0].reportedCostDeltaUsd - 2) < 1e-9);
  assert.ok(Math.abs(drops[0].unattributedPct - 2) < 1e-9);
  assert.equal(drops[0].startMs,base+2*60000);

  // 若先前上报已足够解释（claude 池 $4 对应 4%），则零误报
  assert.equal((await send({email,buckets:[{...bucket,model:'claude-sonnet-4.6',hourBucket:oldBucket,estCostUsd:50}]})).code,200);
  assert.equal((await quota([
    {poolKey:'claude',remainingPct:50,resetAtMs:start,observedAtMs:start-1},
    {poolKey:'claude',remainingPct:89.3,resetAtMs,observedAtMs:base+1*60000}
  ])).code,200);
  assert.equal((await send({email,buckets:[{...bucket,model:'claude-sonnet-4.6',hourBucket:curBucket,estCostUsd:4}]})).code,200);
  assert.equal((await quota([
    {poolKey:'claude',remainingPct:89.3,resetAtMs,observedAtMs:base+2*60000},
    {poolKey:'claude',remainingPct:85.3,resetAtMs,observedAtMs:base+3*60000}
  ])).code,200);
  assert.equal((await api('overview')).body.pools.claude.dropEvents.length,0);
});

test('跨设备先扣额宽限期内补报自动撤销，防同设备自冲抵、防重复抵扣、超宽限期不误撤', async t => {
  assert.equal(rules.用量补报宽限分钟,15);
  const {api,db,approve,enroll,quota,send} = await fixture(t);
  await approve({canReportQuota:true});
  await enroll({deviceId:'win'});
  assert.equal((await api('pending/win/approve','POST',{isFamilyDedicated:true})).code,200);
  const winAuth = {...auth,'X-Device-Id':'win'};

  const base = Math.floor(Date.now()/hour)*hour;
  const clock = t.mock.method(Date,'now',()=>base+5*60000);
  const start = base-2*hour;
  const resetAtMs = start+168*hour;
  const curBucket = new Date(base).toISOString().replace('.000Z','Z');
  const oldBucket = new Date(start-2*hour).toISOString().replace('.000Z','Z');

  // 上一周期标尺：1% = $1
  assert.equal((await send({email,buckets:[{...bucket,hourBucket:oldBucket,estCostUsd:50}]})).code,200);
  assert.equal((await quota([
    {poolKey:'gemini',remainingPct:50,resetAtMs:start,observedAtMs:start-1},
    {poolKey:'gemini',remainingPct:90,resetAtMs,observedAtMs:base+1*60000},
    {poolKey:'gemini',remainingPct:86,resetAtMs,observedAtMs:base+2*60000}
  ])).code,200);

  // 刚掉额时无用量，记为 no_usage_reported
  let drops = (await api('overview')).body.pools.gemini.dropEvents;
  assert.equal(drops.length,1);
  assert.equal(drops[0].reason,'no_usage_reported');

  // 同一设备（mac）后续补报少量用量，不得错误冲抵自己此前报出的掉额
  assert.equal((await send({email,buckets:[{...bucket,hourBucket:curBucket,estCostUsd:1}]})).code,200);
  drops = (await api('overview')).body.pools.gemini.dropEvents;
  assert.equal(drops.length,1);
  assert.equal(drops[0].reason,'no_usage_reported');
  assert.equal(drops[0].reportedCostDeltaUsd,0);

  // 宽限期内另一设备（win）先部分补报 $1，应下调未归因并更新为 under_reported_drop
  clock.mock.mockImplementation(()=>base+6*60000);
  assert.equal((await send({buckets:[{...bucket,hourBucket:curBucket,estCostUsd:1}]},winAuth)).code,200);
  drops = (await api('overview')).body.pools.gemini.dropEvents;
  assert.equal(drops.length,1);
  assert.equal(drops[0].reason,'under_reported_drop');
  assert.ok(Math.abs(drops[0].reportedCostDeltaUsd - 2) < 1e-9);
  assert.ok(Math.abs(drops[0].unattributedPct - 2) < 1e-9);

  // win 再补报至 $3（总累计 $4），自动撤销该 drop_event 并回填 end_ms 快照
  clock.mock.mockImplementation(()=>base+7*60000);
  assert.equal((await send({buckets:[{...bucket,hourBucket:curBucket,estCostUsd:3}]},winAuth)).code,200);
  assert.equal((await api('overview')).body.pools.gemini.dropEvents.length,0);
  const endSnap = db.prepare("SELECT reported_cost_usd FROM quota_snapshots WHERE pool_key='gemini' AND observed_at_ms=?")
    .get(base+2*60000);
  assert.ok(Math.abs(endSnap.reported_cost_usd - 4) < 1e-9);

  // 随后再次无用量掉额到 82%，不得重复抵扣刚才已核销的 $4，应重新抓出 no_usage_reported
  clock.mock.mockImplementation(()=>base+8*60000);
  assert.equal((await quota([
    {poolKey:'gemini',remainingPct:82,resetAtMs,observedAtMs:base+8*60000}
  ])).code,200);
  drops = (await api('overview')).body.pools.gemini.dropEvents;
  assert.equal(drops.length,1);
  assert.equal(drops[0].reason,'no_usage_reported');
  assert.equal(drops[0].reportedCostDeltaUsd,0);
  assert.ok(Math.abs(drops[0].dropPct - 4) < 1e-9);

  // 超出宽限期（+16 min）后 win 再补报足够用量（新增 $4），不得误撤历史掉额
  clock.mock.mockImplementation(()=>base+24*60000);
  assert.equal((await send({buckets:[{...bucket,hourBucket:curBucket,estCostUsd:7}]},winAuth)).code,200);
  drops = (await api('overview')).body.pools.gemini.dropEvents;
  assert.equal(drops.length,1);
  assert.equal(drops[0].reason,'no_usage_reported');
});

test('两连掉额按从早到晚核销，同一笔补报用量绝不被先后抵扣两次', async t => {
  const {api,db,approve,enroll,quota,send} = await fixture(t);
  await approve({canReportQuota:true});
  await enroll({deviceId:'win'});
  assert.equal((await api('pending/win/approve','POST',{isFamilyDedicated:true})).code,200);
  const winAuth = {...auth,'X-Device-Id':'win'};

  const base = Math.floor(Date.now()/hour)*hour;
  const clock = t.mock.method(Date,'now',()=>base+5*60000);
  const start = base-2*hour;
  const resetAtMs = start+168*hour;
  const curBucket = new Date(base).toISOString().replace('.000Z','Z');
  const oldBucket = new Date(start-2*hour).toISOString().replace('.000Z','Z');

  // 上一周期标尺：1% = $1
  assert.equal((await send({email,buckets:[{...bucket,hourBucket:oldBucket,estCostUsd:50}]})).code,200);
  // 第 0 分钟 90% -> 86%（#1），第 5 分钟 86% -> 82%（#2，真偷用）
  assert.equal((await quota([
    {poolKey:'gemini',remainingPct:50,resetAtMs:start,observedAtMs:start-1},
    {poolKey:'gemini',remainingPct:90,resetAtMs,observedAtMs:base},
    {poolKey:'gemini',remainingPct:86,resetAtMs,observedAtMs:base+1*60000},
    {poolKey:'gemini',remainingPct:82,resetAtMs,observedAtMs:base+5*60000}
  ])).code,200);
  assert.equal((await api('overview')).body.pools.gemini.dropEvents.length,2);

  // 第 6 分钟设备 B 补报 $4 -> 核销 #1，#2 必须保留且两处快照均回填至 $4
  clock.mock.mockImplementation(()=>base+6*60000);
  assert.equal((await send({buckets:[{...bucket,hourBucket:curBucket,estCostUsd:4}]},winAuth)).code,200);
  let drops = (await api('overview')).body.pools.gemini.dropEvents;
  assert.equal(drops.length,1);
  assert.equal(drops[0].endMs,base+5*60000);
  assert.equal(drops[0].reason,'no_usage_reported');
  assert.ok(Math.abs(db.prepare("SELECT reported_cost_usd FROM quota_snapshots WHERE pool_key='gemini' AND observed_at_ms=?")
    .get(base+1*60000).reported_cost_usd - 4) < 1e-9);
  assert.ok(Math.abs(db.prepare("SELECT reported_cost_usd FROM quota_snapshots WHERE pool_key='gemini' AND observed_at_ms=?")
    .get(base+5*60000).reported_cost_usd - 4) < 1e-9);

  // 第 7 分钟设备 B 例行重报同一批用量（无新增）-> #2 依然保留，绝不被重复抵扣
  clock.mock.mockImplementation(()=>base+7*60000);
  assert.equal((await send({buckets:[{...bucket,hourBucket:curBucket,estCostUsd:4}]},winAuth)).code,200);
  drops = (await api('overview')).body.pools.gemini.dropEvents;
  assert.equal(drops.length,1);
  assert.equal(drops[0].endMs,base+5*60000);
  assert.equal(drops[0].reason,'no_usage_reported');
});

test('超额补报只吸收本事件对应金额，保留余量给后续尚未扣额的正常消耗', async t => {
  const {api,db,approve,enroll,quota,send} = await fixture(t);
  await approve({canReportQuota:true});
  await enroll({deviceId:'win'});
  assert.equal((await api('pending/win/approve','POST',{isFamilyDedicated:true})).code,200);
  const winAuth = {...auth,'X-Device-Id':'win'};

  const base = Math.floor(Date.now()/hour)*hour;
  const clock = t.mock.method(Date,'now',()=>base+2*60000);
  const start = base-2*hour;
  const resetAtMs = start+168*hour;
  const curBucket = new Date(base).toISOString().replace('.000Z','Z');
  const oldBucket = new Date(start-2*hour).toISOString().replace('.000Z','Z');

  // 上一周期标尺：1% = $1
  assert.equal((await send({email,buckets:[{...bucket,hourBucket:oldBucket,estCostUsd:50}]})).code,200);
  // 第 0 分钟设备 A 报掉额 2%（90% -> 88%，#1）
  assert.equal((await quota([
    {poolKey:'gemini',remainingPct:50,resetAtMs:start,observedAtMs:start-1},
    {poolKey:'gemini',remainingPct:90,resetAtMs,observedAtMs:base},
    {poolKey:'gemini',remainingPct:88,resetAtMs,observedAtMs:base+1*60000}
  ])).code,200);
  assert.equal((await api('overview')).body.pools.gemini.dropEvents.length,1);

  // 第 2 分钟设备 B 补报 $5（$2 补 #1，$3 是刚跑完尚未扣额的新消耗）-> #1 撤销且快照仅回填 $2
  assert.equal((await send({buckets:[{...bucket,hourBucket:curBucket,estCostUsd:5}]},winAuth)).code,200);
  assert.equal((await api('overview')).body.pools.gemini.dropEvents.length,0);
  const snap1 = db.prepare("SELECT reported_cost_usd, reported_weighted_tok, reported_calls FROM quota_snapshots WHERE pool_key='gemini' AND observed_at_ms=?")
    .get(base+1*60000);
  assert.ok(Math.abs(snap1.reported_cost_usd - 2) < 1e-9);
  assert.equal(snap1.reported_weighted_tok,Math.round(computeWeightedTokens(bucket)*0.4));
  assert.equal(snap1.reported_calls,Math.round(bucket.calls*0.4));

  // 第 4 分钟额度再降 3%（88% -> 85%，无新上报）-> 剩余 $3 正好覆盖，0 误报
  clock.mock.mockImplementation(()=>base+4*60000);
  assert.equal((await quota([
    {poolKey:'gemini',remainingPct:85,resetAtMs,observedAtMs:base+4*60000}
  ])).code,200);
  assert.equal((await api('overview')).body.pools.gemini.dropEvents.length,0);

  // 紧接着再无用量掉 3%（85% -> 82%）-> 精准抓出 no_usage_reported
  clock.mock.mockImplementation(()=>base+6*60000);
  assert.equal((await quota([
    {poolKey:'gemini',remainingPct:82,resetAtMs,observedAtMs:base+6*60000}
  ])).code,200);
  const drops = (await api('overview')).body.pools.gemini.dropEvents;
  assert.equal(drops.length,1);
  assert.equal(drops[0].reason,'no_usage_reported');
  assert.ok(Math.abs(drops[0].dropPct - 3) < 1e-9);
  assert.equal(drops[0].reportedCostDeltaUsd,0);
});

test('首周期微幅降额保留先报未扣结余，宽限期内延迟扣额零误报且超期后仍能抓出无用量掉额', async t => {
  const {api,db,approve,quota,send} = await fixture(t);
  await approve({canReportQuota:true});
  const base = Math.floor(Date.now()/hour)*hour;
  const clock = t.mock.method(Date,'now',()=>base+2*60000);
  const start = base-24*hour;
  const resetAtMs = start+168*hour;
  const prevBucket = new Date(base-hour).toISOString().replace('.000Z','Z');
  const curBucket = new Date(base).toISOString().replace('.000Z','Z');
  const claudeRow = (hourBucket, estCostUsd, calls = 10) => ({
    ...bucket, model: 'claude-opus-5-5-high', hourBucket, estCostUsd, calls,
    inTok: 1000 * calls, outTok: 200 * calls
  });

  // 首周期无上一周期标尺，先建立本周期已用基线（45.5% ≈ $20.58，均价 ≈ $0.452/1%）
  assert.equal((await send({email,buckets:[claudeRow(prevBucket,20.58,286)]})).code,200);
  assert.equal((await quota([
    {poolKey:'claude',remainingPct:54.5,resetAtMs,observedAtMs:base}
  ])).code,200);

  // 复现 12/23 22:18-22:32 完整时序：先上报增量用量，随后仅微降 0.4%/0.5%，30s-3m 后 Google 才结算 2.1%/2.4%
  clock.mock.mockImplementation(()=>base+5*60000);
  assert.equal((await send({email,buckets:[claudeRow(curBucket,2.49,37)]})).code,200);
  assert.equal((await quota([
    {poolKey:'claude',remainingPct:49.8,resetAtMs,observedAtMs:base+4*60000},
    {poolKey:'claude',remainingPct:49.5,resetAtMs,observedAtMs:base+5*60000}
  ])).code,200);

  clock.mock.mockImplementation(()=>base+8*60000);
  assert.equal((await send({email,buckets:[claudeRow(curBucket,4.01,48)]})).code,200);
  assert.equal((await quota([
    {poolKey:'claude',remainingPct:49.1,resetAtMs,observedAtMs:base+7*60000},
    {poolKey:'claude',remainingPct:47.0,resetAtMs,observedAtMs:base+8*60000}
  ])).code,200);

  clock.mock.mockImplementation(()=>base+12*60000);
  assert.equal((await send({email,buckets:[claudeRow(curBucket,5.15,62)]})).code,200);
  assert.equal((await quota([
    {poolKey:'claude',remainingPct:46.5,resetAtMs,observedAtMs:base+9*60000},
    {poolKey:'claude',remainingPct:44.1,resetAtMs,observedAtMs:base+12*60000}
  ])).code,200);

  // 全程零误报，且额度卡片仍按真实累计金额（$25.73）计算均价
  let overview = (await api('overview')).body;
  assert.equal(overview.pools.claude.dropEvents.length,0);
  const latestSnap = db.prepare("SELECT observed_cost_usd FROM quota_snapshots WHERE pool_key='claude' ORDER BY observed_at_ms DESC LIMIT 1").get();
  assert.ok(Math.abs(latestSnap.observed_cost_usd - 25.73) < 1e-6);
  assert.ok(Math.abs(overview.pools.claude.costPer1PctUsed - 25.73 / 55.9) < 1e-6);

  // 超过 15 分钟宽限期后，残留结余自动失效，此时若再无用量掉额 2.4% 必须精准抓出 no_usage_reported
  clock.mock.mockImplementation(()=>base+30*60000);
  assert.equal((await quota([
    {poolKey:'claude',remainingPct:41.7,resetAtMs,observedAtMs:base+30*60000}
  ])).code,200);
  const drops = (await api('overview')).body.pools.claude.dropEvents;
  assert.equal(drops.length,1);
  assert.equal(drops[0].reason,'no_usage_reported');
  assert.ok(Math.abs(drops[0].dropPct - 2.4) < 1e-9);
  assert.equal(drops[0].reportedCostDeltaUsd,0);
});

test('多设备排行、单机统计与趋势、全组额度分摊及设备 CSV',async t=>{
  const {db,api,approve,enroll,send,quota} = await fixture(t);
  const {id} = await approve({displayLabel:'笔记本'});
  await api('members/'+id,'PATCH',{isPrimary:true});
  const member = await api('members','POST',{email:'bob@example.invalid',displayName:'乙'});
  for (const [deviceId,displayLabel] of [['win','工作站'],['idle','备用机'],['revoked','旧设备']]) {
    assert.equal((await enroll({deviceId})).code,202);
    assert.equal((await api('pending/'+deviceId+'/approve','POST',{memberId:member.body.id,displayLabel,isFamilyDedicated:true})).code,200);
  }
  const yesterday = {...bucket,model:'gemini-4-neon',hourBucket:new Date(Date.parse(bucket.hourBucket)-24*hour).toISOString().replace('.000Z','Z')};
  const cli = {...bucket,model:'gemini-4-neon',estCostUsd:3};
  const desktop = {...bucket,source:'desktop',model:'claude-sonnet-4.6',estCostUsd:1};
  assert.equal((await send({email,buckets:[cli,desktop,yesterday]})).code,200);
  assert.equal((await send({buckets:[{...bucket,estCostUsd:2}]},{...auth,'X-Device-Id':'win'})).code,200);
  db.prepare('UPDATE devices SET last_seen_ms=? WHERE device_id=?').run(Date.now()-48*hour,'idle');
  db.prepare('UPDATE devices SET last_seen_ms=? WHERE device_id=?').run(Date.now(),'revoked');
  assert.equal((await api('devices/revoked/revoke','POST')).code,200);
  const now = Date.now();
  assert.equal((await quota([{poolKey:'gemini',remainingPct:70,resetAtMs:now+hour,observedAtMs:now}],auth)).code,200);
  assert.equal((await api('config','PATCH',{usdCnyRate:7.5,monthlyPlanCostCny:1800})).code,200);
  const get = async q=>{
    const res = await api('overview?range=today'+q);
    assert.equal(res.code,200);
    return res.body;
  };
  const all = await get('');
  assert.equal(all.device,'all');
  assert.equal(all.selectedDevice,null);
  assert.deepEqual(all.devices.map(d=>d.deviceId),['mac','win','revoked','idle']);
  assert.deepEqual(all.devices.map(d=>d.colorIndex),[0,1,2,3]);
  assert.equal(all.devices.find(d=>d.deviceId==='idle').online,false);
  assert.equal(all.devices.find(d=>d.deviceId==='revoked').online,false);
  const d = all.devices[0];
  assert.equal(d.memberName,'甲');
  assert.equal(d.memberMaskedEmail,'al***@example.invalid');
  assert.equal(d.memberColorIndex,0);
  assert.equal(d.online,true);
  assert.equal(d.lastIp,undefined);
  assert.equal(d.email,undefined);
  assert.equal(d.reportedSharePct,4/6*100);
  assert.equal(d.cacheHitPct,20/228*100);
  assert.ok(Math.abs(d.cacheSavedUsd-0.0000555)<1e-12);
  assert.equal(d.cacheSavedCny,d.cacheSavedUsd*7.5);
  assert.equal(d.unpricedCacheRead,0);
  assert.equal(d.prevPeriodTokens,122);
  assert.equal(d.deltaTokensPct,100);
  assert.equal(d.topModel,cli.model);
  assert.equal(d.topModelPct,75);
  assert.equal(d.estimatedWeeklyPoolPct,Math.max(d.poolBreakdown.gemini.weeklyPoolPct,d.poolBreakdown.claude.weeklyPoolPct));
  assert.equal(d.bySource.cli.totalTokens,122);
  assert.equal(d.bySource.cli.costCny,22.5);
  assert.equal(d.bySource.cli.cacheHitPct,10/114*100);
  assert.equal(d.bySource.cli.sharePct,50);
  assert.equal(d.bySource.ide.totalTokens,0);
  assert.deepEqual(d.sourceMix,{desktopPct:50,idePct:0,cliPct:50});
  assert.deepEqual(all.members.find(m=>m.memberId===id).devices[0],d);
  for (const point of [all.rhythm24h.at(-1),all.dailySeries.at(-1)]) {
    assert.equal(point.totalTokens,366);
    assert.deepEqual(point.byDevice.sort((a,b)=>a.deviceId.localeCompare(b.deviceId)),[
      {deviceId:'mac',tokens:244,costUsd:4,sharePct:244/366*100},
      {deviceId:'win',tokens:122,costUsd:2,sharePct:122/366*100}
    ]);
  }
  const single = await get('&device=mac');
  assert.equal(single.device,'mac');
  assert.deepEqual(single.selectedDevice,d);
  assert.deepEqual(single.devices,all.devices);
  assert.deepEqual(single.members,all.members);
  assert.deepEqual(single.pools,all.pools);
  for (const key of ['approvedDevices','onlineDevices','pendingCount','overLimitCount','totalUnattributedPct','totalDropEvents','primaryEmailMasked'])
    assert.equal(single.summary[key],all.summary[key],key);
  assert.equal(single.summary.onlineDevices,2);
  for (const key of ['totalTokens','costUsd','costCny','calls','inTok','outTok','thinkTok','cacheRead','cacheWrite','cacheHitPct','cacheSavedUsd','cacheSavedCny','unpricedCacheRead','prevPeriodTokens','deltaTokensPct'])
    assert.equal(single.summary[key],d[key],key);
  assert.equal(single.summary.totalTokens,244);
  assert.equal(single.summary.deviceSharePct,4/6*100);
  assert.ok(Math.abs(single.summary.devicePlanCostCny-40)<1e-9);
  assert.ok(Math.abs(single.summary.valueMultiple-30/40)<1e-9);
  assert.deepEqual(single.summary.sourceMix,{desktop:{tokens:122,calls:2,pct:50},ide:{tokens:0,calls:0,pct:0},cli:{tokens:122,calls:2,pct:50}});
  assert.deepEqual(single.modelBreakdown.map(m=>[m.model,m.sharePct]),[[cli.model,75],[desktop.model,25]]);
  for (const point of [single.rhythm24h.at(-1),single.dailySeries.at(-1)]) {
    assert.equal(point.totalTokens,244);
    assert.equal(point.totalCostUsd,4);
    assert.deepEqual(point.byDevice,[{deviceId:'mac',tokens:244,costUsd:4,sharePct:100}]);
    assert.deepEqual(point.byMember,[{memberId:id,tokens:244,costUsd:4,sharePct:100}]);
  }
  assert.equal(single.dailySeries.at(-2).totalTokens,122);
  for (const point of [...single.rhythm24h,...single.dailySeries]) assert.ok(point.byDevice.every(p=>p.deviceId==='mac'));
  const filtered = await get('&device=mac&source=cli');
  assert.equal(filtered.summary.totalTokens,122);
  assert.equal(filtered.summary.deviceSharePct,60);
  assert.equal(filtered.summary.devicePlanCostCny,36);
  assert.deepEqual(filtered.modelBreakdown.map(m=>m.model),[cli.model]);
  const empty = await get('&device=idle');
  assert.equal(empty.summary.totalTokens,0);
  assert.equal(empty.summary.deltaTokensPct,null);
  assert.equal(empty.summary.devicePlanCostCny,0);
  assert.equal(empty.summary.valueMultiple,null);
  assert.deepEqual(empty.modelBreakdown,[]);
  assert.equal((await get('&device=revoked')).selectedDevice.online,false);
  for (const route of ['overview','export.csv']) {
    for (const [value,code,error] of [['bad%20id',400,'invalid_request'],['',400,'invalid_request'],['missing',404,'not_found']]) {
      const res = await api(route+'?device='+value);
      assert.equal(res.code,code);
      assert.equal(res.body.error,error);
    }
  }
  const route = 'export.csv?range=today&source=all';
  const full = await api(route);
  const csv = await api(route+'&device=mac');
  assert.equal(full.headers['content-disposition'],'attachment; filename="family-today-all.csv"');
  const explicitAll = await api(route+'&device=all');
  assert.equal(explicitAll.body,full.body);
  assert.equal(explicitAll.headers['content-disposition'],full.headers['content-disposition']);
  assert.equal(csv.headers['content-disposition'],'attachment; filename="family-today-all-mac.csv"');
  const lines = csv.body.trim().split('\r\n');
  assert.equal(lines.length,2);
  assert.equal(lines[0],full.body.trim().split('\r\n')[0]);
  assert.match(lines[1],/"甲","al\*\*\*@example\.invalid","设备","笔记本"/);
  assert.doesNotMatch(csv.body,/工作站|备用机|旧设备|alice@/);
  assert.ok(full.body.includes(lines[1]));
  await api('config','PATCH',{monthlyPlanCostCny:0});
  assert.equal((await get('&device=mac')).summary.devicePlanCostCny,null);
});

test('分池按各自重置周期和全端分母分摊，超限不叠加，到点独立归零',async t=>{
  const {api,approve,send,quota,db} = await fixture(t);
  const {id} = await approve({canReportQuota:true});
  await api('members/'+id,'PATCH',{quotaLimitPct:60});
  const now = Date.now(), reset = now+hour;
  const earlier = hours=>new Date(Date.parse(bucket.hourBucket)-hours*hour).toISOString().replace('.000Z','Z');
  await send({email,buckets:[bucket,{...bucket,source:'ide',hourBucket:earlier(48),estCostUsd:3},
    {...bucket,hourBucket:earlier(192),estCostUsd:50},{...bucket,model:'claude-sonnet',estCostUsd:2}]});
  const get = (range='today',source='all',at=now)=>overview(db,range,at,source).members[0];
  assert.equal(get().poolBreakdown.gemini.cycleCalls,0);
  assert.equal((await quota([{poolKey:'gemini',remainingPct:20,resetAtMs:reset,observedAtMs:now},
    {poolKey:'claude',remainingPct:40,resetAtMs:reset+hour,observedAtMs:now}])).code,200);
  for (const range of ['today','30d']) {
    const m = get(range);
    assert.equal(m.estimatedWeeklyPoolPct,80);
    assert.deepEqual(m.overLimitPools,['gemini']);
    assert.equal(m.overLimitRatio,80/60);
    for (const entry of [m,m.devices[0]]) {
      const g = entry.poolBreakdown.gemini;
      assert.equal(g.costUsd,range==='today'?1:54);
      assert.deepEqual([g.cycleTokens,g.cycleCostUsd,g.cycleWeightedTokens,g.cycleCalls,g.cycleSharePct],[244,4,292,4,100]);
      assert.equal(g.estimatedPoolPct,80);
      assert.equal(entry.poolBreakdown.claude.weeklyPoolPct,60);
    }
  }
  const cli = get('today','cli');
  assert.equal(cli.poolBreakdown.gemini.cycleSharePct,25);
  assert.equal(cli.devices[0].poolBreakdown.gemini.weeklyPoolPct,20);
  assert.equal(cli.overLimitRatio,null);
  const expired = get('today','all',reset);
  assert.equal(expired.poolBreakdown.gemini.cycleTokens,0);
  assert.equal(expired.devices[0].poolBreakdown.gemini.weeklyPoolPct,0);
  assert.equal(expired.estimatedWeeklyPoolPct,60);
  assert.deepEqual(expired.overLimitPools,[]);
});

test('按小时和端替换旧行，混合档次重传幂等，模型与档次分布一致',async t=>{
  const {approve,send,api} = await fixture(t);
  await approve();
  assert.equal((await send({email,buckets:[]})).body.tierReplace,true);
  const base = {...bucket,model:'gemini-4-neon',estCostUsd:20};
  const high = {...base,model:base.model+'-high',estCostUsd:4};
  const low = {...base,model:base.model+'-low',estCostUsd:2};
  const other = {...base,source:'ide',estCostUsd:1};
  const get = async q=>(await api('overview?range=today'+q)).body;
  await send({email,buckets:[base,other]});
  await send({email,buckets:[high,low]});
  assert.equal((await get('')).summary.costUsd,7);
  for (let i=0;i<2;i++) await send({email,buckets:[{...base,estCostUsd:1},high,low,
    {...high,model:'gemini-4-helium-high',estCostUsd:2}]});
  const data = await get('');
  for (const entry of [data.summary,data.members[0],data.devices[0]]) {
    assert.equal(entry.costUsd,10);
    assert.equal(entry.topModels.length,3);
    assert.equal(entry.topModel,high.model);
    assert.equal(entry.topModels[0].baseModel,base.model);
    assert.equal(entry.topModels[0].effort,'high');
    assert.deepEqual(entry.effortBreakdown.map(e=>e.sharePct),[60,20,20]);
    assert.equal(entry.effortBreakdown[0].calls,4);
    assert.equal(entry.effortBreakdown[0].totalTokens,244);
    assert.equal(entry.effortBreakdown[0].costCny,6*data.summary.usdCnyRate);
  }
  assert.equal(data.modelBreakdown.find(m=>m.model===base.model).effort,'unspecified');
  assert.equal(data.modelBreakdown[0].baseModel,base.model);
  assert.equal((await get('&device=mac&source=ide')).summary.topModels[0].effort,'unspecified');
  assert.deepEqual(parseModelEffort('gemini-4-carbon-ultra-b-Extra-High'),{baseModel:'gemini-4-carbon-ultra-b',effort:'xhigh'});
  for (const [model,cost] of [['gemini-4-neon-high',3],['gemini-4-hydrogen-low',1.5],['gemini-4-helium-medium',1.5]])
    assert.equal(effectiveRowCostUsd({model,inTok:1e6,costUsd:0}),cost);
});

test('09:15:30 重置时 09 点桶仅归新周期，08 点桶仅归上一周期',async t=>{
  const {api,approve,enroll,send,quota,db} = await fixture(t);
  const {id} = await approve({canReportQuota:true});
  const second = await api('members','POST',{email:'later@example.invalid',displayName:'乙'});
  await enroll({deviceId:'later'});
  assert.equal((await api('pending/later/approve','POST',{memberId:second.body.id,isFamilyDedicated:true})).code,200);
  const now = Date.now();
  const first = new Date(now-24*hour).setUTCHours(9,0,0,0);
  const start = first+15*60000+30000;
  const row = (offset,cost)=>({...bucket,hourBucket:new Date(first+offset*hour).toISOString().replace('.000Z','Z'),estCostUsd:cost});
  assert.equal((await send({email,buckets:[row(-1,50),row(0,3)]})).code,200);
  assert.equal((await send({buckets:[row(1,1)]},{...auth,'X-Device-Id':'later'})).code,200);
  assert.equal((await quota([
    {poolKey:'gemini',remainingPct:50,resetAtMs:start,observedAtMs:start-1},
    {poolKey:'gemini',remainingPct:60,resetAtMs:start+168*hour,observedAtMs:now}
  ])).code,200);
  const snapshots = db.prepare('SELECT observed_cost_usd,reported_calls FROM quota_snapshots ORDER BY observed_at_ms').all();
  assert.deepEqual(snapshots.map(s=>[s.observed_cost_usd,s.reported_calls]),[[50,2],[4,4]]);
  const {members} = overview(db,'30d',now);
  const early = members.find(m=>m.memberId===id);
  for (const entry of [early,early.devices[0]]) {
    const g = entry.poolBreakdown.gemini;
    assert.deepEqual([g.costUsd,g.cycleCostUsd,g.cycleCalls,g.cycleSharePct,g.weeklyPoolPct],[53,3,2,75,30]);
  }
  assert.equal(members.find(m=>m.memberId===second.body.id).poolBreakdown.gemini.weeklyPoolPct,10);
});

test('聊天归档永久入库、兜底脱敏、设备转移同步归属且前端与管理接口完全隐藏',async t=>{
  const {api,approve,call,send,db} = await fixture(t);
  const {id:firstMemberId} = await approve();
  const secondMember = await api('members','POST',{email:'bob@example.invalid',displayName:'乙'});
  const secondMemberId = secondMember.body.id;
  const convId = '11111111-2222-4333-8444-555555555555';
  const fallbackConvId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const oldTs = Date.UTC(2020,0,15,8,0,0); // 6 年前历史记录，验证全量历史回传不被天数截断
  const now = Date.now();
  const secretMarker = 'TOP_SECRET_CHAT_BODY_NEVER_SHOW_IN_UI';
  const fakeB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b0AAAAASUVORK5CYII=';

  // 1. 正常入库（含大文件仅文件名、图片仅标识、残余 base64 兜底剥离、缺省会话元数据自动补建）
  const res1 = await send({
    email,
    conversations:[{
      source:'desktop',conversationId:convId,workspaceName:'项目甲',createdAtMs:oldTs,updatedAtMs:now
    }],
    messages:[
      {
        source:'desktop',conversationId:convId,stepIdx:0,role:'user',createdAtMs:oldTs,
        content:secretMarker + ' 附件已传',
        contentTruncated:false,originalChars:secretMarker.length + 5,
        attachments:[
          {kind:'file',name:'大报表.xlsx',mime:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'},
          {kind:'image',name:'截屏.png',mime:'image/png',ref:'media_12345.png'}
        ],
        model:''
      },
      {
        source:'desktop',conversationId:convId,stepIdx:1,role:'assistant',createdAtMs:oldTs+5000,
        content:'已生成图 data:image/png;base64,' + fakeB64 + ' 请查看',
        attachments:[],
        model:'gemini-4-neon-high'
      },
      {
        source:'cli',conversationId:fallbackConvId,stepIdx:0,role:'user',createdAtMs:now-1000,
        content:'兜底会话消息',
        attachments:[]
      }
    ]
  },auth,'chat/sync');
  assert.equal(res1.code,200);
  assert.deepEqual(res1.body,{...approved,accepted:3,chatSync:true});

  // 2. 流式消息幂等覆盖更新
  const res2 = await send({
    email,
    conversations:[],
    messages:[{
      source:'desktop',conversationId:convId,stepIdx:1,role:'assistant',createdAtMs:oldTs+5000,
      content:'更新后的完整回答 [图片:out.png]',
      contentTruncated:false,originalChars:18,
      attachments:[{kind:'image',name:'out.png',ref:'out.png'}],
      model:'gemini-4-neon-high'
    }]
  },auth,'chat/sync');
  assert.equal(res2.code,200);

  const msgs = db.prepare('SELECT source,conversation_id,step_idx,role,content,attachments_json,model FROM chat_messages ORDER BY source,step_idx').all();
  assert.equal(msgs.length,3);
  const cliMsg = msgs.find(m=>m.source==='cli');
  assert.equal(cliMsg.conversation_id,fallbackConvId);
  const userMsg = msgs.find(m=>m.source==='desktop' && m.step_idx===0);
  assert.equal(userMsg.content,secretMarker + ' 附件已传');
  assert.deepEqual(JSON.parse(userMsg.attachments_json),[
    {kind:'file',name:'大报表.xlsx',mime:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'},
    {kind:'image',name:'截屏.png',mime:'image/png',ref:'media_12345.png'}
  ]);
  const aiMsg = msgs.find(m=>m.source==='desktop' && m.step_idx===1);
  assert.equal(aiMsg.content,'更新后的完整回答 [图片:out.png]');

  // 验证服务端二次剥离 base64 图片（入库不含 base64 原文）
  const resB64 = await send({
    email,
    conversations:[],
    messages:[{
      source:'desktop',conversationId:convId,stepIdx:2,role:'assistant',createdAtMs:oldTs+9000,
      content:'内联图 data:image/png;base64,' + fakeB64,
      attachments:[]
    }]
  },auth,'chat/sync');
  assert.equal(resB64.code,200);
  const b64Row = db.prepare('SELECT content,attachments_json FROM chat_messages WHERE conversation_id=? AND step_idx=2').get(convId);
  assert.doesNotMatch(b64Row.content,/base64,/);
  assert.match(b64Row.content,/\[图片:inline-[0-9a-f]{8}\]/);
  assert.equal(JSON.parse(b64Row.attachments_json)[0].kind,'image');

  // 3. prune() 绝不删除聊天记录（永久保存）
  prune(db, now + 1000 * 86400000);
  assert.equal(db.prepare('SELECT count(*) n FROM chat_conversations').get().n,2);
  assert.equal(db.prepare('SELECT count(*) n FROM chat_messages').get().n,4);

  // 4. 转移设备归属时同步更新 chat_conversations.member_id
  assert.equal(db.prepare('SELECT member_id FROM chat_conversations WHERE conversation_id=?').get(convId).member_id,firstMemberId);
  assert.equal((await api('devices/mac','PATCH',{memberId:secondMemberId})).code,200);
  assert.equal(db.prepare('SELECT member_id FROM chat_conversations WHERE conversation_id=?').get(convId).member_id,secondMemberId);

  // 5. 切账号 403 account_mismatch、吊销 403 revoked、路由隔离与校验拒绝
  assert.equal((await send({email,conversations:[],messages:[]},auth,'chat/sync')).code,403);
  assert.equal((await send({email:'bob@example.invalid',conversations:[],messages:[{
    source:'desktop',conversationId:'not-a-uuid',stepIdx:0,role:'user',createdAtMs:now,content:'x'
  }]},auth,'chat/sync')).code,400);
  assert.equal((await send({email:'bob@example.invalid',conversations:[],messages:[{
    source:'desktop',conversationId:convId,stepIdx:9,role:'user',createdAtMs:now,content:'a'.repeat(rules.聊天单条正文上限字数+1)
  }]},auth,'chat/sync')).code,400);
  assert.equal((await send({email:'bob@example.invalid',conversations:[],messages:[{
    source:'desktop',conversationId:convId,stepIdx:9,role:'user',createdAtMs:now,content:'x',
    attachments:[{kind:'image',name:'x.png',ref:'data:image/png;base64,AAAA'}]
  }]},auth,'chat/sync')).code,400);
  assert.equal((await call(admin,'/api/chat/sync','POST',{email:'bob@example.invalid',conversations:[],messages:[]},ticket)).code,404);
  assert.equal((await call(report,'/api/chat/sync','GET',undefined,auth)).code,404);

  // 6. 绝对隐藏红线：看板页面、概览、成员、设备、CSV 导出均严禁泄露任何聊天内容
  const html = await call(admin,'/','GET',undefined,ticket);
  const ov = await api('overview?range=90d');
  const devs = await api('devices');
  const mems = await api('members');
  const csv = await api('export.csv?range=90d');
  for (const payload of [html.body,JSON.stringify(ov.body),JSON.stringify(devs.body),JSON.stringify(mems.body),csv.body]) {
    assert.doesNotMatch(payload,new RegExp(secretMarker));
    assert.doesNotMatch(payload,/大报表\.xlsx|media_12345\.png|兜底会话消息/);
    assert.doesNotMatch(payload,new RegExp(convId));
  }

  // 7. 吊销后拒收
  assert.equal((await api('devices/mac/revoke','POST',{})).code,200);
  const revoked = await send({email:'bob@example.invalid',conversations:[],messages:[]},auth,'chat/sync');
  assert.equal(revoked.code,403);
  assert.equal(revoked.body.status,'revoked');
});

test('审批与编辑独立保存规则下发偏好，设备只收到有效策略',async t=>{
  const {api,member,enroll,send} = await fixture(t);
  await member();
  await enroll();
  assert.equal((await api('devices')).body.pending[0].collabSyncRules,true);
  for (const collabSyncRules of [1,null,'false']) {
    assert.equal((await api('pending/mac/approve','POST',{collabSyncRules})).code,400);
  }
  const result = await api('pending/mac/approve','POST',{collabEnabled:true,collabSyncRules:false});
  assert.equal(result.body.collabEnabled,true);
  assert.equal(result.body.collabSyncRules,false);
  const patch = changes => api('devices/mac','PATCH',changes);
  assert.equal((await patch({collabSyncRules:'true'})).code,400);
  for (const collabEnabled of [false,true]) {
    assert.equal((await patch({collabEnabled})).code,200);
    const device = (await api('devices')).body.devices[0];
    assert.equal(device.collabEnabled,collabEnabled);
    assert.equal(device.collabSyncRules,false);
    assert.equal((await enroll()).body.collabSyncRules,false);
    assert.equal((await send({email,buckets:[]})).body.collabSyncRules,false);
    assert.equal((await send({email},auth,'organizer/sync')).body.collabSyncRules,false);
    assert.equal((await send({email,conversations:[],messages:[]},auth,'chat/sync')).body.collabSyncRules,false);
  }
  assert.equal((await patch({collabSyncRules:true})).code,200);
  assert.equal((await enroll()).body.collabSyncRules,true);
});
